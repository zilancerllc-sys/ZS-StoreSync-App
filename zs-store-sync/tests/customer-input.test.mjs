import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emailConsentInput,
  smsConsentInput,
  customerCreateFields,
  customerUpdateFields,
  consentOptOuts,
} from "../app/lib/customer-input.js";

const cust = (over = {}) => ({
  id: "gid://shopify/Customer/5",
  firstName: "Ann",
  lastName: "Lee",
  email: "ann@x.io",
  phone: "+4912345678",
  note: "n",
  tags: ["vip"],
  locale: "de",
  taxExempt: true,
  taxExemptions: ["EU_REVERSE_CHARGE_EXEMPTION_RULE"],
  defaultEmailAddress: {
    emailAddress: "ann@x.io",
    marketingState: "SUBSCRIBED",
    marketingOptInLevel: "CONFIRMED_OPT_IN",
    marketingUpdatedAt: "2024-05-01T00:00:00Z",
  },
  defaultPhoneNumber: {
    phoneNumber: "+4912345678",
    smsMarketingConsent: { state: "UNSUBSCRIBED", optInLevel: "SINGLE_OPT_IN", updatedAt: "2024-06-01T00:00:00Z" },
  },
  ...over,
});

test("consent copies subscribed / unsubscribed with level and date", () => {
  assert.deepEqual(emailConsentInput(cust().defaultEmailAddress), {
    marketingState: "SUBSCRIBED",
    marketingOptInLevel: "CONFIRMED_OPT_IN",
    consentUpdatedAt: "2024-05-01T00:00:00Z",
  });
  assert.deepEqual(smsConsentInput(cust().defaultPhoneNumber), {
    marketingState: "UNSUBSCRIBED",
    marketingOptInLevel: "SINGLE_OPT_IN",
    consentUpdatedAt: "2024-06-01T00:00:00Z",
  });
});

test("pending, never-subscribed and invalid are not copied (no confirmation emails)", () => {
  for (const s of ["PENDING", "NOT_SUBSCRIBED", "INVALID", undefined]) {
    assert.equal(emailConsentInput({ marketingState: s }), null);
  }
  for (const s of ["PENDING", "NEVER_SUBSCRIBED", "REDACTED"]) {
    assert.equal(smsConsentInput({ smsMarketingConsent: { state: s } }), null);
  }
});

test("create input: tag, locale, tax exemptions, metafields, consent", () => {
  const mf = [{ namespace: "c", key: "k", value: "v", type: "single_line_text_field" }];
  const input = customerCreateFields(cust(), mf, "zss-customer-5");
  assert.deepEqual(input.tags, ["vip", "zss-customer-5"]);
  assert.equal(input.locale, "de");
  assert.equal(input.taxExempt, true);
  assert.deepEqual(input.taxExemptions, ["EU_REVERSE_CHARGE_EXEMPTION_RULE"]);
  assert.deepEqual(input.metafields, mf);
  assert.equal(input.emailMarketingConsent.marketingState, "SUBSCRIBED");
  assert.equal(input.smsMarketingConsent.marketingState, "UNSUBSCRIBED");
});

test("no consent without the address it is about", () => {
  const input = customerCreateFields(cust({ email: null, phone: null, defaultPhoneNumber: null, defaultEmailAddress: { marketingState: "SUBSCRIBED" } }));
  assert.equal(input.emailMarketingConsent, undefined);
  assert.equal(input.smsMarketingConsent, undefined);
});

test("update input: no consent, tags or contact changes", () => {
  const input = customerUpdateFields(cust({ taxExempt: false, taxExemptions: [] }), "gid://shopify/Customer/9");
  assert.equal(input.id, "gid://shopify/Customer/9");
  assert.equal(input.taxExempt, false);
  for (const k of ["emailMarketingConsent", "smsMarketingConsent", "tags", "email", "phone", "addresses"]) {
    assert.equal(k in input, false, k);
  }
});

test("sync only carries opt-outs across", () => {
  const src = cust({
    defaultEmailAddress: { emailAddress: "a", marketingState: "UNSUBSCRIBED" },
    defaultPhoneNumber: { phoneNumber: "1", smsMarketingConsent: { state: "SUBSCRIBED" } },
  });
  const tgt = {
    defaultEmailAddress: { marketingState: "SUBSCRIBED" },
    defaultPhoneNumber: { smsMarketingConsent: { state: "NEVER_SUBSCRIBED" } },
  };
  const out = consentOptOuts(src, tgt);
  assert.deepEqual(out, { email: { marketingState: "UNSUBSCRIBED" } });
  assert.deepEqual(consentOptOuts(cust(), { defaultEmailAddress: { marketingState: "NOT_SUBSCRIBED" } }), {});
});
