import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { firstPreUpdateBackup, listBackups } from '../src/backup.mjs';
import { encryptBackup, generateRecoveryKey } from '../src/backup-crypto.mjs';
import { smokeOptions } from '../src/smoke.mjs';
import { stageLockfile } from '../scripts/stage-lock.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'vl-instalador-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('backup de antes da atualização', () => {
  it('aparece na lista de backups para restaurar, identificado, junto com os diários', () => {
    const daily = join(dir, 'vl-estoque-2026-12-03.vlbak');
    const before = join(dir, 'antes-de-atualizar', 'vl-estoque-antes-da-1.4.0-2026-12-04T12-00-00-000Z.vlbak');
    mkdirSync(dirname(before), { recursive: true });
    writeFileSync(daily, 'x');
    writeFileSync(before, 'x');
    utimesSync(daily, new Date('2026-12-03T10:00:00Z'), new Date('2026-12-03T10:00:00Z'));
    utimesSync(before, new Date('2026-12-04T12:00:00Z'), new Date('2026-12-04T12:00:00Z'));

    const found = listBackups(dir);
    assert.deepEqual(
      found.map((b) => [b.path, b.encrypted, b.kind]),
      [
        [before, true, 'pre-update'],
        [daily, true, 'daily'],
      ],
    );
    assert.match(found[0].label, /antes da atualização para a 1\.4\.0/);
  });
});

describe('abertura que não terminou de atualizar', () => {
  /** Backup protegido como o do app, com as atualizações do banco que faltavam quando ele foi feito. */
  const writeBackup = (folder, key, name, rows, pendingMigrations) =>
    writeFileSync(
      join(folder, name),
      encryptBackup(gzipSync(JSON.stringify({ format: 1, app: 'vl-estoque', createdAt: '2026-12-04T12:00:00Z', ...(pendingMigrations && { pendingMigrations }), tables: { products: rows } })), key),
    );

  it('reaproveita o backup de antes de qualquer mudança (o mais antigo legível da versão), sem fazer outro', () => {
    const folder = join(dir, 'reaproveita');
    mkdirSync(folder, { recursive: true });
    const key = generateRecoveryKey();
    const pending = ['20261204120000_sangria_sem_duplicar', '20261204130000_venda_impressao_digital'];
    writeFileSync(join(folder, 'vl-estoque-antes-da-1.4.0-2026-12-04T11-00-00-000Z.vlbak'), 'arquivo pela metade');
    writeBackup(folder, key, 'vl-estoque-antes-da-1.4.0-2026-12-04T12-00-00-000Z.vlbak', [{ id: 1 }, { id: 2 }], pending);
    writeBackup(folder, key, 'vl-estoque-antes-da-1.4.0-2026-12-04T13-00-00-000Z.vlbak', [{ id: 1 }], pending.slice(1));
    writeBackup(folder, key, 'vl-estoque-antes-da-1.3.9-2026-11-01T10-00-00-000Z.vlbak', [{ id: 9 }], pending);

    // A primeira atualização do banco entrou e a segunda falhou: falta só a segunda.
    const found = firstPreUpdateBackup(folder, '1.4.0', key, pending.slice(1));
    assert.equal(found?.file, join(folder, 'vl-estoque-antes-da-1.4.0-2026-12-04T12-00-00-000Z.vlbak'));
    assert.equal(found?.rows, 2);
    assert.equal(firstPreUpdateBackup(folder, '1.5.0', key, pending), null);
    assert.equal(firstPreUpdateBackup(folder, '1.4.0', generateRecoveryKey(), pending), null);
  });

  it('não reaproveita o backup de antes de outra atualização com o mesmo número de versão (dados antigos)', () => {
    const folder = join(dir, 'outra-atualizacao');
    mkdirSync(folder, { recursive: true });
    const key = generateRecoveryKey();
    // Loja piloto: os backups de antes da instalação da 1.4.0 do piloto (um feito por uma versão que não
    // anotava as atualizações pendentes). São de antes do piloto: não têm as vendas dele.
    writeBackup(folder, key, 'vl-estoque-antes-da-1.4.0-2026-12-01T10-00-00-000Z.vlbak', [{ id: 1 }]);
    writeBackup(folder, key, 'vl-estoque-antes-da-1.4.0-2026-12-02T10-00-00-000Z.vlbak', [{ id: 1 }], ['20261204130000_venda_impressao_digital']);

    // A 1.4.0 corrigida traz outra atualização do banco: precisa de um backup novo, com os dados de agora.
    assert.equal(firstPreUpdateBackup(folder, '1.4.0', key, ['20261205120000_turno_por_aparelho']), null);
    // A atualização do piloto interrompida no meio continua retomando pelo backup dela.
    assert.equal(
      firstPreUpdateBackup(folder, '1.4.0', key, ['20261204130000_venda_impressao_digital'])?.file,
      join(folder, 'vl-estoque-antes-da-1.4.0-2026-12-02T10-00-00-000Z.vlbak'),
    );
  });
});

