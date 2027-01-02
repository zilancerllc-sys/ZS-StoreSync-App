// What Shopify doesn't let any app copy between stores, with the admin page on
// the target store where the merchant sets it up. Client-safe (the Manual
// steps page renders it). Texts are English keys for t().

export function storeHandle(shopDomain) {
  return String(shopDomain || "").replace(/\.myshopify\.com$/i, "");
}

export function adminUrl(shopDomain, path) {
  return `https://admin.shopify.com/store/${encodeURIComponent(storeHandle(shopDomain))}/${path}`;
}

// id: stable key for the "done" ticks; path: admin page on the target store.
export const MANUAL_STEPS = [
  {
    id: "details",
    title: "Store details, currency and time zone",
    why: "Store name, contact email, address, store currency, time zone, unit system and order ID format are store settings with no app access. Set the currency before you copy prices or gift cards.",
    path: "settings/general",
  },
  {
    id: "payments",
    title: "Payments",
    why: "Payment providers, Shopify Payments, PayPal and manual payment methods need the store owner's own accounts and identity checks.",
    path: "settings/payments",
  },
  {
    id: "checkout",
    title: "Checkout settings",
    why: "Customer contact method, required fields, tipping, order status page scripts and checkout branding can only be set in the admin (or with the checkout editor).",
    path: "settings/checkout",
  },
  {
    id: "notifications",
    title: "Notification email templates",
    why: "Apps can't read or write order confirmation, shipping and other notification templates. Copy any custom template code by hand. (Their translations are copied when the text is the same on both stores.)",
    path: "settings/notifications",
  },
  {
    id: "taxes",
    title: "Taxes and duties",
    why: "Tax registrations, regional tax settings, tax overrides and duties are not available to apps.",
    path: "settings/taxes",
  },
  {
    id: "shipping-extra",
    title: "Local delivery, packages and shipping labels",
    why: "Shipping profiles, zones and rates are copied by Shipping. Local delivery areas, saved packages, carrier accounts and label settings are not open to apps.",
    path: "settings/shipping",
  },
  {
    id: "domains",
    title: "Domains",
    why: "A domain can only be connected to one store, by its owner. Market subfolders are copied; market domains are not.",
    path: "settings/domains",
  },
  {
    id: "apps",
    title: "Installed apps",
    why: "Each app is installed by the merchant and keeps its own data. Install the same apps here, then use each app's own export / import for its data (reviews, subscriptions contracts, loyalty points, bundles...).",
    path: "settings/apps",
  },
  {
    id: "staff",
    title: "Staff accounts and permissions",
    why: "Staff are invited by the store owner and must accept by email.",
    path: "settings/users",
  },
  {
    id: "languages",
    title: "Publish languages",
    why: "Translations add missing languages to this store unpublished. Publish each language when it is ready.",
    path: "settings/languages",
  },
  {
    id: "customer-accounts",
    title: "Customer accounts and privacy",
    why: "Customer account version, sign-in options, cookie banner and data sale opt-out settings are admin-only.",
    path: "settings/customer_accounts",
  },
  {
    id: "brand",
    title: "Brand assets and sales channels",
    why: "Logo, colours and social links under Brand, and channels like Facebook, Google or POS, are connected by the merchant.",
    path: "settings/branding",
  },
  {
    id: "theme",
    title: "Theme",
    why: "Download the theme from the old store and upload it here. The Copy your theme guide shows each step.",
    path: "themes",
    appPath: "/app/theme-guide",
  },
  {
    id: "draft-catalogs",
    title: "Catalogs left as drafts",
    why: "A market or B2B catalog whose prices or product list couldn't be copied in full is left as a draft, so nobody sees wrong prices or products. Open it, check its products and prices, then set it to Active.",
    path: "catalogs",
  },
  {
    id: "text-images",
    title: "Images inside descriptions, pages and posts",
    why: "Product photos, and images inside product and collection descriptions, pages and blog posts, are copied. Texts copied before January 2027, and images in metafields or theme sections, can still load from the old store's file address and may stop working when that store is closed. Before you close it, run Sync Changes once for the older texts, and look at the rest.",
    path: "content/files",
  },
  {
    id: "history",
    title: "Tracking numbers and refund details on old orders",
    why: "Orders are copied as fulfilled, with their items, customer, taxes, shipping, discounts, payments and refunds. No emails are sent and stock is not changed. Tracking numbers and which items were refunded stay on the original store.",
    path: "orders",
  },
  {
    id: "app-discounts",
    title: "Discounts made by other apps",
    why: "Discounts created by an app (Shopify Functions, such as bundle, volume or tiered discount apps) belong to that app and are skipped. Install the same app on this store and set them up there. Code, automatic, free-shipping and Buy X Get Y discounts are copied by Discounts.",
    path: "discounts",
  },
  {
    id: "order-timeline",
    title: "Order timeline comments and fraud analysis",
    why: "Staff comments on an order's timeline and Shopify's fraud risk analysis can't be written by apps. They stay on the original store.",
    path: "orders",
  },
  {
    id: "gift-card-codes",
    title: "New gift card codes",
    why: "Gift cards are copied with their balance, but Shopify gives each copy a new code. Send customers their new codes, and deactivate the old cards on the source store.",
    path: "gift_cards",
  },
  {
    id: "customer-passwords",
    title: "Customer passwords",
    why: "Passwords can't be read or copied. With classic customer accounts, send each customer an account invite to set a new password; new customer accounts sign in with a one-time email code.",
    path: "customers",
  },
  {
    id: "discount-usage",
    title: "Discount usage counts",
    why: "Copied discount codes start at zero uses here, so usage limits count again from the start.",
    path: "discounts",
  },
  {
    id: "abandoned-checkouts",
    title: "Abandoned checkouts",
    why: "Abandoned checkouts belong to the store where they were started and can't be created by apps.",
    path: "checkouts",
  },
  {
    id: "article-comments",
    title: "Blog comments",
    why: "Apps can't create blog comments, so comments stay on the original store.",
    path: "content/articles",
  },
  {
    id: "flow",
    title: "Shopify Flow workflows",
    why: "Export each workflow from Shopify Flow on the source store and import the file here.",
    path: "apps/flow",
  },
  {
    id: "search-discovery",
    title: "Search & Discovery filters and recommendations",
    why: "Filters, synonyms, boosts and product recommendations in the Search & Discovery app are not open to other apps. Set them again in that app here.",
    path: "apps/search-and-discovery",
  },
  {
    id: "purchase-orders",
    title: "Purchase orders",
    why: "Purchase orders are not open to apps. Create open ones again here.",
    path: "purchase_orders",
  },
  {
    id: "pos",
    title: "Point of Sale settings",
    why: "POS staff, devices, receipts and checkout settings are set up in the Point of Sale app.",
    path: "apps/point-of-sale-channel",
  },
  {
    id: "analytics",
    title: "Reports and analytics history",
    why: "Sessions, traffic, custom reports and analytics history are recorded per store and can't be moved. Export what you need from the source store.",
    path: "analytics",
  },
  {
    id: "shopify-email",
    title: "Shopify Email campaigns",
    why: "Campaigns, templates and automations in Shopify Email are not open to apps. Create them again here; customers' email consent is copied.",
    path: "marketing",
  },
  {
    id: "inbox",
    title: "Inbox chats",
    why: "Customer chats in Shopify Inbox stay on the original store.",
    path: "apps/inbox",
  },
];
