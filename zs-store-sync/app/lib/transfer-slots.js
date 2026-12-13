// app/lib/transfer-slots.js
// Pure pieces of app/media-transfer.server.js:
//  - a limit on how many transfers run at once; a finished transfer hands its
//    slot straight to the next one waiting, so a new caller can never slip in
//    between and push the count over the limit;
//  - whether the temp disk has room (the file is written once and streamed
//    from disk for the upload, so its size plus a margin);
//  - which errors are about our server, not the file.

export function slotLimiter(max) {
  let running = 0;
  const queue = [];
  return {
    async run(fn) {
      if (running >= max) {
        // woken by a finishing transfer, which keeps `running` as it is: its
        // slot passes to us
        await new Promise((resolve) => queue.push(resolve));
      } else {
        running++;
      }
      try {
        return await fn();
      } finally {
        const next = queue.shift();
        if (next) next();
        else running--;
      }
    },
    get running() {
      return running;
    },
    get waiting() {
      return queue.length;
    },
  };
}

export function diskHasRoom(availableBytes, bytes, margin) {
  return Number(availableBytes) >= Number(bytes || 0) + Number(margin || 0);
}

// Bytes that transfers running at the same time are still going to write:
// each reserves its expected size before its disk check and counts what it
// has written (that part already shows in the disk's free space), so two
// transfers checking at once each see the other's share.
export function diskReservations() {
  const live = new Set();
  return {
    reserve(bytes) {
      const r = { planned: Math.max(0, Number(bytes) || 0), written: 0 };
      live.add(r);
      return {
        // the expected size, once known (e.g. from Content-Length)
        plan(bytes) {
          r.planned = Math.max(0, Number(bytes) || 0);
        },
        wrote(n) {
          r.written += Number(n) || 0;
        },
        release() {
          live.delete(r);
        },
        // what the OTHER transfers still have to write
        others() {
          let n = 0;
          for (const o of live) if (o !== r) n += Math.max(0, o.planned - o.written);
          return n;
        },
      };
    },
    get outstanding() {
      let n = 0;
      for (const o of live) n += Math.max(0, o.planned - o.written);
      return n;
    },
  };
}

// Errors that say nothing about the file itself: our temp disk was full, or
// the network timed out. They don't count toward "failed twice, not tried
// again today".
export const DISK_FULL_ERROR = "not enough temporary disk space on our server right now — try again later";
// A timeout / abort can also be the file itself (one that never finishes
// downloading or uploading), so those are counted separately: after
// TIMEOUTS_BEFORE_FAILURE of them for one file and store pairing it is left
// alone like a failed file (lib/media-failures.js mediaTimeouts).
export const TIMEOUTS_BEFORE_FAILURE = 3;
export function isTimeoutTransferError(message) {
  return /timeout|timed out|aborted|ETIMEDOUT|UND_ERR_(HEADERS|BODY|CONNECT)_TIMEOUT/i.test(String(message || ""));
}
export function isTransientTransferError(message) {
  const m = String(message || "");
  return (
    m === DISK_FULL_ERROR ||
    /ENOSPC|no space left/i.test(m) ||
    /timeout|timed out|aborted|ETIMEDOUT|ECONNRESET|UND_ERR_/i.test(m)
  );
}
