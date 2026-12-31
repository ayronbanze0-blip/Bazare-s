CREATE TABLE "ServiceRequest" (
  "id" TEXT NOT NULL,
  "serviceId" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "providerId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "date" TIMESTAMP(3),
  "note" TEXT NOT NULL,
  "price" DOUBLE PRECISION,
  "status" TEXT NOT NULL DEFAULT 'PENDENTE',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ServiceRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ServiceRequest_clientId_idx" ON "ServiceRequest"("clientId");
CREATE INDEX "ServiceRequest_providerId_idx" ON "ServiceRequest"("providerId");
