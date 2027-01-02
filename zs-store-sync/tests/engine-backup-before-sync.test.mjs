// M7: no backup, no overwrite. Plus what the backup keeps besides the fields.
import test from "node:test";
import assert from "node:assert/strict";
import { product, variant, sourceStore, targetStore, runEngine, client, conn, load } from "./helpers/engine-harness.mjs";

const red = product({ id: "S1", handle: "red-mug", title: "Red Mug", variants: [variant({ sku: "MUG", price: "10.00" })] });
const here = (over) => {
  const t = targetStore([{ id: "T1", handle: "red-mug", title: "Old title", status: "ACTIVE", vs: [{ id: "V1", sku: "MUG", price: "99.00", selectedOptions: [] }] }], {
    BackupProduct: () => ({ product: { title: "Old title", handle: "red-mug", tags: [], status: "ACTIVE", variants: conn([{ id: "V1", sku: "MUG", price: "99.00" }]) } }),
    ...over,
  });
  return t;
};

test("a product whose backup can't be saved is left as it was and counted as failed", async () => {
  const t = here();
  let tries = 0;
  const r = await runEngine({ source: sourceStore([red]), target: t, onBackup: async () => { tries++; throw new Error("db timeout"); } });
  assert.deepEqual(t.show(), ["red-mug|Old title|MUG=99.00"]);
  assert.equal(tries, 3);
  assert.deepEqual([r.updated, r.failed], [0, 1]);
  assert.ok(r.logs.some((l) => /^✕ Left as it was: Red Mug/.test(l)));
});

test("a backup that works on the second try: the product is synced", async () => {
  const t = here();
  let tries = 0;
  const r = await runEngine({ source: sourceStore([red]), target: t, onBackup: async () => { if (++tries === 1) throw new Error("db timeout"); } });
  assert.deepEqual(t.show(), ["red-mug|Red Mug|MUG=10.00"]);
  assert.equal(r.updated, 1);
});

test("redirects: no backup, no overwrite", async () => {
  const t = client({ RedirectByPath: { urlRedirects: conn([{ id: "R1", path: "/a", target: "/old" }]) } });
  const real = t.graphql;
  t.graphql = async (q, o) => (/query/.test(q) && /urlRedirects/.test(q) ? { json: async () => ({ data: { urlRedirects: conn([{ id: "R1", path: "/a", target: "/old" }]) } }) } : real.call(t, q, o));
  const s = client({});
  s.graphql = async () => ({ json: async () => ({ data: { urlRedirects: conn([{ id: "S1", path: "/a", target: "/new" }]) } }) });
  const r = await runEngine({ source: s, target: t, types: ["redirects"], onBackup: async () => { throw new Error("db timeout"); } });
  assert.equal(t.log.filter(([op]) => /update/i.test(op)).length, 0);
  assert.equal(r.failed, 1);
});

test("sales channels a sync switches are kept, and restore puts them back", async () => {
  const pubs = conn([{ id: "P-on", name: "Online Store" }, { id: "P-shop", name: "Shop" }]);
  const t = here({ Publications: { publications: pubs }, TargetChannels: { node: { resourcePublications: conn([{ publication: { id: "P-shop" } }]) } } });
  const s = sourceStore([red], { SourceChannels: { node: { resourcePublications: conn([{ publication: { name: "Online Store" } }]) } } });
  const rows = [];
  await runEngine({ source: s, target: t, onBackup: async (kind, gid, label, snap) => rows.push({ kind, gid, label, snap }) });
  assert.equal(s.sent("SourceChannels").length, 1); // read once, for the backup and the change
  const row = rows.find((x) => x.kind === "placement");
  assert.deepEqual(row?.snap.channels, { published: ["P-on"], unpublished: ["P-shop"] });
  const { restoreOne } = await load("backup.server.js");
  const { encodeSnapshot } = await load("lib/backup-core.js");
  const admin = client({ RestorePublish: {}, RestoreUnpublish: {} });
  assert.equal((await restoreOne(admin, { ...row, data: encodeSnapshot(row.snap) })).ok, true);
  assert.deepEqual(admin.sent("RestoreUnpublish"), [{ id: "T1", input: [{ publicationId: "P-on" }] }]);
  assert.deepEqual(admin.sent("RestorePublish"), [{ id: "T1", input: [{ publicationId: "P-shop" }] }]);
});

test("products a sync adds to a collection are kept, and restore takes only those out", async () => {
  const col = { id: "SC", title: "Mugs", handle: "mugs", metafields: conn([]) };
  const s = client({ Collections: { collections: conn([col]) }, ColProducts: { collection: { products: conn([{ handle: "a" }, { handle: "b" }]) } } });
  const t = client({
    ColByHandle: { collectionByHandle: { id: "TC" } },
    TargetCollectionFields: { collection: { title: "Mugs", handle: "mugs", metafields: conn([]) } },
    ColProducts: { collection: { products: conn([{ handle: "a" }]) } },
    TPByHandle: ({ handle }) => ({ productByHandle: { id: `T-${handle}` } }),
    AddProducts: { collectionAddProducts: { userErrors: [] } },
  });
  const rows = [];
  await runEngine({ source: s, target: t, types: ["collections"], onBackup: async (kind, gid, label, snap) => rows.push({ kind, gid, label, snap }) });
  const row = rows.find((x) => x.kind === "placement");
  assert.deepEqual(row?.snap.addedProducts, ["T-b"]);
  const { restoreOne } = await load("backup.server.js");
  const { encodeSnapshot } = await load("lib/backup-core.js");
  const admin = client({});
  await restoreOne(admin, { ...row, data: encodeSnapshot(row.snap) });
  assert.deepEqual(admin.sent("RestoreColRemove"), [{ id: "TC", productIds: ["T-b"] }]);
});

// The source won't say which channels the product is on: it then goes on the
// Online Store, and only with a backup of that.
for (const [name, on, kept, sent] of [
  ["it isn't there yet: kept, then published", conn([]), { published: ["P-on"], unpublished: [] }, 1],
  ["it is there: nothing to do", conn([{ publication: { id: "P-on" } }]), null, 0],
  ["this store doesn't say either: left alone", null, null, 0],
]) {
  test(`the source's channels can't be read, ${name}`, async () => {
    const pubs = conn([{ id: "P-on", name: "Online Store", catalog: null }]);
    const t = here({ Publications: { publications: pubs }, TargetChannels: { node: on && { resourcePublications: on } } });
    const s = sourceStore([{ ...red, publishedAt: "2026-01-01" }], { SourceChannels: () => { throw new Error("access denied"); } });
    const rows = [];
    await runEngine({ source: s, target: t, onBackup: async (kind, gid, label, snap) => { rows.push({ snap }); } });
    assert.deepEqual(rows.find((r) => r.snap.channels)?.snap.channels ?? null, kept);
    assert.equal(t.sent("Publish").length, sent, t.log.map(([op]) => op).join());
  });
}
