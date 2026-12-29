// コース管理の操作の中身（2026-12-24）。index.ts から呼ぶ（テストできるように分けてある）。
// 権限: 見る＝店長（自分の店）・本部・社長（自分の法人）／変える＝本部・社長だけ。判定はすべてここ（サーバー）で行う。
// deno-lint-ignore-file no-explicit-any
import { type Caller, GbpError, type Sb, sha256Hex, storesWithCorp, type StoreCorp } from "../_shared/gbp.ts";
import { allWarnings, blockers, cardOf, checkCrop, cropNote, initialCrop, outSize, PHOTO, sameShape, listView, MEDIA, MEDIA_OPS, mediaOverrides, linkPlan, matchCourses, mediaUse, brandOfCred, outsideOf, outsideView, baseFix, phaseOf, photosFor, preview, sameText, snapshotOf, stateOf, termsOf, LOGIN_MEDIA, carryOver, follow } from "./formats.ts";

const isUuid = (v: unknown) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v ?? ""));
const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("crs db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };
// 監査には、本文を入れない
const audit = (sb: Sb, user: string, action: string, detail: Record<string, unknown> = {}) => sb.from("gbp_audit").insert({ user_id: user, action, detail });
const adminOnly = (c: Caller) => { if (!c.admin) throw new GbpError(403, "コースを変えられるのは、社長・本部だけです"); };
const nowIso = () => new Date().toISOString();
const today = () => new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10); // 日本の今日
const conflict = () => new GbpError(409, "ほかの人が先に直しました。読み直してから、もう一度直してください", "conflict");
const overlap = () => new GbpError(400, "同じコースの別の内容と、期間が重なっています", "overlap");
const notPast = (course: any) => { if (phaseOf(course, today()) === "past") bad("過去の内容は変えられません。『この内容でもう一度出す』を使ってください"); };

const TEXT: [string, string, number][] = [["name", "コース名", 60], ["headline", "目玉", 100], ["prefix", "季節の言葉", 60], ["description", "説明", 2000],
  ["dishes_note", "料理のあとの文", 1000], ["top_note", "料理の前の文", 1000], ["caution", "注意事項", 1000], ["question", "予約時の質問", 500], ["match_word", "予約と合わせる言葉", 60]];
const COLS = [...TEXT.map((x) => x[0]), "brand_id", "price_in", "list_price_in", "drink_plan_id", "stay_minutes", "min_people", "max_people", "net_reservation", "photo_url", "status", "starts_on", "ends_on", "sort_order"];

const str = (v: unknown, label: string, max: number) => {
  const s = String(v ?? "").replace(/\r\n?/g, "\n").trim();
  if (s.length > max) bad(`${label}は${max}字までです`);
  return s;
};
const int = (v: unknown, label: string, min: number, max: number): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) bad(`${label}は${min}〜${max}の数字にしてください`);
  return n;
};
const day = (v: unknown, label: string): string | null => {
  if (!v) return null;
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) bad(`${label}の日付が正しくありません`);
  return s;
};
const mediaBase = () => `${(Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "")}/storage/v1/object/public/gbp-media/`;
export function okPhoto(url: string): boolean { // 自分のところの gbp-media の写真だけ
  const base = mediaBase();
  return url.startsWith(base) && /^\d{4}-\d{2}\/[0-9a-f-]{36}\.(jpg|png)$/.test(url.slice(base.length));
}

// ---- 読み込み ----
type Ctx = { stores: StoreCorp[]; brands: any[] };
// brands は、自分の法人の全店の分（点検で、ほかの店の場所の言葉を見るため。画面には自分の店の分だけ返す）
async function context(sb: Sb, c: Caller): Promise<Ctx> {
  const stores = await storesWithCorp(sb);
  const ids = stores.filter((s) => c.storeIds.includes(s.id) || (s.corporationId && c.corpIds.includes(s.corporationId))).map((s) => s.id);
  const brands = ids.length ? ck(await sb.from("shukyaku_brands").select("id,store_id,name,customer_area,review_menu,is_active").in("store_id", ids)) as any[] : [];
  return { stores, brands };
}
const corpOf = (x: Ctx, storeId: string) => x.stores.find((s) => s.id === storeId)?.corporationId ?? null;
const brandsOfCorp = (x: Ctx, storeId: string) => { const corp = corpOf(x, storeId); return x.brands.filter((b) => b.store_id === storeId || (corp && corpOf(x, b.store_id) === corp)); };
async function needCourse(sb: Sb, c: Caller, id: unknown): Promise<any> {
  const x: any = isUuid(id) ? ck(await sb.from("crs_courses").select("*").eq("id", id as string).maybeSingle()) : null;
  if (!x || !c.storeIds.includes(x.store_id)) throw new GbpError(403, "このコースは操作できません");
  return x;
}
async function partsOf(sb: Sb, course: any) {
  const [ds, ls, dr] = await Promise.all([
    sb.from("crs_dishes").select("seq,name,note,offset_minutes,station").eq("course_id", course.id).order("seq"),
    sb.from("crs_media_listings").select("*").eq("course_id", course.id),
    course.drink_plan_id ? sb.from("crs_drink_plans").select("*").eq("id", course.drink_plan_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
  ]);
  return { dishes: ck(ds) as any[], listings: ck(ls) as any[], drink: ck(dr) as any };
}
const warnsOf = (x: Ctx, course: any, dishes: any[], listings: any[], family: any[]) =>
  allWarnings(course, dishes, listings, brandsOfCorp(x, course.store_id), today(), family);

// 多くの行を読むときは、コースを分けて読む（1回で返る行数に上限があるため）
async function byCourse(sb: Sb, table: string, cols: string, ids: string[], order: string, ascending = true): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 40) out.push(...ck(await sb.from(table).select(cols).in("course_id", ids.slice(i, i + 40)).order(order, { ascending })) as any[]);
  return out;
}
// 同じコースの内容の全部と、その入れた記録（新しい順。本文は読まない）
async function familyData(sb: Sb, course: any) {
  const family = course.family_id ? ck(await sb.from("crs_courses").select("*").eq("family_id", course.family_id)) as any[] : [course];
  const logs = await byCourse(sb, "crs_publish_log", "id,course_id,media,kind,at,by_user", family.map((k) => k.id), "at", false);
  return { family, logs: logs.sort((a, b) => String(b.at).localeCompare(String(a.at))) };
}

function needMedia(m: unknown): string {
  const k = String(m ?? "");
  if (!Object.hasOwn(MEDIA, k)) bad("この媒体は準備中です");
  return k;
}
async function sheet(sb: Sb, course: any, media: string) {
  const p = await partsOf(sb, course), listing = p.listings.find((l) => l.media === media) ?? null;
  const items = preview(media, course, p.dishes, p.drink, listing)!;
  return { ...p, listing, items, sig: await sha256Hex(JSON.stringify(snapshotOf(items))) };
}
async function saveListing(sb: Sb, courseId: string, media: string, listing: any, row: Record<string, unknown>) {
  if (listing) ck(await sb.from("crs_media_listings").update(row).eq("id", listing.id));
  else ck(await sb.from("crs_media_listings").insert({ course_id: courseId, media, overrides: {}, ...row }));
}

// 「入れた」の記録。同じコースの時期違いの全部に、同じ記録を付ける（媒体にあるのは1つだけなので）
async function record(sb: Sb, course: any, media: string, snapshot: Record<string, unknown>, mediaNo: string | null | undefined, by: string) {
  const f = await familyData(sb, course), ids = f.family.map((k) => k.id), at = nowIso();
  const row = { published_snapshot: snapshot, published_at: at, published_by: by, removed_at: null, ...(mediaNo ? { media_course_id: mediaNo } : {}) };
  const have = ck(await sb.from("crs_media_listings").select("course_id").in("course_id", ids).eq("media", media)) as any[];
  if (have.length) ck(await sb.from("crs_media_listings").update(row).in("course_id", ids).eq("media", media));
  const missing = ids.filter((id) => !have.some((l) => l.course_id === id));
  if (missing.length) ck(await sb.from("crs_media_listings").insert(missing.map((course_id) => ({ course_id, media, overrides: {}, ...row }))));
  ck(await sb.from("crs_publish_log").insert({ course_id: course.id, media, kind: "published", snapshot, at, by_user: by }));
}

// ---- 媒体の読み書き（お店のパソコンに頼む）----
const PUSH_ENV: Record<string, string> = { tabelog: "TABELOG_PUSH", gnavi: "GNAVI_PUSH", hotpepper: "HOTPEPPER_PUSH", retty: "RETTY_PUSH" };
const NO = /^[A-Za-z0-9_-]{1,40}$/; // 媒体のコースの番号（ホットペッパーは d03 の形）
const pushReady = (media: string) => Deno.env.get(PUSH_ENV[media]) === "on";
// 公開の予約が入っている間は、その媒体に何も入れない（ホットペッパー: 全店のコースが 2027-01-01 0:00 の公開予約中。下書きを変えると、予約の中身が変わるおそれがある）
export const HOLD: Record<string, string> = { hotpepper: "2027-01-01" };
export const holdOf = (media: string, t = today()): string | null => HOLD[media] && t < HOLD[media] ? HOLD[media] : null;
const notHeld = (media: string) => { const d = holdOf(media); if (d) bad(`${mediaName(media)}は、${Number(d.slice(5, 7))}月${Number(d.slice(8))}日の公開の予約が入っているので、その日まで入れられません`); };
const mediaName = (media: string) => (MEDIA as any)[media].name as string;
const needPushMedia = (m: unknown): string => {
  const k = String(m ?? "tabelog");
  if (!Object.hasOwn(PUSH_ENV, k)) bad("この媒体は準備中です");
  return k;
};
const busyMsg = "いま、この看板の媒体を読み書きしているところです。終わってから、もう一度押してください";
async function needAccount(sb: Sb, c: Caller, id: unknown): Promise<any> {
  const a: any = isUuid(id) ? ck(await sb.from("crs_media_accounts").select("*").eq("id", id as string).maybeSingle()) : null;
  if (!a || !a.is_active || !Object.hasOwn(PUSH_ENV, a.media) || !c.storeIds.includes(a.store_id)) throw new GbpError(403, "このアカウントは操作できません");
  return a;
}
// コースに対応するアカウント。看板が指定されていないときは、お店に1つだけならそれ
async function accountOf(sb: Sb, course: any, media: string): Promise<any> {
  const all = ck(await sb.from("crs_media_accounts").select("*").eq("store_id", course.store_id).eq("media", media).eq("is_active", true)) as any[];
  return all.find((a) => a.brand_id === course.brand_id) ?? (!course.brand_id && all.length === 1 ? all[0] : null);
}
const lastJob = async (sb: Sb, accountId: string, kind?: string): Promise<any> => {
  let q = sb.from("crs_push_jobs").select("*").eq("account_id", accountId);
  if (kind) q = q.eq("kind", kind);
  return (ck(await q.order("created_at", { ascending: false }).limit(1)) as any[])[0] ?? null;
};
const currentOf = async (sb: Sb, accountId: string, no: string): Promise<any> =>
  ck(await sb.from("crs_media_current").select("*").eq("account_id", accountId).eq("media_course_id", no).maybeSingle());
async function addJob(sb: Sb, row: Record<string, unknown>): Promise<string> {
  // 順番待ち・実行中は、読み取りと並べ替えはアカウントごとに1つ、入れる仕事はコースの番号ごとに1つ（ログインの確かめはログインごと）
  let q = sb.from("crs_push_jobs").select("id").in("status", ["queued", "running"]);
  q = row.account_id ? q.eq("account_id", row.account_id as string).eq("kind", row.kind as string) : q.eq("login_id", row.login_id as string).eq("kind", "discover");
  if (["update", "photo", "show"].includes(row.kind as string)) q = q.eq("media_course_id", row.media_course_id as string);
  const busy = ck(await q) as any[];
  if (busy.length) bad(busyMsg);
  const r = await sb.from("crs_push_jobs").insert({ ...row, status: "queued", created_at: nowIso() }).select("id").single();
  if ((r.error as any)?.code === "23505") bad(busyMsg);
  return (ck(r) as any).id;
}
// 画面に返す仕事の形（本文は返さない）
const jobView = (j: any) => j && ({
  id: j.id, kind: j.kind, status: j.status, courseId: j.course_id ?? null, errorKind: j.error_kind ?? null, error: j.error ?? null,
  ...(j.kind === "show" ? { on: j.changes?.on === true } : {}),
  verified: ["update", "sort", "photo", "show"].includes(j.kind) && j.status === "done" ? j.result?.verified === true : null, createdAt: j.created_at, finishedAt: j.finished_at ?? null,
});
// 入れ終わって確かめられた仕事は、「入れた」の記録を1回だけ残す
async function applyJob(sb: Sb, j: any) {
  if (!j || !j.course_id || j.kind !== "update" || j.status !== "done" || j.result?.verified !== true || j.applied_at) return;
  const mine = ck(await sb.from("crs_push_jobs").update({ applied_at: nowIso() }).eq("id", j.id).is("applied_at", null).select("id")) as any[];
  if (!mine.length) return;
  try {
    const course = ck(await sb.from("crs_courses").select("*").eq("id", j.course_id).maybeSingle()) as any;
    const account = ck(await sb.from("crs_media_accounts").select("*").eq("id", j.account_id).maybeSingle()) as any;
    if (!course || !account) return;
    const media = account.media, s = await sheet(sb, course, media), cur = await currentOf(sb, j.account_id, j.media_course_id);
    const fields = j.result?.fields ?? cur?.fields;
    const now: Record<string, string> = fields ? MEDIA_OPS[media as "tabelog"].values(fields, j.result?.listed ?? cur?.listed ?? true) : {};
    // 入れなかった項目は、今の食べログの値を記録する（違いがあれば「変更あり」のまま）
    const snapshot = Object.fromEntries(s.items.map((i: any) => {
      const v = Object.hasOwn(j.changes ?? {}, i.key) ? j.changes[i.key] : Object.hasOwn(now, i.key) ? now[i.key] : i.value;
      return [i.key, sameText(v, i.value) ? i.value : v];
    }));
    await record(sb, course, media, snapshot, j.media_course_id, j.created_by);
    // 下げてあるコース（出さない設定）の文を、日にちの予約などで直したとき。載ったことにはしない
    if (s.listing?.enabled === false && j.result?.listed === false) ck(await sb.from("crs_media_listings").update({ removed_at: nowIso() }).in("course_id", (await familyData(sb, course)).family.map((k) => k.id)).eq("media", media));
    await audit(sb, j.created_by, "crs_push_applied", { course_id: course.id, job_id: j.id, keys: Object.keys(j.changes ?? {}) });
  } catch (e) {
    await sb.from("crs_push_jobs").update({ applied_at: null }).eq("id", j.id); // 次に見に来たときに、やり直す
    throw e;
  }
}
// 画面の上に出す、最近の仕事（待っている・動いている物と、15分以内に終わった物）
async function recentJobs(sb: Sb, accounts: any[]): Promise<any[]> {
  if (!accounts.length) return [];
  const rows = ck(await sb.from("crs_push_jobs").select("*").in("account_id", accounts.map((a) => a.id)).order("created_at", { ascending: false }).limit(200)) as any[];
  const since = new Date(Date.now() - 15 * 6e4).toISOString();
  // 毎日の自動の読み取り（頼んだ人が空）は、進み具合に出さない
  return rows.filter((j) => !(j.kind === "read" && !j.created_by)).filter((j) => ["queued", "running"].includes(j.status) || (["done", "failed"].includes(j.status) && String(j.finished_at ?? "") > since));
}
const recentView = (j: any, accounts: any[]) => {
  const a = accounts.find((z) => z.id === j.account_id);
  return { ...jobView(j), accountId: a.id, storeId: a.store_id, media: a.media };
};
// 並べ替えの途中なら、これから並ぶ順（{番号: 順番}）
const orderAhead = (jobs: any[], accountId: string): Record<string, number> | null => {
  const j = jobs.find((z) => z.kind === "sort" && z.account_id === accountId && ["queued", "running"].includes(z.status));
  return j ? Object.fromEntries((j.changes?.order ?? []).map((no: unknown, i: number) => [String(no), i])) : null;
};
const lf = (v: unknown) => String(v ?? "").replace(/\r\n?/g, "\n");
// そのコースの媒体の今の値と、台帳との違い
async function compare(sb: Sb, course: any, media: string) {
  const name = mediaName(media), ops = MEDIA_OPS[media as "tabelog"];
  const s = await sheet(sb, course, media), account = await accountOf(sb, course, media), no = String(s.listing?.media_course_id ?? "");
  const base = { accountId: account?.id ?? null, mediaCourseId: no || null, pushReady: pushReady(media), sig: s.sig, blockers: [] as string[], enabled: s.listing?.enabled !== false };
  if (!account) return { ...base, reason: `この看板の${name}は、まだ登録されていません`, items: [], readAt: null, job: null };
  // 画面を閉じたあとに終わった分も、ここで記録する
  const done = ck(await sb.from("crs_push_jobs").select("*").eq("account_id", account.id).eq("kind", "update").eq("status", "done").is("applied_at", null)) as any[];
  for (const j of done) await applyJob(sb, j);
  // ほかのコースの仕事には引きずられない。このコースの入れる仕事と、読み取り、順番待ち・実行中の並べ替えだけを見る
  const active = (j: any) => j.status === "queued" || j.status === "running";
  const recent = (ck(await sb.from("crs_push_jobs").select("*").eq("account_id", account.id).order("created_at", { ascending: false }).limit(200)) as any[])
    .filter((j) => j.kind === "read" || (j.kind === "sort" && active(j)) || (["update", "show"].includes(j.kind) && j.course_id === course.id));
  const job = recent.find(active) ?? recent[0] ?? null;
  const out = { ...base, hold: holdOf(media), job: jobView(job), canShow: SHOW.includes(media) && pushReady(media) && !holdOf(media) };
  if (!no) return { ...out, reason: `${name}のコースの番号がありません。下の「${name}のコースの番号」を入れて「入れ終わった」を押すか、「媒体から取り込む」を使ってください`, items: [], readAt: null };
  const cur = await currentOf(sb, account.id, no);
  if (!cur) return { ...out, reason: `このコースの${name}の内容は、まだ読んでいません`, items: [], readAt: null };
  const now: Record<string, string> = ops.values(cur.fields, cur.listed);
  const direct = outsideOf(media, s.items, s.listing, cur, cur.read_at)?.items.map((i: any) => i.key) ?? []; // 媒体で直接直された項目
  const items = s.items.filter((i: any) => Object.hasOwn(now, i.key)).map((i: any) => ({
    key: i.key, label: i.label, outside: direct.includes(i.key), ledger: i.value, differs: !sameText(i.value, now[i.key]), writable: ops.writable(i.key),
    // 書ける欄は、読んだままの値（入れる前の確かめに使う）
    current: ops.writable(i.key) ? String(cur.fields[i.key] ?? "").replace(/\r\n?/g, "\n") : now[i.key],
  }));
  // now = 今の媒体の値（見くらべ用）、raw = 書ける欄の、読んだままの値（入れる前の確かめ用）
  const raw = Object.fromEntries(Object.entries(cur.fields).filter(([k]) => ops.writable(k)).map(([k, v]) => [k, lf(v)]));
  return { ...out, blockers: blockers(s.items, now), reason: null, items, readAt: cur.read_at, listed: cur.listed, now, raw };
}

