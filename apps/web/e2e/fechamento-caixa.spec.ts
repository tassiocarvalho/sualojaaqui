import { expect, test, type Page } from '@playwright/test';
import { USERS } from './global-setup';
import { closeOpenedContexts, count, newComputer, openPos, query, registerMovement } from './support';

/**
 * Fechamento do caixa com uma sangria ou um suprimento sem confirmação do servidor (o envio caiu).
 * O turno só fecha depois que o lançamento é resolvido: recuperado pelo mesmo id (se o servidor gravou),
 * reenviado (se o dinheiro já mudou de mãos) ou descartado com segurança. A gaveta conta o lançamento
 * uma única vez. Cada teste usa um terminal próprio, aberto com R$ 50,00, com quem pode lançar
 * sangria e suprimento sem pedir o supervisor (o reenvio com autorização está nos testes da API).
 */
test.afterEach(closeOpenedContexts);

const session = async (terminal: string) =>
  (await query<{ id: string; status: string; expectedCash: string | null; difference: string | null }>(
    'SELECT id, status, "expectedCash", difference FROM cash_sessions WHERE terminal = $1 ORDER BY "openedAt" DESC LIMIT 1',
    [terminal],
  ))[0];

async function openClosing(page: Page) {
  await page.keyboard.press('F10');
  const closing = page.getByRole('dialog', { name: 'Fechar caixa' });
  await expect(closing.getByLabel('Dinheiro contado na gaveta')).toBeVisible();
  return closing;
}

/** O suprimento de R$ 5,00 fica sem confirmação; o operador fecha o diálogo e tenta fechar o turno com R$ 55,00. */
async function supplyWithoutConfirmation(page: Page, lostResponse: 'antes de gravar' | 'depois de gravar') {
  await page.route('**/api/cash/*/movements', async (route) => {
    if (lostResponse === 'depois de gravar') await route.fetch();
    await route.abort('failed');
  });
  const dialog = await registerMovement(page, 'SUPPLY', '5,00', 'Troco do banco');
  await expect(dialog.getByText(/sem confirmação do servidor/i)).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.keyboard.press('Escape');

  const closing = await openClosing(page);
  await expect(closing.getByText(/suprimento de R\$\s?5,00 sem confirmação/i)).toBeVisible();
  await closing.getByLabel('Dinheiro contado na gaveta').fill('55,00');
  await expect(closing.getByRole('button', { name: /fechar caixa/i })).toBeDisabled();
  return closing;
}

async function closeWith(page: Page, counted: string) {
  const closing = await openClosing(page);
  await expect(closing.getByText(/sem confirmação/i)).toHaveCount(0);
  await closing.getByLabel('Dinheiro contado na gaveta').fill(counted);
  await closing.getByRole('button', { name: /fechar caixa/i }).click();
  await expect(page.getByText(/caixa fechado/i).first()).toBeVisible();
}

for (const [lostResponse, terminal, registered] of [
  ['antes de gravar', 'CX-FECHA-ANTES', /suprimento de R\$\s?5,00 registrado/i],
  ['depois de gravar', 'CX-FECHA-DEPOIS', /suprimento de R\$\s?5,00 já estava registrado/i],
] as const) {
  test(`suprimento sem confirmação (resposta perdida ${lostResponse}): o turno só fecha depois do reenvio, e a gaveta conta uma vez`, async ({ browser }) => {
    const page = await openPos(await newComputer(browser, { user: USERS.admin, terminal }));
    const closing = await supplyWithoutConfirmation(page, lostResponse);

    // Resolve pelo próprio fechamento: o mesmo lançamento (mesmo id) vai de novo ao servidor.
    await closing.getByRole('button', { name: /resolver/i }).click();
    await page.getByRole('dialog', { name: 'Sangria / suprimento' }).getByRole('button', { name: 'Enviar de novo' }).click();
    await expect(page.getByText(registered)).toBeVisible();

    await closeWith(page, '55,00');
    const closed = await session(terminal);
    expect(closed.status).toBe('CLOSED');
    expect(Number(closed.expectedCash)).toBe(55);
    expect(Number(closed.difference)).toBe(0);
    expect(await count('cash_movements', '"sessionId" = $1', [closed.id])).toBe(1);
  });
}

test('suprimento que não chegou ao servidor e não aconteceu: o descarte libera o fechamento sem lançar nada', async ({ browser }) => {
  const terminal = 'CX-FECHA-DESCARTE';
  const page = await openPos(await newComputer(browser, { user: USERS.admin, terminal }));
  const closing = await supplyWithoutConfirmation(page, 'antes de gravar');

  await closing.getByRole('button', { name: /resolver/i }).click();
  const movement = page.getByRole('dialog', { name: 'Sangria / suprimento' });
  await movement.getByRole('button', { name: 'Desistir deste lançamento' }).click();
  await page.getByRole('dialog', { name: 'Desistir deste lançamento?' }).getByRole('button', { name: 'Desistir' }).click();
  await expect(page.getByText(/suprimento descartado/i)).toBeVisible();

  await closeWith(page, '50,00');
  const closed = await session(terminal);
  expect(Number(closed.expectedCash)).toBe(50);
  expect(Number(closed.difference)).toBe(0);
  expect(await count('cash_movements', '"sessionId" = $1', [closed.id])).toBe(0);
});

test('duas abas no mesmo caixa: o lançamento sem confirmação de uma aparece na outra e não é trocado por um novo', async ({ browser }) => {
  const terminal = 'CX-FECHA-ABAS';
  const first = await openPos(await newComputer(browser, { user: USERS.admin, terminal }));
  const second = await openPos(await first.context().newPage());
  // A segunda aba já está com o diálogo aberto, preenchendo outro lançamento.
  await second.keyboard.press('F6');
  const secondDialog = second.getByRole('dialog', { name: 'Sangria / suprimento' });
  await secondDialog.getByLabel('Valor').fill('9,00');

  // Na primeira, um suprimento de R$ 5,00 fica sem confirmação (o servidor gravou, a resposta se perdeu).
  await first.route('**/api/cash/*/movements', async (route) => {
    await route.fetch();
    await route.abort('failed');
  });
  await registerMovement(first, 'SUPPLY', '5,00', 'Troco do banco');
  await expect(first.getByRole('dialog', { name: 'Sangria / suprimento' }).getByText(/sem confirmação do servidor/i)).toBeVisible();

  // A segunda aba passa a mostrar esse lançamento e resolve por ele, sem lançar outro.
  await expect(secondDialog.getByText(/suprimento de R\$\s?5,00 sem confirmação/i)).toBeVisible();
  await secondDialog.getByRole('button', { name: 'Enviar de novo' }).click();
  await expect(second.getByText(/suprimento de R\$\s?5,00 já estava registrado/i)).toBeVisible();

  const [session] = await query<{ id: string }>(`SELECT id FROM cash_sessions WHERE terminal = $1 AND status = 'OPEN'`, [terminal]);
  expect(await count('cash_movements', '"sessionId" = $1', [session.id])).toBe(1);
  expect(await second.evaluate((id) => localStorage.getItem(`pdv:cash-movement:${id}`), session.id)).toBeNull();
});
