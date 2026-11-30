-- O fluxo de caixa consulta o maior prazo de recebimento gravado (MAX): com o índice, é uma leitura só.
CREATE INDEX "sale_payments_settlementDays_idx" ON "sale_payments"("settlementDays");
CREATE INDEX "customer_receipts_settlementDays_idx" ON "customer_receipts"("settlementDays");
