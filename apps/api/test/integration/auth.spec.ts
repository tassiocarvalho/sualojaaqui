import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_INITIAL_PASSWORD, ADMIN_PASSWORD, ApiClient, adminClient, createUser, startApp, TestContext } from './helpers';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await startApp();
});
afterAll(() => ctx?.close());

describe('login e primeiro acesso', () => {
  it('erra a senha com mensagem genérica, sem revelar se o usuário existe', async () => {
    const client = new ApiClient(ctx.baseUrl);
    const wrongPassword = await client.login('admin', 'senha-errada-1');
    const unknownUser = await client.login('ninguem', 'senha-errada-1');
    expect(wrongPassword.status).toBe(401);
    expect(unknownUser.status).toBe(401);
    expect(wrongPassword.body.message).toBe(unknownUser.body.message);
    expect(client.hasSession()).toBe(false);
  });

  it('com a senha provisória, só deixa trocar a senha', async () => {
    const client = new ApiClient(ctx.baseUrl);
    expect((await client.login('admin', ADMIN_INITIAL_PASSWORD)).status).toBe(200);
    expect((await client.get('/products')).status).toBe(403);
    expect((await client.get('/auth/me')).body.mustChangePassword).toBe(true);
  });

  it('o primeiro acesso cria a senha definitiva e libera o sistema', async () => {
    const admin = await adminClient(ctx.baseUrl);
    const me = await admin.get('/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.mustChangePassword).toBe(false);
    expect((await admin.get('/products')).status).toBe(200);

    // A senha provisória deixou de valer.
    expect((await new ApiClient(ctx.baseUrl).login('admin', ADMIN_INITIAL_PASSWORD)).status).toBe(401);
    expect((await new ApiClient(ctx.baseUrl).login('admin', ADMIN_PASSWORD)).status).toBe(200);
  });
});

describe('proteções da API', () => {
  // Uma sessão só: o login tem limite de 10 tentativas por minuto por IP.
  let admin: ApiClient;
  beforeAll(async () => {
    admin = new ApiClient(ctx.baseUrl);
    expect((await admin.login('admin', ADMIN_PASSWORD)).status).toBe(200);
  });

  it('recusa alteração sem o cabeçalho anti-CSRF', async () => {
    const client = admin;
    const response = await client.request('POST', '/cash/open', { terminal: 'CX-01', openingAmount: 0 }, { csrf: false });
    expect(response.status).toBe(403);
  });

  it('recusa campos que não existem no formulário (mass assignment)', async () => {
    const client = admin;
    const response = await client.patch('/auth/profile', { email: 'novo@loja.com.br', currentPassword: ADMIN_PASSWORD, role: 'ADMIN' });
    expect(response.status).toBe(400);
  });

  it('sem sessão não acessa nada', async () => {
    const anonymous = new ApiClient(ctx.baseUrl);
    expect((await anonymous.get('/products')).status).toBe(401);
    expect((await anonymous.get('/audit')).status).toBe(401);
    expect((await anonymous.get('/system/info')).status).toBe(401);
  });

  it('informa a versão do sistema a quem está logado (a mesma do package.json)', async () => {
    const { version } = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version: string };
    const info = await admin.get('/system/info');
    expect(info.status).toBe(200);
    expect(info.body.version).toBe(version);
  });

  it('operador de caixa não vê auditoria nem usuários', async () => {
    const { client: cashier } = await createUser(admin, ctx.baseUrl, { username: 'caixa1', role: 'CASHIER' });
    expect((await cashier.get('/audit')).status).toBe(403);
    expect((await cashier.get('/users')).status).toBe(403);
    expect((await cashier.get('/cash/current?terminal=CX-01')).status).toBe(200);
  });

  it('o logout encerra a sessão no servidor (o cookie antigo não vale mais)', async () => {
    const client = admin;
    const stolen = Object.assign(Object.create(Object.getPrototypeOf(client)), client) as ApiClient;
    expect((await client.post('/auth/logout')).status).toBeLessThan(300);
    expect((await stolen.get('/auth/me')).status).toBe(401);
  });

  it('limita tentativas de login (força bruta)', async () => {
    const attacker = new ApiClient(ctx.baseUrl);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await attacker.login('admin', `chute-${i}`)).status);
    expect(statuses).toContain(429);
  });
});
