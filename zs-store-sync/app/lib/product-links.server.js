// app/lib/product-links.server.js
// Which product on this store is the copy of which source product, noted per
// store pairing (model ProductLink), so a handle or SKU that changes hands on
// either store can't mix two products up. `unfinished` is set while a new copy
// is being made: a run that was stopped leaves it set, and the next Migrate
// completes that copy. Products copied before this existed have no row and
// count as finished. `created` tells the copies a run of ours made from
// products that were only found to match: those may be the merchant's own.
import { isCreatedForPairing } from "./undo-gids.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Products of `shop` whose pairs no longer hold: put back from a backup, or
// removed by Undo. The next sync matches them as if for the first time.
export async function forgetPairsOf(db, shop, targetGids) {
  const gids = [...new Set(targetGids.filter(Boolean))];
  if (gids.length) await db.productLink.deleteMany({ where: { shop, targetGid: { in: gids } } });
}

export function productLinks(db, { shop, sourceShop }) {
  const pair = { shop, sourceShop };
  return {
    get: (sourceGid) =>
      db.productLink.findUnique({
        where: { shop_sourceShop_sourceGid: { ...pair, sourceGid } },
        select: { targetGid: true, unfinished: true, created: true },
      }),
    // the source product `targetGid` was last noted as the copy of
    sourceOf: async (targetGid) =>
      (
        await db.productLink.findFirst({
          where: { ...pair, targetGid },
          orderBy: { updatedAt: "desc" },
          select: { sourceGid: true },
        })
      )?.sourceGid || null,
    // Another source store, still connected, whose copy `targetGid` is; or null.
    otherStore: async (targetGid) => {
      const link = await db.productLink.findFirst({
        where: { shop, targetGid, sourceShop: { not: sourceShop } },
        orderBy: { updatedAt: "desc" },
        select: { sourceShop: true },
      });
      let other = link?.sourceShop || null;
      if (!other && !(await isCreatedForPairing(db, { shop, sourceShop, gid: targetGid }))) {
        // a copy from before pairs were noted: the run that made it knows
        const rows = await db.jobCreatedItem.findMany({ where: { shop, gid: targetGid }, select: { jobId: true }, take: 50 });
        const job = rows.length
          ? await db.migrationJob.findFirst({ where: { id: { in: rows.map((r) => r.jobId) }, shop }, select: { sourceShop: true } })
          : null;
        other = job?.sourceShop || null;
      }
      if (!other || other === sourceShop) return null;
      const paired = await db.storeConnection.findFirst({
        where: { ownerShop: shop, sourceShop: other, codeVerified: true },
        select: { id: true },
      });
      return paired ? other : null;
    },
    remove: (sourceGid) => db.productLink.deleteMany({ where: { ...pair, sourceGid } }),
    // Without `unfinished` and `created` only the pair is noted. A failed write is tried
    // again and then reported in the server log: the copy itself is fine.
    save: async (sourceGid, targetGid, { unfinished, created } = {}) => {
      for (let attempt = 1; ; attempt++) {
        try {
          await db.productLink.upsert({
            where: { shop_sourceShop_sourceGid: { ...pair, sourceGid } },
            create: { ...pair, sourceGid, targetGid, unfinished: !!unfinished, created: !!created },
            update: { targetGid, ...(unfinished === undefined ? {} : { unfinished }), ...(created === undefined ? {} : { created }) },
          });
          return;
        } catch (err) {
          if (attempt >= 3) {
            console.error("[product-links]", shop, sourceGid, err?.message || err);
            return;
          }
          await wait(500 * attempt);
        }
      }
    },
  };
}
