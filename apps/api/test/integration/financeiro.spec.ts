import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PIN, ApiClient, adminClient, newId, seedProduct, startApp, TestContext } from './helpers';

/**
 * Fluxo de caixa e resultado do mês (DRE) num cenário fechado, com os números conferidos à mão:
 * venda em dinheiro com troco, cartões com taxa e prazo, PIX com desconto, fiado com recebimento,
 * venda cancelada, devolução em dinheiro, perda de estoque e contas a pagar (paga, a vencer e vencida).
 */
let ctx: TestContext;
let admin: ApiClient;
const pin = { headers: { 'x-operation-pin': ADMIN_PIN } };

/** Dia local (o mesmo cálculo da API, no mesmo computador). */
const localIso = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
const day = (offset: number) => localIso(new Date(Date.now() + offset * 86_400_000));
const today = day(0);

let flow: any;
let result: any;

beforeAll(async () => {
  ctx = await startApp();
  admin = await adminClient(ctx.baseUrl);
  const methods = (await admin.get('/payment-methods')).body as { id: string; code: string | null }[];
  const method = (code: string) => methods.find((m) => m.code === code)!.id;
  const set = async (code: string, feePercent: number, settlementDays: number) =>
    expect((await admin.patch(`/payment-methods/${method(code)}`, { feePercent, settlementDays })).status).toBe(200);
  await set('CASH', 0, 0);
  await set('PIX', 0, 0);
  await set('CREDIT_CARD', 3.5, 30);
  await set('DEBIT_CARD', 1.99, 1);
  expect((await admin.patch('/settings', { credit: { firstDueDays: 20 } })).status).toBe(200);

  // Custo = metade do preço (seedProduct): A custa 5, B custa 6,25.
  const a = await seedProduct(ctx.prisma, { name: 'Produto A', sku: 'FINA', salePrice: 10, stock: 100 });
  const b = await seedProduct(ctx.prisma, { name: 'Produto B', sku: 'FINB', salePrice: 12.5, stock: 100 });
  const customer = await ctx.prisma.customer.create({ data: { name: 'Cliente do fiado', creditLimit: 1000 } });
  const session = (await admin.post('/cash/open', { terminal: 'FIN-1', openingAmount: 100 })).body.id as string;

  const sell = async (items: { productId: string; quantity: number; unitPrice: number }[], payments: { methodId: string; amount: number }[], extra = {}) => {
    const response = await admin.post('/sales', { id: newId(), sessionId: session, occurredAt: new Date().toISOString(), items, payments, ...extra });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.sale as { id: string; items: { id: string }[] };
  };
  const s1 = await sell([{ productId: a.id, quantity: 2, unitPrice: 10 }], [{ methodId: method('CASH'), amount: 50 }]); // troco 30
  await sell([{ productId: b.id, quantity: 3, unitPrice: 12.5 }], [{ methodId: method('CREDIT_CARD'), amount: 37.5 }]);
  await sell([{ productId: a.id, quantity: 1, unitPrice: 10 }], [{ methodId: method('DEBIT_CARD'), amount: 10 }]);
  await sell([{ productId: b.id, quantity: 2, unitPrice: 12.5 }], [{ methodId: method('ON_ACCOUNT'), amount: 25 }], { customerId: customer.id });
  const canceled = await sell([{ productId: a.id, quantity: 1, unitPrice: 10 }], [{ methodId: method('CASH'), amount: 10 }]);
  expect((await admin.post(`/sales/${canceled.id}/cancel`, { reason: 'Teste' })).status).toBe(200);
  await sell([{ productId: a.id, quantity: 3, unitPrice: 10 }], [{ methodId: method('PIX'), amount: 25 }], { orderDiscount: { type: 'AMOUNT', value: 5 } });

  const returned = await admin.post('/returns', {
    id: newId(),
    saleId: s1.id,
    sessionId: session,
    items: [{ saleItemId: s1.items[0].id, quantity: 1, restock: true }],
    refundMethod: 'CASH',
    reason: 'Teste',
  });
  expect(returned.status, JSON.stringify(returned.body)).toBe(201);
  expect((await admin.request('POST', '/stock/exits', { productId: b.id, type: 'OUT_LOSS', quantity: 1, note: 'Quebra' }, pin)).status).toBe(201);
  expect((await admin.post('/receipts', { id: newId(), sessionId: session, customerId: customer.id, methodId: method('CASH'), amount: 10 })).status).toBe(201);

  const category = (await admin.post('/expense-categories', { name: 'Aluguel' })).body.id as string;
  const payable = async (amount: number, dueDate: string) => {
    const created = await admin.post('/payables', { description: 'Conta', categoryId: category, amount, dueDate });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body[0].id as string;
  };
  await payable(500, today);
  const paid = await payable(120, today);
  expect((await admin.post(`/payables/${paid}/pay`, { paidAt: today, paidAmount: 120, paymentMethodName: 'PIX' })).status).toBe(200);
  await payable(80, day(-2));

  // Alterações feitas depois dos lançamentos não reescrevem o custo da perda nem as taxas e os prazos históricos.
  await set('CREDIT_CARD', 9, 1);
  await ctx.prisma.product.update({ where: { id: b.id }, data: { costPrice: 42 } });
  const flowResponse = await admin.get(`/finance/cash-flow?from=${day(-10)}&to=${day(30)}`);
  const resultResponse = await admin.get(`/finance/result?from=${day(-10)}&to=${today}`);
  expect(flowResponse.status, JSON.stringify(flowResponse.body)).toBe(200);
  expect(resultResponse.status, JSON.stringify(resultResponse.body)).toBe(200);
  flow = flowResponse.body;
  result = resultResponse.body;
}, 120_000);
afterAll(() => ctx?.close());

