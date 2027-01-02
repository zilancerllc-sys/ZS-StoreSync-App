// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — lifecycle email
//
//    install        → welcome
//    install + 2d   → feedback nudge
//    uninstall + 2-24h → one question: why did you remove it? (once)
//    then           → an occasional product update
//
//  Consent, because this is the part with rules attached:
//
//  Shopify's Partner Program Agreement 2.1.2 — "Unless Partner has secured the
//  consent of the applicable Merchant […] Partner will not email any Merchant
//  […] whose email address they have received via Shopify." The welcome mail is
//  part of onboarding the service a merchant just installed and goes out
//  regardless; everything after it is gated on optedIn, and every send carries
//  a working unsubscribe link.
//
//  optedIn DEFAULTS TO TRUE. That is an opt-out model: fine under CAN-SPAM, but
//  GDPR does not accept a pre-ticked box as consent, so an EU or UK merchant
//  has technically not consented until they tick it themselves. To switch to
//  opt-in, change `optedIn` to default false in schema.prisma and drop the
//  `defaultChecked` on the Settings checkbox — nothing else needs to move.
// ═════════════════════════════════════════════════════════════════════════════
import { randomBytes } from "node:crypto";
import db from "./db.server";
import { RECOMMENDED_APPS } from "./recommended-apps";
import {
  sendWelcomeEmail,
  sendFeedbackEmail,
  sendReviewRequestEmail,
  sendUninstallAskEmail,
  sendSetupOfferEmail,
} from "./notify.server";
import { logAppEvent } from "./lib/app-events.server";
import { isOwnerShop } from "./lib/owner.server";
import { isNoEmail } from "./lib/no-email";
import { finishedRunWhere, twoDayEmailKind } from "./lib/setup-help";

// ╔═══════════════════════════════════════════════════════════════════════════╗
// ║  COPY — the only part that differs per app. Everything else in this file  ║
// ║  and all of notify.server.js is shared verbatim across the studio's apps. ║
// ╚═══════════════════════════════════════════════════════════════════════════╝
const COPY = {
  // One sentence: what this app does for the merchant. Follows "Thanks for
  // installing on <store>."
  welcomeBlurb:
    "ZS Store Sync & Backup copies products, collections, pages, files, blogs, menus, " +
    "discounts and more from one Shopify store into another — no spreadsheets, " +
    "no developer. Paid plans also back up your products every day, with one-click restore.",

  // Numbered getting-started steps. Leave empty to omit the box entirely.
  welcomeSteps: [
    "Tell us which store you're copying from",
    "Install ZS Store Sync & Backup there too",
    "Paste that store's connection code",
  ],

  // Where the welcome button goes, relative to SHOPIFY_APP_URL.
  welcomeCta: { path: "/app/start", label: "Set up your first migration" },

  welcomeSubject: "Welcome to ZS Store Sync & Backup: we'll help you run your first migration, free",

  // The free setup card in the welcome: a new store gets one email, not two.
  welcomeOffer: {
    kicker: "Free setup",
    title: "Moving stores? We'll run your first migration with you",
    text: "Tell us which store you are copying from and what you want to move. We'll check the plan with you, connect both stores and run the first copy, at no cost.",
    steps: [
      { title: "Reply to us", text: "The source store, the new store, and what to move: products, pages, menus…" },
      { title: "We run it", text: "We connect both stores and copy everything over, skipping anything already there." },
      { title: "You check it", text: "Look over the new store and tell us if anything needs another pass." },
    ],
    ctaLabel: "Help me migrate, free",
    replyBody: "Hi! Please help me run my first ZS Store Sync & Backup migration.\n\nCopy from (store):\nCopy to (store):\nWhat to move:\n\n",
    note:
      "Or WhatsApp us on +8801408270201. We work through a standard Shopify collaborator " +
      "request: you approve it, never share a password, and can remove it any time.",
  },

  // Optional line under the button.
  welcomeClosing:
    "Re-run a migration whenever you like — anything that already exists is " +
    "skipped, so nothing gets duplicated.",

  // Optional welcome extras. Leave any of these empty to drop that block.
  welcomeChips: [
    "Products", "Collections", "Pages", "Blog posts", "Files", "Menus",
    "Redirects", "Discounts", "Metafields", "Metaobjects", "Orders", "Customers",
  ],
  welcomeHighlights: [
    {
      title: "Nothing gets duplicated",
      text: "Items already in this store are skipped — matched by SKU, handle or email — so you can re-run safely.",
    },
    {
      title: "Preview before you run",
      text: "Compare what each store has, side by side, without changing anything.",
    },
    {
      title: "Keep stores in sync",
      text: "Pull only what's new later, or schedule it weekly, daily or every 6 hours on paid plans.",
    },
  ],
  welcomeHelpLinks: [
    { label: "Watch the 5-minute walkthrough", url: "https://www.youtube.com/watch?v=9S7bM81PSZo" },
    { label: "Read the docs", url: "https://zs-storesync.zilancer.com/documentation" },
  ],

  // Completes "we'd love to hear how your ___ went" in the feedback email.
  feedbackExperience: "migration experience",

};

