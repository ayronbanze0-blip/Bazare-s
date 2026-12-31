ALTER TABLE "Community" ADD COLUMN "requirePostApproval" BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE "CommunityPendingPost" ("id" TEXT NOT NULL PRIMARY KEY, "communityId" TEXT NOT NULL, "authorId" TEXT NOT NULL, "text" TEXT NOT NULL, "images" JSONB NOT NULL DEFAULT '[]', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX "CommunityPendingPost_communityId_idx" ON "CommunityPendingPost"("communityId");
CREATE TABLE "CommunityProduct" ("communityId" TEXT NOT NULL, "productId" TEXT NOT NULL, "addedById" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("communityId","productId"));
