// Sales channels only: market and B2B catalog publications are not channels
// (unpublishing from them would take products out of a market or a company's
// catalog), so channel mirroring never touches them.
const CATALOG_PUBLICATIONS = new Set(["MarketCatalog", "CompanyLocationCatalog"]);
export function isSalesChannelPublication(pub) {
  if (!pub?.id) return false;
  return !CATALOG_PUBLICATIONS.has(pub.catalog?.__typename);
}
