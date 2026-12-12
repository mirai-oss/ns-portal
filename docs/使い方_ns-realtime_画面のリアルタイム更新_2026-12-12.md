# 使い方: 画面のリアルタイム更新の土台（管理ボード19番・担当F）

合図は「中身のない通知」だけ。受けた画面が、今までの取り直し（RPC・fetch）をもう一度呼ぶ。

## 画面側（2行）
```html
<script src="ns-realtime.js"></script>   <!-- save-status.js / ns-form.js と同じ並びに -->
```
```js
// 取り直しの関数を渡すだけ。入力中・窓が開いている間は後回し（終わったら反映）にしたいときは defer。
NsRealtime.on("ns:tasks", () => reloadTasks(), { defer: () => NsRealtime.typing() || modalOpen() });
```
- 話題: `ns:invoices`（請求書）／`ns:tasks`（本部タスク）／`ns:approvals`（申請・承認）／`ns:notifications`（通知・バッジ）。
- `NsRealtime.on()` は解除用の関数を返す。`NsRealtime.isLive()` で今つながっているか分かる。
- **今までの定期取得（setInterval 等）は消さない。** つながらない・部品が読めないときは、それが今までどおり動く。
- 未ログインでは接続しない。トークンの更新は画面側が localStorage（nsportal_session_v1）に保存したものに自動で追従する。
- 同じ話題の合図は 0.3 秒まとめて 1 回・前回から 1.5 秒あける（12/12 に短縮）。重い一覧は `{ debounceMs: 3000, minGapMs: 10000 }` のように長くしてよい。
- 再接続したとき・タブが表に戻ったときは、取りこぼし防止に 1 回取り直す（取り直しが二重に動いても壊れない作りにしておく）。

## DB 側（担当が SQL を作り、社長に見せて OK をもらってから）
```sql
select public.ns_rt_attach('public.テーブル名', 'ns:話題');   -- 文単位の合図トリガーを付ける（付け直し可）
```
- 一括取り込みでも合図は 1 文 1 回。合図の失敗で元の保存は止まらない。
- 外すとき: `drop trigger ns_rt_<12桁> on public.テーブル名;`（名前は ns_rt_ + md5(表名|話題) の先頭 12 桁。段1の ROLLBACK SQL に計算式の例）。
- 合図に氏名・金額・ID は載らない。見える範囲は今までどおり RPC / RLS が決める。

## ファイル
- supabase/2026-12-12_realtime_foundation.sql（関数 ns_rt_signal / ns_rt_attach・受信ポリシー 1 本）と ROLLBACK
- supabase/2026-12-12_realtime_stage1_triggers.sql（段1: hq_tasks・hq_task_steps・hq_notifications・申請 3 表）と ROLLBACK
- ns-realtime.js（画面の共通部品。公式ライブラリは使わず、Realtime の公開仕様に沿った自作の接続部品）
- test/（DB 9＋段1 1 項目、部品 16 項目）

## Presence（「◯◯さんが対応中」「入力中…」）— 12/13 追加

**「対応中」は目安であって鍵ではない。二重を止める本体は、サーバー側の確認（登録の直前に、登録済み・状態の変化を確かめて断る）。** 表示だけに頼って二重を防いだことにしない。

```js
const p = NsRealtime.presence("ns:presence:invoices", { onChange: others => 描く(others) });   // 話題は ns:presence:英小文字数字_
p.set({ item: "<請求書のID>", mode: "working", name: "表示名" });      // 開いたとき（始めた時刻 since は自動）
p.typing({ item: "<ID>", mode: "working", name: "表示名" });           // 入力欄の oninput から（2秒に1回まで・止まって4秒で元の状態に戻る）
p.clear();  p.others();  p.off();                                       // 閉じるとき／相手一覧／解除
```
- `others` は自分（このタブ）を除いた `[{key, item, mode, name, since}]`。つながっていない間は空になる（表示を消す）。
- 載せてよいのは **表示名・対象の番号・状態・始めた時刻だけ**（金額・内容は載せない）。表示名は画面の申告なので、重要な判断には使わない。
- 話題ごとに参加できる人はDBの関数 `public.ns_rt_topic_allowed(topic)` が決める（定義のない話題は不可）。今: `ns:presence:invoices`＝社長・本部・マスターだけ／`ns:presence:tasks`＝有効な利用者。話題を足すときは、この関数に1行足すSQL（社長OK）。
- 1画面で WebSocket は1本（話題が増えても同じ接続を使う）。
- ファイル: `supabase/2026-12-13_realtime_presence_policies.sql`（ROLLBACK付き。presence の SELECT/INSERT ポリシー＋上の関数。broadcast の INSERT は作らない＝画面から合図は送れないまま）。

