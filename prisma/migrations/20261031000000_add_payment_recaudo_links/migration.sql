-- Link purchases to CRM clients and recaudos to their payment (idempotency key)
ALTER TABLE "purchases" ADD COLUMN IF NOT EXISTS "client_id" INTEGER;

ALTER TABLE "recaudos" ADD COLUMN IF NOT EXISTS "purchase_id" INTEGER;

-- Foreign keys (guarded: table recaudos was created outside migration history)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'purchases_client_id_fkey'
  ) THEN
    ALTER TABLE "purchases"
      ADD CONSTRAINT "purchases_client_id_fkey"
      FOREIGN KEY ("client_id") REFERENCES "clients"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'recaudos_purchase_id_fkey'
  ) THEN
    ALTER TABLE "recaudos"
      ADD CONSTRAINT "recaudos_purchase_id_fkey"
      FOREIGN KEY ("purchase_id") REFERENCES "purchases"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Unique purchase_id: one approved payment = one recaudo (idempotency)
CREATE UNIQUE INDEX IF NOT EXISTS "recaudos_purchase_id_key" ON "recaudos"("purchase_id");

CREATE INDEX IF NOT EXISTS "idx_purchases_client_id" ON "purchases"("client_id");
