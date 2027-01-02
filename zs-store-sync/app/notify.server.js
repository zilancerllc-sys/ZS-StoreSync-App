// ═════════════════════════════════════════════════════════════════════════════
//  Outbound email (shared across the Zilancer apps)
//
//  Two audiences with different rules:
//    • the team   — merchant feedback (see feedback.server.js)
//    • merchants  — what their scheduled syncs did while they weren't looking
//
//  Merchant mail is strictly rationed. A daily sync that finds nothing new is
//  the normal case, and mailing about it every morning is how an app gets
//  filtered to spam. Only three things are worth an email: something was
//  created, the run failed, or the schedule stopped and needs a human.
//
//  This file is copied verbatim into the other Zilancer apps: everything that
//  differs between them comes from the environment or from the caller, so
//  there is nothing to find-and-replace.
//
//  Environment:
//    RESEND_API_KEY     Resend key. Unset = mail is skipped, never an error.
//    APP_NAME           Shown to merchants, e.g. "ZS Store Sync & Backup".
//    FEEDBACK_FROM      Ignored: the sender is always contact@zilancer.com.
//    MAIL_REPLY_TO      Ignored: replies always go to contact@zilancer.com.
//    MAIL_FROM_ADDRESS  Postal address, required by CAN-SPAM.
//    SHOPIFY_APP_URL    Base URL for links back into the app.
// ═════════════════════════════════════════════════════════════════════════════

import { welcomeOfferCard } from "./welcome-offer.js";
import { emailTags } from "./lib/email-track.js";
import { isNoEmail } from "./lib/no-email.js";

// The app tag on every email (lib/email-track.js): delivery, opens and
// clicks show on the owner dashboard's Emails card.
const EMAIL_APP = "zs-storesync";
export const APP_NAME = process.env.APP_NAME || "ZS Store Sync & Backup";

// Always contact@, whatever FEEDBACK_FROM says: mail from a noreply@ address
// that asks the merchant for feedback reads as bulk and lands in Promotions or
// spam, and every message in this file goes to a merchant (or to the team).
const FROM = `${APP_NAME} <contact@zilancer.com>`;

// Sending from noreply@ means a merchant who hits Reply gets a bounce, which
// is a poor way to treat someone answering a mail that asked for feedback.
// Every merchant email therefore carries a Reply-To that a human reads.
const REPLY_TO = "contact@zilancer.com";

// Minimal HTML escaping so shop names and error text can't break the markup.
export function esc(s = "") {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Send one email. Returns true on success; never throws, because no email is
// worth failing a migration over.
// unsubscribeToken adds RFC 8058 one-click unsubscribe headers, which Gmail and
// Yahoo require of bulk senders and which give mail clients their own
// "Unsubscribe" button (it POSTs to /unsubscribe/:token).
// `text` alone sends a plain-text mail (no html part); `from` overrides the
// sender (the uninstall question goes out as "Masud from ZS Store Sync & Backup").
export async function sendEmail({ type, shop, to, subject, html, text, replyTo, unsubscribeToken, from }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey || !to) return false;
  // The owner's no-email list (lib/no-email.js), by store as well as by
  // address: a store that changes its email is still the store that asked not
  // to hear from us. Team notices (to our own inbox, about a store) still go.
  if (type !== "team" && isNoEmail({ shop, email: to })) return false;

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: from || FROM,
        to: [to],
        ...(replyTo ? { reply_to: replyTo } : {}),
        subject,
        ...(html ? { html } : {}),
        ...(text ? { text } : {}),
        tags: emailTags({ app: EMAIL_APP, type, shop, subject }),
        ...(unsubscribeToken
          ? {
              headers: {
                // The mailto: fallback is for clients that don't do the
                // one-click POST; it lands in an inbox a person reads.
                "List-Unsubscribe": `<${unsubscribeUrl(unsubscribeToken)}>, <mailto:contact@zilancer.com?subject=unsubscribe>`,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
              },
            }
          : {}),
      }),
    });
    if (!res.ok) {
      console.error("[notify] Resend error", res.status, await res.text());
      return false;
    }
    return true;
  } catch (err) {
    console.error("[notify] Resend request failed", err);
    return false;
  }
}