const category = (list: { category: string; realized: number; projected: number }[], name: string) => list.find((c) => c.category === name);

describe('resultado do período (DRE)', () => {
  it('vendas, descontos, devolução, CMV, taxas, perdas e despesas', () => {
    expect(result.salesCount).toBe(5); // a cancelada não entra
    expect(result.lines).toEqual({
      grossSales: 122.5, // 20 + 37,50 + 10 + 25 + 30
      discounts: 5,
      sales: 117.5,
      returns: 10,
      netRevenue: 107.5,
      cmv: 56.25, // 10 + 18,75 + 5 + 12,50 + 15 − 5 (unidade devolvida ao estoque)
      grossProfit: 51.25,
      grossMargin: 47.7,
      cardFees: 1.51, // crédito 1,31 (3,5% de 37,50) + débito 0,20 (1,99% de 10)
      losses: 6.25,
      expenses: 700,
      result: -656.51,
      resultMargin: -610.7,
    });
    expect(result.expenses).toEqual([{ category: 'Aluguel', amount: 700, percent: 651.2 }]);
    expect(result.info.openReceivables).toBe(15); // 25 no fiado − 10 recebidos
  });
});

describe('fluxo de caixa', () => {
  it('entradas pelo líquido e no prazo de cada forma; troco, devolução, fiado e contas', () => {
    expect(flow.cardFees).toBe(1.51);
    expect(flow.overdue).toEqual({ receivables: 0, payables: 80 });
    const inflow = flow.categories.in;
    expect(category(inflow, 'Vendas · Dinheiro')).toMatchObject({ realized: 20 }); // 50 entregues − 30 de troco
    expect(category(inflow, 'Vendas · PIX')).toMatchObject({ realized: 25 });
    expect(category(inflow, 'Vendas · Cartão de débito')).toMatchObject({ projected: 9.8 }); // amanhã, sem a taxa
    expect(category(inflow, 'Vendas · Cartão de crédito')).toMatchObject({ projected: 36.19 }); // em 30 dias
    expect(category(inflow, 'Fiado recebido')).toMatchObject({ realized: 10 });
    expect(category(inflow, 'Fiado a receber')).toMatchObject({ projected: 15 }); // vence em 20 dias
    const outflow = flow.categories.out;
    expect(category(outflow, 'Devoluções a clientes')).toMatchObject({ realized: 10 });
    expect(category(outflow, 'Aluguel')).toMatchObject({ realized: 120, projected: 500 });
    expect(flow.days.find((d: { date: string }) => d.date === day(30))).toMatchObject({ inProjected: 36.19 });
  });

  it('período que começa depois da venda ainda recebe o cartão pelo prazo gravado nela', async () => {
    // A venda no crédito de hoje cai em 30 dias, mas o cartão passou a ter prazo de 1 dia depois dela:
    // a consulta precisa voltar o suficiente para achar a venda pelo prazo que valia quando foi feita.
    const later = (await admin.get(`/finance/cash-flow?from=${day(5)}&to=${day(40)}`)).body;
    expect(category(later.categories.in, 'Vendas · Cartão de crédito')).toMatchObject({ projected: 36.19 });
    expect(later.days.find((d: { date: string }) => d.date === day(30))).toMatchObject({ inProjected: 36.19 });
  });
});
