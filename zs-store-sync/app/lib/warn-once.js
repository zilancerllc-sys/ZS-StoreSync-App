// app/lib/warn-once.js
// In-memory "said it lately" memory for warnings that would otherwise repeat
// on every scheduled sync (a variant image that can never be linked): a key
// warns once, then stays quiet for ttlMs. Kept per machine; a restart forgets
// it, which only means one more warning.
export function makeWarnOnce(ttlMs, maxKeys = 5000) {
  const last = new Map(); // key → time it last warned
  return function shouldWarn(key, now = Date.now()) {
    const t = last.get(key);
    if (t !== undefined && now - t < ttlMs) return false;
    last.delete(key);
    last.set(key, now);
    // oldest first in a Map: drop the oldest beyond the cap
    while (last.size > maxKeys) last.delete(last.keys().next().value);
    return true;
  };
}
