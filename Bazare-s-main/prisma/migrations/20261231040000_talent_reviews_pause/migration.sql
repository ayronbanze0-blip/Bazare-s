ALTER TABLE "AdCampaign" ADD COLUMN IF NOT EXISTS "pausedAt" TIMESTAMP(3);
ALTER TABLE "ServiceRequest" ADD COLUMN IF NOT EXISTS "rating" INTEGER, ADD COLUMN IF NOT EXISTS "review" TEXT;
CREATE TABLE IF NOT EXISTS "TalentProfile" (
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "zone" TEXT NOT NULL,
  "skills" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "consentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TalentProfile_pkey" PRIMARY KEY ("userId")
);
CREATE INDEX IF NOT EXISTS "TalentProfile_zone_idx" ON "TalentProfile"("zone");
