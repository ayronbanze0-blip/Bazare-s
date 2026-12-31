CREATE TABLE "LearnItem" ("id" TEXT PRIMARY KEY, "sellerId" TEXT NOT NULL, "type" TEXT NOT NULL, "title" TEXT NOT NULL, "description" TEXT NOT NULL, "price" DOUBLE PRECISION NOT NULL, "seats" INTEGER, "sold" INTEGER NOT NULL DEFAULT 0, "startsAt" TIMESTAMP(3), "content" TEXT NOT NULL, "active" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX "LearnItem_active_createdAt_idx" ON "LearnItem"("active","createdAt");
CREATE TABLE "LearnPurchase" ("id" TEXT PRIMARY KEY, "itemId" TEXT NOT NULL REFERENCES "LearnItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE, "buyerId" TEXT NOT NULL, "price" DOUBLE PRECISION NOT NULL, "fee" DOUBLE PRECISION NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "LearnPurchase_itemId_buyerId_key" ON "LearnPurchase"("itemId","buyerId");
CREATE INDEX "LearnPurchase_buyerId_idx" ON "LearnPurchase"("buyerId");
