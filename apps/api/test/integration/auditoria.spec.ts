import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient, adminClient, newId, seedProduct, startApp, TestContext } from './helpers';

/**
 * A auditoria e a operação são gravadas juntas: se o registro da auditoria não puder ser gravado,
 * a operação também não é (nada de venda, devolução ou fechamento de caixa sem o seu registro).
 */
let ctx: TestContext;
let admin: ApiClient;
let cashId: string;
let product: { id: string };

beforeAll(async () => {
  ctx = await startApp();
  admin = await adminClient(ctx.baseUrl);
  const methods = (await admin.get('/payment-methods')).body as { id: string; code: string | null }[];
  cashId = methods.find((m) => m.code === 'CASH')!.id;
  product = await seedProduct(ctx.prisma, { name: 'Biscoito', sku: 'AUD1', salePrice: 4, stock: 100 });
});
afterAll(() => ctx?.close());
afterEach(async () => {
  await ctx.prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS falha_auditoria ON audit_logs');
});

/** Simula a gravação da auditoria falhando (disco cheio, queda no meio) para uma ação. */
async function breakAudit(action: string) {
  await ctx.prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION falha_auditoria() RETURNS trigger AS $$
    BEGIN
      IF NEW.action = TG_ARGV[0] THEN RAISE EXCEPTION 'falha simulada na auditoria'; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await ctx.prisma.$executeRawUnsafe(`CREATE TRIGGER falha_auditoria BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION falha_auditoria('${action}')`);
}

const stock = async () => Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock);

describe('auditoria junto com a operação', () => {
  it('se o registro da venda não grava, a venda também não (e o estoque não muda)', async () => {
    const session = (await admin.post('/cash/open', { terminal: 'AUD-1', openingAmount: 20 })).body.id as string;
    const before = await stock();
    await breakAudit('sale.create');

    const sale = { id: newId(), sessionId: session, occurredAt: new Date().toISOString(), items: [{ productId: product.id, quantity: 2, unitPrice: 4 }], payments: [{ methodId: cashId, amount: 8 }] };
    const response = await admin.post('/sales', sale);
    expect(response.status).toBe(500);
    expect(response.body.reference).toMatch(/^ERR-/);
    expect(await ctx.prisma.sale.count({ where: { id: sale.id } })).toBe(0);
    expect(await stock()).toBe(before);

    // Com a auditoria de volta, o reenvio da mesma venda grava a venda e o registro.
    await ctx.prisma.$executeRawUnsafe('DROP TRIGGER falha_auditoria ON audit_logs');
    expect((await admin.post('/sales', sale)).status).toBe(201);
    expect(await ctx.prisma.auditLog.count({ where: { action: 'sale.create', entityId: sale.id } })).toBe(1);
    expect(await stock()).toBe(before - 2);
  });

  it('devolução e fechamento de caixa também não acontecem sem o registro', async () => {
    const session = (await admin.post('/cash/open', { terminal: 'AUD-2', openingAmount: 20 })).body.id as string;
    const created = await admin.post('/sales', {
      id: newId(),
      sessionId: session,
      occurredAt: new Date().toISOString(),
      items: [{ productId: product.id, quantity: 1, unitPrice: 4 }],
      payments: [{ methodId: cashId, amount: 4 }],
    });
    expect(created.status).toBe(201);

    await breakAudit('sale.return');
    const returned = await admin.post('/returns', {
      id: newId(),
      saleId: created.body.sale.id,
      sessionId: session,
      items: [{ saleItemId: created.body.sale.items[0].id, quantity: 1, restock: true }],
      refundMethod: 'STORE_CREDIT',
      reason: 'Teste',
    });
    expect(returned.status).toBe(500);
    expect(await ctx.prisma.saleReturn.count({ where: { saleId: created.body.sale.id } })).toBe(0);
    await ctx.prisma.$executeRawUnsafe('DROP TRIGGER falha_auditoria ON audit_logs');

    await breakAudit('cash.close');
    expect((await admin.post(`/cash/${session}/close`, { countedCash: 24 })).status).toBe(500);
    expect((await ctx.prisma.cashSession.findUniqueOrThrow({ where: { id: session } })).status).toBe('OPEN');
  });

  it('a cadeia continua íntegra com vendas simultâneas gravando a auditoria na própria transação', async () => {
    const session = (await admin.post('/cash/open', { terminal: 'AUD-3', openingAmount: 20 })).body.id as string;
    const started = performance.now();
    const results = await Promise.all(
      Array.from({ length: 15 }, () =>
        admin.post('/sales', {
          id: newId(),
          sessionId: session,
          occurredAt: new Date().toISOString(),
          items: [{ productId: product.id, quantity: 1, unitPrice: 4 }],
          payments: [{ methodId: cashId, amount: 4 }],
        }),
      ),
    );
    console.log(`15 vendas simultâneas: ${Math.round(performance.now() - started)} ms`);
    expect(results.every((r) => r.status === 201)).toBe(true);
    const integrity = await admin.get('/audit/integrity');
    expect(integrity.body).toMatchObject({ ok: true, problemCount: 0 });
  });
});
