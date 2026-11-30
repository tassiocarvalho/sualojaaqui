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

  it('venda com um item que falha não baixa nenhum (tudo ou nada)', async () => {
    await seedProduct(ctx.prisma, { name: 'Açúcar 1 kg', sku: 'ACU1', salePrice: 5, stock: 10 });
    await seedProduct(ctx.prisma, { name: 'Sal 1 kg', sku: 'SAL1', salePrice: 3, stock: 1 });
    const stockOf = async (sku: string) => Number((await ctx.prisma.product.findUniqueOrThrow({ where: { sku } })).currentStock);

    // Saldo insuficiente no segundo item: o primeiro também não pode ficar baixado.
    const short = await call('/sales', {
      method: 'POST',
      key: KEY,
      body: { externalId: 'NFCE-0002', items: [{ code: 'ACU1', quantity: 3 }, { code: 'SAL1', quantity: 5 }] },
    });
    expect(short.status).toBe(409);
    expect(await stockOf('ACU1')).toBe(10);
    expect(await stockOf('SAL1')).toBe(1);

    // Código desconhecido no fim da lista: idem.
    const unknown = await call('/sales', {
      method: 'POST',
      key: KEY,
      body: { externalId: 'NFCE-0003', items: [{ code: 'ACU1', quantity: 1 }, { code: 'NAO-EXISTE', quantity: 1 }] },
    });
    expect(unknown.status).toBe(404);
    expect(await stockOf('ACU1')).toBe(10);
    expect(await ctx.prisma.stockMovement.count({ where: { note: { in: ['Venda PDV NFCE-0002', 'Venda PDV NFCE-0003'] } } })).toBe(0);

    // Depois de corrigido o saldo, o reenvio da mesma venda passa inteiro.
    await ctx.prisma.product.update({ where: { sku: 'SAL1' }, data: { currentStock: 8 } });
    const retry = await call('/sales', {
      method: 'POST',
      key: KEY,
      body: { externalId: 'NFCE-0002', items: [{ code: 'ACU1', quantity: 3 }, { code: 'SAL1', quantity: 5 }] },
    });
    expect(retry.status).toBe(201);
    expect((await json(retry)).items).toMatchObject([
      { code: 'ACU1', balanceAfter: 7, duplicated: false },
      { code: 'SAL1', balanceAfter: 3, duplicated: false },
    ]);
  });

  it('a mesma venda enviada várias vezes ao mesmo tempo baixa uma vez só', async () => {
    await seedProduct(ctx.prisma, { name: 'Óleo 900 ml', sku: 'OLEO900', salePrice: 9, stock: 50 });
    const body = { externalId: 'NFCE-0004', items: [{ code: 'OLEO900', quantity: 2 }, { code: 'OLEO900', quantity: 1 }] };
    const responses = await Promise.all(Array.from({ length: 6 }, () => call('/sales', { method: 'POST', key: KEY, body })));
    expect(responses.map((r) => r.status)).toEqual(Array(6).fill(201));
    const bodies = await Promise.all(responses.map(json));
    expect(bodies.filter((b) => b.items.every((i: Json) => !i.duplicated))).toHaveLength(1);
    for (const b of bodies) expect(b.items.map((i: Json) => i.balanceAfter)).toEqual([48, 47]);
    const product = await ctx.prisma.product.findUniqueOrThrow({ where: { sku: 'OLEO900' } });
    expect(Number(product.currentStock)).toBe(47);
  });

  it('valida a venda recebida', async () => {
    const invalid = await call('/sales', { method: 'POST', key: KEY, body: { externalId: 'X', items: [{ code: 'CAF500', quantity: -1 }] } });
    expect(invalid.status).toBe(400);
  });
});
