// app/lib/customer-input.js
// Customer fields and marketing consent for the customers step
// (migrator.server.js). Pure, so it can be tested.
//
// Consent is copied as the customer gave it, with one rule that protects the
// customer: a copy is never created as "pending" (Shopify could send a
// confirmation email) and a sync never subscribes anyone. A sync only carries
// an unsubscribe across, so an opt-out on the source store is respected here.

// source CustomerEmailAddress → CustomerEmailMarketingConsentInput | null
export function emailConsentInput(addr) {
  const state = addr?.marketingState;
  if (state !== "SUBSCRIBED" && state !== "UNSUBSCRIBED") return null;
  const out = { marketingState: state };
  if (addr.marketingOptInLevel) out.marketingOptInLevel = addr.marketingOptInLevel;
  if (addr.marketingUpdatedAt) out.consentUpdatedAt = addr.marketingUpdatedAt;
  return out;
}

// source CustomerPhoneNumber → CustomerSmsMarketingConsentInput | null
export function smsConsentInput(phone) {
  const c = phone?.smsMarketingConsent;
  const state = c?.state;
  if (state !== "SUBSCRIBED" && state !== "UNSUBSCRIBED") return null;
  const out = { marketingState: state };
  if (c.optInLevel) out.marketingOptInLevel = c.optInLevel;
  if (c.updatedAt) out.consentUpdatedAt = c.updatedAt;
  return out;
}

// c: source customer node; metafields: already remapped MetafieldInput[];
// tag: the zss-customer-<id> dedupe tag → CustomerInput for customerCreate
export function customerCreateFields(c, metafields = [], tag = null) {
  const email = c.defaultEmailAddress?.emailAddress || c.email || undefined;
  const phone = c.defaultPhoneNumber?.phoneNumber || c.phone || undefined;
  const input = {
    firstName: c.firstName || undefined,
    lastName: c.lastName || undefined,
    email,
    phone,
    note: c.note || undefined,
    locale: c.locale || undefined,
    tags: [...(c.tags || []), ...(tag ? [tag] : [])],
  };
  if (c.taxExempt) input.taxExempt = true;
  if (c.taxExemptions?.length) input.taxExemptions = [...c.taxExemptions];
  if (metafields?.length) input.metafields = metafields;
  // consent needs the address / number it is about
  const ec = email ? emailConsentInput(c.defaultEmailAddress) : null;
  if (ec) input.emailMarketingConsent = ec;
  const sc = phone ? smsConsentInput(c.defaultPhoneNumber) : null;
  if (sc) input.smsMarketingConsent = sc;
  for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k];
  return input;
}

// Sync of an existing customer: CustomerInput for customerUpdate. No consent
// (Shopify takes it through its own mutations), no tags (added, never
// replaced), no addresses (the target's address book is left alone).
export function customerUpdateFields(c, id, metafields = []) {
  const all = customerCreateFields(c, metafields);
  const input = { id };
  for (const k of ["firstName", "lastName", "note", "locale", "taxExempt", "taxExemptions", "metafields"]) {
    if (all[k] !== undefined) input[k] = all[k];
  }
  if (!c.taxExempt) input.taxExempt = false;
  return input;
}

// Only opt-outs cross on a sync: { email?: input, sms?: input }
export function consentOptOuts(sourceC, targetC) {
  const out = {};
  const se = sourceC?.defaultEmailAddress?.marketingState;
  const te = targetC?.defaultEmailAddress?.marketingState;
  if (se === "UNSUBSCRIBED" && (te === "SUBSCRIBED" || te === "PENDING")) {
    out.email = emailConsentInput(sourceC.defaultEmailAddress);
  }
  const ss = sourceC?.defaultPhoneNumber?.smsMarketingConsent?.state;
  const ts = targetC?.defaultPhoneNumber?.smsMarketingConsent?.state;
  if (ss === "UNSUBSCRIBED" && (ts === "SUBSCRIBED" || ts === "PENDING")) {
    out.sms = smsConsentInput(sourceC.defaultPhoneNumber);
  }
  return out;
}
