/**
 * Cálculo da venda — domínio puro, sem banco nem framework.
 *
 * Todo dinheiro é tratado em CENTAVOS inteiros: somar R$ 0,10 + R$ 0,20 dá exatamente R$ 0,30.
 * Quantidades têm até 3 casas (venda por quilo).
 *
 *   total do item  = preço × quantidade − desconto do item
 *                    (etiqueta da balança no modo preço: o valor impresso − desconto do item)
 *   subtotal       = Σ totais dos itens
 *   total da venda = subtotal − desconto no total
 *   troco          = pago − total   (só pode sair de forma que aceita troco, como o dinheiro)
 */

export type DiscountKind = 'AMOUNT' | 'PERCENT';

export interface Discount {
  type: DiscountKind;
  /** R$ (AMOUNT) ou % (PERCENT). */
  value: number;
}

export interface SaleItemInput {
  quantity: number;
  unitPrice: number;
  discount?: Discount | null;
  /** Valor impresso na etiqueta da balança (modo preço): é o que o cliente paga pelo item. */
  labelPrice?: number | null;
}

export interface CalculatedItem {
  grossCents: number;
  discountCents: number;
  totalCents: number;
}

export interface SaleTotals {
  items: CalculatedItem[];
  grossCents: number;
  itemsDiscountCents: number;
  /** Soma dos itens já com os descontos de item. */
  subtotalCents: number;
  orderDiscountCents: number;
  totalCents: number;
  /** Maior percentual de desconto concedido (item ou total) — usado no controle de permissão. */
  maxDiscountPercent: number;
}

export class SaleRuleError extends Error {}

export const toCents = (reais: number) => Math.round(reais * 100);
export const fromCents = (cents: number) => cents / 100;

/** Valor do desconto em centavos, nunca maior que a base nem negativo. */
export function discountCents(baseCents: number, discount?: Discount | null): number {
  if (!discount || discount.value <= 0 || baseCents <= 0) return 0;
  if (discount.type === 'PERCENT') {
    if (discount.value > 100) throw new SaleRuleError('O desconto não pode passar de 100%');
    return Math.min(Math.round((baseCents * discount.value) / 100), baseCents);
  }
  const cents = toCents(discount.value);
  if (cents > baseCents) throw new SaleRuleError('O desconto não pode ser maior que o valor');
  return cents;
}

const percentOf = (partCents: number, baseCents: number) => (baseCents > 0 ? (partCents / baseCents) * 100 : 0);

/**
 * Valor bruto do item. Com etiqueta da balança no modo preço, é o valor impresso: o peso (3 casas)
 * nem sempre dá exatamente esse valor (produto caro: cada grama vale mais de 1 centavo), e o cliente
 * paga o que está na etiqueta. O peso precisa conferir com ele (meio grama de folga mais o
 * arredondamento): etiqueta que não confere não é deste produto nem deste peso.
 */
export function itemGrossCents(item: Pick<SaleItemInput, 'quantity' | 'unitPrice' | 'labelPrice'>): number {
  const unitCents = toCents(item.unitPrice);
  if (item.labelPrice === undefined || item.labelPrice === null) return Math.round(unitCents * item.quantity);
  const labelCents = toCents(item.labelPrice);
  if (!(labelCents > 0) || Math.abs(unitCents * item.quantity - labelCents) > unitCents / 2000 + 1) {
    throw new SaleRuleError('O valor da etiqueta da balança não confere com o peso e o preço do produto');
  }
  return labelCents;
}

export function calculateSale(items: SaleItemInput[], orderDiscount?: Discount | null): SaleTotals {
  if (items.length === 0) throw new SaleRuleError('A venda não tem itens');

  let maxDiscountPercent = 0;
  const calculated = items.map((item) => {
    if (!(item.quantity > 0)) throw new SaleRuleError('Quantidade inválida');
    if (item.unitPrice < 0) throw new SaleRuleError('Preço inválido');
    const grossCents = itemGrossCents(item);
    const itemDiscount = discountCents(grossCents, item.discount);
    maxDiscountPercent = Math.max(maxDiscountPercent, percentOf(itemDiscount, grossCents));
    return { grossCents, discountCents: itemDiscount, totalCents: grossCents - itemDiscount };
  });

  const grossCents = calculated.reduce((sum, item) => sum + item.grossCents, 0);
  const itemsDiscountCents = calculated.reduce((sum, item) => sum + item.discountCents, 0);
  const subtotalCents = grossCents - itemsDiscountCents;
  const orderDiscountCents = discountCents(subtotalCents, orderDiscount);
  maxDiscountPercent = Math.max(maxDiscountPercent, percentOf(orderDiscountCents, subtotalCents));

  return {
    items: calculated,
    grossCents,
    itemsDiscountCents,
    subtotalCents,
    orderDiscountCents,
    totalCents: subtotalCents - orderDiscountCents,
    maxDiscountPercent: Math.round(maxDiscountPercent * 100) / 100,
  };
}

export interface PaymentInput {
  amount: number;
  /** A forma aceita receber mais que o devido e dar troco (configurável; padrão: só o dinheiro). */
  allowsChange: boolean;
}

export interface Settlement {
  paidCents: number;
  changeCents: number;
}

/**
 * Confere os pagamentos (podem ser vários na mesma venda, ex.: R$ 20 em dinheiro + R$ 30 no PIX):
 *  - a soma precisa cobrir o total;
 *  - só formas que aceitam troco (o dinheiro, por padrão) podem passar do que falta pagar.
 */
export function settlePayments(totalCents: number, payments: PaymentInput[]): Settlement {
  if (payments.length === 0) throw new SaleRuleError('Informe a forma de pagamento');
  if (payments.some((p) => !(p.amount > 0))) throw new SaleRuleError('Valor de pagamento inválido');

  const paidCents = payments.reduce((sum, p) => sum + toCents(p.amount), 0);
  if (paidCents < totalCents) throw new SaleRuleError('O valor pago não cobre o total da venda');

  const changeCents = paidCents - totalCents;
  const changeableCents = payments.filter((p) => p.allowsChange).reduce((sum, p) => sum + toCents(p.amount), 0);
  if (changeCents > changeableCents) {
    throw new SaleRuleError('Troco só pode ser dado em dinheiro: o valor nas outras formas passa do total');
  }
  return { paidCents, changeCents };
}
