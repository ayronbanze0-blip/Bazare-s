CREATE TABLE "ProductDetail" (
  "productId" TEXT NOT NULL,
  "subcategory" TEXT,
  "brand" TEXT,
  "model" TEXT,
  "sku" TEXT,
  "dimensions" TEXT,
  "deliveryTime" TEXT,
  "warranty" TEXT,
  "returnPolicy" TEXT,
  "weightGrams" INTEGER,
  CONSTRAINT "ProductDetail_pkey" PRIMARY KEY ("productId"),
  CONSTRAINT "ProductDetail_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
