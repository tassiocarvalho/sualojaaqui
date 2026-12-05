/**
 * Backup do banco para uma pasta sincronizada com a nuvem (Google Drive para computador).
 *
 * Cada backup é um JSON compactado com todas as tabelas, criptografado e autenticado com a chave de
 * recuperação (ver backup-crypto.mjs): um arquivo por dia (sobrescrito ao longo do dia), mantendo os
 * últimos 30 dias. Quem tem acesso ao Drive não lê nem altera o conteúdo sem a chave.
 * A restauração insere os dados no esquema atual, então um backup de uma versão anterior do sistema
 * também pode ser restaurado numa versão mais nova. Backups antigos (sem proteção) ainda são lidos.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import pg from 'pg';
import { decryptBackup, encryptBackup, isEncryptedBackup } from './backup-crypto.mjs';

export const BACKUP_FOLDER_NAME = 'VL Estoque - Backups';
const FILE_PATTERN = /^vl-estoque-(\d{4}-\d{2}-\d{2})\.vlbak$/;
/** Formato anterior, sem criptografia: só lido na restauração e apagado depois do primeiro backup protegido. */
const LEGACY_PATTERN = /^vl-estoque-(\d{4}-\d{2}-\d{2})\.json\.gz$/;
/** Subpasta dos backups conferidos feitos antes de cada atualização do banco (fora da rotação diária). */
export const PRE_UPDATE_FOLDER = 'antes-de-atualizar';
const PRE_UPDATE_PATTERN = /^vl-estoque-antes-da-(.+)-\d{4}-\d{2}-\d{2}T[\d-]+Z\.vlbak$/;
const KEEP_DAYS = 30;
/** Backups conferidos de antes de cada atualização do banco: ficam os últimos. */
const KEEP_PRE_UPDATE = 5;
const FORMAT_VERSION = 1;
/** Parâmetros por INSERT em lote (o limite do PostgreSQL é 65.535). */
const MAX_PARAMS = 30_000;

/**
 * Colunas e tabelas criadas depois que um backup foi feito. O app aplica as migrations antes de restaurar,
 * então o banco já as tem, mas o arquivo antigo não traz os valores: ficariam no padrão (zero ou vazio),
 * que não é o histórico. Para cada uma, a mesma reconstrução que a migration fez nos dados existentes.
 * Com `column`, roda quando as linhas do backup não têm a coluna; sem, quando o backup não tem a tabela.
 * Cada migration que acrescenta coluna ou tabela com reconstrução deve acrescentar a sua aqui.
 */
