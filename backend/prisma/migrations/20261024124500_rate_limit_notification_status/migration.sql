-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('PENDING', 'SKIPPED', 'SENT', 'FAILED');

-- AlterTable
ALTER TABLE "rate_limit_events" ADD COLUMN     "notification_error" TEXT,
ADD COLUMN     "notification_status" "NotificationStatus" NOT NULL DEFAULT 'PENDING';

-- CreateIndex
CREATE INDEX "rate_limit_events_notification_status_created_at_idx" ON "rate_limit_events"("notification_status", "created_at");
