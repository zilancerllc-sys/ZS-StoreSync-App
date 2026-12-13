// An admin client that stays valid for a whole run.
//
// With expiring offline access tokens (shopify.server.js
// future.expiringOfflineAccessTokens) the token behind an admin client lives
// about an hour. Copy runs, undo and restore made the client once and used it
// for hours, so every call after the token expired came back 401. This wrapper
// asks the loader for a fresh client (unauthenticated.admin(shop), which
// refreshes the token when it is within 5 minutes of expiry) before the token
// runs out, and on demand when a call still comes back 401 (gql() calls
// refresh()). Refreshes are shared: two calls that need one wait for the same.
//
// loader: async () => ({ admin, session }) — e.g. () => unauthenticated.admin(shop)
const EARLY_MS = 5 * 60 * 1000;

export function refreshingAdmin(loader, { now = () => Date.now() } = {}) {
  let current = null; // { admin, expiresAt }
  let inFlight = null;

  const load = () => {
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(loader)
        .then((ctx) => {
          const exp = ctx?.session?.expires ? new Date(ctx.session.expires).getTime() : null;
          current = { admin: ctx.admin, expiresAt: Number.isFinite(exp) ? exp : null };
          return current;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };

  const fresh = async () => {
    if (!current) return load();
    if (current.expiresAt != null && current.expiresAt - now() <= EARLY_MS) return load();
    return current;
  };

  return {
    async graphql(query, options) {
      const c = await fresh();
      return c.admin.graphql(query, options);
    },
    // Called by gql() when Shopify answered 401 anyway.
    async refresh() {
      await load();
    },
    // Load the first client now, so a missing session fails the run at once.
    async ready() {
      await fresh();
      return this;
    },
  };
}
