CREATE TABLE IF NOT EXISTS "Service" (
  "id" TEXT NOT NULL,
  "slug" TEXT,
  "sellerId" TEXT NOT NULL,
  "publisherName" TEXT,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "price" DOUBLE PRECISION NOT NULL,
  "deliveryTime" TEXT,
  "images" JSONB NOT NULL DEFAULT '[]',
  "active" BOOLEAN NOT NULL DEFAULT true,
  "views" INTEGER NOT NULL DEFAULT 0,
  "featuredUntil" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Service_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "Service_slug_key" ON "Service"("slug");
CREATE INDEX IF NOT EXISTS "Service_sellerId_idx" ON "Service"("sellerId");
CREATE INDEX IF NOT EXISTS "Service_active_createdAt_idx" ON "Service"("active", "createdAt");

-- Os serviços que eram produtos passam para a tabela própria, com o mesmo id (os pedidos continuam ligados).
INSERT INTO "Service" ("id","slug","sellerId","publisherName","name","description","price","deliveryTime","images","active","views","featuredUntil","createdAt","updatedAt")
SELECT p."id", p."slug", p."sellerId", p."publisherName", p."name", p."description", p."price", d."deliveryTime",
  COALESCE((SELECT jsonb_agg(jsonb_build_object('url', i."url", 'publicId', i."publicId") ORDER BY i."order") FROM "ProductImage" i WHERE i."productId" = p."id"), '[]'::jsonb),
  p."active" AND p."moderationStatus" = 'APPROVED', p."views", p."featuredUntil", p."createdAt", p."updatedAt"
FROM "Product" p LEFT JOIN "ProductDetail" d ON d."productId" = p."id"
WHERE p."category" = 'Serviços'
ON CONFLICT ("id") DO NOTHING;

-- Os registos antigos ficam guardados (histórico), mas saem da loja e dos carrinhos.
DELETE FROM "CartItem" WHERE "productId" IN (SELECT "id" FROM "Product" WHERE "category" = 'Serviços');
UPDATE "Product" SET "active" = false, "featured" = false WHERE "category" = 'Serviços';
