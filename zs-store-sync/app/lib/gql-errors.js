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
