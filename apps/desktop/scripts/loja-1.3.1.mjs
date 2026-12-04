/**
 * Monta, numa pasta de dados vazia, uma loja como o instalador 1.3.1 a deixava, para homologar a
 * atualização com o instalador novo (job "windows" do CI):
 *  - o mesmo PostgreSQL embutido, na mesma pasta e porta (pgdata, 5434, usuário e banco vl_estoque),
 *    ligado pelo mesmo código (src/database.mjs, igual desde a 1.3.1);
 *  - o config.json daquela versão: segredos abertos no arquivo e sem chave de recuperação;
 *  - só as migrations da 1.3.1 e os dados do dia a dia (os mesmos do teste test/integration/atualizacao-1.3.1).
 * Grava também o que o app atualizado precisa encontrar (conferido por verificar-atualizacao.mjs).
 *
 *   node apps/desktop/scripts/loja-1.3.1.mjs --data-root <pasta VLEstoque> --expected <arquivo.json>
 *
 * Recusa uma pasta que já tem dados: nunca mexe numa loja de verdade.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { createDatabase } from '../src/database.mjs';

const { values } = parseArgs({ options: { 'data-root': { type: 'string' }, expected: { type: 'string' } } });
if (!values['data-root'] || !values.expected) {
  console.error('Uso: node loja-1.3.1.mjs --data-root <pasta VLEstoque> --expected <arquivo.json>');
  process.exit(2);
}
const dataRoot = resolve(values['data-root']);
if (existsSync(join(dataRoot, 'pgdata')) || existsSync(join(dataRoot, 'config.json'))) {
  console.error(`A pasta ${dataRoot} já tem dados de uma loja: escolha uma pasta vazia.`);
  process.exit(2);
}

const apiDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../api');
const requireFromApi = createRequire(join(apiDir, 'package.json'));
const { hash } = requireFromApi('@node-rs/argon2');
const prismaCli = requireFromApi.resolve('prisma/build/index.js');

/** Migrations do instalador 1.3.1 (commit 3859e65). */
const V131_MIGRATIONS = ['20261013180042_init', '20261016140000_lgpd_email_recovery'];
const DB_PORT = 5434;
const secret = (bytes) => randomBytes(bytes).toString('base64url');

// config.json da 1.3.1 (ver loadConfig daquela versão): os segredos ficavam abertos no arquivo.
const config = {
  dbPassword: secret(18),
  jwtSecret: secret(48),
  pdvApiKey: secret(32),
  adminPassword: `Adm-${secret(6)}`,
  firstAccessDone: true,
};
mkdirSync(join(dataRoot, 'logs'), { recursive: true });
writeFileSync(join(dataRoot, 'config.json'), JSON.stringify(config, null, 2), 'utf8');

const database = await createDatabase({
  dataDir: join(dataRoot, 'pgdata'),
  port: DB_PORT,
  user: 'vl_estoque',
  password: config.dbPassword,
  database: 'vl_estoque',
  logFile: join(dataRoot, 'logs', 'postgres.log'),
});
await database.start();

const work = mkdtempSync(join(tmpdir(), 'vl-loja-131-'));
try {
  // Só as migrations da 1.3.1, aplicadas pelo Prisma como o app daquela versão fazia ao abrir.
  for (const name of [...V131_MIGRATIONS, 'migration_lock.toml']) {
    cpSync(join(apiDir, 'prisma/migrations', name), join(work, 'migrations', name), { recursive: true });
  }
  cpSync(join(apiDir, 'prisma/schema.prisma'), join(work, 'schema.prisma'));
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy', '--schema', join(work, 'schema.prisma')], {
    env: {
      ...process.env,
      DATABASE_URL: `postgresql://vl_estoque:${encodeURIComponent(config.dbPassword)}@127.0.0.1:${DB_PORT}/vl_estoque?schema=public`,
      PRISMA_HIDE_UPDATE_MESSAGE: '1',
      CHECKPOINT_DISABLE: '1',
    },
    stdio: 'inherit',
  });

  const db = new pg.Client({ host: '127.0.0.1', port: DB_PORT, user: 'vl_estoque', password: config.dbPassword, database: 'vl_estoque' });
  await db.connect();
  try {
    await seed(db);
  } finally {
    await db.end();
  }
} finally {
  await database.stop();
  rmSync(work, { recursive: true, force: true });
}

const expected = {
  users: ['dona', 'estoque'],
  products: [
    ['ARZ5', 25, false],
    ['FEJ1', 2, false],
    ['LIXO1', 0, true],
    ['PAO', 5.5, false],
  ],
  stockMovements: 6,
  purchaseRequests: 2,
  sales: 0,
};
mkdirSync(dirname(resolve(values.expected)), { recursive: true });
writeFileSync(resolve(values.expected), `${JSON.stringify(expected, null, 2)}\n`, 'utf8');
console.log(`Loja 1.3.1 montada em ${dataRoot}`);

/** Dados de uma loja na 1.3.1 (só estoque: o caixa veio depois), no formato daquela versão. */
async function seed(db) {
  const day = (offset) => new Date(Date.now() + offset * 86_400_000);
  const ids = Object.fromEntries(['admin', 'stockist', 'grocery', 'bakery', 'rice', 'beans', 'bread', 'trashed'].map((k) => [k, randomUUID()]));
  const passwordHash = await hash('Senha-da-Loja-131');
  const pinHash = await hash('731731');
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
  const product = (id, name, sku, category, unit, stock, deletedAt = null) =>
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
  const movement = (productId, type, quantity, balanceAfter, offset) =>
    db.query(
      `INSERT INTO stock_movements (id, "productId", type, quantity, "balanceAfter", source, "userId", "occurredAt", "createdAt")
       VALUES ($1, $2, $3, $4, $5, 'APP', $6, $7, $7)`,
      [randomUUID(), productId, type, quantity, balanceAfter, ids.stockist, day(offset)],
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
    [randomUUID(), ids.beans, randomUUID(), day(-5), ids.rice, ids.admin, day(-25), day(-28)],
  );
  const settings = { trashRetentionDays: 30, orderCoverageDays: 12, allowNegativeStock: false, pinRequired: { productWrite: true, productDelete: true, stockIn: false, stockOut: true } };
  await db.query(`INSERT INTO settings (key, value, "updatedAt") VALUES ('system', $1, $2)`, [JSON.stringify(settings), day(-15)]);
  for (const [action, entity, entityId] of [
    ['auth.login', 'user', ids.admin],
    ['product.create', 'product', ids.rice],
    ['stock.movement', 'stock-movement', null],
  ]) {
    await db.query(`INSERT INTO audit_logs (id, "userId", action, entity, "entityId", ip, "createdAt") VALUES ($1, $2, $3, $4, $5, '192.168.0.10', $6)`, [
      randomUUID(),
      ids.admin,
      action,
      entity,
      entityId,
      day(-12),
    ]);
  }
}