// Everything sendWelcomeEmail takes from COPY, in one place for both callers.
const WELCOME_CONTENT = {
  blurb: COPY.welcomeBlurb,
  steps: COPY.welcomeSteps,
  cta: COPY.welcomeCta,
  closing: COPY.welcomeClosing,
  subject: COPY.welcomeSubject,
  offer: COPY.welcomeOffer,
  chips: COPY.welcomeChips,
  highlights: COPY.welcomeHighlights,
  helpLinks: COPY.welcomeHelpLinks,
};

const FEEDBACK_DELAY_MS = 2 * 24 * 60 * 60 * 1000;

// The "why did you remove it?" question: 2 to 24 hours after the uninstall.
const UNINSTALL_ASK_MIN_MS = 2 * 60 * 60 * 1000;
const UNINSTALL_ASK_MAX_MS = 24 * 60 * 60 * 1000;

// A week between product updates was the original plan. Fortnightly is the
// setting here because a weekly promo to a list this size buys unsubscribes and
// spam reports, and a poor sender reputation would start costing delivery of
// the sync notifications too — mail merchants actually asked for.

const Q_SHOP_EMAIL = `#graphql
  { shop { email } }`;

// Three apps is enough to be useful in an email; the full six is a wall.
function pickApps(offset = 0, count = 3) {
  const list = RECOMMENDED_APPS;
  return Array.from(
    { length: Math.min(count, list.length) },
    (_, i) => list[(offset + i) % list.length],
  );
}

// ─── Install ─────────────────────────────────────────────────────────────────
// In-app chat hello and the team's alert; not awaited, never throws.
function greetInChat(args) {
  void import("./lib/chat-identity.server").then((m) => m.sayHelloOnInstall(args)).catch(() => {});
}

