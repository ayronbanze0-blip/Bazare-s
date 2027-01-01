CREATE TABLE "JobCv" (
  "applicationId" TEXT NOT NULL,
  "data" BYTEA NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobCv_pkey" PRIMARY KEY ("applicationId")
);
ALTER TABLE "JobCv" ADD CONSTRAINT "JobCv_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "JobApplication"("id") ON DELETE CASCADE ON UPDATE CASCADE;
