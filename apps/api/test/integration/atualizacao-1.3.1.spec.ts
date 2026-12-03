import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashSecret } from '../../src/common/security/password';
import { TERMS_VERSION } from '../../src/modules/legal/terms';
import { ApiClient, newId } from './helpers';

/**
 * Atualização de uma loja que usa a 1.3.1 (o último instalador entregue): o banco dela tem as migrations
 * daquela versão e os dados do dia a dia. O app novo aplica as que faltam — inclusive as do caixa, criadas
 * num ramo paralelo com data anterior à última migration da 1.3.1 — e precisa subir com tudo no lugar.
 *
 * É o mesmo caminho do instalador sobre uma loja em uso: o banco fica, as migrations novas rodam na
 * abertura do app. Roda também no Windows (job "windows" do CI), com o PostgreSQL que vai no instalador.
 */

/** Migrations do instalador 1.3.1 (commit 3859e65). Migration publicada não muda: os arquivos são os mesmos. */
const V131_MIGRATIONS = ['20261013180042_init', '20261016140000_lgpd_email_recovery'];
const PASSWORD = 'Senha-da-Loja-131';
const PIN = '731731';

/** Driver do PostgreSQL sem o Prisma: grava os dados no formato da 1.3.1, que o cliente atual não conhece. */
interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<unknown>;
  end(): Promise<void>;
}
const requireFromApi = createRequire(join(process.cwd(), 'package.json'));
const pg = requireFromApi('pg') as { Client: new (config: { connectionString: string }) => PgClient };
const prismaCli = requireFromApi.resolve('prisma/build/index.js');
const migrationsDir = resolve(process.cwd(), 'prisma/migrations');
const work = mkdtempSync(join(tmpdir(), 'sualojaaqui-atualizacao-'));
const database = `sualojaaqui_atualizacao_${process.pid}`;
const serverUrl = new URL(process.env.DATABASE_URL!);
const upgradeUrl = Object.assign(new URL(serverUrl), { pathname: `/${database}` }).toString();
const withoutSchema = (url: string | URL) => Object.assign(new URL(url), { search: '' }).toString();

let app: INestApplication | undefined;
let prisma: PrismaClient;
let client: ApiClient;
let deployed: string;
const ids = {
  admin: newId(),
  stockist: newId(),
  grocery: newId(),
  bakery: newId(),
  rice: newId(),
  beans: newId(),
  bread: newId(),
  trashed: newId(),
  pendingRequest: newId(),
  receivedRequest: newId(),
};

function deploy(schemaDir: string) {
  return execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy', '--schema', join(schemaDir, 'schema.prisma')], {
    env: { ...process.env, DATABASE_URL: upgradeUrl, PRISMA_HIDE_UPDATE_MESSAGE: '1', CHECKPOINT_DISABLE: '1' },
    stdio: 'pipe',
  }).toString();
}

async function onServer(sql: string) {
  const admin = new pg.Client({ connectionString: withoutSchema(serverUrl) });
  await admin.connect();
  try {
    await admin.query(sql);
  } finally {
    await admin.end();
  }
}