function shell(heading, bodyHtml) {
  return `
    <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#3a3128;max-width:520px;">
      <h2 style="margin:0 0 14px;font-size:19px;">${esc(heading)}</h2>
      ${bodyHtml}
      <p style="margin:22px 0 0;font-size:12px;color:#8a7d70;">
        You're getting this because automatic sync is on for this store.
        Turn it off in ${esc(APP_NAME)} → Sync Changes.
      </p>
    </div>`;
}

function statRow(label, value, color) {
  return `<tr>
    <td style="padding:5px 0;font-size:14px;color:#8a7d70;">${esc(label)}</td>
    <td style="padding:5px 0;font-size:15px;font-weight:600;text-align:right;color:${color};">${esc(String(value))}</td>
  </tr>`;
}

// ─── A scheduled run finished ────────────────────────────────────────────────
// Only called when there is something to say — see shouldNotifyForJob below.
export async function notifyScheduledRun({ to, shop, sourceShop, job }) {
  const failed = job.status === "failed";
  const problems = onlyProblems(job);
  const notCopied = `${job.failedCount} item${job.failedCount === 1 ? "" : "s"} could not be copied`;
  const subject = failed
    ? `Automatic sync failed — ${shop}`
    : problems
    ? `Automatic sync: ${notCopied} to ${shop}`
    : `Automatic sync: ${job.createdCount} new item${job.createdCount === 1 ? "" : "s"} added to ${shop}`;

  const body = failed
    ? `<p style="font-size:14px;line-height:1.6;margin:0 0 14px;">
         The scheduled sync from <b>${esc(sourceShop)}</b> into <b>${esc(shop)}</b>
         didn't finish.
       </p>
       <div style="border-left:3px solid #d97757;padding:8px 0 8px 14px;font-size:14px;color:#9a3412;">
         ${esc(job.error || "No further detail was recorded.")}
       </div>
       <p style="font-size:14px;line-height:1.6;margin:16px 0 0;">
         The schedule is still on and will try again at its next slot. Anything
         already copied is skipped on the retry.
       </p>`
    : `<p style="font-size:14px;line-height:1.6;margin:0 0 14px;">
         The scheduled sync from <b>${esc(sourceShop)}</b> into <b>${esc(shop)}</b>
         has run.
       </p>
       <table style="width:100%;border-collapse:collapse;">
         ${statRow("Created", job.createdCount, "#8A9163")}
         ${statRow("Updated", job.updatedCount || 0, "#8A9163")}
         ${statRow("Already up to date", job.skippedCount, "#8a7d70")}
         ${job.failedCount ? statRow("Failed", job.failedCount, "#9a3412") : ""}
       </table>
       ${
         job.failedCount
           ? `<p style="font-size:14px;line-height:1.6;margin:16px 0 0;">
         ${esc(APP_NAME)} → History shows which items failed and why.${
           problems ? " While this lasts we write at most every three days." : ""
         }
       </p>`
           : ""
       }`;

  return sendEmail({
    type: "merchant_alert",
    shop,
    to,
    replyTo: REPLY_TO,
    subject,
    html: shell(failed ? "A scheduled sync failed" : problems ? "Some items could not be copied" : "Your scheduled sync ran", body),
  });
}

// ─── A schedule turned itself off ────────────────────────────────────────────
export async function notifySchedulePaused({ to, shop, sourceShop, reason }) {
  return sendEmail({
    type: "merchant_alert",
    shop,
    to,
    replyTo: REPLY_TO,
    subject: `Automatic sync paused — ${shop}`,
    html: shell(
      "Automatic sync has been paused",
      `<p style="font-size:14px;line-height:1.6;margin:0 0 14px;">
         The schedule copying from <b>${esc(sourceShop)}</b> into
         <b>${esc(shop)}</b> has stopped and won't run again until you turn it
         back on.
       </p>
       <div style="border-left:3px solid #a98b76;padding:8px 0 8px 14px;font-size:14px;">
         ${esc(reason)}
       </div>`,
    ),
  });
}

// A finished run is only worth an email if it failed, actually did something,
// or couldn't copy some items.
// A daily sync that finds nothing new is the normal case and stays silent.
export function shouldNotifyForJob(job) {
  if (!job) return false;
  return job.status === "failed" || (job.createdCount || 0) > 0 || onlyProblems(job);
}

// The run worked and created nothing, but items failed. The same item fails
// every run until someone fixes it, so this mail is limited (jobs.server.js).
export function onlyProblems(job) {
  return job?.status === "partial" && !job.createdCount && (job.failedCount || 0) > 0;
}

