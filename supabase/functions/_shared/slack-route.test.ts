import { assertEquals } from "jsr:@std/assert@1";
import { channelFor } from "./slack-route.ts";

const sb = (answer: () => unknown, seen: unknown[] = []) => ({ rpc: (fn: string, args: unknown) => { seen.push([fn, args]); return Promise.resolve(answer()); } });

Deno.test("返ってきたキーを使う・店と会社を渡す", async () => {
  const seen: unknown[] = [];
  assertEquals(await channelFor(sb(() => ({ data: "k.other", error: null }), seen), "k", "s1", "c1"), "k.other");
  assertEquals(seen, [["slack_channel_for", { p_base: "k", p_store: "s1", p_corp: "c1" }]]);
});
Deno.test("店が空なら null を渡す", async () => {
  const seen: unknown[] = [];
  await channelFor(sb(() => ({ data: "k", error: null }), seen), "k", "");
  assertEquals(seen, [["slack_channel_for", { p_base: "k", p_store: null, p_corp: null }]]);
});
Deno.test("エラー・空・例外・rpc が無いときは元のキー", async () => {
  assertEquals(await channelFor(sb(() => ({ data: null, error: { message: "no function" } })), "k", "s1"), "k");
  assertEquals(await channelFor(sb(() => ({ data: "", error: null })), "k", "s1"), "k");
  assertEquals(await channelFor(sb(() => { throw new Error("net"); }), "k", "s1"), "k");
  assertEquals(await channelFor({}, "k", "s1"), "k");
});
