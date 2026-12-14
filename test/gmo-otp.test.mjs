import test from "node:test";
import assert from "node:assert";
import { gmoOtpHandlers, normalizeCode } from "../supabase/functions/_shared/gmo-otp.ts";

const d = { text: (s) => ({ text: s }), json: (o) => o, ephemeral: (m) => ({ eph: m }), openModal: async (_t, view) => ({ view }) };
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
  let n = 0; const sb = { from: () => ({ insert: async () => { n++; return {}; } }) };
  await h["gmo.start"]({ sb, payload: {}, actor: { user_id: "u", role: "TENCHO" } });
  await h["gmo.start"]({ sb, payload: {}, actor: { user_id: "u", role: "CEO" } });
  assert.equal(n, 1);
});
