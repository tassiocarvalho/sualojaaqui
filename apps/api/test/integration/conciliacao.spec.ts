import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PIN, ApiClient, adminClient, createUser, newId, seedProduct, startApp, TestContext } from './helpers';

/**
 * Venda da fila que não pode ser confirmada como foi enviada: o kit mudou (ou o caixa não mandou a
 * composição, nas versões antigas) e a forma de pagamento mudou ou foi excluída entre a venda e o reenvio.
 * O estoque só se move pelo que o gerente validou, e o pagamento fica como foi cobrado no balcão.
 */
let ctx: TestContext;
let admin: ApiClient;
let ana: { client: ApiClient; id: string };
let manager: ApiClient;
let cashId: string;
let sessionId: string;
const pin = { headers: { 'x-operation-pin': ADMIN_PIN } };
const MANAGER_PIN = '246810';

const stockOf = async (id: string) => Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id } })).currentStock);
const operatorToken = async (client: ApiClient) => (await client.get('/auth/offline-token')).body.token as string;

async function kit(name: string, sku: string, components: { productId: string; quantity: number }[], categoryId: string) {
  const created = await admin.request('POST', '/products', { name, sku, categoryId, unit: 'UN', salePrice: 10, isKit: true, components }, pin);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.id as string;
}

const offlineSale = (items: object[], extra: Record<string, unknown> = {}) => ({
  id: newId(),
  sessionId,
  occurredAt: new Date().toISOString(),
  offline: true,
  items,
  payments: [{ methodId: cashId, amount: 10 }],
  ...extra,
});

const reconcile = (payload: object, extra: Record<string, unknown> = {}) =>
  manager.post('/sales', { ...payload, reconcile: true, reconcileReason: 'Recusada no envio da fila', ...extra });

beforeAll(async () => {
  ctx = await startApp();
  admin = await adminClient(ctx.baseUrl);
  ana = await createUser(admin, ctx.baseUrl, { username: 'ana', role: 'CASHIER', pin: '135791' });
  manager = (await createUser(admin, ctx.baseUrl, { username: 'gerente', role: 'MANAGER', pin: MANAGER_PIN })).client;
  const methods = (await admin.get('/payment-methods')).body as { id: string; code: string | null }[];
  cashId = methods.find((m) => m.code === 'CASH')!.id;
  const opened = await ana.client.post('/cash/open', { terminal: 'CONCILIA', openingAmount: 100 });
  expect(opened.status).toBe(201);
  sessionId = opened.body.id;
  await ctx.prisma.cashSession.update({ where: { id: sessionId }, data: { openedAt: new Date(Date.now() - 5 * 86_400_000) } });
});
afterAll(() => ctx?.close());

