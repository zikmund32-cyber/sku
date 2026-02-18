// app/routes/webhooks.inventory-levels-update.ts

import type { ActionFunctionArgs } from "react-router";
import { authenticate, unauthenticated } from "../shopify.server";
import { syncSameSkuWithDelta } from "../sku-sync.server";

type InventoryLevelsUpdatePayload = {
  inventory_item_id: number;
  location_id: number;
  available: number;
};

export const action = async ({ request }: ActionFunctionArgs) => {
  let webhookAuth: Awaited<ReturnType<typeof authenticate.webhook>>;

  try {
    webhookAuth = await authenticate.webhook(request);
  } catch (err) {
    console.error("[SKU-app webhook] authenticate.webhook failed:", err);
    return new Response(null, { status: 200 });
  }

  const { topic, payload, admin: webhookAdmin, shop } = webhookAuth;

  console.log(
    "[SKU-app] Webhook hit:",
    topic,
    "(inventory-levels-update) shop:",
    shop
  );
  console.log("[SKU-app] Raw payload:", JSON.stringify(payload, null, 2));

  if (topic !== "INVENTORY_LEVELS_UPDATE") {
    return new Response(null, { status: 200 });
  }

  let adminClient = webhookAdmin;

  if (!adminClient) {
    if (!shop) {
      console.error(
        "[SKU-app same-sku-sync] Missing shop in webhook auth – cannot load admin client"
      );
      return new Response(null, { status: 200 });
    }

    try {
      const unauthenticatedAdmin = await unauthenticated.admin(shop);
      adminClient = unauthenticatedAdmin.admin;
      console.log(
        "[SKU-app same-sku-sync] Loaded admin client from unauthenticated context for",
        shop
      );
    } catch (error) {
      console.error(
        "[SKU-app same-sku-sync] Failed to load admin client for webhook shop",
        shop,
        error
      );
      return new Response(null, { status: 200 });
    }
  }

  if (!adminClient) {
    console.error(
      "[SKU-app same-sku-sync] Missing admin client after webhook auth fallback – cannot sync inventory"
    );
    return new Response(null, { status: 200 });
  }

  const body = payload as Partial<InventoryLevelsUpdatePayload>;

  const triggerInventoryItemLegacyId = body?.inventory_item_id;
  const triggerLocationLegacyId = body?.location_id;
  const newAvailable = body?.available;

  if (
    triggerInventoryItemLegacyId == null ||
    triggerLocationLegacyId == null ||
    newAvailable == null
  ) {
    console.log(
      "[SKU-app same-sku-sync] Missing fields in payload",
      body
    );
    return new Response(null, { status: 200 });
  }

  try {
    const result = await syncSameSkuWithDelta(adminClient, {
      shop,
      triggerInventoryItemLegacyId,
      triggerLocationLegacyId,
      newAvailable,
    });
    if (!result.ok && result.error) {
      console.error("[SKU-app same-sku-sync] Sync error:", result.error);
    }
  } catch (err) {
    console.error(
      "[SKU-app same-sku-sync] Error while syncing same-SKU inventory",
      err
    );
  }

  return new Response(null, { status: 200 });
};
