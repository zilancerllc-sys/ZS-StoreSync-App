// app/lib/instant-sync-graph.js
// Instant sync copies a product change from a source store to the store that
// switched it on. Pairings with it on form a graph (source → owner); a loop
// anywhere in it (A→B→C→A, not only A⇄B) would copy each change around
// forever, every copy counting as a new change on the next store.

// edges: [{ ownerShop, sourceShop }] with instant sync on.
// Would switching it on for ownerShop ← sourceShop close a loop? Changes flow
// sourceShop → ownerShop; a loop exists when ownerShop already reaches
// sourceShop. → the loop as a list of shops [sourceShop, ownerShop, …,
// sourceShop], or null.
export function instantSyncCycle(edges, ownerShop, sourceShop) {
  if (!ownerShop || !sourceShop) return null;
  if (ownerShop === sourceShop) return [sourceShop, ownerShop];
  const next = new Map(); // shop → shops its changes flow to
  for (const e of edges || []) {
    if (!e?.ownerShop || !e?.sourceShop) continue;
    if (e.ownerShop === ownerShop && e.sourceShop === sourceShop) continue; // the pairing itself
    if (!next.has(e.sourceShop)) next.set(e.sourceShop, []);
    next.get(e.sourceShop).push(e.ownerShop);
  }
  const prev = new Map([[ownerShop, null]]);
  const queue = [ownerShop];
  while (queue.length) {
    const shop = queue.shift();
    if (shop === sourceShop) {
      const path = [];
      for (let s = shop; s != null; s = prev.get(s)) path.unshift(s);
      return [sourceShop, ...path];
    }
    for (const to of next.get(shop) || []) {
      if (prev.has(to)) continue;
      prev.set(to, shop);
      queue.push(to);
    }
  }
  return null;
}
