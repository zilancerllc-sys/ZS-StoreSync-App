// Automatic discounts have no code to find them by, so a copy is matched by
// title — but only against the titles this store had BEFORE the run. Two
// source discounts may share a title; the second must not be dropped just
// because the first was created a moment ago.
//   preexisting: Set of titles read from the target before the run, or null
//                when that list couldn't be read
// → "skip" (already here), "create", or "unknown" (can't tell: don't create,
//   or every re-run would make another copy)
export function automaticDiscountDecision(preexisting, title) {
  if (!preexisting) return "unknown";
  return preexisting.has(title) ? "skip" : "create";
}