describe('kit cuja composição vendida não pode ser confirmada', () => {
  let a: { id: string; categoryId: string };
  let b: { id: string };
  let c: { id: string };
  let kitId: string;

  beforeAll(async () => {
    a = await seedProduct(ctx.prisma, { name: 'Café 250 g', sku: 'CONC-A', salePrice: 5, stock: 50 });
    b = await seedProduct(ctx.prisma, { name: 'Filtro 103', sku: 'CONC-B', salePrice: 3, stock: 50 });
    c = await seedProduct(ctx.prisma, { name: 'Caneca', sku: 'CONC-C', salePrice: 8, stock: 50 });
    kitId = await kit('Kit café', 'CONC-KIT', [{ productId: a.id }, { productId: b.id }].map((p) => ({ ...p, quantity: 1 })), a.categoryId);
  });

  it('a fila explica a divergência, e a conciliação só baixa os itens que o gerente validou', async () => {
    const payload = offlineSale([{ productId: kitId, quantity: 1, unitPrice: 10, kitComponents: [{ productId: a.id, quantity: 1 }, { productId: c.id, quantity: 1 }] }], {
      operatorToken: await operatorToken(ana.client),
    });
    const refused = await ana.client.post('/sales', payload);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('KIT_VALIDATION_REQUIRED');
    expect(refused.body.kits).toEqual([
      expect.objectContaining({
        index: 0,
        productId: kitId,
        name: 'Kit café',
        sold: expect.arrayContaining([expect.objectContaining({ productId: c.id, name: 'Caneca', quantity: 1 })]),
        current: expect.arrayContaining([expect.objectContaining({ productId: b.id, name: 'Filtro 103', quantity: 1 })]),
      }),
    ]);

    // Sem a validação do gerente, a conciliação não escolhe a composição sozinha.
    const [stockA, stockB, stockC] = [await stockOf(a.id), await stockOf(b.id), await stockOf(c.id)];
    const unvalidated = await reconcile(payload);
    expect(unvalidated.status).toBe(409);
    expect(unvalidated.body.code).toBe('KIT_VALIDATION_REQUIRED');
    expect(await ctx.prisma.sale.count({ where: { id: payload.id } })).toBe(0);

    // O gerente confere o que saiu do balcão (café e caneca) e valida.
    const validated = await reconcile(payload, { kitResolutions: [{ index: 0, components: [{ productId: a.id, quantity: 1 }, { productId: c.id, quantity: 1 }] }] });
    expect(validated.status, JSON.stringify(validated.body)).toBe(201);
    expect([await stockOf(a.id), await stockOf(b.id), await stockOf(c.id)]).toEqual([stockA - 1, stockB, stockC - 1]);
    const item = await ctx.prisma.saleItem.findFirstOrThrow({ where: { saleId: payload.id } });
    expect(item.kitComponents).toEqual(expect.arrayContaining([{ productId: a.id, quantity: 1 }, { productId: c.id, quantity: 1 }]));
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'sale.reconcile', entityId: payload.id } });
    expect(JSON.stringify(log.details)).toContain('validada pelo gerente');
  });

  it('componente validado precisa ser produto simples (não o próprio kit nem outro kit)', async () => {
    const payload = offlineSale([{ productId: kitId, quantity: 1, unitPrice: 10, kitComponents: [{ productId: c.id, quantity: 3 }] }]);
    const nested = await reconcile(payload, { kitResolutions: [{ index: 0, components: [{ productId: kitId, quantity: 1 }] }] });
    expect(nested.status).toBe(400);
    expect(await ctx.prisma.sale.count({ where: { id: payload.id } })).toBe(0);
  });

  it('a validação do gerente só vale para o kit que precisa dela, uma vez por item', async () => {
    const payload = offlineSale([
      { productId: a.id, quantity: 1, unitPrice: 5 },
      { productId: kitId, quantity: 1, unitPrice: 10, kitComponents: [{ productId: c.id, quantity: 2 }] },
    ], { payments: [{ methodId: cashId, amount: 15 }] });
    // Produto simples (item 1) não tem a baixa trocada por "itens validados".
    const simple = await reconcile(payload, { kitResolutions: [{ index: 0, components: [{ productId: c.id, quantity: 1 }] }, { index: 1, components: [{ productId: c.id, quantity: 2 }] }] });
    expect(simple.status).toBe(400);
    const twice = await reconcile(payload, { kitResolutions: [{ index: 1, components: [{ productId: c.id, quantity: 2 }] }, { index: 1, components: [{ productId: b.id, quantity: 1 }] }] });
    expect(twice.status).toBe(400);
    expect(await ctx.prisma.sale.count({ where: { id: payload.id } })).toBe(0);
    const right = await reconcile(payload, { kitResolutions: [{ index: 1, components: [{ productId: c.id, quantity: 2 }] }] });
    expect(right.status, JSON.stringify(right.body)).toBe(201);
  });

  it('venda antiga sem a composição: baixa pela que valia na hora da venda; perto de uma troca, pede validação', async () => {
    const old = await seedProduct(ctx.prisma, { name: 'Coador', sku: 'CONC-D', salePrice: 6, stock: 50 });
    const kitOld = await kit('Kit coador', 'CONC-KIT2', [{ productId: old.id, quantity: 1 }], a.categoryId);
    expect((await admin.request('PATCH', `/products/${kitOld}`, { components: [{ productId: b.id, quantity: 1 }] }, pin)).status).toBe(200);
    // A composição antiga (coador) valeu até 2 dias atrás; a nova (filtro), desde então.
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    await ctx.prisma.kitCompositionVersion.updateMany({ where: { kitId: kitOld, validTo: { not: null } }, data: { validFrom: new Date(Date.now() - 30 * 86_400_000), validTo: twoDaysAgo } });
    await ctx.prisma.kitCompositionVersion.updateMany({ where: { kitId: kitOld, validTo: null }, data: { validFrom: twoDaysAgo } });

    // Caixa de versão antiga: a venda (feita 3 dias atrás) não traz a composição.
    const [oldBefore, bBefore] = [await stockOf(old.id), await stockOf(b.id)];
    const legacy = offlineSale([{ productId: kitOld, quantity: 1, unitPrice: 10 }], { occurredAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    const sent = await ana.client.post('/sales', legacy);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect([await stockOf(old.id), await stockOf(b.id)]).toEqual([oldBefore - 1, bBefore]);

    // Feita poucas horas antes da troca, a composição não pode ser confirmada (o relógio do caixa pode estar errado).
    const nearChange = offlineSale([{ productId: kitOld, quantity: 1, unitPrice: 10 }], { occurredAt: new Date(twoDaysAgo.getTime() - 2 * 3_600_000).toISOString() });
    const ambiguous = await ana.client.post('/sales', nearChange);
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body.code).toBe('KIT_VALIDATION_REQUIRED');
  });

  it('produto que já é item de um kit não vira kit (um kit não pode conter outro)', async () => {
    const part = await seedProduct(ctx.prisma, { name: 'Sachê', sku: 'CONC-E', salePrice: 1, stock: 0 });
    await kit('Kit sachê', 'CONC-KIT3', [{ productId: part.id, quantity: 2 }], a.categoryId);
    const converted = await admin.request('PATCH', `/products/${part.id}`, { isKit: true, components: [{ productId: c.id, quantity: 1 }] }, pin);
    expect(converted.status).toBe(400);
    expect(converted.body.message).toContain('Kit sachê');
    expect((await ctx.prisma.product.findUniqueOrThrow({ where: { id: part.id } })).isKit).toBe(false);
  });
});

