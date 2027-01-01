-- Pagamento de cursos retido até à data da aula. Compras antigas ficam sem data: já foram pagas.
ALTER TABLE "LearnPurchase" ADD COLUMN IF NOT EXISTS "releaseAt" TIMESTAMP(3);
ALTER TABLE "LearnPurchase" ADD COLUMN IF NOT EXISTS "releasedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "LearnPurchase_releasedAt_releaseAt_idx" ON "LearnPurchase"("releasedAt", "releaseAt");
