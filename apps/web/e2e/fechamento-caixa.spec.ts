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

/**
 * O mesmo turno em dois aparelhos (dois computadores com o mesmo terminal). O suprimento sem confirmação
 * do aparelho A só existe nele: o aparelho B não fecha o turno, nem pela tela nem direto na API. Ele só
 * fecha depois que o turno é transferido para ele, com o supervisor e a gaveta contada.
 */
async function pendingSupplyOn(page: Page, lostResponse: 'antes de gravar' | 'depois de gravar') {
  // "antes de gravar": o envio é interrompido no aparelho e nunca chega à API.
  await page.route('**/api/cash/*/movements', async (route) => {
    if (lostResponse === 'depois de gravar') await route.fetch();
    await route.abort('failed');
  });
  const dialog = await registerMovement(page, 'SUPPLY', '5,00', 'Troco do banco');
  await expect(dialog.getByText(/sem confirmação do servidor/i)).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.keyboard.press('Escape');
}

/** O aparelho fecha o turno direto pela API (sem a tela), com a identificação dele. */
const closeThroughApi = (page: Page, sessionId: string, countedCash: number) =>
  page.evaluate(
    async ({ id, counted }) => {
      const response = await fetch(`/api/cash/${id}/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-Device-Id': localStorage.getItem('pdv:device') ?? '' },
        body: JSON.stringify({ countedCash: counted }),
      });
      return { status: response.status, code: ((await response.json().catch(() => ({}))) as { code?: string }).code ?? null };
    },
    { id: sessionId, counted: countedCash },
  );

/** Reenvia, no aparelho A, o lançamento que ficou sem confirmação. */
async function resendPending(page: Page, registered: RegExp) {
  await page.keyboard.press('F6');
  await page.getByRole('dialog', { name: 'Sangria / suprimento' }).getByRole('button', { name: 'Enviar de novo' }).click();
  await expect(page.getByText(registered)).toBeVisible();
}

for (const [lostResponse, terminal] of [
  ['antes de gravar', 'CX-DOIS-ANTES'],
  ['depois de gravar', 'CX-DOIS-DEPOIS'],
] as const) {
  test(`mesmo turno em dois aparelhos (suprimento sem confirmação, ${lostResponse}): o B só fecha depois da resolução e da transferência com supervisor`, async ({ browser }) => {
    const a = await openPos(await newComputer(browser, { user: USERS.admin, terminal }));
    await pendingSupplyOn(a, lostResponse);
    const { id: sessionId } = await session(terminal);

    // Aparelho B (outro computador, operadora de caixa) no mesmo terminal: tenta fechar com R$ 55,00 contados.
    const b = await openPos(await newComputer(browser, { user: USERS.cashier, terminal }));
    expect(await closeThroughApi(b, sessionId, 55)).toEqual({ status: 409, code: 'CASH_OTHER_DEVICE' });
    expect((await session(terminal)).status).toBe('OPEN');
    expect(await count('cash_movements', '"sessionId" = $1', [sessionId])).toBe(lostResponse === 'antes de gravar' ? 0 : 1);
    // Pela tela, o B vê que o turno está com outro aparelho e não consegue fechar.
    await expect(b.getByText(/turno está aberto em outro aparelho/i)).toBeVisible();
    const closing = await openClosing(b);
    await closing.getByLabel('Dinheiro contado na gaveta').fill('55,00');
    await expect(closing.getByText(/está com outro aparelho/i)).toBeVisible();
    await expect(closing.getByRole('button', { name: /fechar caixa/i })).toBeDisabled();

    // Resolução no aparelho A antes da transferência (quando o envio nem tinha chegado).
    if (lostResponse === 'antes de gravar') await resendPending(a, /suprimento de R\$\s?5,00 registrado/i);
    expect(await count('cash_movements', '"sessionId" = $1', [sessionId])).toBe(1);

    // Transferência para o B: a gaveta contada confere com o esperado, e um supervisor autoriza.
    await closing.getByRole('button', { name: 'Transferir para este aparelho' }).click();
    const transfer = b.getByRole('dialog', { name: 'Transferir o turno para este aparelho' });
    await expect(transfer.getByText(/R\$\s?55,00/).first()).toBeVisible();
    await transfer.getByLabel('Dinheiro contado na gaveta').fill('55,00');
    await transfer.getByRole('button', { name: 'Transferir para este aparelho' }).click();
    const supervisor = b.getByRole('dialog', { name: 'Autorização do supervisor' });
    await supervisor.getByLabel('Usuário do supervisor').fill(USERS.admin.username);
    await supervisor.getByLabel('PIN do supervisor').fill(USERS.admin.pin);
    await supervisor.getByRole('button', { name: 'Autorizar' }).click();
    await expect(b.getByText(/turno transferido para este aparelho/i)).toBeVisible();
    await expect(b.getByText(/turno está aberto em outro aparelho/i)).toHaveCount(0);

    // Quando a resposta se perdeu depois de gravar, o reenvio do A (mesmo já sem o turno) só confirma o que estava lá.
    if (lostResponse === 'depois de gravar') await resendPending(a, /suprimento de R\$\s?5,00 já estava registrado/i);
    expect(await count('cash_movements', '"sessionId" = $1', [sessionId])).toBe(1);

    // Agora o B fecha com R$ 55,00: uma vez o suprimento, esperado de R$ 55,00 e nenhuma diferença.
    await closeWith(b, '55,00');
    const closed = await session(terminal);
    expect(closed.status).toBe('CLOSED');
    expect(Number(closed.expectedCash)).toBe(55);
    expect(Number(closed.difference)).toBe(0);
    expect(await count('cash_movements', '"sessionId" = $1', [sessionId])).toBe(1);
    const [transferRow] = await query<{ difference: string; countedCash: string }>('SELECT difference, "countedCash" FROM cash_transfers WHERE "sessionId" = $1', [sessionId]);
    expect([Number(transferRow.countedCash), Number(transferRow.difference)]).toEqual([55, 0]);
  });
}

test('terminais diferentes (gavetas diferentes) em dois aparelhos: cada um lança e fecha o seu turno normalmente', async ({ browser }) => {
  const terminals = ['CX-GAVETA-A', 'CX-GAVETA-B'];
  const pages = await Promise.all(terminals.map(async (terminal) => openPos(await newComputer(browser, { user: USERS.admin, terminal }))));
  for (const page of pages) {
    await registerMovement(page, 'SUPPLY', '5,00', 'Troco do banco');
    await expect(page.getByText(/suprimento de R\$\s?5,00 registrado/i)).toBeVisible();
    await expect(page.getByText(/turno está aberto em outro aparelho/i)).toHaveCount(0);
  }
  for (const page of pages) await closeWith(page, '55,00');
  for (const terminal of terminals) {
    const closed = await session(terminal);
    expect([closed.status, Number(closed.expectedCash), Number(closed.difference)]).toEqual(['CLOSED', 55, 0]);
    expect(await count('cash_movements', '"sessionId" = $1', [closed.id])).toBe(1);
  }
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