const RESTORE_BACKFILLS = [
  // 20261130120000_recebimentos_e_historico_financeiro
  {
    table: 'purchase_requests',
    column: 'receivedQuantity',
    sql: `WITH delivered AS (
            SELECT r.id, SUM(ROUND(i.quantity * i.factor, 3)) AS quantity
            FROM "purchase_requests" r
            JOIN "purchase_invoice_items" i ON i."productId" = r."productId"
            JOIN "purchase_invoices" n ON n.id = i."invoiceId" AND n."finalizedAt" >= r."createdAt"
            WHERE r.status IN ('PENDING', 'ORDERED') AND n.status = 'FINALIZED'
            GROUP BY r.id
          )
          UPDATE "purchase_requests" r SET "receivedQuantity" = LEAST(r."suggestedQuantity", d.quantity)
          FROM delivered d WHERE r.id = d.id`,
  },
  {
    table: 'sale_payments',
    column: 'feePercent',
    sql: `UPDATE "sale_payments" p SET "feePercent" = m."feePercent", "settlementDays" = m."settlementDays"
          FROM "payment_methods" m WHERE m.id = p."paymentMethodId" AND p."feePercent" IS NULL`,
  },
  {
    table: 'customer_receipts',
    column: 'feePercent',
    sql: `UPDATE "customer_receipts" r SET "feePercent" = m."feePercent", "settlementDays" = m."settlementDays"
          FROM "payment_methods" m WHERE m.id = r."paymentMethodId" AND r."feePercent" IS NULL`,
  },
  {
    table: 'stock_movements',
    column: 'unitCost',
    sql: `UPDATE "stock_movements" m SET "unitCost" = p."costPrice"
          FROM "products" p WHERE p.id = m."productId" AND m.type = 'OUT_LOSS' AND m."unitCost" IS NULL`,
  },
  // 20261017120000_clientes_formas_pagamento e 20261018130100_formas_vale_fiado: as formas de fábrica (a
  // restauração apaga tudo antes de carregar; um backup de antes do caixa não as traz, e o caixa ficaria
  // sem como receber). Mesmas formas, posições e regras que as migrations deixam.
  {
    table: 'payment_methods',
    sql: `INSERT INTO "payment_methods" ("id", "code", "name", "kind", "active", "allowsChange", "requiresCustomer", "position", "updatedAt") VALUES
            (gen_random_uuid(), 'CASH',         'Dinheiro',             'CASH',         true,  true,  false, 1,  CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'PIX',          'PIX',                  'PIX',          true,  false, false, 2,  CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'CREDIT_CARD',  'Cartão de crédito',    'CREDIT_CARD',  true,  false, false, 3,  CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'DEBIT_CARD',   'Cartão de débito',     'DEBIT_CARD',   true,  false, false, 4,  CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'MEAL_VOUCHER', 'Vale-alimentação',     'VOUCHER',      true,  false, false, 5,  CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'FOOD_VOUCHER', 'Vale-refeição',        'VOUCHER',      true,  false, false, 6,  CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'STORE_CREDIT', 'Vale-troca / crédito', 'STORE_CREDIT', true,  false, false, 7,  CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'ON_ACCOUNT',   'Fiado / crediário',    'ON_ACCOUNT',   true,  false, true,  8,  CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'CHECK',        'Cheque',               'CHECK',        false, false, false, 9,  CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'OTHER',        'Outros',               'OTHER',        false, false, false, 10, CURRENT_TIMESTAMP)`,
  },
  // 20261018120000_compras_contas_a_pagar: as categorias de despesa de fábrica.
  {
    table: 'expense_categories',
    sql: `INSERT INTO "expense_categories" ("id", "code", "name") VALUES
            (gen_random_uuid(), 'MERCHANDISE', 'Compra de mercadorias'),
            (gen_random_uuid(), NULL, 'Aluguel'),
            (gen_random_uuid(), NULL, 'Energia elétrica'),
            (gen_random_uuid(), NULL, 'Água'),
            (gen_random_uuid(), NULL, 'Internet e telefone'),
            (gen_random_uuid(), NULL, 'Salários e encargos'),
            (gen_random_uuid(), NULL, 'Impostos e taxas'),
            (gen_random_uuid(), NULL, 'Manutenção'),
            (gen_random_uuid(), NULL, 'Outras despesas')`,
  },
  // 20261203120000_kit_versoes_e_descartes
  {
    table: 'kit_composition_versions',
    sql: `INSERT INTO "kit_composition_versions" ("id", "kitId", "components", "validFrom")
          SELECT gen_random_uuid(), p.id,
                 jsonb_agg(jsonb_build_object('productId', k."componentId", 'quantity', k.quantity) ORDER BY k."componentId"),
                 p."createdAt"
          FROM "products" p JOIN "kit_components" k ON k."kitId" = p.id
          WHERE p."isKit"
          GROUP BY p.id, p."createdAt"`,
  },
];

/** Procura a pasta do Google Drive para computador ("G:\Meu Drive", ou espelhada na pasta do usuário). */
export function findGoogleDrive() {
  const candidates = [];
  for (const letter of 'GHIJKLMNOPQRSTUVWXYZDEF') {
    candidates.push(`${letter}:\\Meu Drive`, `${letter}:\\My Drive`);
  }
  candidates.push(join(homedir(), 'Meu Drive'), join(homedir(), 'My Drive'), join(homedir(), 'Google Drive'));
  return candidates.find((path) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  });
}

/**
 * Backups da pasta, do mais recente para o mais antigo: os diários e, na subpasta antes-de-atualizar,
 * os conferidos de antes de cada atualização do banco (é por eles que o suporte volta a loja ao estado
 * de antes de uma atualização). `encrypted: false` = formato antigo, sem proteção.
 */
