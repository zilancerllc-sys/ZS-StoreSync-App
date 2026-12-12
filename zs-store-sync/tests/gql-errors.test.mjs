import { test } from "node:test";
import assert from "node:assert/strict";
import { isThrottledClientError } from "../app/lib/gql-errors.js";

test("a thrown THROTTLED GraphqlQueryError is recognised", () => {
  const err = Object.assign(new Error("Throttled"), {
    body: { errors: { graphQLErrors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] } },
  });
  assert.equal(isThrottledClientError(err), true);
});

test("other GraphQL errors are not treated as throttles", () => {
  const err = Object.assign(new Error("Access denied for products field."), {
    body: { errors: { graphQLErrors: [{ message: "Access denied", extensions: { code: "ACCESS_DENIED" } }] } },
  });
  assert.equal(isThrottledClientError(err), false);
  assert.equal(isThrottledClientError(new Error("Product title mentions throttled valves")), false);
  assert.equal(isThrottledClientError(null), false);
});
