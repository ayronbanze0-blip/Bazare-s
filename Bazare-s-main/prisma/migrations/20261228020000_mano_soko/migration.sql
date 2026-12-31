CREATE TABLE "AlertaVaga" ("userId" TEXT NOT NULL, "termo" TEXT, "zone" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "AlertaVaga_pkey" PRIMARY KEY ("userId"));
UPDATE "User" SET "name" = 'Mano Soko' WHERE "isBazarBot" = true;
