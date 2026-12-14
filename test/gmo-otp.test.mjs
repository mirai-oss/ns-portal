import test from "node:test";
import assert from "node:assert";
import { gmoOtpHandlers, normalizeCode } from "../supabase/functions/_shared/gmo-otp.ts";

const d = { text: (s) => ({ text: s }), json: (o) => o, ephemeral: (m) => ({ eph: m }), openModal: async (_t, view) => ({ view }), waitUntil: (p) => { pending.push(p); }, sendSlack: async (b) => { sent.push(b); }, resolveActor: async (_sb, id) => ({ user_id: "u", role: id }), updateView: async (_i, v) => { views.push(v.blocks[0].text.text); } };
const pending = [], views = [];
const sent = [];
const h = gmoOtpHandlers(d);
const ID = "11111111-1111-1111-1111-111111111111";
const submit = async (role, code, rows = [{ id: ID }]) => {
  const writes = [];
  const chain = { eq: () => chain, gt: () => chain, select: async () => ({ data: rows }) };
  const sb = { from: () => ({ update: (v) => { writes.push(v); return chain; } }) };
  const res = await h["gmo.otp.submit"]({ sb, value: null, payload: { user: { id: role }, view: { id: "V1", private_metadata: JSON.stringify({ id: ID }), state: { values: { code: { code: { value: code } } } } } } });
  await Promise.all(pending.splice(0));
  return { res, writes, shown: views.at(-1) };
};

test("全角と空白を直し、形が違えば受けない", () => {
  assert.equal(normalizeCode(" １２３ ４５６ "), "123456");
  assert.equal(normalizeCode("abc"), null);
  assert.equal(normalizeCode("12<456"), null);
});
test("社長だけが送れる", async () => {
  const ng = await submit("HQ", "123456");
  assert.equal(ng.writes.length, 0); assert.match(ng.shown, /社長/);
  const ok = await submit("CEO", "123456");
  assert.equal(ok.res.response_action, "update"); assert.equal(ok.writes[0].code, "123456"); assert.match(ok.shown, /受け取りました/);
});
test("締め切り後は受けない", async () => { assert.match((await submit("CEO", "123456", [])).shown, /締め切られて/); });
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
