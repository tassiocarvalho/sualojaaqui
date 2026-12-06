import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient, adminClient, createUser, newId, seedProduct, startApp, TestContext } from './helpers';

/**
 * O mesmo turno aberto em dois aparelhos (os dois com o mesmo nome de terminal). A sangria ou o suprimento
 * sem confirmação fica guardado só no aparelho que lançou: se o envio nem saiu dele, o servidor não sabe
 * que ele existe. Por isso o turno fica com o aparelho que o abriu: só ele lança sangria e suprimento e
 * fecha o caixa. Outro aparelho assume o turno só por transferência, autorizada por um supervisor e com a
 * gaveta contada. Aparelhos de terminais diferentes (gavetas diferentes) seguem independentes.
 */
let ctx: TestContext;
let manager: ApiClient;
let managerId: string;
let cashier: ApiClient;
const MANAGER_PIN = '246810';

beforeAll(async () => {
  ctx = await startApp();
  const admin = await adminClient(ctx.baseUrl);
  const createdManager = await createUser(admin, ctx.baseUrl, { username: 'gerente', role: 'MANAGER', pin: MANAGER_PIN });
  manager = createdManager.client;
  managerId = createdManager.id;
  cashier = (await createUser(admin, ctx.baseUrl, { username: 'operador', role: 'CASHIER' })).client;
});
afterAll(() => ctx?.close());

const movements = (sessionId: string) => ctx.prisma.cashMovement.count({ where: { sessionId } });
const supply = (id = newId()) => ({ id, type: 'SUPPLY', amount: 5, reason: 'Troco do banco' });

/** Abre o turno do terminal com R$ 50,00. */
async function openOn(client: ApiClient, terminal: string) {
  const opened = await client.post('/cash/open', { terminal, openingAmount: 50 });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  return opened.body.id as string;
}

/** O supervisor libera, com usuário e PIN no aparelho do operador, a transferência do turno. */
async function authorizeTransfer(client: ApiClient) {
  const authorization = await client.post('/pos/authorize', { username: 'gerente', pin: MANAGER_PIN, permission: 'cash:transfer' });
  expect(authorization.status, JSON.stringify(authorization.body)).toBe(200);
  return authorization.body.token as string;
}

