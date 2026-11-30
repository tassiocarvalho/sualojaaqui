import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient, adminClient, seedProduct, startApp, TestContext } from './helpers';

/** Compras: notas de entrada e solicitações de pedido. */
let ctx: TestContext;
let admin: ApiClient;

beforeAll(async () => {
  ctx = await startApp();
  admin = await adminClient(ctx.baseUrl);
});
afterAll(() => ctx?.close());

async function finalizeInvoice(productId: string, quantity: number) {
  const draft = await admin.post('/purchase-invoices', { items: [{ productId, quantity, unitCost: 3, description: 'Item' }] });
  expect(draft.status, JSON.stringify(draft.body)).toBe(201);
  const finalized = await admin.post(`/purchase-invoices/${draft.body.id}/finalize`);
  expect(finalized.status, JSON.stringify(finalized.body)).toBe(200);
  const retried = await admin.post(`/purchase-invoices/${draft.body.id}/finalize`);
  expect(retried.status, JSON.stringify(retried.body)).toBe(200);
  expect(retried.body.id).toBe(finalized.body.id);
}

describe('solicitação de pedido e entrega', () => {
  it('entrega parcial deixa a solicitação em aberto; a que completa a quantidade fecha', async () => {
    const product = await seedProduct(ctx.prisma, { name: 'Leite 1 L', sku: 'LEI1', salePrice: 6, stock: 2 });
    const created = await admin.post('/purchase-requests', { productId: product.id, quantity: 10 });
    expect(created.status).toBe(201);
    expect((await admin.patch(`/purchase-requests/${created.body.id}/status`, { status: 'ORDERED' })).status).toBe(200);
    const status = async () => (await ctx.prisma.purchaseRequest.findUniqueOrThrow({ where: { id: created.body.id } })).status;

    await finalizeInvoice(product.id, 4);
    expect(await status()).toBe('ORDERED'); // chegaram 4 de 10: continua na lista do que falta
    const list = await admin.get('/purchase-requests?status=ORDERED');
    expect(list.body.items).toContainEqual(expect.objectContaining({ id: created.body.id, receivedQuantity: 4, remainingQuantity: 6 }));

    await finalizeInvoice(product.id, 6);
    expect(await status()).toBe('RECEIVED'); // 4 + 6 = 10
  });

  it('entrega completa numa nota só fecha a solicitação', async () => {
    const product = await seedProduct(ctx.prisma, { name: 'Café 250 g', sku: 'CAF250', salePrice: 9, stock: 1 });
    const created = await admin.post('/purchase-requests', { productId: product.id, quantity: 5 });
    await finalizeInvoice(product.id, 12);
    expect((await ctx.prisma.purchaseRequest.findUniqueOrThrow({ where: { id: created.body.id } })).status).toBe('RECEIVED');
  });
});
