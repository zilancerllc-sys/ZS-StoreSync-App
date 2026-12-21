// Pure helper for app/uninstalled: is the app installed again by the time this
// (possibly retried) delivery runs? Shopify retries a failed app/uninstalled
// for up to 48 hours; if the merchant reinstalled meanwhile, running the
// cleanup would delete the fresh session, drop a just-bought plan to Free and
// revoke new pairings.
//
// `json` is the parsed response of Q_CURRENT_INSTALLATION run with the shop's
// stored offline token. Only a successful answer naming the installation
// counts as "installed": every failure (revoked token, no session, network,
// errors) keeps today's behaviour and runs the cleanup.
export const Q_CURRENT_INSTALLATION = `#graphql
  query UninstallGuard {
    currentAppInstallation { id }
  }`;

export function isStillInstalled(json) {
  if (!json || typeof json !== "object") return false;
  if (Array.isArray(json.errors) && json.errors.length) return false;
  return !!json?.data?.currentAppInstallation?.id;
}
