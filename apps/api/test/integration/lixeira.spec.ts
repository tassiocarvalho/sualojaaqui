import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TrashService } from '../../src/modules/products/trash.service';
import { ADMIN_PIN, ApiClient, adminClient, seedProduct, startApp, TestContext } from './helpers';

/** Limpeza da lixeira: só apaga o que pode ser apagado, e um produto preso não impede os outros. */
let ctx: TestContext;
let admin: ApiClient;
const LONG_AGO = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);

beforeAll(async () => {
  ctx = await startApp();
  admin = await adminClient(ctx.baseUrl);
});
afterAll(() => ctx?.close());

const exists = async (id: string) => (await ctx.prisma.product.count({ where: { id } })) === 1;

describe('lixeira', () => {
  it('a limpeza apaga os vencidos livres e mantém os que estão em nota de entrada ou em kit', async () => {
    const free = await seedProduct(ctx.prisma, { name: 'Vencido livre', sku: 'LIX1', salePrice: 5, stock: 0 });
    const inInvoice = await seedProduct(ctx.prisma, { name: 'Vencido em nota', sku: 'LIX2', salePrice: 5, stock: 0 });
    const inKit = await seedProduct(ctx.prisma, { name: 'Vencido em kit', sku: 'LIX3', salePrice: 5, stock: 0 });
    const recent = await seedProduct(ctx.prisma, { name: 'Na lixeira há pouco', sku: 'LIX4', salePrice: 5, stock: 0 });

    // Rascunho de nota com o produto (antes de ele ir para a lixeira) e kit que o usa.
    const draft = await admin.post('/purchase-invoices', { items: [{ productId: inInvoice.id, quantity: 1, unitCost: 2, description: 'Item' }] });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const kit = await admin.request(
      'POST',
      '/products',
      { name: 'Kit com vencido', sku: 'KITLIX', categoryId: free.categoryId, unit: 'UN', salePrice: 9, isKit: true, components: [{ productId: inKit.id, quantity: 1 }] },
      { headers: { 'x-operation-pin': ADMIN_PIN } },
    );
    expect(kit.status, JSON.stringify(kit.body)).toBe(201);

    await ctx.prisma.product.updateMany({ where: { id: { in: [free.id, inInvoice.id, inKit.id] } }, data: { deletedAt: LONG_AGO } });
    await ctx.prisma.product.update({ where: { id: recent.id }, data: { deletedAt: new Date() } });

    await ctx.app.get(TrashService).purgeExpired();

    expect(await exists(free.id)).toBe(false);
    expect(await exists(inInvoice.id)).toBe(true);
    expect(await exists(inKit.id)).toBe(true);
    expect(await exists(recent.id)).toBe(true);
  });

  it('exclusão definitiva manual de produto preso a nota ou kit explica o motivo', async () => {
    const product = await seedProduct(ctx.prisma, { name: 'Preso em nota', sku: 'LIX5', salePrice: 5, stock: 0 });
    const draft = await admin.post('/purchase-invoices', { items: [{ productId: product.id, quantity: 1, unitCost: 2, description: 'Item' }] });
    expect(draft.status).toBe(201);
    await ctx.prisma.product.update({ where: { id: product.id }, data: { deletedAt: new Date() } });

    const purged = await admin.request('DELETE', `/trash/${product.id}`, undefined, { headers: { 'x-operation-pin': ADMIN_PIN } });
    expect(purged.status).toBe(400);
    expect(purged.body.message).toMatch(/nota de entrada/);
    expect(await exists(product.id)).toBe(true);
  });
});
