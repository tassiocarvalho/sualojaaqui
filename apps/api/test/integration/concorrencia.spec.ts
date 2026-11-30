import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PIN, ApiClient, adminClient, createUser, newId, seedProduct, startApp, TestContext } from './helpers';

/**
 * Operações disputando o mesmo dado ao mesmo tempo (dois caixas, sincronização offline chegando
 * durante o fechamento, clique duplo). Cada cenário roda várias vezes: uma condição de corrida
 * aparece só de vez em quando, e é justamente isso que os testes sequenciais não pegam.
 */
let ctx: TestContext;
let admin: ApiClient;
let cash: { id: string };
let terminalSeq = 0;

const stockOf = async (id: string) => Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id } })).currentStock);
const ok = (status: number) => status === 200 || status === 201;

async function openSession(openingAmount = 100) {
  const opened = await admin.post('/cash/open', { terminal: `CC-${++terminalSeq}`, openingAmount });
  expect(opened.status).toBe(201);
  return opened.body.id as string;
}

function salePayload(sessionId: string, items: { productId: string; quantity: number; unitPrice: number }[]) {
  const total = Math.round(items.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0) * 100) / 100;
  return { id: newId(), sessionId, occurredAt: new Date().toISOString(), items, payments: [{ methodId: cash.id, amount: total }] };
}

async function sell(sessionId: string, items: { productId: string; quantity: number; unitPrice: number }[]) {
  const response = await admin.post('/sales', salePayload(sessionId, items));
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.sale as { id: string; items: { id: string }[] };
}

const returnPayload = (sessionId: string, saleId: string, saleItemId: string) => ({
  id: newId(),
  saleId,
  sessionId,
  items: [{ saleItemId, quantity: 1, restock: true }],
  refundMethod: 'STORE_CREDIT',
  reason: 'Teste de concorrência',
});

beforeAll(async () => {
  ctx = await startApp();
  admin = await adminClient(ctx.baseUrl);
  const methods = (await admin.get('/payment-methods')).body as { id: string; code: string | null }[];
  cash = methods.find((m) => m.code === 'CASH')!;
  expect(cash).toBeTruthy();
});
afterAll(() => ctx?.close());

