import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { USERS } from './global-setup';

/** Configurações › Sobre o sistema: versão das telas e da API, e o arquivo para o suporte só no app desktop. */
const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };

test('mostra a versão do sistema e, fora do app desktop, não oferece o arquivo para o suporte', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Usuário').fill(USERS.admin.username);
  await page.getByLabel('Senha', { exact: true }).fill(USERS.admin.password);
  await page.getByRole('button', { name: /entrar/i }).click();
  await expect(page).not.toHaveURL(/\/login/);

  await page.goto('/configuracoes');
  await expect(page.getByText('Sobre o sistema')).toBeVisible();
  await expect(page.getByText(`Versão ${version}`)).toBeVisible();
  await expect(page.getByText('Disponível no computador do caixa')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Gerar arquivo para o suporte' })).toHaveCount(0);
  await expect(page.getByText(/são da versão/)).toHaveCount(0); // telas e sistema na mesma versão: sem aviso
  await page.getByText('Arquivo para o suporte').scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/sobre-o-sistema.png', fullPage: false });
});

test('telas de uma versão anterior à do sistema: avisa e oferece recarregar', async ({ page }) => {
  // Logo depois de uma atualização, o navegador ainda pode ter as telas antigas guardadas.
  await page.route('**/api/system/info', (route) => route.fulfill({ json: { version: '9.9.9', startedAt: new Date().toISOString() } }));
  await page.goto('/login');
  await page.getByLabel('Usuário').fill(USERS.admin.username);
  await page.getByLabel('Senha', { exact: true }).fill(USERS.admin.password);
  await page.getByRole('button', { name: /entrar/i }).click();
  await expect(page).not.toHaveURL(/\/login/);

  await page.goto('/configuracoes');
  const notice = page.getByRole('status').filter({ hasText: 'são da versão' });
  await expect(notice).toContainText(`Estas telas são da versão ${version}, e o sistema já está na 9.9.9`);
  await notice.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/sobre-o-sistema-desatualizado.png', fullPage: false });
  await notice.getByRole('button', { name: 'Recarregar a tela' }).click();
  await expect(page.getByText('Sobre o sistema')).toBeVisible(); // recarregou e voltou para a mesma tela
});

test('dentro do app desktop, o botão gera o arquivo para o suporte', async ({ page }) => {
  // Simula a ponte do preload do Electron (apps/desktop/src/preload.cjs).
  await page.addInitScript(() => {
    (window as unknown as { vlDesktop: unknown }).vlDesktop = {
      createSupportFile: async () => ({ fileName: 'suporte-vl-estoque-2026-11-30-14-05.zip' }),
    };
  });
  await page.goto('/login');
  await page.getByLabel('Usuário').fill(USERS.admin.username);
  await page.getByLabel('Senha', { exact: true }).fill(USERS.admin.password);
  await page.getByRole('button', { name: /entrar/i }).click();
  await expect(page).not.toHaveURL(/\/login/);

  await page.goto('/configuracoes');
  const button = page.getByRole('button', { name: 'Gerar arquivo para o suporte' });
  await button.scrollIntoViewIfNeeded();
  await button.click();
  await expect(page.getByText('Arquivo salvo na Área de Trabalho: suporte-vl-estoque-2026-11-30-14-05.zip')).toBeVisible();
  await page.screenshot({ path: 'test-results/sobre-o-sistema-desktop.png', fullPage: false });
});
