import type { INestApplication } from '@nestjs/common';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PASSWORD, ADMIN_PIN, ApiClient, adminClient, newId, resetDatabase, seedProduct, startApp, TestContext } from './helpers';

/**
 * Backup e restauração de ponta a ponta, com o mesmo código do aplicativo desktop: o dia em que
 * a loja perde o computador e instala o sistema num novo. Backup que nunca foi restaurado não é garantia.
 */
interface BackupService {
  backup(dir: string, recoveryKey: string): Promise<string>;
  verifiedBackup(dir: string, recoveryKey: string, fileName: string): Promise<{ file: string; tables: number; rows: number }>;
  pendingMigrations(migrationsDir: string): Promise<string[]>;
  restore(file: string, recoveryKey: string): Promise<string>;
}

// Endereço montado em tempo de execução: o módulo é JavaScript do desktop (sem tipos).
const load = (name: string) => import(/* @vite-ignore */ new URL(`../../../desktop/src/${name}`, import.meta.url).href);

let ctx: TestContext;
let service: BackupService;
let generateRecoveryKey: () => string;
let BackupKeyError: new (...args: unknown[]) => Error;
let BackupTamperedError: new (...args: unknown[]) => Error;
// Módulos JavaScript do desktop (sem tipos), carregados no beforeAll.
let backupModule: any;
let cryptoModule: any;
/** Backup feito no primeiro teste (o segundo o regrava no formato de uma versão anterior). */
let saved: { file: string; key: string; before: Record<string, string[]> } | undefined;
const dir = mkdtempSync(join(tmpdir(), 'sualojaaqui-test-backup-'));
const apps: INestApplication[] = [];

/** Todas as tabelas, linha a linha, como texto exato do banco (datas, decimais e JSON sem conversão). */
async function snapshot() {
  const tables = await ctx.prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY tablename`;
  const result: Record<string, string[]> = {};
  for (const { tablename } of tables) {
    const rows = await ctx.prisma.$queryRawUnsafe<{ j: string }[]>(`SELECT row_to_json(t)::text AS j FROM "${tablename}" t`);
    result[tablename] = rows.map((r) => r.j).sort();
  }
  return result;
}

/** Sobe a API sobre o banco como ele está (sem limpar), como o aplicativo faz depois de restaurar. */
async function bootApi() {
  const { createApp } = await import('../../src/app.setup');
  const app = await createApp({ logger: false });
  await app.listen(0, '127.0.0.1');
  apps.push(app);
  const { port } = app.getHttpServer().address() as { port: number };
  return `http://127.0.0.1:${port}/api`;
}