export function listBackups(dir) {
  if (!dir || !existsSync(dir)) return [];
  const files = (folder) => {
    try {
      return readdirSync(folder);
    } catch {
      return [];
    }
  };
  const date = (path) => statSync(path).mtime;
  const daily = files(dir)
    .filter((name) => FILE_PATTERN.test(name) || LEGACY_PATTERN.test(name))
    .map((name) => {
      const path = join(dir, name);
      const modifiedAt = date(path);
      return { path, name, encrypted: FILE_PATTERN.test(name), kind: 'daily', label: `Backup de ${modifiedAt.toLocaleString('pt-BR')}`, modifiedAt };
    });
  const preUpdateDir = join(dir, PRE_UPDATE_FOLDER);
  const preUpdate = files(preUpdateDir)
    .filter((name) => PRE_UPDATE_PATTERN.test(name))
    .map((name) => {
      const path = join(preUpdateDir, name);
      const modifiedAt = date(path);
      const version = PRE_UPDATE_PATTERN.exec(name)[1];
      return { path, name, encrypted: true, kind: 'pre-update', label: `Backup de antes da atualização para a ${version} (${modifiedAt.toLocaleString('pt-BR')})`, modifiedAt };
    });
  return [...daily, ...preUpdate].sort((a, b) => b.modifiedAt - a.modifiedAt);
}

/**
 * Lê o conteúdo de um backup. Protegido: exige a chave de recuperação e recusa arquivo alterado.
 * Formato antigo: lido como está (quem chama avisa o usuário antes).
 */
export function readBackup(file, recoveryKey) {
  const raw = readFileSync(file);
  const compressed = isEncryptedBackup(raw) ? decryptBackup(raw, recoveryKey) : raw;
  let payload;
  try {
    payload = JSON.parse(gunzipSync(compressed).toString('utf8'));
  } catch {
    throw new Error('Arquivo de backup ilegível');
  }
  if (payload?.app !== 'vl-estoque' || !payload.tables || typeof payload.tables !== 'object') {
    throw new Error('Arquivo não é um backup do V&L Estoque');
  }
  return payload;
}

/**
 * Backup de antes desta mesma atualização já feito numa abertura anterior que não terminou de atualizar
 * (a migration falhou no meio). O mais antigo que abre com a chave é o de antes de qualquer mudança: é ele
 * que vale, e não um novo, que já pegaria o banco meio atualizado. null se não houver.
 * "Mesma atualização": o que ainda falta aplicar (`pending`) já faltava quando o backup foi feito. Um
 * backup de antes de outra atualização com o mesmo número de versão (instalador corrigido com outra
 * atualização do banco), ou de uma versão que não anotava isso, tem dados mais antigos que os de agora:
 * não serve, e quem chama faz um novo.
 */
export function firstPreUpdateBackup(dir, version, recoveryKey, pending) {
  if (!dir || !existsSync(dir) || !pending?.length) return null;
  const prefix = `vl-estoque-antes-da-${version}-`;
  const names = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && PRE_UPDATE_PATTERN.test(name))
    .sort(); // o carimbo de data e hora no nome ordena do mais antigo para o mais novo
  for (const name of names) {
    const file = join(dir, name);
    try {
      const { tables, pendingMigrations } = readBackup(file, recoveryKey);
      const before = new Set(Array.isArray(pendingMigrations) ? pendingMigrations : []);
      if (!pending.every((migration) => before.has(migration))) continue; // backup de antes de outra atualização
      return { file, tables: Object.keys(tables).length, rows: Object.values(tables).reduce((sum, rows) => sum + rows.length, 0), reused: true };
    } catch {
      // arquivo que não abre (gravação interrompida, outra chave): procura o seguinte
    }
  }
  return null;
}

// Datas e horários lidos como o texto exato do banco: convertê-los para Date do JavaScript
// aplicaria o fuso local e deslocaria os horários na restauração.
const RAW_TYPES = new Set([pg.types.builtins.DATE, pg.types.builtins.TIMESTAMP, pg.types.builtins.TIMESTAMPTZ]);
const types = { getTypeParser: (oid, format) => (RAW_TYPES.has(oid) ? (value) => value : pg.types.getTypeParser(oid, format)) };