## 保存先がスプレッドシート(GAS)の項目の合図 — `ns_rt_poke`（12/13 追加）

表の変更で自動の合図が出ない項目（経営ダッシュボードの入金メモ・PL入力・目標など）は、**保存が成功したあとに、保存した画面が1回だけ**窓口を呼ぶ。

```js
// 保存が成功したあとだけ。失敗しても保存は止めず握りつぶす（ポータルのログインのトークンで呼ぶ）
fetch(SUPA_URL + "/rest/v1/rpc/ns_rt_poke", { method: "POST", headers: { apikey: KEY, Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ p_topic: "ns:pl" }) }).catch(() => {});
```
- 戻り値: `true`＝合図を出した／`false`＝同じ話題が直前2秒以内に出ていた（または送信失敗）。どちらでも何もしなくてよい。エラー（未ログイン=28000／役職なし・一覧に無い話題=42501）も握りつぶしてよい。
- 話題と頼める人は関数の中の一覧だけ: `ns:deposit_note`（入金メモ）・`ns:pl`（PL入力・広告費・広告売上・広告除外）・`ns:target`（目標・日別目標・週次）。いずれも社長・本部・マスター（`_is_request_admin`）。**話題を足すときは、関数に1行足すSQL（予行→社長OK）。**`ns:presence:` 系・表の合図で足りている話題は入れない。
- 合図は中身なし。受け取る画面は `NsRealtime.on("ns:pl", 取り直す関数, {defer: 入力中か})`。
- 画面から合図を直接送る口（broadcast の INSERT ポリシー）は作っていない。記録用の表 `public.ns_rt_poke_log`（同じ話題を2秒以内に出さないための時刻だけ）は直接は誰も読み書きできない。
- GAS には鍵を足さない（GAS から直接は呼ばない）。ポータルのログインを通っていない入り方の人は頼めない（従来の定期確認のまま）。
- ファイル: `supabase/2026-12-13_realtime_poke.sql`（ROLLBACK付き）。

## 「画面を開いている間だけつなぐ」使い方（12/13 追加・日報）

`const off = NsRealtime.on("ns:chat", fn)` の `off()` を呼ぶと、その話題の受け手が最後だったときはサーバー側からも抜け、すべての話題の受け手がいなくなれば接続も閉じる（再接続もしない）。次に `on` すればまた張る。常時つなぐ画面は `off` を呼ばないので影響なし。画面が自前のログイン情報を持つときは `window.NS_RT_CONFIG = { sessionFn: () => ({ at: アクセストークン, uid: ユーザーID }) }` で渡す（無ければ localStorage の `nsportal_session_v1` を読む）。

## 重い取り直しの画面向け（12/13 追加）: 取りこぼし防止の取り直しを軽くする

- タブが表に戻ったときの取り直しは、**裏にいた時間が60秒以上のときだけ**にした（裏でも合図では取り直しているため）。値は `NS_RT_CONFIG.visibleRefetchMinHiddenMs` で変えられる。
- 取り直しがとても重い画面（例: 経営ダッシュボードの全体の読み込み）は、`NsRealtime.on("ns:pl", 取り直す関数, { catchUp:false })` にする。再接続・タブ復帰では取り直さず、**本物の合図があったときだけ**動く（そのぶん、つながらなかった間の変更は次の定期取得まで反映されない。今までの定期取得は残すこと）。
- 全体の再読み込み関数を、合図の受信に直結しない（必要な分だけ軽く取り直す）。
