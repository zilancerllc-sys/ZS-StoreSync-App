// Whether a Shopify charge must be a TEST charge (no real money).
//
// Development stores (and the stores Shopify's App Review uses) cannot pay, and
// a real charge there is wrong, so they always get a test charge. Outside
// production, or with BILLING_TEST=true, every charge is a test one.
// Pure so it can be unit tested; app.plan.jsx reads partnerDevelopment from
// shop { plan { partnerDevelopment } }.
export function billingIsTest({ billingTest, nodeEnv, partnerDevelopment }) {
  return (
    billingTest === "true" ||
    nodeEnv !== "production" ||
    partnerDevelopment === true
  );
}