async function sell(client: ApiClient, sessionId: string, cashId: string, productId: string, quantity: number) {
  const total = quantity * 10;
  const response = await client.post('/sales', {
    id: newId(),
    sessionId,
    occurredAt: new Date().toISOString(),
    items: [{ productId, quantity, unitPrice: 10 }],
    payments: [{ methodId: cashId, amount: total }],
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.sale as { number: number };
}

beforeAll(async () => {
  ctx = await startApp();
  const url = new URL(process.env.DATABASE_URL!);
  url.search = ''; // o "?schema=public" é do Prisma; o driver pg não o entende
  backupModule = await load('backup.mjs');
  const crypto = (cryptoModule = await load('backup-crypto.mjs'));
  service = backupModule.createBackupService({ connection: { connectionString: url.toString() }, log: () => {} });
  generateRecoveryKey = crypto.generateRecoveryKey;
  BackupKeyError = crypto.BackupKeyError;
  BackupTamperedError = crypto.BackupTamperedError;
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await ctx?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('backup e restauração', () => {
  it('restaura tudo num computador novo e o sistema continua funcionando', async () => {
    // 1. Loja em uso: vendas, nota de entrada lançada, configurações alteradas.
    const admin = await adminClient(ctx.baseUrl);
    const product = await seedProduct(ctx.prisma, { name: 'Café 500 g', sku: 'CAF500', salePrice: 10, stock: 40 });
    const methods = (await admin.get('/payment-methods')).body as { id: string; code: string | null }[];
    const cashId = methods.find((m) => m.code === 'CASH')!.id;
    const opened = await admin.post('/cash/open', { terminal: 'CX-BACKUP', openingAmount: 50 });
    expect(opened.status).toBe(201);
    await sell(admin, opened.body.id, cashId, product.id, 2);
    const lastSale = await sell(admin, opened.body.id, cashId, product.id, 3);
    // Pedido de 20 com entrega parcial de 10 e uma perda de estoque (histórico que a restauração tem de manter).
    const request = await admin.post('/purchase-requests', { productId: product.id, quantity: 20 });
    expect(request.status, JSON.stringify(request.body)).toBe(201);
    const loss = await admin.request('POST', '/stock/exits', { productId: product.id, type: 'OUT_LOSS', quantity: 1 }, { headers: { 'x-operation-pin': ADMIN_PIN } });
    expect(loss.status, JSON.stringify(loss.body)).toBe(201);
    const draft = await admin.post('/purchase-invoices', { items: [{ productId: product.id, quantity: 10, unitCost: 4, description: 'Café' }] });
    expect((await admin.post(`/purchase-invoices/${draft.body.id}/finalize`)).status).toBe(200);
    expect((await admin.patch('/settings', { orderCoverageDays: 12 })).status).toBe(200);
    // Kit (com o histórico de composições que a venda offline confere).
    const kit = await admin.request(
      'POST',
      '/products',
      { name: 'Kit café', sku: 'KITCAF', categoryId: product.categoryId, unit: 'UN', salePrice: 25, isKit: true, components: [{ productId: product.id, quantity: 2 }] },
      { headers: { 'x-operation-pin': ADMIN_PIN } },
    );
    expect(kit.status, JSON.stringify(kit.body)).toBe(201);
    // Volume que obriga a restauração a dividir a carga em vários lotes de INSERT.
    await ctx.prisma.product.createMany({
      data: Array.from({ length: 2500 }, (_, i) => ({
        name: `Produto em volume ${i}`,
        sku: `VOL${i}`,
        categoryId: product.categoryId,
        unit: product.unit,
        avgDailyConsumption: product.avgDailyConsumption,
        maxDailyConsumption: product.maxDailyConsumption,
        leadTimeDays: product.leadTimeDays,
        minimumStock: product.minimumStock,
        safetyStock: product.safetyStock,
        reorderPoint: product.reorderPoint,
        salePrice: 1 + (i % 50),
        costPrice: 0.5,
        currentStock: i % 7,
      })),
    });

    // 2. Backup criptografado (o arquivo que vai para o Google Drive).
    const key = generateRecoveryKey();
    const file = await service.backup(dir, key);
    const before = await snapshot();
    expect(before.sales).toHaveLength(2);
    saved = { file, key, before };

    // 3. Computador novo: banco vazio (só as migrations) e sem a âncora da auditoria do computador antigo.
    await ctx.app.close();
    await resetDatabase(ctx.prisma);
    // Banco recém-criado: as numerações automáticas (vendas, notas, turnos) começam do 1.
    const sequences = await ctx.prisma.$queryRaw<{ name: string }[]>`
      SELECT quote_ident(schemaname) || '.' || quote_ident(sequencename) AS name FROM pg_sequences WHERE schemaname = 'public'`;
    for (const { name } of sequences) await ctx.prisma.$executeRawUnsafe(`ALTER SEQUENCE ${name} RESTART WITH 1`);
    rmSync(process.env.AUDIT_ANCHOR_FILE!, { force: true });

    // Arquivo alterado no Drive (1 byte) ou chave errada: recusado, e o banco continua intacto.
    const tampered = join(dir, 'alterado.vlbak');
    const bytes = readFileSync(file);
    bytes[bytes.length - 10] ^= 0xff;
    writeFileSync(tampered, bytes);
    await expect(service.restore(tampered, key)).rejects.toBeInstanceOf(BackupTamperedError);
    await expect(service.restore(file, generateRecoveryKey())).rejects.toBeInstanceOf(BackupKeyError);
    expect(await ctx.prisma.product.count()).toBe(0);

    // 4. Restaura: cada linha de cada tabela volta exatamente igual.
    const started = performance.now();
    await service.restore(file, key);
    console.log(`restauração de ${before.products.length} produtos: ${Math.round(performance.now() - started)} ms`);
    expect(await snapshot()).toEqual(before);

    // 5. O sistema sobe sobre os dados restaurados e continua de onde parou.
    const baseUrl = await bootApi();
    const client = new ApiClient(baseUrl);
    expect((await client.login('admin', ADMIN_PASSWORD)).status).toBe(200);
    const settings = (await client.get('/settings')).body;
    expect(settings.orderCoverageDays).toBe(12);

    const reopened = await client.post('/cash/open', { terminal: 'CX-NOVO', openingAmount: 20 });
    const sessionId = reopened.status === 201 ? reopened.body.id : opened.body.id;
    const next = await sell(client, sessionId, cashId, product.id, 1);
    expect(next.number).toBe(lastSale.number + 1); // a numeração continua, sem repetir número de venda

    const nextDraft = await client.post('/purchase-invoices', { items: [{ productId: product.id, quantity: 1, unitCost: 4, description: 'Café' }] });
    expect(nextDraft.status, JSON.stringify(nextDraft.body)).toBe(201);
    expect(nextDraft.body.number).toBeGreaterThan(draft.body.number);
    expect((await client.post(`/purchase-invoices/${nextDraft.body.id}/finalize`)).status).toBe(200);

    const stock = Number((await ctx.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock);
    expect(stock).toBe(40 - 2 - 3 - 1 + 10 - 1 + 1); // vendas, perda, nota, venda nova, nota nova

    // A cadeia da auditoria restaurada continua íntegra, com os registros novos encadeados nela.
    const integrity = await client.get('/audit/integrity');
    expect(integrity.body, JSON.stringify(integrity.body)).toMatchObject({ ok: true, problemCount: 0 });
  });

  it('backup de uma versão anterior (sem as colunas e tabelas novas) volta com o histórico reconstruído', async () => {
    expect(saved, 'depende do backup do teste anterior').toBeDefined();
    const { file, key, before } = saved!;
    // O mesmo backup, como uma versão anterior o gravaria: sem as colunas e tabelas criadas depois.
    const payload = backupModule.readBackup(file, key) as { tables: Record<string, Record<string, unknown>[]> };
    const dropped: Record<string, string[]> = {
      purchase_requests: ['receivedQuantity'],
      sale_payments: ['feePercent', 'settlementDays'],
      customer_receipts: ['feePercent', 'settlementDays'],
      stock_movements: ['unitCost'],
    };
    for (const [table, columns] of Object.entries(dropped)) {
      for (const row of payload.tables[table] ?? []) for (const column of columns) delete row[column];
    }
    expect(payload.tables.kit_composition_versions).toHaveLength(1);
    delete payload.tables.kit_composition_versions;
    delete payload.tables.discarded_operations;
    const oldFile = join(dir, 'versao-anterior.vlbak');
    writeFileSync(oldFile, cryptoModule.encryptBackup(gzipSync(JSON.stringify(payload)), key));

    await service.restore(oldFile, key);

    // Entrega parcial (10 de 20), taxa e prazo de cada pagamento e custo da perda: iguais ao original.
    const request = await ctx.prisma.purchaseRequest.findFirstOrThrow({ where: { product: { sku: 'CAF500' } } });
    expect(Number(request.receivedQuantity)).toBe(10);
    expect(await ctx.prisma.salePayment.count({ where: { feePercent: null } })).toBe(0);
    expect(await ctx.prisma.stockMovement.count({ where: { type: 'OUT_LOSS', unitCost: null } })).toBe(0);
    // O custo de uma perda antiga não existe no arquivo de uma versão anterior: como na migration que atualiza
    // a loja, vale o custo do produto na restauração (aqui a perda foi a 5,00 e a nota depois mudou o custo médio).
    const product = await ctx.prisma.product.findUniqueOrThrow({ where: { sku: 'CAF500' } });
    const lossCosts = await ctx.prisma.stockMovement.findMany({ where: { type: 'OUT_LOSS' }, select: { unitCost: true } });
    expect(lossCosts.map((m) => Number(m.unitCost))).toEqual([Number(product.costPrice)]);
    // Composição do kit: a atual, valendo desde o cadastro dele (como na migration que criou o histórico).
    const kit = await ctx.prisma.product.findUniqueOrThrow({ where: { sku: 'KITCAF' } });
    const versions = await ctx.prisma.kitCompositionVersion.findMany({ select: { kitId: true, components: true, validFrom: true, validTo: true } });
    expect(versions).toEqual([{ kitId: kit.id, components: [{ productId: product.id, quantity: 2 }], validFrom: kit.createdAt, validTo: null }]);
    const withoutLossCost = (rows: string[]) => rows.map((row) => row.replace(/,"unitCost":[^,}]+/, '')).sort();
    before.stock_movements = withoutLossCost(before.stock_movements);
    const after = await snapshot();
    after.stock_movements = withoutLossCost(after.stock_movements);
    // O histórico do kit foi reconstruído (id e data novos), conferido acima.
    delete before.kit_composition_versions;
    delete after.kit_composition_versions;
    const differing = Object.keys(before).filter((table) => JSON.stringify(after[table]) !== JSON.stringify(before[table]));
    const detail = differing.map((table) => ({
      table,
      before: before[table].filter((row) => !after[table].includes(row)).slice(0, 2),
      after: after[table].filter((row) => !before[table].includes(row)).slice(0, 2),
    }));
    expect(differing, JSON.stringify(detail)).toEqual([]);
  });

  it('antes de atualizar o banco: backup conferido com o banco, e só quando há atualização a aplicar', async () => {
    const key = generateRecoveryKey();
    const target = join(dir, 'antes-de-atualizar');
    const result = await service.verifiedBackup(target, key, 'vl-estoque-antes-da-teste.vlbak');
    expect(result.file).toBe(join(target, 'vl-estoque-antes-da-teste.vlbak'));
    expect(result.tables).toBeGreaterThan(10);
    expect(result.rows).toBeGreaterThan(0);
    // O arquivo abre com a chave da loja e traz todas as tabelas; com outra chave, não abre.
    const payload = backupModule.readBackup(result.file, key);
    expect(Object.keys(payload.tables)).toHaveLength(result.tables);
    expect(() => backupModule.readBackup(result.file, generateRecoveryKey())).toThrow();
    // Ficam os últimos 5 (um por atualização).
    for (let i = 0; i < 6; i++) await service.verifiedBackup(target, key, `vl-estoque-antes-da-teste-${i}.vlbak`);
    expect(readdirSync(target).filter((name) => name.endsWith('.vlbak'))).toHaveLength(5);

    // Banco de teste com todas as migrations: nada a atualizar (e o app não faz backup de atualização).
    const migrationsDir = resolve(process.cwd(), 'prisma/migrations');
    expect(await service.pendingMigrations(migrationsDir)).toEqual([]);
    // Versão nova com uma migration a mais: ela aparece como pendente.
    const newer = mkdtempSync(join(tmpdir(), 'sualojaaqui-test-migrations-'));
    try {
      cpSync(migrationsDir, newer, { recursive: true });
      mkdirSync(join(newer, '20991231000000_versao_futura'));
      expect(await service.pendingMigrations(newer)).toEqual(['20991231000000_versao_futura']);
    } finally {
      rmSync(newer, { recursive: true, force: true });
    }
  });

  it('backup de uma versão sem caixa (1.3.x): as formas de pagamento e as categorias de despesa de fábrica voltam', async () => {
    const key = generateRecoveryKey();
    const file = await service.backup(join(dir, 'sem-caixa'), key);
    const payload = backupModule.readBackup(file, key);
    // A 1.3.x não tinha formas de pagamento nem contas a pagar: o arquivo não traz essas tabelas.
    delete payload.tables.payment_methods;
    delete payload.tables.expense_categories;
    for (const table of ['sales', 'sale_items', 'sale_payments', 'payables', 'customer_receipts', 'receivables', 'store_credits', 'sale_returns', 'sale_return_items', 'cash_movements', 'cash_sessions', 'receipt_allocations', 'store_credit_entries']) {
      payload.tables[table] = [];
    }
    const oldFile = join(dir, 'versao-sem-caixa.vlbak');
    writeFileSync(oldFile, cryptoModule.encryptBackup(gzipSync(JSON.stringify(payload)), key));

    await service.restore(oldFile, key);

    const methods = await ctx.prisma.paymentMethod.findMany({ orderBy: { position: 'asc' }, select: { code: true, kind: true, active: true, allowsChange: true, requiresCustomer: true } });
    expect(methods.map((m) => m.code)).toEqual(['CASH', 'PIX', 'CREDIT_CARD', 'DEBIT_CARD', 'MEAL_VOUCHER', 'FOOD_VOUCHER', 'STORE_CREDIT', 'ON_ACCOUNT', 'CHECK', 'OTHER']);
    expect(methods.find((m) => m.code === 'CASH')).toMatchObject({ kind: 'CASH', active: true, allowsChange: true });
    expect(methods.find((m) => m.code === 'ON_ACCOUNT')).toMatchObject({ kind: 'ON_ACCOUNT', requiresCustomer: true });
    const categories = await ctx.prisma.expenseCategory.findMany({ select: { code: true, name: true } });
    expect(categories).toHaveLength(9);
    expect(categories).toContainEqual({ code: 'MERCHANDISE', name: 'Compra de mercadorias' });
  });
});
