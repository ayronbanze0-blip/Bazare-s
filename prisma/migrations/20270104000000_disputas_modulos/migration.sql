CREATE TABLE IF NOT EXISTS "ModuleDispute" (
  "id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "refId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "titulo" TEXT NOT NULL,
  "valor" DOUBLE PRECISION NOT NULL,
  "reason" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ABERTA',
  "resolution" TEXT,
  "refunded" DOUBLE PRECISION,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "ModuleDispute_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ModuleDispute_type_refId_userId_key" ON "ModuleDispute"("type", "refId", "userId");
CREATE INDEX IF NOT EXISTS "ModuleDispute_status_createdAt_idx" ON "ModuleDispute"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "ModuleDispute_userId_idx" ON "ModuleDispute"("userId");