// 「食べログに入れる」仕事を1件作る（1つのコースでも、まとめてでも、同じ点検）
async function requestPush(sb: Sb, c: Caller, course: any, media: string, b: any): Promise<string> {
  const ops = MEDIA_OPS[media as "tabelog"];
  if (!pushReady(media)) bad(`${mediaName(media)}への自動入力は、まだ使えません（準備中）`);
  notHeld(media);
  notPast(course);
  const s = await sheet(sb, course, media), account = await accountOf(sb, course, media), no = String(s.listing?.media_course_id ?? "");
  if (b.sig !== s.sig) throw conflict();
  if (s.listing?.enabled === false) bad("このコースは、この媒体に出さない設定です");
  if (!account || !NO.test(no)) bad(`${mediaName(media)}のコースの番号がありません`);
  const cur = await currentOf(sb, account.id, no);
  if (!cur) bad("先に「今の掲載を読む」を押してください");
  const ng = blockers(s.items, ops.values(cur.fields, cur.listed));
  if (ng.length) bad(ng.join("／"));
  const keys = [...new Set((Array.isArray(b.keys) ? b.keys : []).map(String))] as string[];
  if (!keys.length || keys.some((k) => !ops.writable(k) || !s.items.some((i: any) => i.key === k))) bad("入れる項目を選んでください");
  const changes: Record<string, string> = {}, expected: Record<string, string> = {};
  for (const k of keys) {
    if (typeof b.expected?.[k] !== "string" || lf(b.expected[k]) !== lf(cur.fields[k])) throw conflict();
    expected[k] = lf(b.expected[k]);
    changes[k] = String(s.items.find((i: any) => i.key === k)?.value ?? ""); // 本文は画面から受け取らない
  }
  const id = await addJob(sb, { account_id: account.id, kind: "update", course_id: course.id, media_course_id: no, changes, expected, created_by: c.id });
  await audit(sb, c.id, "crs_push_request", { course_id: course.id, job_id: id, keys });
  // もう入れることになったので、予定の直しでつまずいても、ここでは止めない
  await syncPlan(sb, course, media, keys).catch((e) => console.error("crs plan", (e as Error).message));
  return id;
}

// ---- お客様に出す・下げる ----
// 媒体に頼んでよい媒体。本物で試して、よければ増やす。止めるときは空にする
export const SHOW: string[] = ["tabelog", "gnavi", "retty"]; // 2026-12-29 本物で試して、全店に開けた
async function requestShow(sb: Sb, c: Caller, course: any, media: string, on: boolean): Promise<string> {
  const ops = MEDIA_OPS[media as "tabelog"], name = mediaName(media);
  if (!SHOW.includes(media) || !pushReady(media)) bad(`${name}に出す・下げるのは、まだ準備中です`);
  notHeld(media);
  if (on && phaseOf(course, today()) !== "now") bad("出せるのは、今の内容だけです。今の内容を開いてから押してください");
  const s = await sheet(sb, course, media), account = await accountOf(sb, course, media), no = String(s.listing?.media_course_id ?? "");
  if (!account || !NO.test(no)) bad(`${name}のコースの番号がありません`);
  const login: any = account.login_id ? ck(await sb.from("crs_media_logins").select("status").eq("id", account.login_id).maybeSingle()) : null;
  if (login?.status === "failed") bad(loginFailed);
  const cur = await currentOf(sb, account.id, no);
  if (!cur) bad(`${name}の今の内容を、まだ読んでいません。「読み直す」を押してください`);
  if (cur.listed === on) bad(on ? `もう${name}に出ています。読み直してください` : `もう${name}から下げてあります。読み直してください`);
  // 並べ替えの途中に数が変わると、並べ替えが止まる
  if ((ck(await sb.from("crs_push_jobs").select("id").eq("account_id", account.id).eq("kind", "sort").in("status", ["queued", "running"])) as any[]).length) bad(`${name}の並び順を変えているところです。終わってから、もう一度押してください`);
  if (!on && (await listedRows(sb, account.id)).rows.length < 2) bad(`${name}でお客様に見えているコースが、これ1つだけなので、下げられません`);
  const now: Record<string, string> = ops.values(cur.fields, on), has = (i: any) => Object.hasOwn(now, i.key);
  // 古い値段や文のまま、お客様に見せない。「掲載」の欄は、出したあとの値で記録する
  const old = on ? s.items.filter((i: any) => ops.writable(i.key) && has(i) && !sameText(i.value, now[i.key])).map((i: any) => i.label) : [];
  if (old.length) bad(`${name}に残っている内容が、管理システムと違います（${old.slice(0, 4).join("・")}${old.length > 4 ? "など" : ""}）。${s.listing?.enabled === false ? `「このコースを${name}に出す」に印を付けて、` : "先に"}「保存して媒体に入れる」でそろえてから、出してください`);
  const snapshot = Object.fromEntries(s.items.map((i: any) => [i.key, has(i) && !sameText(now[i.key], i.value) ? now[i.key] : i.value]));
  const id = await addJob(sb, { account_id: account.id, kind: "show", course_id: course.id, media_course_id: no, changes: { on }, expected: on ? { snapshot } : {}, created_by: c.id });
  await audit(sb, c.id, "crs_show_request", { course_id: course.id, job_id: id, media, on });
  return id;
}

// ---- 決まった日に入れる予定（crs_scheduled_changes）を、直した内容に合わせる ----
const planRows = async (sb: Sb, accountId: string, no: string): Promise<any[]> =>
  (ck(await sb.from("crs_scheduled_changes").select("*").eq("account_id", accountId).eq("media_course_id", no).eq("kind", "update").is("queued_at", null)) as any[]);
// 同じコースの、いちばん近い「これから」の内容
async function nextOf(sb: Sb, course: any): Promise<any> {
  if (phaseOf(course, today()) === "next") return course;
  if (!course.family_id) return null;
  const all = ck(await sb.from("crs_courses").select("*").eq("family_id", course.family_id)) as any[];
  return all.filter((k) => phaseOf(k, today()) === "next").sort((a, b) => String(a.apply_from).localeCompare(String(b.apply_from)))[0] ?? null;
}
// keys の欄だけ、予定を作り直す（ほかの欄はさわらない）。make = 予定がまだ無ければ作る
// expected（その日に媒体に入っているはずの値）は、今日の分が媒体に入ったときに、データベースの側（crs_plan_follow）が新しくする
async function syncPlan(sb: Sb, course: any, media: string, keys: string[], make = false, moveFrom?: string): Promise<string | null> {
  if (media === "hotpepper") return null; // ホットペッパーは人がログインするので、決まった日には入らない
  const next = await nextOf(sb, course), account = await accountOf(sb, course, media), ops = MEDIA_OPS[media as "tabelog"];
  const s = next ? await sheet(sb, next, media) : null, mine = s?.listing ?? (ck(await sb.from("crs_media_listings").select("*").eq("course_id", course.id).eq("media", media)) as any[])[0];
  const no = String(mine?.media_course_id ?? "");
  if (!account || !NO.test(no)) return null;
  const rows = await planRows(sb, account.id, no), on = next?.apply_from;
  const row = rows.find((r) => next ? r.run_on === (moveFrom ?? on) : true) ?? null;
  if (!row && !(make && next)) return null;
  const cur = await currentOf(sb, account.id, no);
  if (!cur) return null;
  const now: Record<string, string> = ops.values(cur.fields, cur.listed);
  const going = (ck(await sb.from("crs_push_jobs").select("changes").eq("account_id", account.id).eq("kind", "update").eq("media_course_id", no).in("status", ["queued", "running"])) as any[])[0]?.changes ?? {};
  const changes = { ...(row?.changes ?? {}) }, expected = { ...(row?.expected ?? {}) };
  for (const k of new Set(keys)) {
    if (!ops.writable(k) || !Object.hasOwn(cur.fields, k)) continue;
    const then = Object.hasOwn(going, k) ? String(going[k]) : now[k] ?? lf(cur.fields[k]); // その日の前に、媒体に入っている値
    let want: string | null;
    if (next) want = s!.items.some((i: any) => i.key === k) ? String(s!.items.find((i: any) => i.key === k)!.value ?? "") : null;
    else want = Object.hasOwn(changes, k) ? follow(now[k] ?? "", then, changes[k]) ?? changes[k] : null; // 次の内容が無い予定（注意書きを外すだけなど）は、同じ直しを当てる
    if (want === null || sameText(want, then)) { delete changes[k]; delete expected[k]; } else { changes[k] = want; expected[k] ??= lf(cur.fields[k]); }
  }
  if (next && s!.listing?.enabled === false) for (const k of Object.keys(changes)) { delete changes[k]; delete expected[k]; }
  if (!Object.keys(changes).length) { if (row) ck(await sb.from("crs_scheduled_changes").delete().eq("id", row.id).is("queued_at", null)); return null; }
  if (row) ck(await sb.from("crs_scheduled_changes").update({ changes, expected, ...(next ? { run_on: on } : {}) }).eq("id", row.id).is("queued_at", null));
  else ck(await sb.from("crs_scheduled_changes").insert({ run_on: on, account_id: account.id, course_id: next.id, media_course_id: no, kind: "update", changes, expected }));
  return next ? on : row.run_on;
}

