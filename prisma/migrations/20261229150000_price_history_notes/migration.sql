CREATE TABLE "PriceChange" ("id" TEXT NOT NULL, "productId" TEXT NOT NULL, "oldPrice" DOUBLE PRECISION NOT NULL, "newPrice" DOUBLE PRECISION NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "PriceChange_pkey" PRIMARY KEY ("id"));
CREATE INDEX "PriceChange_productId_idx" ON "PriceChange"("productId");
CREATE TABLE "CustomerNote" ("sellerId" TEXT NOT NULL, "buyerId" TEXT NOT NULL, "note" TEXT NOT NULL, CONSTRAINT "CustomerNote_pkey" PRIMARY KEY ("sellerId","buyerId"));
