import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PRODUCT, USERS } from './global-setup';
import { closeOpenedContexts, count, newComputer, openPos, productStock, query, scan, storedCart } from './support';

/**
 * A venda entregue ao envio (pagamento confirmado, resposta do servidor ainda não chegou) fica a mesma
 * do começo ao fim: mesmo id, itens, total e pagamentos, na tela e no aparelho, inclusive com duas abas
 * no mesmo cupom. Cada teste confere no PostgreSQL o id gravado, o total, o número de vendas e a baixa.
 */
test.afterEach(closeOpenedContexts);

/** Espera uma promessa com limite e motivo (sem isso, um travamento vira só "test timeout"). */
const within = <T>(promise: Promise<T>, what: string, ms = 20_000) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Tempo esgotado esperando: ${what}`)), ms))]);

/** Segura o envio da venda (POST /sales) até o teste liberar; depois ele segue para o servidor. */
async function holdSale(page: Page) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held!: () => void;
  const isHeld = within(new Promise<void>((resolve) => (held = resolve)), 'o envio da venda (POST /sales) sair do caixa');
  await page.route('**/api/sales', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    held();
    await released;
    await route.fallback();
  });
  return { isHeld, release };
}

async function confirmPayment(page: Page) {
  await page.keyboard.press('F5');
  await page.getByRole('dialog', { name: 'Pagamento' }).getByRole('textbox').first().press('Enter');
}

/** Bipa de novo, se o campo de busca deixar (durante o envio ele pode estar travado). */
async function tryScan(page: Page) {
  const search = page.getByLabel('Código ou nome do produto');
  if (!(await search.isEnabled())) return;
  await search.fill(PRODUCT.barcode);
  await search.press('Enter');
}

async function recorded(saleId: string) {
  const rows = await query<{ total: string; items: string; quantity: string }>(
    `SELECT s.total, count(i.id) AS items, COALESCE(sum(i.quantity), 0) AS quantity
     FROM sales s LEFT JOIN sale_items i ON i."saleId" = s.id WHERE s.id = $1 GROUP BY s.id`,
    [saleId],
  );
  return rows[0] ? { total: Number(rows[0].total), items: Number(rows[0].items), quantity: Number(rows[0].quantity) } : null;
}

test('Esc, bipe, Delete e F5 durante o envio não mudam nem cancelam a venda entregue ao envio', async ({ browser }) => {
  const page = await openPos(await newComputer(browser, { terminal: 'CX-ENVIO-ESC' }));
  const [salesBefore, stockBefore] = [await count('sales'), await productStock()];
  await scan(page);
  const { saleId } = (await storedCart(page))!;
  const { isHeld, release } = await holdSale(page);
  await confirmPayment(page);
  await isHeld;

  await page.keyboard.press('Escape'); // fecha o diálogo de pagamento
  await page.keyboard.press('Escape'); // tentaria cancelar o cupom
  await expect(page.getByRole('dialog', { name: 'Cancelar a venda atual?' })).toHaveCount(0);
  await tryScan(page);
  await page.keyboard.press('Delete');
  await page.keyboard.press('F5');
  await expect(page.getByRole('dialog', { name: 'Pagamento' })).toHaveCount(0);
  await expect(page.getByText(/venda está sendo enviada/i).first()).toBeVisible();
  const during = await storedCart(page);
  expect(during?.saleId).toBe(saleId);
  expect(during?.items).toEqual([expect.objectContaining({ quantity: 1 })]);

  release();
  await expect(page.getByText('Caixa livre')).toBeVisible();
  expect(await recorded(saleId)).toEqual({ total: PRODUCT.price, items: 1, quantity: 1 });
  expect(await count('sales')).toBe(salesBefore + 1);
  expect(await productStock()).toBe(stockBefore - 1);
});

test('duas abas no mesmo cupom: a segunda não finaliza nem altera a venda em envio', async ({ browser }) => {
  const first = await openPos(await newComputer(browser, { terminal: 'CX-ENVIO-ABAS' }));
  await scan(first);
  const { saleId } = (await storedCart(first))!;
  const second = await openPos(await first.context().newPage());
  await expect(second.getByText(PRODUCT.name).first()).toBeVisible(); // o mesmo cupom, aberto na outra aba
  const [salesBefore, stockBefore] = [await count('sales'), await productStock()];

  // O operador age na aba da frente (aba de trás tem animações e foco pausados pelo navegador).
  await first.bringToFront();
  const { isHeld, release } = await holdSale(first);
  await confirmPayment(first);
  await isHeld;

  await second.bringToFront();
  await expect(second.getByText(/venda está sendo enviada/i).first()).toBeVisible();
  await second.keyboard.press('F5');
  await expect(second.getByRole('dialog', { name: 'Pagamento' })).toHaveCount(0);
  await tryScan(second);
  expect((await storedCart(second))?.items).toEqual([expect.objectContaining({ quantity: 1 })]);

  release();
  await first.bringToFront();
  await expect(first.getByText('Caixa livre')).toBeVisible();
  await expect(second.getByText('Caixa livre')).toBeVisible();
  expect((await storedCart(second))?.saleId ?? null).not.toBe(saleId);
  expect(await recorded(saleId)).toEqual({ total: PRODUCT.price, items: 1, quantity: 1 });
  expect(await count('sales')).toBe(salesBefore + 1);
  expect(await productStock()).toBe(stockBefore - 1);
});

test('volta ao caixa (sem recarregar) com a venda em envio: o cupom continua travado até a confirmação', async ({ browser }) => {
  const page = await openPos(await newComputer(browser, { user: USERS.admin, terminal: 'CX-ENVIO-VOLTA' }));
  await scan(page);
  const { saleId } = (await storedCart(page))!;
  const salesBefore = await count('sales');
  const { isHeld, release } = await holdSale(page);
  await confirmPayment(page);
  await isHeld;

  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: 'Voltar ao painel' }).click();
  await expect(page).not.toHaveURL(/\/caixa/);
  await page.goBack();
  await expect(page.getByText(/venda está sendo enviada/i).first()).toBeVisible();
  await page.keyboard.press('F10');
  await expect(page.getByRole('dialog', { name: 'Fechar caixa' })).toHaveCount(0);
  expect((await storedCart(page))?.saleId).toBe(saleId);

  release();
  await expect(page.getByText('Caixa livre')).toBeVisible();
  expect(await recorded(saleId)).toEqual({ total: PRODUCT.price, items: 1, quantity: 1 });
  expect(await count('sales')).toBe(salesBefore + 1);
});

test('venda em envio, oculta da lista de pendências, segura o fechamento do turno', async ({ browser }) => {
  const terminal = 'CX-ENVIO-FECHA';
  const page = await openPos(await newComputer(browser, { user: USERS.admin, terminal }));
  const [{ id: sessionId }] = await query<{ id: string }>(`SELECT id FROM cash_sessions WHERE terminal = $1 AND status = 'OPEN'`, [terminal]);
  const [{ id: productId }] = await query<{ id: string }>('SELECT id FROM products WHERE barcode = $1', [PRODUCT.barcode]);
  const [{ id: methodId }] = await query<{ id: string }>(`SELECT id FROM payment_methods WHERE code = 'CASH'`);
  const [{ id: operatorId }] = await query<{ id: string }>('SELECT id FROM users WHERE username = $1', [USERS.admin.username]);
  const saleId = randomUUID();
  const { isHeld, release } = await holdSale(page);

  // Venda recém-entregue ao envio (gravada no aparelho, sem resposta ainda): fica fora da lista de pendências.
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
      total: PRODUCT.price,
      state: 'sending',
      attemptedAt: occurredAt,
      payload: { id: saleId, sessionId, occurredAt, items: [{ productId, quantity: 1, unitPrice: PRODUCT.price }], payments: [{ methodId, amount: PRODUCT.price }] },
    },
  );
  await expect(page.getByRole('button', { name: /aguardando envio/i })).toHaveCount(0);

  await page.keyboard.press('F10');
  const closing = page.getByRole('dialog', { name: 'Fechar caixa' });
  await closing.getByLabel('Dinheiro contado na gaveta').fill('55,49');
  await expect(closing.getByText(/ainda não enviada/i)).toBeVisible();
  await expect(closing.getByRole('button', { name: /fechar caixa/i })).toBeDisabled();
  await page.keyboard.press('Escape');

  // A fila envia a venda; ela entra no turno, que continua aberto.
  await page.reload();
  await isHeld;
  release();
  await expect.poll(() => recorded(saleId)).toEqual({ total: PRODUCT.price, items: 1, quantity: 1 });
  const [session] = await query<{ status: string }>('SELECT status FROM cash_sessions WHERE id = $1', [sessionId]);
  expect(session.status).toBe('OPEN');
});

test('caixa aberto de novo enquanto confere a venda anterior: nada pode ser finalizado até a conferência terminar', async ({ browser }) => {
  const page = await openPos(await newComputer(browser, { terminal: 'CX-ENVIO-RECUPERA' }));
  await scan(page);
  const cart = await storedCart(page);
  await confirmPayment(page);
  await expect(page.getByText('Caixa livre')).toBeVisible();
  const salesBefore = await count('sales');

  // O programa fechou depois da confirmação do servidor e antes de liberar o cupom: ele volta para a tela.
  await page.evaluate((saved) => localStorage.setItem('pdv:cart:CX-ENVIO-RECUPERA', JSON.stringify(saved)), cart);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/sales/${cart!.saleId}`, async (route) => {
    await released;
    await route.fallback();
  });
  await page.reload();
  await expect(page.getByText(PRODUCT.name).first()).toBeVisible();
  await expect(page.getByText(/conferindo a venda anterior/i).first()).toBeVisible();
  await page.keyboard.press('F5');
  await expect(page.getByRole('dialog', { name: 'Pagamento' })).toHaveCount(0);

  release();
  await expect(page.getByText(/já está registrada/i).first()).toBeVisible();
  await expect(page.getByText('Caixa livre')).toBeVisible();
  expect(await count('sales')).toBe(salesBefore);
  expect(await recorded(cart!.saleId)).toEqual({ total: PRODUCT.price, items: 1, quantity: 1 });
});

