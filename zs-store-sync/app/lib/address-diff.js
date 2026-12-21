// Customer addresses: CustomerInput has no `addresses` field (API 2026-10),
// so addresses are added one by one with customerAddressCreate. A sync adds
// the source addresses this customer doesn't have yet, compared on street
// (both lines, so two flats in one building stay apart), city, postcode and
// country (case, spacing and punctuation ignored).

const norm = (v) => String(v ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function addressKey(a) {
  if (!a) return "";
  const country = a.countryCode ?? a.countryCodeV2 ?? "";
  return [a.address1, a.address2, a.city, a.zip, country].map(norm).join("|");
}

// an address with nothing to place it by is not worth sending
export function addressIsEmpty(a) {
  return !a || addressKey(a).replace(/\|/g, "") === "";
}

// source addresses (MailingAddressInput shape) the target list lacks, each once
export function missingAddresses(sourceList, targetList) {
  const have = new Set((targetList || []).map(addressKey));
  const out = [];
  for (const a of sourceList || []) {
    if (addressIsEmpty(a)) continue;
    const k = addressKey(a);
    if (have.has(k)) continue;
    have.add(k);
    out.push(a);
  }
  return out;
}

// which of `list` should be the default: the one matching the source's
// default address, else the first → index (or -1 for an empty list)
export function defaultAddressIndex(list, sourceDefault) {
  if (!list?.length) return -1;
  if (sourceDefault) {
    const k = addressKey(sourceDefault);
    const i = list.findIndex((a) => addressKey(a) === k);
    if (i >= 0) return i;
  }
  return 0;
}
