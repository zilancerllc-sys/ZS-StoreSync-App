// The Shopify API client throws GraphqlQueryError for any 200 response that
// carries GraphQL errors (THROTTLED included), with Shopify's error list on
// err.body.errors.graphQLErrors. Used by gql() to tell a throttle it should
// wait out from a real error it should surface.
export function isThrottledClientError(err) {
  const list = err?.body?.errors?.graphQLErrors || err?.body?.errors;
  if (Array.isArray(list) && list.some((e) => e?.extensions?.code === "THROTTLED")) {
    return true;
  }
  return /^throttled$/i.test(String(err?.message || "").trim());
}

// What gql() should do with an error the client threw:
//   "throttled"  wait and retry (THROTTLED / HTTP 429)
//   "auth"       HTTP 401 — the offline token expired mid-run; get a fresh
//                client (which refreshes the token) and retry once
//   "transient"  HTTP 5xx, timeouts, dropped connections — retry with backoff
//   "fatal"      anything else (bad query, access denied, 4xx) — surface it
export function classifyGqlError(err) {
  if (isThrottledClientError(err) || /^GraphQL throttled/.test(String(err?.message || ""))) return "throttled";
  const code = Number(err?.response?.code ?? err?.response?.status ?? err?.status ?? 0);
  // A 200 that carried GraphQL errors is a real answer, never a network blip.
  // The exception: Shopify saying that it broke, which passes by itself.
  if (code >= 200 && code < 300) {
    const list = err?.body?.errors?.graphQLErrors || err?.body?.errors;
    const broke = Array.isArray(list) && list.some((e) => /^(INTERNAL_SERVER_ERROR|TIMEOUT)$/.test(e?.extensions?.code || ""));
    return broke ? "transient" : "fatal";
  }
  if (code === 401) return "auth";
  if (code === 429) return "throttled";
  if (code >= 500 && code <= 599) return "transient";
  if (code >= 400 && code <= 499) return "fatal";
  const name = String(err?.name || err?.constructor?.name || "");
  if (/HttpRequestError|AbortError|TimeoutError|FetchError/.test(name)) return "transient";
  const text = `${err?.message || ""} ${err?.cause?.code || ""} ${err?.cause?.message || ""} ${err?.code || ""}`;
  if (
    /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR_|socket hang up|fetch failed|network|timed? ?out|no response available/i.test(
      text,
    )
  ) {
    return "transient";
  }
  return "fatal";
}

// Backoff for transient errors: 1s, 2s, 4s, 8s (four retries).
export const TRANSIENT_RETRIES = 4;
export function transientDelayMs(attempt) {
  return 1000 * 2 ** Math.max(0, attempt - 1);
}

// A mutation that timed out or lost its connection may still have run on
// Shopify's side, so resending it could create a second product/customer.
// Mutations are only resent when the request clearly never got processed.
export function isSafeToResendMutation(err) {
  const code = Number(err?.response?.code ?? err?.response?.status ?? err?.status ?? 0);
  if (code === 502 || code === 503) return true;
  const text = `${err?.message || ""} ${err?.cause?.code || ""} ${err?.code || ""}`;
  return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(text);
}

export function isMutation(query) {
  return /^\s*(#graphql\s*)?mutation\b/.test(String(query || ""));
}
