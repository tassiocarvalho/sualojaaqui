import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedProduct, startApp, TestContext } from './helpers';

/** Integração com PDV externo (X-API-Key): consulta de estoque e baixa idempotente. */
let ctx: TestContext;
const KEY = process.env.PDV_API_KEY!;

type Json = Record<string, any>;
const json = async (response: Response) => (await response.json()) as Json;

const call = (path: string, init: { method?: string; key?: string; body?: unknown } = {}) =>
  fetch(`${ctx.baseUrl}/integration/pdv${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.key !== undefined && { 'x-api-key': init.key }) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

beforeAll(async () => {
  ctx = await startApp();
  await seedProduct(ctx.prisma, { name: 'Café 500 g', sku: 'CAF500', barcode: '7890000000017', salePrice: 18, stock: 6 });
});
afterAll(() => ctx?.close());

describe('integração com PDV externo', () => {
  it('sem a chave ou com a chave errada, recusa', async () => {
    expect((await call('/products/CAF500/availability')).status).toBe(401);
    expect((await call('/products/CAF500/availability', { key: 'chave-errada-chave-errada-123' })).status).toBe(401);
  });

  it('consulta o estoque pelo SKU ou pelo código de barras', async () => {
    const bySku = await call('/products/CAF500/availability', { key: KEY });
    expect(bySku.status).toBe(200);
    expect(await json(bySku)).toMatchObject({ sku: 'CAF500', currentStock: 6, available: true });
    const byBarcode = await json(await call('/products/7890000000017/availability', { key: KEY }));
    expect(byBarcode.sku).toBe('CAF500');
  });

  it('a venda informada baixa o estoque uma vez só, mesmo reenviada', async () => {
    const body = { externalId: 'NFCE-0001', items: [{ code: 'CAF500', quantity: 2 }] };
    const first = await call('/sales', { method: 'POST', key: KEY, body });
    expect(first.status).toBe(201);
    expect((await json(first)).items[0]).toMatchObject({ balanceAfter: 4, duplicated: false });

    const again = await json(await call('/sales', { method: 'POST', key: KEY, body }));
    expect(again.items[0]).toMatchObject({ balanceAfter: 4, duplicated: true });

    const product = await ctx.prisma.product.findUniqueOrThrow({ where: { sku: 'CAF500' } });
    expect(Number(product.currentStock)).toBe(4);
  });

  it('valida a venda recebida', async () => {
    const invalid = await call('/sales', { method: 'POST', key: KEY, body: { externalId: 'X', items: [{ code: 'CAF500', quantity: -1 }] } });
    expect(invalid.status).toBe(400);
  });
});
