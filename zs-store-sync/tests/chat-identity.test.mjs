// Signed identity for Zilancer's own live chat (owner, 2026-11-23). Run: npm test
/* global Buffer, process */
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { signChatToken, flatStore, chatIdentity } from "../app/lib/chat-identity.server.js";

const unb64 = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString();

test("no secret: no token (and so no chat)", async () => {
  assert.equal(signChatToken({ app: "zs-store-sync" }, ""), null);
  delete process.env.ZILANCER_CHAT_SECRET;
  assert.equal(await chatIdentity({ admin: null, shop: "s.myshopify.com" }), null);
});

test("token = base64url(payload).base64url(HMAC-SHA256(secret, body)) and verifies", () => {
  const payload = { app: "zs-store-sync", shop: "s.myshopify.com", exp: 1 };
  const t = signChatToken(payload, "sekret");
  const [body, sig] = t.split(".");
  assert.deepEqual(JSON.parse(unb64(body)), payload);
  const want = crypto.createHmac("sha256", "sekret").update(body).digest("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  assert.equal(sig, want);
  assert.doesNotMatch(t, /[+/=]/);
});

test("store facts: flat values only, nulls dropped, at most 30 keys", () => {
  const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i]));
  assert.equal(Object.keys(flatStore(big)).length, 30);
  assert.deepEqual(flatStore({ a: "x", b: null, c: { d: 1 }, e: true, f: NaN }), { a: "x", e: true });
});
