import { HttpStatus } from '@nestjs/common';
import { DiscardedOperationKind, Prisma } from '@prisma/client';
import { AppException, ErrorCode } from '../errors';

type Tx = Prisma.TransactionClient;

const LABELS: Record<DiscardedOperationKind, string> = {
  SALE: 'Esta venda',
  STOCK_MOVEMENT: 'Esta movimentação',
  CASH_MOVEMENT: 'Esta sangria ou suprimento',
};

/**
 * Recusa a gravação de uma operação que já foi descartada da fila do caixa. Chamar com a operação
 * travada (`lockOperation`): o descarte e a gravação dela passam um de cada vez.
 */
export async function assertNotDiscarded(tx: Tx, id: string, kind: DiscardedOperationKind) {
  if (await tx.discardedOperation.findUnique({ where: { id }, select: { id: true } })) {
    throw new AppException(HttpStatus.CONFLICT, `${LABELS[kind]} foi descartada da fila do caixa e não será gravada`, ErrorCode.DISCARDED);
  }
}

/** Marca a operação como descartada (repetir não muda nada). Devolve se a marca é nova. */
export async function markDiscarded(tx: Tx, id: string, kind: DiscardedOperationKind) {
  const { count } = await tx.discardedOperation.createMany({ data: [{ id, kind }], skipDuplicates: true });
  return count > 0;
}