// Called from the afterAuth hook. Must never throw: a failure here cannot be
// allowed to break the merchant's install.
export async function onAppInstalled({ shop, admin }) {
  try {
    // a redact still waiting belongs to the install before this one
    await db.pendingRedact.deleteMany({ where: { shop } });
  } catch (e) {
    console.error("[lifecycle] pending redact:", e?.message || e);
  }
  try {
    let email = null;
    try {
      const res = await admin.graphql(Q_SHOP_EMAIL);
      email = (await res.json())?.data?.shop?.email || null;
    } catch {
      // No address means no lifecycle mail; the app itself works fine.
    }

    const now = new Date();
    const existing = await db.merchantContact.findUnique({ where: { shop } });

    // A reinstall shouldn't restart the whole sequence, and shouldn't quietly
    // re-subscribe someone who unsubscribed. Only clear the uninstall marker.
    if (existing) {
      // Back after an uninstall (before the 48h redact): a fresh install for the
      // owner dashboard. An ordinary re-auth of an installed store is not.
      if (existing.uninstalledAt) {
        logAppEvent(shop, "install", "reinstall");
        greetInChat({ admin, shop, email, kind: "reinstall" });
      }
      await db.merchantContact.update({
        where: { shop },
        data: {
          uninstalledAt: null,
          ...(email ? { email } : {}),
        },
      });

      // A row can exist without a welcome ever going out — the address wasn't
      // readable at install time. Send it on the next visit rather than
      // leaving that merchant permanently un-greeted.
      if (!existing.welcomeSentAt && email && existing.optedIn) {
        // Claim first (welcomeSentAt null → now) so two afterAuth runs at the
        // same time can't both send; released again if the send fails.
        const claimedAt = new Date();
        const claimed = await db.merchantContact.updateMany({
          where: { shop, welcomeSentAt: null },
          data: { welcomeSentAt: claimedAt },
        });
        if (claimed.count !== 1) return { welcomed: false, reason: "welcome already being sent" };
        const late = await sendWelcomeEmail({
          to: email,
          shop,
          token: existing.unsubscribeToken,
          apps: pickApps(0),
          ...WELCOME_CONTENT,
        }).catch(() => false);
        if (!late) {
          await db.merchantContact
            .updateMany({ where: { shop, welcomeSentAt: claimedAt }, data: { welcomeSentAt: null } })
            .catch(() => {});
        }
        return { welcomed: late, reason: "welcome was still outstanding" };
      }
      return { welcomed: false, reason: "already known" };
    }

    const contact = await db.merchantContact.create({
      data: {
        shop,
        email,
        unsubscribeToken: randomBytes(24).toString("base64url"),
        installedAt: now,
        feedbackDueAt: new Date(now.getTime() + FEEDBACK_DELAY_MS),
        nextPromoAt: null,
      },
    });
    logAppEvent(shop, "install");
    greetInChat({ admin, shop, email });

    if (!email) return { welcomed: false, reason: "no email available" };

    const sent = await sendWelcomeEmail({
      to: email,
      shop,
      token: contact.unsubscribeToken,
      apps: pickApps(0),
      ...WELCOME_CONTENT,
    });
    if (sent) {
      await db.merchantContact.update({
        where: { shop },
        data: { welcomeSentAt: new Date() },
      });
    }
    return { welcomed: sent };
  } catch (err) {
    console.error("[lifecycle] install hook failed:", err);
    return { welcomed: false, reason: "error" };
  }
}

// ─── Uninstall ───────────────────────────────────────────────────────────────
export async function onAppUninstalled(shop) {
  // this uninstall gets its own redact in 48 hours; an older one is over
  await db.pendingRedact.deleteMany({ where: { shop } }).catch(() => {});
  // Once per uninstall, however often Shopify retries the webhook: only the
  // call that flips an installed contact logs it. A store with no contact row
  // logs unless its last event already was one.
  try {
    const flipped = await db.merchantContact.count({ where: { shop, uninstalledAt: null } });
    const known = flipped ? 1 : await db.merchantContact.count({ where: { shop } });
    if (flipped) logAppEvent(shop, "uninstall");
    else if (!known) {
      const last = await db.appEvent.findFirst({ where: { shop }, orderBy: { createdAt: "desc" } });
      if (!last || last.type !== "uninstall") logAppEvent(shop, "uninstall");
    }
  } catch (e) {
    console.error("[lifecycle] uninstall event failed:", e?.message || e);
  }
  await db.merchantContact
    .updateMany({
      where: { shop },
      // Clearing the due dates is what actually stops the sequence; the
      // timestamp is just so we know why.
      data: { uninstalledAt: new Date(), feedbackDueAt: null, nextPromoAt: null },
    })
    .catch(() => {});
}

