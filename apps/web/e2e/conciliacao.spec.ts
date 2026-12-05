import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { USERS } from './global-setup';
import { closeOpenedContexts, newComputer, openPos, query } from './support';

/**
 * Venda de kit na fila cuja composição o servidor não confirma (o caixa registrou itens que o kit nunca
 * teve, ou um caixa antigo não mandou a composição de um kit que depois virou produto simples): a fila
 * explica, e o gerente confere pela tela o que saiu antes de registrar. Só o validado sai do estoque.
 */
test.afterEach(closeOpenedContexts);

const stockOf = async (id: string) => Number((await query<{ s: string }>('SELECT "currentStock" s FROM products WHERE id = $1', [id]))[0].s);
const salesWithId = async (id: string) => Number((await query<{ n: string }>('SELECT count(*) n FROM sales WHERE id = $1', [id]))[0].n);
const headers = { 'x-requested-with': 'XMLHttpRequest', 'x-operation-pin': USERS.admin.pin };

/** Cadastra um produto pela API, como o administrador logado no aparelho. */
async function createProduct(page: Page, name: string, sku: string, extra: object = {}) {
  const [{ id: categoryId }] = await query<{ id: string }>('SELECT id FROM categories ORDER BY "createdAt" LIMIT 1');
  const created = await page.request.post('/api/products', {
    headers,
    data: { name, sku, categoryId, unit: 'UN', salePrice: 5, initialStock: 20, replenishmentEnabled: false, ...extra },
  });
  expect(created.status(), await created.text()).toBe(201);
  return (await created.json()).id as string;
}

/** Põe vendas na fila do aparelho (IndexedDB), como se tivessem sido feitas sem internet. */
async function queueSales(page: Page, terminal: string, sales: { productId: string; occurredAt: string; kitComponents?: object[] }[]) {
  const [{ id: sessionId }] = await query<{ id: string }>(`SELECT id FROM cash_sessions WHERE terminal = $1 AND status = 'OPEN'`, [terminal]);
  const [{ id: cashId }] = await query<{ id: string }>(`SELECT id FROM payment_methods WHERE code = 'CASH'`);
  const [{ id: operatorId }] = await query<{ id: string }>('SELECT id FROM users WHERE username = $1', [USERS.admin.username]);
  const records = sales.map(({ productId, occurredAt, kitComponents }) => {
    const id = randomUUID();
    return {
      id,
      operatorId,
      total: 10,
      state: 'queued',
      payload: {
        id,
        sessionId,
        occurredAt,
        items: [{ productId, quantity: 1, unitPrice: 10, ...(kitComponents && { kitComponents }) }],
        payments: [{ methodId: cashId, amount: 10 }],
      },
    };
  });
  await page.evaluate(
    (list) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('pdv-sales-outbox');
        open.onupgradeneeded = () => open.result.createObjectStore('sales');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('sales', 'readwrite');
          for (const sale of list) tx.objectStore('sales').put(sale, sale.id);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        };
      }),
    records,
  );
  return records.map((record) => record.id);
}

test('o gerente confere a divergência do kit na fila e valida os itens que saíram', async ({ browser }) => {
  const terminal = 'CX-CONCILIA';
  const page = await openPos(await newComputer(browser, { user: USERS.admin, terminal }));

  // Cadastro: dois produtos simples e um kit com só o primeiro.
  const coffee = await createProduct(page, 'Café do kit', 'E2E-KIT-A');
  const mug = await createProduct(page, 'Caneca do kit', 'E2E-KIT-B');
  const kit = await createProduct(page, 'Kit presente', 'E2E-KIT', { salePrice: 10, initialStock: undefined, isKit: true, components: [{ productId: coffee, quantity: 1 }] });
  const [before] = [await Promise.all([stockOf(coffee), stockOf(mug)])];

  // Na fila do aparelho: a venda do kit com café e caneca (composição que o kit nunca teve).
  const [saleId] = await queueSales(page, terminal, [
    {
      productId: kit,
      occurredAt: new Date().toISOString(),
      kitComponents: [{ productId: coffee, quantity: 1 }, { productId: mug, quantity: 1 }].sort((a, b) => a.productId.localeCompare(b.productId)),
    },
  ]);

  // A fila tenta enviar e explica a recusa.
  await page.reload();
  await page.getByRole('button', { name: /venda\(s\) aguardando envio/i }).click();
  const queue = page.getByRole('dialog', { name: 'Aguardando envio' });
  await expect(queue.getByText(/Kit presente.*não pode ser confirmada/i)).toBeVisible();

  // O gerente confere: escolhe os itens registrados no caixa e registra.
  await queue.getByRole('button', { name: 'Registrar com o gerente' }).click();
  const check = page.getByRole('dialog', { name: 'Conferir os itens do kit' });
  await expect(check.getByText('Kit presente')).toBeVisible();
  await check.getByRole('radio', { name: /itens registrados no caixa/i }).check();
  await expect(check.getByLabel('Quantidade de Caneca do kit que saiu')).toHaveValue('1');
  await check.getByRole('button', { name: 'Registrar com estes itens' }).click();
  await expect(page.getByText(/venda registrada na conciliação/i)).toBeVisible();

  expect(await salesWithId(saleId)).toBe(1);
  expect([await stockOf(coffee), await stockOf(mug)]).toEqual([before[0] - 1, before[1] - 1]);
});

