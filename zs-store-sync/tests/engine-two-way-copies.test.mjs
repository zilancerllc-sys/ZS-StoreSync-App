// M6: copying A → B and then B → A never brings A's own sales back as new ones.
import test from "node:test";
import assert from "node:assert/strict";
import { client, conn, runEngine } from "./helpers/engine-harness.mjs";

const line = { id: "l1", title: "Mug", quantity: 1, currentQuantity: 1, originalUnitPriceSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } } };
const order = (n, more = {}) => ({
  id: `gid://shopify/Order/${n}`, name: `#${n}`, email: "jo@example.com", tags: [], processedAt: new Date(Date.now() - 864e5).toISOString(),
  currencyCode: "USD", displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED", lineItems: conn([line]), ...more,
});
function store(start, orders, { scopes = ["read_all_orders"], drafts = [], cards = [] } = {}) {
  let n = start;
  const s = { orders, drafts, cards };
  s.admin = client({
    AppScopes: { currentAppInstallation: { accessScopes: scopes.map((handle) => ({ handle })) } },
    Orders: () => ({ orders: conn(orders.map((o) => ({ ...o }))) }),
    DraftOrders: () => ({ draftOrders: conn(drafts) }),
    CreatedTags: { nodes: [] },
    OriginalsHere: ({ ids }) => ({ nodes: ids.map((id) => [...orders, ...drafts].filter((o) => !o.hidden).find((o) => o.id === id) || null) }),
    OrderByName: ({ q }) => ({ orders: conn(orders.filter((o) => (q.startsWith("tag:") ? o.tags.some((t) => q.includes(`"${t}"`)) : q.includes(`"${o.name}"`)))) }),
    OrderCreate: ({ order: o }) => {
      const made = order(++n, { tags: o.tags, processedAt: o.processedAt });
      orders.push(made);
      return { orderCreate: { order: made, userErrors: [] } };
    },
    DraftOrderCreate: ({ input }) => {
      const made = { id: `gid://shopify/DraftOrder/${++n}`, name: `#D${n}`, status: "OPEN", tags: input.tags, lineItems: conn([line]) };
      drafts.push(made);
      return { draftOrderCreate: { draftOrder: made, userErrors: [] } };
    },
    ShopUnits: { shop: { currencyCode: "USD" } },
    GiftCards: () => ({ giftCards: conn(cards) }),
    TargetGiftCards: () => ({ giftCards: conn(cards) }),
    CreateGiftCard: ({ input }) => {
      const g = { id: `gid://shopify/GiftCard/${++n}`, lastCharacters: "x", enabled: true, note: input.note, balance: input.initialAmount };
      cards.push(g);
      return { giftCardCreate: { giftCard: g, userErrors: [] } };
    },
  });
  return s;
}
const go = (a, b, types) => runEngine({ source: a.admin, target: b.admin, types, mode: "migrate" });

test("orders copied there and back stay single", async () => {
  const A = store(1001, [order(1001)]);
  const B = store(5000, []);
  for (const [s, t] of [[A, B], [B, A], [A, B], [B, A]]) await go(s, t, ["orders"]);
  assert.deepEqual([A.orders.length, B.orders.length], [1, 1]);
});

test("a third store still gets a copy of a copy", async () => {
  const A = store(1001, [order(1001)]);
  const B = store(5000, []);
  const C = store(9000, []);
  await go(A, B, ["orders"]);
  await go(B, C, ["orders"]);
  assert.equal(C.orders.length, 1);
});

test("an old original this store can't show us: not copied, counted as failed", async () => {
  const old = new Date(Date.now() - 90 * 864e5).toISOString();
  const A = store(1001, [order(1001, { processedAt: old, hidden: true })], { scopes: [] });
  const B = store(5000, [order(5001, { processedAt: old, tags: ["zss-order-1001"] })]);
  const r = await go(B, A, ["orders"]);
  assert.equal(A.orders.length, 1);
  assert.equal(r.failed, 1);
});

test("draft orders copied there and back stay single", async () => {
  const draft = { id: "gid://shopify/DraftOrder/7", name: "#D7", status: "OPEN", tags: [], lineItems: conn([line]) };
  const A = store(100, [], { drafts: [draft] });
  const B = store(500, []);
  await go(A, B, ["orders"]);
  await go(B, A, ["orders"]);
  assert.deepEqual([A.drafts.length, B.drafts.length], [1, 1]);
});

test("gift cards copied there and back don't hand out the money twice", async () => {
  const A = store(100, [], { cards: [{ id: "gid://shopify/GiftCard/7", lastCharacters: "abcd", enabled: true, note: "", balance: { amount: "50.00", currencyCode: "USD" } }] });
  const B = store(500, []);
  await go(A, B, ["giftCards"]);
  await go(B, A, ["giftCards"]);
  assert.deepEqual([A.cards.length, B.cards.length], [1, 1]);
});
