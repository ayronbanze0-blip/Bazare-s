CREATE TABLE IF NOT EXISTS "ContentRemoval" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "targetId" TEXT NOT NULL,
  "excerto" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'REMOVIDO',
  "appeal" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "ContentRemoval_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ContentRemoval_userId_createdAt_idx" ON "ContentRemoval"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "ContentRemoval_status_idx" ON "ContentRemoval"("status");
