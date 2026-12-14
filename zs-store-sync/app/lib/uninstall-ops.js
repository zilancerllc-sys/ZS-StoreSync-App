// What turns off on a store's own side when it uninstalls the app. Each entry
// is a Prisma operation on `db` (run together in one transaction).
//
// Left on, the store's instant sync kept its webhook queue and its live stock
// sync kept showing "on" — the Rules page (after a reinstall) read as if stock
// were still being copied, with nothing explaining why it had stopped.
export const UNINSTALLED_SCHEDULE_REASON = "Paused — the app was uninstalled.";
export const UNINSTALLED_LIVE_SUMMARY = "Turned off — the app was uninstalled.";

export function ownerUninstallOps(db, shop) {
  return [
    db.syncSchedule.updateMany({
      where: { ownerShop: shop, enabled: true },
      data: { enabled: false, lastError: UNINSTALLED_SCHEDULE_REASON },
    }),
    db.storeConnection.updateMany({
      where: { ownerShop: shop, instantSync: true },
      data: { instantSync: false },
    }),
    db.pendingProductSync.deleteMany({ where: { ownerShop: shop } }),
    db.liveInventorySync.updateMany({
      where: { ownerShop: shop, enabled: true },
      data: { enabled: false, lastSummary: UNINSTALLED_LIVE_SUMMARY },
    }),
    db.pendingInventorySync.deleteMany({ where: { ownerShop: shop } }),
  ];
}
