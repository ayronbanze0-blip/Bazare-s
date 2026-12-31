CREATE TABLE "AdCampaign" ("id" TEXT PRIMARY KEY, "pedidoId" TEXT NOT NULL, "ownerId" TEXT NOT NULL, "title" TEXT NOT NULL, "text" TEXT NOT NULL, "link" TEXT NOT NULL, "imageUrl" TEXT, "days" INTEGER NOT NULL, "paid" DOUBLE PRECISION NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDENTE', "endsAt" TIMESTAMP(3), "views" INTEGER NOT NULL DEFAULT 0, "clicks" INTEGER NOT NULL DEFAULT 0, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "AdCampaign_pedidoId_key" ON "AdCampaign"("pedidoId");
CREATE INDEX "AdCampaign_status_endsAt_idx" ON "AdCampaign"("status","endsAt");
CREATE INDEX "AdCampaign_ownerId_idx" ON "AdCampaign"("ownerId");