// ---- 1つの画面で直す（統一の内容と、媒体ごとの内容）----
const overOf = (listings: any[]) => Object.fromEntries(Object.keys(MEDIA).map((m) => [m, listings.find((l) => l.media === m)?.overrides ?? {}]));
const same = (a: unknown, b: unknown) => { const f = (o: any) => JSON.stringify(Object.entries(o ?? {}).sort(([x], [y]) => x < y ? -1 : 1)); return f(a) === f(b); };
async function editData(sb: Sb, course: any) {
  const medias = Object.keys(PUSH_ENV), media: Record<string, any> = {};
  await Promise.all(medias.map(async (m) => {
    const d: any = await compare(sb, course, m), plan = d.accountId && d.mediaCourseId ? (await planRows(sb, d.accountId, d.mediaCourseId))[0] ?? null : null;
    media[m] = { accountId: d.accountId, no: d.mediaCourseId, pushReady: d.pushReady, hold: holdOf(m), reason: d.reason, readAt: d.readAt, listed: d.listed ?? null, canShow: d.canShow === true, job: d.job, now: d.now ?? null, raw: d.raw ?? {},
      outside: d.items.filter((i: any) => i.outside).map((i: any) => i.key), plan: plan && { on: plan.run_on, changes: plan.changes } };
  }));
  const next = phaseOf(course, today()) === "now" ? await nextOf(sb, course) : null, p = next && await partsOf(sb, next);
  return { media, next: next && { id: next.id, from: next.apply_from, course: next, dishes: p!.dishes, over: overOf(p!.listings) } };
}
async function saveAll(sb: Sb, c: Caller, b: any) {
  const input = b.course ?? {}, x = await context(sb, c), old = input.id ? await needCourse(sb, c, input.id) : null;
  const storeId = old ? old.store_id : String(input.store_id ?? "");
  if (!c.storeIds.includes(storeId)) throw new GbpError(403, "このお店は操作できません");
  if (old) notPast(old);
  const row = await courseRow(sb, x, storeId, input);
  for (const [k, label] of [["apply_from", "この内容を使う最初の日"], ["apply_to", "この内容を使う最後の日"]]) row[k] = k in input ? day(input[k], label) : old?.[k] ?? null;
  if (row.apply_from && row.apply_to && row.apply_from > row.apply_to) bad("この内容を使う最後の日が、最初の日より前になっています");
  const dishes = dishRows(b.dishes), drinkOf = async (id: unknown) => id ? ck(await sb.from("crs_drink_plans").select("*").eq("id", id as string).maybeSingle()) as any : null;
  const p0 = old ? await partsOf(sb, old) : { dishes: [], listings: [], drink: null }, drink = await drinkOf(row.drink_plan_id);

  // 媒体ごとの内容: 開いたときと同じかを確かめてから、直せる欄だけを受け取る
  const sets = new Map<string, any>();
  for (const [m, v] of Object.entries((b.media ?? {}) as Record<string, any>)) {
    needMedia(m);
    const l = p0.listings.find((z) => z.media === m) ?? null;
    if (!same(v.was, l?.overrides ?? {})) throw conflict();
    const next: any = { overrides: {}, enabled: v.enabled !== false, title_prefix: str(v.title_prefix, "コース名の頭に付ける言葉", 60).replace(/\n/g, ""), extra_text: str(v.extra_text, "内容の最初に足す文", 500) };
    const items = preview(m, row, dishes, drink, { published_snapshot: l?.published_snapshot, overrides: v.overrides })!;
    for (const [k, t] of Object.entries((v.overrides ?? {}) as Record<string, unknown>)) {
      if (!Object.hasOwn(l?.overrides ?? {}, k) && (k === "photo" || !items.some((i: any) => i.key === k && !i.fixed))) bad("この項目は変えられません");
      next.overrides[k] = str(t, "文", 5000);
    }
    sets.set(m, { listing: l, next });
  }
  const listingAfter = (m: string) => ({ ...(p0.listings.find((z) => z.media === m) ?? {}), ...(sets.get(m)?.next ?? {}) });
  const after = Object.fromEntries(Object.keys(MEDIA).map((m) => [m, preview(m, row, dishes, drink, listingAfter(m))!]));
  // 媒体に入れる分: 画面で見ていた文と、ここで作った文が同じときだけ
  const push = Object.entries((b.push ?? {}) as Record<string, any>);
  for (const [m, v] of push) {
    needPushMedia(m);
    for (const k of Array.isArray(v.keys) ? v.keys : []) if (lf(v.values?.[k]) !== lf(after[m].find((i: any) => i.key === k)?.value)) throw conflict();
  }

  // 次の時期の内容にも、同じだった所を一緒に入れる
  const t0 = old && { course: old, dishes: p0.dishes, drink: p0.drink, over: overOf(p0.listings) }, over1 = Object.fromEntries(Object.keys(MEDIA).map((m) => [m, sets.get(m)?.next.overrides ?? t0?.over[m] ?? {}]));
  const next = old && phaseOf(old, today()) === "now" ? await nextOf(sb, old) : null, pn = next && await partsOf(sb, next);
  const id = await rpcSave(sb, c, { ...row, id: old?.id ?? null, version: old ? Number(input.version) : null, store_id: storeId, dishes });
  for (const [m, v] of sets) {
    const l = v.listing;
    if (l && same(l.overrides, v.next.overrides) && (l.enabled !== false) === v.next.enabled && (l.title_prefix ?? "") === v.next.title_prefix && (l.extra_text ?? "") === v.next.extra_text) continue;
    if (!l && !Object.keys(v.next.overrides).length && v.next.enabled && !v.next.title_prefix && !v.next.extra_text) continue;
    await saveListing(sb, id, m, l, v.next);
  }
  await audit(sb, c.id, "crs_save", { course_id: id, store_id: storeId, new: !old, media: [...sets.keys()] });

  let carried: any = null;
  if (next && pn && t0) {
    const drinks = ck(await sb.from("crs_drink_plans").select("*").in("id", [next.drink_plan_id, row.drink_plan_id].filter(Boolean))) as any[];
    const n0 = { course: next, dishes: pn.dishes, drink: pn.drink, over: overOf(pn.listings) };
    const r: any = carryOver(t0, { course: row, dishes, drink, over: over1 }, n0, (d: unknown) => drinks.find((z) => z.id === d) ?? null);
    carried = { from: next.apply_from, did: r.did, left: r.left, ng: false };
    if (r.did.length) {
      try {
        const lists = new Map(Object.keys(MEDIA).map((m) => [m, pn.listings.find((l: any) => l.media === m) ?? null]));
        const before = Object.fromEntries(Object.keys(MEDIA).map((m) => [m, preview(m, next, pn.dishes, pn.drink, lists.get(m))!]));
        await rpcSave(sb, c, { ...Object.fromEntries(COLS.map((k) => [k, r.course[k] ?? null])), id: next.id, version: next.version, store_id: storeId, dishes: dishRows(r.dishes) });
        for (const [m, l] of lists) if (!same(r.over[m], l?.overrides ?? {})) await saveListing(sb, next.id, m, l, { overrides: r.over[m] });
        const saved = await needCourse(sb, c, next.id); // 保存したあとの内容で、予定を直す
        for (const m of Object.keys(PUSH_ENV)) {
          const now = preview(m, r.course, r.dishes, drinks.find((z) => z.id === r.course.drink_plan_id) ?? null, { ...(lists.get(m) ?? {}), overrides: r.over[m] })!;
          const keys = changedKeys(before[m], now);
          if (keys.length) await syncPlan(sb, saved, m, keys);
        }
      } catch (e) { console.error("crs carry", (e as Error).message); carried.ng = true; }
    }
  }
  const course = await needCourse(sb, c, id), jobs: any[] = [], plans: any[] = [];
  if (old && phaseOf(old, today()) === "next") { // これからの内容を直したとき: もうある予定も一緒に直す。plan に書いた媒体は、予定を作る
    const make: string[] = (Array.isArray(b.plan) ? b.plan : []).map(String);
    for (const m of Object.keys(PUSH_ENV)) {
      const was = preview(m, old, p0.dishes, p0.drink, p0.listings.find((z) => z.media === m) ?? null)!, on = make.includes(m);
      if (on) { const a = await accountOf(sb, course, m), cur = a && await currentOf(sb, a.id, String(listingAfter(m).media_course_id ?? "")), ng = blockers(after[m], cur && MEDIA_OPS[m as "tabelog"].values(cur.fields, cur.listed)); if (ng.length) { plans.push({ media: m, error: ng.join("／") }); continue; } }
      const date = await syncPlan(sb, course, m, on ? after[m].map((i: any) => i.key) : changedKeys(was, after[m]), on, old.apply_from);
      if (on || date) plans.push({ media: m, on: date });
    }
  }
  for (const [m, v] of push) {
    if (!v.keys?.length) continue;
    try { jobs.push({ media: m, jobId: await requestPush(sb, c, course, m, { keys: v.keys, expected: v.expected, sig: (await sheet(sb, course, m)).sig }) }); }
    catch (e) { if (!(e instanceof GbpError)) throw e; jobs.push({ media: m, error: e.message }); }
  }
  return { id, jobs, plans, carried };
}
const changedKeys = (a: any[], b: any[]) => [...new Set([...a, ...b].map((i) => i.key))].filter((k) => (a.find((i) => i.key === k)?.value ?? "") !== (b.find((i) => i.key === k)?.value ?? ""));

// ---- まとめて反映: いま載せているコースのうち、媒体と違う物 ----
const needStore = (c: Caller, id: unknown): string => {
  const s = String(id ?? "");
  if (!c.storeIds.includes(s)) throw new GbpError(403, "このお店は操作できません");
  return s;
};
// まとめて反映に出す写真: まだ媒体に入っていない1枚目と、入れている途中の仕事
async function bulkPhoto(sb: Sb, course: any, media: string) {
  if (!photoReady(media)) return { photoPush: null, photoJob: null };
  const s = await photoState(sb, course, media);
  if (!s.top || !s.account || !s.no || !s.cur) return { photoPush: null, photoJob: null };
  const job = (ck(await sb.from("crs_push_jobs").select("*").eq("account_id", s.account.id).eq("kind", "photo").eq("course_id", course.id).in("status", ["queued", "running"])) as any[])[0] ?? null;
  return { photoPush: s.sent || job ? null : { photo: s.top.photo, crop: s.top.crop, saved: !!s.crop, seen: s.seen }, photoJob: jobView(job) };
}
async function bulkList(sb: Sb, c: Caller, storeId: string, media: string) {
  const courses = (ck(await sb.from("crs_courses").select("*").eq("store_id", storeId).order("sort_order").order("created_at")) as any[])
    .filter((k) => phaseOf(k, today()) === "now");
  const photos = courses.length ? ck(await sb.from("crs_photos").select("*").eq("store_id", storeId).eq("is_active", true).order("sort_order")) as any[] : [];
  const crops = photos.length ? ck(await sb.from("crs_photo_crops").select("*").in("photo_id", photos.map((p) => p.id))) as any[] : [];
  const rows: any[] = [], skipped: any[] = [];
  let same = 0, readAt: string | null = null;
  for (const course of courses) {
    const skip = (reason: string) => skipped.push({ courseId: course.id, name: course.name, reason });
    const listing = (ck(await sb.from("crs_media_listings").select("*").eq("course_id", course.id).eq("media", media)) as any[])[0] ?? null;
    if (listing?.enabled === false) { skip("この媒体に出さない設定です"); continue; }
    const d: any = await compare(sb, course, media);
    if (d.reason) { skip(d.accountId && !d.mediaCourseId ? `${mediaName(media)}のコースの番号がありません` : d.reason); continue; }
    if (!readAt || d.readAt < readAt) readAt = d.readAt;
    const diffs = d.items.filter((x: any) => x.differs).map((x: any) => ({ key: x.key, label: x.label, current: x.current, ledger: x.ledger, writable: x.writable, outside: x.outside }));
    const working = d.job?.kind === "update" && ["queued", "running"].includes(d.job.status);
    const ph = await bulkPhoto(sb, course, media);
    if (!diffs.length && !working && !ph.photoPush && !ph.photoJob) { same++; continue; }
    const card = cardOf(media, course, [], null, listing, await currentOf(sb, d.accountId, d.mediaCourseId),
      photos.filter((p) => p.course_family_id === (course.family_id ?? course.id)).map((p) => photoView(p, crops)));
    rows.push({ courseId: course.id, name: course.name, photo: card.photo || card.nowPhoto, listed: d.listed, sig: d.sig, blockers: d.blockers, diffs, job: working ? d.job : null, ...ph });
  }
  await audit(sb, c.id, "crs_bulk_get", { store_id: storeId, media });
  return { pushReady: pushReady(media), readAt, rows, skipped, same };
}

// ---- 並べ替え ----
const SORTABLE = ["tabelog", "gnavi", "hotpepper", "retty"]; // 並べ替えを自動で入れられる媒体
const needIds = (v: unknown): string[] => {
  const ids = (Array.isArray(v) ? v : []).map(String);
  if (!ids.length || ids.length > 200 || new Set(ids).size !== ids.length) bad("並べ替えるコースが合いません。もう一度開き直してください");
  return ids;
};
const orderOf = (r: any): number | null => /^\d+$/.test(r.fields?.__order ?? "") ? Number(r.fields.__order) : null;
// 媒体で掲載中・掲載予定のコースを、今並んでいる順で
async function listedRows(sb: Sb, accountId: string) {
  const rows = (ck(await sb.from("crs_media_current").select("*").eq("account_id", accountId).order("media_course_id")) as any[]).filter((r) => r.listed);
  rows.sort((a, b) => (orderOf(a) ?? 1e9) - (orderOf(b) ?? 1e9));
  return { rows, reason: !rows.length || rows.some((r) => orderOf(r) === null) ? "先に読み直してください" : null };
}
// そのアカウントの看板の、台帳のコース（accountOf と同じ決め方）
async function coursesOfAccount(sb: Sb, a: any): Promise<any[]> {
  const all = ck(await sb.from("crs_media_accounts").select("*").eq("store_id", a.store_id).eq("media", a.media).eq("is_active", true)) as any[];
  const courses = ck(await sb.from("crs_courses").select("*").eq("store_id", a.store_id)) as any[];
  return courses.filter((k) => (k.brand_id ?? null) === (a.brand_id ?? null) || (!k.brand_id && all.length === 1));
}
// 媒体の番号 → 台帳のコース（時期違いがあれば、いま載せている内容）
async function coursesByNo(sb: Sb, media: string, nos: string[], mine: any[]) {
  const links = nos.length ? ck(await sb.from("crs_media_listings").select("course_id,media_course_id").eq("media", media).in("media_course_id", nos)) as any[] : [];
  const out = new Map<string, any>();
  for (const l of links) {
    const k = mine.find((z) => z.id === l.course_id);
    if (k && (!out.has(l.media_course_id) || phaseOf(k, today()) === "now")) out.set(l.media_course_id, k);
  }
  return out;
}
async function sortList(sb: Sb, c: Caller, a: any) {
  const ops = MEDIA_OPS[a.media as "tabelog"], { rows, reason } = await listedRows(sb, a.id);
  const byNo = await coursesByNo(sb, a.media, rows.map((r) => r.media_course_id), await coursesOfAccount(sb, a));
  const job = (ck(await sb.from("crs_push_jobs").select("*").eq("account_id", a.id).eq("kind", "sort").order("created_at", { ascending: false }).limit(1)) as any[])[0] ?? null;
  const ahead = job ? orderAhead([job], a.id) : null;
  if (ahead) rows.sort((x, y) => (ahead[x.media_course_id] ?? 1e9) - (ahead[y.media_course_id] ?? 1e9));
  await audit(sb, c.id, "crs_sort_get", { account_id: a.id });
  return {
    reason, pushReady: SORTABLE.includes(a.media) && pushReady(a.media), hold: holdOf(a.media), job: jobView(job),
    readAt: rows.reduce((m: string | null, r) => !m || r.read_at < m ? r.read_at : m, null),
    rows: rows.map((r) => {
      const course = byNo.get(r.media_course_id) ?? null;
      const card = cardOf(a.media, course ?? {}, [], null, { media_course_id: r.media_course_id }, r, []);
      return {
        no: r.media_course_id, title: String(r.fields?.[ops.titleKey] ?? ""), price: ops.parse(r.fields, r.listed, []).course.price_in ?? null,
        photo: card.nowPhoto, badges: card.badges, tags: card.tags, courseId: course?.id ?? null,
      };
    }),
  };
}
// 台帳の並び順を、ids のコースを先頭にして 1 から付け直す（同じコースの時期違いは同じ番号。残りは今の順のまま後ろ）。version は変えない
async function reorderLedger(sb: Sb, courses: any[], ids: string[]) {
  const families = new Map<string, string[]>(), familyOf = new Map<string, string>();
  for (const k of [...courses].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")))) {
    const f = k.family_id ?? k.id;
    familyOf.set(k.id, f);
    families.set(f, [...(families.get(f) ?? []), k.id]);
  }
  const order = new Set([...ids.map((id) => familyOf.get(id)!), ...families.keys()]);
  let n = 0;
  for (const f of order) ck(await sb.from("crs_courses").update({ sort_order: ++n }).in("id", families.get(f)!));
}

