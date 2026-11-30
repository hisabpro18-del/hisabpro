-- AlterTable
ALTER TABLE "LedgerEntry" ADD COLUMN     "docNo" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "StockMovement" ADD COLUMN     "locationId" TEXT;

-- CreateTable
CREATE TABLE "Location" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'GODOWN',
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL DEFAULT '',
    "city" TEXT NOT NULL DEFAULT '',
    "contact" TEXT NOT NULL DEFAULT '',
    "phone" TEXT NOT NULL DEFAULT '',
    "notes" TEXT NOT NULL DEFAULT '',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Location_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockSlip" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "locationId" TEXT,
    "toLocationId" TEXT,
    "destination" TEXT NOT NULL DEFAULT '',
    "sender" TEXT NOT NULL DEFAULT '',
    "biltyNo" TEXT NOT NULL DEFAULT '',
    "note" TEXT NOT NULL DEFAULT '',
    "date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" TEXT,
    "userName" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "StockSlip_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Attachment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "refType" TEXT NOT NULL,
    "refId" TEXT NOT NULL,
    "mime" TEXT NOT NULL DEFAULT 'image/jpeg',
    "data" BYTEA NOT NULL,
    "bytes" INTEGER NOT NULL,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Attachment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Location_tenantId_kind_idx" ON "Location"("tenantId", "kind");

-- CreateIndex
CREATE INDEX "StockSlip_tenantId_date_idx" ON "StockSlip"("tenantId", "date");

-- CreateIndex
CREATE INDEX "StockSlip_tenantId_locationId_idx" ON "StockSlip"("tenantId", "locationId");

-- CreateIndex
CREATE INDEX "Attachment_tenantId_refId_idx" ON "Attachment"("tenantId", "refId");

-- CreateIndex
CREATE INDEX "StockMovement_tenantId_locationId_idx" ON "StockMovement"("tenantId", "locationId");

-- desktop PCs sync godowns / addas and stock slips like every other business table (see src/sync/registry.js);
-- Attachment (phone photos) stays on the server only, so it has no trigger
CREATE TRIGGER hp_sync_log AFTER INSERT OR UPDATE ON "Location" FOR EACH ROW EXECUTE FUNCTION hp_sync_log();
CREATE TRIGGER hp_sync_log AFTER INSERT OR UPDATE ON "StockSlip" FOR EACH ROW EXECUTE FUNCTION hp_sync_log();
