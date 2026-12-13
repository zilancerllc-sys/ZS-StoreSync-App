// app/lib/media-failures.js
// Source videos / 3D models that failed to copy to a store pairing, kept in
// memory for a while so a sync stops downloading the same file over and over:
// after `maxFailures` failures it is left alone until the entry expires (or
// the machine restarts). Nothing about the file is stored, only the key.

export function failureMemory({ ttlMs = 24 * 60 * 60 * 1000, maxFailures = 2, maxEntries = 5000, now = () => Date.now() } = {}) {
  const map = new Map(); // key → { n, until }
  const live = (key) => {
    const e = map.get(key);
    if (e && e.until <= now()) {
      map.delete(key);
      return null;
    }
    return e || null;
  };
  return {
    blocked(key) {
      if (!key) return false;
      return (live(key)?.n || 0) >= maxFailures;
    },
    fail(key) {
      if (!key) return;
      const e = live(key);
      map.delete(key); // re-insert so the oldest entries are dropped first
      map.set(key, { n: (e?.n || 0) + 1, until: now() + ttlMs });
      while (map.size > maxEntries) map.delete(map.keys().next().value);
    },
    clear(key) {
      if (key) map.delete(key);
    },
  };
}

// one per process: pairing "source>target" + source media id
export const mediaFailures = failureMemory();
// timeouts / aborts of the same file, counted apart (same 24 h): a file that
// never finishes is left alone after 3 (lib/transfer-slots.js)
export const mediaTimeouts = failureMemory({ maxFailures: 3 });
export const mediaFailureKey = (pairingKey, sourceMediaId) =>
  pairingKey && sourceMediaId ? `${pairingKey}|${sourceMediaId}` : null;
