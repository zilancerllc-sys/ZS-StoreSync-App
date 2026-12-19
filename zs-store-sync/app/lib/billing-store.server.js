// app/lib/billing-store.server.js
// Is this a development store? Development stores (incl. the ones App Review
// uses) can't be charged real money, so every charge there is a test charge
// (see billing-test.js). Shared by the plan page and the one-time migration
// quote. A failed lookup counts as "not a dev store".
import { billingIsTest } from "./billing-test.js";

const Q_SHOP_PLAN = `#graphql
  query BillingShopPlan { shop { plan { partnerDevelopment } } }`;

export async function isDevelopmentStore(admin) {
  try {
    const res = await admin.graphql(Q_SHOP_PLAN);
    return (await res.json())?.data?.shop?.plan?.partnerDevelopment === true;
  } catch {
    return false;
  }
}

// The test flag for a charge on this store: development store, not in
// production, or BILLING_TEST=true.
export async function chargeIsTest(admin) {
  return billingIsTest({
    billingTest: process.env.BILLING_TEST,
    nodeEnv: process.env.NODE_ENV,
    partnerDevelopment: await isDevelopmentStore(admin),
  });
}
