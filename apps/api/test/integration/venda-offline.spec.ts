import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PIN, ApiClient, adminClient, createUser, newId, seedProduct, startApp, TestContext } from './helpers';

/**
 * Vendas feitas sem internet e enviadas depois: o caixa pode ter sido fechado em outro aparelho nesse
 * meio-tempo, e quem envia pode ser outra pessoa (troca de operador no mesmo computador).
 */
let ctx: TestContext;
let admin: ApiClient;
let ana: { client: ApiClient; id: string };
let bruno: { client: ApiClient; id: string };
let manager: ApiClient;
let cashId: string;
let pixId: string;
let product: { id: string };
let terminalSeq = 0;
const MANAGER_PIN = '246810';

const salePayload = (sessionId: string, amount: number, extra: Record<string, unknown> = {}) => ({
  id: newId(),
  sessionId,
  occurredAt: new Date().toISOString(),
  items: [{ productId: product.id, quantity: amount / 10, unitPrice: 10 }],
  payments: [{ methodId: cashId, amount }],
  ...extra,
});

async function openSession(client: ApiClient, openingAmount = 50) {
  const opened = await client.post('/cash/open', { terminal: `OFF-${++terminalSeq}`, openingAmount });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  return opened.body.id as string;
}

/** O que o caixa guarda ao vender sem internet: o comprovante de quem estava logado naquela hora. */
const operatorToken = async (client: ApiClient) => (await client.get('/auth/offline-token')).body.token as string;

beforeAll(async () => {
  ctx = await startApp();
  admin = await adminClient(ctx.baseUrl);
  ana = await createUser(admin, ctx.baseUrl, { username: 'ana', role: 'CASHIER', pin: '135791' });
  bruno = await createUser(admin, ctx.baseUrl, { username: 'bruno', role: 'CASHIER', pin: '135792' });
  manager = (await createUser(admin, ctx.baseUrl, { username: 'gerente', role: 'MANAGER', pin: MANAGER_PIN })).client;
  const methods = (await admin.get('/payment-methods')).body as { id: string; code: string | null }[];
  cashId = methods.find((m) => m.code === 'CASH')!.id;
  pixId = methods.find((m) => m.code === 'PIX')!.id;
  product = await seedProduct(ctx.prisma, { name: 'Pão de forma', sku: 'PAO1', salePrice: 10, stock: 500 });
});
afterAll(() => ctx?.close());

