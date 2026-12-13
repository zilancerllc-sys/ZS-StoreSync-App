// app/lib/gift-card-note.js
// The note a copied gift card gets (migrator.server.js gift cards). The
// marker [zss-gc-<source id>] tells a later run the card was already copied,
// so it comes first: a long source note is cut at Shopify's 5,000 characters
// after it, never through it. Cards copied before carry the marker after the
// note; GC_MARK finds it anywhere.

export const GC_MARK = /\[zss-gc-(\d+)\]/;
export const GIFT_CARD_NOTE_MAX = 5000;

export function giftCardNote(sourceId, lastCharacters, sourceNote) {
  const head = `[zss-gc-${sourceId}] Copied by ZS StoreSync from gift card …${lastCharacters ?? ""}`;
  const note = String(sourceNote ?? "").trim();
  return (note ? `${head} — ${note}` : head).slice(0, GIFT_CARD_NOTE_MAX);
}

// The source card id a note marks as copied, or null.
export function giftCardMark(note) {
  const m = GC_MARK.exec(String(note ?? ""));
  return m ? m[1] : null;
}
