/**
 * Cron route: pravidelná kontrola zásob pro sledované SKU.
 * Volá se z externího scheduleru (např. Render Cron Jobs).
 * Ochrana: hlavička X-Cron-Secret musí odpovídat env CRON_SECRET.
 */

import type { LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";
import {
  fetchLocationLegacyIds,
  runSchedulerSyncForShop,
} from "../sku-sync.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const secret = process.env.CRON_SECRET;
  if (secret?.trim()) {
    const provided = request.headers.get("x-cron-secret") ?? new URL(request.url).searchParams.get("secret");
    if (provided !== secret) {
      return new Response("Unauthorized", { status: 401 });
    }
  }

  const shops = await prisma.session.findMany({
    select: { shop: true },
    distinct: ["shop"],
  });
  const shopList = shops.map((s) => s.shop).filter(Boolean);

  for (const shop of shopList) {
    try {
      const { admin } = await unauthenticated.admin(shop);
      const locationIds = await fetchLocationLegacyIds(admin);
      if (locationIds.length === 0) continue;
      await runSchedulerSyncForShop(admin, shop, locationIds);
    } catch (err) {
      console.error("[SKU-app cron] Error syncing shop", shop, err);
    }
  }

  return new Response("OK", { status: 200, headers: { "Content-Type": "text/plain" } });
};
