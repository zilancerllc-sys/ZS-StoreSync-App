// app/routes/app.job-report[.]csv.jsx
// Resource route: one run's log as a CSV, one row per line.
// Path: /app/job-report.csv?id=<job id>
// Scoped to the authenticated shop, like /app/jobs/:id.

import { authenticate } from "../shopify.server";
import db from "../db.server";
import { readFullJobLog } from "../jobs.server";
import { csvCell } from "../lib/csv";

// Lets Excel read the file as UTF-8.
const BOM = String.fromCharCode(0xfeff);

const RESULT_BY_MARK = [
  ["✓", "created"],
  ["↻", "updated"],
  ["↪", "skipped"],
  ["✕", "failed"],
  ["⚠", "warning"],
  ["•", "would create"],
];

const DAY_MS = 24 * 60 * 60 * 1000;
const secondsOf = (hms) => {
  const [h, mi, se] = hms.split(":").map(Number);
  return (h || 0) * 3600 + (mi || 0) * 60 + (se || 0);
};

// Log lines carry only the UTC time ("[14:03:22]"). The date comes from the
// run's start, moved on a day each time the clock goes backwards (a run that
// passes midnight), so time_utc is a full ISO date-time.
function reportRows(logs, startedAt) {
  let dataType = "";
  const rows = [];
  let day = Date.UTC(startedAt.getUTCFullYear(), startedAt.getUTCMonth(), startedAt.getUTCDate());
  let lastSec = secondsOf(startedAt.toISOString().slice(11, 19));
  for (const line of logs) {
    const m = /^\[(\d{1,2}:\d{2}:\d{2})\] (.*)$/s.exec(line);
    let time = "";
    if (m) {
      const sec = secondsOf(m[1]);
      // An hour of slack: lines are written in order, so a big jump back is midnight.
      if (sec + 3600 < lastSec) day += DAY_MS;
      lastSec = sec;
      time = new Date(day + sec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    }
    const text = (m ? m[2] : line).trim();
    const section = /^── (.+) ──$/.exec(text);
    if (section) {
      dataType = section[1].toLowerCase();
      continue;
    }
    const result = RESULT_BY_MARK.find(([mark]) => text.startsWith(mark))?.[1] || "info";
    rows.push([time, dataType, result, text]);
  }
  return rows;
}

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const id = new URL(request.url).searchParams.get("id") || "";

  const job = await db.migrationJob.findFirst({
    where: { id, shop: session.shop },
    select: { id: true, createdAt: true, startedAt: true, logJson: true },
  });
  if (!job) throw new Response("Not found", { status: 404 });

  // log times are counted from when the run actually started (a scheduled or
  // queued run can start well after its row was created)
  const startedAt = job.startedAt ?? job.createdAt;
  const rows = [["time_utc", "data_type", "result", "message"], ...reportRows(await readFullJobLog(job), startedAt)];
  const csv = rows.map((r) => r.map(csvCell).join(",")).join("\n");

  return new Response(`${BOM}${csv}\n`, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="zs-storesync-report-${startedAt.toISOString().slice(0, 10)}.csv"`,
      "Cache-Control": "no-store",
    },
  });
};
