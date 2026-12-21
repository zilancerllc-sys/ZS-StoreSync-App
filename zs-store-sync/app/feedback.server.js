// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — Feedback helpers
//  Stores in-app feedback and (for written low-rating feedback) notifies the
//  team by email via the Resend HTTP API — no extra npm dependency required.
//
//  Environment variables:
//    RESEND_API_KEY   Resend API key. If unset, feedback is stored but no
//                     email is sent (delivery is skipped, not an error).
//    FEEDBACK_TO      Recipient inbox (default: contact@zilancer.com)
//    The sender is fixed in notify.server.js ("ZS Store Sync & Backup <contact@zilancer.com>").
// ═════════════════════════════════════════════════════════════════════════════
import db from "./db.server";
// One Resend call site for the whole app, so sender config and error handling
// don't drift between team mail and merchant mail.
import { sendEmail, esc } from "./notify.server";
import { setupHelpAllowed } from "./lib/setup-help";
import { logAppEvent } from "./lib/app-events.server";

const FEEDBACK_TO = process.env.FEEDBACK_TO || "contact@zilancer.com";

// Send a feedback notification via Resend. Returns true on success, false if
// email is not configured or the request failed (never throws).
async function sendFeedbackEmail({ shop, rating, message }) {
  const stars = "★".repeat(rating) + "☆".repeat(5 - rating);
  const subject = `ZS Store Sync & Backup feedback — ${rating}/5 from ${shop}`;
  const html = `
    <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#3a3128;">
      <h2 style="margin:0 0 8px;">New feedback for ZS Store Sync & Backup</h2>
      <p style="font-size:20px;letter-spacing:2px;color:#a98b76;margin:0 0 4px;">${stars} <span style="font-size:14px;color:#8a7d70;">(${rating}/5)</span></p>
      <p style="margin:0 0 16px;color:#8a7d70;">from <strong>${esc(shop)}</strong></p>
      <div style="border-left:3px solid #a98b76;padding:6px 0 6px 14px;white-space:pre-wrap;font-size:15px;line-height:1.6;">${
        message ? esc(message) : "<em>(no written message)</em>"
      }</div>
    </div>`;

  return sendEmail({
    to: FEEDBACK_TO,
    replyTo: FEEDBACK_TO,
    subject,
    html,
    type: "team",
    shop,
  });
}

// A shop may submit at most this many ratings per window. The form is a
// plain authenticated POST, so without this one store could fill the table and
// the team inbox by holding down the submit button.
const RATE_LIMIT_COUNT = 3;
const RATE_LIMIT_MS = 60 * 60 * 1000;

// Persist feedback and, when there's a written message, email the team.
export async function recordFeedback({ shop, rating, message }) {
  const recent = await db.feedback.count({
    where: { shop, createdAt: { gt: new Date(Date.now() - RATE_LIMIT_MS) } },
  });
  if (recent >= RATE_LIMIT_COUNT) {
    return {
      ok: false,
      error: "Thanks — you've already sent feedback recently. Try again later.",
    };
  }

  const r = Math.max(1, Math.min(5, Number(rating) || 0));
  const text = (message || "").trim().slice(0, 4000) || null;

  // Only written (low-rating) feedback is emailed; store everything.
  const emailed = text ? await sendFeedbackEmail({ shop, rating: r, message: text }) : false;

  await db.feedback.create({
    data: { shop, rating: r, message: text, emailed },
  });

  return { ok: true, emailed };
}

// ── "Set it up for me" from the dashboard ────────────────────────────────────
// A store that has not connected its stores asks us to do the setup and the
// first migration. The team gets the store, the address on file and where the
// store is in setup; at most once a day per store (lib/setup-help.js).

export async function requestSetupHelp({ shop, note = "" }) {
  const last = await db.appEvent.findFirst({
    where: { shop, type: "setup_help" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (!setupHelpAllowed(last?.createdAt)) return { ok: true, already: true };
  const [contact, owns, pulls, runs] = await Promise.all([
    db.merchantContact.findUnique({ where: { shop }, select: { email: true, installedAt: true } }).catch(() => null),
    db.storeConnection.findMany({ where: { ownerShop: shop }, select: { sourceShop: true } }).catch(() => []),
    db.storeConnection.findMany({ where: { sourceShop: shop }, select: { ownerShop: true } }).catch(() => []),
    db.migrationJob.count({ where: { shop } }).catch(() => 0),
  ]);
  const text = String(note || "").trim().slice(0, 2000);
  const rows = [
    ["Store", shop],
    ["Email on file", contact?.email || "none"],
    ["Installed", contact?.installedAt ? contact.installedAt.toISOString().slice(0, 16).replace("T", " ") + " UTC" : "unknown"],
    ["Copies from", owns.map((c) => c.sourceShop).join(", ") || "no store connected"],
    ["Copied into", pulls.map((c) => c.ownerShop).join(", ") || "none"],
    ["Runs so far", String(runs)],
  ];
  const html = `
    <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#3a3128;">
      <h2 style="margin:0 0 10px;">Free setup requested</h2>
      <p style="margin:0 0 14px;">A store pressed "Set it up for me" in ZS Store Sync & Backup. Reply within a few hours: send the collaborator request from the Zilancer LLC Partner account, then run the first migration.</p>
      <table style="border-collapse:collapse;font-size:14px;">${rows
        .map(([k, v]) => `<tr><td style="padding:3px 12px 3px 0;color:#8a7d70;">${esc(k)}</td><td style="padding:3px 0;"><strong>${esc(v)}</strong></td></tr>`)
        .join("")}</table>
      ${text ? `<div style="margin-top:14px;border-left:3px solid #a98b76;padding:6px 0 6px 14px;white-space:pre-wrap;">${esc(text)}</div>` : ""}
    </div>`;
  const sent = await sendEmail({
    to: FEEDBACK_TO,
    replyTo: contact?.email || FEEDBACK_TO,
    subject: `ZS Store Sync & Backup: free setup requested by ${shop}`,
    html,
    type: "team",
    shop,
  }).catch(() => false);
  logAppEvent(shop, "setup_help", sent ? "emailed" : "not emailed");
  return { ok: true, sent: !!sent };
}

