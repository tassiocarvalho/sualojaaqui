-- Cadeia de integridade da auditoria
ALTER TABLE "audit_logs" ADD COLUMN "seq" INTEGER,
ADD COLUMN "hash" TEXT;

CREATE UNIQUE INDEX "audit_logs_seq_key" ON "audit_logs"("seq");
