// Stock levels and translations are always "updates" of items already on the
// store. Updates during a sync are free (as for products), so stores can run
// daily stock syncs all month; a migrate run bills each write.
export function updateIsBilled(mode) {
  return mode !== "sync";
}
