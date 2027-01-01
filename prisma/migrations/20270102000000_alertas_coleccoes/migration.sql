CREATE TABLE "Alerta" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "tipo" TEXT NOT NULL,
  "chave" TEXT NOT NULL,
  "productId" TEXT,
  "termo" TEXT,
  "preco" DOUBLE PRECISION,
  "verificadoEm" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Alerta_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Alerta_userId_tipo_chave_key" ON "Alerta"("userId", "tipo", "chave");
CREATE INDEX "Alerta_verificadoEm_idx" ON "Alerta"("verificadoEm");
ALTER TABLE "Alerta" ADD CONSTRAINT "Alerta_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "Coleccao" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "nome" TEXT NOT NULL,
  "itens" JSONB NOT NULL,
  "codigo" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Coleccao_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Coleccao_codigo_key" ON "Coleccao"("codigo");
CREATE UNIQUE INDEX "Coleccao_userId_nome_key" ON "Coleccao"("userId", "nome");
ALTER TABLE "Coleccao" ADD CONSTRAINT "Coleccao_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
