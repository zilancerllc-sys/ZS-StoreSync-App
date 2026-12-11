// How a variant sells, copied as-is from the source variant: tax, oversell
// policy, stock tracking, shipping, customs data and cost. Without these a
// service or digital product lands tracked at 0 stock and physical, so the
// storefront shows it sold out.
export function variantSellingFields(v) {
  const variant = {};
  if (typeof v?.taxable === "boolean") variant.taxable = v.taxable;
  if (v?.inventoryPolicy) variant.inventoryPolicy = v.inventoryPolicy;
  const item = v?.inventoryItem || {};
  const inventoryItem = {};
  if (typeof item.tracked === "boolean") inventoryItem.tracked = item.tracked;
  if (typeof item.requiresShipping === "boolean") inventoryItem.requiresShipping = item.requiresShipping;
  if (item.countryCodeOfOrigin) inventoryItem.countryCodeOfOrigin = item.countryCodeOfOrigin;
  if (item.harmonizedSystemCode) inventoryItem.harmonizedSystemCode = item.harmonizedSystemCode;
  if (item.unitCost?.amount != null) inventoryItem.cost = item.unitCost.amount;
  return { variant, inventoryItem };
}
