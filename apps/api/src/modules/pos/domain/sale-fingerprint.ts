/**
 * Impressão digital de uma venda enviada pelo caixa — domínio puro.
 *
 * O id da venda é gerado no caixa e torna o envio idempotente: o reenvio da MESMA venda (fila offline,
 * programa que fechou no meio, resposta perdida) devolve a que já foi gravada. Mas o id sozinho não diz
 * se é a mesma venda: um cupom aberto em duas abas, ou guardado de novo depois de finalizado, pode
 * chegar com o mesmo id e outros itens ou pagamentos. Responder "já registrada" nesse caso esconderia
 * uma venda paga que não entrou. A impressão digital cobre o que define a venda (turno, hora, itens,
 * descontos, pagamentos e cliente) e deixa de fora o que muda legitimamente entre um envio e outro
 * (comprovante do operador, marca de offline, conciliação).
 */
import { createHash } from 'node:crypto';

interface FingerprintDiscount {
  type: string;
  value: number;
}

export interface FingerprintInput {
  sessionId: string;
  occurredAt: Date | string;
  items: {
    productId: string;
    quantity: number;
    unitPrice: number;
    labelPrice?: number | null;
    discount?: FingerprintDiscount | null;
    kitComponents?: { productId: string; quantity: number }[] | null;
  }[];
  orderDiscount?: FingerprintDiscount | null;
  payments: { methodId?: string | null; method?: string | null; amount: number; storeCreditId?: string | null; installments?: number | null }[];
  customerId?: string | null;
  customerDocument?: string | null;
}

const cents = (value: number | null | undefined) => (value === undefined || value === null ? null : Math.round(value * 100));
const milli = (value: number) => Math.round(value * 1000);
const discount = (d?: FingerprintDiscount | null) => (d && d.value > 0 ? [d.type, cents(d.value)] : null);

export function saleFingerprint(sale: FingerprintInput): string {
  const canonical = {
    session: sale.sessionId,
    at: new Date(sale.occurredAt).toISOString(),
    items: sale.items.map((item) => [
      item.productId,
      milli(item.quantity),
      cents(item.unitPrice),
      cents(item.labelPrice),
      discount(item.discount),
      item.kitComponents ? [...item.kitComponents].map((c) => [c.productId, milli(c.quantity)]).sort() : null,
    ]),
    order: discount(sale.orderDiscount),
    payments: sale.payments.map((p) => [p.methodId ?? `codigo:${p.method ?? ''}`, cents(p.amount), p.storeCreditId ?? null, p.installments ?? null]),
    customer: sale.customerId ?? null,
    document: sale.customerDocument ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
