-- CreateTable
CREATE TABLE "SkuConfig" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "InventoryCache" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "inventoryItemId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "SkuConfig_shop_idx" ON "SkuConfig"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "SkuConfig_shop_sku_key" ON "SkuConfig"("shop", "sku");

-- CreateIndex
CREATE INDEX "InventoryCache_shop_idx" ON "InventoryCache"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "InventoryCache_shop_inventoryItemId_locationId_key" ON "InventoryCache"("shop", "inventoryItemId", "locationId");
