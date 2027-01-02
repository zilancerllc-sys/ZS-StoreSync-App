// Where store backups live: Cloudflare R2 (S3 API), private bucket.
//
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
//
// Without them, BACKUP_STORE_DIR (a local folder) is used instead — for dev and
// tests only; Fly machines have no persistent disk. With neither, backups are
// "not configured" and the ticker skips them.
import { AwsClient } from "aws4fetch";
import { mkdir, readFile, writeFile, rm, readdir, stat } from "node:fs/promises";
import path from "node:path";

function r2Config() {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) return null;
  return {
    base: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET}`,
    client: new AwsClient({
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
      service: "s3",
      region: "auto",
    }),
  };
}

// storage that stops answering is an error, not an endless wait
const CALL_TIMEOUT_MS = 5 * 60 * 1000;

const encKey = (key) => key.split("/").map(encodeURIComponent).join("/");

function r2Store(cfg) {
  const url = (key) => `${cfg.base}/${encKey(key)}`;
  const call = async (u, init, okStatuses = [200]) => {
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await cfg.client.fetch(u, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
      } catch (err) {
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 500 * attempt));
          continue;
        }
        throw err;
      }
      if (okStatuses.includes(res.status)) return res;
      if (res.status >= 500 && attempt < 4) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }
      const body = await res.text().catch(() => "");
      throw new Error(`R2 ${init?.method || "GET"} ${res.status}: ${body.slice(0, 200)}`);
    }
  };
  return {
    kind: "r2",
    async put(key, body, contentType = "application/octet-stream") {
      await call(url(key), { method: "PUT", body, headers: { "content-type": contentType } });
    },
    async get(key) {
      const res = await call(url(key), { method: "GET" }, [200, 404]);
      if (res.status === 404) return null;
      return Buffer.from(await res.arrayBuffer());
    },
    async remove(keys) {
      // DeleteObjects takes up to 1000 keys per request
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        const xml =
          `<Delete><Quiet>true</Quiet>` +
          chunk.map((k) => `<Object><Key>${k.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</Key></Object>`).join("") +
          `</Delete>`;
        const md5 = (await import("node:crypto")).createHash("md5").update(xml).digest("base64");
        await call(`${cfg.base}?delete`, {
          method: "POST",
          body: xml,
          headers: { "content-type": "application/xml", "content-md5": md5 },
        });
      }
    },
    async list(prefix) {
      const keys = [];
      let token = null;
      for (;;) {
        const q = new URLSearchParams({ "list-type": "2", prefix, "max-keys": "1000" });
        if (token) q.set("continuation-token", token);
        const res = await call(`${cfg.base}?${q}`, { method: "GET" });
        const xml = await res.text();
        for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
          keys.push(m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&"));
        }
        const next = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
        if (!/<IsTruncated>true<\/IsTruncated>/.test(xml) || !next) break;
        token = next[1];
      }
      return keys;
    },
    // A URL Shopify can fetch an image from when a product is restored.
    async signedUrl(key, seconds = 6 * 60 * 60) {
      const u = new URL(url(key));
      u.searchParams.set("X-Amz-Expires", String(seconds));
      const signed = await cfg.client.sign(u.toString(), { method: "GET", aws: { signQuery: true } });
      return signed.url;
    },
  };
}

function dirStore(root) {
  const file = (key) => path.join(root, ...key.split("/"));
  return {
    kind: "dir",
    async put(key, body) {
      await mkdir(path.dirname(file(key)), { recursive: true });
      await writeFile(file(key), Buffer.from(body));
    },
    async get(key) {
      try {
        return await readFile(file(key));
      } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
      }
    },
    async remove(keys) {
      for (const k of keys) await rm(file(k), { force: true });
    },
    async list(prefix) {
      const out = [];
      const walk = async (dir, rel) => {
        let names = [];
        try {
          names = await readdir(dir);
        } catch {
          return;
        }
        for (const n of names) {
          const p = path.join(dir, n);
          const r = rel ? `${rel}/${n}` : n;
          if ((await stat(p)).isDirectory()) await walk(p, r);
          else if (r.startsWith(prefix)) out.push(r);
        }
      };
      await walk(root, "");
      return out;
    },
    async signedUrl(key) {
      return `file://${file(key)}`;
    },
  };
}

let cached;
export function backupStore() {
  if (cached !== undefined) return cached;
  const cfg = r2Config();
  if (cfg) cached = r2Store(cfg);
  else if (process.env.BACKUP_STORE_DIR) cached = dirStore(process.env.BACKUP_STORE_DIR);
  else cached = null;
  return cached;
}

// tests swap in an in-memory store
export function setBackupStoreForTests(store) {
  cached = store;
}