describe('verificação do app instalado', () => {
  it('aceita restaurar um arquivo de backup (homologação da restauração)', () => {
    assert.deepEqual(smokeOptions(['VL Estoque.exe', '--smoke-test', '--smoke-restore=C:\\backups\\antes.vlbak']), {
      enabled: true,
      report: null,
      restore: 'C:\\backups\\antes.vlbak',
    });
    assert.equal(smokeOptions(['VL Estoque.exe']).enabled, false);
  });
});

describe('dependências do instalador', () => {
  const rootLock = JSON.parse(readFileSync(join(repoRoot, 'package-lock.json'), 'utf8'));
  const apiPkg = JSON.parse(readFileSync(join(repoRoot, 'apps', 'api', 'package.json'), 'utf8'));
  const dependencies = {
    ...apiPkg.dependencies,
    'embedded-postgres': apiPkg.devDependencies['embedded-postgres'],
    pg: apiPkg.devDependencies.pg,
    prisma: apiPkg.devDependencies.prisma,
  };
  const lock = stageLockfile(rootLock, { name: 'vl-estoque', version: '1.4.0', dependencies });

  /** Resolução do Node dentro do lockfile do app: da pasta do pacote para cima. */
  const resolveIn = (packages, from, name) => {
    for (let base = from; ; ) {
      const key = `${base ? `${base}/` : ''}node_modules/${name}`;
      if (packages[key]) return key;
      if (!base) return null;
      const i = base.lastIndexOf('/node_modules/');
      base = i >= 0 ? base.slice(0, i) : '';
    }
  };

  it('usa as versões do package-lock.json da raiz (as mesmas dos testes), sem pacotes de desenvolvimento', () => {
    assert.equal(lock.lockfileVersion, 3);
    assert.deepEqual(lock.packages[''].dependencies, dependencies);
    for (const name of Object.keys(dependencies)) {
      const key = resolveIn(lock.packages, '', name);
      assert.ok(key, `${name} fora do lockfile do app`);
      const original = rootLock.packages[`apps/api/node_modules/${name}`] ?? rootLock.packages[`node_modules/${name}`];
      assert.equal(lock.packages[key].version, original.version, name);
      assert.equal(lock.packages[key].integrity, original.integrity, name);
    }
    for (const [key, entry] of Object.entries(lock.packages)) {
      assert.ok(!entry.dev && !entry.devOptional, `${key} marcado como desenvolvimento`);
    }
    assert.equal(lock.packages['node_modules/@embedded-postgres/windows-x64']?.optional, true);
  });

  it('é completo: toda dependência de todo pacote do app se resolve dentro dele', () => {
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (!key) continue;
      for (const name of Object.keys(entry.dependencies ?? {})) {
        assert.ok(resolveIn(lock.packages, key, name), `${key} → ${name}`);
      }
    }
  });
});
