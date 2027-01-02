// What unauthenticated.admin(shop) throws when a store can't be opened, as an
// Error a merchant can read.
//
// The Shopify library throws a bare Response (500, no text) when a store's
// access token can't be refreshed. Outside a request nobody turns that into a
// page: a run ended with the reason "[object Response]". It means the store or
// Shopify gave no answer, so it gets status 503: gql() waits and tries again.
//
// The library's own errors keep their class, name and response (see
// install-check.server.js, which reads them); only their text changes.
const APP = "ZS Store Sync & Backup";

export function storeAccessError(err, shop) {
  if (err instanceof Response) {
    const e = new Error(
      `Shopify gave no access to ${shop} just now. Try again in a few minutes. If it happens again, open ${APP} on ${shop} once.`,
    );
    e.name = "StoreAccessError";
    e.status = err.status >= 500 ? 503 : err.status;
    return e;
  }
  const refused = [err?.name, err?.constructor?.name].some((n) => n === "SessionNotFoundError" || n === "InvalidJwtError");
  if (refused || err?.response?.body?.error === "invalid_subject_token") {
    try {
      err.message = `${APP} has no access to ${shop} right now. Open the app on ${shop} once (install it there if it was removed), then try again.`;
    } catch {
      /* a read-only message stays as it is */
    }
  }
  return err;
}

export function readableAccess(admin) {
  return async (shop) => {
    try {
      return await admin(shop);
    } catch (err) {
      throw storeAccessError(err, shop);
    }
  };
}
