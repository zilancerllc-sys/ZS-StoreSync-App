// app/lib/install-check.server.js
// Does this store have the app installed right now? Asked by the webhooks that
// clean up after an uninstall: Shopify sends those late and more than once,
// and the store may have installed the app again in between.
import db from "../db.server";
import { unauthenticated } from "../shopify.server";
import { Q_CURRENT_INSTALLATION, isStillInstalled } from "./uninstall-guard.js";

// → "installed" | "gone" (no session left, or Shopify refuses its token or its
//   refresh token)
//   | "unknown" (there is a session, but Shopify gave no clear answer)
export async function installState(shop) {
  let timer;
  try {
    const session = await db.session.findFirst({ where: { shop, isOnline: false }, select: { id: true } });
    if (!session) return "gone";
    const check = (async () => {
      const { admin } = await unauthenticated.admin(shop);
      const res = await admin.graphql(Q_CURRENT_INSTALLATION);
      return isStillInstalled(await res.json()) ? "installed" : "unknown";
    })();
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve("unknown"), 8000);
    });
    return await Promise.race([check, timeout]);
  } catch (err) {
    const code = Number(err?.response?.code ?? err?.response?.status ?? err?.status ?? 0);
    // The library throws a refused refresh as InvalidJwtError or a 400. Other
    // refusals and a store that didn't answer both become its bare 500: that
    // stays unknown (see redact-shop.server.js).
    if (err?.name === "InvalidJwtError" || err?.constructor?.name === "InvalidJwtError") return "gone";
    return [400, 401, 403, 404].includes(code) ? "gone" : "unknown";
  } finally {
    clearTimeout(timer);
  }
}
