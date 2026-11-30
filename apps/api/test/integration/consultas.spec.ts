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
    const second = await admin.get(`/customers/${customer.id}/statement?closedPage=2`);
    expect(second.status).toBe(200);
    expect(second.body.closedPagination).toEqual({ page: 2, pageSize: 100, total: 130 });
    expect(second.body.receivables).toHaveLength(31);
  });
});

it('o catálogo por cursor continua após remoção da linha que marcou a página', async () => {
  await seedProduct(ctx.prisma, { name: 'Catálogo A', sku: 'CUR-A', salePrice: 10, stock: 1 });
  await seedProduct(ctx.prisma, { name: 'Catálogo B', sku: 'CUR-B', salePrice: 10, stock: 1 });
  const first = await admin.get('/products?search=CUR-&pageSize=1&afterId=00000000-0000-0000-0000-000000000000');
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(first.body.nextCursor).toBe(first.body.items[0].id);
  await ctx.prisma.product.update({ where: { id: first.body.nextCursor }, data: { deletedAt: new Date() } });
  const second = await admin.get(`/products?search=CUR-&pageSize=1&afterId=${first.body.nextCursor}`);
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  expect(second.body.items).toHaveLength(1);
  expect(second.body.items[0].id).not.toBe(first.body.nextCursor);
  expect(second.body.nextCursor).toBeNull();
});

it('importa 5.000 produtos com estoque inicial e conserva os saldos num reajuste', async () => {
  const create = await admin.post('/products/import', {
    headers: ['sku', 'nome', 'categoria', 'unidade', 'estoque_inicial'],
    rows: Array.from({ length: 5000 }, (_, i) => [`LOTE-${i}`, `Produto ${i}`, 'Importação de teste', 'UN', '2']),
    mode: 'create',
    createCategories: true,
    dryRun: false,
  });
  expect(create.status, JSON.stringify(create.body).slice(0, 500)).toBe(200);
  expect(create.body.summary.create).toBe(5000);
  expect(await ctx.prisma.stockMovement.count({ where: { product: { sku: { startsWith: 'LOTE-' } }, quantity: 2 } })).toBe(5000);

  const update = await admin.post('/products/import', {
    headers: ['sku', 'preco_venda', 'estoque_inicial'],
    rows: [['LOTE-0', '7,50', '10']],
    mode: 'upsert',
    createCategories: false,
    dryRun: false,
  });
  expect(update.status, JSON.stringify(update.body)).toBe(200);
  const product = await ctx.prisma.product.findUniqueOrThrow({ where: { sku: 'LOTE-0' } });
  expect(Number(product.salePrice)).toBe(7.5);
  expect(Number(product.currentStock)).toBe(2);
});
