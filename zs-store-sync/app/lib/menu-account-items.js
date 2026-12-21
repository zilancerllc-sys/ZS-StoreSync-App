// Customer-account menu links (Orders, Profile) point at a store's own
// account pages by id, so a source store's link can't be sent to another
// store. A sync replaces a menu's items wholesale, so it reuses this store's
// own account links instead of dropping them.

const tail = (url) => {
  try {
    return new URL(String(url || ""), "https://x.invalid").pathname.replace(/\/+$/, "").split("/").pop().toLowerCase();
  } catch {
    return "";
  }
};
const norm = (s) => String(s ?? "").trim().toLowerCase();

// every CUSTOMER_ACCOUNT_PAGE item of a menu, at any depth
export function accountItemPool(items, out = []) {
  for (const i of items || []) {
    if (i?.type === "CUSTOMER_ACCOUNT_PAGE") out.push(i);
    if (i?.items?.length) accountItemPool(i.items, out);
  }
  return out;
}

// a target account item as a menu item input
export function accountItemInput(p, title = p.title, tags = p.tags) {
  const node = { title, type: "CUSTOMER_ACCOUNT_PAGE", tags: tags || [] };
  if (p.resourceId) node.resourceId = p.resourceId;
  else if (p.url) node.url = p.url;
  return node;
}

// the pool item for a source account link (the same page by url, else the
// same title), taken out of the pool, as an input with the source's title;
// null when this store has no such link
export function takeAccountItem(pool, src) {
  if (!pool?.length || !src) return null;
  let i = -1;
  const t = tail(src.url);
  if (t) i = pool.findIndex((p) => tail(p.url) === t);
  if (i < 0) i = pool.findIndex((p) => norm(p.title) === norm(src.title));
  if (i < 0) return null;
  const [p] = pool.splice(i, 1);
  return accountItemInput(p, src.title, src.tags);
}
