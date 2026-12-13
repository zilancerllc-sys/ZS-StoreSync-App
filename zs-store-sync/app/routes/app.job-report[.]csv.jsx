// app/routes/app.job-report[.]csv.jsx
// Resource route: one run's log as a CSV, one row per line.
// Path: /app/job-report.csv?id=<job id>
// Scoped to the authenticated shop, like /app/jobs/:id.

import { authenticate } from "../shopify.server";
import db from "../db.server";
import { readFullJobLog } from "../jobs.server";
import { csvCell } from "../lib/csv";
import { reportRows } from "../lib/job-report";

// Lets Excel read the file as UTF-8.
const BOM = String.fromCharCode(0xfeff);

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
