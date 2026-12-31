-- Tipo de actividade e voz do Bazar. Vazio = bazar antigo, comporta-se como antes.
ALTER TABLE "Bazar" ADD COLUMN IF NOT EXISTS "estilo" TEXT;
ALTER TABLE "Bazar" ADD COLUMN IF NOT EXISTS "voz" TEXT;
