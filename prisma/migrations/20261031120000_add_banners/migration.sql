-- Seasonal/advertising banners managed by admin/superadmin
CREATE TABLE IF NOT EXISTS "banners" (
  "id" SERIAL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "content" JSONB NOT NULL,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "idx_banners_is_active" ON "banners"("is_active");
