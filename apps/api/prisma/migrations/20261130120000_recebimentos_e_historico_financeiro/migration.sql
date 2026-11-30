ALTER TABLE "purchase_requests" ADD COLUMN "receivedQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0;

-- Reconstitui entregas de notas já lançadas para solicitações que continuam abertas.
WITH delivered AS (
  SELECT r.id, SUM(ROUND(i.quantity * i.factor, 3)) AS quantity
  FROM "purchase_requests" r
  JOIN "purchase_invoice_items" i ON i."productId" = r."productId"
  JOIN "purchase_invoices" n ON n.id = i."invoiceId" AND n."finalizedAt" >= r."createdAt"
  WHERE r.status IN ('PENDING', 'ORDERED') AND n.status = 'FINALIZED'
  GROUP BY r.id
)
UPDATE "purchase_requests" r
SET "receivedQuantity" = LEAST(r."suggestedQuantity", d.quantity)
FROM delivered d WHERE r.id = d.id;

ALTER TABLE "sale_payments" ADD COLUMN "feePercent" DECIMAL(5,2), ADD COLUMN "settlementDays" INTEGER;
ALTER TABLE "customer_receipts" ADD COLUMN "feePercent" DECIMAL(5,2), ADD COLUMN "settlementDays" INTEGER;
ALTER TABLE "stock_movements" ADD COLUMN "unitCost" DECIMAL(14,4);

-- As condições originais dos registros antigos não estão disponíveis.
-- Congela os valores que o relatório usa no momento desta migração.
UPDATE "sale_payments" p
SET "feePercent" = m."feePercent", "settlementDays" = m."settlementDays"
FROM "payment_methods" m WHERE m.id = p."paymentMethodId";

UPDATE "customer_receipts" r
SET "feePercent" = m."feePercent", "settlementDays" = m."settlementDays"
FROM "payment_methods" m WHERE m.id = r."paymentMethodId";

UPDATE "stock_movements" m SET "unitCost" = p."costPrice"
FROM "products" p WHERE p.id = m."productId" AND m.type = 'OUT_LOSS';
