import { expect, test } from '@playwright/test';
import { PRODUCT, USERS } from './global-setup';
import { closeOpenedContexts, count, crashAndReopen, newComputer, openPos as openTerminal, sell } from './support';

/**
 * Envio sem resposta: o servidor gravou a venda, mas a resposta não chegou ao caixa (tempo esgotado).
 * A venda fica na fila; ao descartar, o caixa confere no servidor e avisa que ela já está registrada,
 * em vez de dizer que "não será enviada".
 */
const salesCount = () => count('sales');
test.afterEach(closeOpenedContexts);

/** Abre o caixa num computador "novo" (contexto próprio) já logado; abre o turno se o terminal não tem um. */
const openPos = async (browser: Parameters<typeof newComputer>[0], user = USERS.cashier) => openTerminal(await newComputer(browser, { user }));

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

test('o sistema fecha durante o envio e a venda tinha chegado: ao abrir de novo, avisa e não duplica', async ({ browser }) => {
  const page = await openPos(browser);
  const before = await salesCount();
  let reached!: () => void;
  const reachedServer = new Promise<void>((resolve) => (reached = resolve));
  // O envio chega ao servidor (que grava), e o programa fecha antes da resposta.
  await page.route('**/api/sales', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fetch();
    reached();
    await new Promise(() => undefined);
  });
  await sell(page);
  await reachedServer;
  expect(await salesCount()).toBe(before + 1);

  const reopened = await crashAndReopen(page);
  await expect(reopened.getByText(/já estava registrada no servidor/i)).toBeVisible();
  await expect(reopened.getByText('Caixa livre')).toBeVisible(); // o cupom não volta para a tela
  await expect(reopened.getByRole('button', { name: /aguardando envio/i })).toHaveCount(0);
  expect(await salesCount()).toBe(before + 1);
});

test('o sistema fecha durante o envio e a venda não tinha chegado: ao abrir de novo, a mesma venda é enviada', async ({ browser }) => {
  const page = await openPos(browser);
  const before = await salesCount();
  // O envio da venda fica preso dentro da página e nunca sai do computador (uma rota do Playwright
  // soltaria a requisição ao fechar a página). A página então "cai".
  await page.evaluate(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (init?.method === 'POST' && String(input).endsWith('/api/sales')) {
        (window as unknown as { saleHeld: boolean }).saleHeld = true;
        return new Promise<Response>(() => undefined);
      }
      return original(input, init);
    };
  });
  await sell(page);
  await page.waitForFunction(() => (window as unknown as { saleHeld?: boolean }).saleHeld === true);
  expect(await salesCount()).toBe(before);

  const reopened = await crashAndReopen(page);
  await expect(reopened.getByText(/registrada agora/i)).toBeVisible();
  await expect(reopened.getByText('Caixa livre')).toBeVisible();
  expect(await salesCount()).toBe(before + 1);
});

test('resposta que não confirma a venda (página de um portal de Wi-Fi): a venda só sai da fila confirmada', async ({ browser }) => {
  const page = await openPos(browser);
  const before = await salesCount();
  await page.route('**/api/sales', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Conecte-se ao Wi-Fi</body></html>' })
      : route.fallback(),
  );
  await sell(page);
  await expect(page.getByText(/salva neste computador/i).first()).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: /venda\(s\) aguardando envio/i }).click();
  const queue = page.getByRole('dialog', { name: 'Aguardando envio' });
  await queue.getByRole('button', { name: 'Tentar enviar de novo' }).click();
  await expect(queue.getByText(/^Venda de R\$/)).toBeVisible(); // a resposta de novo sem confirmação: continua na fila
  expect(await salesCount()).toBe(before);

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await queue.getByRole('button', { name: 'Tentar enviar de novo' }).click();
  await expect(queue.getByText('Tudo enviado.')).toBeVisible();
  expect(await salesCount()).toBe(before + 1);
});

test('suprimento sem resposta: o reenvio devolve o lançamento gravado e a gaveta muda uma vez', async ({ browser }) => {
  // Terminal próprio: sangria e suprimento só saem do aparelho com o turno (o "Caixa 01" é de outro computador).
  const page = await openTerminal(await newComputer(browser, { user: USERS.admin, terminal: 'CX-SUPRIMENTO' }));
  const before = await count('cash_movements');
  let calls = 0;
  // 1º envio: o servidor grava, mas a resposta se perde.
  await page.route('**/api/cash/*/movements', async (route) => {
    if (calls++ > 0) return route.fallback();
    await route.fetch();
    return route.abort('timedout');
  });

  await page.keyboard.press('F6');
  const dialog = page.getByRole('dialog', { name: 'Sangria / suprimento' });
  await dialog.getByRole('radio', { name: /suprimento/i }).click();
  await dialog.getByLabel('Valor').fill('5,00');
  await dialog.getByLabel('Justificativa').fill('Troco do banco');
  await dialog.getByRole('button', { name: /registrar suprimento/i }).click();
  await expect(dialog.getByText(/sem confirmação do servidor/i)).toBeVisible();
  expect(await count('cash_movements')).toBe(before + 1);

  // Fechar e abrir de novo não perde o lançamento: ele continua travado até o servidor responder.
  await page.keyboard.press('Escape');
  await page.keyboard.press('F6');
  await expect(dialog.getByText(/sem confirmação do servidor/i)).toBeVisible();
  await dialog.getByRole('button', { name: 'Enviar de novo' }).click();
  await expect(page.getByText(/já estava registrado/i)).toBeVisible();
  expect(await count('cash_movements')).toBe(before + 1);
});
