ALTER TABLE "Event" ADD COLUMN "maxPerBuyer" INTEGER;
CREATE TABLE "BusinessProfile" (
  "ownerId" TEXT PRIMARY KEY,
  "nome" TEXT NOT NULL,
  "nomeLegal" TEXT,
  "tipo" TEXT,
  "categoria" TEXT,
  "descricao" TEXT,
  "provincia" TEXT,
  "morada" TEXT,
  "telefone" TEXT,
  "email" TEXT,
  "website" TEXT,
  "nuit" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