/** Dados de uma loja na 1.3.1 (só estoque: o caixa veio depois), gravados no formato daquela versão. */
async function seedStore131() {
  const db = new pg.Client({ connectionString: withoutSchema(upgradeUrl) });
  await db.connect();
  try {
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);
    const passwordHash = await hashSecret(PASSWORD);
    const pinHash = await hashSecret(PIN);
    for (const [id, name, username, role] of [
      [ids.admin, 'Dona da loja', 'dona', 'ADMIN'],
      [ids.stockist, 'Estoquista', 'estoque', 'STOCKIST'],
    ]) {
      await db.query(
        `INSERT INTO users (id, name, username, email, "passwordHash", "pinHash", role, "mustChangePassword", "termsVersion", "termsAcceptedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, false, '2026-10-16', $8, $8, $8)`,
        [id, name, username, `${username}@loja.com.br`, passwordHash, pinHash, role, day(-40)],
      );
    }
    await db.query(`INSERT INTO categories (id, name, "createdAt") VALUES ($1, 'Mercearia', $3), ($2, 'Padaria', $3)`, [ids.grocery, ids.bakery, day(-40)]);
    const product = (id: string, name: string, sku: string, category: string, unit: string, stock: number, deletedAt: Date | null = null) =>
      db.query(
        `INSERT INTO products (id, name, sku, "categoryId", unit, "avgDailyConsumption", "maxDailyConsumption", "leadTimeDays",
                               "minimumStock", "safetyStock", "reorderPoint", "currentStock", "deletedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, 1, 2, 3, 3, 3, 6, $6, $7, $8, $8)`,
        [id, name, sku, category, unit, stock, deletedAt, day(-39)],
      );
    await product(ids.rice, 'Arroz 5 kg', 'ARZ5', ids.grocery, 'UN', 25);
    await product(ids.beans, 'Feijão 1 kg', 'FEJ1', ids.grocery, 'UN', 2);
    await product(ids.bread, 'Pão francês', 'PAO', ids.bakery, 'KG', 5.5);
    await product(ids.trashed, 'Produto na lixeira', 'LIXO1', ids.grocery, 'UN', 0, day(-3));
    const movement = (productId: string, type: string, quantity: number, balanceAfter: number, offset: number) =>
      db.query(
        `INSERT INTO stock_movements (id, "productId", type, quantity, "balanceAfter", source, "userId", "occurredAt", "createdAt")
         VALUES ($1, $2, $3, $4, $5, 'APP', $6, $7, $7)`,
        [newId(), productId, type, quantity, balanceAfter, ids.stockist, day(offset)],
      );
    await movement(ids.rice, 'IN_ADJUSTMENT', 30, 30, -30);
    await movement(ids.rice, 'OUT_SALE', 4, 26, -20);
    await movement(ids.rice, 'OUT_LOSS', 1, 25, -10);
    await movement(ids.beans, 'IN_ADJUSTMENT', 10, 10, -30);
    await movement(ids.beans, 'OUT_SALE', 8, 2, -5);
    await movement(ids.bread, 'IN_ADJUSTMENT', 5.5, 5.5, -1);
    await db.query(
      `INSERT INTO purchase_requests (id, "productId", status, "suggestedQuantity", "stockAtRequest", "reorderPoint", "createdById", "closedAt", "createdAt", "updatedAt")
       VALUES ($1, $2, 'PENDING', 20, 2, 6, NULL, NULL, $4, $4), ($3, $5, 'RECEIVED', 15, 5, 6, $6, $7, $8, $7)`,
      [ids.pendingRequest, ids.beans, ids.receivedRequest, day(-5), ids.rice, ids.admin, day(-25), day(-28)],
    );
    const settings = { trashRetentionDays: 30, orderCoverageDays: 12, allowNegativeStock: false, pinRequired: { productWrite: true, productDelete: true, stockIn: false, stockOut: true } };
    await db.query(`INSERT INTO settings (key, value, "updatedAt") VALUES ('system', $1, $2)`, [JSON.stringify(settings), day(-15)]);
    for (const [action, entity, entityId] of [
      ['auth.login', 'user', ids.admin],
      ['product.create', 'product', ids.rice],
      ['stock.movement', 'stock-movement', null],
    ]) {
      await db.query(`INSERT INTO audit_logs (id, "userId", action, entity, "entityId", ip, "createdAt") VALUES ($1, $2, $3, $4, $5, '192.168.0.10', $6)`, [
        newId(),
        ids.admin,
        action,
        entity,
        entityId,
        day(-12),
      ]);
    }
  } finally {
    await db.end();
  }
}

beforeAll(async () => {
  await onServer(`DROP DATABASE IF EXISTS "${database}"`);
  await onServer(`CREATE DATABASE "${database}"`);

  // 1. A loja na 1.3.1: só as migrations daquela versão, e os dados dela.
  const v131 = join(work, 'v131');
  for (const name of [...V131_MIGRATIONS, 'migration_lock.toml']) {
    cpSync(join(migrationsDir, name), join(v131, 'migrations', name), { recursive: true });
  }
  cpSync(resolve(process.cwd(), 'prisma/schema.prisma'), join(v131, 'schema.prisma'));
  deploy(v131);
  await seedStore131();

  // 2. O instalador novo: o app aplica as migrations que faltam ao abrir.
  deployed = deploy(resolve(process.cwd(), 'prisma'));

  // 3. Sobe a API sobre o banco atualizado (com âncora da auditoria própria, como um computador da loja).
  process.env.DATABASE_URL = upgradeUrl;
  process.env.AUDIT_ANCHOR_FILE = join(work, 'audit-anchor.json');
  prisma = new PrismaClient({ datasources: { db: { url: upgradeUrl } } });
  const { createApp } = await import('../../src/app.setup');
  app = await createApp({ logger: process.env.TEST_API_LOG ? ['error', 'warn'] : false });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };
  client = new ApiClient(`http://127.0.0.1:${port}/api`);
}, 180_000);

afterAll(async () => {
  await app?.close();
  await prisma?.$disconnect();
  await onServer(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined);
  rmSync(work, { recursive: true, force: true });
});

