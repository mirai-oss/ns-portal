import test from "node:test";
import assert from "node:assert";
import { gmoOtpHandlers, normalizeCode } from "../supabase/functions/_shared/gmo-otp.ts";

const d = { text: (s) => ({ text: s }), json: (o) => o, ephemeral: (m) => ({ eph: m }), openModal: async (_t, view) => ({ view }), waitUntil: (p) => p, sendSlack: async (b) => { sent.push(b); } };
const sent = [];
const h = gmoOtpHandlers(d);
const ID = "11111111-1111-1111-1111-111111111111";
const submit = (role, code, rows = [{ id: ID }]) => {
  const writes = [];
  const chain = { eq: () => chain, gt: () => chain, select: async () => ({ data: rows }) };
  const sb = { from: () => ({ update: (v) => { writes.push(v); return chain; } }) };
  return h["gmo.otp.submit"]({ sb, actor: { user_id: "u", role }, value: null, payload: { view: { private_metadata: JSON.stringify({ id: ID }), state: { values: { code: { code: { value: code } } } } } } }).then((res) => ({ res, writes }));
};

test("全角と空白を直し、形が違えば受けない", () => {
  assert.equal(normalizeCode(" １２３ ４５６ "), "123456");
  assert.equal(normalizeCode("abc"), null);
  assert.equal(normalizeCode("12<456"), null);
});
test("社長だけが送れる", async () => {
  const ng = await submit("HQ", "123456");
  assert.ok(ng.res.errors); assert.equal(ng.writes.length, 0);
  const ok = await submit("CEO", "123456");
  assert.equal(ok.res.response_action, "clear"); assert.equal(ok.writes[0].code, "123456");
});
test("締め切り後は受けない", async () => { assert.ok((await submit("CEO", "123456", [])).res.errors); });
test("開始は社長だけ", async () => {
  let n = 0, ref;
  const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { id: "p1", channel_key: "hq.x" } }) };
  const sb = { from: (t) => (t === "notification_deliveries" ? q : { insert: async (v) => { n++; ref = v.notify_ref; return {}; } }) };
  await h["gmo.start"]({ sb, payload: {}, actor: { user_id: "u", role: "TENCHO" } });
  await h["gmo.start"]({ sb, payload: { message: { ts: "1.2" }, channel: { id: "C1" }, user: { id: "U1" } }, actor: { user_id: "u", role: "CEO" } });
  assert.deepEqual(ref, { kind: "gmo", thread_ts: "1.2", slack_user: "U1", parent_id: "p1" });
  assert.equal(sent[0].action, "update");
  assert.equal(sent[0].notification_id, "p1");
  assert.equal(n, 1);
});
