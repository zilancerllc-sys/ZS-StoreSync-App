// M11: a late shop/redact never wipes a store that installed the app again.
import test from "node:test";
import assert from "node:assert/strict";
import { client, load, stub } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const { action } = await load("routes/webhooks.shop.redact.jsx");
async function redact({ session, admin }) {
  const deletes = [];
  stub.db = new Proxy({}, {
    get: (_, m) => new Proxy({}, {
      get: (_, k) => async () => {
        if (/^delete/.test(k) && m !== "pendingRedact") deletes.push(m);
        if (m === "session" && k === "findFirst") return session ? { id: "s" } : null;
        if (m === "merchantContact" && k === "findUnique") return { uninstalledAt: new Date() };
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

// M4: no clear answer is remembered here, and never holds the data for ever.
const { runPendingRedacts } = await load("lib/redact-shop.server.js");
const TABLES = "session storeConnection syncSchedule migrationJob jobCreatedItem pendingProductSync syncBackup productLink mediaLink liveInventorySync pendingInventorySync inFlightInventorySync subscription shopSecret feedback merchantContact storeMeta appEvent migrationQuote jobLogChunk productVersion backupProduct backupImage backupRun backupRestore productDeletion storeBackup".split(" ");
const A = "a.myshopify.com";
function waiting({ back = false } = {}) {
  const db = memoryDb({ pendingRedact: {}, ...Object.fromEntries(TABLES.map((t) => [t, {}])) });
  stub.db = new Proxy(db, { get: (d, k) => d[k] ?? new Proxy({}, { get: () => async () => [] }) });
  db.tables.session.push({ id: "s", shop: A, isOnline: false });
  db.tables.storeConnection.push({ id: "c", ownerShop: A, sourceShop: "b" });
  db.tables.merchantContact.push({ id: "m", shop: A, uninstalledAt: back ? null : new Date() });
  stub.webhook = async () => ({ shop: A, topic: "SHOP_REDACT", payload: {} });
  return { db, left: () => db.tables.storeConnection.length, send: async () => (await action({ request: new Request("https://x/", { method: "POST" }) })).status };
}
const H = 3600 * 1000;
let clock = Date.now(); // the hourly pass remembers when it last ran
for (const [name, admin] of [
  ["the library's bare 500 for a token refresh", async () => { throw new Response(undefined, { status: 500 }); }],
  ["HTTP 402", async () => ({ admin: { graphql: async () => { throw Object.assign(new Error("x"), { response: { code: 402 } }); } } })],
  ["HTTP 423", async () => ({ admin: { graphql: async () => { throw Object.assign(new Error("x"), { response: { code: 423 } }); } } })],
]) {
  test(`no clear answer (${name}): nothing deleted at first, everything after a day`, async () => {
    const w = waiting();
    stub.admin = admin;
    assert.equal(await w.send(), 200);
    assert.equal(w.left(), 1);
    const start = (clock += 1000 * H);
    w.db.tables.pendingRedact[0].firstUnclearAt = new Date(start);
    await runPendingRedacts(new Date(start + 2 * H));
    assert.equal(w.left(), 1);
    await runPendingRedacts(new Date(start + 25 * H));
    assert.equal(w.left(), 0);
    assert.equal(w.db.tables.pendingRedact.length, 0);
  });
}
test("a refused refresh token: gone at once", async () => {
  class InvalidJwtError extends Error {}
  for (const err of [new InvalidJwtError("x"), Object.assign(new Error("x"), { response: { code: 400, body: { error: "invalid_subject_token" } } })]) {
    for (const back of [false, true]) {
      const w = waiting({ back });
      stub.admin = async () => { throw err; };
      assert.equal(await w.send(), 200);
      assert.equal(w.left(), back ? 1 : 0); // installed again: one refusal proves nothing
    }
  }
});
test("it answers after all, and the app is installed again: kept", async () => {
  const w = waiting();
  stub.admin = async () => { throw new Error("fetch failed"); };
  await w.send();
  stub.admin = answer({ currentAppInstallation: { id: "gid://1" } });
  await runPendingRedacts(new Date(Date.now() + 9000 * 24 * H));
  assert.equal(w.left(), 1);
  assert.equal(w.db.tables.pendingRedact.length, 0);
});

// Installed again meanwhile: a session, and onAppInstalled cleared uninstalledAt.
test("installed again and Shopify gives no clear answer: kept for four weeks", async () => {
  for (const admin of [async () => { throw new Response(undefined, { status: 500 }); }, async () => { throw new Response(undefined, { status: 401 }); }]) {
    const w = waiting({ back: true });
    stub.admin = admin;
    await w.send();
    const start = (clock += 1e6 * H);
    w.db.tables.pendingRedact[0].firstUnclearAt = new Date(start);
    for (const h of [2, 25, 200, 27 * 24]) assert.match((await runPendingRedacts(new Date(start + h * H)))[0], /waiting/);
    assert.equal(w.left(), 1);
    // Never one clear answer in all that time: the uninstall itself didn't reach us.
    await runPendingRedacts(new Date(start + 29 * 24 * H));
    assert.equal(w.left(), 0);
  }
});
test("installing again drops a redact that is still waiting", async () => {
  const { onAppInstalled } = await load("lifecycle.server.js");
  const w = waiting();
  w.db.tables.pendingRedact.push({ id: "p", shop: A, firstUnclearAt: new Date(0) }, { id: "q", shop: "other", firstUnclearAt: new Date(0) });
  await onAppInstalled({ shop: A, admin: client({}) });
  assert.deepEqual(w.db.tables.pendingRedact.map((r) => r.shop), ["other"]);
  assert.equal(w.db.tables.merchantContact[0].uninstalledAt, null);
});
test("the backup files can't be deleted now: remembered, and deleted by the next hourly pass", async () => {
  const w = waiting();
  w.db.tables.session.length = 0;
  w.db.tables.productVersion.push({ id: "v", shop: A });
  const real = w.db.productVersion.deleteMany;
  w.db.productVersion.deleteMany = async () => { throw new Error("storage down"); };
  assert.equal(await w.send(), 200);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([w.left(), w.db.tables.productVersion.length, w.db.tables.pendingRedact.length], [0, 1, 1]);
  w.db.productVersion.deleteMany = real;
  await runPendingRedacts(new Date((clock += 1e6 * H)));
  assert.deepEqual([w.db.tables.productVersion.length, w.db.tables.pendingRedact.length], [0, 0]);
});
