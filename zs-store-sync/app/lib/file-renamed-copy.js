// fileCreate keeps a clashing filename unique by appending a UUID
// ("manual.pdf" -> "manual_<uuid>.pdf", duplicateResolutionMode APPEND_UUID,
// the default). A source file that clashed with a different file of the same
// name on this store was uploaded under such a name; this finds that earlier
// copy (same kind, same exact size) so a re-run doesn't upload it again.

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

// key: the source file's name; metaByKey: target name -> { contentType, size }
// -> the target name of the earlier copy, or null
export function renamedCopyKey(key, metaByKey, contentType, size) {
  if (!key || size == null || !metaByKey) return null;
  const dot = key.lastIndexOf(".");
  const base = dot > 0 ? key.slice(0, dot) : key;
  const ext = dot > 0 ? key.slice(dot) : "";
  const re = new RegExp(`^${esc(base)}_${UUID}${esc(ext)}$`, "i");
  for (const [k, m] of metaByKey) {
    if (!re.test(k) || !m || m.size == null) continue;
    if (String(m.size) !== String(size)) continue;
    if (m.contentType && contentType && m.contentType !== contentType) continue;
    return k;
  }
  return null;
}
