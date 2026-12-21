// A fetcher or form whose request never reaches the server (the merchant's
// connection dropped, the app was redeploying) rejects with
// "TypeError: Failed to fetch". Unhandled, React Router sends that to the
// error boundary and the whole page is replaced. Routes export
//   export const clientAction = networkSafeAction;
// so the card that was used shows an inline error instead. Anything else
// (redirects, Shopify's re-auth responses, real server errors) is rethrown
// untouched.
export const NETWORK_ERROR_TEXT = "Couldn't reach ZS Store Sync & Backup. Check your internet connection, then try again.";

export function isNetworkError(err) {
  return (
    err instanceof TypeError &&
    /failed to fetch|networkerror|load failed|network request failed/i.test(String(err.message || ""))
  );
}

export async function networkSafeAction({ serverAction }) {
  try {
    return await serverAction();
  } catch (err) {
    if (isNetworkError(err)) return { ok: false, error: NETWORK_ERROR_TEXT };
    throw err;
  }
}