describe('venda offline antiga de kit que virou produto simples', () => {
  let soap: { id: string; categoryId: string };
  let towel: { id: string };
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

  beforeAll(async () => {
    soap = await seedProduct(ctx.prisma, { name: 'Sabonete', sku: 'SIMP-X', salePrice: 2, stock: 50 });
    towel = await seedProduct(ctx.prisma, { name: 'Toalha', sku: 'SIMP-Y', salePrice: 9, stock: 50 });
  });

  /** Kit (1 sabonete + 2 toalhas) desde 30 dias atrás, que virou produto simples em `convertedAt` e passou a ter 7 unidades. */
  async function convertedKit(sku: string, convertedAt: Date) {
    const id = await kit(`Kit banho ${sku}`, sku, [{ productId: soap.id, quantity: 1 }, { productId: towel.id, quantity: 2 }], soap.categoryId);
    const converted = await admin.request('PATCH', `/products/${id}`, { isKit: false }, pin);
    expect(converted.status, JSON.stringify(converted.body)).toBe(200);
    expect(await ctx.prisma.kitComponent.count({ where: { kitId: id } })).toBe(0);
    await ctx.prisma.kitCompositionVersion.updateMany({ where: { kitId: id }, data: { validFrom: daysAgo(30), validTo: convertedAt } });
    await ctx.prisma.product.update({ where: { id }, data: { currentStock: 7 } });
    return id;
  }
  const stocks = async (kitId: string) => ({ soap: await stockOf(soap.id), towel: await stockOf(towel.id), product: await stockOf(kitId) });
  const legacySale = (productId: string, occurredAt: Date, extra: Record<string, unknown> = {}) =>
    offlineSale([{ productId, quantity: 1, unitPrice: 10, ...extra }], { occurredAt: occurredAt.toISOString() });

  it('sem kitComponents (caixa antigo), com a composição inequívoca na data: baixa os itens do kit e preserva o saldo do produto', async () => {
    const id = await convertedKit('SIMP-K1', daysAgo(1));
    const before = await stocks(id);
    const sale = legacySale(id, daysAgo(3)); // três dias atrás o produto era o kit, e a conversão foi bem depois

    const sent = await ana.client.post('/sales', sale);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(await stocks(id)).toEqual({ soap: before.soap - 1, towel: before.towel - 2, product: before.product });
    expect(await ctx.prisma.stockMovement.count({ where: { productId: id } })).toBe(0);
    const item = await ctx.prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id } });
    expect(item.kitComponents).toEqual(expect.arrayContaining([{ productId: soap.id, quantity: 1 }, { productId: towel.id, quantity: 2 }]));
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'sale.kit-changed', entityId: sale.id } });
    expect(JSON.stringify(log.details)).toContain('"source":"version"');
  });

  it('venda perto da conversão: pede a validação do gerente, nada se move antes dela, e ele valida pelos itens ou como produto simples', async () => {
    const convertedAt = daysAgo(2);
    const id = await convertedKit('SIMP-K2', convertedAt);
    const near = (hours: number) => legacySale(id, new Date(convertedAt.getTime() + hours * 3_600_000));
    const before = await stocks(id);

    // Duas horas antes da conversão: era kit, mas o relógio do caixa pode estar errado.
    const asKit = near(-2);
    const refused = await ana.client.post('/sales', asKit);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.code).toBe('KIT_VALIDATION_REQUIRED');
    expect(refused.body.kits).toEqual([
      expect.objectContaining({
        index: 0,
        productId: id,
        simpleNow: true,
        sold: null,
        current: [],
        versions: [expect.objectContaining({ components: expect.arrayContaining([expect.objectContaining({ productId: towel.id, name: 'Toalha', quantity: 2 })]) })],
      }),
    ]);
    expect(await stocks(id)).toEqual(before);
    expect(await ctx.prisma.sale.count({ where: { id: asKit.id } })).toBe(0);

    // O gerente confere: saíram o sabonete e as duas toalhas.
    const validated = await reconcile(asKit, { kitResolutions: [{ index: 0, components: [{ productId: soap.id, quantity: 1 }, { productId: towel.id, quantity: 2 }] }] });
    expect(validated.status, JSON.stringify(validated.body)).toBe(201);
    expect(await stocks(id)).toEqual({ ...before, soap: before.soap - 1, towel: before.towel - 2 });

    // Outra venda perto da conversão em que saiu o próprio produto (já simples): o gerente valida assim.
    const asSimple = near(1);
    expect((await ana.client.post('/sales', asSimple)).body.code).toBe('KIT_VALIDATION_REQUIRED');
    expect(await stocks(id)).toEqual({ ...before, soap: before.soap - 1, towel: before.towel - 2 });
    const simple = await reconcile(asSimple, { kitResolutions: [{ index: 0, simple: true }] });
    expect(simple.status, JSON.stringify(simple.body)).toBe(201);
    expect(await stocks(id)).toEqual({ soap: before.soap - 1, towel: before.towel - 2, product: before.product - 1 });
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'sale.reconcile', entityId: asSimple.id } });
    expect(JSON.stringify(log.details)).toContain('como produto simples');
    // "Produto simples" só vale para o que é simples hoje: num kit, o gerente informa os itens que saíram.
    const kitToday = await kit('Kit banho atual', 'SIMP-KH', [{ productId: soap.id, quantity: 1 }], soap.categoryId);
    const unknown = offlineSale([{ productId: kitToday, quantity: 1, unitPrice: 10, kitComponents: [{ productId: towel.id, quantity: 5 }] }]);
    const wrong = await reconcile(unknown, { kitResolutions: [{ index: 0, simple: true }] });
    expect(wrong.status, JSON.stringify(wrong.body)).toBe(400);
    expect(await ctx.prisma.sale.count({ where: { id: unknown.id } })).toBe(0);
  });

  it('lista vazia de kitComponents (o caixa registrou um produto simples) não é o mesmo que ausente: baixa o próprio produto', async () => {
    const id = await convertedKit('SIMP-K3', daysAgo(1));
    const before = await stocks(id);
    const sale = legacySale(id, daysAgo(3), { kitComponents: [] });
    const sent = await ana.client.post('/sales', sale);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(await stocks(id)).toEqual({ ...before, product: before.product - 1 });
    expect((await ctx.prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id } })).kitComponents).toBeNull();
  });

  it('produto que sempre foi simples: a venda antiga sem kitComponents baixa o próprio produto, sem pedir validação', async () => {
    const shampoo = await seedProduct(ctx.prisma, { name: 'Xampu', sku: 'SIMP-S', salePrice: 10, stock: 20 });
    const sale = legacySale(shampoo.id, daysAgo(3));
    const sent = await ana.client.post('/sales', sale);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(await stockOf(shampoo.id)).toBe(19);
    expect(await ctx.prisma.auditLog.count({ where: { action: 'sale.kit-changed', entityId: sale.id } })).toBe(0);
  });
});