describe('atualização de uma loja na 1.3.1', () => {
  it('aplica todas as migrations que faltam, inclusive as do caixa (com data anterior à última da 1.3.1)', async () => {
    const expected = readdirSync(migrationsDir).filter((name) => statSync(join(migrationsDir, name)).isDirectory());
    const applied = await prisma.$queryRaw<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }[]>`
      SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name`;
    expect(applied.map((m) => m.migration_name)).toEqual([...expected].sort());
    expect(applied.filter((m) => !m.finished_at || m.rolled_back_at)).toEqual([]);
    expect(deployed).toContain('20261015120000_pdv_nao_fiscal');
  });

  it('quem já usava entra com a mesma senha e aceita o termo novo', async () => {
    const login = await client.login('dona', PASSWORD);
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const blocked = await client.get('/products');
    expect(blocked.body.code).toBe('TERMS_ACCEPTANCE_REQUIRED');
    expect((await client.post('/auth/accept-terms', { version: TERMS_VERSION })).status).toBe(200);
    expect((await client.get('/products')).status).toBe(200);
  });

  it('estoque, lixeira, solicitações, configurações e auditoria continuam como estavam', async () => {
    const products = await prisma.product.findMany({ orderBy: { sku: 'asc' } });
    expect(products.map((p) => [p.sku, Number(p.currentStock), p.deletedAt !== null, p.isKit])).toEqual([
      ['ARZ5', 25, false, false],
      ['FEJ1', 2, false, false],
      ['LIXO1', 0, true, false],
      ['PAO', 5.5, false, false],
    ]);
    const listed = (await client.get('/products?pageSize=50')).body.items.map((p: { sku: string }) => p.sku).sort();
    expect(listed).toEqual(['ARZ5', 'FEJ1', 'PAO']);
    // Na lixeira, com o prazo de 30 dias da loja (não os 15 de fábrica).
    const trash = (await client.get('/trash')).body as { sku: string; purgeAt: string }[];
    expect(trash.map((p) => p.sku)).toEqual(['LIXO1']);
    expect(new Date(trash[0].purgeAt).getTime()).toBeGreaterThan(Date.now() + 20 * 86_400_000);

    // Colunas novas reconstruídas como a migration manda: nada recebido no pedido em aberto; perda sem custo (a 1.3.1 não tinha custo).
    const pending = await prisma.purchaseRequest.findUniqueOrThrow({ where: { id: ids.pendingRequest } });
    expect([pending.status, Number(pending.receivedQuantity)]).toEqual(['PENDING', 0]);
    const loss = await prisma.stockMovement.findFirstOrThrow({ where: { type: 'OUT_LOSS' } });
    expect(Number(loss.unitCost)).toBe(0);
    expect(await prisma.stockMovement.count()).toBe(6);

    const settings = (await client.get('/settings')).body;
    expect(settings).toMatchObject({ trashRetentionDays: 30, orderCoverageDays: 12, pinRequired: { stockIn: false, stockOut: true } });
    expect(settings.pos).toBeDefined(); // as novas têm o padrão

    const methods = (await client.get('/payment-methods')).body as { code: string | null }[];
    expect(methods.map((m) => m.code)).toEqual(expect.arrayContaining(['CASH', 'PIX', 'CREDIT_CARD', 'DEBIT_CARD']));

    const integrity = await client.get('/audit/integrity');
    expect(integrity.body, JSON.stringify(integrity.body)).toMatchObject({ ok: true, problemCount: 0 });
  });

  it('o caixa funciona sobre os dados da 1.3.1: preço, abertura, venda e fechamento', async () => {
    const pin = { headers: { 'x-operation-pin': PIN } };
    expect((await client.request('PATCH', `/products/${ids.rice}`, { salePrice: 32.9 }, pin)).status).toBe(200);
    const opened = await client.post('/cash/open', { terminal: 'CAIXA-1', openingAmount: 100 });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const cash = ((await client.get('/payment-methods')).body as { id: string; code: string | null }[]).find((m) => m.code === 'CASH')!;
    const sale = await client.post('/sales', {
      id: newId(),
      sessionId: opened.body.id,
      occurredAt: new Date().toISOString(),
      items: [{ productId: ids.rice, quantity: 2, unitPrice: 32.9 }],
      payments: [{ methodId: cash.id, amount: 70 }],
    });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    expect(sale.body.sale.change).toBe(4.2);
    expect(Number((await prisma.product.findUniqueOrThrow({ where: { id: ids.rice } })).currentStock)).toBe(23);
    const closed = await client.post(`/cash/${opened.body.id}/close`, { countedCash: 165.8 });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body).toMatchObject({ expectedCash: 165.8, difference: 0 });

    const integrity = await client.get('/audit/integrity');
    expect(integrity.body, JSON.stringify(integrity.body)).toMatchObject({ ok: true, problemCount: 0 });
  });
});
