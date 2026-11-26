import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient, adminClient, createUser, newId, seedProduct, startApp, TestContext } from './helpers';

/**
 * Turno completo de caixa pela API: abrir, vender (online e offline), reenviar sem duplicar,
 * cancelar com autorização do supervisor, conferir o estoque e fechar com a conta da gaveta.
 */
let ctx: TestContext;
let cashier: ApiClient;
let manager: ApiClient;
let managerId: string;
let admin: ApiClient;
let cash: { id: string; name: string };
let pix: { id: string; name: string };
let rice: { id: string };
let beans: { id: string };
let sessionId: string;

const MANAGER_PIN = '246810';

const stockOf = async (id: string) => Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id } })).currentStock);

const sale = (items: { productId: string; quantity: number; unitPrice: number }[], payments: object[], extra: object = {}) => ({
  id: newId(),
  sessionId,
  items,
  payments,
  occurredAt: new Date().toISOString(),
  ...extra,
});

beforeAll(async () => {
  ctx = await startApp();
  admin = await adminClient(ctx.baseUrl);
  const createdManager = await createUser(admin, ctx.baseUrl, { username: 'gerente', role: 'MANAGER', pin: MANAGER_PIN });
  manager = createdManager.client;
  managerId = createdManager.id;
  cashier = (await createUser(admin, ctx.baseUrl, { username: 'operador', role: 'CASHIER' })).client;

  rice = await seedProduct(ctx.prisma, { name: 'Arroz 5 kg', sku: 'ARR5', barcode: '7891234567895', salePrice: 25.9, stock: 10 });
  beans = await seedProduct(ctx.prisma, { name: 'Feijão 1 kg', sku: 'FEI1', salePrice: 8.5, stock: 5 });

  const methods = (await cashier.get('/payment-methods')).body as { id: string; code: string | null; name: string }[];
  cash = methods.find((m) => m.code === 'CASH')!;
  pix = methods.find((m) => m.code === 'PIX')!;
  expect(cash && pix).toBeTruthy();
});
afterAll(() => ctx?.close());