// ═════════════════════════════════════════════════════════════════════════════
//  Lifecycle mail — welcome, feedback nudge, product updates
// ═════════════════════════════════════════════════════════════════════════════

const APP_URL = process.env.SHOPIFY_APP_URL || "https://zs-store-sync.fly.dev";

// CAN-SPAM requires a real postal address in anything promotional. Set
// MAIL_FROM_ADDRESS to your registered address; the placeholder is obvious on
// purpose so an unset value is caught in review rather than by a regulator.
const POSTAL_ADDRESS =
  process.env.MAIL_FROM_ADDRESS || "Zilancer LLC — address not configured";

function unsubscribeUrl(token) {
  return `${APP_URL}/unsubscribe/${encodeURIComponent(token)}`;
}

function button(href, label) {
  return `<a href="${esc(href)}" style="display:inline-block;background:#a98b76;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 24px;border-radius:10px;">${esc(label)}</a>`;
}

// The other Zilancer apps, as a simple stacked list. Deliberately not a CSS
// grid: Outlook drops most modern layout, and a broken grid in a welcome email
// is a worse first impression than a plain one.
function appsSection(apps, heading = "More from Zilancer Studio") {
  const rows = apps
    .map(
      (a) => `
      <tr>
        <td style="padding:12px 0;border-bottom:1px solid #ece5db;">
          <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;">
            <tr>
              <td style="width:44px;vertical-align:top;padding-right:12px;">
                <img src="${esc(a.icon)}" width="40" height="40" alt="" style="width:40px;height:40px;border-radius:9px;display:block;">
              </td>
              <td style="vertical-align:top;">
                <a href="${esc(a.link)}" style="font-size:15px;font-weight:600;color:#3a3128;text-decoration:none;">${esc(a.name)}</a>
                <div style="font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:#a98b76;margin:2px 0 4px;">${esc(a.category)}</div>
                <div style="font-size:13.5px;line-height:1.55;color:#6b6259;">${esc(a.description)}</div>
              </td>
            </tr>
          </table>
        </td>
      </tr>`,
    )
    .join("");

  return `
    <div style="margin:30px 0 0;padding-top:22px;border-top:2px solid #3a3128;">
      <div style="font-size:11px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#a98b76;margin-bottom:3px;">From the Zilancer Studio</div>
      <h3 style="margin:0 0 6px;font-size:17px;color:#3a3128;">${esc(heading)}</h3>
      <p style="margin:0 0 6px;font-size:13px;color:#8a7d70;">Every one has a free plan.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;">${rows}</table>
    </div>`;
}

function mailShell(bodyHtml, { token, promotional }) {
  return `
  <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,sans-serif;color:#3a3128;max-width:560px;margin:0 auto;padding:8px;">
    ${bodyHtml}
    <div style="margin-top:32px;padding-top:16px;border-top:1px solid #ece5db;font-size:11.5px;line-height:1.7;color:#a09488;">
      ${
        promotional
          ? `You're receiving this because product updates are switched on for your store.
             <a href="${esc(unsubscribeUrl(token))}" style="color:#8C6E58;">Unsubscribe</a> —
             or turn them off in ${esc(APP_NAME)} → Settings.<br>${esc(POSTAL_ADDRESS)}`
          : `Sent because ${esc(APP_NAME)} was installed on your store.
             <a href="${esc(unsubscribeUrl(token))}" style="color:#8C6E58;">Unsubscribe from non-essential email</a>.<br>${esc(POSTAL_ADDRESS)}`
      }
    </div>
  </div>`;
}

