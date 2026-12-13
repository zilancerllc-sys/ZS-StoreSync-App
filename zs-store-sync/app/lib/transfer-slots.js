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

// Errors that say nothing about the file itself: our temp disk was full, or
// the network timed out. They don't count toward "failed twice, not tried
// again today".
export const DISK_FULL_ERROR = "not enough temporary disk space on our server right now — try again later";
export function isTransientTransferError(message) {
  const m = String(message || "");
  return (
    m === DISK_FULL_ERROR ||
    /ENOSPC|no space left/i.test(m) ||
    /timeout|timed out|aborted|ETIMEDOUT|ECONNRESET|UND_ERR_/i.test(m)
  );
}
