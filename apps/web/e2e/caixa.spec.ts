import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { PRODUCT, USERS } from './global-setup';

/**
 * Fluxo real no navegador, só pelo teclado como no caixa: login → abrir o caixa → bipar → pagar →
 * vender sem internet → a venda sobe sozinha quando a conexão volta → fechar o caixa.
 */
test.describe.configure({ mode: 'serial' });

const query = async <T extends pg.QueryResultRow>(sql: string) => {
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL!.replace('?schema=public', '') });
  await db.connect();
  try {
    return (await db.query<T>(sql)).rows;
  } finally {
    await db.end();
  }
};
const stock = async () => Number((await query<{ s: string }>(`SELECT "currentStock" s FROM products WHERE barcode = '${PRODUCT.barcode}'`))[0].s);
const salesCount = async () => Number((await query<{ n: string }>('SELECT count(*) n FROM sales'))[0].n);

let page: Page;

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext();
  page = await context.newPage();
});
test.afterAll(async () => {
  await page.context().close();
});

test('a operadora entra com usuário e senha', async () => {
  await page.goto('/login');
  await page.getByLabel('Usuário').fill(USERS.cashier.username);
  await page.getByLabel('Senha', { exact: true }).fill(USERS.cashier.password);
  await page.getByRole('button', { name: /entrar/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
});

test('senha errada não entra e mostra a mensagem', async ({ browser }) => {
  const other = await browser.newPage();
  await other.goto('/login');
  await other.getByLabel('Usuário').fill(USERS.cashier.username);
  await other.getByLabel('Senha', { exact: true }).fill('senha-errada-1');
  await other.getByRole('button', { name: /entrar/i }).click();
  await expect(other.getByText(/inválid/i).first()).toBeVisible();
  await expect(other).toHaveURL(/\/login/);
  await other.close();
});

test('abre o caixa com troco inicial', async () => {
  await page.goto('/caixa');
  await page.getByLabel(/troco inicial/i).fill('100,00');
  await page.getByRole('button', { name: /abrir/i }).click();
  await expect(page.getByText(/caixa aberto/i).first()).toBeVisible();
  await expect(page.getByLabel('Código ou nome do produto')).toBeFocused();
});

test('bipa o produto, paga em dinheiro com troco e baixa o estoque', async () => {
  const search = page.getByLabel('Código ou nome do produto');
  await search.fill(`2*${PRODUCT.barcode}`);
  await search.press('Enter');
  await expect(page.getByText(PRODUCT.name).first()).toBeVisible();

  await page.keyboard.press('F5');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const amount = dialog.getByRole('textbox').first();
  await amount.fill('20,00');
  await amount.press('Enter');

  await expect(page.getByText(/Venda nº 0*1/)).toBeVisible();
  await expect(page.getByText('Troco').first()).toBeVisible();
  await expect(page.getByText(/9,02/).first()).toBeVisible(); // 20,00 − 2 × 5,49
  await expect.poll(stock).toBe(PRODUCT.stock - 2);
});

test('sem internet a venda fica no computador e sobe sozinha quando a conexão volta', async () => {
  await page.keyboard.press('Escape'); // fecha o comprovante
  await page.context().setOffline(true);
  await expect(page.getByText(/offline/i).first()).toBeVisible();

  const search = page.getByLabel('Código ou nome do produto');
  await search.fill(PRODUCT.barcode);
  await search.press('Enter');
  await expect(page.getByText(PRODUCT.name).first()).toBeVisible();
  await page.keyboard.press('F5');
  await page.getByRole('dialog').getByRole('textbox').first().press('Enter');
  await expect(page.getByText(/salva offline/i).first()).toBeVisible();
  expect(await salesCount()).toBe(1);

  // A internet volta mas o servidor responde com um erro passageiro (500): a venda continua na fila,
  // sem marca de erro...
  let failures = 0;
  await page.route('**/api/sales', (route) =>
    route.request().method() === 'POST' && failures++ < 1
      ? route.fulfill({ status: 500, json: { statusCode: 500, message: 'Erro interno' } })
      : route.fallback(),
  );
  await page.context().setOffline(false);
  await expect.poll(() => failures).toBeGreaterThanOrEqual(1);
  expect(await salesCount()).toBe(1);
  await page.unroute('**/api/sales');

  // O próximo envio automático está em curso: outra aba não pode descartar a mesma venda.
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let sending = false;
  await page.route('**/api/sales', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    sending = true;
    await hold;
    await route.continue();
  });
  let other: Page | undefined;
  try {
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await expect.poll(() => sending).toBe(true);
    other = await page.context().newPage();
    await other.goto('/caixa');
    await other.getByRole('button', { name: /venda\(s\) aguardando envio/i }).click();
    await other.getByRole('button', { name: 'Descartar venda' }).click();
    await other.getByRole('button', { name: 'Descartar', exact: true }).click();
    await expect(other.getByText(/envio está em andamento/i)).toBeVisible();
    expect(await salesCount()).toBe(1);
  } finally {
    release();
    await other?.close();
    await page.unroute('**/api/sales');
  }
  await expect.poll(salesCount, { timeout: 30_000 }).toBe(2);
  await expect.poll(stock).toBe(PRODUCT.stock - 3);
  const [offlineSale] = await query<{ offline: boolean }>('SELECT offline FROM sales ORDER BY "createdAt" DESC LIMIT 1');
  expect(offlineSale.offline).toBe(true);
});

test('fecha o caixa conferindo o dinheiro da gaveta', async () => {
  await page.keyboard.press('Escape');
  await page.keyboard.press('F10');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  // Esperado: 100,00 de troco + 10,98 + 5,49 em dinheiro.
  await expect(dialog.getByText(/116,47/).first()).toBeVisible();
  await dialog.getByRole('textbox').first().fill('116,47');
  await dialog.getByRole('button', { name: /fechar caixa/i }).click();
  await expect(page.getByText(/caixa fechado/i).first()).toBeVisible();
  const [session] = await query<{ status: string; difference: string }>('SELECT status, difference FROM cash_sessions');
  expect(session.status).toBe('CLOSED');
  expect(Number(session.difference)).toBe(0);
});
