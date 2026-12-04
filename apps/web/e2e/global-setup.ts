import type { FullConfig } from '@playwright/test';
import type EmbeddedPostgres from 'embedded-postgres';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { arch, platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * Ambiente dos testes no navegador:
 * banco descartável (TEST_DATABASE_URL no CI ou PostgreSQL embutido local) → migrations →
 * API compilada em modo produção (ela entrega o front de web/dist) → dados de teste.
 * Pré-requisito: "npm run build" (web e api).
 */
export const E2E_PORT = 3199;
export const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
export const USERS = {
  admin: { username: 'admin', password: 'Admin-Definitiva-456', pin: '482915' },
  cashier: { username: 'operadora', password: 'Senha-Operadora-321', pin: '135790' },
};
export const PRODUCT = { name: 'Leite Integral 1 L', barcode: '7896000000017', price: 5.49, stock: 20 };

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const apiDir = join(root, 'apps/api');
const INITIAL_PASSWORD = 'Admin-Inicial-123';

async function api(path: string, body: unknown, cookie = '') {
  const response = await fetch(`${BASE_URL}/api${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest', ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  const setCookie = response.headers.getSetCookie().find((c) => c.startsWith('vl_session='));
  return { body: await response.json(), cookie: setCookie ? setCookie.split(';')[0] : cookie };
}

const freePort = () =>
  new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolvePort(port));
    });
  });

/** O stop() da biblioteca falha no Windows e deixa o servidor no ar: desliga pelo pg_ctl. */
async function stopCluster(dataDir: string) {
  const { pg_ctl: pgCtl } = await import(`@embedded-postgres/${platform() === 'win32' ? 'windows' : platform()}-${arch()}`);
  try {
    execFileSync(pgCtl, ['stop', '-D', dataDir, '-m', 'fast', '-w'], { stdio: 'ignore', windowsHide: true });
  } catch {
    /* já estava desligado */
  }
}

async function waitForApi(child: ChildProcess) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`A API encerrou (código ${child.exitCode})`);
    try {
      await fetch(`${BASE_URL}/api/settings`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('A API não subiu a tempo');
}

export default async function globalSetup(_config: FullConfig) {
  for (const file of [join(apiDir, 'dist/main.js'), join(root, 'apps/web/dist/index.html')]) {
    if (!existsSync(file)) throw new Error(`Falta o build (${file}). Rode "npm run build" antes dos testes no navegador.`);
  }

  let url = process.env.TEST_DATABASE_URL;
  let cluster: EmbeddedPostgres | undefined;
  const dir = mkdtempSync(join(tmpdir(), 'sualojaaqui-e2e-'));
  if (!url) {
    const port = await freePort();
    // Carregado só aqui: no CI (TEST_DATABASE_URL) os binários do PostgreSQL embutido nem são usados.
    const { default: Embedded } = await import('embedded-postgres');
    cluster = new Embedded({ databaseDir: join(dir, 'data'), user: 'teste', password: 'teste-e2e-123', port, persistent: false, onLog: () => {} });
    await cluster.initialise();
    // Pelo pg_ctl, como o app desktop: o postgres.exe chamado direto se recusa a rodar como administrador no Windows.
    const { pg_ctl: pgCtl } = await import(`@embedded-postgres/${platform() === 'win32' ? 'windows' : platform()}-${arch()}`);
    const logFile = join(dir, 'postgres.log');
    try {
      execFileSync(pgCtl, ['start', '-D', join(dir, 'data'), '-w', '-t', '60', '-l', logFile, '-o', `-p ${port} -c listen_addresses=127.0.0.1`], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (error) {
      const log = existsSync(logFile) ? readFileSync(logFile, 'utf8').slice(-4000) : '';
      throw new Error(`O PostgreSQL dos testes não ligou: ${(error as Error).message}
${log}`, { cause: error });
    }
    // Pelo driver: o createDatabase() da biblioteca só funciona com o servidor ligado por ela.
    const admin = new pg.Client({ host: '127.0.0.1', port, user: 'teste', password: 'teste-e2e-123', database: 'postgres' });
    await admin.connect();
    try {
      await admin.query('CREATE DATABASE sualojaaqui_e2e');
    } finally {
      await admin.end();
    }
    url = `postgresql://teste:teste-e2e-123@127.0.0.1:${port}/sualojaaqui_e2e?schema=public`;
  }

  const require = createRequire(join(apiDir, 'package.json'));
  execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy', '--schema', join(apiDir, 'prisma/schema.prisma')], {
    env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1', CHECKPOINT_DISABLE: '1' },
    stdio: 'pipe',
  });

  const server = spawn(process.execPath, [join(apiDir, 'dist/main.js')], {
    cwd: apiDir,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DATABASE_URL: url,
      JWT_SECRET: 'segredo-dos-testes-no-navegador-0123456789abcdef',
      PORT: String(E2E_PORT),
      HOST: '127.0.0.1',
      WEB_ORIGIN: BASE_URL,
      COOKIE_SECURE: 'false',
      INITIAL_ADMIN_PASSWORD: INITIAL_PASSWORD,
      PDV_API_KEY: '',
      AUDIT_ANCHOR_FILE: join(dir, 'audit-anchor.json'),
      TLS_PORT: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  server.stdout?.on('data', (chunk) => (output += chunk));
  server.stderr?.on('data', (chunk) => (output += chunk));

  try {
    await waitForApi(server);

    // Primeiro acesso do admin e uma operadora de caixa já com senha definitiva.
    const admin = await api('/auth/login', { username: 'admin', password: INITIAL_PASSWORD });
    const adminReady = await api(
      '/auth/change-password',
      { newPassword: USERS.admin.password, pin: USERS.admin.pin, email: 'admin@loja-teste.com.br', acceptTerms: true },
      admin.cookie,
    );
    await api('/users', { name: 'Operadora Teste', username: USERS.cashier.username, role: 'CASHIER', password: 'Provisoria-789' }, adminReady.cookie);
    const cashier = await api('/auth/login', { username: USERS.cashier.username, password: 'Provisoria-789' });
    await api('/auth/change-password', { newPassword: USERS.cashier.password, pin: USERS.cashier.pin, acceptTerms: true }, cashier.cookie);

    // Produto com estoque (o cadastro de produtos tem testes próprios).
    const db = new pg.Client({ connectionString: url.replace('?schema=public', '') });
    await db.connect();
    const { rows } = await db.query('SELECT id FROM categories LIMIT 1');
    await db.query(
      `INSERT INTO products (id, name, sku, barcode, "categoryId", unit, "avgDailyConsumption", "maxDailyConsumption", "leadTimeDays",
         "minimumStock", "safetyStock", "reorderPoint", "currentStock", "salePrice", "costPrice", "updatedAt")
       VALUES (gen_random_uuid(), $1, 'LEITE1L', $2, $3, 'UN', 1, 2, 3, 3, 3, 6, $4, $5, 3, now())`,
      [PRODUCT.name, PRODUCT.barcode, rows[0].id, PRODUCT.stock, PRODUCT.price],
    );
    await db.end();
  } catch (error) {
    server.kill();
    if (cluster) await stopCluster(join(dir, 'data'));
    throw new Error(`${(error as Error).message}\n--- log da API ---\n${output.slice(-3000)}`, { cause: error });
  }

  process.env.E2E_DATABASE_URL = url;
  return async () => {
    server.kill();
    await new Promise((r) => setTimeout(r, 500));
    if (cluster) await stopCluster(join(dir, 'data'));
    rmSync(dir, { recursive: true, force: true });
  };
}
