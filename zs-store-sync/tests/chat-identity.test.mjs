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

test("install hello: one signed message per install, never to no-contact stores, never throws", async () => {
  const { sayHelloOnInstall, INSTALL_HELLO } = await import("../app/lib/chat-identity.server.js");
  const realFetch = globalThis.fetch;
  const calls = [];
  const admin = { graphql: async () => ({ json: async () => ({ data: { shop: { name: "Shop", email: "a@b.co" } } }) }) };
  try {
    delete process.env.ZILANCER_CHAT_SECRET;
    globalThis.fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
    assert.equal(await sayHelloOnInstall({ admin, shop: "nosecret.myshopify.com" }), false);
    process.env.ZILANCER_CHAT_SECRET = "sekret";
    assert.equal(await sayHelloOnInstall({ admin, shop: "brightneon24.myshopify.com" }), false);
    assert.equal(calls.length, 0);
    const both = await Promise.all([1, 2].map(() => sayHelloOnInstall({ admin, shop: "new-one.myshopify.com", email: "a@b.co" })));
    assert.deepEqual(both.sort(), [false, true]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers["X-Support-App"], "zs-store-sync");
    const body = JSON.parse(calls[0].init.body).token.split(".")[0];
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    assert.equal(p.app, "zs-store-sync");
    assert.equal(p.purpose, "install");
    assert.equal(p.kind, "install");
    assert.equal(p.message, INSTALL_HELLO);
    assert.ok(INSTALL_HELLO.includes("30 products, 10 collections and 20 pages"));
    globalThis.fetch = async () => { throw new Error("down"); };
    assert.equal(await sayHelloOnInstall({ admin, shop: "down.myshopify.com" }), false);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.ZILANCER_CHAT_SECRET;
  }
});
