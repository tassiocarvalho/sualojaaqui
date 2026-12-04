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
const pin = { headers: { 'x-operation-pin': ADMIN_PIN } };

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
    // Feita dentro do turno, só chegou depois: não é venda fora do turno.
    expect(report.body.lateSales).toEqual({ count: 1, total: 30, cash: 30, outsideShift: null });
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
    // O fechamento separa a venda feita depois dele das que eram do turno e só chegaram atrasadas.
    expect((await manager.get(`/cash/sessions/${sessionId}`)).body.lateSales).toEqual({
      count: 2,
      total: 40,
      cash: 40,
      outsideShift: { count: 1, total: 10, cash: 10 },
    });
    const listed = (await manager.get('/cash/sessions')).body.items.find((s: { id: string }) => s.id === sessionId);
    expect(listed.lateSales).toEqual({ count: 2, total: 40, outsideShift: { count: 1, total: 10 } });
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

  describe('kit alterado depois da venda offline', () => {
    let sessionId: string;
    let component: { id: string; categoryId: string };
    let kitId: string;
    const stockOf = async (id: string) => Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id } })).currentStock);
    const sold = (quantity: number) => ({ productId: kitId, quantity: 1, unitPrice: 10, kitComponents: [{ productId: component.id, quantity }] });

    beforeAll(async () => {
      sessionId = await openSession(ana.client);
      component = await seedProduct(ctx.prisma, { name: 'Componente', sku: 'OFFKIT1', salePrice: 4, stock: 20 });
      // Cadastro pela tela: o kit levava 1 unidade do componente; depois passou para 2.
      const created = await admin.request(
        'POST',
        '/products',
        { name: 'Kit offline', sku: 'OFFKIT', categoryId: component.categoryId, unit: 'UN', salePrice: 10, isKit: true, components: [{ productId: component.id, quantity: 1 }] },
        pin,
      );
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      kitId = created.body.id;
      const changed = await admin.request('PATCH', `/products/${kitId}`, { components: [{ productId: component.id, quantity: 2 }] }, pin);
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    });

    it('a composição que o kit teve: baixa por ela e a diferença vai para a auditoria', async () => {
      // Online (operador no balcão), a mudança no meio do atendimento é recusada: ele passa o item de novo.
      const online = await ana.client.post('/sales', salePayload(sessionId, 10, { items: [sold(1)], payments: [{ methodId: pixId, amount: 10 }] }));
      expect(online.status).toBe(409);

      // Offline, a venda já aconteceu: não fica presa na fila.
      const before = await stockOf(component.id);
      const payload = salePayload(sessionId, 10, { offline: true, operatorToken: await operatorToken(ana.client), items: [sold(1)] });
      const sent = await ana.client.post('/sales', payload);
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      expect(await stockOf(component.id)).toBe(before - 1);
      const item = await ctx.prisma.saleItem.findFirstOrThrow({ where: { saleId: payload.id } });
      expect(item.kitComponents).toEqual([{ productId: component.id, quantity: 1 }]); // cancelamento e devolução devolvem isto
      const changed = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'sale.kit-changed', entityId: payload.id } });
      expect(changed.details).toMatchObject({ items: [{ sold: [{ quantity: 1 }], current: [{ quantity: 2 }] }] });
    });

    it('composição que o kit nunca teve é recusada, sem baixar nada', async () => {
      const before = await stockOf(component.id);
      const forged = salePayload(sessionId, 10, { offline: true, operatorToken: await operatorToken(ana.client), items: [sold(0.5)] });
      const sent = await ana.client.post('/sales', forged);
      expect(sent.status).toBe(409);
      expect(await ctx.prisma.sale.count({ where: { id: forged.id } })).toBe(0);
      expect(await stockOf(component.id)).toBe(before);
    });

    it('composição substituída muito antes da venda (mais que o prazo do comprovante do operador) é recusada', async () => {
      // A composição de 1 unidade deixou de valer há 40 dias: nenhum caixa offline ainda a teria.
      await ctx.prisma.kitCompositionVersion.updateMany({
        where: { kitId, validTo: { not: null } },
        data: { validFrom: new Date(Date.now() - 60 * 86_400_000), validTo: new Date(Date.now() - 40 * 86_400_000) },
      });
      const stale = salePayload(sessionId, 10, { offline: true, operatorToken: await operatorToken(ana.client), items: [sold(1)] });
      expect((await ana.client.post('/sales', stale)).status).toBe(409);
    });
  });

  describe('descartar da fila', () => {
    /** Espera até haver `count` transações aguardando trava no banco (a requisição chegou lá e está parada). */
    async function waitForLockWaiters(count: number) {
      for (let attempt = 0; attempt < 400; attempt++) {
        const [{ waiting }] = await ctx.prisma.$queryRaw<{ waiting: bigint }[]>`SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted`;
        if (Number(waiting) >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`esperava ${count} transação(ões) aguardando trava`);
    }

    it('venda já gravada não é descartada: outro operador recebe o número dela', async () => {
      const sessionId = await openSession(ana.client);
      const sale = salePayload(sessionId, 10, { offline: true, operatorToken: await operatorToken(ana.client) });
      const created = await ana.client.post('/sales', sale);
      expect(created.status).toBe(201);
      expect((await bruno.client.post(`/sales/${sale.id}/discard`)).body).toEqual({ recorded: true, number: created.body.sale.number });
      expect(await ctx.prisma.discardedOperation.count({ where: { id: sale.id } })).toBe(0);
    });

    it('venda descartada antes de chegar: o envio atrasado é recusado e nada é gravado', async () => {
      const sessionId = await openSession(ana.client);
      const sale = salePayload(sessionId, 10, { offline: true, operatorToken: await operatorToken(ana.client) });
      const before = Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock);

      expect((await ana.client.post(`/sales/${sale.id}/discard`)).body).toEqual({ recorded: false, number: null });
      expect((await ana.client.post(`/sales/${sale.id}/discard`)).body).toEqual({ recorded: false, number: null }); // repetir não muda nada
      expect(await ctx.prisma.auditLog.count({ where: { action: 'sale.discard', entityId: sale.id } })).toBe(1);

      // O envio que tinha ficado sem resposta chega agora.
      const late = await ana.client.post('/sales', sale);
      expect(late.status).toBe(409);
      expect(late.body.code).toBe('DISCARDED');
      expect(await ctx.prisma.sale.count({ where: { id: sale.id } })).toBe(0);
      expect(Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock)).toBe(before);
    });

    it('venda ainda sendo gravada: o descarte espera a gravação terminar e avisa que ela entrou', async () => {
      const sessionId = await openSession(ana.client);
      const sale = salePayload(sessionId, 10, { offline: true, operatorToken: await operatorToken(ana.client) });

      // Segura o caixa (como um fechamento demorado): a venda entra na transação e fica parada nele.
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let holding!: () => void;
      const held = new Promise<void>((resolve) => (holding = resolve));
      const holder = ctx.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM cash_sessions WHERE id = ${sessionId}::uuid FOR NO KEY UPDATE`;
          holding();
          await released;
        },
        { timeout: 30_000 },
      );
      await held;

      const sending = ana.client.post('/sales', sale);
      await waitForLockWaiters(1);
      const discarding = ana.client.post(`/sales/${sale.id}/discard`);
      await waitForLockWaiters(2);
      release();
      await holder;

      const [sent, discarded] = await Promise.all([sending, discarding]);
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      expect(discarded.body).toEqual({ recorded: true, number: sent.body.sale.number });
    });

    it('movimentação: a descartada não é gravada se o envio chegar depois; a já gravada não é descartada', async () => {
      const movementId = newId();
      expect((await admin.post(`/stock/movements/${movementId}/discard`)).body).toEqual({ recorded: false });
      const late = await admin.request('POST', '/stock/entries', { id: movementId, productId: product.id, type: 'IN_PURCHASE', quantity: 1 }, pin);
      expect(late.status).toBe(409);
      expect(late.body.code).toBe('DISCARDED');
      expect(await ctx.prisma.stockMovement.count({ where: { id: movementId } })).toBe(0);

      const recordedId = newId();
      expect((await admin.request('POST', '/stock/entries', { id: recordedId, productId: product.id, type: 'IN_PURCHASE', quantity: 1 }, pin)).status).toBe(201);
      expect((await admin.post(`/stock/movements/${recordedId}/discard`)).body).toEqual({ recorded: true });
      expect(await ctx.prisma.discardedOperation.count({ where: { id: recordedId } })).toBe(0);
    });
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

describe('venda recusada na fila: conciliação do gerente (sem descartar)', () => {
  const reconcileAs = (client: ApiClient, payload: object, token?: string) =>
    client.request('POST', '/sales', { ...payload, reconcile: true, reconcileReason: 'Recusada no envio da fila' }, token ? { headers: { 'x-supervisor-token': token } } : {});

  it('comprovante do operador que não vale: recusada no envio; o gerente atesta e ela entra no nome de quem vendeu', async () => {
    const sessionId = await openSession(ana.client);
    await ctx.prisma.cashSession.update({ where: { id: sessionId }, data: { openedAt: new Date(Date.now() - 5 * 86_400_000) } });
    // Venda feita três dias antes de o comprovante existir: o comprovante não vale para ela.
    const payload = salePayload(sessionId, 20, {
      offline: true,
      operatorToken: await operatorToken(ana.client),
      occurredAt: new Date(Date.now() - 72 * 3_600_000).toISOString(),
      expectedOperatorId: ana.id,
    });
    const refused = await bruno.client.post('/sales', payload);
    expect(refused.status).toBe(400);
    expect(await ctx.prisma.sale.count({ where: { id: payload.id } })).toBe(0);

    // Quem envia não tem a permissão: precisa da autorização de um gerente, presa a esta venda.
    const blocked = await reconcileAs(bruno.client, payload);
    expect(blocked.status).toBe(403);
    expect(blocked.body).toMatchObject({ code: 'AUTHORIZATION_REQUIRED', permission: 'sale:reconcile', scope: payload.id });
    const authorization = await bruno.client.post('/pos/authorize', { username: 'gerente', pin: MANAGER_PIN, permission: 'sale:reconcile', scope: payload.id });
    expect(authorization.status, JSON.stringify(authorization.body)).toBe(200);

    const reconciled = await reconcileAs(bruno.client, payload, authorization.body.token);
    expect(reconciled.status, JSON.stringify(reconciled.body)).toBe(201);
    expect(reconciled.body).toMatchObject({ duplicated: false, sale: { id: payload.id, total: 20 } });
    expect((await ctx.prisma.sale.findUniqueOrThrow({ where: { id: payload.id } })).operatorId).toBe(ana.id);

    const managerUser = await ctx.prisma.user.findUniqueOrThrow({ where: { username: 'gerente' } });
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'sale.reconcile', entityId: payload.id } });
    expect(log.userId).toBe(managerUser.id);
    expect(log.details).toMatchObject({ reason: 'Recusada no envio da fila', adjustments: [expect.stringContaining('venda no nome de ana')] });

    // O mesmo envio de novo (a resposta se perdeu): devolve a venda gravada, sem duplicar.
    const again = await reconcileAs(manager, payload);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ duplicated: true, sale: { id: payload.id } });
    expect(await ctx.prisma.sale.count({ where: { id: payload.id } })).toBe(1);
  });

  it('cliente apagado depois da venda: o gerente concilia e ela entra sem o cliente e sem o documento', async () => {
    const sessionId = await openSession(ana.client);
    const customer = await ctx.prisma.customer.create({ data: { name: 'Cliente que pediu exclusão' } });
    const payload = salePayload(sessionId, 10, { offline: true, operatorToken: await operatorToken(ana.client), customerId: customer.id });
    await ctx.prisma.customer.update({ where: { id: customer.id }, data: { name: 'Cliente anonimizado', anonymizedAt: new Date() } });

    expect((await ana.client.post('/sales', payload)).status).toBe(404);
    const reconciled = await reconcileAs(manager, payload);
    expect(reconciled.status, JSON.stringify(reconciled.body)).toBe(201);
    const sale = await ctx.prisma.sale.findUniqueOrThrow({ where: { id: payload.id } });
    expect(sale).toMatchObject({ customerId: null, customerName: null, customerDocument: null });
  });

  it('só venda da fila pode ser conciliada, e a recusa que não tem ajuste continua recusada', async () => {
    const sessionId = await openSession(ana.client);
    const online = await reconcileAs(manager, salePayload(sessionId, 10));
    expect(online.status).toBe(400);

    // Pagamento menor que o total não é algo que o gerente possa atestar.
    const underpaid = salePayload(sessionId, 10, { offline: true, payments: [{ methodId: cashId, amount: 5 }] });
    expect((await reconcileAs(manager, underpaid)).status).toBe(400);
    expect(await ctx.prisma.sale.count({ where: { id: underpaid.id } })).toBe(0);
  });
});
