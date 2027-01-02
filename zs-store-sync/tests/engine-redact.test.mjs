// M11: a late shop/redact never wipes a store that installed the app again.
import test from "node:test";
import assert from "node:assert/strict";
import { client, load, stub } from "./helpers/engine-harness.mjs";

const { action } = await load("routes/webhooks.shop.redact.jsx");
async function redact({ session, admin }) {
  const deletes = [];
  stub.db = new Proxy({}, {
    get: (_, m) => new Proxy({}, {
      get: (_, k) => async () => {
        if (/^delete/.test(k)) deletes.push(m);
        if (m === "session" && k === "findFirst") return session ? { id: "s" } : null;
        return k.startsWith("findMany") ? [] : { count: 0 };
      },
    }),
  });
  stub.admin = admin;
  stub.webhook = async () => ({ shop: "a.myshopify.com", topic: "SHOP_REDACT", payload: {} });
  let status;
  try {
    status = (await action({ request: new Request("https://x/", { method: "POST", body: "{}" }) })).status;
  } catch (err) {
    status = err.status;
  }
  return { status, deletes };
}
const answer = (data) => async () => ({ admin: client({ UninstallGuard: data }) });

test("installed again: nothing is deleted", async () => {
  const r = await redact({ session: true, admin: answer({ currentAppInstallation: { id: "gid://1" } }) });
  assert.deepEqual(r, { status: 200, deletes: [] });
});
test("really gone (no session, or its token is refused): everything is deleted", async () => {
  for (const o of [
    { session: false, admin: async () => { throw new Error("never asked"); } },
    { session: true, admin: async () => { throw new Response("", { status: 401 }); } },
    { session: true, admin: async () => ({ admin: { graphql: async () => { throw Object.assign(new Error("Unauthorized"), { response: { code: 401 } }); } } }) },
  ]) {
    const r = await redact(o);
    assert.equal(r.status, 200);
    assert.ok(r.deletes.includes("storeConnection") && r.deletes.includes("migrationJob"));
  }
});
test("Shopify doesn't answer: nothing is deleted yet, Shopify is asked to send it again", async () => {
  const r = await redact({ session: true, admin: async () => { throw new Error("fetch failed"); } });
  assert.deepEqual(r, { status: 503, deletes: [] });
});
