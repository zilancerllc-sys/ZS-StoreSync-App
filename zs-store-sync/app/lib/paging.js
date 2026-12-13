// Read the rest of a connection that came back with hasNextPage, appending
// its edges in place. fetchPage(cursor) → the next connection ({ edges,
// pageInfo }) or null. Stops on a missing cursor, an empty page or `maxPages`,
// so a misbehaving API can never loop forever. Returns the number of edges
// added.
export async function pageRest(conn, fetchPage, { maxPages = 100 } = {}) {
  if (!conn || !conn.pageInfo?.hasNextPage) return 0;
  if (!Array.isArray(conn.edges)) conn.edges = [];
  let cursor = conn.pageInfo.endCursor;
  let added = 0;
  let pages = 0;
  while (cursor && pages < maxPages) {
    pages++;
    const next = await fetchPage(cursor);
    const edges = next?.edges || [];
    conn.edges.push(...edges);
    added += edges.length;
    cursor = next?.pageInfo?.hasNextPage && edges.length ? next.pageInfo.endCursor : null;
  }
  conn.pageInfo = { hasNextPage: false, endCursor: null };
  return added;
}

// A value read once per run and kept (cache: Map key → value), but only when
// the read worked: a failed read isn't kept, so the next caller tries again —
// up to `attempts` reads in all; after that every caller gets the last error
// straight away (fails: Map key → { count, error }). Callers treat an error as
// "couldn't check". load() → value.
export async function loadOnce(cache, fails, key, load, { attempts = 2 } = {}) {
  if (cache.has(key)) return cache.get(key);
  const f = fails.get(key);
  if (f && f.count >= attempts) throw f.error;
  try {
    const value = await load();
    cache.set(key, value);
    fails.delete(key);
    return value;
  } catch (error) {
    fails.set(key, { count: (f?.count || 0) + 1, error });
    throw error;
  }
}
