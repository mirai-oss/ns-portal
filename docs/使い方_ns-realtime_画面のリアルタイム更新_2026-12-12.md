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
