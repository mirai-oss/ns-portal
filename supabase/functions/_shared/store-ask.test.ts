import { assert, assertEquals } from "jsr:@std/assert@1";
import { askCard, parseAsk, storeInteract } from "./store-ask.ts";
const st = ["鳥一代 本店", "鳥一代 はなれ", "鳥一代 新橋", "芝の鳥一代", "鶏武者 新横浜", "黒霧屋 新横浜", "鶏武者 川崎店", "じんべぇ 川崎", "本部", "N-Style 本社"].map((name, i) => ({ id: "s" + i, name }));
const p = (t: string) => { const a = parseAsk(t, st); return a && [a.hits.map((h) => h.name).join("/"), a.title]; };
Deno.test("お願いの読み取り", () => {
  assertEquals(p("お願い 本店 看板の電気をつけてください"), ["鳥一代 本店", "看板の電気をつけてください"]);
  assertEquals(p("お願い　鳥一代　本店　看板の電気 2か所"), ["鳥一代 本店", "看板の電気 2か所"]);
  assertEquals(p("お願い：本店\n看板の電気"), ["鳥一代 本店", "看板の電気"]);
  assertEquals(p("お願い 鶏武者川崎 掃除"), ["鶏武者 川崎店", "掃除"]);
  assertEquals(p("お願い じんべえ川崎 掃除"), ["じんべぇ 川崎", "掃除"]);
  assertEquals(p("お願い 新横浜 掃除"), ["鶏武者 新横浜/黒霧屋 新横浜", "掃除"]);
  assertEquals(p("お願い 本店"), ["鳥一代 本店", ""]);
  assertEquals(p("お願い 本店 A &amp; B"), ["鳥一代 本店", "A & B"]);
});
Deno.test("本部タスクの依頼は横取りしない", () => { for (const t of ["お願い 田中さんに来週までに請求書", "お願いします、本店の件", "田中さんに本店の掃除をお願い", "お願い 本部 書類", "本店 看板"]) assertEquals(p(t), null); });
Deno.test("カードの値は2000文字まで・記号は逃がす", () => { const c = askCard(st[0], "<@U1>" + "あ".repeat(115), crypto.randomUUID()); assert(!c.blocks[0].text!.text.includes("<@U1>")); for (const e of (c.blocks[1] as any).elements) assert(e.value.length < 2000); });
Deno.test("関係ないボタンは今までどおり", async () => { const d: any = {}; assertEquals(await storeInteract(null, { type: "block_actions", actions: [{ action_id: "gmo.start" }] }, d), null); assertEquals(await storeInteract(null, { type: "view_submission", view: { callback_id: "hqtask.create" } }, d), null); });