// 取り込みの一覧に出す中身
async function importData(sb: Sb, c: Caller, account: any, ctx?: Ctx) {
  const media = account.media;
  const rows = (ck(await sb.from("crs_media_current").select("*").eq("account_id", account.id).order("media_course_id")) as any[]);
  const nos = rows.map((r) => r.media_course_id);
  let have = nos.length ? ck(await sb.from("crs_media_listings").select("course_id,media_course_id").eq("media", media).in("media_course_id", nos)) as any[] : [];
  const mine = ck(await sb.from("crs_courses").select("*").eq("store_id", account.store_id)) as any[];
  // ぐるなびの番号はお店ごとなので、この看板のコースだけを見る
  if (media !== "tabelog") have = have.filter((l) => mine.some((k) => k.id === l.course_id && (k.brand_id ?? null) === (account.brand_id ?? null)));
  const x = ctx ?? await context(sb, c), corp = corpOf(x, account.store_id);
  const plans = corp ? ck(await sb.from("crs_drink_plans").select("*").eq("corporation_id", corp)) as any[] : [];
  const sig = await sha256Hex(JSON.stringify(rows.map((r) => [r.media_course_id, r.listed, Object.entries(r.fields ?? {}).sort()])));
  const registered = new Set(have.map((l) => l.media_course_id));
  const parsed = rows.map((r) => ({ r, p: MEDIA_OPS[media as "tabelog"].parse(r.fields, r.listed, plans) }));
  // 結べる相手 = 同じ店・同じ看板の「今の内容」で、この媒体の番号がまだ無いもの。案は、名前・値段・料理・注意書きで選ぶ
  const now = mine.filter((k) => phaseOf(k, today()) === "now" && (k.brand_id ?? null) === (account.brand_id ?? null)), ids = now.map((k) => k.id);
  const [links, dishes] = now.length ? await Promise.all([byCourse(sb, "crs_media_listings", "*", ids, "media"), byCourse(sb, "crs_dishes", "course_id,seq,name", ids, "seq")]) : [[], []];
  const ledger = now.map((k) => ({ ...k, dishes: dishes.filter((d: any) => d.course_id === k.id) }));
  const taken = now.filter((k) => links.some((l) => l.course_id === k.id && l.media === media && l.media_course_id)).map((k) => k.id);
  const free = ledger.filter((k) => !taken.includes(k.id)), link = new Map<string, any>();
  const m = matchCourses(parsed.filter(({ r }) => !registered.has(r.media_course_id)).map(({ r, p }) => ({ no: r.media_course_id, listed: r.listed, p })), free);
  for (const [no, hit] of m.link) link.set(no, free.find((k) => k.id === hit.id));
  return { media, rows, parsed, link, free, ledger, taken, registered, corp, plans, sig };
}

// 今ある台帳のコースに、媒体の番号を結ぶ。違う欄は言い換えに残し、「入れた内容」は媒体の今の値
async function linkCourse(sb: Sb, user: string, course: any, media: string, r: any) {
  const p = await partsOf(sb, course), listing = p.listings.find((l) => l.media === media) ?? null;
  const overrides = mediaOverrides(media, course, p.dishes, p.drink, r.fields, r.listed, listing);
  const now: Record<string, string> = MEDIA_OPS[media as "tabelog"].values(r.fields, r.listed);
  const snapshot = Object.fromEntries(preview(media, course, p.dishes, p.drink, { ...(listing ?? {}), overrides, published_snapshot: null })!
    .map((i: any) => [i.key, Object.hasOwn(now, i.key) && !sameText(now[i.key], i.value) ? now[i.key] : i.value]));
  const row = { media_course_id: r.media_course_id, published_snapshot: snapshot, published_at: r.read_at, published_by: user, removed_at: r.listed ? null : r.read_at };
  const f = await familyData(sb, course);
  for (const k of f.family) {
    const have = k.id === course.id ? listing : ck(await sb.from("crs_media_listings").select("*").eq("course_id", k.id).eq("media", media).maybeSingle()) as any;
    await saveListing(sb, k.id, media, have, k.id === course.id ? { ...row, overrides } : row);
  }
}

// ---- 媒体のログイン ----
const isLoginMedia = (m: string) => Object.hasOwn(PUSH_ENV, m);
async function needLogin(sb: Sb, c: Caller, id: unknown): Promise<any> {
  const l: any = isUuid(id) ? ck(await sb.from("crs_media_logins").select("*").eq("id", id as string).maybeSingle()) : null;
  if (!l || !c.corpIds.includes(l.corporation_id)) throw new GbpError(403, "このログインは操作できません");
  return l;
}
const loginFailed = "ID かパスワードが違います。「媒体のログイン」の「直す」か、社内情報管理で直してください";
// 社内情報管理の関数が返す、そのまま見せてよい文だけを画面に出す
const INFO_SAY = ["この ID は、もう社内情報管理にあります", "社内情報管理の ID・パスワードを直す権限がありません", "社内情報管理に、この法人がありません", "この登録は使えません", "ID かパスワードが空です", "このお店は、社内情報管理にありません", "この登録は、もうお店が決まっています", "このお店は、この登録の法人にありません"];
async function infoRpc(sb: Sb, name: string, args: any) {
  const x: any = await sb.rpc(name, args);
  const say = x.error && INFO_SAY.find((m) => String(x.error.message ?? "").includes(m));
  if (say) bad(say === INFO_SAY[0] ? "この ID は、もう社内情報管理にあります。お店が決まっていない登録にないか、見てください" : say);
  return ck(x);
}
// お店の名前から、結ぶ相手の案を1つ（同じ点の物が2つ以上あれば、出さない）
const squash = (s: unknown) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
function suggestFor(name: string, stores: { id: string; name: string; brands: { id: string; name: string }[] }[], taken: Set<string>, tied: string[] = []) {
  const n = squash(name);
  // 社内情報管理でお店が決まっていて、空いている看板が1つなら、それ
  const near = stores.filter((s) => tied.includes(s.id));
  const free = near.flatMap((s) => (s.brands.length ? s.brands.map((b) => b.id) : [null as any]).map((b) => ({ storeId: s.id, brandId: b }))).filter((x) => !taken.has(`${x.storeId}/${x.brandId ?? ""}`));
  if (free.length === 1) return free[0];
  if (near.length) stores = near;
  const all = stores.flatMap((s) => (s.brands.length ? s.brands : [{ id: null as any, name: "" }]).map((b) => {
    const words = String(s.name).normalize("NFKC").split(/\s+/).map((w) => squash(w.replace(/店$/, ""))).filter((w) => w.length >= 2);
    const brand = squash(b.name);
    const score = words.reduce((t, w) => t + (n.includes(w) ? w.length : 0), 0) + (brand.length >= 2 && n.includes(brand) ? brand.length : 0);
    return { storeId: s.id, brandId: b.id, score };
  })).filter((x) => x.score >= 2 && !taken.has(`${x.storeId}/${x.brandId ?? ""}`)).sort((a, b) => b.score - a.score);
  return all.length && all[0].score !== all[1]?.score ? { storeId: all[0].storeId, brandId: all[0].brandId } : null;
}
// 社内情報管理の登録を使う印を付けて、ログインできるか確かめる
async function useCredential(sb: Sb, c: Caller, credId: string, loginType?: string) {
  const loginId = await infoRpc(sb, "crs_login_link", { p_cred: credId, p_user: c.id }) as string;
  if (loginType) ck(await sb.from("crs_media_logins").update({ login_type: loginType }).eq("id", loginId).eq("media", "gnavi"));
  await audit(sb, c.id, "crs_login_link", { login_id: loginId, credential_id: credId });
  const busy = ck(await sb.from("crs_push_jobs").select("id").eq("login_id", loginId).eq("kind", "discover").in("status", ["queued", "running"])) as any[];
  if (!busy.length) await addJob(sb, { account_id: null, login_id: loginId, kind: "discover", created_by: c.id });
}
// お店と看板の組み合わせを確かめる。返すのは、看板が2つ以上あるときだけの看板の名前
async function needUnit(sb: Sb, c: Caller, b: any) {
  const storeId = String(b.storeId ?? ""), brandId = b.brandId ? String(b.brandId) : null;
  if (!c.storeIds.includes(storeId)) throw new GbpError(403, "このお店は操作できません");
  const mine = (await context(sb, c)).brands.filter((z) => z.store_id === storeId && z.is_active !== false);
  if (brandId ? !mine.some((z) => z.id === brandId) : mine.length) bad("看板を選んでください");
  return { storeId, brandId, brandName: mine.length > 1 ? mine.find((z) => z.id === brandId)!.name : "" };
}
async function setUnused(sb: Sb, c: Caller, u: { storeId: string; brandId: string | null }, media: string, on: boolean, said = false) { // said = 「載せている」と人が決めた
  const q = sb.from("crs_media_unused").delete().eq("store_id", u.storeId).eq("media", media);
  ck(await (u.brandId ? q.eq("brand_id", u.brandId) : q.is("brand_id", null)));
  if (on || said) ck(await sb.from("crs_media_unused").insert({ store_id: u.storeId, brand_id: u.brandId, media, used: !on, created_by: c.id }));
}
// お店（看板）ごとの、載せている媒体。広告費は「記録があるか」だけを見て、金額は読まない
async function usesOf(sb: Sb, c: Caller, x: Ctx, accounts: any[], current: any[], items?: any[]) {
  const stores = x.stores.filter((s) => s.active && c.storeIds.includes(s.id)).map((s) => ({ id: s.id, name: s.name, brands: x.brands.filter((b) => b.store_id === s.id && b.is_active !== false).map((b) => ({ id: b.id, name: b.name })) }));
  if (!stores.length) return [];
  const ids = stores.map((s) => s.id), d = new Date(Date.now() + 9 * 36e5), from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 5, 1)).toISOString().slice(0, 7);
  const [marks, spend, info, logins] = await Promise.all([
    sb.from("crs_media_unused").select("store_id,brand_id,media,used").in("store_id", ids).then(ck) as Promise<any[]>,
    sb.from("ad_costs").select("store_id,brand_name,media_name").in("store_id", ids).gte("year_month", from).in("media_name", LOGIN_MEDIA.map((m) => m.name)).then(ck) as Promise<any[]>,
    items ?? sb.rpc("crs_info_list", { p_user: c.id }).then(ck).then((z: any) => z.items as any[]),
    sb.from("crs_media_logins").select("id,info_credential_id").eq("is_active", true).then(ck) as Promise<any[]>,
  ]);
  // もうそのお店の看板につないだ ID は、手がかりに使わない（登録の名前と、実際につながった看板が違うことがある）
  const used = (cred: string, store: string) => logins.some((l) => l.info_credential_id === cred && accounts.some((a) => a.login_id === l.id && a.store_id === store));
  const media = (n: string) => LOGIN_MEDIA.find((m) => m.name === n)!.key;
  return mediaUse(stores, {
    marks: marks.map((m) => ({ storeId: m.store_id, brandId: m.brand_id ?? null, media: m.media, used: m.used === true })),
    accounts: accounts.filter((a) => ids.includes(a.store_id)).map((a) => { const own = current.filter((r) => r.account_id === a.id); return { storeId: a.store_id, brandId: a.brand_id ?? null, media: a.media, read: own.length > 0, listed: own.filter((r) => r.listed).length }; }),
    creds: info.flatMap((k: any) => k.storeIds.flatMap((id: string) => { const s = stores.find((z) => z.id === id); return s && !used(k.id, id) ? [{ storeId: id, brandId: brandOfCred(k.service, s), media: k.media }] : []; })),
    spend: spend.map((a) => {
      const name = String(a.brand_name ?? "").trim(), s = stores.find((z) => z.id === a.store_id)!, b = name ? s.brands.filter((z) => name.includes(z.name)) : [];
      return { storeId: a.store_id, media: media(a.media_name), brandId: name ? b[0]?.id ?? "?" : undefined };
    }),
  });
}
async function loginList(sb: Sb, c: Caller) {
  const x = await context(sb, c);
  const stores = x.stores.filter((s) => s.active && c.storeIds.includes(s.id)).map((s) => ({
    id: s.id, name: s.name, corporationId: s.corporationId, brands: x.brands.filter((b) => b.store_id === s.id && b.is_active !== false).map((b) => ({ id: b.id, name: b.name })),
  }));
  const corps = c.corpIds.length ? ck(await sb.from("corporations").select("id,name").in("id", c.corpIds)) as any[] : [];
  const logins = c.corpIds.length ? ck(await sb.from("crs_media_logins").select("*").in("corporation_id", c.corpIds).eq("is_active", true).order("created_at")) as any[] : [];
  const ids = logins.map((l) => l.id);
  const found = ids.length ? ck(await sb.from("crs_media_found").select("*").in("login_id", ids).order("ext_id")) as any[] : [];
  const accounts = ck(await sb.from("crs_media_accounts").select("*").eq("is_active", true)) as any[];
  const courses = c.storeIds.length ? ck(await sb.from("crs_courses").select("id,store_id,brand_id,family_id").in("store_id", c.storeIds)) as any[] : [];
  const linked = (a: any) => {
    if (!c.storeIds.includes(a.store_id)) return null;
    return {
      id: a.id, storeId: a.store_id, brandId: a.brand_id, storeName: x.stores.find((s) => s.id === a.store_id)?.name ?? "",
      brandName: x.brands.find((b) => b.id === a.brand_id)?.name ?? "",
      courses: new Set(courses.filter((k) => k.store_id === a.store_id && (k.brand_id ?? null) === (a.brand_id ?? null)).map((k) => k.family_id ?? k.id)).size,
    };
  };
  // 正本は社内情報管理。見られる人の決まりも、向こうのまま
  const info: any = ck(await sb.rpc("crs_info_list", { p_user: c.id }));
  const items = (info.items as any[]).filter((k) => c.corpIds.includes(k.corporationId));
  const out = [];
  for (const l of logins) {
    const job = (ck(await sb.from("crs_push_jobs").select("*").eq("login_id", l.id).eq("kind", "discover").order("created_at", { ascending: false }).limit(1)) as any[])[0];
    const seen = found.filter((f) => f.login_id === l.id);
    // つないであるお店は、一覧を読む前でも出す
    const cred = items.find((k) => k.id === l.info_credential_id);
    for (const a of accounts.filter((a) => a.login_id === l.id && !seen.some((f) => f.ext_id === a.ext_id))) seen.push({ ext_id: a.ext_id, name: c.storeIds.includes(a.store_id) ? a.label : "" });
    const taken = new Set(accounts.filter((a) => a.media === l.media).map((a) => `${a.store_id}/${a.brand_id ?? ""}`));
    out.push({
      id: l.id, corporationId: l.corporation_id, media: l.media, label: l.label, loginType: l.login_type, source: l.source, idHint: l.id_hint, credentialId: l.info_credential_id ?? null, service: cred?.service ?? "", storeIds: cred?.storeIds ?? [], gone: l.source === "info" && !l.info_credential_id,
      status: l.status, errorKind: l.last_error_kind ?? null, checkedAt: l.checked_at ?? null, job: jobView(job ?? null),
      shops: seen.map((f) => {
        const a = accounts.find((a) => a.media === l.media && a.ext_id === f.ext_id);
        return {
          extId: f.ext_id, name: f.name, account: a ? linked(a) : null, elsewhere: !!a && !c.storeIds.includes(a.store_id),
          suggest: a ? null : suggestFor(f.name, stores, taken, cred?.storeIds),
        };
      }),
    });
  }
  const has = (media: string, storeId: string) => accounts.some((a) => a.media === media && a.store_id === storeId);
  const live = accounts.filter((a) => c.storeIds.includes(a.store_id)), current = live.length ? ck(await sb.from("crs_media_current").select("account_id,listed").in("account_id", live.map((a) => a.id))) as any[] : [];
  const uses = await usesOf(sb, c, x, live, current, items);
  return {
    logins: out, stores, corporations: corps, uses,
    info: {
      canView: info.canView, canEdit: info.canEdit,
      // まだ使っていない登録。covered = そのお店は、もう別のログインでつないである
      items: items.filter((k) => !logins.some((l) => l.info_credential_id === k.id)).map((k) => ({
        id: k.id, media: k.media, service: k.service, corporationId: k.corporationId, storeIds: k.storeIds, storeNames: k.storeNames, idHint: k.idHint, ready: k.ready,
        usable: isLoginMedia(k.media), covered: k.storeIds.length > 0 && k.storeIds.every((s: string) => has(k.media, s)),
      })),
    },
  };
}

