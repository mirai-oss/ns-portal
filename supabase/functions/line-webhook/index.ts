import { createClient } from "npm:@supabase/supabase-js@2";
import { handleWageReply, makeDb as makeWageDb } from "../_shared/wage-line-handler.ts";
import { linePushOrderGroup } from "../_shared/line.ts";
import { extScope } from "../_shared/ext-scope.ts";
// 2026-08-21: 平文ハードコードだった合言葉をapp_secretsへ移行（データ基盤Day2 タスク4）。
// secrets()内で取得し、呼び出し時は intakeSecret を使う（E: 内部RPC用）。
// 2026-11-08 P0-1(C): GAS からの action=daily は専用ヘッダ X-Intake-Secret（Vault の recruit_intake_secret）で判定する。
const APP_URL = Deno.env.get("APP_URL") ?? "https://mirai-oss.github.io/nippo/";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info, x-line-signature, x-intake-secret"
};
const json = (o, status = 200)=>new Response(JSON.stringify(o), {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/json"
    }
  });
const svc = ()=>createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));
// 2026-11-13（セキュリティ修正）: これまでの jwtUid は、Authorization のトークンの「中身（sub）」を読むだけで、
//   署名・期限を確かめていなかった（この関数は LINE の Webhook を受けるため verify_jwt=false で配置している）。
//   → Supabase Auth にトークンを渡して検証する（署名・期限・失効）。検証できたときだけ、利用者の id を返す。
async function verifiedUid(req, sb) {
  try {
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!jwt || jwt.split(".").length !== 3) return "";
    const { data, error } = await sb.auth.getUser(jwt);
    if (error || !data?.user?.id) return "";
    return String(data.user.id);
  } catch  {
    return "";
  }
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINE_TEXT_MAX = 5000; // LINE のテキストメッセージの上限
const DEDUPE_SEC = 30; // 同じ相手・同じ文面の連続送信を断る時間
async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d)).map((b)=>b.toString(16).padStart(2, "0")).join("");
}
// 文字列の比較（長さと中身を、途中で打ち切らずに比べる）
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for(let i = 0; i < a.length; i++)r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// 送信の記録（だれが・いつ・だれへ・結果）。本文と LINE の宛先は入れない（本文は指紋と長さだけ）。
//   記録に失敗しても、送信そのものは止めない（begin は重複防止を兼ねるので、重複のときだけ止める）。
async function auditBegin(sb, a) {
  try {
    const hash = await sha256Hex(a.text);
    const since = new Date(Date.now() - DEDUPE_SEC * 1000).toISOString();
    const { data: recent } = await sb.from("line_send_audit").select("id").eq("action", a.action).eq("target_id", a.targetId).eq("text_sha256", hash).in("result", [
      "pending",
      "ok"
    ]).gte("created_at", since).limit(1);
    if (recent && recent.length) {
      await sb.from("line_send_audit").insert({
        action: a.action,
        actor_id: a.actor,
        target_kind: a.targetKind,
        target_id: a.targetId,
        text_sha256: hash,
        text_len: a.text.length,
        result: "duplicate",
        finished_at: new Date().toISOString()
      });
      return {
        duplicate: true,
        id: null
      };
    }
    const win = new Date(Math.floor(Date.now() / (DEDUPE_SEC * 1000)) * DEDUPE_SEC * 1000).toISOString();
    const { data: row, error } = await sb.from("line_send_audit").insert({
      action: a.action,
      actor_id: a.actor,
      target_kind: a.targetKind,
      target_id: a.targetId,
      text_sha256: hash,
      text_len: a.text.length,
      window_start: win,
      result: "pending"
    }).select("id").single();
    if (error) {
      if (String(error.code) === "23505") return {
        duplicate: true,
        id: null
      }; // 同時に 2 つ来たときの片方
      console.warn("line_send_audit（記録できず・送信は続行）:", error.message);
      return {
        duplicate: false,
        id: null
      };
    }
    return {
      duplicate: false,
      id: row?.id ?? null
    };
  } catch (e) {
    console.warn("line_send_audit（記録できず・送信は続行）:", String(e));
    return {
      duplicate: false,
      id: null
    };
  }
}
async function auditEnd(sb, id, result, detail) {
  if (!id) return;
  try {
    await sb.from("line_send_audit").update({
      result,
      detail: detail ? String(detail).slice(0, 200) : null,
      finished_at: new Date().toISOString()
    }).eq("id", id);
  } catch (e) {
    console.warn("line_send_audit（結果を記録できず）:", String(e));
  }
}
// 断った操作の記録（ログインは検証できたが、権限・対象・中身で断ったもの）
async function auditDenied(sb, action, actor, targetKind, targetId, result, detail) {
  try {
    await sb.from("line_send_audit").insert({
      action,
      actor_id: actor || null,
      target_kind: targetKind,
      target_id: targetId && UUID_RE.test(targetId) ? targetId : null,
      result,
      detail: String(detail ?? "").slice(0, 200),
      finished_at: new Date().toISOString()
    });
  } catch (e) {
    console.warn("line_send_audit（断った記録を残せず）:", String(e));
  }
}
async function secrets(sb) {
  const { data } = await sb.from("app_secrets").select("key,value").in("key", [
    "line_channel_token",
    "line_channel_secret",
    "checklist_intake_secret",
    "line_order_push_secret"
  ]);
  const m = {};
  (data ?? []).forEach((r)=>{
    m[r.key] = (r.value ?? "").trim();
  }); // 前後の空白・改行を落とす
  return {
    token: m.line_channel_token ?? "",
    secret: m.line_channel_secret ?? "",
    intakeSecret: m.checklist_intake_secret ?? "",
    // 2026-10-03追加（店舗間の仕入れ移動＝発注情報を「発注グループ」LINEへ通知する機能）:
    // 既存のchecklist_intake_secret（求人・入社用）とは用途が違うため専用の合言葉を分ける。
    // line_order_group_idは2026-10-05に_shared/line.tsのlinePushOrderGroup内で自前取得する
    // 形に統一したため、ここでの取得は不要になった。
    orderPushSecret: m.line_order_push_secret ?? ""
  };
}
// LINEの署名検証（本文のHMAC-SHA256をBase64にしたものが x-line-signature と一致する）
async function validSignature(secret, body, sig) {
  if (!secret || !sig) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {
    name: "HMAC",
    hash: "SHA-256"
  }, false, [
    "sign"
  ]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return safeEqual(b64, sig);
}
async function lineReply(token, replyToken, text) {
  if (!token || !replyToken || !text) return;
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      replyToken,
      messages: [
        {
          type: "text",
          text: text.slice(0, 4900)
        }
      ]
    })
  }).catch(()=>{});
}
async function linePush(token, to, text) {
  const res = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      to,
      messages: [
        {
          type: "text",
          text: text.slice(0, 4900)
        }
      ]
    })
  });
  return {
    ok: res.ok,
    status: res.status,
    body: (await res.text()).slice(0, 300)
  };
}
Deno.serve(async (req)=>{
  if (req.method === "OPTIONS") return new Response("ok", {
    headers: cors
  });
  try {
    const raw = await req.text();
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch  {
      body = {};
    }
    const sb = svc();
    const { token, secret, intakeSecret, orderPushSecret } = await secrets(sb);
    // ---------------- 1) LINEからのWebhook ----------------
    if (Array.isArray(body.events)) {
      const sig = req.headers.get("x-line-signature") ?? "";
      if (!await validSignature(secret, raw, sig)) {
        return json({
          ok: false,
          error: "bad signature"
        }, 401);
      }
      for (const ev of body.events){
        // 2026-10-03追加（発注グループLINE連携）: このアカウントを新しいLINEグループに招待すると
        // 送られてくるjoinイベント。source.groupIdをapp_secrets.line_order_group_idへ保存し、
        // グループ側にも「このグループを記録しました」と返信する（ユーザーが設定を確認できるように）。
        // このBotが複数の用途のグループに追加される想定は今のところ無いため、joinした最新の
        // グループを一律「発注グループ」として扱う（用途が増えたら呼び出し元で判定を分ける）。
        if (ev.type === "join" && ev.source?.type === "group" && ev.source?.groupId) {
          const gid = String(ev.source.groupId);
          await sb.from("app_secrets").upsert({
            key: "line_order_group_id",
            value: gid,
            updated_at: new Date().toISOString()
          });
          await lineReply(token, ev.replyToken, `このグループを「発注グループ」として登録しました。\nグループID: ${gid}\n\n以後、店舗間の仕入れ移動（発注）があるとこちらに通知されます。`);
          continue;
        }
        const uid = ev?.source?.userId ?? "";
        if (!uid) continue;
        // v2.6.21: このアカウントは求人の返信用としても使われているため、
        // こちらから勝手に自動返信しない（あいさつはLINE側の設定にまかせる）
        if (ev.type === "follow") continue;
        if (ev.type !== "message" || ev.message?.type !== "text") continue;
        // 2026-10-17追加(担当B): 入社登録の通知への賃金の返信（「時給 1200」等）。本部・社長・マスターが、通知への返信・名前つき・
        //   賃金の書き方に完全に合う文面を送ったときだけ反応する。それ以外はfalseで、従来の処理（求人・連携の合言葉）へ渡す。失敗しても従来処理を止めない
        try {
          const handled = await handleWageReply(
            makeWageDb(sb, Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!),
            ev,
            async (text) => { await lineReply(token, ev.replyToken, text); },
            async (to, text) => { await linePush(token, to, text); },
          );
          if (handled) continue;
        } catch (e) { console.warn("賃金返信の処理:", e); }
        const { data: r } = await sb.rpc("line_intake", {
          p_secret: intakeSecret,
          p_line_user_id: uid,
          p_text: String(ev.message.text ?? ""),
          p_event_id: String(ev.message.id ?? ev.webhookEventId ?? ""),
          p_sent_at: new Date(Number(ev.timestamp ?? Date.now())).toISOString()
        });
        // v2.6.21: 返信するのは「連携が完了したとき」だけ。
        // 紐づかない相手（既存の求人やりとりの相手など）には何も返さず、手動チャットの邪魔をしない
        if (r?.linked && r?.reply) await lineReply(token, ev.replyToken, String(r.reply));
        // シフト機能: 応募者として認識できなかった場合だけ、従業員の連携合言葉として試す
        // （既存の応募者フローには一切影響しない。r.ok が false のときのみ実行）
        if (!r?.ok) {
          const { data: ur } = await sb.rpc("line_intake_user", {
            p_secret: intakeSecret,
            p_line_user_id: uid,
            p_text: String(ev.message.text ?? "")
          });
          if (ur?.linked && ur?.reply) await lineReply(token, ev.replyToken, String(ur.reply));
          // 2026-09-01追加: 応募者経由でない入社（スマレジ既存→管理システムだけ新規登録）は
          // register_via_invite時点でLINE未連携のため入社案内が送れていなかった。ここでLINE連携が
          // 初めて成立した瞬間に、line_intake_user側が組み立てたwelcome_textをプッシュで送る
          // （replyTokenは連携確認メッセージで既に使っているのでプッシュ送信を使う）
          if (ur?.linked && ur?.welcome_text) await linePush(token, uid, String(ur.welcome_text));
        }
        // 2026-11-30: 入社手続きで本部から連絡した人の返信は、その人の入社スレッド（Slack）にも出す。失敗しても上の処理は変えない
        if (!r?.linked) {
          try {
            const { data: wfId } = await sb.rpc("onboarding_reply_target", { p_user: null, p_line: uid });
            if (wfId) {
              const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
              await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/onboarding-notify`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, apikey: key },
                body: JSON.stringify({ op: "person_reply", workflow_id: wfId, channel: "LINE", text: String(ev.message.text ?? ""), message_id: String(ev.message.id ?? "") }) });
            }
          } catch (e) { console.warn("入社スレッドへの返信の転送:", e); }
        }
      }
      return json({
        ok: true
      }); // LINEには常に200を返す
    }
    // ---------------- 2) 毎日の点検（GASから合言葉つきで呼ばれる） ----------------
    // ③ 面接日を過ぎた人のお知らせ ＋ ④ 入社登録フォーム未提出のリマインドLINE
    if (body.action === "daily") {
      // 2026-11-08 P0-1(C): 合言葉は専用ヘッダ X-Intake-Secret。判定は Vault を読む DB関数 recruit_intake_secret_ok に任せる
      // （値はここにも app_secrets にも置かない）。判定前に書き込み・送信はしない。
      const given = (req.headers.get("x-intake-secret") ?? "").trim();
      let okNew = false;
      if (given) {
        const { data: okd } = await sb.rpc("recruit_intake_secret_ok", { p_secret: given });
        okNew = okd === true;
      }
      if (!okNew) return json({
        ok: false,
        error: "認証エラー"
      }, 403);
      const { data: t, error } = await sb.rpc("recruit_daily_targets", {
        p_secret: intakeSecret
      });
      if (error) return json({
        ok: false,
        error: String(error.message ?? error)
      }, 500);
      const list = Array.isArray(t?.reminders) ? t.reminders : [];
      let sent = 0, failed = 0;
      for (const r of list){
        const { data: ap } = await sb.from("applicants").select("line_user_id").eq("id", r.id).maybeSingle();
        if (!ap?.line_user_id || !token) {
          failed++;
          continue;
        }
        // v2.6.36 送る文面はDB側で作って渡してくる（面接前日のリマインドなど）。
        // 無ければ今までどおり入社登録の催促を送る
        const url = `${APP_URL}?invite=${r.token}`;
        const text = typeof r.text === "string" && r.text.trim() ? r.text : `お世話になっております。\n先日お送りした入社手続きのご登録がまだお済みでないようです。\nお手数ですが、下記より登録をお願いいたします。\n\n${url}\n\nご不明な点があれば、このままご返信ください。`;
        const res = await linePush(token, ap.line_user_id, text);
        if (res.ok) {
          await sb.rpc("line_log_out", {
            p_secret: intakeSecret,
            p_applicant: r.id,
            p_text: text
          });
          // v2.6.36 種類ごとに「送った印」を付け分ける
          if (r.kind === "interview") {
            await sb.rpc("mark_interview_reminded", {
              p_secret: intakeSecret,
              p_applicant: r.id
            });
          } else {
            await sb.rpc("recruit_mark_reminded", {
              p_secret: intakeSecret,
              p_applicant: r.id
            });
          }
          sent++;
        } else {
          failed++;
        }
      }
      return json({
        ok: true,
        alerts: t?.alerts ?? 0,
        reminded: sent,
        failed
      });
    }
    // ---------------- 2.4) 発注（店舗間の仕入れ移動）を「発注グループ」LINEへ通知（2026-10-03追加） ----------------
    // 元々はtori-dashboard（GAS・notifyOrderLine_）からこの中継経路を使っていたが、2026-10-05の
    // 公開フォームSupabase直結化でcost-transfer-submit Edge Functionが同じSupabaseプロジェクト内から
    // _shared/line.tsのlinePushOrderGroupを直接呼ぶようになったため、現時点ではこのアクションの
    // 呼び出し元は無い（notifyOrderLine_は削除済み）。GAS以外の外部システム（例: 将来のキッチン
    // プリンター連携等）からログイン不要・専用合言葉（line_order_push_secret）で通知したい場合の
    // 汎用口として残してある。
    if (body.action === "push_order_group") {
      if (!orderPushSecret || body.secret !== orderPushSecret) return json({
        ok: false,
        error: "認証エラー"
      }, 403);
      const result = await linePushOrderGroup(sb, { date: body.date, fromStore: body.fromStore, toStore: body.toStore, items: body.items, note: body.note });
      return json(result, result.ok ? 200 : 400);
    }
    // ---------------- 2.5) 入社登録が完了した合図（v2.6.53・ログイン不要） ----------------
    // 入社登録を終えた本人の画面から呼ばれる。まだログインしていないので、
    // 招待トークン（本人しか知らないURLの一部）を身分証がわりにする。
    // 同じ人に二度送らないよう join_msg_sent_at で1回だけにしている。
    // 2026-11-08追加: 入社案内の末尾に Slack 登録の案内（方針: 入社後の連絡は Slack。登録メール＝管理システムのメールで自動紐づけ）
    //   招待リンク（app_settings.slack_invite）が未設定、または既に紐づいている人には足さない
    const slackInviteSection = async (userId: string | null | undefined): Promise<string> => {
      try {
        if (!userId) return "";
        const { data: inv } = await sb.from("app_settings").select("value").eq("key", "slack_invite").maybeSingle();
        const url = (inv as any)?.value?.url;
        if (!url) return "";
        const { data: linked } = await sb.from("user_slack").select("user_id").eq("user_id", userId).maybeSingle();
        if (linked) return "";
        const { data: uu } = await sb.from("users").select("email").eq("id", userId).maybeSingle();
        const guide = (inv as any)?.value?.guide_url || "https://mirai-oss.github.io/ns-portal/docs/guide_slack_setup.pdf";
        return `\n\n💬 これからの会社の連絡は Slack に届きます。下のリンクから Slack に登録してください。\n${url}\n★登録するときのメールは「${(uu as any)?.email ?? ""}」（管理システムに登録したメール）にしてください。同じメールだと自動で管理システムと紐づきます。\n📄 登録のしかた・顔写真の登録方法（PDF）: ${guide}`;
      } catch (_) { return ""; }
    };
    if (body.action === "join_done") {
      const tk = String(body.invite_token ?? "").trim();
      if (!tk) return json({
        ok: false,
        error: "招待トークンがありません"
      }, 400);
      const { data: ap } = await sb.from("applicants").select("id,name,line_user_id,join_msg_sent_at").eq("invite_token", tk).maybeSingle();
      if (!ap) {
        // 2026-09-01追加: 応募者経由でない入社登録（スマレジ既存→管理システムだけ新規登録）は
        // applicants行が無いのでここに来る。「応募者が見つかりません」という誤解を招くエラーは返さず、
        // 対象ユーザーがLINE連携済みならその場で入社案内を送り、未連携ならスキップ扱いにする
        // （未連携の場合は line_intake_user 側で、後からLINE連携が完了した瞬間に送られる）
        const { data: inv } = await sb.from("invitations").select("used_by").eq("token", tk).maybeSingle();
        if (!inv?.used_by) return json({
          ok: true,
          skipped: "対象が見つかりません（応募者経由でない登録）"
        });
        const { data: u } = await sb.from("users").select("id,name,line_user_id").eq("id", inv.used_by).maybeSingle();
        const { data: ep } = await sb.from("employee_profiles").select("join_welcome_sent_at").eq("user_id", inv.used_by).maybeSingle();
        if (!u || ep?.join_welcome_sent_at) return json({
          ok: true,
          skipped: "対象なし、または送信済み"
        });
        if (!u.line_user_id || !token) return json({
          ok: true,
          skipped: "LINE未連携（連携完了時に自動送信されます）"
        });
        const { data: usRows } = await sb.from("user_stores").select("stores(name)").eq("user_id", u.id);
        const storeNames = (usRows ?? []).map((r) => r.stores?.name).filter(Boolean).join("・") || "所属未設定";
        const text2 = `🐔 入社登録が完了しました！\n所属店舗: ${storeNames}\n\nこれからよろしくお願いいたします。シフト提出の締切が近いときなどにこちらへお知らせします。`;
        const sent2 = await linePush(token, u.line_user_id, text2 + await slackInviteSection(u.id));
        if (sent2.ok) await sb.from("employee_profiles").update({
          join_welcome_sent_at: new Date().toISOString()
        }).eq("user_id", u.id);
        return json({
          ok: sent2.ok,
          error: sent2.ok ? undefined : `LINEの応答: ${sent2.status} ${sent2.body}`
        });
      }
      if (ap.join_msg_sent_at) return json({
        ok: true,
        skipped: "送信済み"
      });
      if (!ap.line_user_id) return json({
        ok: false,
        error: "この方はLINEが連携されていません"
      }, 400);
      if (!token) return json({
        ok: false,
        error: "チャネルアクセストークンが未設定です"
      }, 400);
      const { data: text, error: mErr } = await sb.rpc("join_guide_message", {
        p_applicant: ap.id
      });
      if (mErr || !text) {
        return json({
          ok: false,
          error: `文面を作れませんでした（SQL v2_6_53 が未実行かもしれません）: ${mErr?.message ?? ""}`
        }, 500);
      }
      const { data: inv1 } = await sb.from("invitations").select("used_by").eq("token", tk).maybeSingle();
      const guideText = String(text) + await slackInviteSection((inv1 as any)?.used_by);
      const sent = await linePush(token, ap.line_user_id, guideText);
      if (!sent.ok) return json({
        ok: false,
        error: `LINEの応答: ${sent.status} ${sent.body}`
      }, 400);
      await sb.rpc("line_log_out", {
        p_secret: intakeSecret,
        p_applicant: ap.id,
        p_text: guideText
      });
      await sb.from("applicants").update({
        join_msg_sent_at: new Date().toISOString()
      }).eq("id", ap.id);
      return json({
        ok: true
      });
    }
    // ---------------- 2.7) シフト未提出リマインド（アプリから呼ばれる。募集権限=recruitとは別の権限） ----------------
    if (body.action === "push_user") {
      const puid = await verifiedUid(req, sb);
      if (!puid) return json({
        ok: false,
        error: "ログインが必要です"
      }, 401);
      const { data: caller } = await sb.from("users").select("role,is_active,is_master").eq("id", puid).single();
      const allowed = !!caller?.is_active && (caller.is_master || [
        "CEO",
        "HQ",
        "TEAM",
        "TENCHO"
      ].includes(caller.role));
      if (!allowed) return json({
        ok: false,
        error: "権限がありません"
      }, 403);
      if (!token) return json({
        ok: false,
        error: "チャネルアクセストークンが未設定です"
      }, 400);
      if (typeof body.text !== "string" || typeof body.user_id !== "string" || !UUID_RE.test(body.user_id.trim())) {
        await auditDenied(sb, "push_user", puid, "user", String(body.user_id ?? ""), "invalid", "形式が不正");
        return json({
          ok: false,
          error: "送信の内容が不正です"
        }, 400);
      }
      const text = String(body.text ?? "").trim();
      if (!text) return json({
        ok: false,
        error: "本文が空です"
      }, 400);
      if (text.length > LINE_TEXT_MAX) return json({
        ok: false,
        error: `本文が長すぎます（${LINE_TEXT_MAX}文字まで）`
      }, 400);
      const { data: target } = await sb.from("users").select("id,line_user_id").eq("id", body.user_id.trim()).maybeSingle();
      const scope = await extScope(sb, puid);
      if (scope.external && !(target && scope.userIds.includes(target.id))) return json({ ok: false, error: "権限がありません" }, 403);
      if (!target?.line_user_id) return json({
        ok: false,
        error: "この方はまだLINEが連携されていません"
      }, 400);
      const au = await auditBegin(sb, {
        action: "push_user",
        actor: puid,
        targetKind: "user",
        targetId: target.id,
        text
      });
      if (au.duplicate) return json({
        ok: false,
        error: "同じ文面を、直前に送っています。少し待ってから、やり取りを確かめてください"
      }, 409);
      const sent = await linePush(token, target.line_user_id, text);
      if (!sent.ok) {
        await auditEnd(sb, au.id, "failed", `LINE ${sent.status}`);
        return json({
          ok: false,
          error: `LINEの応答: ${sent.status} ${sent.body}`
        }, 400);
      }
      await auditEnd(sb, au.id, "ok", null);
      return json({
        ok: true
      });
    }
    // ---------------- 2.8) 入社オンボーディング案内（B-18・2026-09-01）----------------
    // 実装指示書_ラウンド5_2026-08-31.md §6.1「E-6＋B-18」。本部タスクボード（E-6が作成する
    // 「入社登録（○○さん）」タスク）の工程4「LINEで登録案内を送る」ボタンから呼ばれる想定。
    // 担当E実装（2026-09-01_hq_onboarding_task.sql）のhq_task_steps.action_payloadは
    // {name, email}（user_idは持たない）なので、emailで対象ユーザーを引く（user_id指定にも対応）。
    // push_userと違い、本文はこちら側で組み立てる（notify_join_resendの文面ロジックを、
    // 管理者向け→本人向け（2人称）に書き換えたもの）。未連携の場合は400ではなく
    // ok:false + fallback_textを返す（呼び出し側はこれを見て文面をコピー表示する想定）
    if (body.action === "onboarding_invite") {
      const puid = await verifiedUid(req, sb);
      if (!puid) return json({
        ok: false,
        error: "ログインが必要です"
      }, 401);
      const { data: caller } = await sb.from("users").select("role,is_active,is_master").eq("id", puid).single();
      const allowed = !!caller?.is_active && (caller.is_master || [
        "CEO",
        "HQ",
        "TEAM",
        "TENCHO"
      ].includes(caller.role));
      if (!allowed) return json({
        ok: false,
        error: "権限がありません"
      }, 403);
      if (!token) return json({
        ok: false,
        error: "チャネルアクセストークンが未設定です"
      }, 400);
      const uid = String(body.user_id ?? "").trim();
      const emailQ = String(body.email ?? "").trim();
      let targetQuery = sb.from("users").select("id,name,role,line_user_id,email");
      targetQuery = uid ? targetQuery.eq("id", uid) : targetQuery.eq("email", emailQ);
      const { data: target } = await targetQuery.maybeSingle();
      if (!target) return json({
        ok: false,
        error: "対象の従業員が見つかりません（メールアドレスがまだ本登録されていない可能性があります）"
      }, 404);
      const scope = await extScope(sb, puid);
      if (scope.external && !scope.userIds.includes(target.id)) return json({ ok: false, error: "権限がありません" }, 403);
      const { data: prof } = await sb.from("employee_profiles").select("smaregi_staff_id").eq("user_id", target.id).maybeSingle();
      const { data: tplRow } = await sb.from("app_secrets").select("value").eq("key", "smaregi_staff_url").maybeSingle();
      const tpl = (tplRow?.value ?? "").trim();
      const { data: usRows } = await sb.from("user_stores").select("stores(name)").eq("user_id", target.id);
      const storeNames = (usRows ?? []).map((r) => r.stores?.name).filter(Boolean).join("・") || "所属未設定";
      let text = `🐔 ご入社ありがとうございます！勤怠・給与管理のため、スマレジ・タイムカードのご登録をお願いいたします。\n\n所属店舗: ${storeNames}`;
      if (prof?.smaregi_staff_id) {
        text += tpl ? `\n\n▼ こちらからご登録ください\n${tpl.replace("{ID}", prof.smaregi_staff_id)}` : `\n\n（従業員ID: ${prof.smaregi_staff_id}）`;
      } else {
        text += `\n\n※スマレジ側の登録がまだのため、準備ができ次第あらためてご案内します`;
      }
      text += `\n\nご不明な点があれば、本部までお気軽にご連絡ください。`;
      if (!target.line_user_id) {
        return json({
          ok: false,
          error: "この方はまだLINEが連携されていません",
          fallback_text: text
        }, 400);
      }
      const au = await auditBegin(sb, {
        action: "onboarding_invite",
        actor: puid,
        targetKind: "user",
        targetId: target.id,
        text
      });
      if (au.duplicate) return json({
        ok: false,
        error: "同じ案内を、直前に送っています。少し待ってから、確かめてください"
      }, 409);
      const sent = await linePush(token, target.line_user_id, text);
      if (!sent.ok) {
        await auditEnd(sb, au.id, "failed", `LINE ${sent.status}`);
        return json({
          ok: false,
          error: `LINEの応答: ${sent.status} ${sent.body}`,
          fallback_text: text
        }, 400);
      }
      await auditEnd(sb, au.id, "ok", null);
      return json({
        ok: true
      });
    }
    // ---------------- 3) アプリからの操作（ログイン必須） ----------------
    const uid = await verifiedUid(req, sb);
    if (!uid) return json({
      ok: false,
      error: "ログインが必要です"
    }, 401);
    const { data: me } = await sb.from("users").select("is_active").eq("id", uid).maybeSingle();
    const { data: allowed } = await sb.rpc("has_feature", {
      p_user: uid,
      p_feature: "recruit"
    });
    if (!me?.is_active || !allowed) {
      await auditDenied(sb, String(body.action ?? "").slice(0, 40), uid, "applicant", String(body.applicant_id ?? ""), "denied", "採用の権限なし・または在籍でない");
      return json({
        ok: false,
        error: "権限がありません"
      }, 403);
    }
    if (body.action === "test") {
      if (!token) return json({
        ok: false,
        error: "チャネルアクセストークンが未設定です"
      }, 400);
      const res = await fetch("https://api.line.me/v2/bot/info", {
        headers: {
          Authorization: `Bearer ${token}`
        }
      });
      const info = await res.json().catch(()=>({}));
      if (!res.ok) {
        // うまくいかないときの手がかり（値そのものは出さず、長さと形だけ知らせる）
        const hint = token.length <= 40 ? `貼り付けたトークンが${token.length}文字しかありません。チャネルシークレット（32文字）を①に貼っていませんか？` : `トークンは${token.length}文字です（通常170文字前後）。LINE Developersの「コピー」ボタンで取り直して貼り替えてください`;
        return json({
          ok: false,
          error: `LINEの応答: ${res.status} … ${hint}`,
          tokenLen: token.length,
          secretLen: secret.length
        }, 400);
      }
      return json({
        ok: true,
        name: info.displayName ?? "",
        basicId: info.basicId ?? ""
      });
    }
    // 2026-11-30: 送る前の確認用。応募者に連携中の LINE の表示名と写真を返す（送らない）。見られる人の決まりは push と同じ
    if (body.action === "applicant_profile") {
      const aid = String(body.applicant_id ?? "").trim();
      if (!UUID_RE.test(aid)) return json({ ok: false, error: "指定が不正です" }, 400);
      const { data: ap } = await sb.from("applicants").select("id,line_user_id,store_id,line_linked_at").eq("id", aid).maybeSingle();
      if (!ap) return json({ ok: false, error: "応募者が見つかりません" }, 404);
      const { data: canSee } = await sb.rpc("can_see_applicant", { p_user: uid, p_store: ap.store_id ?? null });
      if (!canSee) return json({ ok: false, error: "この応募者を見る権限がありません" }, 403);
      if (!ap.line_user_id) return json({ ok: true, linked: false });
      if (!token) return json({ ok: false, error: "チャネルアクセストークンが未設定です" }, 400);
      const res = await fetch(`https://api.line.me/v2/bot/profile/${encodeURIComponent(ap.line_user_id)}`, { headers: { Authorization: `Bearer ${token}` } });
      const p = await res.json().catch(() => null);
      if (!res.ok || !p) return json({ ok: false, linked: true, linked_at: ap.line_linked_at, error: `LINE の名前を取得できません（${res.status}）` });
      return json({ ok: true, linked: true, linked_at: ap.line_linked_at, display_name: String(p.displayName ?? ""), picture_url: typeof p.pictureUrl === "string" && p.pictureUrl.startsWith("https://") ? p.pictureUrl : null });
    }
    if (body.action === "push") {
      if (!token) return json({
        ok: false,
        error: "チャネルアクセストークンが未設定です"
      }, 400);
      if (typeof body.text !== "string" || typeof body.applicant_id !== "string" || !UUID_RE.test(body.applicant_id.trim())) {
        await auditDenied(sb, "push", uid, "applicant", String(body.applicant_id ?? ""), "invalid", "形式が不正");
        return json({
          ok: false,
          error: "送信の内容が不正です"
        }, 400);
      }
      const text = String(body.text ?? "").trim();
      if (!text) return json({
        ok: false,
        error: "本文が空です"
      }, 400);
      if (text.length > LINE_TEXT_MAX) return json({
        ok: false,
        error: `本文が長すぎます（${LINE_TEXT_MAX}文字まで）`
      }, 400);
      const { data: ap } = await sb.from("applicants").select("id,name,line_user_id,store_id").eq("id", body.applicant_id.trim()).maybeSingle();
      if (!ap) return json({
        ok: false,
        error: "応募者が見つかりません"
      }, 404);
      // 応募者ごとの確かめ: 画面でその応募者を見られる人だけが送れる（採用の権限＋全店／社長・本部／その店舗の所属）
      const { data: canSee } = await sb.rpc("can_see_applicant", {
        p_user: uid,
        p_store: ap.store_id ?? null
      });
      if (!canSee) {
        await auditDenied(sb, "push", uid, "applicant", ap.id, "denied", "この応募者を見られる権限がない");
        return json({
          ok: false,
          error: "この応募者へ送る権限がありません"
        }, 403);
      }
      if (!ap.line_user_id) return json({
        ok: false,
        error: "この応募者はまだLINEが連携されていません"
      }, 400);
      const au = await auditBegin(sb, {
        action: "push",
        actor: uid,
        targetKind: "applicant",
        targetId: ap.id,
        text
      });
      if (au.duplicate) return json({
        ok: false,
        error: "同じ文面を、直前に送っています。少し待ってから、やり取りを確かめてください"
      }, 409);
      const sent = await linePush(token, ap.line_user_id, text);
      if (!sent.ok) {
        await auditEnd(sb, au.id, "failed", `LINE ${sent.status}`);
        return json({
          ok: false,
          error: `LINEの応答: ${sent.status} ${sent.body}`
        }, 400);
      }
      await auditEnd(sb, au.id, "ok", null);
      const { data: msgId } = await sb.rpc("line_log_out", {
        p_secret: intakeSecret,
        p_applicant: ap.id,
        p_text: text
      });
      // やり取りの行に、送った人を残す（今までは空だった）
      if (msgId) await sb.from("applicant_messages").update({
        sent_by: uid
      }).eq("id", msgId).is("sent_by", null);
      return json({
        ok: true
      });
    }
    return json({
      ok: false,
      error: "unknown action"
    }, 400);
  } catch (e) {
    return json({
      ok: false,
      error: String(e)
    }, 500);
  }
});