describe('venda offline enviada depois', () => {
  it('caixa fechado em outro aparelho: a venda offline entra, o fechamento conferido não muda e o relatório mostra o que chegou depois', async () => {
    const sessionId = await openSession(ana.client);
    // Sem internet, a Ana vende R$ 30 em dinheiro: o dinheiro vai para a gaveta, a venda fica no aparelho.
    const pending = salePayload(sessionId, 30, { offline: true, operatorToken: await operatorToken(ana.client) });

    // O gerente fecha o caixa em outro computador e conta R$ 80 (50 de troco + 30 da venda que ele não vê).
    const closed = await manager.post(`/cash/${sessionId}/close`, { countedCash: 80 });
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ expectedCash: 50, difference: 30, lateSales: null });

    // A internet volta e o caixa da Ana envia a venda.
    const sent = await ana.client.post('/sales', pending);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(await ctx.prisma.sale.count({ where: { sessionId } })).toBe(1);
    expect(Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock)).toBe(497);

    // O fechamento continua o que foi conferido; a sobra de R$ 30 agora tem explicação.
    const report = await manager.get(`/cash/sessions/${sessionId}`);
    expect(report.body).toMatchObject({ status: 'CLOSED', expectedCash: 50, countedCash: 80, difference: 30 });
    expect(report.body.lateSales).toEqual({ count: 1, total: 30, cash: 30 });
    const audit = await ctx.prisma.auditLog.findFirst({ where: { action: 'sale.after-close', entityId: pending.id } });
    expect(audit).not.toBeNull();

    // Reenviar não duplica.
    expect((await ana.client.post('/sales', pending)).status).toBe(201);
    expect(await ctx.prisma.sale.count({ where: { sessionId } })).toBe(1);

    // Venda online (com a pessoa no balcão vendo a tela) num caixa fechado continua recusada.
    const online = await ana.client.post('/sales', salePayload(sessionId, 10, { payments: [{ methodId: pixId, amount: 10 }] }));
    expect(online.status).toBe(409);
    expect(online.body.code).toBe('CASH_CLOSED');

    // O caixa da Ana, sem internet, não soube do fechamento e vendeu mais R$ 10 depois dele: o dinheiro
    // também está na gaveta. A venda entra no turno, sinalizada na auditoria e no relatório.
    const late = salePayload(sessionId, 10, {
      offline: true,
      operatorToken: await operatorToken(ana.client),
      occurredAt: new Date(new Date(closed.body.closedAt).getTime() + 1000).toISOString(),
    });
    const afterClosing = await ana.client.post('/sales', late);
    expect(afterClosing.status, JSON.stringify(afterClosing.body)).toBe(201);
    expect(await ctx.prisma.sale.count({ where: { sessionId } })).toBe(2);
    expect(await ctx.prisma.auditLog.count({ where: { action: 'sale.outside-shift', entityId: late.id } })).toBe(1);
    expect((await manager.get(`/cash/sessions/${sessionId}`)).body.lateSales).toEqual({ count: 2, total: 40, cash: 40 });
  });

  it('outra pessoa envia a fila: a venda fica no nome de quem vendeu, com a autorização de desconto dela', async () => {
    const sessionId = await openSession(ana.client);
    const saleId = newId();
    // A Ana pede ao gerente um desconto (preso a ela e a esta venda) e vende sem internet.
    const authorization = await ana.client.post('/pos/authorize', { username: 'gerente', pin: MANAGER_PIN, permission: 'pos:discount', scope: saleId });
    expect(authorization.status).toBe(200);
    const pending = {
      ...salePayload(sessionId, 18, { offline: true, operatorToken: await operatorToken(ana.client), orderDiscount: { type: 'AMOUNT', value: 2 } }),
      id: saleId,
      items: [{ productId: product.id, quantity: 2, unitPrice: 10 }],
    };

    // O Bruno entra no mesmo computador (troca de operador) e a fila é enviada com a sessão dele.
    bruno.client.supervisorToken = authorization.body.token;
    const sent = await bruno.client.post('/sales', pending);
    bruno.client.supervisorToken = undefined;
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const sale = await ctx.prisma.sale.findUniqueOrThrow({ where: { id: saleId } });
    expect(sale.operatorId).toBe(ana.id);
    expect(sale.discountAuthorizedById).not.toBeNull();
    const created = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'sale.create', entityId: saleId } });
    expect(created.userId).toBe(ana.id);
    expect(created.details).toMatchObject({ sentById: bruno.id });
  });

  it('o comprovante não pode ser forjado nem usado para escapar da autorização', async () => {
    const sessionId = await openSession(ana.client);
    const valid = await operatorToken(ana.client);
    const [header, , signature] = valid.split('.');
    // Mesmo cabeçalho e assinatura, conteúdo trocado para "foi o gerente".
    const forgedBody = Buffer.from(JSON.stringify({ sub: (await ctx.prisma.user.findUniqueOrThrow({ where: { username: 'gerente' } })).id, typ: 'offline-operator' })).toString('base64url');
    const forged = await bruno.client.post(
      '/sales',
      salePayload(sessionId, 10, { offline: true, operatorToken: `${header}.${forgedBody}.${signature}`, orderDiscount: { type: 'AMOUNT', value: 5 } }),
    );
    expect(forged.status).toBe(400);

    // O comprovante só vale para venda offline e só para quem ele diz: sem autorização, o desconto da Ana é recusado.
    const noAuthorization = await bruno.client.post(
      '/sales',
      salePayload(sessionId, 5, { offline: true, operatorToken: valid, orderDiscount: { type: 'AMOUNT', value: 5 }, items: [{ productId: product.id, quantity: 1, unitPrice: 10 }] }),
    );
    expect(noAuthorization.status).toBe(403);
    expect(noAuthorization.body.code).toBe('AUTHORIZATION_REQUIRED');

    // O comprovante não serve como sessão.
    const asSession = new ApiClient(ctx.baseUrl);
    const response = await fetch(`${ctx.baseUrl}/auth/me`, { headers: { cookie: `vl_session=${valid}` } });
    expect(response.status).toBe(401);
    expect(asSession.hasSession()).toBe(false);
  });

  it('kit alterado depois da venda offline: baixa pela composição vendida e a diferença vai para a auditoria', async () => {
    const sessionId = await openSession(ana.client);
    const component = await seedProduct(ctx.prisma, { name: 'Componente', sku: 'OFFKIT1', salePrice: 4, stock: 20 });
    const kit = await ctx.prisma.product.create({
      data: {
        name: 'Kit offline', sku: 'OFFKIT', categoryId: component.categoryId, unit: 'UN', salePrice: 10, isKit: true,
        replenishmentEnabled: false, avgDailyConsumption: 0, maxDailyConsumption: 0, leadTimeDays: 0,
        minimumStock: 0, safetyStock: 0, reorderPoint: 0,
        kitComponents: { create: { componentId: component.id, quantity: 2 } },
      },
    });
    // No balcão o kit levava 1 unidade do componente; depois o cadastro passou para 2.
    const sold = { productId: kit.id, quantity: 1, unitPrice: 10, kitComponents: [{ productId: component.id, quantity: 1 }] };

    // Online (operador no balcão), a mudança no meio do atendimento é recusada: ele passa o item de novo.
    const online = await ana.client.post('/sales', salePayload(sessionId, 10, { items: [sold], payments: [{ methodId: pixId, amount: 10 }] }));
    expect(online.status).toBe(409);

    // Offline, a venda já aconteceu: não fica presa na fila.
    const payload = salePayload(sessionId, 10, { offline: true, operatorToken: await operatorToken(ana.client), items: [sold] });
    const sent = await ana.client.post('/sales', payload);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id: component.id } })).currentStock)).toBe(19);
    const item = await ctx.prisma.saleItem.findFirstOrThrow({ where: { saleId: payload.id } });
    expect(item.kitComponents).toEqual([{ productId: component.id, quantity: 1 }]); // cancelamento e devolução devolvem isto
    const changed = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'sale.kit-changed', entityId: payload.id } });
    expect(changed.details).toMatchObject({ items: [{ sold: [{ quantity: 1 }], current: [{ quantity: 2 }] }] });
  });

  it('o caixa confere no servidor se uma venda ou movimentação da fila já foi gravada', async () => {
    const sessionId = await openSession(ana.client);
    const sale = salePayload(sessionId, 10, { offline: true, operatorToken: await operatorToken(ana.client) });
    expect((await ana.client.get(`/sales/${sale.id}/status`)).body).toEqual({ recorded: false, number: null });
    const created = await ana.client.post('/sales', sale);
    // Outro operador também consegue conferir (ele pode estar logado no caixa quando a fila é revista).
    expect((await bruno.client.get(`/sales/${sale.id}/status`)).body).toEqual({ recorded: true, number: created.body.sale.number });

    const movementId = newId();
    expect((await admin.get(`/stock/movements/${movementId}/status`)).body).toEqual({ recorded: false });
    const pin = { headers: { 'x-operation-pin': ADMIN_PIN } };
    expect((await admin.request('POST', '/stock/entries', { id: movementId, productId: product.id, type: 'IN_PURCHASE', quantity: 1 }, pin)).status).toBe(201);
    expect((await admin.get(`/stock/movements/${movementId}/status`)).body).toEqual({ recorded: true });
  });

  it('relógio do caixa atrasado: a venda entra; comprovante usado dias antes de ser emitido é recusado', async () => {
    const sessionId = await openSession(ana.client);
    await ctx.prisma.cashSession.update({ where: { id: sessionId }, data: { openedAt: new Date(Date.now() - 5 * 86_400_000) } });
    const token = await operatorToken(ana.client);
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();

    // Relógio 2 horas atrasado: comum, e a venda é válida.
    const behind = await bruno.client.post('/sales', salePayload(sessionId, 10, { offline: true, operatorToken: token, occurredAt: at(2) }));
    expect(behind.status, JSON.stringify(behind.body)).toBe(201);
    expect((await ctx.prisma.sale.findUniqueOrThrow({ where: { id: behind.body.sale.id } })).operatorId).toBe(ana.id);

    // Três dias antes do comprovante existir: não foi a Ana que estava logada.
    const backdated = await bruno.client.post('/sales', salePayload(sessionId, 10, { offline: true, operatorToken: token, occurredAt: at(72) }));
    expect(backdated.status).toBe(400);
  });
});
