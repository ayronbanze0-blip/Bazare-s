CREATE TABLE "BusinessMember" ("ownerId" TEXT NOT NULL, "memberId" TEXT NOT NULL, "role" TEXT NOT NULL, "accepted" BOOLEAN NOT NULL DEFAULT false, PRIMARY KEY ("ownerId","memberId"));
CREATE INDEX "BusinessMember_memberId_idx" ON "BusinessMember"("memberId");
CREATE TABLE "VerificationDocument" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "tipo" TEXT NOT NULL, "mime" TEXT NOT NULL, "data" BYTEA NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "VerificationDocument_userId_tipo_key" ON "VerificationDocument"("userId","tipo");
