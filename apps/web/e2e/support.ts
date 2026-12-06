import { randomUUID } from 'node:crypto';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import pg from 'pg';
import { PRODUCT, USERS } from './global-setup';

/** Consulta o banco descartável dos testes (o mesmo que a API usa). */
export async function query<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) {
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL!.replace('?schema=public', '') });
  await db.connect();
  try {
    return (await db.query<T>(sql, values)).rows;
  } finally {
    await db.end();
  }
}

export const count = async (table: 'sales' | 'cash_movements' | 'stock_movements', where = 'true', values: unknown[] = []) =>
  Number((await query<{ n: string }>(`SELECT count(*) n FROM ${table} WHERE ${where}`, values))[0].n);

export const productStock = async () =>
  Number((await query<{ s: string }>('SELECT "currentStock" s FROM products WHERE barcode = $1', [PRODUCT.barcode]))[0].s);

/**
 * Sessão de cada usuário, feita uma vez por execução: a API limita os logins (10 por minuto) e vários
 * arquivos entram no sistema. Sem o IndexedDB: cada teste começa com a fila do aparelho vazia.
 */
const sessions = new Map<string, Awaited<ReturnType<BrowserContext['storageState']>>>();
const contexts = new Set<BrowserContext>();

/** Para o `test.afterEach` de cada arquivo: fecha os "computadores" abertos pelo teste. */
export async function closeOpenedContexts() {
  for (const context of contexts) await context.close();
  contexts.clear();
}

type User = { username: string; password: string };

/** Entra no sistema num "computador" novo (contexto próprio), opcionalmente com um terminal só dele. */
export async function newComputer(browser: Browser, { user = USERS.cashier, terminal }: { user?: User; terminal?: string } = {}) {
  const stored = sessions.get(user.username);
  const context = await browser.newContext(stored ? { storageState: stored } : {});
  contexts.add(context);
  // Cada computador é um aparelho: a sessão reaproveitada traz a identificação do aparelho onde foi feita.
  await context.addInitScript((id) => {
    try {
      localStorage.setItem('pdv:device', id);
    } catch {
      // Página sem armazenamento (about:blank): nada a fazer.
    }
  }, randomUUID());
  if (terminal) await context.addInitScript((name) => localStorage.setItem('pdv:terminal', name), terminal);
  const page = await context.newPage();
  if (!stored) {
    await page.goto('/login');
    await page.getByLabel('Usuário').fill(user.username);
    await page.getByLabel('Senha', { exact: true }).fill(user.password);
    await page.getByRole('button', { name: /entrar/i }).click();
    await expect(page).not.toHaveURL(/\/login/);
    sessions.set(user.username, await context.storageState());
  }
  return page;
}

/** Abre a frente de caixa já logado; abre o turno se o terminal ainda não tem um. */
export async function openPos(page: Page, opening = '50,00') {
  await page.goto('/caixa');
  const search = page.getByLabel('Código ou nome do produto');
  const openingField = page.getByLabel(/troco inicial/i);
  await expect(search.or(openingField)).toBeVisible();
  if (await openingField.isVisible()) {
    await openingField.fill(opening);
    await page.getByRole('button', { name: /abrir/i }).click();
  }
  await expect(search).toBeFocused();
  return page;
}

/** Bipa o produto de teste. */
export async function scan(page: Page) {
  const search = page.getByLabel('Código ou nome do produto');
  await search.fill(PRODUCT.barcode);
  await search.press('Enter');
  await expect(page.getByText(PRODUCT.name).first()).toBeVisible();
}

/**
 * Confirma o pagamento com o valor que o diálogo já preenche (Enter, como no balcão). Espera o valor
 * aparecer: um Enter antes disso confirma R$ 0,00 e a venda não sai.
 */
export async function confirmPayment(page: Page) {
  const amount = page.getByRole('dialog', { name: 'Pagamento' }).getByRole('textbox').first();
  await expect(amount).not.toHaveValue('');
  await amount.press('Enter');
}

/** Bipa o produto e finaliza no dinheiro (F5 e Enter, como no balcão). */
export async function sell(page: Page) {
  await scan(page);
  await page.keyboard.press('F5');
  await confirmPayment(page);
}

/** Sangria ou suprimento pelo F6. */
export async function registerMovement(page: Page, type: 'WITHDRAWAL' | 'SUPPLY', amount: string, reason: string) {
  await page.keyboard.press('F6');
  const dialog = page.getByRole('dialog', { name: 'Sangria / suprimento' });
  await dialog.getByRole('radio', { name: type === 'SUPPLY' ? /suprimento/i : /sangria/i }).click();
  await dialog.getByLabel('Valor').fill(amount);
  await dialog.getByLabel('Justificativa').fill(reason);
  await dialog.getByRole('button', { name: /registrar/i }).click();
  return dialog;
}

/**
 * O programa fecha no meio do envio: a página é fechada de verdade (nenhum código dela roda depois) e
 * o caixa é aberto de novo no mesmo computador (mesmo armazenamento).
 */
export async function crashAndReopen(page: Page) {
  const context = page.context();
  await page.close();
  const reopened = await context.newPage();
  await reopened.goto('/caixa');
  return reopened;
}

/** O cupom em andamento guardado no aparelho (o id da venda é gerado na abertura do cupom). */
export async function storedCart(page: Page) {
  return page.evaluate(() => {
    const terminal = localStorage.getItem('pdv:terminal') || 'Caixa 01';
    const raw = localStorage.getItem(`pdv:cart:${terminal}`);
    return raw ? (JSON.parse(raw) as { saleId: string; items: { productId: string; quantity: number }[] }) : null;
  });
}
