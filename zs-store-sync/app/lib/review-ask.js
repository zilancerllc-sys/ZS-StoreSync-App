// app/lib/review-ask.js
// When Home asks Shopify's own in-app review prompt (shopify.reviews.request),
// owner 2026-12-12. Pure, so the loader, the action and the tests share the rules.
//
//   Asked only after a real result: a migration or sync run that completed.
//   At most once in 30 days, never after a review is recorded, never for the
//   stores on the no-email list. Shopify adds its own limits on top.
//
// No incentive, no star-rating step in front of it, nothing gated on the answer.

// The small "leave a review" card on Home: only while the newest run is a clean
// one, one time (closing or using it is recorded as AppEvent "review_card"),
// and not on a visit where Shopify's own prompt is due.
export function reviewCardDue({ lastRunStatus = null, cardClosed = false, promptDue = false, everReviewed = false, reviewedAt = null, noAsk = false } = {}) {
  if (noAsk || cardClosed || promptDue || everReviewed) return false;
  const r = ms(reviewedAt);
  if (r != null && r > 0) return false;
  return lastRunStatus === "completed";
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const PROMPT_GAP_DAYS = 30;

// The codes Shopify's reviews.request can answer with. Anything else is "other".
const CODES = new Set([
  "success", "mobile-app", "already-reviewed", "annual-limit-reached", "cooldown-period",
  "merchant-ineligible", "recently-installed", "already-open", "open-in-progress", "cancelled",
  "unsupported", "error",
]);
export function reviewPromptCode(code) {
  const c = String(code || "").trim().toLowerCase();
  return CODES.has(c) ? c : "other";
}

const ms = (d) => {
  const t = d instanceof Date ? d.getTime() : Date.parse(d || "");
  return Number.isFinite(t) ? t : null;
};

// finishedRuns  completed migrate/sync runs (not undo runs)
// lastPromptAt  time of the last recorded "review_prompt" answer
// everReviewed  Shopify once answered "already-reviewed"
// reviewedAt    StoreMeta.reviewedAt (the owner's mark; epoch 0 means "not reviewed")
export function reviewPromptDue({ finishedRuns = 0, lastPromptAt = null, everReviewed = false, reviewedAt = null, noAsk = false } = {}, now = Date.now()) {
  if (noAsk || !(finishedRuns > 0) || everReviewed) return false;
  const r = ms(reviewedAt);
  if (r != null && r > 0) return false;
  const last = ms(lastPromptAt);
  return !(last != null && now - last < PROMPT_GAP_DAYS * DAY_MS);
}