export function createBackupService({ connection, log }) {
  const withClient = async (fn) => {
    const client = new pg.Client({ ...connection, types });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  };

  /** Tabelas do sistema (sem a tabela interna de migrations do Prisma) e suas colunas. */
  async function describeTables(client) {
    const { rows } = await client.query(`
      SELECT table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
      ORDER BY table_name, ordinal_position`);
    const tables = new Map();
    for (const row of rows) {
      if (!tables.has(row.table_name)) tables.set(row.table_name, []);
      tables.get(row.table_name).push({ name: row.column_name, json: /^jsonb?$/.test(row.data_type) });
    }
    return tables;
  }

  /** Todas as tabelas, lidas num único instantâneo consistente do banco. */
  async function readAll() {
    return withClient(async (client) => {
      const tables = await describeTables(client);
      const result = {};
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      try {
        for (const table of tables.keys()) {
          result[table] = (await client.query(`SELECT * FROM ${pg.escapeIdentifier(table)}`)).rows;
        }
      } finally {
        await client.query('COMMIT');
      }
      return result;
    });
  }

  /** Grava num temporário e renomeia: o Drive nunca sincroniza um arquivo pela metade. */
  function writeBackupFile(target, data, recoveryKey, meta = {}) {
    const payload = { format: FORMAT_VERSION, app: 'vl-estoque', createdAt: new Date().toISOString(), ...meta, tables: data };
    writeFileSync(`${target}.tmp`, encryptBackup(gzipSync(JSON.stringify(payload)), recoveryKey));
    renameSync(`${target}.tmp`, target);
  }

  async function backup(dir, recoveryKey) {
    if (!recoveryKey) throw new Error('Backup sem chave de recuperação');
    const startedAt = Date.now();
    const data = await readAll();

    mkdirSync(dir, { recursive: true });
    const day = new Date().toLocaleDateString('sv-SE'); // AAAA-MM-DD no fuso local
    const target = join(dir, `vl-estoque-${day}.vlbak`);
    writeBackupFile(target, data, recoveryKey);

    // Os backups do formato antigo ficam legíveis por quem acessa o Drive: saem assim que existe um protegido.
    const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
    for (const old of listBackups(dir)) {
      if (!old.encrypted || old.modifiedAt.getTime() < cutoff) {
        try {
          unlinkSync(old.path);
          if (!old.encrypted) log(`Backup antigo sem proteção apagado: ${old.path}`);
        } catch (error) {
          log(`Não foi possível apagar ${old.path}: ${error}`);
        }
      }
    }
    const rows = Object.values(data).reduce((sum, list) => sum + list.length, 0);
    log(`Backup salvo em ${target} (${rows} registros, ${Date.now() - startedAt} ms)`);
    return target;
  }

  /**
   * Backup conferido, feito antes de atualizar o banco: grava, abre o arquivo de volta com a chave e
   * compara, tabela por tabela, o conteúdo com o que foi lido do banco. Se não conferir, o arquivo não
   * protege nada e quem chama não atualiza. Ficam os últimos KEEP_PRE_UPDATE nesta pasta. `meta` vai junto
   * no arquivo (ex.: as atualizações do banco que faltavam, para retomar só a mesma atualização).
   */
  async function verifiedBackup(dir, recoveryKey, fileName, meta = {}) {
    if (!recoveryKey) throw new Error('Backup sem chave de recuperação');
    const startedAt = Date.now();
    const data = await readAll();
    mkdirSync(dir, { recursive: true });
    const target = join(dir, fileName);
    writeBackupFile(target, data, recoveryKey, meta);

    const saved = readBackup(target, recoveryKey).tables;
    const tables = Object.keys(data);
    const differing = tables.filter((table) => JSON.stringify(saved[table]) !== JSON.stringify(data[table]));
    if (differing.length || Object.keys(saved).length !== tables.length) {
      throw new Error(`O backup gravado não confere com o banco (${differing.join(', ') || 'lista de tabelas'})`);
    }

    const older = readdirSync(dir)
      .filter((name) => name.endsWith('.vlbak') && name !== fileName)
      .map((name) => ({ path: join(dir, name), modifiedAt: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.modifiedAt - a.modifiedAt);
    for (const old of older.slice(KEEP_PRE_UPDATE - 1)) {
      try {
        unlinkSync(old.path);
      } catch (error) {
        log(`Não foi possível apagar ${old.path}: ${error}`);
      }
    }
    const rows = tables.reduce((sum, table) => sum + data[table].length, 0);
    log(`Backup conferido salvo em ${target} (${tables.length} tabelas, ${rows} registros, ${Date.now() - startedAt} ms)`);
    return { file: target, tables: tables.length, rows };
  }

  /**
   * Atualizações do banco (migrations) que esta versão traz e que o banco ainda não tem, incluindo uma
   * que falhou no meio numa tentativa anterior. Banco sem a tabela de migrations: todas.
   */
  async function pendingMigrations(migrationsDir) {
    const available = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    return withClient(async (client) => {
      const { rows: [{ present }] } = await client.query(`SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present`);
      if (!present) return available;
      const { rows } = await client.query('SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL');
      const applied = new Set(rows.map((row) => row.migration_name));
      return available.filter((name) => !applied.has(name));
    });
  }

  /** Insere as linhas em lotes (uma ida ao banco a cada várias centenas de linhas, não uma por linha). */
  async function insertRows(client, table, columns, rows) {
    let batch = [];
    let batchColumns = null;
    const flush = async () => {
      if (!batch.length) return;
      const width = batchColumns.length;
      const values = batch.flat();
      const tuples = batch.map((_, r) => `(${batchColumns.map((_, c) => `$${r * width + c + 1}`).join(', ')})`);
      await client.query(
        `INSERT INTO ${pg.escapeIdentifier(table)} (${batchColumns.map((c) => pg.escapeIdentifier(c.name)).join(', ')}) VALUES ${tuples.join(', ')}`,
        values,
      );
      batch = [];
    };
    for (const row of rows) {
      // Só as colunas que existem hoje; colunas novas ficam com o valor padrão.
      const present = columns.filter((c) => c.name in row);
      const sameShape = batchColumns && present.length === batchColumns.length && present.every((c, i) => c === batchColumns[i]);
      // O PostgreSQL aceita até 65.535 parâmetros por comando.
      if (!sameShape || (batch.length + 1) * present.length > MAX_PARAMS) {
        await flush();
        batchColumns = present;
      }
      batch.push(present.map((c) => (c.json && row[c.name] !== null ? JSON.stringify(row[c.name]) : row[c.name])));
    }
    await flush();
  }

  /**
   * Numeração automática (vendas, notas, turnos...) logo depois do maior número restaurado. Sem isso,
   * num computador novo a sequência começa do 1 e a primeira venda depois da restauração repete um número.
   */
  async function resetSequences(client) {
    const { rows } = await client.query(`
      SELECT table_name, column_name, pg_get_serial_sequence(quote_ident(table_name), column_name) AS sequence
      FROM information_schema.columns
      WHERE table_schema = 'public' AND column_default LIKE 'nextval(%'`);
    for (const { table_name: table, column_name: column, sequence } of rows) {
      if (!sequence) continue;
      await client.query(
        `SELECT setval($1, COALESCE((SELECT MAX(${pg.escapeIdentifier(column)}) FROM ${pg.escapeIdentifier(table)}), 0) + 1, false)`,
        [sequence],
      );
    }
  }

  /** Substitui todos os dados pelos do backup. Roda numa transação: se algo falhar, nada muda. */
  async function restore(file, recoveryKey) {
    const payload = readBackup(file, recoveryKey);

    await withClient(async (client) => {
      const tables = await describeTables(client);
      await client.query('BEGIN');
      try {
        // Desliga as checagens de chave estrangeira durante a carga (a ordem das tabelas não importa).
        await client.query("SET LOCAL session_replication_role = 'replica'");
        await client.query(`TRUNCATE ${[...tables.keys()].map((t) => pg.escapeIdentifier(t)).join(', ')} CASCADE`);
        for (const [table, rows] of Object.entries(payload.tables)) {
          const columns = tables.get(table);
          if (!columns) continue; // tabela que não existe mais nesta versão
          if (!Array.isArray(rows)) throw new Error(`Backup inválido: tabela ${table}`);
          await insertRows(client, table, columns, rows);
        }
        // Backup de uma versão anterior: reconstrói as colunas e tabelas que ele não tinha.
        for (const { table, column, sql } of RESTORE_BACKFILLS) {
          const rows = payload.tables[table];
          const missing = column
            ? tables.get(table)?.some((c) => c.name === column) && Array.isArray(rows) && rows.length > 0 && !(column in rows[0])
            : tables.has(table) && rows === undefined;
          if (missing) {
            await client.query(sql);
            log(`Restauração: ${column ? `${table}.${column}` : table} reconstruída (backup de versão anterior)`);
          }
        }
        await resetSequences(client);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
    log(`Backup restaurado: ${file} (criado em ${payload.createdAt})`);
    return payload.createdAt;
  }

  return { backup, verifiedBackup, pendingMigrations, restore };
}
