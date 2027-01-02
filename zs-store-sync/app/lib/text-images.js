// Images placed inside a text (a product description, page, blog post...) load
// from the store the text was written in, and stop when that store closes.
// This copies each such image into the other store's Files once and puts the new
// address into the text.
//
// Only addresses of the SOURCE store's own files are touched: another site's
// pictures, and ones that already are this store's, stay as they are. Which
// copy belongs to which image is remembered (mediaLinks), never guessed by
// name: two stores can have different pictures called hero.jpg. It is noted
// for the way back too: with two stores kept in sync both ways, a copy that
// returns gets its original's address again, and no third file is made.
// An image Shopify refuses keeps its old address, and the run counts that text.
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

// Shopify takes at most 250 ids in one nodes() read
const IDS = 250;
// an original's address, where a file id would be: no copy is needed
const ADDRESS = "url:";
const WAITS = [1000, 1500, 2000, 3000, 4000, 5000, 6000, 8000];

export function textImages({ gql, source, target, links, sleep, shouldStop = () => false }) {
  const done = new Map(); // path → this store's path, or null (refused by Shopify)
  const gids = new Map(); // path → file here whose address isn't known yet
  const waited = new Set(); // paths that had their full wait already
  let own; // what the source store's addresses look like
  let copied = 0;

  const readOwn = async () => {
    const s = (await gql(source, Q_SHOP))?.shop;
    if (!s?.id) throw new Error("the source store didn't answer");
    return { folder: cdnFolder(s.id), hosts: [s.myshopifyDomain, s.primaryDomain?.host].filter(Boolean).map((h) => h.toLowerCase()) };
  };
  const isOwn = (path) => {
    const [, host, rest] = /^\/\/([^/]+)(\/.*)$/.exec(path) || [];
    if (!host) return false;
    if (host.toLowerCase() === "cdn.shopify.com") return !!own.folder && rest.startsWith(own.folder);
    return own.hosts.includes(host.toLowerCase()) && rest.startsWith("/cdn/shop/");
  };
  const pathsIn = (html) => [...new Set((String(html || "").match(IMAGE_URL) || []).map(pathOf))];

  // Notes the addresses that are known by now. → the paths whose file failed
  async function ready(paths) {
    const bad = [];
    const found = [];
    for (let i = 0; i < paths.length; i += IDS) {
      const part = paths.slice(i, i + IDS);
      const nodes = new Map(((await gql(target, Q_READY, { ids: part.map((p) => gids.get(p)) }))?.nodes || []).filter(Boolean).map((n) => [n.id, n]));
      for (const p of part) {
        const n = nodes.get(gids.get(p));
        if (!n || n.fileStatus === "FAILED") bad.push(p);
        else if (n.image?.url) {
          done.set(p, pathOf(n.image.url));
          found.push(p);
        }
      }
    }
    for (const p of [...bad, ...found]) gids.delete(p);
    if (found.length) {
      await links?.saveBack?.(found.map((p) => ({ sourceId: textImageKey(done.get(p)), targetId: ADDRESS + p }))).catch(() => {});
    }
    return bad;
  }

  async function copy(paths) {
    const fresh = paths.filter((p) => !gids.has(p));
    const missing = [];
    for (let i = 0; i < fresh.length; i += IDS) {
      const part = fresh.slice(i, i + IDS);
      const known = (await links?.load(part.map(textImageKey))) || new Map();
      for (const p of part) {
        const to = known.get(textImageKey(p));
        if (!to) missing.push(p);
        else if (to.startsWith(ADDRESS)) done.set(p, to.slice(ADDRESS.length));
        else gids.set(p, to);
      }
    }
    // gone from this store, or never made: once more
    missing.push(...(await ready(paths.filter((p) => gids.has(p)))));
    for (let i = 0; i < missing.length && !shouldStop(); i += 10) {
      const part = missing.slice(i, i + 10);
      const d = await gql(target, M_CREATE, {
        files: part.map((p) => ({ originalSource: `https:${p}`, contentType: "IMAGE" })),
      });
      const made = d?.fileCreate?.files || [];
      if (d?.fileCreate?.userErrors?.length || made.length !== part.length) {
        for (const p of part) done.set(p, null);
        continue;
      }
      part.forEach((p, n) => gids.set(p, made[n].id));
      copied += part.length;
      await links?.save(part.map((p, n) => ({ sourceId: textImageKey(p), targetId: made[n].id })));
    }
    for (const wait of WAITS) {
      const pending = paths.filter((p) => gids.has(p) && !waited.has(p));
      if (!pending.length || shouldStop()) break;
      await sleep(wait);
      for (const p of await ready(pending)) done.set(p, null);
    }
    if (!shouldStop()) for (const p of paths) if (gids.has(p)) waited.add(p);
  }

  // the source store's own images in these texts that aren't settled yet
  async function open(htmls) {
    const all = [...new Set(htmls.flatMap(pathsIn))];
    if (!all.length) return [];
    own ??= await readOwn();
    return all.filter((p) => !done.has(p) && isOwn(p));
  }

  return {
    copied: () => copied,
    // does this text show images of the source store?
    shows: async (html) => (await open([html])).length > 0,
    // Copies the images of many texts at once, so that they are waited for
    // together. What fails here is tried again by move().
    async prepare(htmls) {
      try {
        const paths = await open(htmls);
        if (paths.length) await copy(paths);
      } catch {
        /* move() says which texts it concerns */
      }
    },
    // → { html, left, unsure }: left = how many of its images still load from
    // the source; unsure = of those, how many Shopify hasn't settled (no answer
    // or not ready yet), so a later try can still get them
    async move(html) {
      if (!pathsIn(html).length) return { html, left: 0, unsure: 0 };
      try {
        const paths = await open([html]);
        if (paths.length) await copy(paths);
      } catch {
        /* counted below */
      }
      let left = 0;
      let unsure = 0;
      const out = String(html).replace(IMAGE_URL, (u) => {
        const p = pathOf(u);
        const mine = own ? isOwn(p) : /\/s\/files\/|\/cdn\/shop\//.test(p);
        if (!mine) return u;
        const to = done.get(p);
        if (to) return u.replace(/^(https?:)?[^?]*/i, (_, scheme = "") => scheme + to); // a size asked for in the address is kept
        left++;
        if (to === undefined) unsure++;
        return u;
      });
      return { html: out, left, unsure };
    },
  };
}
