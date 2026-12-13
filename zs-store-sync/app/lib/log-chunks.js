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
