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
import {
  slotLimiter,
  diskHasRoom,
  diskReservations,
  isTransientTransferError,
  DISK_FULL_ERROR,
} from "./lib/transfer-slots.js";

const M_STAGED_MEDIA = `#graphql
  mutation StageMedia($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }`;

const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const TMP_PREFIX = "zss-media-";

// One machine serves every store, so transfers share a process-wide limit:
// two at a time, the rest wait their turn (a finished transfer hands its slot
// straight to the next one waiting: lib/transfer-slots.js).
const MAX_TRANSFERS = 2;
const slots = slotLimiter(MAX_TRANSFERS);
const withTransferSlot = (fn) => slots.run(fn);

// The temp file must fit, with room to spare for the rest of the machine (the
// upload streams from that same file, so no second copy is made). When the
// size isn't known up front, the limit is used.
const DISK_MARGIN = 256 * 1024 * 1024;
// bytes other transfers in flight are still to write count as taken
const reservations = diskReservations();
async function enoughDisk(bytes, reservation) {
  try {
    const st = await fs.promises.statfs(os.tmpdir());
    return diskHasRoom(Number(st.bavail) * Number(st.bsize), Number(bytes || 0) + (reservation?.others() || 0), DISK_MARGIN);
  } catch {
    return true; // can't tell: the size cap and stream errors still apply
  }
}

// Temp files left by a machine that stopped mid-transfer. Nothing is in
// flight when the process starts, so every one is stale.
async function sweepStaleTempFiles() {
  try {
    const dir = os.tmpdir();
    for (const name of await fs.promises.readdir(dir)) {
      if (name.startsWith(TMP_PREFIX)) await fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {});
    }
  } catch {
    /* temp dir not readable: nothing to sweep */
  }
}
const swept = sweepStaleTempFiles();

// url → { file, size } (temp file) or { error }; reservation: this
// transfer's share of the disk (diskReservations), released by the caller
async function downloadCapped(url, limit, knownSize = 0, reservation = null) {
  const file = path.join(os.tmpdir(), `${TMP_PREFIX}${randomUUID()}`);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      return { error: `download failed (HTTP ${res.status})` };
    }
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > limit) {
      await res.body.cancel().catch(() => {});
      return { error: `larger than Shopify's ${Math.round(limit / 1048576)} MB limit` };
    }
    const expected = declared || knownSize || limit;
    reservation?.plan(expected);
    if (!(await enoughDisk(expected, reservation))) {
      await res.body.cancel().catch(() => {});
      return { error: DISK_FULL_ERROR };
    }
    let size = 0;
    const cap = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        reservation?.wrote(chunk.length);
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
// src: pickUploadSource() result → { resourceUrl } or { error, transient }
// (transient: our disk was full or the network timed out — not the file's fault)
export async function rehostMedia(gql, admin, src) {
  await swept;
  const r = await withTransferSlot(() => transfer(gql, admin, src));
  return r?.error ? { ...r, transient: isTransientTransferError(r.error) } : r;
}

async function transfer(gql, admin, src) {
  const limit = MEDIA_LIMITS[src.resource] || MEDIA_LIMITS.VIDEO;
  const reservation = reservations.reserve(0);
  const dl = await downloadCapped(src.url, limit, Number(src.fileSize) || 0, reservation);
  if (dl.error) {
    reservation.release();
    return { error: dl.error };
  }
  // the whole file is on disk now (and in the free space): nothing more to hold
  reservation.plan(dl.size);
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
    reservation.release();
  }
}
