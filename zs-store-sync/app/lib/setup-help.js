// app/lib/setup-help.js
// Owner 2026-12-19, after two stores left without ever copying anything (one
// picked "not satisfied with customer support"): help comes before any ask.
//
//   - A review is asked for only after the app did its job for the store: a
//     migrate or sync run that finished (completed or partial), started from
//     the store or copying from it.
//   - Two days in, a store that has copied nothing gets the free-setup offer
//     instead of "how did your migration go?".
//   - The in-app "set it up for me" button tells the team at most once a day
//     per store.
//
// Pure, so the lifecycle runner, the dashboard and the tests share the rules.

const DAY_MS = 24 * 60 * 60 * 1000;
export const SETUP_HELP_GAP_MS = DAY_MS;

// Prisma `where` for the runs that count as "the app did its job" for `shop`:
// the store's own runs, or runs copying from it into another store.
export function finishedRunWhere(shop) {
  return {
    OR: [{ shop }, { sourceShop: shop }],
    status: { in: ["completed", "partial"] },
    mode: { in: ["migrate", "sync"] },
    undoOfJobId: null,
  };
}

// What the two-day email should be: "feedback" once something was copied,
// "setup" when nothing was. A store that only hands its data to a store that
// has not run yet gets neither: the offer goes to the store that pulls.
export function twoDayEmailKind({ finishedRuns = 0, isSourceOnly = false } = {}) {
  if (finishedRuns > 0) return "feedback";
  return isSourceOnly ? "none" : "setup";
}

// May the in-app "set it up for me" request notify the team again?
export function setupHelpAllowed(lastAt, now = Date.now()) {
  const t = lastAt instanceof Date ? lastAt.getTime() : Date.parse(lastAt || "");
  return !Number.isFinite(t) || now - t >= SETUP_HELP_GAP_MS;
}