test('kit que virou produto simples: a venda antiga sem a composição baixa os itens da data; perto da conversão, o gerente valida', async ({ browser }) => {
  const terminal = 'CX-CONCILIA-SIMPLES';
  const page = await openPos(await newComputer(browser, { user: USERS.admin, terminal }));
  const soap = await createProduct(page, 'Sabonete do kit', 'E2E-SIMP-A');
  const towel = await createProduct(page, 'Toalha do kit', 'E2E-SIMP-B');
  const kit = await createProduct(page, 'Kit banho', 'E2E-SIMP-KIT', {
    salePrice: 10,
    initialStock: undefined,
    isKit: true,
    components: [{ productId: soap, quantity: 1 }, { productId: towel, quantity: 2 }],
  });
  // O kit (desde 30 dias atrás) virou produto simples há dois dias e passou a ter 7 unidades próprias.
  const converted = await page.request.patch(`/api/products/${kit}`, { headers, data: { isKit: false } });
  expect(converted.status(), await converted.text()).toBe(200);
  const convertedAt = new Date(Date.now() - 2 * 86_400_000);
  await query(`UPDATE kit_composition_versions SET "validFrom" = now() - interval '30 days', "validTo" = $2 WHERE "kitId" = $1`, [kit, convertedAt]);
  await query('UPDATE products SET "currentStock" = 7 WHERE id = $1', [kit]);
  const stocks = async () => ({ soap: await stockOf(soap), towel: await stockOf(towel), product: await stockOf(kit) });
  const before = await stocks();

  // Na fila, duas vendas de um caixa antigo (sem a composição): uma bem antes da conversão e outra duas
  // horas antes dela (o relógio do caixa pode estar errado).
  const hoursFromConversion = (hours: number) => new Date(convertedAt.getTime() + hours * 3_600_000).toISOString();
  const [clear, near] = await queueSales(page, terminal, [
    { productId: kit, occurredAt: hoursFromConversion(-48) },
    { productId: kit, occurredAt: hoursFromConversion(-2) },
  ]);
  await page.reload();

  // A primeira entra sozinha pelos itens que o kit tinha na data, e o saldo do produto não muda.
  await expect.poll(() => salesWithId(clear)).toBe(1);
  expect(await stocks()).toEqual({ soap: before.soap - 1, towel: before.towel - 2, product: before.product });

  // A segunda espera o gerente: nada sai do estoque antes da validação.
  await page.getByRole('button', { name: /venda\(s\) aguardando envio/i }).click();
  const queue = page.getByRole('dialog', { name: 'Aguardando envio' });
  await expect(queue.getByText(/Kit banho.*não pode ser confirmada/i)).toBeVisible();
  expect(await salesWithId(near)).toBe(0);
  expect(await stocks()).toEqual({ soap: before.soap - 1, towel: before.towel - 2, product: before.product });

  // O gerente confere com quem atendeu: saiu o próprio produto, já vendido como simples.
  await queue.getByRole('button', { name: 'Registrar com o gerente' }).click();
  const check = page.getByRole('dialog', { name: 'Conferir os itens do kit' });
  await check.getByRole('radio', { name: /o próprio produto/i }).check();
  await check.getByRole('button', { name: 'Registrar com estes itens' }).click();
  await expect(page.getByText(/venda registrada na conciliação/i)).toBeVisible();

  expect(await salesWithId(near)).toBe(1);
  expect(await stocks()).toEqual({ soap: before.soap - 1, towel: before.towel - 2, product: before.product - 1 });
});