// ─── Unsubscribe ─────────────────────────────────────────────────────────────
// By token, so the link works from an inbox with no session. Returns the shop
// on success so the page can confirm which store it applied to.
// Look-up only. The unsubscribe page renders from this on GET and changes
// nothing: mail scanners (Outlook Safe Links, Gmail's link checks) open every
// link in a message, and unsubscribing on GET opted merchants out unasked.
export async function contactByToken(token) {
  if (!token) return null;
  const contact = await db.merchantContact.findUnique({
    where: { unsubscribeToken: String(token) },
    select: { shop: true, optedIn: true },
  });
  return contact || null;
}

export async function unsubscribeByToken(token) {
  if (!token) return null;
  const contact = await db.merchantContact.findUnique({
    where: { unsubscribeToken: String(token) },
  });
  if (!contact) return null;
  await db.merchantContact.update({
    where: { id: contact.id },
    data: {
      optedIn: false,
      unsubscribedAt: new Date(),
      feedbackDueAt: null,
      nextPromoAt: null,
    },
  });
  return contact.shop;
}

// ─── Settings toggle ─────────────────────────────────────────────────────────
export async function setEmailPreference(shop, optedIn, email = null) {
  const now = new Date();
  let contact = await db.merchantContact.findUnique({ where: { shop } });

  // Stores that installed before lifecycle mail existed have no row, so the
  // checkbox would have saved nothing. Creating it here is also the only
  // consent-clean way to reach them: they are opting in themselves, on a
  // screen they navigated to, which is exactly what 2.1.2 asks for. No welcome
  // mail is sent — they installed long ago.
  if (!contact) {
    contact = await db.merchantContact.create({
      data: {
        shop,
        email,
        unsubscribeToken: randomBytes(24).toString("base64url"),
        // Not a new install: skip the feedback nudge, it would be odd months
        // after the fact.
        feedbackSentAt: now,
        welcomeSentAt: now,
      },
    });
  }

  return db.merchantContact.update({
    where: { shop },
    data: optedIn
      ? {
          optedIn: true,
          unsubscribedAt: null,
          nextPromoAt: null,
          feedbackDueAt: contact.feedbackSentAt
            ? null
            : new Date(contact.installedAt.getTime() + FEEDBACK_DELAY_MS),
        }
      : {
          optedIn: false,
          unsubscribedAt: now,
          feedbackDueAt: null,
          nextPromoAt: null,
        },
  });
}

export async function getEmailPreference(shop) {
  const c = await db.merchantContact.findUnique({ where: { shop } });
  return c ? { optedIn: c.optedIn, email: c.email } : null;
}