// ─── 1. Welcome, on install ──────────────────────────────────────────────────
// Everything app-specific (blurb, steps, cta, closing, chips, highlights,
// helpLinks) comes from the COPY block at the top of lifecycle.server.js; an
// app that leaves the optional ones out simply gets those blocks omitted.
//
// Built from nested tables with inline styles only: Outlook ignores most CSS
// layout and Gmail strips <style>, so anything fancier breaks for someone.
const SERIF = "Georgia,'Times New Roman',serif";
const SANS = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export function welcomeEmailHtml({
  shop,
  token,
  apps = [],
  blurb = "",
  steps = [],
  cta = { path: "/app", label: "Open the app" },
  closing = "",
  chips = [],
  highlights = [],
  helpLinks = [],
  offer = null,
}) {
  const ctaUrl = `${APP_URL}${cta.path}`;

  // Bulletproof button: a table cell carries the colour, so it survives
  // clients that drop padding or background on <a>.
  const bigButton = `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0">
      <tr><td bgcolor="#2B231D" style="border-radius:12px;">
        <a href="${esc(ctaUrl)}" style="display:inline-block;padding:15px 28px;font-family:${SANS};font-size:15px;font-weight:700;color:#FFFCF8;text-decoration:none;border-radius:12px;">${esc(cta.label)} &rarr;</a>
      </td></tr>
    </table>`;

  const stepRows = steps
    .map(
      (t, i) => `
      <tr>
        <td width="44" valign="top" style="padding:0 0 14px;">
          <div style="width:32px;height:32px;line-height:32px;border-radius:16px;background:#2B231D;color:#E2BE7E;text-align:center;font-family:${SERIF};font-size:16px;">${i + 1}</div>
        </td>
        <td valign="middle" style="padding:0 0 14px;font-family:${SANS};font-size:15px;line-height:1.5;color:#2B231D;">${esc(t)}</td>
      </tr>`,
    )
    .join("");

  const stepsBlock = steps.length
    ? `<tr><td style="padding:0 36px 8px;">
         <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFFCF8;border:1px solid #ECE2D5;border-radius:16px;">
           <tr><td style="padding:22px 22px 8px;">
             <div style="font-family:${SANS};font-size:11px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:#A07E66;margin:0 0 14px;">Get set up in ${steps.length} steps</div>
             <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${stepRows}</table>
           </td></tr>
         </table>
       </td></tr>`
    : "";

  const chipsBlock = chips.length
    ? `<tr><td style="padding:22px 36px 0;">
         <div style="font-family:${SANS};font-size:11px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:#A07E66;margin:0 0 10px;">What you can copy</div>
         <div style="font-family:${SANS};font-size:13px;line-height:2.3;">
           ${chips
             .map(
               (c) =>
                 `<span style="display:inline-block;background:#F6EEE3;border:1px solid #ECE2D5;border-radius:999px;padding:2px 11px;margin:0 4px 0 0;color:#5C4E43;white-space:nowrap;">${esc(c)}</span>`,
             )
             .join(" ")}
         </div>
       </td></tr>`
    : "";

  const highlightsBlock = highlights.length
    ? `<tr><td style="padding:26px 36px 0;">
         <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
           ${highlights
             .map(
               (h) => `
             <tr><td style="padding:0 0 14px;">
               <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-left:3px solid #8E9A5E;">
                 <tr><td style="padding:2px 0 2px 14px;font-family:${SANS};">
                   <div style="font-size:15px;font-weight:700;color:#2B231D;">${esc(h.title)}</div>
                   <div style="font-size:14px;line-height:1.55;color:#75665A;">${esc(h.text)}</div>
                 </td></tr>
               </table>
             </td></tr>`,
             )
             .join("")}
         </table>
       </td></tr>`
    : "";

  const helpBlock = helpLinks.length
    ? `<tr><td style="padding:12px 36px 0;font-family:${SANS};font-size:14px;line-height:1.7;color:#75665A;">
         Need a hand? ${helpLinks
           .map(
             (l) =>
               `<a href="${esc(l.url)}" style="color:#8A6A55;font-weight:700;text-decoration:underline;">${esc(l.label)}</a>`,
           )
           .join(" &middot; ")} &middot; or just reply to this email — a person reads every one.
       </td></tr>`
    : "";

  const preheader = `Thanks for installing on ${shop}. Here's how to run your first migration.`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Welcome to ${esc(APP_NAME)}</title></head>
<body style="margin:0;padding:0;background:#F3ECE2;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#F3ECE2" style="background:#F3ECE2;">
    <tr><td align="center" style="padding:28px 12px;">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#FAF5EE;border-radius:20px;overflow:hidden;">

        <tr><td bgcolor="#1E1813" style="background:#1E1813;padding:22px 36px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
            <td style="font-family:${SANS};font-size:13px;font-weight:800;letter-spacing:2px;color:#FFFCF8;">${esc(APP_NAME.toUpperCase())}</td>
            <td align="right" style="font-family:${SANS};font-size:12px;color:#C9BBAC;">Store &rarr; Store</td>
          </tr></table>
        </td></tr>

        <tr><td bgcolor="#1E1813" style="background:#1E1813;padding:8px 36px 36px;">
          <div style="font-family:${SERIF};font-size:34px;line-height:1.12;color:#FFFCF8;margin:0 0 14px;">Welcome aboard. <span style="font-style:italic;color:#E2BE7E;">Let's move your store.</span></div>
          <div style="font-family:${SANS};font-size:15px;line-height:1.65;color:#C9BBAC;">Thanks for installing on <b style="color:#FFFCF8;">${esc(shop)}</b>. ${esc(blurb)}</div>
        </td></tr>

        <tr><td style="padding:30px 36px 18px;">${bigButton}</td></tr>

        ${offer ? `<tr><td style="padding:4px 20px 22px;">${welcomeOfferCard({ offer, shop, replyTo: REPLY_TO, appName: APP_NAME, dark: "#2B231D", light: "#E8DCCB" })}</td></tr>` : ""}

        ${stepsBlock}
        ${chipsBlock}
        ${highlightsBlock}

        ${closing ? `<tr><td style="padding:6px 36px 0;font-family:${SANS};font-size:14px;line-height:1.65;color:#75665A;">${esc(closing)}</td></tr>` : ""}
        ${helpBlock}

        ${apps.length ? `<tr><td style="padding:6px 36px 0;font-family:${SANS};">${appsSection(apps)}</td></tr>` : ""}

        <tr><td style="padding:28px 36px 30px;font-family:${SANS};font-size:11.5px;line-height:1.7;color:#A09488;">
          Sent because ${esc(APP_NAME)} was installed on ${esc(shop)}.
          <a href="${esc(unsubscribeUrl(token))}" style="color:#8C6E58;">Unsubscribe from non-essential email</a>.<br>${esc(POSTAL_ADDRESS)}
        </td></tr>

      </table>
    </td></tr>
  </table>
</body></html>`;
}

export async function sendWelcomeEmail({ to, ...opts }) {
  return sendEmail({
    shop: opts.shop,
    type: "welcome",
    to,
    replyTo: REPLY_TO,
    subject: opts.subject || `Welcome to ${APP_NAME} — here's how to start`,
    html: welcomeEmailHtml(opts),
    unsubscribeToken: opts.token,
  });
}

