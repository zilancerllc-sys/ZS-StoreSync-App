// Which writes belong to the item a copy or sync is working on (by mutation
// name). Only these mark it as begun, so after a restart a run never takes an
// item for its own because something else was being written: images uploaded
// for the next texts, a blog, a definition, a language.
//   makes   the write that creates the item itself: sent only after looking
//           and not finding it on this store
//   writes  the other writes for it
// A mutation in neither these nor SHARED_WRITES fails a test
// (tests/qa-round14.test.mjs): decide where it belongs.
const DISCOUNTS = ["CreateCodeDiscount", "CreateAutoDiscount", "CreateCodeFreeShipping", "CreateAutoFreeShipping", "CreateCodeBxgy", "CreateAutoBxgy"];
const CATALOG = ["MorePriceListCreate", "MorePriceListDelete", "MoreFixedPrices", "MoreCatalogCreate", "MoreCatalogStatus", "MoreCatalogContext", "MorePublicationCreate", "MorePublish", "MoreCatalogDelete"];
const STOCK = ["TrackItem", "ActivateStock", "SetStock"];

export const ITEM_WRITES = {
  products: {
    makes: ["CreateProduct"],
    writes: ["UpdateProduct", "ProductOptionsCreate", "VariantsBulkCreate", "VariantsBulkUpdate", "AddMedia", "VariantAppendMedia", "Publish", "Unpublish", ...STOCK],
  },
  collections: { makes: ["CreateCollection"], writes: ["UpdateCollection", "AddProducts", "Publish", "Unpublish"] },
  pages: { makes: ["CreatePage"], writes: ["UpdatePage"] },
  blogPosts: { makes: ["CreateArticle"], writes: ["UpdateArticle"] },
  files: { makes: ["CreateFiles"], writes: [] },
  metaobjects: { makes: ["ObjCreate"], writes: ["ObjUpsert"] },
  metafields: { makes: ["MFDefCreate", "StdDefEnable"], writes: [] },
  customers: { makes: ["CustomerCreate"], writes: ["CustomerUpdate", "TagsAdd", "EmailConsent", "SmsConsent", "CustomerAddressCreate"] },
  orders: { makes: ["OrderCreate", "DraftOrderCreate"], writes: [] },
  redirects: { makes: ["CreateRedirect"], writes: ["UpdateRedirect"] },
  menus: { makes: ["CreateMenu"], writes: ["UpdateMenu"] },
  discounts: { makes: DISCOUNTS, writes: ["DiscountCodesAdd"] },
  giftCards: { makes: ["CreateGiftCard"], writes: [] },
  policies: { makes: ["UpdatePolicy"], writes: [] },
  theme: { makes: ["ThemeDuplicate", "ThemeCreate"], writes: ["ThemeFilesUpsert", "ThemeDelete"] },
  inventory: { makes: [], writes: STOCK },
  translations: { makes: ["RegisterTranslations"], writes: [] },
  locations: { makes: ["MoreLocationAdd"], writes: ["MorePickup", "MoreMetafieldsSet"] },
  shipping: { makes: ["MoreProfileCreate", "MoreProfileUpdate", "MoreMarketShippingUpdate"], writes: [] },
  markets: { makes: ["MoreMarketCreate"], writes: ["MoreMetafieldsSet", ...CATALOG] },
  b2b: {
    makes: ["MoreCompanyCreate"],
    writes: ["MoreCompanyLocationCreate", "MoreAssignContact", "MoreAssignRoles", "MoreMainContact", "MoreMetafieldsSet", ...CATALOG],
  },
  sellingPlans: { makes: ["MoreSPGCreate"], writes: ["MoreSPGAddProducts", "MoreSPGAddVariants", "MoreMetafieldsSet"] },
  // the links made when every step has run
  references: { makes: [], writes: ["PendingRefsSet", "PendingRefsMetaobject", "ObjCreate"] },
};

// Made for many items, for none, or before the item they are for.
export const SHARED_WRITES = [
  "TextImagesCreate", "CreateBlog", "UpdateBlog", "DefCreate", "DefUpdate", "SegmentCreate", "SegmentDelete",
  "EnableLocale", "StageMedia", "ShopMetafieldsSet", "MoreWebPresenceCreate", "StageThemeZip",
];

export const writeName = (query) => /^\s*(?:#graphql\s*)?mutation\s+(\w+)/.exec(String(query))?.[1] || "";

// → "makes" | "writes" | null (not this item's)
export function writeKind(type, query) {
  const of = ITEM_WRITES[type];
  const name = writeName(query);
  if (of?.makes.includes(name)) return "makes";
  return of?.writes.includes(name) ? "writes" : null;
}
