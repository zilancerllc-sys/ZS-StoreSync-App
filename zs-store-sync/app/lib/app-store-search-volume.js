// app/lib/app-store-search-volume.js
// How often each keyword is searched on the Shopify App Store, and how often
// our ad was shown for it. Shopify publishes no search volumes, so this is read
// by hand from our own App Store ads (Partner Dashboard > App ads, last 30 days):
//   searches ~= impressions / visibility   (visibility = our share of them)
// { keyword: [searches in 30 days (estimate), our ad impressions in 30 days] }.
// Empty until the ads numbers are filled in: the rank card then shows
// "no data" / "—". Say the date below when it is refreshed.
export const VOLUME_AS_OF = null;
export const SEARCH_VOLUME = {};
