// app/lib/product-links.server.js
// Which product on this store is the copy of which source product, noted per
// store pairing (model ProductLink), so a handle or SKU that changes hands on
// either store can't mix two products up. `unfinished` is set while a new copy
// is being made: a run that was stopped leaves it set, and the next Migrate
// completes that copy. Products copied before this existed have no row and
// count as finished.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function productLinks(db, { shop, sourceShop }) {
  const pair = { shop, sourceShop };
  return {
    get: (sourceGid) =>
      db.productLink.findUnique({
        where: { shop_sourceShop_sourceGid: { ...pair, sourceGid } },
        select: { targetGid: true, unfinished: true },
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
    // Without `unfinished` only the pair is noted. A failed write is tried
    // again and then reported in the server log: the copy itself is fine.
    save: async (sourceGid, targetGid, { unfinished } = {}) => {
      for (let attempt = 1; ; attempt++) {
        try {
          await db.productLink.upsert({
            where: { shop_sourceShop_sourceGid: { ...pair, sourceGid } },
            create: { ...pair, sourceGid, targetGid, unfinished: !!unfinished },
            update: { targetGid, ...(unfinished === undefined ? {} : { unfinished }) },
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
