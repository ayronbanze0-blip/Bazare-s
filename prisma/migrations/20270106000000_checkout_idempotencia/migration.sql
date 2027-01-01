-- Chave de repetição do POST /orders: o mesmo envio não cria encomendas duas vezes.
CREATE TABLE IF NOT EXISTS "CheckoutRequest" (
  "userId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "orderIds" TEXT[],
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CheckoutRequest_pkey" PRIMARY KEY ("userId", "key")
);