// ─── 1b. Uninstalled → one question ──────────────────────────────────────────
// Sent once, a few hours after an uninstall (lifecycle ticker). Plain text; a
// reply is the whole interface: a number, or a sentence, lands in the inbox.
export const PERSONAL_FROM = `Masud from ${APP_NAME} <contact@zilancer.com>`;
const UNINSTALL_REASONS = [
  "It didn't copy something I needed",
  "Too expensive for my store",
  "My move was done and I didn't need it anymore",
  "I was only testing or comparing apps",
  "Something else",
];

export function uninstallAskText({ shop, token }) {
  const lines = [
    "Hi,",
    "",
    `Sorry to see you go. You removed ${APP_NAME} from ${shop}.`,
    "",
    "What was the main reason? Just reply with a number:",
    "",
    ...UNINSTALL_REASONS.map((r, i) => `${i + 1}. ${r}`),
    "",
    "A person reads every reply.",
    "",
    "Shopify asks us to delete your store's details 48 hours after an uninstall, and we do. If you'd like us to tell you once we add what you needed, reply YES and we'll keep just your email for that.",
    "",
    "Masud",
    `${APP_NAME} team`,
  ];
  if (token) {
    lines.push("");
    if (!/not configured/.test(POSTAL_ADDRESS)) lines.push(POSTAL_ADDRESS);
    lines.push(`Unsubscribe: ${unsubscribeUrl(token)}`);
  }
  return lines.join("\n");
}

export async function sendUninstallAskEmail({ to, shop, token }) {
  return sendEmail({
    type: "uninstall_ask",
    shop,
    to,
    from: PERSONAL_FROM,
    replyTo: REPLY_TO,
    subject: `Why did you remove ${APP_NAME}? (one question)`,
    text: uninstallAskText({ shop, token }),
    unsubscribeToken: token,
  });
}