// ---- コースの写真（置き場は gbp-api の photo_upload と同じ gbp-media。名前は推測できない乱数）----
const FILE_MAX = 5 * 1024 * 1024; // 置き場の1枚の上限
const ORIGINAL_SIDE = 2400; // 元の写真の長い辺（画面で直してから送る）
// JPEG の中の幅と高さ。JPEG でなければ null
function jpegSize(b: Uint8Array): { w: number; h: number } | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 8 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { i += 2; continue; }
    if (m === 0xd9 || m === 0xda) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const h = (b[i + 5] << 8) | b[i + 6], w = (b[i + 7] << 8) | b[i + 8];
      return w && h ? { w, h } : null;
    }
    i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return null;
}
function readJpeg(data: unknown, maxBytes: number) {
  const m = String(data ?? "").match(/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) bad("写真は JPEG にしてください");
  const tooBig = `写真が大きすぎます（${Math.round(maxBytes / 1024)}KBまで）`;
  if (m![1].length > maxBytes * 4 / 3 + 4) bad(tooBig);
  let bytes = new Uint8Array();
  try { bytes = Uint8Array.from(atob(m![1]), (x) => x.charCodeAt(0)); } catch (_) { bad("写真は JPEG にしてください"); }
  if (bytes.length > maxBytes) bad(tooBig);
  const size = jpegSize(bytes);
  if (!size) bad("写真は JPEG にしてください");
  return { bytes, ...size! };
}
async function putPhoto(sb: Sb, bytes: Uint8Array) {
  const path = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.jpg`;
  const { error } = await sb.storage.from("gbp-media").upload(path, bytes, { contentType: "image/jpeg" });
  if (error) { console.error("crs photo upload"); throw new GbpError(500, "写真を保存できませんでした"); }
  return { path, url: mediaBase() + path };
}
const familyPhotos = async (sb: Sb, course: any): Promise<any[]> =>
  (ck(await sb.from("crs_photos").select("*").eq("store_id", course.store_id).eq("course_family_id", course.family_id ?? course.id).eq("is_active", true)) as any[])
    .sort((a, b) => a.sort_order - b.sort_order || String(a.created_at).localeCompare(String(b.created_at)));
async function needPhoto(sb: Sb, c: Caller, id: unknown): Promise<any> {
  const p: any = isUuid(id) ? ck(await sb.from("crs_photos").select("*").eq("id", id as string).maybeSingle()) : null;
  if (!p || !p.is_active || !c.storeIds.includes(p.store_id)) throw new GbpError(403, "この写真は操作できません");
  return p;
}
const photoView = (p: any, crops: any[]) => ({
  id: p.id, url: p.url, width: p.width, height: p.height, caption: p.caption ?? "",
  crops: Object.fromEntries(crops.filter((z) => z.photo_id === p.id).map((z) => [z.media, { x: z.x, y: z.y, w: z.w, h: z.h, enabled: z.enabled !== false, outUrl: z.out_url ?? null }])),
});
// ---- 写真を媒体に入れる ----
const PHOTO_PUSH = ["tabelog", "gnavi", "hotpepper"]; // 写真を自動で入れられる媒体
// 食べログのほかは、写真のスイッチ（GNAVI_PHOTO_PUSH・HOTPEPPER_PHOTO_PUSH）も on のときだけ
const photoReady = (media: string) => PHOTO_PUSH.includes(media) && pushReady(media) && (media === "tabelog" || Deno.env.get(PUSH_ENV[media].replace("_PUSH", "_PHOTO_PUSH")) === "on");
// 媒体の写真の URL から、写真の番号を取る: 食べログ …_<32文字>.jpg・ぐるなび …/s_<番号>.jpg・ホットペッパー …/P<番号>/…
export const photoHash = (url: unknown) => (/_([0-9a-f]{32})\.jpe?g|\/[st]_([0-9a-z]+)\.(?:jpe?g|png|gif)|\/(P\d{6,12})\//i.exec(String(url ?? "")) ?? []).slice(1).find(Boolean) ?? "";
// その媒体に出す写真（1枚目）と、媒体に今出ている写真。sent = もう入っている
async function photoState(sb: Sb, course: any, media: string) {
  const listing = (ck(await sb.from("crs_media_listings").select("*").eq("course_id", course.id).eq("media", media)) as any[])[0] ?? null;
  const account = await accountOf(sb, course, media), no = String(listing?.media_course_id ?? "");
  const cur = account && no ? await currentOf(sb, account.id, no) : null, seen = String(cur?.fields?.__photo ?? "");
  const photos = await familyPhotos(sb, course);
  const crops = photos.length ? ck(await sb.from("crs_photo_crops").select("*").in("photo_id", photos.map((p) => p.id))) as any[] : [];
  const top = photosFor(media, photos.map((p) => photoView(p, crops)))[0] ?? null;
  const crop = top ? crops.find((z) => z.photo_id === top.photo.id && z.media === media && z.out_path) ?? null : null;
  const up = crop && account ? (ck(await sb.from("crs_media_photos").select("*").eq("account_id", account.id).eq("path", crop.out_path)) as any[])[0] ?? null : null;
  return { listing, account, no, cur, seen, top, crop, up, sent: !!up && photoHash(seen) !== "" && [photoHash(up.url), up.image_id].includes(photoHash(seen)) };
}
async function requestPhoto(sb: Sb, c: Caller, course: any, media: string, b: any): Promise<string> {
  notHeld(media);
  if (!photoReady(media)) bad(`${mediaName(media)}に写真を自動で入れるのは、まだ使えません（準備中）`);
  notPast(course);
  const s = await photoState(sb, course, media);
  if (s.listing?.enabled === false) bad("このコースは、この媒体に出さない設定です");
  if (!s.account || !NO.test(s.no)) bad(`${mediaName(media)}のコースの番号がありません`);
  if (!s.cur) bad("先に「今の掲載を読む」を押してください");
  if (!s.top || s.top.photo.id !== b.photoId || String(b.expected ?? "") !== s.seen) throw conflict();
  if (!s.crop) bad("写真の切り抜きが、まだ保存されていません。もう一度押してください");
  if (s.sent) bad("この写真は、もう入っています");
  const login: any = s.account.login_id ? ck(await sb.from("crs_media_logins").select("status").eq("id", s.account.login_id).maybeSingle()) : null;
  if (login?.status === "failed") bad(loginFailed);
  const changes: Record<string, unknown> = { photo: { id: s.top.photo.id, path: s.crop.out_path, url: s.crop.out_url } };
  if (s.up) changes.image_id = s.up.image_id; // 前に上げてあれば、上げ直さない
  const id = await addJob(sb, { account_id: s.account.id, kind: "photo", course_id: course.id, media_course_id: s.no, changes, expected: { photo: s.seen }, created_by: c.id });
  await audit(sb, c.id, "crs_photo_push", { course_id: course.id, job_id: id, photo_id: s.top.photo.id, media });
  return id;
}
async function photoList(sb: Sb, course: any) {
  const photos = await familyPhotos(sb, course);
  const crops = photos.length ? ck(await sb.from("crs_photo_crops").select("*").in("photo_id", photos.map((p) => p.id))) as any[] : [];
  return {
    photos: photos.map((p) => photoView(p, crops)),
    push: Object.fromEntries(await Promise.all(PHOTO_PUSH.filter(photoReady).map(async (m) => {
      const s = await photoState(sb, course, m);
      return [m, { can: !!(s.account && s.no && s.cur) && s.listing?.enabled !== false, sent: s.sent, seen: s.seen }];
    }))),
  };
}
async function cropSave(sb: Sb, c: Caller, b: any) {
  const photo = await needPhoto(sb, c, b.photoId), media = String(b.media ?? "");
  if (!Object.hasOwn(PHOTO, media)) bad("この媒体は準備中です");
  const m = media as keyof typeof PHOTO, def = PHOTO[m];
  const old = (ck(await sb.from("crs_photo_crops").select("*").eq("photo_id", photo.id).eq("media", media)) as any[])[0];
  let row: Record<string, unknown>;
  if (b.data === undefined) { // 「この媒体では使わない」の切り替えだけ
    if (typeof b.enabled !== "boolean") bad("変えるところがありません");
    row = { enabled: b.enabled };
  } else {
    const crop = { x: b.x, y: b.y, w: b.w, h: b.h };
    const ng = checkCrop(media, photo.width, photo.height, crop);
    if (ng) bad(ng);
    const note = cropNote(media, photo.width, photo.height, crop);
    if (note.level === "bad") bad(note.text);
    const img = readJpeg(b.data, Math.min(def.maxBytes, FILE_MAX)), want = outSize(media, photo.width, photo.height, crop);
    if (!sameShape(media, img.w, img.h)) bad("写真の形が、この媒体の形と違います");
    if (img.w < def.minW || img.h < def.minH || Math.abs(img.w - want.w) > 2 || Math.abs(img.h - want.h) > 2) bad("写真の大きさが合いません。もう一度、保存してください");
    const put = await putPhoto(sb, img.bytes);
    row = { ...crop, enabled: true, out_url: put.url, out_path: put.path, out_width: img.w, out_height: img.h };
  }
  row.updated_at = nowIso();
  if (old) ck(await sb.from("crs_photo_crops").update(row).eq("photo_id", photo.id).eq("media", media));
  else ck(await sb.from("crs_photo_crops").insert({ photo_id: photo.id, media, ...initialCrop(media, photo.width, photo.height), enabled: true, ...row }));
  await audit(sb, c.id, "crs_photo_crop_save", { photo_id: photo.id, media });
  return { ok: true };
}

// ---- 保存 ----
async function courseRow(sb: Sb, x: Ctx, storeId: string, input: any): Promise<Record<string, any>> {
  const r: Record<string, any> = {};
  for (const [k, label, max] of TEXT) r[k] = str(input[k], label, max);
  if (!r.name) bad("コース名を入れてください");
  r.price_in = int(input.price_in, "値段", 0, 1_000_000);
  r.list_price_in = int(input.list_price_in, "割引前の値段", 0, 1_000_000);
  r.stay_minutes = int(input.stay_minutes, "滞在時間", 60, 210);
  if (r.stay_minutes !== null && r.stay_minutes % 30) bad("滞在時間は30分きざみです");
  r.min_people = int(input.min_people, "最少の人数", 1, 500);
  r.max_people = int(input.max_people, "最多の人数", 1, 500);
  if (r.min_people && r.max_people && r.min_people > r.max_people) bad("最少の人数が、最多の人数より多くなっています");
  r.sort_order = int(input.sort_order, "並び順", 0, 100000) ?? 0;
  r.net_reservation = !!input.net_reservation;
  r.status = ["draft", "active", "ended"].includes(input.status) ? input.status : "draft";
  r.starts_on = day(input.starts_on, "掲載の始まり");
  r.ends_on = day(input.ends_on, "掲載の終わり");
  if (r.starts_on && r.ends_on && r.starts_on > r.ends_on) bad("掲載の終わりが、始まりより前になっています");
  r.photo_url = input.photo_url ? String(input.photo_url) : null;
  if (r.photo_url && !okPhoto(r.photo_url)) bad("写真をもう一度選んでください");
  r.brand_id = input.brand_id || null;
  if (r.brand_id && !x.brands.some((b) => b.id === r.brand_id && b.store_id === storeId)) bad("看板を選び直してください");
  r.drink_plan_id = input.drink_plan_id || null;
  if (r.drink_plan_id) {
    const d: any = isUuid(r.drink_plan_id) ? ck(await sb.from("crs_drink_plans").select("corporation_id").eq("id", r.drink_plan_id).maybeSingle()) : null;
    if (!d || d.corporation_id !== corpOf(x, storeId)) bad("飲み放題を選び直してください");
  }
  return r;
}
function dishRows(list: unknown): any[] {
  if (!Array.isArray(list)) bad("料理の一覧が正しくありません");
  if ((list as any[]).length > 60) bad("料理は60品までです");
  return (list as any[]).map((d) => ({
    name: str(d?.name, "料理の名前", 100) || bad("名前が空の料理があります"),
    note: str(d?.note, "料理の一言", 200),
    offset_minutes: int(d?.offset_minutes, "出す時間（分後）", 0, 600),
    station: str(d?.station, "担当の場所", 30) || null,
  }));
}
async function rpcSave(sb: Sb, c: Caller, p: Record<string, unknown>): Promise<string> {
  const id = ck(await sb.rpc("crs_course_save", { p, p_user: c.id })) as string;
  if (id === "conflict") throw conflict();
  if (id === "overlap") throw overlap();
  return id;
}

// 業務委託のお店（精算書の対象）とセントラルキッチンは、媒体を自分たちで載せていないので、コース管理のどこにも出さない（社長 2026-12-25）
async function ownStores(sb: Sb, c: Caller): Promise<Caller> {
  const out = new Set((ck(await sb.from("stores").select("id,seisan_target,location_type").in("id", c.storeIds)) as any[]).filter((s) => s.seisan_target === true || (s.location_type ?? "store") !== "store").map((s) => s.id));
  return out.size ? { ...c, storeIds: c.storeIds.filter((id) => !out.has(id)) } : c;
}
export async function handle(sb: Sb, caller: Caller, b: any): Promise<any> {
  const c = caller.storeIds.length ? await ownStores(sb, caller) : caller;
  switch (b.action) {
    case "list": {
      if (b.storeId && !c.storeIds.includes(b.storeId)) throw new GbpError(403, "このお店は見られません");
      const x = await context(sb, c);
      const stores = x.stores.filter((s) => s.active && c.storeIds.includes(s.id));
      const ids = b.storeId ? [b.storeId] : stores.map((s) => s.id);
      const all = c.storeIds.length ? ck(await sb.from("crs_courses").select("*").in("store_id", c.storeIds).order("sort_order").order("created_at")) as any[] : [];
      const courses = all.filter((k) => ids.includes(k.store_id));
      const cids = courses.map((k) => k.id);
      // 決まった日に入れた分など、画面を開いていない間に終わった仕事の「入れた」記録を、先に付ける（1回に30件まで）
      if (cids.length) {
        const left = ck(await sb.from("crs_push_jobs").select("*").eq("kind", "update").eq("status", "done").is("applied_at", null).in("course_id", cids).order("created_at").limit(30)) as any[];
        await Promise.all(left.map((j) => applyJob(sb, j).catch(() => {})));
      }
      const [dishes, listings, logs] = await Promise.all([
        byCourse(sb, "crs_dishes", "course_id,seq,name,note", cids, "seq"),
        byCourse(sb, "crs_media_listings", "*", cids, "media"),
        byCourse(sb, "crs_publish_log", "course_id,media,kind,at", cids, "at", false),
      ]);
      const drinks = c.corpIds.length ? ck(await sb.from("crs_drink_plans").select("*").in("corporation_id", c.corpIds).order("sort_order").order("name")) as any[] : [];
      const storeName = new Map(x.stores.map((s) => [s.id, s.name]));
      const sids = stores.map((s) => s.id);
      const accounts = sids.length ? ck(await sb.from("crs_media_accounts").select("*").in("store_id", sids).eq("is_active", true).order("ext_id")) as any[] : [];
      // 媒体と同じ見え方のため: 今の値と、台帳の写真
      const [current, photos] = await Promise.all([
        accounts.length ? sb.from("crs_media_current").select("*").in("account_id", accounts.map((a) => a.id)).then(ck) as Promise<any[]> : [],
        ids.length ? sb.from("crs_photos").select("*").in("store_id", ids).eq("is_active", true).order("sort_order").then(ck) as Promise<any[]> : [],
      ]);
      const crops = photos.length ? ck(await sb.from("crs_photo_crops").select("*").in("photo_id", photos.map((p) => p.id))) as any[] : [];
      const jobs = await recentJobs(sb, accounts);
      const accountOf = (m: string, k: any) => accounts.find((a) => a.media === m && a.store_id === k.store_id && (a.brand_id ?? null) === (k.brand_id ?? null));
      // 日にちの予約（1/1 に自動で入る分）。人がやる作業とは分けて出す
      const plans = accounts.length ? ck(await sb.from("crs_scheduled_changes").select("run_on,account_id,kind,media_course_id,changes").in("account_id", accounts.map((a) => a.id)).is("queued_at", null)) as any[] : [];
      const view = listView(courses, {
        planOf: (m: string, k: any, l: any) => l?.media_course_id ? plans.find((p) => p.kind === "update" && p.account_id === accountOf(m, k)?.id && p.media_course_id === l.media_course_id) ?? null : null,
        nowOf: (m: string, k: any, l: any) => {
          const r = l?.media_course_id ? current.find((z) => z.account_id === accountOf(m, k)?.id && z.media_course_id === l.media_course_id) : null;
          const to = r ? orderAhead(jobs, r.account_id)?.[r.media_course_id] : undefined; // 並べ替えの途中は、これからの順で見せる
          return r ? (to === undefined ? r : { ...r, fields: { ...r.fields, __order: String(to) } }) : null;
        },
        photosOf: (k: any) => photos.filter((p) => p.course_family_id === (k.family_id ?? k.id) && p.store_id === k.store_id).map((p) => photoView(p, crops)),
        dishesOf: (id: string) => dishes.filter((z) => z.course_id === id),
        listingsOf: (id: string) => listings.filter((z) => z.course_id === id),
        drinkOf: (k: any) => drinks.find((z) => z.id === k.drink_plan_id) ?? null,
        brandsOf: (k: any) => brandsOfCorp(x, k.store_id),
        logs,
      }, today());
      const outside = c.admin ? outsideView(courses, accounts, {
        rowsOf: (id: string) => current.filter((r) => r.account_id === id), listingsOf: (id: string) => listings.filter((z) => z.course_id === id),
        dishesOf: (id: string) => dishes.filter((z) => z.course_id === id), drinkOf: (k: any) => drinks.find((z) => z.id === k.drink_plan_id) ?? null,
        willShow: (id: string, no: string) => plans.some((p) => p.kind === "sort" && p.account_id === id && p.changes?.publish === true && (p.changes.order ?? []).includes(no)),
      }, today()) : {};
      const uses = await usesOf(sb, c, x, accounts, current);
      const readOf = (id: string) => current.reduce((m: string | null, r) => r.account_id === id && (!m || r.read_at < m) ? r.read_at : m, null);
      return {
        admin: c.admin, outside, uses,
        hold: Object.fromEntries(Object.keys(PUSH_ENV).map((m) => [m, holdOf(m)])),
        pushReady: Object.fromEntries(Object.keys(PUSH_ENV).map((m) => [m, pushReady(m)])),
        stores: stores.map((s) => ({
          id: s.id, name: s.name, corporationId: s.corporationId, brands: x.brands.filter((br) => br.store_id === s.id && br.is_active !== false).map((br) => ({ id: br.id, name: br.name })),
          media_accounts: accounts.filter((a) => a.store_id === s.id).map((a) => ({ id: a.id, media: a.media, extId: a.ext_id, brandId: a.brand_id, readAt: readOf(a.id), name: x.brands.find((br) => br.id === a.brand_id)?.name ?? a.label })),
        })),
        // 同じコースの時期違いは、1つに数える
        drinks: drinks.map((d) => ({ ...d, courses: [...new Map(all.filter((k) => k.drink_plan_id === d.id).map((k) => [k.family_id ?? k.id, { id: k.id, name: k.name, storeName: storeName.get(k.store_id) ?? "" }])).values()] })),
        courses: view.courses, todos: view.todos, jobs: jobs.map((j) => recentView(j, accounts)),
      };
    }
    case "get": {
      const course = await needCourse(sb, c, b.id), x = await context(sb, c), p = await partsOf(sb, course), f = await familyData(sb, course);
      const logs = f.logs.slice(0, 20), uids = [...new Set(logs.map((l) => l.by_user).filter(Boolean))];
      const users = uids.length ? ck(await sb.from("users").select("id,name").in("id", uids)) as any[] : [];
      return {
        course, phase: phaseOf(course, today()), dishes: p.dishes, warnings: warnsOf(x, course, p.dishes, p.listings, f.family),
        listings: p.listings.map((l) => ({ media: l.media, media_course_id: l.media_course_id, published_at: l.published_at, enabled: l.enabled !== false, title_prefix: l.title_prefix ?? "", extra_text: l.extra_text ?? "", overrides: l.overrides ?? {} })),
        terms: termsOf(f.family, today()),
        logs: logs.map((l) => ({ id: l.id, at: l.at, media: l.media, kind: l.kind, name: users.find((u) => u.id === l.by_user)?.name ?? "" })),
      };
    }
    case "save": {
      adminOnly(c);
      const input = b.course ?? {}, x = await context(sb, c);
      const old = input.id ? await needCourse(sb, c, input.id) : null;
      const storeId = old ? old.store_id : String(input.store_id ?? "");
      if (!c.storeIds.includes(storeId)) throw new GbpError(403, "このお店は操作できません");
      if (old) notPast(old);
      const row = await courseRow(sb, x, storeId, input);
      for (const [k, label] of [["apply_from", "この内容を使う最初の日"], ["apply_to", "この内容を使う最後の日"]]) row[k] = k in input ? day(input[k], label) : old?.[k] ?? null;
      if (row.apply_from && row.apply_to && row.apply_from > row.apply_to) bad("この内容を使う最後の日が、最初の日より前になっています");
      const id = await rpcSave(sb, c, { ...row, id: old?.id ?? null, version: old ? Number(input.version) : null, store_id: storeId, dishes: dishRows(b.dishes) });
      await audit(sb, c.id, "crs_save", { course_id: id, store_id: storeId, new: !old });
      return { id };
    }
    case "edit_get": return await editData(sb, await needCourse(sb, c, b.id));
    case "save_all": {
      adminOnly(c);
      return await saveAll(sb, c, b);
    }
    case "copy": {
      adminOnly(c);
      const src = await needCourse(sb, c, b.id), x = await context(sb, c), p = await partsOf(sb, src);
      const to = [...new Set((Array.isArray(b.storeIds) ? b.storeIds : []).map(String))] as string[];
      if (!to.length) bad("写す先のお店を選んでください");
      if (to.some((s) => !c.storeIds.includes(s))) throw new GbpError(403, "このお店は操作できません"); // 1つでもだめなら、どこにも写さない
      const srcBrand = x.brands.find((z) => z.id === src.brand_id)?.name;
      const ids: string[] = [];
      let drinkDropped = false;
      for (const storeId of to) {
        const sameCorp = !!p.drink && p.drink.corporation_id === corpOf(x, storeId);
        if (p.drink && !sameCorp) drinkDropped = true;
        const row = Object.fromEntries(COLS.map((k) => [k, src[k] ?? null]));
        const id = await rpcSave(sb, c, {
          ...row, id: null, version: null, store_id: storeId, status: "draft", dishes: p.dishes,
          brand_id: x.brands.find((z) => z.store_id === storeId && z.name === srcBrand)?.id ?? null,
          drink_plan_id: sameCorp ? src.drink_plan_id : null,
        });
        // この媒体に出すか・媒体だけの言葉は写す（記録は写さない）
        const settings = p.listings.filter((l) => l.enabled === false || l.title_prefix || l.extra_text)
          .map((l) => ({ course_id: id, media: l.media, overrides: {}, enabled: l.enabled !== false, title_prefix: l.title_prefix ?? "", extra_text: l.extra_text ?? "" }));
        if (settings.length) ck(await sb.from("crs_media_listings").insert(settings));
        ids.push(id);
        await audit(sb, c.id, "crs_copy", { course_id: id, from: src.id, store_id: storeId });
      }
      return { ids, drinkDropped };
    }
    case "delete": {
      adminOnly(c);
      const k = await needCourse(sb, c, b.id);
      const msg = "消せるのは下書きだけです。使わなくなったコースは、状態を「終了」にしてください";
      if (k.status !== "draft") bad(msg);
      if (!(ck(await sb.from("crs_courses").delete().eq("id", k.id).eq("status", "draft").select("id")) as any[]).length) bad(msg);
      await audit(sb, c.id, "crs_delete", { course_id: k.id, store_id: k.store_id });
      return { ok: true };
    }
    case "drink_save": {
      adminOnly(c);
      const old: any = b.id ? (isUuid(b.id) ? ck(await sb.from("crs_drink_plans").select("*").eq("id", b.id).maybeSingle()) : null) : null;
      if (b.id && (!old || !c.corpIds.includes(old.corporation_id))) throw new GbpError(403, "この飲み放題は操作できません");
      const corporation_id = old ? old.corporation_id : String(b.corporationId ?? "");
      if (!c.corpIds.includes(corporation_id)) throw new GbpError(403, "この法人は操作できません");
      const row = {
        corporation_id, name: str(b.name, "名前", 60) || bad("飲み放題の名前を入れてください"),
        minutes: int(b.minutes, "時間（分）", 1, 600) ?? bad("時間（分）を入れてください"),
        last_order_minutes: int(b.lastOrderMinutes, "ラストオーダー（分）", 0, 600),
        body: str(b.body, "中身", 2000), sort_order: int(b.sortOrder, "並び順", 0, 100000) ?? 0,
        is_active: b.isActive !== false, updated_by: c.id, updated_at: nowIso(),
      };
      const saved: any = old
        ? ck(await sb.from("crs_drink_plans").update(row).eq("id", old.id).select("id").single())
        : ck(await sb.from("crs_drink_plans").insert(row).select("id").single());
      await audit(sb, c.id, "crs_drink_save", { drink_plan_id: saved.id, corporation_id });
      return { id: saved.id };
    }
    case "drink_delete": {
      adminOnly(c);
      const d: any = isUuid(b.id) ? ck(await sb.from("crs_drink_plans").select("id,corporation_id").eq("id", b.id).maybeSingle()) : null;
      if (!d || !c.corpIds.includes(d.corporation_id)) throw new GbpError(403, "この飲み放題は操作できません");
      const used = ck(await sb.from("crs_courses").select("id").eq("drink_plan_id", d.id)) as any[];
      if (used.length) bad(`${used.length}個のコースが使っているので、消せません。先にコースの飲み放題を変えてください`);
      ck(await sb.from("crs_drink_plans").delete().eq("id", d.id));
      await audit(sb, c.id, "crs_drink_delete", { drink_plan_id: d.id });
      return { ok: true };
    }
    case "preview": {
      const course = await needCourse(sb, c, b.id), media = needMedia(b.media), x = await context(sb, c), s = await sheet(sb, course, media), f = await familyData(sb, course);
      return {
        items: s.items, sig: s.sig, mediaCourseId: s.listing?.media_course_id ?? null, publishedAt: s.listing?.published_at ?? null,
        enabled: s.listing?.enabled !== false, title_prefix: s.listing?.title_prefix ?? "", extra_text: s.listing?.extra_text ?? "",
        state: stateOf(media, course, s.dishes, s.drink, s.listing, { today: today(), family: f.family, logs: f.logs }),
        blockers: blockers(s.items), warnings: warnsOf(x, course, s.dishes, s.listings, f.family),
      };
    }
    case "override_set": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.id), media = needMedia(b.media);
      notPast(course);
      const s = await sheet(sb, course, media);
      const key = String(b.key ?? "");
      if (key === "photo" || !s.items.some((i: any) => i.key === key && !i.fixed)) bad("この項目は変えられません");
      const overrides = { ...(s.listing?.overrides ?? {}) };
      if (b.value === null || b.value === undefined) delete overrides[key];
      else overrides[key] = str(b.value, "文", 5000);
      await saveListing(sb, course.id, media, s.listing, { overrides });
      await audit(sb, c.id, "crs_override_set", { course_id: course.id, media, key });
      return { ok: true };
    }
    case "media_set": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.id), media = needMedia(b.media);
      notPast(course);
      const row: Record<string, unknown> = {};
      if (b.enabled !== undefined) row.enabled = !!b.enabled;
      if (b.title_prefix !== undefined) row.title_prefix = str(b.title_prefix, "コース名の頭に付ける言葉", 60).replace(/\n/g, "");
      if (b.extra_text !== undefined) row.extra_text = str(b.extra_text, "内容の最初に足す文", 500);
      if (!Object.keys(row).length) bad("変えるところがありません");
      const p = await partsOf(sb, course);
      await saveListing(sb, course.id, media, p.listings.find((l) => l.media === media), row);
      await audit(sb, c.id, "crs_media_set", { course_id: course.id, media, keys: Object.keys(row) });
      return { ok: true };
    }
    case "mark_published": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.id), media = needMedia(b.media);
      notPast(course);
      const s = await sheet(sb, course, media);
      // 画面で見ていた内容と、いまの内容が同じときだけ記録する
      if (b.sig !== s.sig) throw conflict();
      if (s.listing?.enabled === false) bad("このコースは、この媒体に出さない設定です");
      const ng = blockers(s.items);
      if (ng.length) bad(ng.join("／"));
      const no = String(b.mediaCourseId ?? "").trim();
      if (no && !(media === "hotpepper" ? /^[A-Za-z0-9_-]{1,40}$/ : /^\d{1,20}$/).test(no)) bad("媒体の番号は、数字で入れてください");
      await record(sb, course, media, snapshotOf(s.items), no || s.listing?.media_course_id, c.id);
      await audit(sb, c.id, "crs_mark_published", { course_id: course.id, media });
      return { ok: true };
    }
    case "mark_removed": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.id), media = needMedia(b.media), s = await sheet(sb, course, media), f = await familyData(sb, course);
      if (stateOf(media, course, s.dishes, s.drink, s.listing, { today: today(), family: f.family, logs: f.logs }) !== "取り下げが必要") bad("取り下げる記録がありません。読み直してください");
      const at = nowIso();
      ck(await sb.from("crs_media_listings").update({ published_snapshot: null, removed_at: at }).in("course_id", f.family.map((k) => k.id)).eq("media", media));
      ck(await sb.from("crs_publish_log").insert({ course_id: course.id, media, kind: "removed", snapshot: null, at, by_user: c.id }));
      await audit(sb, c.id, "crs_mark_removed", { course_id: course.id, media });
      return { ok: true };
    }
    case "terms_add": {
      adminOnly(c);
      const start = day(b.start, "始まる") ?? bad("始まる日を入れてください");
      const list: any[] = Array.isArray(b.items) ? b.items : [];
      if (!list.length || list.length > 100) bad("コースを選んでください");
      const items: Record<string, unknown>[] = [];
      for (const it of list) { // 1つでもだめなら、どれも作らない
        const course = await needCourse(sb, c, it?.course_id);
        const mode = it.mode === "rest" ? "rest" : "next";
        if (mode === "rest" && phaseOf(course, today()) === "past") bad("過去の内容は、お休みにできません");
        items.push({
          course_id: course.id, version: Number(it.version), mode,
          ...(it.price_in !== undefined ? { price_in: int(it.price_in, "値段", 0, 1_000_000) } : {}),
          ...(it.prefix !== undefined ? { prefix: str(it.prefix, "季節の言葉", 60) } : {}),
        });
      }
      const r = ck(await sb.rpc("crs_terms_add", { p: { start, items }, p_user: c.id })) as any;
      if (r?.error === "conflict") throw conflict();
      if (r?.error) throw overlap();
      await audit(sb, c.id, "crs_terms_add", { start, course_ids: items.map((i) => i.course_id), new_ids: r.ids });
      return { ids: r.ids };
    }
    case "term_cancel": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.id), pt = await partsOf(sb, course), spots: [string, string][] = [];
      for (const l of pt.listings) { const a = l.media_course_id && Object.hasOwn(PUSH_ENV, l.media) ? await accountOf(sb, course, l.media) : null; if (a) spots.push([a.id, l.media_course_id]); }
      if (ck(await sb.rpc("crs_term_cancel", { p_id: course.id, p_user: c.id })) !== "ok") bad("この予定はやめられません（もう始まっているか、媒体に入れた記録があります）");
      // その日に媒体へ入れる予定も、一緒にやめる（残すと、消した内容がその日に入ってしまう）
      for (const [a, no] of spots) ck(await sb.from("crs_scheduled_changes").delete().eq("account_id", a).eq("media_course_id", no).eq("kind", "update").eq("run_on", course.apply_from).is("queued_at", null));
      await audit(sb, c.id, "crs_term_cancel", { course_id: course.id, store_id: course.store_id });
      return { ok: true };
    }
    case "log_get": {
      const log: any = isUuid(b.logId) ? ck(await sb.from("crs_publish_log").select("*").eq("id", b.logId).maybeSingle()) : null;
      if (!log) bad("この記録はありません");
      const course = await needCourse(sb, c, log.course_id), p = await partsOf(sb, course);
      const names = preview(log.media, course, p.dishes, p.drink, p.listings.find((l) => l.media === log.media))!;
      return {
        at: log.at, media: log.media, kind: log.kind,
        items: Object.entries(log.snapshot ?? {}).map(([key, value]) => ({ label: names.find((i: any) => i.key === key)?.label ?? key, value })),
      };
    }
    case "photo_list": return await photoList(sb, await needCourse(sb, c, b.courseId));
    case "photo_add": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.courseId), img = readJpeg(b.data, FILE_MAX);
      if (Math.max(img.w, img.h) > ORIGINAL_SIDE) bad(`写真の長い辺は${ORIGINAL_SIDE}までです`);
      if (Number(b.width) !== img.w || Number(b.height) !== img.h) bad("写真の大きさが合いません。もう一度選んでください");
      const have = await familyPhotos(sb, course), put = await putPhoto(sb, img.bytes);
      const saved = ck(await sb.from("crs_photos").insert({
        store_id: course.store_id, course_family_id: course.family_id ?? course.id, url: put.url, path: put.path, width: img.w, height: img.h, bytes: img.bytes.length,
        caption: "", sort_order: have.reduce((n, p) => Math.max(n, p.sort_order + 1), 0), is_active: true, created_by: c.id, created_at: nowIso(),
      }).select("id").single()) as any;
      await audit(sb, c.id, "crs_photo_add", { course_id: course.id, photo_id: saved.id });
      return { id: saved.id };
    }
    case "photo_sort": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.courseId), have = await familyPhotos(sb, course);
      const ids: string[] = Array.isArray(b.ids) ? b.ids.map(String) : [];
      if (ids.length !== have.length || new Set(ids).size !== ids.length || ids.some((id) => !have.some((p) => p.id === id))) throw conflict();
      for (let i = 0; i < ids.length; i++) ck(await sb.from("crs_photos").update({ sort_order: i }).eq("id", ids[i]));
      await audit(sb, c.id, "crs_photo_sort", { course_id: course.id });
      return { ok: true };
    }
    case "photo_caption": {
      adminOnly(c);
      const p = await needPhoto(sb, c, b.photoId);
      ck(await sb.from("crs_photos").update({ caption: str(b.caption, "写真の説明", PHOTO.gnavi.caption).replace(/\n/g, " ") }).eq("id", p.id));
      await audit(sb, c.id, "crs_photo_caption", { photo_id: p.id });
      return { ok: true };
    }
    case "photo_delete": {
      adminOnly(c);
      const p = await needPhoto(sb, c, b.photoId);
      ck(await sb.from("crs_photos").update({ is_active: false }).eq("id", p.id)); // 置き場の物は消さない
      await audit(sb, c.id, "crs_photo_delete", { photo_id: p.id });
      return { ok: true };
    }
    case "photo_push": {
      adminOnly(c);
      return { jobId: await requestPhoto(sb, c, await needCourse(sb, c, b.courseId), needPushMedia(b.media), b) };
    }
    case "photo_crop_save": {
      adminOnly(c);
      return await cropSave(sb, c, b);
    }
    case "login_list": {
      adminOnly(c);
      return await loginList(sb, c);
    }
    case "login_save": { // ID とパスワードを受けるのはここだけ。返事・監査・エラーに入れない。入れる先は社内情報管理
      adminOnly(c);
      const old = b.id ? await needLogin(sb, c, b.id) : null;
      const media = old ? old.media : String(b.media ?? ""), corp = old ? old.corporation_id : String(b.corporationId ?? "");
      if (!isLoginMedia(media)) bad("この媒体は準備中です");
      if (!c.corpIds.includes(corp)) throw new GbpError(403, "この法人は操作できません");
      const login = String(b.login ?? "").trim(), password = String(b.password ?? "");
      if (login.length > 200 || password.length > 200) bad("ID とパスワードは200字までです");
      if (old?.source === "env" && (login || password)) bad("このログインの ID とパスワードは、ここでは変えられません");
      if (old?.source !== "info" || old.info_credential_id == null) { // 社内情報管理にまだ無い物は、両方要る
        if (!old && (!login || !password)) bad("ID とパスワードを入れてください");
        if (!!login !== !!password) bad("ID とパスワードを入れ直すときは、両方入れてください");
      }
      const loginType = media === "gnavi" && (b.loginType ?? old?.login_type) === "group" ? "group" : "merchant";
      const storeId = b.storeId ? String(b.storeId) : null;
      if (storeId && !c.storeIds.includes(storeId)) throw new GbpError(403, "このお店は操作できません");
      const id = await infoRpc(sb, "crs_login_put", {
        p_id: old?.id ?? null, p_corp: corp, p_media: media, p_label: str(b.label, "覚え書き", 60), p_login_type: loginType,
        p_login: login, p_password: password, p_stores: storeId ? [storeId] : [], p_user: c.id,
      }) as string;
      await audit(sb, c.id, "crs_login_save", { login_id: id, media, new: !old });
      return { id };
    }
    case "login_link": { // 社内情報管理にある登録を使う。選んだら、そのまま確かめる
      adminOnly(c);
      const ids = Array.isArray(b.credentialIds) ? [...new Set(b.credentialIds.map(String))] as string[] : [];
      if (!ids.length || ids.length > 30 || !ids.every(isUuid)) bad("使う登録を選んでください");
      const info: any = ck(await sb.rpc("crs_info_list", { p_user: c.id }));
      const mine = ids.map((id) => (info.items as any[]).find((k) => k.id === id && c.corpIds.includes(k.corporationId)));
      if (mine.some((k) => !k || !isLoginMedia(k.media))) bad("この登録は使えません");
      if (mine.some((k) => !k.ready)) bad("ID かパスワードが空の登録があります。社内情報管理で入れてください");
      for (const id of ids) await useCredential(sb, c, id);
      return { linked: ids.length };
    }
    case "info_put": { // 社内情報管理に、媒体の ID・パスワードを足す・直す（空の方は変えない）。ID とパスワードは返事・監査・エラーに入れない
      adminOnly(c);
      const login = String(b.login ?? "").trim(), password = String(b.password ?? ""), credId = b.credentialId ? String(b.credentialId) : null;
      if (login.length > 200 || password.length > 200) bad("ID とパスワードは200字までです");
      let media = String(b.media ?? ""), unit: any = null;
      if (credId) {
        const info: any = ck(await sb.rpc("crs_info_list", { p_user: c.id })), k = (info.items as any[]).find((k) => k.id === credId && c.corpIds.includes(k.corporationId));
        if (!k) bad("この登録は使えません");
        media = k.media;
        if (!login && !password) bad("変えるほうを入れてください");
        if (!k.ready && (!login || !password)) bad("ID とパスワードを両方入れてください");
      } else {
        if (!LOGIN_MEDIA.some((m) => m.key === media)) bad("この媒体は登録できません");
        unit = await needUnit(sb, c, b);
        if (!login || !password) bad("ID とパスワードを入れてください");
      }
      const id = await infoRpc(sb, "crs_info_put", { p_cred: credId, p_store: unit?.storeId ?? null, p_brand: unit?.brandName ?? "", p_media: media, p_login: login, p_password: password, p_user: c.id }) as string;
      await audit(sb, c.id, "crs_info_put", { credential_id: id, media, new: !credId });
      if (unit) await setUnused(sb, c, unit, media, false);
      if (isLoginMedia(media)) await useCredential(sb, c, id, media === "gnavi" ? (b.loginType === "group" ? "group" : "merchant") : undefined);
      return { id, checking: isLoginMedia(media) };
    }
    case "info_tie": { // お店が決まっていない登録に、お店を決める
      adminOnly(c);
      const credId = String(b.credentialId ?? ""), unit = await needUnit(sb, c, b);
      if (!isUuid(credId)) bad("この登録は使えません");
      await infoRpc(sb, "crs_info_tie", { p_cred: credId, p_store: unit.storeId, p_brand: unit.brandName, p_user: c.id });
      await audit(sb, c.id, "crs_info_tie", { credential_id: credId, store_id: unit.storeId });
      return { ok: true };
    }
    case "media_unused": { // この看板は、この媒体を使っていない（画面の数え方だけに使う）
      adminOnly(c);
      const media = String(b.media ?? ""), unit = await needUnit(sb, c, b);
      if (!LOGIN_MEDIA.some((m) => m.key === media)) bad("媒体を選んでください");
      await setUnused(sb, c, unit, media, b.unused === true, b.unused !== true);
      return { ok: true };
    }
    case "login_delete": {
      adminOnly(c);
      const l = await needLogin(sb, c, b.id);
      const r = ck(await sb.rpc("crs_login_delete", { p_id: l.id })) as string;
      if (r === "used") bad("このログインでつないだ看板があります。先に「外す」を押してください");
      if (r === "env") bad("このログインは消せません");
      if (r !== "ok") bad("いま確かめているところです。終わってから、もう一度押してください");
      await audit(sb, c.id, "crs_login_delete", { login_id: l.id });
      return { ok: true };
    }
    case "login_check": {
      adminOnly(c);
      const l = await needLogin(sb, c, b.id);
      if (l.status === "failed") {
        // もう一度試すのは、人が注意を見て押したときだけ。続けて間違えると媒体に止められるので、1時間に3回まで
        if (l.source !== "env") {
          if (b.again !== true) bad(loginFailed);
          const past = ck(await sb.from("crs_push_jobs").select("id,created_at").eq("login_id", l.id).eq("kind", "discover").eq("error_kind", "auth_expired").order("created_at", { ascending: false }).limit(3)) as any[];
          if (past.length === 3 && Date.now() - Date.parse(past[2].created_at) < 36e5) bad("続けて3回ログインできなかったので、いったん止めています。媒体に止められないよう、1時間ほどあけるか、ID とパスワードを直してください");
        }
        ck(await sb.from("crs_media_logins").update({ status: "new", last_error_kind: null }).eq("id", l.id));
      }
      const id = await addJob(sb, { account_id: null, login_id: l.id, kind: "discover", created_by: c.id });
      await audit(sb, c.id, "crs_login_check", { login_id: l.id, job_id: id });
      return { jobId: id };
    }
    case "account_link": {
      adminOnly(c);
      const l = await needLogin(sb, c, b.loginId), x = await context(sb, c);
      const extId = String(b.extId ?? ""), storeId = String(b.storeId ?? ""), brandId = b.brandId ? String(b.brandId) : null;
      const found = (ck(await sb.from("crs_media_found").select("*").eq("login_id", l.id).eq("ext_id", extId)) as any[])[0];
      if (!found) bad("このお店は、このログインの一覧にありません。「確かめる」を押してください");
      if (!c.storeIds.includes(storeId)) throw new GbpError(403, "このお店は操作できません");
      const mine = x.brands.filter((z) => z.store_id === storeId && z.is_active !== false);
      if (brandId ? !mine.some((z) => z.id === brandId) : mine.length) bad("看板を選んでください");
      const old = (ck(await sb.from("crs_media_accounts").select("*").eq("media", l.media).eq("ext_id", extId)) as any[])[0];
      if (old && !c.storeIds.includes(old.store_id)) throw new GbpError(403, "このお店は、ほかの法人のお店につないであります");
      if (old?.is_active) bad("このお店は、もうつないであります");
      const same = ck(await sb.from("crs_media_accounts").select("*").eq("store_id", storeId).eq("media", l.media).eq("is_active", true)) as any[];
      if (same.some((a) => (a.brand_id ?? null) === brandId)) bad("この看板には、もう別のお店の番号をつないであります。先に外してください");
      const row = { store_id: storeId, brand_id: brandId, media: l.media, ext_id: extId, label: found.name, login_id: l.id, is_active: true };
      let accountId: string;
      if (old) {
        ck(await sb.from("crs_media_current").delete().eq("account_id", old.id)); // 外す前に読んだ値は使わない
        ck(await sb.from("crs_media_accounts").update(row).eq("id", old.id));
        accountId = old.id;
      } else accountId = (ck(await sb.from("crs_media_accounts").insert(row).select("id").single()) as any).id;
      const jobId = await addJob(sb, { account_id: accountId, kind: "read", created_by: c.id });
      await audit(sb, c.id, "crs_account_link", { account_id: accountId, login_id: l.id, store_id: storeId });
      // 社内情報管理でお店が決まっていない登録なら、そちらにもこのお店を入れる（直す権限が無い人のときは、入れずに進む）
      if (l.info_credential_id) {
        const info: any = ck(await sb.rpc("crs_info_list", { p_user: c.id })), k = (info.items as any[]).find((k) => k.id === l.info_credential_id);
        if (info.canEdit && k && !k.storeIds.length) await sb.rpc("crs_info_tie", { p_cred: k.id, p_store: storeId, p_brand: mine.length > 1 ? mine.find((z) => z.id === brandId)!.name : "", p_user: c.id });
      }
      return { accountId, jobId };
    }
    case "account_unlink": {
      adminOnly(c);
      const a = await needAccount(sb, c, b.accountId);
      ck(await sb.from("crs_push_jobs").update({ status: "cancelled", finished_at: nowIso() }).eq("account_id", a.id).eq("status", "queued"));
      ck(await sb.from("crs_media_accounts").update({ is_active: false }).eq("id", a.id)); // 台帳は消さない
      await audit(sb, c.id, "crs_account_unlink", { account_id: a.id });
      return { ok: true };
    }
    case "read_request": {
      adminOnly(c);
      const a = await needAccount(sb, c, b.accountId);
      const login: any = a.login_id ? ck(await sb.from("crs_media_logins").select("status").eq("id", a.login_id).maybeSingle()) : null;
      if (login?.status === "failed") bad(loginFailed);
      const id = await addJob(sb, { account_id: a.id, kind: "read", created_by: c.id });
      await audit(sb, c.id, "crs_read_request", { account_id: a.id, job_id: id });
      return { jobId: id };
    }
    case "push_status": {
      const j: any = isUuid(b.jobId) ? ck(await sb.from("crs_push_jobs").select("*").eq("id", b.jobId).maybeSingle()) : null;
      if (!j) bad("この記録はありません");
      if (j.kind === "discover") { adminOnly(c); await needLogin(sb, c, j.login_id); return jobView(j); }
      await needAccount(sb, c, j.account_id);
      await applyJob(sb, j);
      return jobView(j);
    }
    case "jobs_get": { // 進み具合だけを見る（待っている間、くり返し呼ぶ）
      const storeId = String(b.storeId ?? "");
      if (!c.storeIds.includes(storeId)) throw new GbpError(403, "このお店は見られません");
      const accounts = ck(await sb.from("crs_media_accounts").select("*").eq("store_id", storeId).eq("is_active", true)) as any[];
      const jobs = await recentJobs(sb, accounts);
      for (const j of jobs) await applyJob(sb, j);
      return { jobs: jobs.map((j) => recentView(j, accounts)) };
    }
    case "current_get": {
      const course = await needCourse(sb, c, b.id);
      return await compare(sb, course, needPushMedia(b.media));
    }
    case "push_request": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.id);
      return { jobId: await requestPush(sb, c, course, needPushMedia(b.media), b) };
    }
    case "show_request": { // お客様に出す・下げる
      adminOnly(c);
      const course = await needCourse(sb, c, b.id), media = needPushMedia(b.media);
      if (typeof b.on !== "boolean") bad("出すか下げるかを選んでください");
      return { jobId: await requestShow(sb, c, course, media, b.on) };
    }
    case "bulk_get": {
      adminOnly(c);
      return await bulkList(sb, c, needStore(c, b.storeId), needPushMedia(b.media));
    }
    case "bulk_push": { // 1件ずつ push_request と同じ点検。1件の失敗で、ほかは止めない
      adminOnly(c);
      const storeId = needStore(c, b.storeId), media = needPushMedia(b.media);
      if (!pushReady(media)) bad(`${mediaName(media)}への自動入力は、まだ使えません（準備中）`);
      const items: any[] = Array.isArray(b.items) ? b.items : [];
      if (!items.length) bad("入れるコースを選んでください");
      if (items.length > 30) bad("一度に入れられるのは、30コースまでです");
      const results: { courseId: string; jobId?: string; error?: string; photoJobId?: string; photoError?: string }[] = [];
      for (const it of items) {
        const courseId = String(it?.courseId ?? "");
        try {
          const course = await needCourse(sb, c, courseId);
          if (course.store_id !== storeId) throw new GbpError(403, "このコースは操作できません");
          const r: any = { courseId }, why = (e: unknown) => e instanceof GbpError ? e.message : "うまくいきませんでした。少し待ってやり直してください";
          if (!it.photo || it.keys?.length) try { r.jobId = await requestPush(sb, c, course, media, it); } catch (e) { r.error = why(e); }
          // 文と写真は別の仕事。片方がだめでも、もう片方は入れる
          if (it.photo) try { r.photoJobId = await requestPhoto(sb, c, course, media, it.photo); } catch (e) { r.photoError = why(e); }
          results.push(r);
        } catch (e) {
          results.push({ courseId, error: e instanceof GbpError ? e.message : "うまくいきませんでした。少し待ってやり直してください" });
        }
      }
      await audit(sb, c.id, "crs_bulk_push", { store_id: storeId, media, count: results.filter((r) => r.jobId).length, photos: results.filter((r) => r.photoJobId).length, failed: results.filter((r) => r.error || r.photoError).length });
      return { results };
    }
    case "outside_apply": { // 媒体で直接変わったことを、管理システムに合わせる（媒体は変えない）
      adminOnly(c);
      const course = await needCourse(sb, c, b.id), media = needPushMedia(b.media), mode = String(b.mode ?? "");
      notPast(course);
      const s = await sheet(sb, course, media), account = await accountOf(sb, course, media);
      if (!account || !s.listing?.media_course_id) bad("このコースの番号がありません");
      const all = ck(await sb.from("crs_media_current").select("*").eq("account_id", account.id)) as any[];
      const cur = all.find((r) => r.media_course_id === s.listing.media_course_id) ?? null, readAt = all.reduce((m: string | null, r) => !m || r.read_at < m ? r.read_at : m, null);
      const o = outsideOf(media, s.items, s.listing, cur, readAt), family = (await familyData(sb, course)).family.map((k) => k.id);
      if (!o) throw conflict();
      if (mode === "stop") { // もう載せない = 出さない設定にする
        if (o.kind !== "stopped" && o.kind !== "gone") throw conflict();
        const at = nowIso();
        ck(await sb.from("crs_media_listings").update({ enabled: false, published_snapshot: null, removed_at: at }).in("course_id", family).eq("media", media));
        ck(await sb.from("crs_publish_log").insert({ course_id: course.id, media, kind: "removed", snapshot: null, at, by_user: c.id }));
      } else {
        if (!["base", "media"].includes(mode)) bad("入れ方を選んでください");
        const keys = [...new Set((Array.isArray(b.keys) ? b.keys : []).map(String))] as string[];
        if (o.kind !== "changed" || keys.some((k) => { const i = o.items.find((z: any) => z.key === k); return !i || b.expected?.[k] !== i.now; })) throw conflict();
        if (!keys.length) bad("取り込む項目を選んでください");
        const fix = mode === "base" ? baseFix(media, course, s.dishes, s.drink, s.listing, cur, keys) : { fields: {}, keys: [] as string[] };
        if (Object.keys(fix.fields).length) {
          await rpcSave(sb, c, { ...Object.fromEntries(COLS.map((k) => [k, course[k] ?? null])), apply_from: course.apply_from ?? null, apply_to: course.apply_to ?? null, ...fix.fields, id: course.id, version: course.version, store_id: course.store_id, dishes: s.dishes });
        }
        const took: Record<string, string> = Object.fromEntries(o.items.filter((i: any) => keys.includes(i.key)).map((i: any) => [i.key, i.now]));
        const overrides = { ...(s.listing.overrides ?? {}) };
        for (const k of keys) if (fix.keys.includes(k)) delete overrides[k]; else overrides[k] = took[k];
        ck(await sb.from("crs_media_listings").update({ published_snapshot: { ...s.listing.published_snapshot, ...took } }).in("course_id", family).eq("media", media));
        ck(await sb.from("crs_media_listings").update({ overrides }).eq("id", s.listing.id));
      }
      await audit(sb, c.id, "crs_outside_apply", { course_id: course.id, media, mode, keys: b.keys ?? [] });
      return { ok: true };
    }
    case "unknown_hide": { // 管理システムに無いコースを、もう知らせない（「媒体から取り込む」からは、いつでも入れられる）
      adminOnly(c);
      const a = await needAccount(sb, c, b.accountId), nos = (Array.isArray(b.nos) ? b.nos : []).map(String).filter((n: string) => NO.test(n)).slice(0, 200);
      if (!nos.length) bad("コースを選んでください");
      ck(await sb.from("crs_media_accounts").update({ hidden_nos: [...new Set([...(a.hidden_nos ?? []), ...nos])] }).eq("id", a.id));
      await audit(sb, c.id, "crs_unknown_hide", { account_id: a.id, count: nos.length });
      return { ok: true };
    }
    case "sort_get": {
      adminOnly(c);
      return await sortList(sb, c, await needAccount(sb, c, b.accountId));
    }
    case "sort_request": {
      adminOnly(c);
      const a = await needAccount(sb, c, b.accountId);
      if (!SORTABLE.includes(a.media)) bad("この媒体は、まだ並べ替えできません");
      if (!pushReady(a.media)) bad(`${mediaName(a.media)}への自動入力は、まだ使えません（準備中）`);
      notHeld(a.media);
      const login: any = a.login_id ? ck(await sb.from("crs_media_logins").select("status").eq("id", a.login_id).maybeSingle()) : null;
      if (login?.status === "failed") bad(loginFailed);
      if ((ck(await sb.from("crs_push_jobs").select("id").eq("account_id", a.id).eq("kind", "show").in("status", ["queued", "running"])) as any[]).length) bad(`${mediaName(a.media)}で、コースを出す・下げる途中です。終わってから、もう一度押してください`);
      const { rows, reason } = await listedRows(sb, a.id);
      if (reason) bad(reason);
      const now: string[] = rows.map((r) => r.media_course_id);
      if (JSON.stringify(b.expected) !== JSON.stringify(now)) throw conflict();
      const ids = needIds(b.ids);
      if (ids.length !== now.length || ids.some((x) => !now.includes(x))) bad("並べ替えるコースが合いません。もう一度開き直してください");
      if (ids.every((x, i) => x === now[i])) bad("順番が変わっていません");
      const jobId = await addJob(sb, { account_id: a.id, kind: "sort", changes: { order: ids }, expected: { order: now }, created_by: c.id });
      if (b.same === true) { // ほかの媒体にも使えるように、台帳の並び順もそろえる
        const mine = await coursesOfAccount(sb, a), byNo = await coursesByNo(sb, a.media, ids, mine);
        await reorderLedger(sb, mine, ids.flatMap((no) => byNo.get(no)?.id ?? []));
      }
      await audit(sb, c.id, "crs_sort_request", { account_id: a.id, job_id: jobId, same: b.same === true });
      return { jobId };
    }
    case "sort_save": { // 台帳の並び順だけ（媒体には何も入れない）
      adminOnly(c);
      const storeId = needStore(c, b.storeId), brandId = b.brandId ? String(b.brandId) : null, ids = needIds(b.ids);
      const mine = (ck(await sb.from("crs_courses").select("*").eq("store_id", storeId)) as any[]).filter((k) => !brandId || k.brand_id === brandId);
      if (ids.some((id) => !mine.some((k) => k.id === id))) throw new GbpError(403, "このコースは操作できません");
      await reorderLedger(sb, mine, ids);
      await audit(sb, c.id, "crs_sort_save", { store_id: storeId, count: ids.length });
      return { ok: true };
    }
    case "push_cancel": {
      adminOnly(c);
      const j: any = isUuid(b.jobId) ? ck(await sb.from("crs_push_jobs").select("*").eq("id", b.jobId).maybeSingle()) : null;
      if (!j) bad("この記録はありません");
      if (j.kind === "discover") await needLogin(sb, c, j.login_id);
      else await needAccount(sb, c, j.account_id);
      const hit = ck(await sb.from("crs_push_jobs").update({ status: "cancelled", finished_at: nowIso() }).eq("id", j.id).eq("status", "queued").select("id")) as any[];
      if (!hit.length) bad("もう始まっているので、やめられません");
      await audit(sb, c.id, "crs_push_cancel", { job_id: j.id });
      return { ok: true };
    }
    case "import_preview": {
      adminOnly(c);
      const a = await needAccount(sb, c, b.accountId), d = await importData(sb, c, a), job = await lastJob(sb, a.id, "read");
      return {
        sig: d.sig, job: jobView(job), readAt: d.rows.reduce((m: string | null, r) => !m || r.read_at > m ? r.read_at : m, null),
        media: d.media,
        courses: d.parsed.map(({ r, p }) => {
          const k = d.link.get(r.media_course_id);
          return { mediaCourseId: r.media_course_id, name: p.course.name, title: String(r.fields[MEDIA_OPS[d.media as "tabelog"].titleKey] ?? ""), price: p.course.price_in, listed: r.listed, dishCount: p.dishes.length, registered: d.registered.has(r.media_course_id), linkTo: k ? { id: k.id, name: k.name } : null };
        }),
      };
    }
    case "import_apply": {
      adminOnly(c);
      const a = await needAccount(sb, c, b.accountId), d = await importData(sb, c, a);
      if (b.sig !== d.sig) throw new GbpError(409, "読んだ内容が新しくなりました。もう一度開き直してください", "conflict");
      const want = new Set((Array.isArray(b.mediaCourseIds) ? b.mediaCourseIds : []).map(String));
      const rows = d.parsed.filter(({ r }) => want.has(r.media_course_id) && !d.registered.has(r.media_course_id));
      if (!rows.length) bad("台帳に入れるコースを選んでください");
      const links: Record<string, unknown> = b.links ?? {};
      // 相手は、この看板の、まだこの媒体の番号が無いコースだけ。同じ相手に2つは結ばない
      const to = rows.map(({ r }) => links[r.media_course_id]).filter(Boolean);
      if (new Set(to).size !== to.length) bad("同じコースに、2つは結べません");
      if (to.some((id) => !d.free.some((k) => k.id === id))) throw new GbpError(409, "台帳が変わりました。もう一度開き直してください", "conflict");
      const ids: string[] = [], made_: Record<string, string> = {}, media = d.media;
      for (const { r, p } of rows) {
        if (links[r.media_course_id]) {
          const course = d.free.find((k) => k.id === links[r.media_course_id])!;
          await linkCourse(sb, c.id, course, media, r);
          ids.push(course.id);
          await audit(sb, c.id, "crs_import_link", { course_id: course.id, account_id: a.id, media_course_id: r.media_course_id });
          continue;
        }
        let drink: any = p.drink?.id ? d.plans.find((z) => z.id === p.drink!.id) : null;
        if (p.drink && !drink && d.corp) {
          drink = ck(await sb.from("crs_drink_plans").insert({ corporation_id: d.corp, name: p.drink.name, minutes: p.drink.minutes, body: p.drink.body, last_order_minutes: (p.drink as any).last_order_minutes ?? null, sort_order: 0, is_active: true, updated_by: c.id }).select("*").single());
          d.plans.push(drink);
        }
        const course = {
          ...p.course, store_id: a.store_id, brand_id: a.brand_id, drink_plan_id: drink?.id ?? null, stay_minutes: (p.course as any).stay_minutes ?? null, photo_url: null, match_word: "", sort_order: 0, apply_from: null, apply_to: null,
        };
        const id = await rpcSave(sb, c, { ...course, id: null, version: null, dishes: p.dishes.map((x: any) => ({ ...x, offset_minutes: null, station: null })) });
        const overrides = mediaOverrides(media, course, p.dishes, drink, r.fields, r.listed);
        const snapshot = snapshotOf(preview(media, course, p.dishes, drink, { overrides })!);
        // 掲載していないコースは、載っていない扱い（removed_at）。そうしないと「取り下げが必要」になる
        const made = await sb.from("crs_media_listings").insert({
          course_id: id, media, media_course_id: r.media_course_id, overrides, published_snapshot: snapshot,
          published_at: r.read_at, published_by: c.id, removed_at: r.listed ? null : r.read_at,
        });
        if (made.error) { await sb.from("crs_courses").delete().eq("id", id); ck(made); } // 番号の無い台帳を残さない
        // ほかの媒体に載っていないと分かっている物は、そこには「出さない」にしておく（「新しく入れる」の作業を増やさない）
        for (const m of [...new Set([b.off?.[r.media_course_id]].flat().filter((m: any) => m !== media && Object.hasOwn(MEDIA, m)))] as string[]) ck(await sb.from("crs_media_listings").insert({ course_id: id, media: m, enabled: false }));
        ids.push(id); made_[r.media_course_id] = id;
        await audit(sb, c.id, "crs_import", { course_id: id, account_id: a.id, media_course_id: r.media_course_id });
      }
      return { ids, made: made_ };
    }
    case "import_plan": { // 全部のお店の「まとめて結ぶ」の案。何も変えない
      adminOnly(c);
      const x = await context(sb, c), accounts = (ck(await sb.from("crs_media_accounts").select("*").in("store_id", c.storeIds).eq("is_active", true)) as any[]).filter((a) => Object.hasOwn(PUSH_ENV, a.media));
      const data = await Promise.all(accounts.map((a) => importData(sb, c, a, x))), units = new Map<string, any>();
      accounts.forEach((a, i) => {
        const d = data[i], key = `${a.store_id}|${a.brand_id ?? ""}`, u = units.get(key) ?? { key, ledger: d.ledger, accounts: [] };
        u.accounts.push({ id: a.id, media: a.media, taken: d.taken, rows: d.parsed.map(({ r, p }) => ({ no: r.media_course_id, listed: r.listed, title: String(r.fields[MEDIA_OPS[a.media as "tabelog"].titleKey] ?? ""), done: d.registered.has(r.media_course_id), p })) });
        units.set(key, u);
      });
      const name = (key: string) => { const [s, b] = key.split("|"), many = x.brands.filter((z) => z.store_id === s && z.is_active !== false).length > 1; return (x.stores.find((z) => z.id === s)?.name ?? "") + (many ? `／${x.brands.find((z) => z.id === b)?.name ?? ""}` : ""); };
      const order = (key: string) => x.stores.findIndex((s) => s.id === key.split("|")[0]);
      return { units: linkPlan([...units.values()]).map((u: any) => ({ ...u, name: name(u.key), accounts: u.accounts.map((a: any) => ({ ...a, sig: data[accounts.findIndex((z) => z.id === a.id)].sig })) })).sort((a: any, b: any) => order(a.key) - order(b.key)) };
    }
  }
  throw new GbpError(400, "不明な操作です");
}
