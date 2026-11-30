import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PIN, ApiClient, adminClient, seedProduct, startApp, TestContext } from './helpers';

/** Consultas que precisam bater com o que o sistema faz de verdade (kit disponível, extrato do fiado). */
let ctx: TestContext;
let admin: ApiClient;
const pin = { headers: { 'x-operation-pin': ADMIN_PIN } };

beforeAll(async () => {
  ctx = await startApp();
  admin = await adminClient(ctx.baseUrl);
});
afterAll(() => ctx?.close());

const skusIn = async (status: string) =>
  ((await admin.get(`/products?status=${status}&pageSize=100`)).body.items as { sku: string }[]).map((p) => p.sku);

describe('kits nos filtros de estoque', () => {
  it('o filtro concorda com a ficha: kit com item na lixeira ou sem saldo aparece sem estoque', async () => {
    const soap = await seedProduct(ctx.prisma, { name: 'Sabonete', sku: 'KSAB', salePrice: 3, stock: 10 });
    const towel = await seedProduct(ctx.prisma, { name: 'Toalha', sku: 'KTOA', salePrice: 20, stock: 1 });
    const kit = (sku: string, components: { productId: string; quantity: number }[]) =>
      admin.request('POST', '/products', { name: `Kit ${sku}`, sku, categoryId: soap.categoryId, unit: 'UN', salePrice: 25, isKit: true, components }, pin);
    expect((await kit('KITOK', [{ productId: soap.id, quantity: 2 }])).status).toBe(201);
    expect((await kit('KITFALTA', [{ productId: towel.id, quantity: 2 }])).status).toBe(201); // só 1 toalha: não monta
    const withTrashed = await kit('KITLIXO', [{ productId: soap.id, quantity: 1 }, { productId: towel.id, quantity: 1 }]);
    expect(withTrashed.status).toBe(201);

    // A toalha vai para a lixeira: o kit que a usa não pode mais ser vendido.
    await ctx.prisma.product.update({ where: { id: towel.id }, data: { deletedAt: new Date() } });
    const detail = await admin.get(`/products/${withTrashed.body.id}`);
    expect(detail.body.currentStock).toBe(0);

    const out = await skusIn('OUT_OF_STOCK');
    expect(out).toEqual(expect.arrayContaining(['KITFALTA', 'KITLIXO']));
    expect(out).not.toContain('KITOK');
    const okList = await skusIn('OK');
    expect(okList).toContain('KITOK');
    expect(okList).not.toContain('KITLIXO');
    expect(await skusIn('ATTENTION')).toEqual(expect.arrayContaining(['KITFALTA', 'KITLIXO']));
  });
});

describe('extrato do fiado', () => {
  it('a dívida antiga em aberto aparece mesmo com histórico longo, e o extrato diz o que ficou de fora', async () => {
    const customer = await ctx.prisma.customer.create({ data: { name: 'Cliente antigo', creditLimit: 5000 } });
    const day = (offset: number) => new Date(Date.UTC(2025, 0, 1 + offset));
    // Uma parcela de 2025 ainda em aberto e 130 parcelas mais novas já pagas.
    await ctx.prisma.receivable.create({ data: { customerId: customer.id, description: 'Compra antiga', dueDate: day(0), amount: 40 } });
    await ctx.prisma.receivable.createMany({
      data: Array.from({ length: 130 }, (_, i) => ({
        customerId: customer.id,
        description: `Compra ${i}`,
        dueDate: day(30 + i),
        amount: 10,
        paidAmount: 10,
        status: 'PAID' as const,
        paidAt: day(30 + i),
      })),
    });

    const statement = await admin.get(`/customers/${customer.id}/statement`);
    expect(statement.status).toBe(200);
    const open = (statement.body.receivables as { description: string; status: string }[]).filter((r) => r.status === 'OPEN');
    expect(open.map((r) => r.description)).toEqual(['Compra antiga']);
    expect(statement.body.credit.open).toBe(40);
    expect(statement.body.hiddenClosedReceivables).toBe(30);
    expect(statement.body.receivables).toHaveLength(101);
  });
});
