-- Cada composição que um kit já teve e quando valeu: a venda feita sem internet e enviada depois de o
-- kit mudar só baixa uma composição que o kit realmente teve.
CREATE TABLE "kit_composition_versions" (
    "id" UUID NOT NULL,
    "kitId" UUID NOT NULL,
    "components" JSONB NOT NULL,
    "validFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "validTo" TIMESTAMP(3),

    CONSTRAINT "kit_composition_versions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "kit_composition_versions_kitId_validFrom_idx" ON "kit_composition_versions"("kitId", "validFrom");

ALTER TABLE "kit_composition_versions" ADD CONSTRAINT "kit_composition_versions_kitId_fkey" FOREIGN KEY ("kitId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A composição atual de cada kit vale desde o cadastro dele (as anteriores não eram guardadas).
-- O mesmo comando reconstrói a tabela ao restaurar um backup de versão anterior (apps/desktop/src/backup.mjs).
INSERT INTO "kit_composition_versions" ("id", "kitId", "components", "validFrom")
SELECT gen_random_uuid(), p.id,
       jsonb_agg(jsonb_build_object('productId', k."componentId", 'quantity', k.quantity) ORDER BY k."componentId"),
       p."createdAt"
FROM "products" p
JOIN "kit_components" k ON k."kitId" = p.id
WHERE p."isKit"
GROUP BY p.id, p."createdAt";

-- Vendas e movimentações descartadas da fila do caixa antes de serem gravadas.
CREATE TYPE "DiscardedOperationKind" AS ENUM ('SALE', 'STOCK_MOVEMENT');

CREATE TABLE "discarded_operations" (
    "id" UUID NOT NULL,
    "kind" "DiscardedOperationKind" NOT NULL,
    "discardedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discarded_operations_pkey" PRIMARY KEY ("id")
);
