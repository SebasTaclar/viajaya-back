-- AlterTable: Add data JSON column to recaudos for flexible metadata (e.g. dismiss flags)
ALTER TABLE "recaudos" ADD COLUMN "data" JSONB;
