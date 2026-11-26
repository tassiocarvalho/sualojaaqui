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
const KEEP_DAYS = 30;
const FORMAT_VERSION = 1;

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

/** Backups da pasta, do mais recente para o mais antigo. `encrypted: false` = formato antigo. */
export function listBackups(dir) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => FILE_PATTERN.test(name) || LEGACY_PATTERN.test(name))
    .map((name) => {
      const path = join(dir, name);
      return { path, name, encrypted: FILE_PATTERN.test(name), modifiedAt: statSync(path).mtime };
    })
    .sort((a, b) => b.modifiedAt - a.modifiedAt);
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

  async function backup(dir, recoveryKey) {
    if (!recoveryKey) throw new Error('Backup sem chave de recuperação');
    const startedAt = Date.now();
    const data = await withClient(async (client) => {
      const tables = await describeTables(client);
      const result = {};
      // Leitura num único instantâneo consistente do banco.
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

    mkdirSync(dir, { recursive: true });
    const day = new Date().toLocaleDateString('sv-SE'); // AAAA-MM-DD no fuso local
    const target = join(dir, `vl-estoque-${day}.vlbak`);
    const payload = { format: FORMAT_VERSION, app: 'vl-estoque', createdAt: new Date().toISOString(), tables: data };
    // Grava num temporário e renomeia: o Drive nunca sincroniza um arquivo pela metade.
    writeFileSync(`${target}.tmp`, encryptBackup(gzipSync(JSON.stringify(payload)), recoveryKey));
    renameSync(`${target}.tmp`, target);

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
          for (const row of rows) {
            // Só as colunas que existem hoje; colunas novas ficam com o valor padrão.
            const present = columns.filter((c) => c.name in row);
            const values = present.map((c) => (c.json && row[c.name] !== null ? JSON.stringify(row[c.name]) : row[c.name]));
            await client.query(
              `INSERT INTO ${pg.escapeIdentifier(table)} (${present.map((c) => pg.escapeIdentifier(c.name)).join(', ')})
               VALUES (${present.map((_, i) => `$${i + 1}`).join(', ')})`,
              values,
            );
          }
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
    log(`Backup restaurado: ${file} (criado em ${payload.createdAt})`);
    return payload.createdAt;
  }

  return { backup, restore };
}
