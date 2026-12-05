-- O turno fica com o aparelho que o abriu: a sangria ou o suprimento sem confirmação do servidor só existe
-- nele, então só ele lança sangria e suprimento e fecha o caixa. Outro aparelho assume o turno por
-- transferência, com a gaveta contada e a autorização de um supervisor. Turnos já abertos ficam sem
-- aparelho (o primeiro aparelho que mexer na gaveta fica com eles).
ALTER TABLE "cash_sessions" ADD COLUMN "deviceId" UUID;

CREATE TABLE "cash_transfers" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "fromDeviceId" UUID,
    "toDeviceId" UUID NOT NULL,
    "expectedCash" DECIMAL(12,2) NOT NULL,
    "countedCash" DECIMAL(12,2) NOT NULL,
    "difference" DECIMAL(12,2) NOT NULL,
    "note" TEXT,
    "userId" UUID NOT NULL,
    "authorizedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_transfers_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "cash_transfers_sessionId_idx" ON "cash_transfers"("sessionId");
CREATE INDEX "cash_transfers_userId_idx" ON "cash_transfers"("userId");
CREATE INDEX "cash_transfers_authorizedById_idx" ON "cash_transfers"("authorizedById");

ALTER TABLE "cash_transfers" ADD CONSTRAINT "cash_transfers_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "cash_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "cash_transfers" ADD CONSTRAINT "cash_transfers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "cash_transfers" ADD CONSTRAINT "cash_transfers_authorizedById_fkey" FOREIGN KEY ("authorizedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
