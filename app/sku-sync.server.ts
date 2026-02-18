/**
 * Služba pro synchronizaci skladových zásob variant se stejným SKU.
 * Logika: monitoring SKU → cache stavu → výpočet delta → synchronizace na všechny varianty.
 */

import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import prisma from "./db.server";

// --- Typy pro GraphQL odpovědi ---

type InventoryItemSkuResponse = {
  data?: { inventoryItem?: { sku?: string | null } | null };
};

type VariantsBySkuResponse = {
  data?: {
    productVariants?: {
      nodes?: Array<{
        id?: string;
        sku?: string | null;
        inventoryItem?: { id?: string | null } | null;
      }>;
    } | null;
  };
};

type InventoryLevelsResponse = {
  data?: {
    inventoryItem?: {
      id?: string;
      inventoryLevels?: {
        nodes?: Array<{
          location?: { id?: string };
          quantities?: Array<{ name?: string; quantity?: number }>;
        }>;
      } | null;
    } | null;
  };
};

type SetInventoryResponse = {
  data?: {
    inventorySetQuantities?: {
      userErrors?: Array<{ field?: string[] | null; message?: string }>;
    } | null;
  };
};

type AdjustInventoryResponse = {
  data?: {
    inventoryAdjustQuantities?: {
      userErrors?: Array<{ field?: string[] | null; message?: string }>;
    } | null;
  };
};

// --- Konfigurace: sledované SKU ---