// ─── Due work ────────────────────────────────────────────────────────────────
// Same claim discipline as SyncSchedule: clear or move the due timestamp in the
// same UPDATE that checks it, so two machines ticking together cannot both send.
export async function runDueLifecycleEmails(now = new Date()) {
  const results = [];

  // ── Feedback nudges ──
  const dueFeedback = await db.merchantContact.findMany({
    where: {
      optedIn: true,
      uninstalledAt: null,
      feedbackSentAt: null,
      feedbackDueAt: { lte: now },
      email: { not: null },
    },
    take: 25,
  });

  for (const c of dueFeedback) {
    const claimed = await db.merchantContact.updateMany({
      where: { id: c.id, feedbackSentAt: null, feedbackDueAt: { lte: now } },
      data: { feedbackSentAt: now, feedbackDueAt: null },
    });
    if (claimed.count !== 1) continue;

    // Nothing copied yet: "how did your migration go?" would ask about a
    // migration that never happened. The free-setup offer goes instead.
    let kind = "feedback";
    try {
      const [finishedRuns, pulls, owns] = await Promise.all([
        db.migrationJob.count({ where: finishedRunWhere(c.shop) }),
        db.storeConnection.count({ where: { sourceShop: c.shop } }),
        db.storeConnection.count({ where: { ownerShop: c.shop } }),
      ]);
      kind = twoDayEmailKind({ finishedRuns, isSourceOnly: pulls > 0 && owns === 0 });
    } catch (e) {
      console.error("[lifecycle] two-day check failed:", e?.message || e);
    }
    if (kind === "none") continue;
    if (kind === "setup") {
      const r = await offerSetupByHand(c.shop).catch(() => ({ ok: false }));
      results.push({ shop: c.shop, kind: "setup-offer", sent: !!r.ok });
      continue;
    }

    const sent = await sendFeedbackEmail({
      to: c.email, shop: c.shop,
      token: c.unsubscribeToken,
      experience: COPY.feedbackExperience,
    }).catch(() => false);
    results.push({ shop: c.shop, kind: "feedback", sent });
  }

  // ── Uninstalled: one question, a few hours later ──
  // Between 2 and 24 hours after the uninstall: late enough not to land while
  // they are still in the admin, and well before shop/redact deletes the
  // contact 48 hours on. Once per shop, ever: the claim sets uninstallAskSentAt
  // before the send. A reinstall clears uninstalledAt, so it drops out.
  const leftCandidates = await db.merchantContact.findMany({
    where: {
      optedIn: true,
      unsubscribedAt: null,
      uninstallAskSentAt: null,
      email: { not: null },
      uninstalledAt: {
        gte: new Date(now.getTime() - UNINSTALL_ASK_MAX_MS),
        lte: new Date(now.getTime() - UNINSTALL_ASK_MIN_MS),
      },
    },
    take: 25,
  });
  for (const c of leftCandidates) {
    if (isOwnerShop(c.shop) || isNoEmail({ shop: c.shop, email: c.email })) continue;
    const claimed = await db.merchantContact.updateMany({
      where: { id: c.id, uninstallAskSentAt: null, uninstalledAt: { not: null } },
      data: { uninstallAskSentAt: now },
    });
    if (claimed.count !== 1) continue;
    const sent = await sendUninstallAskEmail({ to: c.email, shop: c.shop, token: c.unsubscribeToken }).catch(() => false);
    if (sent) logAppEvent(c.shop, "uninstall_ask");
    results.push({ shop: c.shop, kind: "uninstall-ask", sent });
  }

  return results;
}

// ─── Review request from the owner dashboard ─────────────────────────────────
// The owner presses the button; this only refuses what must never be mailed: a
// store that left, unsubscribed, or has no address. Returns { ok, reason }.
const REVIEW_ASK_GAP_MS = 10 * 60 * 1000;

export async function requestReview(shop) {
  const c = await db.merchantContact.findUnique({ where: { shop } });
  if (!c || !c.email) return { ok: false, reason: "no email address on file" };
  if (isNoEmail({ shop, email: c.email })) return { ok: false, reason: "the store is on the owner's no-email list" };
  if (c.uninstalledAt) return { ok: false, reason: "the store has uninstalled" };
  if (!c.optedIn || c.unsubscribedAt) return { ok: false, reason: "the store unsubscribed from email" };
  // Asked only after the app did its job for the store (lib/setup-help.js).
  const finished = await db.migrationJob.count({ where: finishedRunWhere(shop) });
  if (!finished) return { ok: false, reason: "the store has not finished a migration or sync yet, so there is nothing to review" };
  // Claimed before sending, so a double click or a second tab within a few
  // minutes finds it taken and doesn't mail the merchant twice; the previous
  // value comes back if the send fails.
  const claimedAt = new Date();
  const claimed = await db.merchantContact.updateMany({
    where: {
      shop,
      OR: [
        { reviewAskSentAt: null },
        { reviewAskSentAt: { lt: new Date(claimedAt.getTime() - REVIEW_ASK_GAP_MS) } },
      ],
    },
    data: { reviewAskSentAt: claimedAt },
  });
  if (claimed.count !== 1) {
    return { ok: false, reason: "a review request was just sent to this store, wait a few minutes" };
  }
  const sent = await sendReviewRequestEmail({ to: c.email, shop: c.shop, token: c.unsubscribeToken }).catch(() => false);
  if (!sent) {
    await db.merchantContact
      .updateMany({ where: { shop, reviewAskSentAt: claimedAt }, data: { reviewAskSentAt: c.reviewAskSentAt ?? null } })
      .catch(() => {});
    return { ok: false, reason: "the email could not be sent" };
  }
  logAppEvent(shop, "review_request");
  return { ok: true };
}