// ─── Free setup offer, sent by hand from the owner dashboard ─────────────────
// Plain text from a person, like the uninstall question: a status note about
// this store lands under Updates, offer-styled HTML under Promotions.
//   kind "start"     nothing connected yet
//   kind "connected" another store connected, no migration finished
//   kind "more"      data already copied: offer to copy what is still missing
export function setupOfferText({ shop, token, kind, link }) {
  const fact = {
    start: `I checked ${shop}: ${APP_NAME} is installed, but no other store is connected yet and nothing has been copied.`,
    connected: `I checked ${shop}: another store is connected, but no migration has finished yet, so nothing has been copied.`,
    more: `I checked ${shop}: ${APP_NAME} has already copied data to it.`,
  }[kind];
  const step = {
    start: `To start, install ${APP_NAME} on the store you are copying from, copy its connection code, and paste it on the Get started page in ${APP_NAME}.`,
    connected: `To copy your data, open New Migration in ${APP_NAME}, choose what to migrate and click Run Migration.`,
    more: "If anything is still missing (pages, menus, blogs, metafields, translations or discounts), tell me what and I'll copy it for you.",
  }[kind];
  const lines = [
    "Hi,",
    "",
    fact,
    "",
    kind === "more" ? step : step + (link ? ` It is here:\n${link}` : ""),
    "",
    kind === "more"
      ? "Reply to this email and I'll do it for you, free. You approve a standard Shopify collaborator request; no password is shared."
      : "Or reply to this email and I'll set it up for you, free. You approve a standard Shopify collaborator request; no password is shared.",
    "",
    "WhatsApp: +8801408270201",
    "",
    "Masud",
    `${APP_NAME} team`,
  ];
  if (token) {
    lines.push("");
    if (!/not configured/.test(POSTAL_ADDRESS)) lines.push(POSTAL_ADDRESS);
    lines.push(`Unsubscribe: ${unsubscribeUrl(token)}`);
  }
  return lines.join("\n");
}

export async function sendSetupOfferEmail({ to, shop, token, kind, link }) {
  return sendEmail({
    type: "setup_offer",
    shop,
    to,
    from: PERSONAL_FROM,
    replyTo: REPLY_TO,
    subject: kind === "more"
      ? `Anything left to copy to ${shop}?`
      : `${APP_NAME} hasn't copied anything to ${shop} yet`,
    text: setupOfferText({ shop, token, kind, link }),
    unsubscribeToken: token,
  });
}

// ─── 2. Feedback nudge, two days in ──────────────────────────────────────────
// Points at the in-app rating widget rather than asking for a public review by
// email: it is the flow Shopify sanctions, and it already exists in the app.
// Deliberately does not name the store — the merchant knows which one they
// installed, and the domain added nothing but clutter.
export async function sendFeedbackEmail({ shop, to, token, experience = "experience" }) {
  const body = `
    <h2 style="margin:0 0 14px;font-size:21px;">How's ${esc(APP_NAME)} working out?</h2>
    <p style="font-size:15px;line-height:1.65;margin:0 0 16px;">
      You installed ${esc(APP_NAME)} a few days ago, and we&rsquo;d love to hear
      how your ${esc(experience)} went.
    </p>
    <p style="font-size:15px;line-height:1.65;margin:0 0 22px;">
      Did everything go smoothly, or did you run into any issues along the way?
      Your honest feedback helps us identify areas where we can improve and make
      ${esc(APP_NAME)} easier to use.
    </p>
    <p style="margin:0 0 22px;">${button(`${APP_URL}/app`, "Share your feedback")}</p>
    <p style="font-size:15px;line-height:1.65;margin:0 0 16px;">
      You&rsquo;ll find a short feedback box on your dashboard. It only takes a
      few seconds, and anything you share goes directly to our team.
    </p>
    <p style="font-size:15px;line-height:1.65;margin:0;">
      Thank you for using ${esc(APP_NAME)}!
    </p>`;

  return sendEmail({
    shop,
    type: "feedback",
    to,
    replyTo: REPLY_TO,
    subject: `How's ${APP_NAME} working out?`,
    html: mailShell(body, { token, promotional: true }),
    unsubscribeToken: token,
  });
}

// ─── 3. Product update ───────────────────────────────────────────────────────
export async function sendPromoEmail({ shop, to, token, apps, headline, intro }) {
  const body = `
    <h2 style="margin:0 0 12px;font-size:21px;">${esc(headline)}</h2>
    <p style="font-size:15px;line-height:1.65;margin:0 0 18px;">${esc(intro)}</p>
    <p style="margin:0 0 6px;">${button(`${APP_URL}/app`, `Open ${APP_NAME}`)}</p>
    ${appsSection(apps, "Other apps from the same studio")}`;

  return sendEmail({
    shop,
    type: "promo",
    to,
    replyTo: REPLY_TO,
    subject: headline,
    html: mailShell(body, { token, promotional: true }),
    unsubscribeToken: token,
  });
}

