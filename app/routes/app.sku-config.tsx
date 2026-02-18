import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import {
  getMonitoredSkus,
  addMonitoredSku,
  removeMonitoredSku,
  warmCacheForShop,
} from "../sku-sync.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const skus = await getMonitoredSkus(session.shop);
  return { skus, shop: session.shop };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = formData.get("intent");
  const sku = String(formData.get("sku") ?? "").trim();

  if (intent === "warm-cache") {
    const result = await warmCacheForShop(admin, shop);
    return { ok: true, warmCacheUpdated: result.updated };
  }

  if (!sku) {
    return { ok: false, error: "SKU je povinné." };
  }

  if (intent === "add") {
    await addMonitoredSku(shop, sku);
    return { ok: true };
  }
  if (intent === "remove") {
    await removeMonitoredSku(shop, sku);
    return { ok: true };
  }
  return { ok: false, error: "Neplatná akce." };
};

export default function SkuConfig() {
  const { skus } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const isAdding =
    fetcher.state !== "idle" &&
    fetcher.formData?.get("intent") === "add";
  const isRemoving =
    fetcher.state !== "idle" &&
    fetcher.formData?.get("intent") === "remove";

  return (
    <s-page heading="Sledované SKU">
      <s-section heading="Konfigurace synchronizace zásob">
        <s-paragraph>
          Pro varianty se stejným SKU z tohoto seznamu aplikace sjednotí stav
          zásob: při změně u jedné varianty se stejná změna (delta) aplikuje na
          všechny ostatní varianty se stejným SKU.
        </s-paragraph>
        <s-paragraph>
          Po přidání nového SKU doporučujeme naplnit cache aktuálním stavem
          zásob (tlačítko níže), aby další změny byly správně rozpoznány.
        </s-paragraph>
        <fetcher.Form method="post">
          <input type="hidden" name="intent" value="warm-cache" />
          <s-button
            type="submit"
            variant="secondary"
            loading={fetcher.state !== "idle" && fetcher.formData?.get("intent") === "warm-cache"}
          >
            Naplnit cache zásob
          </s-button>
        </fetcher.Form>
        {fetcher.data?.warmCacheUpdated != null && (
          <s-banner tone="success">
            Cache aktualizována: {fetcher.data.warmCacheUpdated} položek.
          </s-banner>
        )}
      </s-section>

      <s-section heading="Přidat SKU">
        <fetcher.Form method="post">
          <input type="hidden" name="intent" value="add" />
          <s-stack direction="inline" gap="base">
            <s-text-field
              name="sku"
              label="SKU"
              placeholder="např. MY-SKU-001"
              disabled={isAdding}
            />
            <s-button type="submit" variant="primary" loading={isAdding}>
              Přidat
            </s-button>
          </s-stack>
        </fetcher.Form>
        {fetcher.data?.error && (
          <s-banner tone="critical">{fetcher.data.error}</s-banner>
        )}
      </s-section>

      <s-section heading="Aktuálně sledované SKU">
        {skus.length === 0 ? (
          <s-paragraph>
            Žádné SKU. Přidejte SKU výše nebo nastavte proměnnou prostředí{" "}
            <code>SKU_MONITORED_LIST</code> (odděleno čárkou).
          </s-paragraph>
        ) : (
          <s-unordered-list>
            {skus.map((sku) => (
              <s-list-item key={sku}>
                <s-stack direction="inline" gap="base">
                  <s-text>{sku}</s-text>
                  <fetcher.Form method="post">
                    <input type="hidden" name="intent" value="remove" />
                    <input type="hidden" name="sku" value={sku} />
                    <s-button
                      type="submit"
                      variant="tertiary"
                      tone="critical"
                      loading={isRemoving && fetcher.formData?.get("sku") === sku}
                    >
                      Odebrat
                    </s-button>
                  </fetcher.Form>
                </s-stack>
              </s-list-item>
            ))}
          </s-unordered-list>
        )}
      </s-section>
    </s-page>
  );
}