// ─── Free setup offer from the owner dashboard ───────────────────────────────
// One per store per 14 days. The AppEvent log is the record (it outlives the
// contact row and needs no column). Which letter goes out follows the same
// facts as the dashboard's stage: nothing connected / connected but nothing
// copied / data already copied ("more"). Returns { ok, kind } or { ok, reason }.
const SETUP_OFFER_GAP_MS = 14 * 24 * 60 * 60 * 1000;

export async function offerSetupByHand(shop) {
  const c = await db.merchantContact.findUnique({ where: { shop } });
  if (!c || !c.email) return { ok: false, reason: "no email address on file" };
  if (isNoEmail({ shop, email: c.email })) return { ok: false, reason: "the store is on the owner's no-email list" };
  if (c.uninstalledAt) return { ok: false, reason: "the store has uninstalled" };
  if (!c.optedIn || c.unsubscribedAt) return { ok: false, reason: "the store unsubscribed from email" };
  if (isOwnerShop(shop)) return { ok: false, reason: "this is one of our own stores" };
  const last = await db.appEvent.findFirst({
    where: { shop, type: "setup_offer" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (last && Date.now() - last.createdAt.getTime() < SETUP_OFFER_GAP_MS) {
    return { ok: false, reason: `an offer already went out on ${last.createdAt.toISOString().slice(0, 10)}` };
  }
  // Claimed before sending (the event row), so a second click or tab sees it
  // and does not send a second offer; removed again if the send fails.
  const claim = await db.appEvent.create({ data: { shop, type: "setup_offer" } });
  const others = await db.appEvent.count({
    where: { shop, type: "setup_offer", id: { not: claim.id }, createdAt: { gte: new Date(Date.now() - SETUP_OFFER_GAP_MS) } },
  });
  if (others) {
    await db.appEvent.delete({ where: { id: claim.id } }).catch(() => {});
    return { ok: false, reason: "an offer is already being sent" };
  }
  let kind;
  try {
    const [conns, done, schedules] = await Promise.all([
      db.storeConnection.count({ where: { ownerShop: shop } }),
      db.migrationJob.count({ where: { shop, status: { in: ["completed", "partial"] } } }),
      db.syncSchedule.count({ where: { ownerShop: shop, enabled: true } }),
    ]);
    kind = done > 0 || schedules > 0 ? "more" : conns > 0 ? "connected" : "start";
  } catch (e) {
    console.error("[lifecycle] setup check failed:", e?.message || e);
    await db.appEvent.delete({ where: { id: claim.id } }).catch(() => {});
    return { ok: false, reason: "the store's setup could not be checked, try again" };
  }
  const apiKey = process.env.SHOPIFY_API_KEY || "";
  const link = apiKey && kind !== "more"
    ? `https://${shop}/admin/apps/${apiKey}${kind === "connected" ? "/app/migrate" : "/app/start"}`
    : "";
  const sent = await sendSetupOfferEmail({ to: c.email, shop, token: c.unsubscribeToken, kind, link }).catch(() => false);
  if (!sent) {
    await db.appEvent.delete({ where: { id: claim.id } }).catch(() => {});
    return { ok: false, reason: "the email could not be sent" };
  }
  await db.appEvent.update({ where: { id: claim.id }, data: { detail: kind } }).catch(() => {});
  return { ok: true, kind };
}