/** Seznam SKU z konfigurace (env nebo DB). */
export async function getMonitoredSkus(shop: string): Promise<string[]> {
  const fromDb = await prisma.skuConfig.findMany({
    where: { shop },
    select: { sku: true },
  });
  if (fromDb.length > 0) {
    return fromDb.map((r) => r.sku);
  }
  const fromEnv = process.env.SKU_MONITORED_LIST;
  if (fromEnv?.trim()) {
    return fromEnv.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export async function isSkuMonitored(shop: string, sku: string): Promise<boolean> {
  const list = await getMonitoredSkus(shop);
  return list.includes(sku);
}

/** Přidá SKU do konfigurace (pro daný shop). */
export async function addMonitoredSku(shop: string, sku: string): Promise<void> {
  await prisma.skuConfig.upsert({
    where: { shop_sku: { shop, sku } },
    create: { shop, sku },
    update: {},
  });
}

/** Odebere SKU z konfigurace. */
export async function removeMonitoredSku(shop: string, sku: string): Promise<void> {
  await prisma.skuConfig.deleteMany({ where: { shop, sku } });
}

// --- Cache stavu zásob ---

export async function getCachedQuantity(
  shop: string,
  inventoryItemId: string,
  locationId: string
): Promise<number | null> {
  const row = await prisma.inventoryCache.findUnique({
    where: {
      shop_inventoryItemId_locationId: { shop, inventoryItemId, locationId },
    },
  });
  return row?.quantity ?? null;
}

export async function setCachedQuantity(
  shop: string,
  inventoryItemId: string,
  locationId: string,
  quantity: number
): Promise<void> {
  await prisma.inventoryCache.upsert({
    where: {
      shop_inventoryItemId_locationId: { shop, inventoryItemId, locationId },
    },
    create: { shop, inventoryItemId, locationId, quantity },
    update: { quantity },
  });
}

/** Hromadná aktualizace cache pro více položek. */
export async function updateCache(
  shop: string,
  entries: Array<{ inventoryItemId: string; locationId: string; quantity: number }>
): Promise<void> {
  for (const e of entries) {
    await setCachedQuantity(shop, e.inventoryItemId, e.locationId, e.quantity);
  }
}

// --- GraphQL helper ---

async function runAdminGraphql<T>(
  admin: AdminApiContext,
  query: string,
  variables?: Record<string, unknown>
): Promise<T> {
  const response = await admin.graphql(query, { variables });
  return (await response.json()) as T;
}

// --- Načtení SKU a variant ze Shopify ---

async function getSkuForInventoryItem(
  admin: AdminApiContext,
  inventoryItemGid: string
): Promise<string | null> {
  const body = await runAdminGraphql<InventoryItemSkuResponse>(
    admin,
    `#graphql
      query GetInventoryItemSku($id: ID!) {
        inventoryItem(id: $id) {
          id
          sku
        }
      }
    `,
    { id: inventoryItemGid }
  );
  return body?.data?.inventoryItem?.sku ?? null;
}

async function getVariantsWithSku(
  admin: AdminApiContext,
  sku: string
): Promise<Array<{ id: string; sku: string | null; inventoryItemId: string }>> {
  const body = await runAdminGraphql<VariantsBySkuResponse>(
    admin,
    `#graphql
      query VariantsBySku($query: String!) {
        productVariants(first: 50, query: $query) {
          nodes {
            id
            sku
            inventoryItem { id }
          }
        }
      }
    `,
    { query: `sku:${sku}` }
  );
  const nodes = body?.data?.productVariants?.nodes ?? [];
  return nodes
    .filter((n): n is typeof n & { inventoryItem: { id: string } } => !!n.inventoryItem?.id)
    .map((n) => ({
      id: n.id!,
      sku: n.sku ?? null,
      inventoryItemId: n.inventoryItem.id,
    }));
}

// --- Synchronizace: výpočet delta a aplikace na všechny varianty ---

export type SyncSameSkuArgs = {
  shop: string;
  triggerInventoryItemLegacyId: number;
  triggerLocationLegacyId: number;
  newAvailable: number;
};

/**
 * Hlavní logika: po změně zásob u jedné varianty
 * 1) Zjistí SKU a ověří, že je v monitoringu
 * 2) Načte cached stav pro trigger položku
 * 3) Delta = newAvailable - cached
 * 4) Najde všechny varianty se stejným SKU a aplikuje delta (inventoryAdjustQuantities)
 * 5) Aktualizuje cache pro všechny varianty
 * Při chybějící cache se bere delta = 0 a všechny varianty se nastaví na newAvailable (inventorySetQuantities).
 */
export async function syncSameSkuWithDelta(
  admin: AdminApiContext,
  args: SyncSameSkuArgs
): Promise<{ ok: boolean; error?: string }> {
  const {
    shop,
    triggerInventoryItemLegacyId,
    triggerLocationLegacyId,
    newAvailable,
  } = args;

  const triggerInventoryItemGid = `gid://shopify/InventoryItem/${triggerInventoryItemLegacyId}`;
  const triggerLocationGid = `gid://shopify/Location/${triggerLocationLegacyId}`;

  const sku = await getSkuForInventoryItem(admin, triggerInventoryItemGid);
  if (!sku) {
    return { ok: true }; // bez SKU nic neděláme
  }

  const monitored = await isSkuMonitored(shop, sku);
  if (!monitored) {
    return { ok: true }; // nesledované SKU
  }

  const variants = await getVariantsWithSku(admin, sku);
  if (variants.length === 0) return { ok: true };

  const cachedQuantity = await getCachedQuantity(
    shop,
    triggerInventoryItemGid,
    triggerLocationGid
  );

  const delta = cachedQuantity !== null ? newAvailable - cachedQuantity : 0;

  if (delta === 0 && cachedQuantity !== null) {
    // Žádná změna oproti cache – nic neměnit
    return { ok: true };
  }

  if (cachedQuantity === null) {
    // První změna / chybějící cache: nastavit všechny varianty na newAvailable
    const quantities = variants.map((v) => ({
      inventoryItemId: v.inventoryItemId,
      locationId: triggerLocationGid,
      quantity: newAvailable,
    }));

    const setBody = await runAdminGraphql<SetInventoryResponse>(
      admin,
      `#graphql
        mutation SetInventory($input: InventorySetQuantitiesInput!) {
          inventorySetQuantities(input: $input) {
            userErrors { field message }
          }
        }
      `,
      {
        input: {
          name: "available",
          reason: "correction",
          ignoreCompareQuantity: true,
          quantities: quantities.map((q) => ({
            inventoryItemId: q.inventoryItemId,
            locationId: q.locationId,
            quantity: q.quantity,
          })),
        },
      }
    );

    const errors = setBody?.data?.inventorySetQuantities?.userErrors ?? [];
    if (errors.length) {
      return { ok: false, error: errors.map((e) => e.message).join("; ") };
    }

    await updateCache(
      shop,
      quantities.map((q) => ({ ...q, quantity: newAvailable }))
    );
    return { ok: true };
  }

  // Aplikace delta na všechny varianty (včetně trigger)
  const changes = variants.map((v) => {
    return {
      inventoryItemId: v.inventoryItemId,
      locationId: triggerLocationGid,
      delta,
    };
  });

  const adjustBody = await runAdminGraphql<AdjustInventoryResponse>(
    admin,
    `#graphql
      mutation AdjustInventory($input: InventoryAdjustQuantitiesInput!) {
        inventoryAdjustQuantities(input: $input) {
          userErrors { field message }
        }
      }
    `,
    {
      input: {
        name: "available",
        reason: "correction",
        changes: changes.map((c) => ({
          inventoryItemId: c.inventoryItemId,
          locationId: c.locationId,
          delta: c.delta,
        })),
      },
    }
  );

  const adjustErrors = adjustBody?.data?.inventoryAdjustQuantities?.userErrors ?? [];
  if (adjustErrors.length) {
    return { ok: false, error: adjustErrors.map((e) => e.message).join("; ") };
  }

  // Po adjust mají všechny varianty stejný stav (newAvailable). Aktualizujeme cache.
  await updateCache(
    shop,
    variants.map((v) => ({
      inventoryItemId: v.inventoryItemId,
      locationId: triggerLocationGid,
      quantity: newAvailable,
    }))
  );

  return { ok: true };
}

// --- Scheduler: načtení aktuálních zásob a detekce změn ---

export async function fetchInventoryLevelsForSku(
  admin: AdminApiContext,
  sku: string,
  locationGid: string
): Promise<Array<{ inventoryItemId: string; quantity: number }>> {
  const variants = await getVariantsWithSku(admin, sku);
  if (variants.length === 0) return [];

  const results: Array<{ inventoryItemId: string; quantity: number }> = [];

  for (const v of variants) {
    const body = await runAdminGraphql<InventoryLevelsResponse>(
      admin,
      `#graphql
        query InventoryLevels($id: ID!) {
          inventoryItem(id: $id) {
            id
            inventoryLevels(first: 10) {
              nodes {
                location { id }
                quantities(names: ["available"]) {
                  name
                  quantity
                }
              }
            }
          }
        }
      `,
      { id: v.inventoryItemId }
    );

    const nodes = body?.data?.inventoryItem?.inventoryLevels?.nodes ?? [];
    const atLocation = nodes.find((n) => n.location?.id === locationGid);
    const qty = atLocation?.quantities?.[0]?.quantity ?? 0;
    results.push({ inventoryItemId: v.inventoryItemId, quantity: qty });
  }

  return results;
}

type LocationsResponse = {
  data?: {
    locations?: {
      nodes?: Array<{ id: string }>;
    } | null;
  };
};

/** Načte legacy ID lokací obchodu (pro scheduler). */
export async function fetchLocationLegacyIds(
  admin: AdminApiContext
): Promise<number[]> {
  const body = await runAdminGraphql<LocationsResponse>(
    admin,
    `#graphql
      query Locations {
        locations(first: 50) {
          nodes { id }
        }
      }
    `
  );
  const nodes = body?.data?.locations?.nodes ?? [];
  return nodes
    .map((n) => n.id?.replace("gid://shopify/Location/", ""))
    .filter(Boolean)
    .map((id) => parseInt(id as string, 10));
}

/**
 * Pro daný shop a seznam location ID: pro každé sledované SKU načte aktuální stav,
 * porovná s cache a v případě rozdílu spustí sync (jako by jedna varianta dostala novou hodnotu).
 */
export async function runSchedulerSyncForShop(
  admin: AdminApiContext,
  shop: string,
  locationLegacyIds: number[]
): Promise<void> {
  const skus = await getMonitoredSkus(shop);
  if (skus.length === 0) return;

  for (const sku of skus) {
    for (const locId of locationLegacyIds) {
      const locationGid = `gid://shopify/Location/${locId}`;
      const current = await fetchInventoryLevelsForSku(admin, sku, locationGid);
      if (current.length === 0) continue;

      const cached: Array<{ inventoryItemId: string; quantity: number }> = [];
      let anyDiff = false;
      let triggerItemId: string | null = null;
      let newAvailable = 0;

      for (const { inventoryItemId, quantity } of current) {
        const c = await getCachedQuantity(shop, inventoryItemId, locationGid);
        cached.push({ inventoryItemId, quantity });
        if (c !== quantity) {
          anyDiff = true;
          triggerItemId = inventoryItemId;
          newAvailable = quantity;
        }
      }

      if (!anyDiff || !triggerItemId) continue;

      const legacyId = triggerItemId.replace("gid://shopify/InventoryItem/", "");
      await syncSameSkuWithDelta(admin, {
        shop,
        triggerInventoryItemLegacyId: parseInt(legacyId, 10),
        triggerLocationLegacyId: locId,
        newAvailable,
      });
    }
  }
}

/**
 * Naplní cache aktuálními stavy zásob pro všechna sledovaná SKU (bez změny zásob).
 * Volá se po přidání nového SKU nebo pro inicializaci.
 */
export async function warmCacheForShop(
  admin: AdminApiContext,
  shop: string
): Promise<{ updated: number }> {
  const skus = await getMonitoredSkus(shop);
  const locationIds = await fetchLocationLegacyIds(admin);
  let updated = 0;
  for (const sku of skus) {
    for (const locId of locationIds) {
      const locationGid = `gid://shopify/Location/${locId}`;
      const current = await fetchInventoryLevelsForSku(admin, sku, locationGid);
      if (current.length === 0) continue;
      await updateCache(
        shop,
        current.map((c) => ({
          inventoryItemId: c.inventoryItemId,
          locationId: locationGid,
          quantity: c.quantity,
        }))
      );
      updated += current.length;
    }
  }
  return { updated };
}