test('conferência sem resposta do servidor com o cupom já em envio: libera o cupom em vez de deixar finalizar de novo', async ({ browser }) => {
  const terminal = 'CX-ENVIO-SEMRESPOSTA';
  const page = await openPos(await newComputer(browser, { terminal }));
  await scan(page);
  const cart = await storedCart(page);
  await confirmPayment(page);
  await expect(page.getByText('Caixa livre')).toBeVisible();
  const salesBefore = await count('sales');

  // O programa fechou depois da gravação e antes de liberar o cupom (que estava em envio); ao abrir de
  // novo, o servidor não responde à conferência.
  await page.evaluate(
    ([key, saved]) => localStorage.setItem(key as string, JSON.stringify({ ...(saved as object), sending: new Date().toISOString() })),
    [`pdv:cart:${terminal}`, cart],
  );
  await page.route(`**/api/sales/${cart!.saleId}`, (route) => route.fulfill({ status: 503, json: { message: 'Fora do ar' } }));
  await page.reload();
  await expect(page.getByText(/não foi possível conferir a venda anterior/i).first()).toBeVisible();
  await expect(page.getByText('Caixa livre')).toBeVisible();
  await page.keyboard.press('F5');
  await expect(page.getByRole('dialog', { name: 'Pagamento' })).toHaveCount(0);
  expect(await count('sales')).toBe(salesBefore);
});
