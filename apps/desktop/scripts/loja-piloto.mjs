/**
 * Faz uma loja já atualizada para a 1.4.0 do piloto trabalhar com o PRÓPRIO programa do piloto instalado,
 * para homologar a atualização seguinte por cima dela (job "windows" do CI):
 *  - abre os segredos do config.json como o app (DPAPI, mesmo usuário do Windows);
 *  - liga o banco e a API do piloto com o Node do próprio programa instalado (sem janela);
 *  - pela API, como no balcão: preço no produto, um turno com venda, suprimento e fechamento, e outro turno
 *    com venda deixado aberto (a atualização chega com o caixa aberto, sem aparelho registrado);
 *  - grava o que o app atualizado precisa encontrar, incluindo os backups que já existiam na loja (o de
 *    antes da 1.4.0 do piloto não pode ser reaproveitado, nem apagado).
 *
 *   node apps/desktop/scripts/loja-piloto.mjs --data-root <pasta VLEstoque> --app-dir <pasta instalada> \
 *     --login dona:Senha-da-Loja-131 --pin 731731 --expected <arquivo.json>
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';

const { values } = parseArgs({
  options: { 'data-root': { type: 'string' }, 'app-dir': { type: 'string' }, login: { type: 'string' }, pin: { type: 'string' }, expected: { type: 'string' } },
});
if (!values['data-root'] || !values['app-dir'] || !values.login || !values.pin || !values.expected) {
  console.error('Uso: node loja-piloto.mjs --data-root <pasta VLEstoque> --app-dir <pasta instalada> --login usuario:senha --pin <pin> --expected <arquivo.json>');
  process.exit(2);
}
const dataRoot = resolve(values['data-root']);
const appDir = resolve(values['app-dir']);
const appCode = join(appDir, 'resources', 'app');
const exe = join(appDir, 'VL Estoque.exe');
for (const path of [join(dataRoot, 'config.json'), exe, join(appCode, 'api', 'dist', 'main.js')]) {
  if (!existsSync(path)) throw new Error(`Não encontrado: ${path}`);
}
const fromApp = (file) => import(pathToFileURL(join(appCode, 'desktop', file)).href);
const { unprotect } = await fromApp('dpapi.mjs');
const { createDatabase } = await fromApp('database.mjs');
const { auditSecret, dataSecret } = await fromApp('backup-crypto.mjs');
const { smokeData } = await fromApp('smoke.mjs');

const stored = JSON.parse(readFileSync(join(dataRoot, 'config.json'), 'utf8'));
if (!stored.protected) throw new Error('config.json sem segredos protegidos: a loja não passou pela 1.4.0 do piloto');
const config = { ...stored, ...JSON.parse(unprotect(stored.protected)) };
const connection = { host: '127.0.0.1', port: 5434, user: 'vl_estoque', password: config.dbPassword, database: 'vl_estoque' };

const database = await createDatabase({ ...connection, dataDir: join(dataRoot, 'pgdata'), logFile: join(dataRoot, 'logs', 'postgres.log') });
await database.start();
const PORT = 3031;
const base = `http://127.0.0.1:${PORT}/api`;
let api;
try {
  api = spawn(exe, [join(appCode, 'api', 'dist', 'main.js')], {
    cwd: dataRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      APP_VERSION: '1.4.0',
      DATABASE_URL: `postgresql://vl_estoque:${encodeURIComponent(config.dbPassword)}@127.0.0.1:5434/vl_estoque?schema=public`,
      JWT_SECRET: config.jwtSecret,
      PDV_API_KEY: '',
      AUDIT_SECRET: auditSecret(config.recoveryKey),
      DATA_SECRET: dataSecret(config.recoveryKey),
      AUDIT_ANCHOR_FILE: join(dataRoot, 'audit-anchor.json'),
      PORT: String(PORT),
      WEB_ORIGIN: `http://localhost:${PORT}`,
      HOST: '127.0.0.1',
      COOKIE_SECURE: 'false',
      TLS_PORT: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  api.stdout.on('data', (chunk) => (output += chunk));
  api.stderr.on('data', (chunk) => (output += chunk));
  for (let i = 0; ; i++) {
    if (api.exitCode !== null) throw new Error(`A API do piloto encerrou:\n${output.slice(-3000)}`);
    // Qualquer resposta HTTP serve (a rota pode pedir login): a API está de pé.
    if (await fetch(`${base}/settings`).then(() => true, () => false)) break;
    if (i > 180) throw new Error(`A API do piloto não subiu:\n${output.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 500));
  }

  // Como o caixa do piloto: sem a identificação do aparelho (a 1.4.0 do piloto não a manda).
  let cookie = '';
  const call = async (method, path, body, extra = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest', ...(cookie && { cookie }), ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = (response.headers.getSetCookie?.() ?? []).find((c) => c.startsWith('vl_session='));
    if (setCookie) cookie = setCookie.split(';')[0];
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
    return data;
  };
  const [username, ...password] = values.login.split(':');
  await call('POST', '/auth/login', { username, password: password.join(':') });
  const { termsVersion } = await call('GET', '/legal');
  await call('POST', '/auth/accept-terms', { version: termsVersion }).catch(() => undefined); // já aceito na verificação do piloto

  const db = new pg.Client(connection);
  await db.connect();
  const [{ id: rice }] = (await db.query(`SELECT id FROM products WHERE sku = 'ARZ5'`)).rows;
  await db.end();
  await call('PATCH', `/products/${rice}`, { salePrice: 25.9 }, { 'x-operation-pin': values.pin });
  const methods = await call('GET', '/payment-methods');
  const cash = methods.find((m) => m.code === 'CASH').id;
  const pix = methods.find((m) => m.code === 'PIX').id;
  const sale = (sessionId, quantity, payments) =>
    call('POST', '/sales', { id: randomUUID(), sessionId, occurredAt: new Date().toISOString(), items: [{ productId: rice, quantity, unitPrice: 25.9 }], payments });

  // Turno do piloto, fechado: venda em dinheiro com troco, suprimento e a gaveta conferida.
  const first = await call('POST', '/cash/open', { terminal: 'Caixa 01', openingAmount: 100 });
  await sale(first.id, 2, [{ methodId: cash, amount: 60 }]);
  await call('POST', `/cash/${first.id}/movements`, { id: randomUUID(), type: 'SUPPLY', amount: 5, reason: 'Troco do banco' });
  const closed = await call('POST', `/cash/${first.id}/close`, { countedCash: 156.8 });
  if (Number(closed.difference) !== 0) throw new Error(`Fechamento do piloto com diferença ${closed.difference}`);
  // Turno aberto quando chega a atualização.
  const open = await call('POST', '/cash/open', { terminal: 'Caixa 01', openingAmount: 50 });
  await sale(open.id, 1, [{ methodId: pix, amount: 25.9 }]);

  const preUpdateDir = join(dataRoot, 'backups', 'antes-de-atualizar');
  const pilotBackups = existsSync(preUpdateDir) ? readdirSync(preUpdateDir).filter((n) => n.endsWith('.vlbak')).map((n) => join(preUpdateDir, n)) : [];
  if (!pilotBackups.length) throw new Error('A loja do piloto não tem o backup de antes da 1.4.0');
  const data = await smokeData(connection);
  const expected = {
    users: data.users,
    products: data.products,
    stockMovements: data.stockMovements,
    purchaseRequests: data.purchaseRequests,
    sales: data.sales,
    pilotBackups,
    openShift: open.id,
  };
  writeFileSync(values.expected, `${JSON.stringify(expected, null, 2)}\n`, 'utf8');
  console.log(`Loja do piloto: ${data.sales} vendas, turno ${open.id} aberto, backups existentes: ${pilotBackups.length}`);
} finally {
  if (api && api.exitCode === null) api.kill();
  await new Promise((r) => setTimeout(r, 1000));
  await database.stop();
}
