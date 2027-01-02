// Which picture or file here is the copy of which one of the source store
// (MediaLink), for one pair of stores.
export function mediaLinks(db, { shop, sourceShop }) {
  return {
    load: async (sourceIds) => {
      const rows = await db.mediaLink.findMany({
        where: { shop, sourceShop, sourceMediaId: { in: sourceIds } },
        select: { sourceMediaId: true, targetMediaId: true },
      });
      // links still in use are refreshed (at most once a month), so the
      // year-old prune (backup.server.js) ages them from their last use
      if (rows.length) {
        await db.mediaLink
          .updateMany({
            where: {
              shop,
              sourceShop,
              sourceMediaId: { in: rows.map((r) => r.sourceMediaId) },
              createdAt: { lt: new Date(Date.now() - 30 * 24 * 3600 * 1000) },
            },
            data: { createdAt: new Date() },
          })
          .catch(() => {});
      }
      return new Map(rows.map((r) => [r.sourceMediaId, r.targetMediaId]));
    },
    save: async (pairs) => {
      for (const { sourceId, targetId } of pairs) {
        await db.mediaLink.upsert({
          where: { shop_sourceShop_sourceMediaId: { shop, sourceShop, sourceMediaId: sourceId } },
          create: { shop, sourceShop, sourceMediaId: sourceId, targetMediaId: targetId },
          // createdAt doubles as "last refreshed" for the prune
          update: { targetMediaId: targetId, createdAt: new Date() },
        });
      }
    },
    // for copies the other way round, from this store to the source store
    saveBack: (pairs) =>
      db.mediaLink.createMany({
        data: pairs.map(({ sourceId, targetId }) => ({ shop: sourceShop, sourceShop: shop, sourceMediaId: sourceId, targetMediaId: targetId })),
        skipDuplicates: true,
      }),
  };
}
