import { type ChildProcess, execFileSync } from 'node:child_process';
import { arch, platform } from 'node:os';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestProject } from 'vitest/node';

/**
 * Banco descartável para os testes de integração.
 * - CI: TEST_DATABASE_URL aponta para o PostgreSQL do serviço do GitHub Actions.
 * - Local: sobe um PostgreSQL embutido numa pasta temporária (o banco de desenvolvimento não é tocado).
 * Nos dois casos aplica as migrations do projeto, como em produção.
 */
/** Binários do PostgreSQL embutido desta plataforma. */
const pgBinaries = async () =>
  (await import(`@embedded-postgres/${platform() === 'win32' ? 'windows' : platform()}-${arch()}`)) as { pg_ctl: string };

/**
 * Liga o servidor pelo pg_ctl, como o app desktop (apps/desktop/src/database.mjs). No Windows o pg_ctl
 * roda o servidor com permissões reduzidas; o start() da biblioteca chama o postgres.exe direto, e ele
 * se recusa a rodar como administrador (é o usuário dos runners Windows do GitHub Actions), falhando
 * sem mensagem ("Unknown Error: undefined"). Se não ligar, o log do servidor vai no erro.
 */
async function startWithPgCtl(dataDir: string, port: number, logFile: string) {
  const { pg_ctl: pgCtl } = await pgBinaries();
  try {
    execFileSync(pgCtl, ['start', '-D', dataDir, '-w', '-t', '60', '-l', logFile, '-o', `-p ${port} -c listen_addresses=127.0.0.1`], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (error) {
    const log = existsSync(logFile) ? readFileSync(logFile, 'utf8').slice(-4000) : '(sem log)';
    throw new Error(`O PostgreSQL de teste não ligou: ${(error as Error).message}
${log}`, { cause: error });
  }
}

/** Cria o banco pelo driver (o createDatabase() da biblioteca só funciona com o servidor ligado por ela). */
async function createTestDatabase(port: number, user: string, password: string, database: string) {
  const pg = createRequire(join(process.cwd(), 'package.json'))('pg') as {
    Client: new (config: object) => { connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void> };
  };
  const client = new pg.Client({ host: '127.0.0.1', port, user, password, database: 'postgres' });
  await client.connect();
  try {
    await client.query(`CREATE DATABASE "${database}"`);
  } finally {
    await client.end();
  }
}

const freePort = () =>
  new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolvePort(port));
    });
  });

export default async function setup(project: TestProject) {
  let url = process.env.TEST_DATABASE_URL;
  let stop: (() => Promise<void>) | undefined;

  if (!url) {
    // Carregado só aqui: no CI (TEST_DATABASE_URL) os binários do PostgreSQL embutido nem são usados.
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const dir = mkdtempSync(join(tmpdir(), 'sualojaaqui-test-pg-'));
    const port = await freePort();
    const cluster = new EmbeddedPostgres({
      databaseDir: join(dir, 'data'),
      user: 'teste',
      password: 'teste-local-123',
      port,
      persistent: false,
      onLog: () => {},
    });
    await cluster.initialise();
    await startWithPgCtl(join(dir, 'data'), port, join(dir, 'postgres.log'));
    await createTestDatabase(port, 'teste', 'teste-local-123', 'sualojaaqui_test');
    url = `postgresql://teste:teste-local-123@127.0.0.1:${port}/sualojaaqui_test?schema=public`;
    stop = async () => {
      // O stop() da biblioteca falha no Windows e deixa o servidor no ar: desliga pelo pg_ctl.
      const { pg_ctl: pgCtl } = await pgBinaries();
      const server = cluster as unknown as { process?: ChildProcess };
      const child = server.process;
      const exited = child && child.exitCode === null ? new Promise((done) => child.once('exit', done)) : Promise.resolve();
      try {
        execFileSync(pgCtl, ['stop', '-D', join(dir, 'data'), '-m', 'fast', '-w'], { stdio: 'ignore', windowsHide: true });
      } catch {
        /* já estava desligado */
      }
      await Promise.race([exited, new Promise((done) => setTimeout(done, 10_000).unref())]);
      // A biblioteca tem um gancho de saída que para o servidor de novo e espera um "exit" que já
      // aconteceu: sem limpar a referência, o vitest fica 10 s preso no fim ("prevents Vite server from exiting").
      server.process = undefined;
      rmSync(dir, { recursive: true, force: true });
    };
  }

  // Executado a partir de apps/api (npm run test:integration).
  const require = createRequire(join(process.cwd(), 'package.json'));
  const prismaCli = require.resolve('prisma/build/index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy', '--schema', resolve(process.cwd(), 'prisma/schema.prisma')], {
    env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1', CHECKPOINT_DISABLE: '1' },
    stdio: 'pipe',
  });

  const anchorDir = mkdtempSync(join(tmpdir(), 'sualojaaqui-test-anchor-'));
  project.provide('databaseUrl', url);
  project.provide('auditAnchorFile', join(anchorDir, 'audit-anchor.json'));
  return async () => {
    await stop?.();
    rmSync(anchorDir, { recursive: true, force: true });
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    auditAnchorFile: string;
  }
}
