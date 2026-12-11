import { assertEquals, assert } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { threadKey, dateLabel, parentText, parentBlocks, bodyChunks, tallyLine, cardBlocks, parseComment, commentModal, esc, canReact, AI_READ, AI_LIKE, AI_COMMENT, CALLBACK_COMMENT } from "./exec-report.ts";

Deno.test("営業日の表示: 曜日つき", () => {
  assertEquals(dateLabel("2026-12-11"), "12/11（金）");
  assertEquals(dateLabel("2026-12-12"), "12/12（土）");
  assertEquals(dateLabel("2026-01-04"), "1/4（日）");
  assertEquals(parentText("2026-12-11"), "📅 12/11（金）　役員日報");
  assertEquals(dateLabel("変な値"), "変な値");
});

Deno.test("長い本文は 2800 字以内に分ける・中身は欠けない", () => {
  const body = Array.from({ length: 300 }, (_, i) => `行${i}：` + "あ".repeat(30)).join("\n");
  const ch = bodyChunks(body);
  assert(ch.length > 1);
  for (const c of ch) assert(c.length <= 2800);
  assertEquals(ch.join("\n"), body);
  assertEquals(bodyChunks("短い"), ["短い"]);
  assertEquals(bodyChunks(""), [""]);
  const one = "x".repeat(7000);   // 改行なしの長い 1 行も強制的に切る
  assertEquals(bodyChunks(one).join(""), one);
});

Deno.test("集計行: 人数・名前・件数", () => {
  assertEquals(tallyLine({ readers: [], likers: [], comments: 0 }), "✅ 既読 0名　👍 0　💬 0件");
  assertEquals(tallyLine({ readers: ["A", "B"], likers: ["A"], comments: 2 }), "✅ 既読 2名（A・B）　👍 1（A）　💬 2件");
});

Deno.test("カード: 本文・集計・3 つのボタン（値に日報 id と通知 id）", () => {
  const bl = cardBlocks({ reportId: "r1", notificationId: "n1", body: "📝 A<b>&</b>", tally: { readers: [], likers: [], comments: 0 } }) as any[];
  assertEquals(bl[0].text.text, "📝 A&lt;b&gt;&amp;&lt;/b&gt;");   // < > & は無効化（リンクや呼び出しにならない）
  const ctx = bl.find((b) => b.type === "context");
  assert(ctx.elements[0].text.includes("既読 0名"));
  const act = bl.find((b) => b.type === "actions");
  assertEquals(act.elements.map((e: any) => e.action_id), [AI_READ, AI_LIKE, AI_COMMENT]);
  for (const e of act.elements) assertEquals(JSON.parse(e.value), { report_id: "r1", notification_id: "n1" });
  assertEquals(act.elements.length, 3);
});

Deno.test("コメント: 空は null・前後の空白を除く・窓の callback と値", () => {
  const v = (s: string) => ({ state: { values: { body: { body: { value: s } } } } });
  assertEquals(parseComment(v("  ありがとう\n")), "ありがとう");
  assertEquals(parseComment(v("   ")), null);
  assertEquals(parseComment({}), null);
  assertEquals(parseComment(v("a".repeat(1500)))!.length, 1000);
  const m = commentModal({ reportId: "r1", notificationId: "n1", label: "テスト" }) as any;
  assertEquals(m.callback_id, CALLBACK_COMMENT);
  assertEquals(JSON.parse(m.private_metadata), { report_id: "r1", notification_id: "n1" });
});

Deno.test("押せる人: マスター・社長・本部・チーム長だけ", () => {
  assert(canReact({ role: "TEAM", is_master: false }));
  assert(canReact({ role: "CEO", is_master: false }));
  assert(canReact({ role: "HQ", is_master: false }));
  assert(canReact({ role: "STAFF", is_master: true }));
  assert(!canReact({ role: "STAFF", is_master: false }));
  assert(!canReact({ role: "TENCHO", is_master: false }));
});

Deno.test("esc", () => { assertEquals(esc("<!channel> & <@U1>"), "&lt;!channel&gt; &amp; &lt;@U1&gt;"); });

Deno.test("親投稿の表題: 既定は役員日報・指定すればその文言・控えの鍵は既定のときだけ送り先そのまま", () => {
  assertEquals(parentText("2026-12-11", "テスト日報"), "📅 12/11（金）　テスト日報");
  assertEquals(parentText("2026-12-11", "   "), "📅 12/11（金）　役員日報");
  assertEquals(threadKey("hq.exec"), "hq.exec");
  assertEquals(threadKey("hq.exec", "役員日報"), "hq.exec");
  assertEquals(threadKey("user:u1", "テスト日報"), "user:u1|テスト日報");
  // deno-lint-ignore no-explicit-any
  assert((parentBlocks("2026-12-11", "<!channel>") as any[])[0].text.text.includes("&lt;!channel&gt;"));
});
