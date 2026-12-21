// Pure helpers for the Sync page's schedule UI (no React, no server imports).

// Data types the Sync form starts with for a source store. When that source
// already has a schedule, start from the schedule's own types (those the plan
// still allows), so pressing "Update schedule" keeps them instead of
// overwriting them with the form's default.
export function pickedForSource(schedules, src, allowedTypes, fallback = ["products"]) {
  const existing = (schedules || []).find((s) => s.sourceShop === src);
  const allowed = allowedTypes || [];
  const types = (existing?.dataTypes || []).filter((t) => allowed.includes(t));
  return types.length > 0 ? types : [...fallback];
}

// Frequency the schedule form starts with. A saved frequency the current plan
// no longer offers falls back to the plan's first option, so the form shows
// (and submits) what the merchant sees, with the matching day/time pickers.
export function frequencyForSchedule(existing, allowedFrequencies) {
  const allowed = allowedFrequencies || [];
  if (existing?.frequency && allowed.includes(existing.frequency)) {
    return existing.frequency;
  }
  return allowed[0] || "daily";
}