describe('o mesmo turno em dois aparelhos', () => {
  it('suprimento que nem saiu do aparelho A: o B não fecha o turno; depois da resolução e da transferência com supervisor, fecha sem diferença', async () => {
    const a = manager.onDevice(newId());
    const b = cashier.onDevice(newId());
    const sessionId = await openOn(a, 'CX-DOIS-ANTES');
    const pending = supply(); // ficou no aparelho A: o envio não chegou ao servidor

    // O aparelho B tenta fechar o mesmo turno com R$ 55,00 contados: recusado, o turno está com o A.
    const closing = await b.post(`/cash/${sessionId}/close`, { countedCash: 55 });
    expect(closing.status, JSON.stringify(closing.body)).toBe(409);
    expect(closing.body.code).toBe('CASH_OTHER_DEVICE');
    // O B vê o turno sabendo que ele está com outro aparelho, e também não mexe na gaveta.
    expect((await b.get('/cash/current?terminal=CX-DOIS-ANTES')).body).toMatchObject({ id: sessionId, device: 'other' });
    expect((await a.get('/cash/current?terminal=CX-DOIS-ANTES')).body.device).toBe('this');
    const otherSupply = await b.post(`/cash/${sessionId}/movements`, supply());
    expect(otherSupply.status).toBe(409);
    expect(otherSupply.body.code).toBe('CASH_OTHER_DEVICE');
    expect((await ctx.prisma.cashSession.findUniqueOrThrow({ where: { id: sessionId } })).status).toBe('OPEN');
    expect(await movements(sessionId)).toBe(0);

    // Resolução no aparelho A: o mesmo suprimento (mesmo id) chega agora e entra uma vez.
    const resent = await a.post(`/cash/${sessionId}/movements`, pending);
    expect(resent.status).toBe(201);
    expect(resent.body).toMatchObject({ id: pending.id, duplicated: false });
    // Resolvido, o turno continua com o aparelho A: o B só fecha depois de assumir o turno.
    expect((await b.post(`/cash/${sessionId}/close`, { countedCash: 55 })).body.code).toBe('CASH_OTHER_DEVICE');

    // Transferência: sem supervisor, não; com ele e a gaveta contada (R$ 55,00), o turno passa para o B.
    const transfer = { id: newId(), countedCash: 55, expectedCash: 55, note: 'Aparelho A travou' };
    const denied = await b.post(`/cash/${sessionId}/transfer`, transfer);
    expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    expect(denied.body).toMatchObject({ code: 'AUTHORIZATION_REQUIRED', permission: 'cash:transfer' });
    b.supervisorToken = await authorizeTransfer(b);
    const transferred = await b.post(`/cash/${sessionId}/transfer`, transfer);
    b.supervisorToken = undefined;
    expect(transferred.status, JSON.stringify(transferred.body)).toBe(200);
    expect(transferred.body).toMatchObject({ id: transfer.id, expectedCash: 55, countedCash: 55, difference: 0, duplicated: false, authorizedBy: { id: managerId } });
    // O reenvio da mesma transferência (resposta perdida) devolve a gravada, sem pedir o supervisor de novo.
    expect((await b.post(`/cash/${sessionId}/transfer`, transfer)).body).toMatchObject({ id: transfer.id, duplicated: true });
    expect(await ctx.prisma.cashTransfer.count({ where: { sessionId } })).toBe(1);
    expect((await b.get('/cash/current?terminal=CX-DOIS-ANTES')).body.device).toBe('this');
    expect((await a.get('/cash/current?terminal=CX-DOIS-ANTES')).body.device).toBe('other');

    // Agora quem não mexe na gaveta é o A.
    expect((await a.post(`/cash/${sessionId}/movements`, supply())).body.code).toBe('CASH_OTHER_DEVICE');
    expect((await a.post(`/cash/${sessionId}/close`, { countedCash: 55 })).body.code).toBe('CASH_OTHER_DEVICE');

    // O operador do B (que não abriu o turno) fecha e recebe o relatório do turno.
    const closed = await b.post(`/cash/${sessionId}/close`, { countedCash: 55 });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body).toMatchObject({ status: 'CLOSED', expectedCash: 55, countedCash: 55, difference: 0 });
    expect(await movements(sessionId)).toBe(1);
    // O reenvio atrasado do aparelho A devolve o lançamento gravado, sem lançar de novo.
    expect((await a.post(`/cash/${sessionId}/movements`, pending)).body).toMatchObject({ id: pending.id, duplicated: true });
    expect(await movements(sessionId)).toBe(1);
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'cash.transfer', entityId: sessionId } });
    expect(log.details).toMatchObject({ expectedCash: 55, countedCash: 55, difference: 0, authorizedById: managerId });
  });

  it('suprimento gravado com a resposta perdida: a transferência confere a gaveta com ele, e o reenvio do aparelho A não duplica', async () => {
    const a = manager.onDevice(newId());
    const b = cashier.onDevice(newId());
    const sessionId = await openOn(a, 'CX-DOIS-DEPOIS');
    const pending = supply();
    expect((await a.post(`/cash/${sessionId}/movements`, pending)).status).toBe(201); // gravado; a resposta não chegou ao A

    expect((await b.post(`/cash/${sessionId}/close`, { countedCash: 55 })).body.code).toBe('CASH_OTHER_DEVICE');

    // A gaveta foi contada olhando um resumo antigo (R$ 50,00): o servidor recusa e informa o valor de agora.
    b.supervisorToken = await authorizeTransfer(b);
    const stale = await b.post(`/cash/${sessionId}/transfer`, { id: newId(), countedCash: 55, expectedCash: 50 });
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
    expect(stale.body).toMatchObject({ code: 'CASH_CHANGED', expectedCash: 55 });
    expect(await ctx.prisma.cashTransfer.count({ where: { sessionId } })).toBe(0);

    b.supervisorToken = await authorizeTransfer(b);
    const transferred = await b.post(`/cash/${sessionId}/transfer`, { id: newId(), countedCash: 55, expectedCash: 55 });
    b.supervisorToken = undefined;
    expect(transferred.status, JSON.stringify(transferred.body)).toBe(200);
    expect(transferred.body.difference).toBe(0);

    const closed = await b.post(`/cash/${sessionId}/close`, { countedCash: 55 });
    expect(closed.body).toMatchObject({ status: 'CLOSED', expectedCash: 55, difference: 0 });
    expect((await a.post(`/cash/${sessionId}/movements`, pending)).body).toMatchObject({ id: pending.id, duplicated: true });
    expect(await movements(sessionId)).toBe(1);
  });

  it('aparelho A fora do ar: a transferência registra a sobra contada; o suprimento lançado no B fecha sem diferença, e o envio atrasado do A é recusado', async () => {
    const a = manager.onDevice(newId());
    const b = manager.onDevice(newId());
    const sessionId = await openOn(a, 'CX-DOIS-FORA');
    const pending = supply(); // nunca saiu do A

    // Quem tem a permissão (o gerente) transfere sem pedir outro supervisor.
    const transferred = await b.post(`/cash/${sessionId}/transfer`, { id: newId(), countedCash: 55, expectedCash: 50, note: 'Aparelho A sem rede' });
    expect(transferred.status, JSON.stringify(transferred.body)).toBe(200);
    expect(transferred.body).toMatchObject({ expectedCash: 50, countedCash: 55, difference: 5, authorizedBy: null });

    // O supervisor reconhece o suprimento feito no A e o lança no B (o turno agora é dele).
    const recorded = await b.post(`/cash/${sessionId}/movements`, { ...supply(), reason: 'Suprimento feito no aparelho A sem confirmação' });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    // O envio do A que chega depois da transferência é recusado: a gaveta não conta o suprimento duas vezes.
    const late = await a.post(`/cash/${sessionId}/movements`, pending);
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('CASH_OTHER_DEVICE');

    const closed = await b.post(`/cash/${sessionId}/close`, { countedCash: 55 });
    expect(closed.body).toMatchObject({ status: 'CLOSED', expectedCash: 55, difference: 0 });
    expect(closed.body.transfers).toEqual([expect.objectContaining({ expectedCash: 50, countedCash: 55, difference: 5 })]);
    expect(await movements(sessionId)).toBe(1);
  });

  it('terminais diferentes (gavetas diferentes) seguem independentes, inclusive ao mesmo tempo', async () => {
    const a = manager.onDevice(newId());
    const b = manager.onDevice(newId());
    const [first, second] = await Promise.all([openOn(a, 'CX-GAVETA-1'), openOn(b, 'CX-GAVETA-2')]);
    const [s1, s2] = await Promise.all([
      a.post(`/cash/${first}/movements`, supply()),
      b.post(`/cash/${second}/movements`, { id: newId(), type: 'WITHDRAWAL', amount: 20, reason: 'Depósito no cofre' }),
    ]);
    expect([s1.status, s2.status]).toEqual([201, 201]);
    const [c1, c2] = await Promise.all([a.post(`/cash/${first}/close`, { countedCash: 55 }), b.post(`/cash/${second}/close`, { countedCash: 30 })]);
    expect(c1.body).toMatchObject({ status: 'CLOSED', expectedCash: 55, difference: 0 });
    expect(c2.body).toMatchObject({ status: 'CLOSED', expectedCash: 30, difference: 0 });
  });

  it('turno aberto antes da atualização (sem aparelho registrado): o primeiro aparelho que mexe na gaveta fica com ele', async () => {
    const legacy = manager; // sem o cabeçalho do aparelho, como o caixa da versão anterior
    const sessionId = await openOn(legacy, 'CX-ANTIGO');
    expect((await legacy.get('/cash/current?terminal=CX-ANTIGO')).body.device).toBe('unassigned');
    const a = manager.onDevice(newId());
    expect((await a.post(`/cash/${sessionId}/movements`, supply())).status).toBe(201);
    expect((await a.get('/cash/current?terminal=CX-ANTIGO')).body.device).toBe('this');
    const b = manager.onDevice(newId());
    expect((await b.post(`/cash/${sessionId}/close`, { countedCash: 55 })).body.code).toBe('CASH_OTHER_DEVICE');
    // Sem identificação também não: o servidor não sabe se o pedido vem do aparelho do turno.
    expect((await legacy.post(`/cash/${sessionId}/close`, { countedCash: 55 })).body.code).toBe('CASH_OTHER_DEVICE');
    expect((await a.post(`/cash/${sessionId}/close`, { countedCash: 55 })).body).toMatchObject({ status: 'CLOSED', difference: 0 });
  });

  it('turno sem aparelho: o primeiro aparelho que abre o caixa fica com ele, antes de qualquer lançamento', async () => {
    const sessionId = await openOn(manager, 'CX-ANTIGO-TELA');
    const a = manager.onDevice(newId());
    const b = manager.onDevice(newId());
    // O aparelho A abre a tela do caixa (e pode ter um suprimento pendente guardado nele).
    expect((await a.get('/cash/current?terminal=CX-ANTIGO-TELA')).body.device).toBe('this');
    expect((await b.get('/cash/current?terminal=CX-ANTIGO-TELA')).body.device).toBe('other');
    expect((await b.post(`/cash/${sessionId}/close`, { countedCash: 50 })).body.code).toBe('CASH_OTHER_DEVICE');
    expect((await ctx.prisma.cashSession.findUniqueOrThrow({ where: { id: sessionId } })).status).toBe('OPEN');
  });

  it('turno sem aparelho, dois suprimentos de aparelhos diferentes ao mesmo tempo: um fica com o turno, o outro é recusado', async () => {
    for (let round = 0; round < 5; round++) {
      const sessionId = await openOn(manager, `CX-ANTIGO-DISPUTA-${round}`);
      const [first, second] = await Promise.all([
        manager.onDevice(newId()).post(`/cash/${sessionId}/movements`, supply()),
        manager.onDevice(newId()).post(`/cash/${sessionId}/movements`, supply()),
      ]);
      expect([first.status, second.status].sort(), JSON.stringify([first.body, second.body])).toEqual([201, 409]);
      expect([first.body.code, second.body.code]).toContain('CASH_OTHER_DEVICE');
      expect(await movements(sessionId)).toBe(1);
    }
  });

  describe('dinheiro que sai ou entra na gaveta pelo pós-venda', () => {
    let methods: { id: string; code: string | null; kind: string }[];
    const method = (kind: string) => methods.find((m) => m.kind === kind)!.id;
    const expectedCash = async (client: ApiClient, terminal: string) => (await client.get(`/cash/current?terminal=${terminal}`)).body.summary.expectedCash as number;

    beforeAll(async () => {
      methods = (await manager.get('/payment-methods')).body;
    });

    /** Turno do aparelho A com uma venda de R$ 20,00 em dinheiro e um cliente devendo R$ 40,00 no fiado. */
    async function shiftWithSaleAndCredit(a: ApiClient, terminal: string) {
      const sessionId = await openOn(a, terminal);
      const product = await seedProduct(ctx.prisma, { name: `Produto ${terminal}`, sku: `SKU-${terminal}`, salePrice: 20, stock: 50 });
      const sale = async (payments: { methodId: string; amount: number }[], customerId?: string) => {
        const total = payments.reduce((sum, p) => sum + p.amount, 0);
        const created = await a.post('/sales', {
          id: newId(),
          sessionId,
          occurredAt: new Date().toISOString(),
          customerId,
          items: [{ productId: product.id, quantity: total / 20, unitPrice: 20 }],
          payments,
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        return created.body.sale as { id: string; items: { id: string }[] };
      };
      const sold = await sale([{ methodId: method('CASH'), amount: 20 }]);
      const customer = await ctx.prisma.customer.create({ data: { name: `Cliente ${terminal}`, creditLimit: 500 } });
      await sale([{ methodId: method('ON_ACCOUNT'), amount: 40 }], customer.id);
      const cashReturn = (id = newId()) => ({
        id,
        saleId: sold.id,
        sessionId,
        items: [{ saleItemId: sold.items[0].id, quantity: 1, restock: true }],
        refundMethod: 'CASH',
        reason: 'Cliente desistiu',
      });
      const receipt = (kind: string, amount = 10) => ({ id: newId(), sessionId, customerId: customer.id, methodId: method(kind), amount });
      return { sessionId, sold, customer, cashReturn, receipt };
    }

    it('de outro aparelho, devolução e recebimento de fiado em dinheiro são recusados (antes de pedir o supervisor) e a gaveta não muda', async () => {
      const a = manager.onDevice(newId());
      const b = manager.onDevice(newId());
      const { sessionId, customer, cashReturn, receipt } = await shiftWithSaleAndCredit(a, 'CX-POS-VENDA');
      expect(await expectedCash(a, 'CX-POS-VENDA')).toBe(70); // 50 de abertura + 20 da venda

      const refund = await b.post('/returns', cashReturn());
      expect(refund.status, JSON.stringify(refund.body)).toBe(409);
      expect(refund.body.code).toBe('CASH_OTHER_DEVICE');
      // Quem não tem a permissão de devolver também recebe a recusa do aparelho, e não o pedido de supervisor.
      const asCashier = await cashier.onDevice(newId()).post('/returns', cashReturn());
      expect(asCashier.body.code, JSON.stringify(asCashier.body)).toBe('CASH_OTHER_DEVICE');
      const received = await b.post('/receipts', receipt('CASH'));
      expect(received.status, JSON.stringify(received.body)).toBe(409);
      expect(received.body.code).toBe('CASH_OTHER_DEVICE');

      expect(await ctx.prisma.saleReturn.count({ where: { sessionId } })).toBe(0);
      expect(await ctx.prisma.customerReceipt.count({ where: { sessionId } })).toBe(0);
      expect(Number((await a.get(`/customers/${customer.id}/credit`)).body.open)).toBe(40);
      expect(await expectedCash(a, 'CX-POS-VENDA')).toBe(70);

      // O que não mexe na gaveta segue liberado em qualquer aparelho: recebimento no PIX e devolução em vale.
      expect((await b.post('/receipts', receipt('PIX'))).status).toBe(201);
      const voucher = await b.post('/returns', { ...cashReturn(), refundMethod: 'STORE_CREDIT' });
      expect(voucher.status, JSON.stringify(voucher.body)).toBe(201);
      expect(await expectedCash(a, 'CX-POS-VENDA')).toBe(70);
    });

    it('no aparelho com o turno passam; depois da transferência, só no novo aparelho', async () => {
      const a = manager.onDevice(newId());
      const b = manager.onDevice(newId());
      const { sessionId, cashReturn, receipt } = await shiftWithSaleAndCredit(a, 'CX-POS-DONO');

      expect((await a.post('/receipts', receipt('CASH'))).status).toBe(201);
      expect(await expectedCash(a, 'CX-POS-DONO')).toBe(80);

      const transferred = await b.post(`/cash/${sessionId}/transfer`, { id: newId(), countedCash: 80, expectedCash: 80 });
      expect(transferred.status, JSON.stringify(transferred.body)).toBe(200);

      // O aparelho A não tira mais dinheiro da gaveta; o B, sim.
      expect((await a.post('/returns', cashReturn())).body.code).toBe('CASH_OTHER_DEVICE');
      expect((await a.post('/receipts', receipt('CASH'))).body.code).toBe('CASH_OTHER_DEVICE');
      const refund = await b.post('/returns', cashReturn());
      expect(refund.status, JSON.stringify(refund.body)).toBe(201);
      expect(await expectedCash(b, 'CX-POS-DONO')).toBe(60);
      const closed = await b.post(`/cash/${sessionId}/close`, { countedCash: 60 });
      expect(closed.body).toMatchObject({ status: 'CLOSED', expectedCash: 60, difference: 0 });
    });

    it('troco do fiado só em dinheiro: um Pix configurado com "Dá troco" não aceita valor a mais', async () => {
      const a = manager.onDevice(newId());
      const { sessionId, customer, receipt } = await shiftWithSaleAndCredit(a, 'CX-POS-TROCO');
      const pixWithChange = await ctx.prisma.paymentMethod.create({ data: { name: 'Pix com troco', kind: 'PIX', allowsChange: true } });

      // R$ 15,00 no Pix para quitar R$ 10,00: os R$ 5,00 de troco sairiam da gaveta sem entrar no esperado.
      const refused = await a.post('/receipts', { ...receipt('PIX'), methodId: pixWithChange.id, received: 15 });
      expect(refused.status, JSON.stringify(refused.body)).toBe(400);
      expect(refused.body.message).toMatch(/troco.*dinheiro/i);
      expect(await ctx.prisma.customerReceipt.count({ where: { sessionId } })).toBe(0);
      expect(Number((await a.get(`/customers/${customer.id}/credit`)).body.open)).toBe(40);

      // O valor exato no mesmo Pix passa; em dinheiro, o troco sai da gaveta e o esperado sobe só o recebido.
      expect((await a.post('/receipts', { ...receipt('PIX'), methodId: pixWithChange.id, received: 10 })).status).toBe(201);
      const cash = await a.post('/receipts', { ...receipt('CASH'), received: 15 });
      expect(cash.status, JSON.stringify(cash.body)).toBe(201);
      expect(cash.body).toMatchObject({ amount: 10, received: 15, change: 5 });
      expect(await expectedCash(a, 'CX-POS-TROCO')).toBe(80);
    });

    it('turno sem aparelho: o recebimento em dinheiro fica com o turno para o aparelho que o lançou', async () => {
      const { sessionId, receipt } = await shiftWithSaleAndCredit(manager, 'CX-POS-ANTIGO');
      const a = manager.onDevice(newId());
      expect((await a.post('/receipts', receipt('CASH'))).status).toBe(201);
      expect((await ctx.prisma.cashSession.findUniqueOrThrow({ where: { id: sessionId } })).deviceId).not.toBeNull();
      expect((await a.get('/cash/current?terminal=CX-POS-ANTIGO')).body.device).toBe('this');
      expect((await manager.onDevice(newId()).post('/receipts', receipt('CASH'))).body.code).toBe('CASH_OTHER_DEVICE');
    });
  });

  it('pedido sem identificação do aparelho num turno com aparelho: a mensagem pede para atualizar a página', async () => {
    const sessionId = await openOn(manager.onDevice(newId()), 'CX-TELA-ANTIGA');
    const refused = await manager.post(`/cash/${sessionId}/close`, { countedCash: 50 });
    expect(refused.body.code).toBe('CASH_OTHER_DEVICE');
    expect(refused.body.message).toMatch(/atualize a página/i);
  });
});
