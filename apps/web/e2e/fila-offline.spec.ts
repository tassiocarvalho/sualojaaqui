import { expect, test } from '@playwright/test';
import pg from 'pg';
import { PRODUCT, USERS } from './global-setup';

/**
 * Envio sem resposta: o servidor gravou a venda, mas a resposta não chegou ao caixa (tempo esgotado).
 * A venda fica na fila; ao descartar, o caixa confere no servidor e avisa que ela já está registrada,
 * em vez de dizer que "não será enviada".
 */
const salesCount = async () => {
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL!.replace('?schema=public', '') });
  await db.connect();
  try {
    return Number((await db.query<{ n: string }>('SELECT count(*) n FROM sales')).rows[0].n);
  } finally {
    await db.end();
  }
};

test('descartar uma venda cujo envio ficou sem resposta avisa que ela já está registrada', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Usuário').fill(USERS.cashier.username);
  await page.getByLabel('Senha', { exact: true }).fill(USERS.cashier.password);
  await page.getByRole('button', { name: /entrar/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto('/caixa');
  await page.getByLabel(/troco inicial/i).fill('50,00');
  await page.getByRole('button', { name: /abrir/i }).click();
  await expect(page.getByLabel('Código ou nome do produto')).toBeFocused();

  const before = await salesCount();
  // 1º envio: chega ao servidor (que grava), mas a resposta "se perde". Os seguintes: servidor ocupado,
  // para a venda continuar na fila sem marca de erro.
  let calls = 0;
  await page.route('**/api/sales', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (calls++ === 0) {
      await route.fetch();
      return route.abort('timedout');
    }
    return route.fulfill({ status: 503, json: { statusCode: 503, message: 'Ocupado' } });
  });

  try {
    const search = page.getByLabel('Código ou nome do produto');
    await search.fill(PRODUCT.barcode);
    await search.press('Enter');
    await expect(page.getByText(PRODUCT.name).first()).toBeVisible();
    await page.keyboard.press('F5');
    await page.getByRole('dialog').getByRole('textbox').first().press('Enter');
    await expect(page.getByText(/salva offline|salva neste computador/i).first()).toBeVisible();
    expect(await salesCount()).toBe(before + 1); // o servidor gravou

    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /venda\(s\) aguardando envio/i }).click();
    await page.getByRole('button', { name: 'Descartar venda' }).click();
    await page.getByRole('button', { name: 'Descartar', exact: true }).click();

    await expect(page.getByText(/já estava registrada no sistema/i)).toBeVisible();
    await expect(page.getByText('Tudo enviado.')).toBeVisible();
    expect(await salesCount()).toBe(before + 1); // nem perdida nem duplicada
  } finally {
    await page.unroute('**/api/sales');
  }
});
