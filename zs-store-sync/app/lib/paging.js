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