describe('forma de pagamento que mudou entre a venda e o reenvio', () => {
  let product: { id: string };
  let voucher: { id: string };

  beforeAll(async () => {
    product = await seedProduct(ctx.prisma, { name: 'Marmita', sku: 'CONC-M', salePrice: 15.5, stock: 50 });
    const created = await admin.request('POST', '/payment-methods', { name: 'Vale-alimentação Beta', kind: 'OTHER', allowsChange: true, feePercent: 2, settlementDays: 30 }, pin);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    voucher = created.body;
  });

  /** Venda de R$ 15,50 paga com R$ 20,00 no vale-refeição (que dava troco): R$ 4,50 de troco. */
  const paidWithVoucher = (snapshot?: object) =>
    offlineSale([{ productId: product.id, quantity: 1, unitPrice: 15.5 }], {
      payments: [{ methodId: voucher.id, amount: 20, ...(snapshot && { snapshot }) }],
    });
  const asSold = { name: 'Vale-alimentação Beta', kind: 'OTHER', allowsChange: true, requiresCustomer: false, feePercent: 2, settlementDays: 30 };

  it('vale o que foi cobrado no balcão: valor, troco e natureza do pagamento da venda original', async () => {
    const queued = paidWithVoucher(asSold);
    const queuedLegacy = paidWithVoucher();
    // Depois da venda, a loja mudou a forma: tipo, troco, cliente obrigatório, taxa e prazo.
    const changed = await admin.request(
      'PATCH',
      `/payment-methods/${voucher.id}`,
      { name: 'Vale-alimentação Beta (novo)', kind: 'CREDIT_CARD', allowsChange: false, requiresCustomer: true, feePercent: 5, settlementDays: 2 },
      pin,
    );
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);

    const sent = await ana.client.post('/sales', queued);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.sale).toMatchObject({ total: 15.5, paidTotal: 20, change: 4.5 });
    const payment = await ctx.prisma.salePayment.findFirstOrThrow({ where: { saleId: queued.id } });
    expect({ name: payment.methodName, kind: payment.methodKind, fee: Number(payment.feePercent), days: payment.settlementDays }).toEqual({
      name: 'Vale-alimentação Beta',
      kind: 'OTHER',
      fee: 2,
      days: 30,
    });
    expect(await ctx.prisma.auditLog.count({ where: { action: 'sale.payment-divergence', entityId: queued.id } })).toBe(1);

    // Regra explícita para a venda de um caixa antigo (sem o registro da forma): troco e cliente como no
    // balcão, o resto pela forma de hoje, e a diferença na auditoria.
    const legacy = await ana.client.post('/sales', queuedLegacy);
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(201);
    expect(legacy.body.sale).toMatchObject({ paidTotal: 20, change: 4.5 });
    expect(await ctx.prisma.auditLog.count({ where: { action: 'sale.payment-divergence', entityId: queuedLegacy.id } })).toBe(1);
  });

  it('forma excluída depois da venda: a fila explica a causa, e a venda entra quando a forma é recriada com o mesmo nome', async () => {
    const created = await admin.request('POST', '/payment-methods', { name: 'Ticket', kind: 'OTHER', allowsChange: false }, pin);
    expect(created.status).toBe(201);
    const queued = offlineSale([{ productId: product.id, quantity: 1, unitPrice: 15.5 }], {
      payments: [{ methodId: created.body.id, amount: 15.5, snapshot: { name: 'Ticket', kind: 'OTHER', allowsChange: false, requiresCustomer: false, feePercent: 0, settlementDays: 0 } }],
    });
    expect((await admin.request('DELETE', `/payment-methods/${created.body.id}`, undefined, pin)).status).toBeLessThan(300);

    const refused = await ana.client.post('/sales', queued);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PAYMENT_METHOD_REMOVED');
    expect(refused.body.message).toContain('Ticket');

    expect((await admin.request('POST', '/payment-methods', { name: 'Ticket', kind: 'OTHER', allowsChange: false }, pin)).status).toBe(201);
    const sent = await ana.client.post('/sales', queued);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect((await ctx.prisma.salePayment.findFirstOrThrow({ where: { saleId: queued.id } })).methodName).toBe('Ticket');
  });
});