describe('concorrência', () => {
  it('a mesma unidade devolvida em vários caixas ao mesmo tempo só é devolvida uma vez', async () => {
    const product = await seedProduct(ctx.prisma, { name: 'Café 500 g', sku: 'CAF500', salePrice: 18, stock: 100 });
    const sessionId = await openSession();
    for (let round = 0; round < 5; round++) {
      const sale = await sell(sessionId, [{ productId: product.id, quantity: 1, unitPrice: 18 }]);
      const before = await stockOf(product.id);

      const results = await Promise.all(
        Array.from({ length: 8 }, () => admin.post('/returns', returnPayload(sessionId, sale.id, sale.items[0].id))),
      );

      expect(results.filter((r) => ok(r.status))).toHaveLength(1);
      expect(results.filter((r) => !ok(r.status)).every((r) => r.status === 400)).toBe(true);
      expect(await ctx.prisma.saleReturn.count({ where: { saleId: sale.id } })).toBe(1);
      expect(await stockOf(product.id)).toBe(before + 1);
    }
    // Um vale por devolução aceita, nenhum a mais.
    expect(await ctx.prisma.storeCredit.count()).toBe(5);
  });

  it('a mesma devolução reenviada ao mesmo tempo (clique duplo) devolve a já gravada, sem erro', async () => {
    const product = await seedProduct(ctx.prisma, { name: 'Açúcar 1 kg', sku: 'ACU1', salePrice: 5, stock: 100 });
    const sessionId = await openSession();
    const sale = await sell(sessionId, [{ productId: product.id, quantity: 1, unitPrice: 5 }]);
    const payload = returnPayload(sessionId, sale.id, sale.items[0].id);

    const results = await Promise.all(Array.from({ length: 4 }, () => admin.post('/returns', payload)));

    expect(results.map((r) => r.status).every(ok)).toBe(true);
    expect(new Set(results.map((r) => r.body.id))).toEqual(new Set([payload.id]));
    expect(await ctx.prisma.saleReturn.count({ where: { saleId: sale.id } })).toBe(1);
  });

  it('cancelar e devolver a mesma venda ao mesmo tempo: só uma das duas acontece', async () => {
    const product = await seedProduct(ctx.prisma, { name: 'Óleo 900 ml', sku: 'OLE900', salePrice: 9, stock: 100 });
    const sessionId = await openSession();
    for (let round = 0; round < 6; round++) {
      const sale = await sell(sessionId, [{ productId: product.id, quantity: 1, unitPrice: 9 }]);
      const before = await stockOf(product.id);

      const [canceled, returned] = await Promise.all([
        admin.post(`/sales/${sale.id}/cancel`, { reason: 'Teste de concorrência' }),
        admin.post('/returns', returnPayload(sessionId, sale.id, sale.items[0].id)),
      ]);

      expect([ok(canceled.status), ok(returned.status)].filter(Boolean)).toHaveLength(1);
      const saved = await ctx.prisma.sale.findUniqueOrThrow({ where: { id: sale.id }, include: { _count: { select: { returns: true } } } });
      expect(saved.status === 'CANCELED' && saved._count.returns > 0).toBe(false);
      expect(await stockOf(product.id)).toBe(before + 1);
    }
  });

  it('vendas e sangrias chegando durante o fechamento entram no resumo ou são recusadas', async () => {
    const product = await seedProduct(ctx.prisma, { name: 'Pão de forma', sku: 'PAO1', salePrice: 10, stock: 1000 });
    for (let round = 0; round < 4; round++) {
      const sessionId = await openSession(100);
      const operations = [
        ...Array.from({ length: 8 }, () => admin.post('/sales', salePayload(sessionId, [{ productId: product.id, quantity: 1, unitPrice: 10 }]))),
        ...Array.from({ length: 2 }, () => admin.post(`/cash/${sessionId}/movements`, { type: 'WITHDRAWAL', amount: 1, reason: 'Teste de concorrência' })),
      ];
      // O fechamento entra no meio das outras requisições.
      operations.splice(4, 0, admin.post(`/cash/${sessionId}/close`, { countedCash: 0 }));
      const results = await Promise.all(operations);
      expect(results.every((r) => ok(r.status) || r.status === 409), JSON.stringify(results.map((r) => r.status))).toBe(true);

      const session = await ctx.prisma.cashSession.findUniqueOrThrow({ where: { id: sessionId } });
      expect(session.status).toBe('CLOSED');
      const summary = session.closingSummary as { salesCount: number; withdrawals: number; expectedCash: number };
      const sales = await ctx.prisma.sale.count({ where: { sessionId } });
      const withdrawals = await ctx.prisma.cashMovement.count({ where: { sessionId } });
      expect(summary.salesCount).toBe(sales);
      expect(summary.withdrawals).toBe(withdrawals);
      expect(summary.expectedCash).toBe(100 + sales * 10 - withdrawals);
      expect(Number(session.expectedCash)).toBe(summary.expectedCash);
    }
  });

  it('vendas com os mesmos produtos em ordens diferentes, ao mesmo tempo, não travam umas às outras', async () => {
    const a = await seedProduct(ctx.prisma, { name: 'Leite 1 L', sku: 'LEI1', salePrice: 5, stock: 1000 });
    const b = await seedProduct(ctx.prisma, { name: 'Manteiga 200 g', sku: 'MAN200', salePrice: 12, stock: 1000 });
    const c = await seedProduct(ctx.prisma, { name: 'Queijo 500 g', sku: 'QUE500', salePrice: 30, stock: 1000 });
    const sessionId = await openSession();
    const orders = [
      [a, b, c],
      [c, b, a],
      [b, c, a],
      [a, c, b],
    ];
    for (let round = 0; round < 3; round++) {
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          admin.post('/sales', salePayload(sessionId, orders[i % orders.length].map((p) => ({ productId: p.id, quantity: 1, unitPrice: Number(p.salePrice) })))),
        ),
      );
      expect(results.map((r) => r.status), JSON.stringify(results.find((r) => r.status !== 201)?.body)).toEqual(Array(12).fill(201));
    }
    expect(await stockOf(a.id)).toBe(1000 - 36);
  });

  it('fiado: vendas simultâneas do mesmo cliente não estouram o limite, e recebimentos simultâneos não se atropelam', async () => {
    const cashier = (await createUser(admin, ctx.baseUrl, { username: 'operador-fiado', role: 'CASHIER' })).client;
    const methods = (await cashier.get('/payment-methods')).body as { id: string; code: string | null }[];
    const onAccount = methods.find((m) => m.code === 'ON_ACCOUNT')!;
    const product = await seedProduct(ctx.prisma, { name: 'Refrigerante 2 L', sku: 'REF2', salePrice: 30, stock: 100 });
    const customer = await ctx.prisma.customer.create({ data: { name: 'Cliente do Fiado', creditLimit: 100 } });
    const opened = await cashier.post('/cash/open', { terminal: `CC-${++terminalSeq}`, openingAmount: 50 });
    expect(opened.status).toBe(201);
    const sessionId = opened.body.id as string;

    // Limite de 100: cabem três compras de 30; a quarta e a quinta precisam do gerente.
    const sales = await Promise.all(
      Array.from({ length: 5 }, () =>
        cashier.post('/sales', {
          ...salePayload(sessionId, [{ productId: product.id, quantity: 1, unitPrice: 30 }]),
          customerId: customer.id,
          payments: [{ methodId: onAccount.id, amount: 30 }],
        }),
      ),
    );
    expect(sales.filter((r) => r.status === 201)).toHaveLength(3);
    expect(sales.filter((r) => r.status !== 201).every((r) => r.status === 403 && r.body.code === 'AUTHORIZATION_REQUIRED')).toBe(true);
    const open = async () => Number((await cashier.get(`/customers/${customer.id}/credit`)).body.open);
    expect(await open()).toBe(90);

    // Três recebimentos diferentes ao mesmo tempo: todos entram, um depois do outro.
    const receipt = (id = newId()) => ({ id, sessionId, customerId: customer.id, methodId: cash.id, amount: 10 });
    const receipts = await Promise.all(Array.from({ length: 3 }, () => cashier.post('/receipts', receipt())));
    expect(receipts.map((r) => r.status), JSON.stringify(receipts.map((r) => r.body))).toEqual([201, 201, 201]);
    expect(await open()).toBe(60);

    // O mesmo recebimento enviado três vezes (clique duplo): grava um só.
    const same = receipt();
    const repeated = await Promise.all(Array.from({ length: 3 }, () => cashier.post('/receipts', same)));
    expect(repeated.every((r) => ok(r.status) && r.body.id === same.id)).toBe(true);
    expect(await open()).toBe(50);
  });

  it('fiado: recebimento junto com cancelamento ou devolução da venda não deixa parcela paga de venda cancelada nem pago maior que a dívida', async () => {
    const methods = (await admin.get('/payment-methods')).body as { id: string; code: string | null }[];
    const onAccount = methods.find((m) => m.code === 'ON_ACCOUNT')!;
    const product = await seedProduct(ctx.prisma, { name: 'Arroz no fiado', sku: 'ARZF', salePrice: 10, stock: 1000 });
    const sessionId = await openSession(500);

    for (let round = 0; round < 8; round++) {
      const customer = await ctx.prisma.customer.create({ data: { name: `Cliente ${round}`, creditLimit: 1000 } });
      const created = await admin.post('/sales', {
        ...salePayload(sessionId, [{ productId: product.id, quantity: 10, unitPrice: 10 }]),
        customerId: customer.id,
        payments: [{ methodId: onAccount.id, amount: 100 }],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const sale = created.body.sale as { id: string; items: { id: string }[] };
      const receipt = (amount: number) => admin.post('/receipts', { id: newId(), sessionId, customerId: customer.id, methodId: cash.id, amount });

      const [received, other] = await Promise.all(
        round % 2 === 0
          ? [receipt(30), admin.post(`/sales/${sale.id}/cancel`, { reason: 'Teste de concorrência' })]
          : [
              receipt(80),
              admin.post('/returns', {
                id: newId(),
                saleId: sale.id,
                sessionId,
                items: [{ saleItemId: sale.items[0].id, quantity: 5, restock: true }],
                refundMethod: 'ACCOUNT',
                reason: 'Teste de concorrência',
              }),
            ],
      );
      const rows = await ctx.prisma.receivable.findMany({ where: { saleId: sale.id } });
      const label = JSON.stringify({ round, received: [received.status, received.body], other: [other.status, other.body], rows });
      // Nunca pago maior que a parcela.
      for (const row of rows) expect(Number(row.paidAmount), label).toBeLessThanOrEqual(Number(row.amount));
      // As duas não podem passar: ou o recebimento chega antes (e o cancelamento/devolução é recusado ou
      // abate só o que falta), ou chega depois (e não encontra a dívida).
      expect(ok(received.status) && ok(other.status), label).toBe(false);
      expect(ok(received.status) || ok(other.status), label).toBe(true);
      if (round % 2 === 0 && ok(other.status)) {
        // Venda cancelada: nada recebido nas parcelas dela.
        expect(rows.every((r) => r.status === 'CANCELED' && Number(r.paidAmount) === 0), label).toBe(true);
      }
      // O que o cliente deve bate com o que aconteceu.
      const due = rows.filter((r) => r.status === 'OPEN').reduce((sum, r) => sum + Number(r.amount) - Number(r.paidAmount), 0);
      const expected = round % 2 === 0 ? (ok(other.status) ? 0 : 70) : ok(received.status) ? 20 : 50;
      expect(Math.round(due * 100) / 100, label).toBe(expected);
    }
  });

  it('entrada de nota: custo médio certo e sem travar com vendas dos mesmos produtos ao mesmo tempo', async () => {
    // salePrice 10 → custo inicial 5 (seedProduct usa metade do preço).
    const a = await seedProduct(ctx.prisma, { name: 'Detergente', sku: 'DET1', salePrice: 10, stock: 10 });
    const b = await seedProduct(ctx.prisma, { name: 'Esponja', sku: 'ESP1', salePrice: 10, stock: 10 });
    const invoice = async (items: { productId: string; quantity: number; unitCost: number }[]) => {
      const draft = await admin.post('/purchase-invoices', { items: items.map((i) => ({ ...i, description: 'Item da nota' })) });
      expect(draft.status, JSON.stringify(draft.body)).toBe(201);
      return draft.body.id as string;
    };

    // Itens fora da ordem dos produtos: a nota trava em ordem crescente de id, como o caixa.
    const first = await invoice([
      { productId: b.id, quantity: 10, unitCost: 3 },
      { productId: a.id, quantity: 10, unitCost: 7 },
    ]);
    expect((await admin.post(`/purchase-invoices/${first}/finalize`)).status).toBe(200);
    const [savedA, savedB] = await Promise.all([a.id, b.id].map((id) => ctx.prisma.product.findUniqueOrThrow({ where: { id } })));
    expect(Number(savedA.currentStock)).toBe(20);
    expect(Number(savedA.costPrice)).toBe(6); // (10 × 5 + 10 × 7) / 20
    expect(Number(savedB.costPrice)).toBe(4); // (10 × 5 + 10 × 3) / 20

    // Segunda nota lançada no meio de vendas dos mesmos produtos, em ordens diferentes.
    const second = await invoice([
      { productId: b.id, quantity: 5, unitCost: 4 },
      { productId: a.id, quantity: 5, unitCost: 6 },
    ]);
    const sessionId = await openSession();
    const sales = Array.from({ length: 6 }, (_, i) =>
      admin.post('/sales', salePayload(sessionId, (i % 2 ? [a, b] : [b, a]).map((p) => ({ productId: p.id, quantity: 1, unitPrice: 10 })))),
    );
    sales.splice(3, 0, admin.post(`/purchase-invoices/${second}/finalize`));
    const results = await Promise.all(sales);
    expect(results.map((r) => r.status), JSON.stringify(results.find((r) => !ok(r.status))?.body)).toEqual([201, 201, 201, 200, 201, 201, 201]);
    expect(await stockOf(a.id)).toBe(20 + 5 - 6);
    expect(await stockOf(b.id)).toBe(20 + 5 - 6);
  });

  it('com "bloquear venda sem estoque": vendas simultâneas nunca deixam o saldo negativo e a recusada não grava nada', async () => {
    const enabled = await admin.patch('/settings', { pos: { blockSaleWithoutStock: true } });
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    try {
      const product = await seedProduct(ctx.prisma, { name: 'Ovos dúzia', sku: 'OVO12', salePrice: 12, stock: 3 });
      const other = await seedProduct(ctx.prisma, { name: 'Farinha 1 kg', sku: 'FAR1', salePrice: 6, stock: 100 });
      const sessionId = await openSession();
      // Cada venda leva também outro produto: a recusada não pode ter baixado o estoque dele.
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          admin.post('/sales', salePayload(sessionId, [
            { productId: other.id, quantity: 1, unitPrice: 6 },
            { productId: product.id, quantity: 1, unitPrice: 12 },
          ])),
        ),
      );
      expect(results.filter((r) => r.status === 201)).toHaveLength(3);
      const refused = results.filter((r) => r.status !== 201);
      expect(refused.every((r) => r.status === 409 && r.body.code === 'INSUFFICIENT_STOCK'), JSON.stringify(refused.map((r) => r.body))).toBe(true);
      expect(refused[0].body.message).toContain('Ovos dúzia');
      expect(await stockOf(product.id)).toBe(0);
      expect(await stockOf(other.id)).toBe(97);
      expect(await ctx.prisma.sale.count({ where: { sessionId } })).toBe(3);
    } finally {
      await admin.patch('/settings', { pos: { blockSaleWithoutStock: false } });
    }
  });

  it('salvar o rascunho da nota enquanto ela é lançada: o estoque bate com os itens gravados', async () => {
    for (let round = 0; round < 6; round++) {
      const product = await seedProduct(ctx.prisma, { name: `Arroz ${round}`, sku: `ARZ${round}`, salePrice: 10, stock: 0 });
      const items = (quantity: number) => ({ items: [{ productId: product.id, quantity, unitCost: 4, description: 'Arroz 5 kg' }] });
      const draft = await admin.post('/purchase-invoices', items(5));
      expect(draft.status, JSON.stringify(draft.body)).toBe(201);

      const [finalized, saved] = await Promise.all([
        admin.post(`/purchase-invoices/${draft.body.id}/finalize`),
        admin.request('PUT', `/purchase-invoices/${draft.body.id}`, items(9)),
      ]);
      expect(finalized.status, JSON.stringify(finalized.body)).toBe(200);
      // Ou o rascunho foi salvo antes (e a nota entra com 9), ou é recusado por já estar lançada.
      expect([200, 400]).toContain(saved.status);

      const invoice = await ctx.prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: draft.body.id }, include: { items: true } });
      expect(invoice.status).toBe('FINALIZED');
      const recorded = invoice.items.reduce((sum, item) => sum + Number(item.quantity), 0);
      expect(await stockOf(product.id)).toBe(recorded);
      expect(recorded).toBe(saved.status === 200 ? 9 : 5);
    }
  });

  it('solicitação de pedido: não abre duas para o mesmo produto nem aceita duas mudanças de situação', async () => {
    const product = await seedProduct(ctx.prisma, { name: 'Feijão 1 kg', sku: 'FEI1', salePrice: 8, stock: 50 });
    const created = await Promise.all(Array.from({ length: 6 }, () => admin.post('/purchase-requests', { productId: product.id, quantity: 10 })));
    expect(created.filter((r) => r.status === 201)).toHaveLength(1);
    expect(created.filter((r) => r.status !== 201).every((r) => r.status === 409)).toBe(true);
    expect(await ctx.prisma.purchaseRequest.count({ where: { productId: product.id } })).toBe(1);

    for (let round = 0; round < 5; round++) {
      await ctx.prisma.purchaseRequest.deleteMany({ where: { productId: product.id } });
      const request = await admin.post('/purchase-requests', { productId: product.id, quantity: 10 });
      expect((await admin.patch(`/purchase-requests/${request.body.id}/status`, { status: 'ORDERED' })).status).toBe(200);
      const changes = await Promise.all(
        ['RECEIVED', 'CANCELED', 'RECEIVED', 'CANCELED'].map((status) => admin.patch(`/purchase-requests/${request.body.id}/status`, { status })),
      );
      expect(changes.filter((r) => r.status === 200), JSON.stringify(changes.map((r) => r.status))).toHaveLength(1);
      expect(changes.filter((r) => r.status !== 200).every((r) => r.status === 400)).toBe(true);
    }
  });

  it('duas alterações das configurações ao mesmo tempo: nenhuma se perde', async () => {
    const before = (await admin.get('/settings')).body;
    try {
      for (let round = 0; round < 5; round++) {
        const [a, b] = await Promise.all([
          admin.patch('/settings', { orderCoverageDays: 10 + round }),
          admin.patch('/settings', { trashRetentionDays: 20 + round }),
        ]);
        expect([a.status, b.status]).toEqual([200, 200]);
        const row = await ctx.prisma.setting.findFirstOrThrow({ where: { key: 'system' } });
        const saved = row.value as { orderCoverageDays: number; trashRetentionDays: number };
        expect([saved.orderCoverageDays, saved.trashRetentionDays]).toEqual([10 + round, 20 + round]);
        const current = (await admin.get('/settings')).body;
        expect([current.orderCoverageDays, current.trashRetentionDays]).toEqual([10 + round, 20 + round]);
      }
    } finally {
      await admin.patch('/settings', { orderCoverageDays: before.orderCoverageDays, trashRetentionDays: before.trashRetentionDays });
    }
  });

  it('produto virando kit enquanto recebe uma entrada: kit nunca fica com estoque próprio', async () => {
    const component = await seedProduct(ctx.prisma, { name: 'Sabonete', sku: 'SAB1', salePrice: 3, stock: 100 });
    const pin = { headers: { 'x-operation-pin': ADMIN_PIN } };
    for (let round = 0; round < 6; round++) {
      const product = await seedProduct(ctx.prisma, { name: `Kit banho ${round}`, sku: `KITB${round}`, salePrice: 20, stock: 0 });
      const [toKit, entry] = await Promise.all([
        admin.request('PATCH', `/products/${product.id}`, { isKit: true, components: [{ productId: component.id, quantity: 2 }] }, pin),
        admin.request('POST', '/stock/entries', { productId: product.id, type: 'IN_PURCHASE', quantity: 5 }, pin),
      ]);
      const saved = await ctx.prisma.product.findUniqueOrThrow({ where: { id: product.id } });
      expect(ok(toKit.status) !== ok(entry.status), JSON.stringify([toKit.body, entry.body])).toBe(true);
      // Ou virou kit sem estoque (a entrada foi recusada), ou continua produto com a entrada.
      expect({ isKit: saved.isKit, stock: Number(saved.currentStock) }).toEqual(saved.isKit ? { isKit: true, stock: 0 } : { isKit: false, stock: 5 });
    }
  });

  it('venda grande (150 itens diferentes) é gravada dentro do tempo', async () => {
    const products = [];
    for (let i = 0; i < 150; i++) {
      products.push(await seedProduct(ctx.prisma, { name: `Item ${i}`, sku: `GRD${i}`, salePrice: 2, stock: 50 }));
    }
    const sessionId = await openSession();
    const started = performance.now();
    const response = await admin.post('/sales', salePayload(sessionId, products.map((p) => ({ productId: p.id, quantity: 1, unitPrice: 2 }))));
    const elapsed = Math.round(performance.now() - started);
    console.log(`venda de 150 itens: ${elapsed} ms`);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.sale.items).toHaveLength(150);
  });
});
