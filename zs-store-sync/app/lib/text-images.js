// Images placed inside a text (a product description, page, blog post...) load
// from the store the text was written in, and stop when that store closes.
// This copies each such image into the other store's Files once and puts the new
// address into the text.
//
// Only addresses of the SOURCE store's own files are touched: another site's
// pictures, and ones that already are this store's, stay as they are. Which
// copy belongs to which image is remembered (mediaLinks), never guessed by
// name: two stores can have different pictures called hero.jpg. An image that
// can't be copied keeps its old address, and the run counts that text.
import { createHash } from "node:crypto";

const Q_SHOP = `#graphql
  query TextImagesShop { shop { id myshopifyDomain primaryDomain { host } } }`;
const M_CREATE = `#graphql
  mutation TextImagesCreate($files: [FileCreateInput!]!) {
    fileCreate(files: $files) { files { id } userErrors { field message } }
  }`;
const Q_READY = `#graphql
  query TextImagesReady($ids: [ID!]!) {
    nodes(ids: $ids) { ... on MediaImage { id fileStatus image { url } } }
  }`;

// (at most 600 characters a name: a text of nothing but slashes must not keep
// the server busy)
const IMAGE_URL = /(?:https?:)?\/\/(?!\/)[^\s"'<>()\\]{1,600}?\.(?:png|jpe?g|gif|webp|avif|heic)(?:\?[^\s"'<>()\\]*)?(?=[\s"'<>(),\\]|$)/gi;
const pathOf = (url) => url.split("?")[0].replace(/^https?:/i, "");
export const textImageKey = (url) => `text:${createHash("sha1").update(pathOf(url)).digest("hex")}`;

// A store's id is part of its file addresses: 63966576725 → /s/files/1/0639/6657/6725/
const cdnFolder = (shopGid) => {
  const id = String(shopGid || "").split("/").pop();
  return /^\d{1,12}$/.test(id) ? `/s/files/1/${id.padStart(12, "0").match(/.{4}/g).join("/")}/` : null;
};

const WAITS = [1000, 1500, 2000, 3000, 4000, 5000, 6000, 8000];

export function textImages({ gql, source, target, links, sleep, shouldStop = () => false }) {
  const done = new Map(); // path → new url, or null (couldn't be copied)
  let own; // what the source store's addresses look like
  let copied = 0;

  const readOwn = async () => {
    const s = (await gql(source, Q_SHOP))?.shop;
    return { folder: cdnFolder(s?.id), hosts: [s?.myshopifyDomain, s?.primaryDomain?.host].filter(Boolean).map((h) => h.toLowerCase()) };
  };
  const isOwn = (url) => {
    const [, host, rest] = /^\/\/([^/]+)(\/.*)$/.exec(pathOf(url)) || [];
    if (!host) return false;
    if (host.toLowerCase() === "cdn.shopify.com") return !!own.folder && rest.startsWith(own.folder);
    return own.hosts.includes(host.toLowerCase()) && rest.startsWith("/cdn/shop/");
  };
  // gid → address, for those that have one by now
  const ready = async (ids) => {
    const out = new Map();
    const bad = new Set(ids);
    for (const n of (await gql(target, Q_READY, { ids }))?.nodes || []) {
      if (!n?.id || n.fileStatus === "FAILED") continue;
      bad.delete(n.id);
      if (n.image?.url) out.set(n.id, n.image.url);
    }
    return { out, bad };
  };

  async function copy(urls) {
    const keys = new Map(urls.map((u) => [textImageKey(u), u]));
    const gids = new Map(); // url → gid
    for (const [k, gid] of (await links?.load([...keys.keys()])) || []) gids.set(keys.get(k), gid);
    let pending = [...gids.values()];
    let state = pending.length ? await ready(pending) : { out: new Map(), bad: new Set() };
    // gone from this store, or never made: once more
    const missing = urls.filter((u) => !gids.has(u) || state.bad.has(gids.get(u)));
    for (let i = 0; i < missing.length && !shouldStop(); i += 10) {
      const part = missing.slice(i, i + 10);
      const d = await gql(target, M_CREATE, {
        files: part.map((u) => ({ originalSource: `https:${pathOf(u)}`, contentType: "IMAGE" })),
      });
      const made = d?.fileCreate?.files || [];
      if (d?.fileCreate?.userErrors?.length || made.length !== part.length) continue;
      const pairs = part.map((u, n) => ({ sourceId: textImageKey(u), targetId: made[n].id }));
      pairs.forEach((x, n) => gids.set(part[n], x.targetId));
      copied += part.length;
      await links?.save(pairs);
    }
    const found = new Map(state.out);
    for (const wait of WAITS) {
      pending = urls.map((u) => gids.get(u)).filter((g) => g && !found.has(g) && !state.bad.has(g));
      if (!pending.length || shouldStop()) break;
      await sleep(wait);
      const next = await ready(pending);
      for (const [g, u] of next.out) found.set(g, u);
      for (const g of next.bad) state.bad.add(g);
    }
    for (const u of urls) done.set(pathOf(u), found.get(gids.get(u)) || null);
  }

  return {
    copied: () => copied,
    // → { html, left }: left = how many of its images still load from the source
    async move(html) {
      const all = [...new Set(String(html || "").match(IMAGE_URL) || [])];
      if (!all.length) return { html, left: 0 };
      let mine = [];
      try {
        own ??= await readOwn();
        mine = all.filter(isOwn);
        const fresh = [...new Map(mine.filter((u) => !done.has(pathOf(u))).map((u) => [pathOf(u), u])).values()];
        if (fresh.length) await copy(fresh);
      } catch {
        if (!own) mine = all.filter((u) => /\/s\/files\/|\/cdn\/shop\//.test(u));
      }
      let left = 0;
      const out = String(html || "").replace(IMAGE_URL, (u) => {
        if (!mine.includes(u)) return u;
        const to = done.get(pathOf(u));
        if (!to) {
          left++;
          return u;
        }
        // a smaller size asked for in the address is kept
        const width = /[?&](?:amp;)?width=(\d+)/i.exec(u)?.[1];
        return width ? `${to.split("?")[0]}?width=${width}` : to;
      });
      return { html: out, left };
    },
  };
}
