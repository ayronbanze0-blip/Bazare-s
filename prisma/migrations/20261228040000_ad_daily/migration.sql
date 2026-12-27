CREATE TABLE "AdDaily" (
    "adId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "views" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "AdDaily_pkey" PRIMARY KEY ("adId", "day")
);
