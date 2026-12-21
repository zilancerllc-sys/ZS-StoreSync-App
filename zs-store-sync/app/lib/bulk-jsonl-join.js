// Bulk query output (JSONL, groupObjects off) gives no order guarantee: a
// child line (with __parentId) can come before or long after its parent. This
// reads a downloaded JSONL file twice and hands the lines on grouped: each
// top-level line, then its children, then their children (breadth first), so
// in-order assemblers work whatever order the file has.
//
// Memory stays small on big stores: the first pass keeps only the byte
// position and length of each child line, per parent id (not the lines). The
// second pass streams the top-level lines again and reads each one's children
// back from the file by position.
import fs from "node:fs";

const NL = 0x0a;

// Yields { offset, len, line } for every line of the file (len in bytes,
// without the "\n"; line as a string).
async function* linesWithOffsets(file) {
  let rest = null;
  let restStart = 0;
  let pos = 0;
  for await (const chunk of fs.createReadStream(file)) {
    let start = 0;
    for (let i = chunk.indexOf(NL); i !== -1; i = chunk.indexOf(NL, start)) {
      const piece = chunk.subarray(start, i);
      const buf = rest ? Buffer.concat([rest, piece]) : piece;
      const offset = rest ? restStart : pos + start;
      rest = null;
      yield { offset, len: buf.length, line: buf.toString("utf8") };
      start = i + 1;
    }
    if (start < chunk.length) {
      const tail = chunk.subarray(start);
      if (!rest) restStart = pos + start;
      rest = rest ? Buffer.concat([rest, tail]) : Buffer.from(tail);
    }
    pos += chunk.length;
  }
  if (rest && rest.length) yield { offset: restStart, len: rest.length, line: rest.toString("utf8") };
}

const MAX_READ = 4 * 1024 * 1024;
const MAX_GAP = 64 * 1024;

// Reads the lines at [offset, len, offset, len, …] (sorted by offset), joining
// nearby ones into one read. → parsed objects, in the same order.
async function readAt(fh, spans) {
  const out = [];
  for (let i = 0; i < spans.length; ) {
    const from = spans[i];
    let j = i + 2;
    let to = spans[i] + spans[i + 1];
    while (j < spans.length && spans[j] - to <= MAX_GAP && spans[j] + spans[j + 1] - from <= MAX_READ) {
      to = spans[j] + spans[j + 1];
      j += 2;
    }
    const buf = Buffer.alloc(to - from);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, from + got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    for (let k = i; k < j; k += 2) {
      out.push(JSON.parse(buf.subarray(spans[k] - from, spans[k] - from + spans[k + 1]).toString("utf8")));
    }
    i = j;
  }
  return out;
}

// Calls onLine(obj) for every line, grouped as described above. Returns
// { objects, orphans }: orphans = child lines whose parent (or grandparent)
// never appeared as a top-level line; they are not passed on.
export async function forEachGrouped(file, onLine) {
  const kids = new Map(); // parentId → [offset, len, …]
  let objects = 0;
  for await (const { offset, len, line } of linesWithOffsets(file)) {
    if (!line.trim()) continue;
    objects++;
    const o = JSON.parse(line);
    if (!o.__parentId) continue;
    let list = kids.get(o.__parentId);
    if (!list) kids.set(o.__parentId, (list = []));
    list.push(offset, len);
  }
  const fh = await fs.promises.open(file, "r");
  try {
    for await (const { line } of linesWithOffsets(file)) {
      if (!line.trim()) continue;
      const o = JSON.parse(line);
      if (o.__parentId) continue;
      await onLine(o);
      const queue = o.id != null ? [o.id] : [];
      while (queue.length) {
        const pid = queue.shift();
        const spans = kids.get(pid);
        if (!spans) continue;
        kids.delete(pid);
        for (const child of await readAt(fh, spans)) {
          await onLine(child);
          if (child.id != null && kids.has(child.id)) queue.push(child.id);
        }
      }
    }
  } finally {
    await fh.close();
  }
  let orphans = 0;
  for (const spans of kids.values()) orphans += spans.length / 2;
  return { objects, orphans };
}
