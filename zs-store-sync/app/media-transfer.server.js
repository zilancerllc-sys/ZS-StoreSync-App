// app/media-transfer.server.js
// Copies a Shopify-hosted video or 3D model to another store. Shopify refuses
// another store's CDN URL for these, so the file is downloaded (streamed to a
// temp file, never held in memory, stopped at Shopify's size limit), pushed to
// the target with stagedUploadsCreate, and the returned resourceUrl is what
// productUpdate(media:) / fileCreate take as originalSource.
//
// Every failure is returned as { error } for a clear log line; nothing throws.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MEDIA_LIMITS } from "./lib/media-plan.js";

const M_STAGED_MEDIA = `#graphql
  mutation StageMedia($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }`;

const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

// url → { file, size } (temp file) or { error }
async function downloadCapped(url, limit) {
  const file = path.join(os.tmpdir(), `zss-media-${randomUUID()}`);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok || !res.body) return { error: `download failed (HTTP ${res.status})` };
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > limit) return { error: `larger than Shopify's ${Math.round(limit / 1048576)} MB limit` };
    let size = 0;
    const cap = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > limit) cb(new Error(`larger than Shopify's ${Math.round(limit / 1048576)} MB limit`));
        else cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), cap, fs.createWriteStream(file));
    return { file, size };
  } catch (err) {
    await fs.promises.rm(file, { force: true }).catch(() => {});
    return { error: String(err?.message || err).slice(0, 120) };
  }
}

// gql: the migrator's gql(admin, query, variables); admin: TARGET client;
// src: pickUploadSource() result → { resourceUrl } or { error }
export async function rehostMedia(gql, admin, src) {
  const limit = MEDIA_LIMITS[src.resource] || MEDIA_LIMITS.VIDEO;
  const dl = await downloadCapped(src.url, limit);
  if (dl.error) return { error: dl.error };
  try {
    const st = await gql(admin, M_STAGED_MEDIA, {
      input: [
        {
          resource: src.resource,
          filename: src.filename,
          mimeType: src.mimeType,
          httpMethod: "POST",
          fileSize: String(dl.size),
        },
      ],
    });
    const tgt = st?.stagedUploadsCreate?.stagedTargets?.[0];
    if (!tgt?.url || !tgt.resourceUrl) {
      const e = st?.stagedUploadsCreate?.userErrors?.[0]?.message;
      return { error: e || "Shopify gave no upload target" };
    }
    const form = new FormData();
    for (const p of tgt.parameters || []) form.append(p.name, p.value);
    // a file-backed Blob: streamed from disk, not read into memory
    form.append("file", await fs.openAsBlob(dl.file, { type: src.mimeType }), src.filename);
    const up = await fetch(tgt.url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!up.ok) return { error: `upload failed (HTTP ${up.status})` };
    return { resourceUrl: tgt.resourceUrl };
  } catch (err) {
    return { error: String(err?.message || err).slice(0, 120) };
  } finally {
    await fs.promises.rm(dl.file, { force: true }).catch(() => {});
  }
}
