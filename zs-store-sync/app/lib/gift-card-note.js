// app/lib/gift-card-note.js
// The note a copied gift card gets (migrator.server.js gift cards). The
// marker [zss-gc-<source id>] tells a later run the card was already copied,
// so it comes first: a long source note is cut at Shopify's 5,000 characters
// after it, never through it. Cards copied by older versions carry the marker
// AFTER the note, and a card that is itself a copy (A -> B -> C) carries its
// source's marker inside the copied note too. So a note can hold several
// markers and the first one is not always this card's own: giftCardMarks
// returns every marker id and the migrator treats all of them as copied (a
// gift card id never belongs to two cards, so an extra id skips nothing real).

export const GC_MARK = /\[zss-gc-(\d+)\]/;
const GC_MARK_ALL = /\[zss-gc-(\d+)\]/g;
export const GIFT_CARD_NOTE_MAX = 5000;

export function giftCardNote(sourceId, lastCharacters, sourceNote) {
  const head = `[zss-gc-${sourceId}] Copied by ZS StoreSync from gift card …${lastCharacters ?? ""}`;
  const note = String(sourceNote ?? "").trim();
  return (note ? `${head} — ${note}` : head).slice(0, GIFT_CARD_NOTE_MAX);
}

// Every source card id a note marks, in order (empty when there is none).
export function giftCardMarks(note) {
  return [...String(note ?? "").matchAll(GC_MARK_ALL)].map((m) => m[1]);
}

// The FIRST marker id in a note, or null. Not enough to decide whether a card
// was copied (see above) — use giftCardMarks for that.
export function giftCardMark(note) {
  const m = GC_MARK.exec(String(note ?? ""));
  return m ? m[1] : null;
}

// Undo can't delete a copied gift card, only deactivate it. Its markers are
// then changed to [zss-gc-undone-<id>], which giftCardMarks doesn't match, so
// a later migrate copies the source card again instead of counting the
// deactivated copy as copied. Only Undo does this, and only after the card
// was deactivated: a copy still active (or one the merchant deactivated)
// keeps its markers and is never issued twice. → the new note, or null when
// the note holds no marker.
export function undoneGiftCardNote(note) {
  const s = String(note ?? "");
  if (!giftCardMarks(s).length) return null;
  return s.replace(GC_MARK_ALL, "[zss-gc-undone-$1]").slice(0, GIFT_CARD_NOTE_MAX);
}
