// Small decisions the admin pages share. Pure, so the tests can use them.

// The setup bar is about connecting a source store. These pages work without
// one (product backups, plans, this store's own settings), so a "no store is
// connected" bar there only gets in the way of a merchant who came for backups.
const CONNECT_CODES = ["no_source", "code_unused", "no_run"];
const NO_SOURCE_NEEDED = ["/app/backups", "/app/plan", "/app/settings"];

export function setupBarIrrelevant(code, path) {
  return CONNECT_CODES.includes(code) && NO_SOURCE_NEEDED.includes(path);
}

// How a finished run is shown: red, amber or green.
export function runTone(status) {
  if (status === "failed") return "err";
  if (status === "partial" || status === "stopped") return "warn";
  return "ok";
}

// A run that was already going when a page is opened. `jobId` is set when it
// is this page's own kind of run, so the page picks its progress up again;
// otherwise `other` names the kind, so the page can say why it can't start one.
export function runInProgress(active, mode) {
  if (!active?.id) return { jobId: null, other: null };
  return active.mode === mode
    ? { jobId: active.id, other: null }
    : { jobId: null, other: active.mode || "migrate" };
}

// The comparison on screen belongs to one saved version. It is shown only while
// that version is in the open product's list.
export function previewForProduct(data, history) {
  if (!data?.preview || !data.versionId) return null;
  const version = (history?.versions || []).find((v) => v.id === data.versionId);
  return version ? { version, preview: data.preview } : null;
}