// ─── Review request, sent by hand ────────────────────────────────────────────
// From the owner dashboard, for a store that is using the app. No incentive of
// any kind (Shopify forbids it), and the review link goes to everyone -- the
// "reply instead" line is an addition, never a gate in front of the review.
const REVIEW_REQUEST_URL = "https://apps.shopify.com/zs-storesync#modal-show=WriteReviewModal";

export async function sendReviewRequestEmail({ shop, to, token }) {
  const body = `
    <h2 style="margin:0 0 14px;font-size:21px;">How is ${esc(APP_NAME)} working for you?</h2>
    <p style="font-size:15px;line-height:1.65;margin:0 0 16px;">
      Thanks for using ${esc(APP_NAME)}. If it has been useful, a short review on
      the Shopify App Store would mean a lot. We&rsquo;re a small studio, and
      reviews are how other merchants find us.
    </p>
    <p style="margin:0 0 22px;">${button(REVIEW_REQUEST_URL, "Write a quick review")}</p>
    <p style="font-size:15px;line-height:1.65;margin:0;">
      Something not right? Reply to this email as well &mdash; it comes straight
      to us and we&rsquo;ll fix it.
    </p>`;

  return sendEmail({
    shop,
    type: "review_ask",
    to,
    replyTo: REPLY_TO,
    subject: `A quick favour from the ${APP_NAME} team`,
    html: mailShell(body, { token, promotional: true }),
    unsubscribeToken: token,
  });
}

// ─── Live stock sync stopped itself ──────────────────────────────────────────
// Sent when the safety guard refused a batch (it would have zeroed many
// variants, or made one huge change). Nothing in that batch was written.
// A live stock problem that isn't a safety pause: the source store can't be
// reached, or SKUs are used twice. Sent once per problem.
export async function notifyLiveStockProblem({ to, shop, subject, title, text, detail, todo }) {
  return sendEmail({
    type: "merchant_alert",
    shop,
    to,
    replyTo: REPLY_TO,
    subject: `${subject} — ${shop}`,
    html: `
    <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#3a3128;max-width:520px;">
      <h2 style="margin:0 0 14px;font-size:19px;">${esc(title)}</h2>
      <p style="font-size:14px;line-height:1.6;margin:0 0 14px;">${esc(text)}</p>
      <div style="border-left:3px solid #a98b76;padding:8px 0 8px 14px;font-size:14px;">${esc(detail)}</div>
      <p style="font-size:14px;line-height:1.6;margin:16px 0 0;">${esc(todo)}</p>
      <p style="margin:22px 0 0;font-size:12px;color:#8a7d70;">
        You're getting this because live stock sync is on for this store.
        Turn it off in ${esc(APP_NAME)} → Price &amp; stock rules.
      </p>
    </div>`,
  });
}

export async function notifyLiveStockPaused({ to, shop, sourceShop, reason }) {
  return sendEmail({
    type: "merchant_alert",
    shop,
    to,
    replyTo: REPLY_TO,
    subject: `Live stock sync paused — ${shop}`,
    html: `
    <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#3a3128;max-width:520px;">
      <h2 style="margin:0 0 14px;font-size:19px;">Live stock sync has been paused</h2>
      <p style="font-size:14px;line-height:1.6;margin:0 0 14px;">
        Stock changes from <b>${esc(sourceShop)}</b> stopped being copied into
        <b>${esc(shop)}</b> because the last batch looked unsafe. Nothing in
        that batch was written, so your stock is as it was.
      </p>
      <div style="border-left:3px solid #a98b76;padding:8px 0 8px 14px;font-size:14px;">
        ${esc(reason)}
      </div>
      <p style="font-size:14px;line-height:1.6;margin:16px 0 0;">
        Check the stock on ${esc(sourceShop)}. If it is right, open
        ${esc(APP_NAME)} → Price &amp; stock rules and confirm there that these
        changes are right, or raise the limit they went over and press Resume.
        They, and the ones made since, are then copied. Resume alone, with the
        same limit, would pause again.
      </p>
      <p style="margin:22px 0 0;font-size:12px;color:#8a7d70;">
        You're getting this because live stock sync is on for this store.
        Turn it off in ${esc(APP_NAME)} → Price &amp; stock rules.
      </p>
    </div>`,
  });
}
