import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { USERS } from './global-setup';
import { closeOpenedContexts, newComputer, openPos, query } from './support';

/**
 * Venda de kit na fila cuja composição o servidor não confirma (o caixa registrou itens que o kit nunca
 * teve): a fila explica, e o gerente confere pela tela os itens que saíram antes de registrar. Só os
 * itens validados saem do estoque.
 */
test.afterEach(closeOpenedContexts);

const stockOf = async (id: string) => Number((await query<{ s: string }>('SELECT "currentStock" s FROM products WHERE id = $1', [id]))[0].s);

test('o gerente confere a divergência do kit na fila e valida os itens que saíram', async ({ browser }) => {
  const terminal = 'CX-CONCILIA';
  const page = await openPos(await newComputer(browser, { user: USERS.admin, terminal }));
  const headers = { 'x-requested-with': 'XMLHttpRequest', 'x-operation-pin': USERS.admin.pin };

  // Cadastro: dois produtos simples e um kit com só o primeiro.
  const [{ id: categoryId }] = await query<{ id: string }>('SELECT id FROM categories ORDER BY "createdAt" LIMIT 1');
  const product = async (name: string, sku: string, extra: object = {}) => {
    const created = await page.request.post('/api/products', {
      headers,
      data: { name, sku, categoryId, unit: 'UN', salePrice: 5, initialStock: 20, replenishmentEnabled: false, ...extra },
    });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()).id as string;
  };
  const coffee = await product('Café do kit', 'E2E-KIT-A');
  const mug = await product('Caneca do kit', 'E2E-KIT-B');
  const kit = await product('Kit presente', 'E2E-KIT', { salePrice: 10, initialStock: undefined, isKit: true, components: [{ productId: coffee, quantity: 1 }] });
  const [before] = [await Promise.all([stockOf(coffee), stockOf(mug)])];

  // Na fila do aparelho: a venda do kit com café e caneca (composição que o kit nunca teve).
  const [{ id: sessionId }] = await query<{ id: string }>(`SELECT id FROM cash_sessions WHERE terminal = $1 AND status = 'OPEN'`, [terminal]);
  const [{ id: cashId }] = await query<{ id: string }>(`SELECT id FROM payment_methods WHERE code = 'CASH'`);
  const [{ id: operatorId }] = await query<{ id: string }>('SELECT id FROM users WHERE username = $1', [USERS.admin.username]);
  const saleId = randomUUID();
  const occurredAt = new Date().toISOString();
  await page.evaluate(
    (sale) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('pdv-sales-outbox');
        open.onupgradeneeded = () => open.result.createObjectStore('sales');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('sales', 'readwrite');
          tx.objectStore('sales').put(sale, sale.id);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        };
      }),
    {
      id: saleId,
      operatorId,
      total: 10,
      state: 'queued',
      payload: {
        id: saleId,
        sessionId,
        occurredAt,
        items: [{ productId: kit, quantity: 1, unitPrice: 10, kitComponents: [{ productId: coffee, quantity: 1 }, { productId: mug, quantity: 1 }].sort((a, b) => a.productId.localeCompare(b.productId)) }],
        payments: [{ methodId: cashId, amount: 10 }],
      },
    },
  );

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

  expect((await query<{ n: string }>('SELECT count(*) n FROM sales WHERE id = $1', [saleId]))[0].n).toBe('1');
  expect([await stockOf(coffee), await stockOf(mug)]).toEqual([before[0] - 1, before[1] - 1]);
});
