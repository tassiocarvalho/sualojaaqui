import type { INestApplication } from '@nestjs/common';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PASSWORD, ApiClient, adminClient, newId, resetDatabase, seedProduct, startApp, TestContext } from './helpers';

/**
 * Backup e restauração de ponta a ponta, com o mesmo código do aplicativo desktop: o dia em que
 * a loja perde o computador e instala o sistema num novo. Backup que nunca foi restaurado não é garantia.
 */
interface BackupService {
  backup(dir: string, recoveryKey: string): Promise<string>;
  restore(file: string, recoveryKey: string): Promise<string>;
}

// Endereço montado em tempo de execução: o módulo é JavaScript do desktop (sem tipos).
const load = (name: string) => import(/* @vite-ignore */ new URL(`../../../desktop/src/${name}`, import.meta.url).href);

let ctx: TestContext;
let service: BackupService;
let generateRecoveryKey: () => string;
let BackupKeyError: new (...args: unknown[]) => Error;
let BackupTamperedError: new (...args: unknown[]) => Error;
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
  const backupModule = await load('backup.mjs');
  const crypto = await load('backup-crypto.mjs');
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
    const draft = await admin.post('/purchase-invoices', { items: [{ productId: product.id, quantity: 10, unitCost: 4, description: 'Café' }] });
    expect((await admin.post(`/purchase-invoices/${draft.body.id}/finalize`)).status).toBe(200);
    expect((await admin.patch('/settings', { orderCoverageDays: 12 })).status).toBe(200);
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
    expect(stock).toBe(40 - 2 - 3 + 10 - 1 + 1);

    // A cadeia da auditoria restaurada continua íntegra, com os registros novos encadeados nela.
    const integrity = await client.get('/audit/integrity');
    expect(integrity.body, JSON.stringify(integrity.body)).toMatchObject({ ok: true, problemCount: 0 });
  });
});
