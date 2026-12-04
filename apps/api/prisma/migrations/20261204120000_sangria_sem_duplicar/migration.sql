-- Sangria e suprimento com id gerado no caixa: o reenvio de um pedido cuja resposta se perdeu devolve o
-- lançamento já gravado. Desistir de um lançamento sem resposta marca o id, e o envio atrasado é recusado.
ALTER TYPE "DiscardedOperationKind" ADD VALUE 'CASH_MOVEMENT';
