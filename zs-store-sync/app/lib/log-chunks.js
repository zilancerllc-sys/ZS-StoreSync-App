// A run's full log is kept in JobLogChunk rows of LOG_CHUNK_LINES lines each
// (jobs.server.js), so the CSV report still has the start of a big run after
// MigrationJob.logJson has been trimmed.
export const LOG_CHUNK_LINES = 500;

// Lines from `from` on, split into chunk rows numbered from `seq`. Only full
// chunks unless `final`, so a chunk row is never rewritten.
export function logChunksToWrite(logs, from, seq, { final = false } = {}) {
  const rows = [];
  let i = from;
  while (logs.length - i >= LOG_CHUNK_LINES || (final && i < logs.length)) {
    const lines = logs.slice(i, i + LOG_CHUNK_LINES);
    rows.push({ seq: seq + rows.length, lines });
    i += lines.length;
  }
  return { rows, next: i, nextSeq: seq + rows.length };
}

// The line safeLogsJson (jobs.server.js) puts first once it trims logJson.
export const LOG_TRIMMED = "… earlier log lines trimmed …";
const LOG_GAP = "… some log lines were not saved …";
// how many of the chunks' last lines must line up with logJson to count as a match
const MATCH_LINES = 5;

// Every line of a run from its chunk rows (oldest first) and its logJson
// (newest lines, possibly trimmed at the front). The chunks can stop short of
// the end when the last chunk write failed; the lines after them are taken
// from logJson: by count when logJson was never trimmed (the chunks are then
// its prefix), otherwise after the place where the chunks' last lines appear
// in logJson. When logJson starts after the chunks end, the gap is marked.
export function mergeLogTail(chunkLines, logLines) {
  const chunks = chunkLines || [];
  const log = logLines || [];
  if (!chunks.length) return log;
  if (!log.length) return chunks;
  const last = chunks[chunks.length - 1];
  if (log[0] !== LOG_TRIMMED) {
    if (log.length <= chunks.length) return chunks;
    if (log[chunks.length - 1] === last) return [...chunks, ...log.slice(chunks.length)];
  }
  const body = log[0] === LOG_TRIMMED ? log.slice(1) : log;
  // the newest place in logJson where the chunks' last lines line up
  for (let i = body.length - 1; i >= 0; i--) {
    if (body[i] !== last) continue;
    const k = Math.min(MATCH_LINES, chunks.length, i + 1);
    let ok = true;
    for (let j = 1; j < k; j++) {
      if (body[i - j] !== chunks[chunks.length - 1 - j]) {
        ok = false;
        break;
      }
    }
    if (ok) return [...chunks, ...body.slice(i + 1)];
  }
  // logJson is behind the chunks (its last write failed): the chunks hold it all
  if (chunks.includes(body[body.length - 1])) return chunks;
  return [...chunks, LOG_GAP, ...body];
}