describe('turno de caixa', () => {
  it('abre o caixa com troco inicial e não deixa abrir dois no mesmo terminal', async () => {
    const opened = await cashier.post('/cash/open', { terminal: 'CX-01', openingAmount: 100 });
    expect(opened.status).toBe(201);
    sessionId = opened.body.id;

    const again = await manager.post('/cash/open', { terminal: 'CX-01', openingAmount: 50 });
    expect(again.status).toBe(400);
    expect(again.body.message).toContain('já tem um caixa aberto');

    const current = await cashier.get('/cash/current?terminal=CX-01');
    expect(current.body.id).toBe(sessionId);
  });

  let firstSale: ReturnType<typeof sale>;
  let firstSaleId: string;

  it('vende online com troco só do dinheiro e baixa o estoque', async () => {
    firstSale = sale(
      [
        { productId: rice.id, quantity: 2, unitPrice: 25.9 },
        { productId: beans.id, quantity: 1, unitPrice: 8.5 },
      ],
      [{ methodId: cash.id, amount: 70 }],
    );
    const response = await cashier.post('/sales', firstSale);
    expect(response.status).toBe(201);
    expect(response.body.duplicated).toBe(false);
    expect(response.body.sale.total).toBe(60.3);
    expect(response.body.sale.change).toBe(9.7);
    firstSaleId = response.body.sale.id;

    expect(await stockOf(rice.id)).toBe(8);
    expect(await stockOf(beans.id)).toBe(4);
  });

  it('reenviar a mesma venda (sincronização offline) não duplica nem baixa de novo', async () => {
    const [a, b] = await Promise.all([cashier.post('/sales', firstSale), cashier.post('/sales', firstSale)]);
    expect([a.status, b.status].every((s) => s === 200 || s === 201)).toBe(true);
    expect(a.body).toMatchObject({ duplicated: true, sale: { id: firstSaleId } });
    expect(b.body).toMatchObject({ duplicated: true, sale: { id: firstSaleId } });
    expect(await ctx.prisma.sale.count()).toBe(1);
    expect(await stockOf(rice.id)).toBe(8);
  });

  it('online, recusa preço diferente do cadastro', async () => {
    const response = await cashier.post('/sales', sale([{ productId: rice.id, quantity: 1, unitPrice: 1 }], [{ methodId: pix.id, amount: 1 }]));
    expect(response.status).toBe(409);
    expect(await stockOf(rice.id)).toBe(8);
  });

  it('recusa pagamento menor que o total', async () => {
    const response = await cashier.post('/sales', sale([{ productId: beans.id, quantity: 1, unitPrice: 8.5 }], [{ methodId: pix.id, amount: 5 }]));
    expect(response.status).toBe(400);
    expect(await stockOf(beans.id)).toBe(4);
  });

  it('offline, aceita o preço do aparelho e registra a divergência na auditoria', async () => {
    const response = await cashier.post(
      '/sales',
      sale([{ productId: beans.id, quantity: 1, unitPrice: 7 }], [{ methodId: pix.id, amount: 7 }], { offline: true }),
    );
    expect(response.status).toBe(201);
    expect(response.body.sale.offline).toBe(true);
    expect(await stockOf(beans.id)).toBe(3);

    const audit = await admin.get('/audit?action=sale.price-divergence');
    expect(audit.body.total).toBe(1);
    expect(audit.body.items[0].details.items[0]).toMatchObject({ name: 'Feijão 1 kg', charged: 7, registered: 8.5 });
  });

  it('desconto do operador exige supervisor', async () => {
    const response = await cashier.post(
      '/sales',
      sale([{ productId: rice.id, quantity: 1, unitPrice: 25.9 }], [{ methodId: cash.id, amount: 20 }], {
        orderDiscount: { type: 'AMOUNT', value: 5.9 },
      }),
    );
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('AUTHORIZATION_REQUIRED');
    expect(await stockOf(rice.id)).toBe(8);
  });

  it('cancelamento: o operador precisa do PIN do gerente, e o estoque volta', async () => {
    const denied = await cashier.post(`/sales/${firstSaleId}/cancel`, { reason: 'Cliente desistiu' });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('AUTHORIZATION_REQUIRED');

    const wrongPin = await cashier.post('/pos/authorize', { username: 'gerente', pin: '000000', permission: 'pos:cancel' });
    expect(wrongPin.status).toBe(403);

    const authorization = await cashier.post('/pos/authorize', { username: 'gerente', pin: MANAGER_PIN, permission: 'pos:cancel' });
    expect(authorization.status).toBe(200);
    cashier.supervisorToken = authorization.body.token;
    const canceled = await cashier.post(`/sales/${firstSaleId}/cancel`, { reason: 'Cliente desistiu' });
    cashier.supervisorToken = undefined;
    expect(canceled.status).toBe(200);
    expect(canceled.body.status).toBe('CANCELED');
    expect(canceled.body.canceledBy?.name).toBe('operador');
    const cancelLog = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'sale.cancel' } });
    expect((cancelLog.details as { authorizedById: string }).authorizedById).toBe(managerId);

    expect(await stockOf(rice.id)).toBe(10);
    expect(await stockOf(beans.id)).toBe(4);

    // A autorização vale uma vez só.
    cashier.supervisorToken = authorization.body.token;
    const reused = await cashier.post(`/sales/${firstSaleId}/cancel`, { reason: 'De novo' });
    cashier.supervisorToken = undefined;
    expect(reused.status).not.toBe(200);
  });

  it('sangria exige justificativa e autorização', async () => {
    const withoutReason = await manager.post(`/cash/${sessionId}/movements`, { type: 'WITHDRAWAL', amount: 10, reason: '' });
    expect(withoutReason.status).toBe(400);
    const done = await manager.post(`/cash/${sessionId}/movements`, { type: 'WITHDRAWAL', amount: 30, reason: 'Depósito no banco' });
    expect(done.status).toBe(201);
  });

  it('fecha com o dinheiro esperado (troco inicial − sangria; venda cancelada e PIX não entram)', async () => {
    const closed = await cashier.post(`/cash/${sessionId}/close`, { countedCash: 68 });
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('CLOSED');
    expect(closed.body.summary.expectedCash).toBe(70);
    expect(closed.body.summary.canceledCount).toBe(1);
    expect(closed.body.difference).toBe(-2);

    const afterClose = await cashier.post('/sales', sale([{ productId: rice.id, quantity: 1, unitPrice: 25.9 }], [{ methodId: pix.id, amount: 25.9 }]));
    expect(afterClose.status).not.toBe(201);
  });

  it('a auditoria do turno está íntegra', async () => {
    const integrity = await admin.get('/audit/integrity');
    expect(integrity.status).toBe(200);
    expect(integrity.body).toMatchObject({ ok: true, anchor: 'ok', problemCount: 0 });

    const actions = (await admin.get('/audit?pageSize=100')).body.items.map((item: { action: string }) => item.action);
    for (const action of ['cash.open', 'sale.create', 'sale.price-divergence', 'pos.authorize', 'sale.cancel', 'cash.close']) {
      expect(actions).toContain(action);
    }
  });

  it('a auditoria percebe um registro alterado direto no banco', async () => {
    await ctx.prisma.$executeRawUnsafe(`UPDATE audit_logs SET details = '{"total": 0.01}' WHERE action = 'sale.create'`);
    const integrity = await admin.get('/audit/integrity');
    expect(integrity.body.ok).toBe(false);
    expect(integrity.body.problems.some((p: { kind: string }) => p.kind === 'altered')).toBe(true);
  });
});
