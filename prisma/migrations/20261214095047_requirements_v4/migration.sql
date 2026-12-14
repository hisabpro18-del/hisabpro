-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "flavorId" TEXT,
ADD COLUMN     "stockAlert" DOUBLE PRECISION,
ADD COLUMN     "stockAlertOn" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "approvedBy" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "cancelReason" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledBy" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "editedAt" TIMESTAMP(3),
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "roundOff" BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "photoUrl" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "totpOn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "totpSecret" TEXT NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE "Flavor" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Flavor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SaleRevision" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "before" TEXT NOT NULL,
    "after" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL DEFAULT '',
    "userId" TEXT,
    "userName" TEXT NOT NULL DEFAULT '',
    "approvedBy" TEXT NOT NULL DEFAULT '',
    "deviceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "SaleRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FollowUp" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "partyId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'NOTE',
    "note" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "nextDate" TIMESTAMP(3),
    "date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" TEXT,
    "userName" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "FollowUp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Backup" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'AUTO',
    "status" TEXT NOT NULL DEFAULT 'OK',
    "rows" INTEGER NOT NULL DEFAULT 0,
    "rawBytes" INTEGER NOT NULL DEFAULT 0,
    "bytes" INTEGER NOT NULL DEFAULT 0,
    "sha256" TEXT NOT NULL DEFAULT '',
    "data" BYTEA,
    "error" TEXT NOT NULL DEFAULT '',
    "userName" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Backup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Flavor_tenantId_idx" ON "Flavor"("tenantId");

-- CreateIndex
CREATE INDEX "SaleRevision_tenantId_saleId_idx" ON "SaleRevision"("tenantId", "saleId");

-- CreateIndex
CREATE INDEX "SaleRevision_tenantId_createdAt_idx" ON "SaleRevision"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "FollowUp_tenantId_partyId_idx" ON "FollowUp"("tenantId", "partyId");

-- CreateIndex
CREATE INDEX "Backup_tenantId_createdAt_idx" ON "Backup"("tenantId", "createdAt");

-- desktop PCs sync flavours, bill edit history and customer follow-ups like every other business table
-- (src/sync/registry.js); Backup stays on the server only, so it has no trigger
CREATE TRIGGER hp_sync_log AFTER INSERT OR UPDATE ON "Flavor" FOR EACH ROW EXECUTE FUNCTION hp_sync_log();
CREATE TRIGGER hp_sync_log AFTER INSERT OR UPDATE ON "SaleRevision" FOR EACH ROW EXECUTE FUNCTION hp_sync_log();
CREATE TRIGGER hp_sync_log AFTER INSERT OR UPDATE ON "FollowUp" FOR EACH ROW EXECUTE FUNCTION hp_sync_log();

-- Low stock alert: no automatic quantity any more (it was 10 for every new product). A level the shop changed from
-- that default is kept as the product's alert quantity; products still at the old default 10 start with no alert.
UPDATE "Product" SET "stockAlert" = "reorderLevel", "updatedAt" = CURRENT_TIMESTAMP
WHERE "reorderLevel" > 0 AND "reorderLevel" <> 10 AND "type" NOT IN ('SERVICE', 'VARIANT') AND "deletedAt" IS NULL;

-- New permission keys (public/js/shared/permissions.js). Managers and cashiers keep what they could do before:
-- cost prices with stock / purchase / report access, godowns with stock access, vendors with customers & vendors or
-- purchases, the udhaar ledger with customers & vendors or finance, export with reports, and a manager who could do
-- returns can also edit and cancel bills. Cashiers get nothing new (khata and balances are now off for them).
UPDATE "User" u SET "permissions" = (
    SELECT COALESCE(jsonb_agg(DISTINCT x.k ORDER BY x.k), '[]'::jsonb)::text FROM (
        SELECT jsonb_array_elements_text(u."permissions"::jsonb) AS k
        UNION SELECT 'cost.view' WHERE u."permissions"::jsonb ?| array['reports.view', 'inventory.add', 'inventory.edit', 'purchases.manage']
        UNION SELECT 'data.export' WHERE u."permissions"::jsonb ? 'reports.view'
        UNION SELECT 'godowns.manage' WHERE u."permissions"::jsonb ?| array['inventory.add', 'inventory.edit']
        UNION SELECT 'vendors.manage' WHERE u."permissions"::jsonb ?| array['parties.manage', 'purchases.manage']
        UNION SELECT 'khata.view' WHERE u."permissions"::jsonb ?| array['parties.manage', 'finance.manage']
        UNION SELECT 'sales.edit' WHERE u."role" = 'MANAGER' AND u."permissions"::jsonb ? 'sales.delete'
        UNION SELECT 'sales.cancel' WHERE u."role" = 'MANAGER' AND u."permissions"::jsonb ? 'sales.delete'
    ) x
), "updatedAt" = CURRENT_TIMESTAMP
WHERE u."role" IN ('MANAGER', 'CASHIER') AND u."permissions" LIKE '[%';
