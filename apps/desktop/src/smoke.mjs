/**
 * Verificação do aplicativo instalado, sem janela nem perguntas (homologação do instalador no CI e suporte):
 *
 *   "V&L Estoque.exe" --smoke-test --smoke-report=C:\caminho\relatorio.json
 *
 * Faz o mesmo que uma abertura normal: liga o banco, faz o backup conferido se houver atualização do
 * banco a aplicar, aplica as atualizações e sobe a API. Depois confere que a API responde e grava um
 * relatório com o que o banco tem, para comparar uma loja antes e depois da atualização. Sai com código
 * 0 (tudo certo) ou 1 (o motivo vai no relatório e no log). Não pergunta nada: numa instalação nova,
 * a pergunta "restaurar o backup?" continua pendente para a próxima abertura normal.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import pg from 'pg';

/**
 * --smoke-test: verificação sem janela. --smoke-report=<arquivo>: onde gravar o relatório.
 * --smoke-restore=<arquivo>: restaura esse backup (com a chave desta instalação) antes de subir a API,
 * como o suporte faz para voltar a loja ao estado de antes de uma atualização.
 */
export function smokeOptions(argv) {
  const value = (name) => {
    const arg = argv.find((a) => a.startsWith(`${name}=`));
    return arg ? arg.slice(name.length + 1) : null;
  };
  const options = { enabled: argv.includes('--smoke-test'), report: value('--smoke-report') };
  const restore = value('--smoke-restore');
  return restore ? { ...options, restore } : options;
}

/** O que o relatório mostra do banco: o bastante para conferir que nada se perdeu na atualização. */
export async function smokeData(connection) {
  const client = new pg.Client(connection);
  await client.connect();
  try {
    const rows = async (sql) => (await client.query(sql)).rows;
    const count = async (table) => (await rows(`SELECT count(*)::int AS n FROM ${pg.escapeIdentifier(table)}`))[0].n;
    const migrations = await rows(
      'SELECT migration_name, finished_at IS NOT NULL AND rolled_back_at IS NULL AS done FROM _prisma_migrations ORDER BY migration_name',
    );
    return {
      migrations: { applied: migrations.filter((m) => m.done).length, unfinished: migrations.filter((m) => !m.done).map((m) => m.migration_name) },
      users: (await rows('SELECT username FROM users ORDER BY username')).map((r) => r.username),
      products: (await rows('SELECT sku, "currentStock"::text AS stock, "deletedAt" IS NOT NULL AS trashed FROM products ORDER BY sku')).map((r) => [
        r.sku,
        Number(r.stock),
        r.trashed,
      ]),
      stockMovements: await count('stock_movements'),
      purchaseRequests: await count('purchase_requests'),
      sales: await count('sales'),
      paymentMethods: (await rows('SELECT code FROM payment_methods WHERE code IS NOT NULL ORDER BY code')).map((r) => r.code),
    };
  } finally {
    await client.end();
  }
}

export function writeSmokeReport(file, report) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}
