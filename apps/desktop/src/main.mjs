/**
 * V&L Estoque — aplicativo desktop (Electron).
 *
 * Ao abrir: liga o PostgreSQL embutido → se a versão traz atualização do banco, faz um backup conferido
 * (sem ele, o banco não é alterado) → aplica as migrations → sobe a API (que também entrega as telas)
 * → mostra o sistema numa janela própria, sem barra de endereço. Com --smoke-test, faz o mesmo sem
 * janela e grava um relatório (homologação do instalador, ver smoke.mjs).
 * Faz backup no Google Drive ao abrir, a cada 4 horas e ao fechar; numa instalação nova,
 * oferece restaurar o backup mais recente. Ao fechar a janela, desliga tudo de forma limpa.
 */
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, session, shell } from 'electron';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { arch, cpus, freemem, hostname, networkInterfaces, release as osRelease, totalmem, version as osVersion } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKUP_FOLDER_NAME, createBackupService, findGoogleDrive, firstPreUpdateBackup, listBackups, PRE_UPDATE_FOLDER } from './backup.mjs';
import {
  auditSecret,
  BackupKeyError,
  BackupTamperedError,
  backupMatchesKey,
  dataSecret,
  formatRecoveryKey,
  generateRecoveryKey,
  isEncryptedBackup,
  parseRecoveryKey,
} from './backup-crypto.mjs';
import { createDatabase } from './database.mjs';
import { dpapiAvailable, protect, unprotect } from './dpapi.mjs';
import { smokeData, smokeOptions, writeSmokeReport } from './smoke.mjs';
import { buildSupportPackage, rotateLog } from './support.mjs';
import { caDer, caFingerprint, createLocalCa, createServerCert, safeHostName, serverCertCovers } from './tls-cert.mjs';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

/** Instalado: api/ e web/ ficam ao lado da pasta do app. Em desenvolvimento: apps/api e apps/web. */
const root = existsSync(join(here, '..', 'api')) ? join(here, '..') : join(here, '..', '..');
const API_ENTRY = join(root, 'api', 'dist', 'main.js');
const PRISMA_SCHEMA = join(root, 'api', 'prisma', 'schema.prisma');
const MIGRATIONS_DIR = join(root, 'api', 'prisma', 'migrations');
const PRISMA_CLI = join(dirname(require.resolve('prisma/package.json')), 'build', 'index.js');

// Portas próprias do app desktop (não conflitam com o ambiente de desenvolvimento).
const API_PORT = 3030;
/** HTTPS para os aparelhos da rede (celular do estoque). O HTTP fica só neste computador. */
const LAN_TLS_PORT = 3031;
const DB_PORT = 5434;
const APP_URL = `http://localhost:${API_PORT}`;

const dataRoot = join(process.env.LOCALAPPDATA ?? app.getPath('userData'), 'VLEstoque');
const configPath = join(dataRoot, 'config.json');
const logsDir = join(dataRoot, 'logs');
const localBackupDir = join(dataRoot, 'backups');
/** Backups conferidos feitos antes de cada atualização do banco (fora da rotação diária). */
const preUpdateBackupDir = join(localBackupDir, PRE_UPDATE_FOLDER);
/** Dados que estavam no sistema antes de uma restauração pedida pelo suporte. */
const preRestoreBackupDir = join(localBackupDir, 'antes-de-restaurar');
const smoke = smokeOptions(process.argv);
/**
 * Restauração pedida pelo suporte nesta instalação (o backup de antes de uma atualização, por exemplo):
 *   "VL Estoque.exe" --restaurar-backup              escolhe o arquivo numa janela
 *   "VL Estoque.exe" --restaurar-backup=<arquivo>
 * Na verificação sem janela, --smoke-restore=<arquivo> faz o mesmo sem perguntar.
 */
const supportRestore = (() => {
  if (smoke.enabled && smoke.restore) return { file: smoke.restore, interactive: false };
  const arg = process.argv.find((a) => a === '--restaurar-backup' || a.startsWith('--restaurar-backup='));
  if (!arg) return null;
  return { file: arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : null, interactive: true };
})();
const tlsDir = join(dataRoot, 'tls');
const auditAnchorPath = join(dataRoot, 'audit-anchor.json');
const BACKUP_INTERVAL_MS = 4 * 60 * 60 * 1000;
mkdirSync(logsDir, { recursive: true });
// Gira antes de abrir: o log não cresce para sempre no computador da loja.
for (const name of ['app.log', 'postgres.log']) {
  try {
    rotateLog(join(logsDir, name));
  } catch {
    /* arquivo em uso por outro processo: gira na próxima abertura */
  }
}
const log = createWriteStream(join(logsDir, 'app.log'), { flags: 'a' });
const writeLog = (message) => log.write(`[${new Date().toISOString()}] ${message}\n`);
writeLog(
  `Iniciando V&L Estoque ${app.getVersion()} (Electron ${process.versions.electron}, Windows ${osVersion()} ${osRelease()}, ${arch()})`,
);

let splash = null;
let mainWindow = null;
let apiProcess = null;
let database = null;
let backups = null;
let backupTimer = null;
let backupRunning = null;
let restoredFrom = null;
let lanTls = null;
let cleanedUp = false;

// ─── Configuração (segredos gerados na primeira execução) ─────────────────────
//
// Os segredos (senha do banco, chave das sessões, chave de recuperação...) ficam no config.json
// protegidos pelo Windows (DPAPI): só o mesmo usuário, neste computador, consegue lê-los.
// O resto da configuração (pasta do backup, avisos já mostrados) continua legível.

const secret = (bytes) => randomBytes(bytes).toString('base64url');
const SECRET_FIELDS = ['dbPassword', 'jwtSecret', 'pdvApiKey', 'adminPassword', 'recoveryKey', 'previousRecoveryKeys', 'tlsCaKey'];
let lastProtected = null; // { json, blob }: evita chamar o DPAPI de novo quando os segredos não mudaram

function loadConfig() {
  if (existsSync(configPath)) {
    const stored = JSON.parse(readFileSync(configPath, 'utf8'));
    const { protected: blob, plainSecrets, ...config } = stored;
    if (blob) {
      let secrets;
      try {
        secrets = JSON.parse(unprotect(blob));
      } catch (error) {
        writeLog(`Falha ao abrir os segredos protegidos: ${error?.stack ?? error}`);
        throw new Error(
          'Não foi possível ler a configuração protegida deste computador. Isso acontece se o arquivo veio de ' +
            'outro computador ou de outro usuário do Windows, ou se a senha do Windows foi redefinida pelo administrador.\n\n' +
            `Para recomeçar e restaurar o último backup (com a chave de recuperação), renomeie a pasta:\n${dataRoot}`,
          { cause: error },
        );
      }
      Object.assign(config, secrets);
      lastProtected = { json: JSON.stringify(pickSecrets(config)), blob };
    }
    if (plainSecrets) Object.assign(config, plainSecrets);
    // Versões até a 1.1 mostravam a senha provisória numa caixa de diálogo.
    if (config.firstAccessDone === undefined && config.adminPasswordShown) config.firstAccessDone = true;
    delete config.adminPasswordShown;
    // Até a 1.3 os segredos ficavam abertos no arquivo; a partir daqui, protegidos.
    let changed = !blob || SECRET_FIELDS.some((field) => field in stored);
    if (!config.recoveryKey) {
      config.recoveryKey = generateRecoveryKey();
      config.recoveryKeyConfirmed = false;
      changed = true;
    }
    if (changed) saveConfig(config);
    return config;
  }
  const config = {
    dbPassword: secret(18),
    jwtSecret: secret(48),
    pdvApiKey: secret(32),
    adminPassword: `Adm-${secret(6)}`,
    recoveryKey: generateRecoveryKey(),
    recoveryKeyConfirmed: false,
    firstAccessDone: false,
  };
  saveConfig(config);
  return config;
}

function pickSecrets(config) {
  return Object.fromEntries(SECRET_FIELDS.filter((field) => config[field] !== undefined).map((field) => [field, config[field]]));
}

function saveConfig(config) {
  mkdirSync(dataRoot, { recursive: true });
  const secrets = pickSecrets(config);
  const open = Object.fromEntries(Object.entries(config).filter(([field]) => !SECRET_FIELDS.includes(field)));
  const json = JSON.stringify(secrets);
  let stored;
  if (dpapiAvailable()) {
    const blob = lastProtected?.json === json ? lastProtected.blob : protect(json);
    lastProtected = { json, blob };
    stored = { ...open, protected: blob };
  } else {
    writeLog('Aviso: proteção do Windows (DPAPI) indisponível; segredos gravados sem proteção');
    stored = { ...open, plainSecrets: secrets };
  }
  // Grava num temporário e renomeia: uma queda de energia não deixa o arquivo pela metade.
  writeFileSync(`${configPath}.tmp`, JSON.stringify(stored, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(`${configPath}.tmp`, configPath);
}

// ─── HTTPS da rede local ─────────────────────────────────────────────────────

/** IPv4 desta máquina nas redes locais (Wi-Fi, cabo). */
function lanAddresses() {
  const privateIp = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
  return Object.values(networkInterfaces())
    .flat()
    .filter((net) => net && net.family === 'IPv4' && !net.internal && privateIp.test(net.address))
    .map((net) => net.address);
}

/**
 * Garante a autoridade local e o certificado do servidor (refeito se o IP mudou).
 * Devolve os arquivos para a API, ou null se não deu (aí a rede local fica sem acesso).
 */
function ensureTls(config) {
  try {
    mkdirSync(tlsDir, { recursive: true });
    const caPath = join(tlsDir, 'autoridade-local.pem');
    const host = safeHostName(hostname());
    let caPem = existsSync(caPath) ? readFileSync(caPath, 'utf8') : null;
    if (!caPem || !config.tlsCaKey || config.tlsCaHost !== host) {
      const ca = createLocalCa(host);
      caPem = ca.certPem;
      config.tlsCaKey = ca.keyPem;
      config.tlsCaHost = host;
      config.lanHttpsNoticeShown = false; // CA nova: o celular precisa instalar de novo
      writeFileSync(caPath, caPem, 'utf8');
      writeFileSync(join(tlsDir, 'instalar-no-celular.cer'), caDer(caPem));
      saveConfig(config);
      writeLog(`Autoridade local criada (${caFingerprint(caPem)})`);
    }
    const certPath = join(tlsDir, 'servidor.pem');
    const keyPath = join(tlsDir, 'servidor.key');
    const ips = lanAddresses();
    const current = existsSync(certPath) && existsSync(keyPath) ? readFileSync(certPath, 'utf8') : null;
    if (!current || !serverCertCovers(current, caPem, ips)) {
      const leaf = createServerCert({ certPem: caPem, keyPem: config.tlsCaKey }, host, ips);
      writeFileSync(keyPath, leaf.keyPem, { encoding: 'utf8', mode: 0o600 });
      writeFileSync(certPath, leaf.certPem + caPem, 'utf8'); // cadeia completa: servidor + autoridade
      writeLog(`Certificado HTTPS gerado para ${['localhost', host, ...ips].join(', ')}`);
    }
    return { certPath, keyPath, ips, caFile: join(tlsDir, 'instalar-no-celular.cer') };
  } catch (error) {
    writeLog(`Falha ao preparar o HTTPS da rede local: ${error?.stack ?? error}`);
    return null;
  }
}

// ─── Processos auxiliares (rodam com o Node embutido no Electron) ────────────

function runNode(script, args, env) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: dataRoot,
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (chunk) => log.write(chunk));
  child.stderr.on('data', (chunk) => log.write(chunk));
  return child;
}

const runToEnd = (script, args, env) =>
  new Promise((resolve, reject) => {
    const child = runNode(script, args, env);
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${args[0]} terminou com código ${code}`))));
  });

async function waitForApi(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (apiProcess?.exitCode != null) throw new Error('A API encerrou durante a inicialização');
    try {
      await fetch(`${APP_URL}/api/settings`);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error('A API não respondeu a tempo');
}

// ─── Inicialização ───────────────────────────────────────────────────────────

function setStatus(text) {
  writeLog(text);
  splash?.webContents
    .executeJavaScript(`document.getElementById('status').textContent = ${JSON.stringify(text)}`)
    .catch(() => {});
}

const dbConnection = (config) => ({ host: '127.0.0.1', port: DB_PORT, user: 'vl_estoque', password: config.dbPassword, database: 'vl_estoque' });

async function startServices(config) {
  const databaseUrl = `postgresql://vl_estoque:${encodeURIComponent(config.dbPassword)}@127.0.0.1:${DB_PORT}/vl_estoque?schema=public`;

  const isNewDatabase = !existsSync(join(dataRoot, 'pgdata', 'PG_VERSION'));
  if (isNewDatabase) {
    // Lembra que a pergunta "restaurar o backup?" ainda não foi respondida (se o app fechar no meio, pergunta de novo).
    config.restorePending = true;
    saveConfig(config);
  }

  setStatus('Iniciando o banco de dados...');
  database = await createDatabase({
    dataDir: join(dataRoot, 'pgdata'),
    port: DB_PORT,
    user: 'vl_estoque',
    password: config.dbPassword,
    database: 'vl_estoque',
    logFile: join(logsDir, 'postgres.log'),
  });
  await database.start();

  backups = createBackupService({ connection: dbConnection(config), log: writeLog });

  // Versão nova sobre uma loja em uso: antes de mudar o banco, um backup conferido (gravado, aberto de
  // volta com a chave e comparado com o banco). Sem ele, o banco não é alterado e o sistema não abre:
  // a loja continua com os dados intactos e pode reinstalar a versão anterior.
  let preUpdateBackup = null;
  const pending = isNewDatabase ? [] : await backups.pendingMigrations(MIGRATIONS_DIR);
  if (pending.length) {
    setStatus('Guardando uma cópia conferida dos dados antes de atualizar...');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    try {
      // Uma abertura anterior já tentou esta mesma atualização e parou no meio: vale o backup de antes dela.
      // O backup anota o que faltava aplicar: um de antes de outra atualização (mesmo número de versão) não serve.
      preUpdateBackup =
        firstPreUpdateBackup(preUpdateBackupDir, app.getVersion(), config.recoveryKey, pending) ??
        (await backups.verifiedBackup(preUpdateBackupDir, config.recoveryKey, `vl-estoque-antes-da-${app.getVersion()}-${stamp}.vlbak`, {
          pendingMigrations: pending,
        }));
      if (preUpdateBackup.reused) writeLog(`Atualização retomada: vale o backup de antes dela, ${preUpdateBackup.file}`);
    } catch (error) {
      throw new Error(
        'Não foi possível fazer e conferir o backup de antes da atualização, e por isso o banco de dados não foi alterado. ' +
          'Confira se há espaço livre no disco e abra o sistema de novo.',
        { cause: error },
      );
    }
    writeLog(`Atualizações do banco a aplicar: ${pending.join(', ')}`);
  }

  setStatus('Atualizando o banco de dados...');
  try {
    await runToEnd(PRISMA_CLI, ['migrate', 'deploy', '--schema', PRISMA_SCHEMA], {
      DATABASE_URL: databaseUrl,
      PRISMA_HIDE_UPDATE_MESSAGE: '1',
      CHECKPOINT_DISABLE: '1',
    });
  } catch (error) {
    if (!preUpdateBackup) throw error;
    throw new Error(
      `A atualização do banco de dados não terminou. Os dados de antes da atualização estão guardados e conferidos em:\n${preUpdateBackup.file}\n\n` +
        'Não use o sistema e procure o suporte com este arquivo e o arquivo de log. Para voltar a esses dados, o suporte abre o ' +
        'sistema com a opção --restaurar-backup e escolhe esse arquivo.',
      { cause: error },
    );
  }

  const restored = supportRestore ? await restoreInPlace(config, supportRestore) : null;

  // Na verificação sem janela (--smoke-test) ninguém responde à pergunta: ela fica para a próxima abertura.
  if (config.restorePending && !smoke.enabled) {
    await offerRestore(config);
    delete config.restorePending;
    saveConfig(config);
  }

  lanTls = ensureTls(config);

  setStatus('Iniciando o sistema...');
  apiProcess = runNode(API_ENTRY, [], {
    NODE_ENV: 'production',
    APP_VERSION: app.getVersion(),
    DATABASE_URL: databaseUrl,
    JWT_SECRET: config.jwtSecret,
    // Integração com PDV externo: desligada, a não ser que "pdvIntegration": true esteja no config.json.
    PDV_API_KEY: config.pdvIntegration === true ? config.pdvApiKey : '',
    AUDIT_SECRET: auditSecret(config.recoveryKey),
    DATA_SECRET: dataSecret(config.recoveryKey),
    AUDIT_ANCHOR_FILE: auditAnchorPath,
    ...(config.adminPassword && { INITIAL_ADMIN_PASSWORD: config.adminPassword }),
    PORT: String(API_PORT),
    WEB_ORIGIN: APP_URL,
    // Com HTTPS: o HTTP atende só esta janela (localhost) e os outros aparelhos usam HTTPS.
    // Sem HTTPS (falha ao gerar o certificado), o sistema fica só neste computador.
    HOST: '127.0.0.1',
    // Cookie "Secure": o navegador aceita em http://localhost e o exige no HTTPS da rede.
    COOKIE_SECURE: lanTls ? 'true' : 'false',
    ...(lanTls && {
      TLS_PORT: String(LAN_TLS_PORT),
      TLS_CERT_FILE: lanTls.certPath,
      TLS_KEY_FILE: lanTls.keyPath,
    }),
  });
  await waitForApi();
  return { isNewDatabase, pendingMigrations: pending, preUpdateBackup, restored };
}

/**
 * Volta a loja aos dados de um backup nesta instalação (restauração pedida pelo suporte, ver
 * supportRestore). Os dados atuais vão antes para um backup conferido em backups/antes-de-restaurar:
 * nada se perde. A chave desta instalação abre os backups dela (inclusive o de antes de uma atualização);
 * um backup de outra instalação pede a chave de recuperação dela, que passa a valer aqui.
 */
async function restoreInPlace(config, { file, interactive }) {
  let target = file;
  if (!target && interactive) {
    const picked = await dialog.showOpenDialog({
      title: 'Escolher o backup para restaurar',
      defaultPath: existsSync(preUpdateBackupDir) ? preUpdateBackupDir : localBackupDir,
      filters: [{ name: 'Backup do V&L Estoque', extensions: ['vlbak', 'gz'] }],
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths.length) return null;
    target = picked.filePaths[0];
  }
  if (!target || !existsSync(target)) throw new Error(`Backup não encontrado: ${target}`);
  if (interactive) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'V&L Estoque',
      message: 'Substituir os dados atuais pelos do backup?',
      detail: `${target}\n\nAntes, os dados atuais são guardados num backup conferido (pasta "antes-de-restaurar").`,
      buttons: ['Restaurar', 'Cancelar'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return null;
  }
  const raw = readFileSync(target);
  let key = null;
  if (isEncryptedBackup(raw)) {
    key = knownKeys(config).find((known) => backupMatchesKey(raw, known)) ?? null;
    if (!key && interactive) key = await recoveryKeyFor(target, config);
    if (!key) throw new Error('A chave de recuperação desta instalação não abre este backup');
  }
  setStatus('Guardando os dados atuais antes de restaurar...');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safety = await backups.verifiedBackup(preRestoreBackupDir, config.recoveryKey, `vl-estoque-antes-de-restaurar-${stamp}.vlbak`);
  setStatus('Restaurando o backup...');
  const createdAt = await backups.restore(target, key);
  if (key && key !== config.recoveryKey) {
    // Backup de outra instalação: a auditoria restaurada confere com a chave dela, que passa a valer aqui.
    // A chave de antes continua guardada (protegida): é ela que abre o backup dos dados substituídos.
    config.previousRecoveryKeys = [...new Set([...(config.previousRecoveryKeys ?? []), config.recoveryKey])];
    config.recoveryKey = key;
    config.recoveryKeyConfirmed = true;
    saveConfig(config);
  }
  // A âncora da auditoria era do banco substituído: o banco restaurado começa a sua.
  rmSync(auditAnchorPath, { force: true });
  // Os usuários vieram do backup: a senha provisória desta instalação não vale, e a pergunta de restaurar já foi respondida.
  delete config.restorePending;
  finishFirstAccess(config);
  writeLog(`Backup restaurado nesta instalação: ${target} (criado em ${createdAt}); dados anteriores em ${safety.file}`);
  return { file: target, createdAt, previousData: safety.file };
}

function createSplash() {
  splash = new BrowserWindow({
    width: 420,
    height: 280,
    frame: false,
    resizable: false,
    show: false,
    backgroundColor: '#134337',
    icon: join(here, 'icon.png'),
  });
  splash.loadFile(join(here, 'splash.html'));
  splash.once('ready-to-show', () => splash?.show());
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 380,
    show: false,
    title: 'V&L Estoque',
    backgroundColor: '#f6f7f9',
    icon: join(here, 'icon.png'),
    autoHideMenuBar: true,
    // O preload só expõe o "arquivo para o suporte" (ver preload.cjs); a página não tem acesso ao Node.
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: join(here, 'preload.cjs') },
  });

  // O manual (PDF) abre no leitor de PDF do Windows; links externos, no navegador.
  // A janela do app só navega dentro do próprio sistema.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(APP_URL) && /\.pdf$/i.test(new URL(url).pathname)) void openManual(url);
    else if (/^https?:\/\//.test(url) && !url.startsWith(APP_URL)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(APP_URL)) event.preventDefault();
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.maximize();
    mainWindow.show();
    splash?.destroy();
    splash = null;
  });
  mainWindow.on('closed', () => (mainWindow = null));
  return mainWindow.loadURL(APP_URL);
}

async function openManual(url) {
  const file = join(root, 'web', 'dist', decodeURIComponent(new URL(url).pathname));
  const error = existsSync(file) ? await shell.openPath(file) : 'arquivo não encontrado';
  if (error) await shell.openExternal(url); // sem leitor de PDF instalado: abre no navegador
}

// ─── Primeiro acesso ─────────────────────────────────────────────────────────

const SESSION_COOKIE = 'vl_session';

/** Fim do primeiro acesso: a senha provisória deixa de existir também no arquivo de configuração. */
function finishFirstAccess(config) {
  config.firstAccessDone = true;
  delete config.adminPassword;
  saveConfig(config);
  writeLog('Primeiro acesso concluído');
}

/**
 * Na primeira abertura, entra sozinho como administrador com a senha provisória (que ninguém precisa ver)
 * e o sistema abre direto na tela de criar a senha pessoal e o PIN.
 */
async function autoLoginFirstAccess(config) {
  if (config.firstAccessDone || !config.adminPassword) return;

  const response = await fetch(`${APP_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify({ username: 'admin', password: config.adminPassword }),
  });
  if (response.status === 401) return finishFirstAccess(config); // a senha já foi trocada
  if (!response.ok) throw new Error(`login automático falhou (HTTP ${response.status})`);

  const profile = await response.json();
  const token = response.headers
    .getSetCookie()
    .map((cookie) => cookie.match(new RegExp(`^${SESSION_COOKIE}=([^;]+)`))?.[1])
    .find(Boolean);
  if (!profile.mustChangePassword || !token) return finishFirstAccess(config);

  await session.defaultSession.cookies.set({
    url: APP_URL,
    name: SESSION_COOKIE,
    value: token,
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    expirationDate: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
  });
  writeLog('Primeiro acesso: login automático do administrador');

  // Quando a senha pessoal é criada, a API renova o cookie da sessão: aí o primeiro acesso terminou.
  const onCookieChanged = async (_event, cookie, _cause, removed) => {
    if (cookie.name !== SESSION_COOKIE || removed || cookie.value === token) return;
    try {
      const me = await fetch(`${APP_URL}/api/auth/me`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie.value}` } });
      if (me.ok && !(await me.json()).mustChangePassword) {
        session.defaultSession.cookies.off('changed', onCookieChanged);
        finishFirstAccess(config);
      }
    } catch (error) {
      writeLog(`Falha ao conferir o primeiro acesso: ${error}`);
    }
  };
  session.defaultSession.cookies.on('changed', onCookieChanged);
}

// ─── Backup no Google Drive ──────────────────────────────────────────────────

const formatDate = (date) => date.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

function cloudBackupDir(config) {
  if (config.backupDir) return config.backupDir;
  const drive = findGoogleDrive();
  return drive ? join(drive, BACKUP_FOLDER_NAME) : null;
}

/**
 * Pede a chave de recuperação numa janelinha. `check(texto)` devolve a chave pronta ou uma mensagem de erro.
 * Devolve null se a pessoa disser que não tem a chave (ou fechar a janela).
 */
function askRecoveryKey(check) {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 520,
      height: 330,
      resizable: false,
      minimizable: false,
      maximizable: false,
      alwaysOnTop: true,
      title: 'V&L Estoque',
      backgroundColor: '#f6f7f9',
      icon: join(here, 'icon.png'),
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
      if (!win.isDestroyed()) win.close();
    };
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.on('page-title-updated', (event, title) => {
      event.preventDefault();
      const [kind, , ...rest] = title.split(':');
      if (kind === 'cancel') return finish(null);
      if (kind !== 'submit') return;
      const result = check(rest.join(':'));
      if (result.key) return finish(result.key);
      win.webContents.executeJavaScript(`window.showError(${JSON.stringify(result.error)})`).catch(() => {});
    });
    win.on('closed', () => finish(null));
    win.loadFile(join(here, 'recovery-prompt.html'));
  });
}

/** Chaves desta instalação: a atual e as que ela teve antes (uma restauração pode ter trocado a chave). */
const knownKeys = (config) => [config.recoveryKey, ...(config.previousRecoveryKeys ?? [])].filter(Boolean);

/** Lê a chave de um backup protegido: uma desta instalação, se servir; senão, pede a chave de recuperação. */
async function recoveryKeyFor(file, config) {
  const raw = readFileSync(file);
  const known = knownKeys(config).find((key) => backupMatchesKey(raw, key));
  if (known) return known;
  return askRecoveryKey((text) => {
    const key = parseRecoveryKey(text);
    if (!key) return { error: 'A chave tem 32 letras e números (8 grupos de 4). Confira o que foi digitado.' };
    if (!backupMatchesKey(raw, key)) return { error: 'Esta chave não é a deste backup. Confira se é a chave da loja certa.' };
    return { key };
  });
}

/** A pessoa escolheu fechar o sistema no meio da restauração: não é erro do backup. */
class RestoreAborted extends Error {}

const startFresh = async (detail) => {
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: 'V&L Estoque',
    message: 'Começar sem os dados do backup?',
    detail,
    buttons: ['Começar do zero', 'Fechar o sistema'],
    defaultId: 1,
    cancelId: 1,
  });
  if (response !== 0) throw new RestoreAborted('Restauração não concluída. Abra o sistema de novo para tentar outra vez.');
};

/** Instalação nova (computador novo ou reinstalação): oferece trazer os dados do último backup. */
async function offerRestore(config) {
  const candidates = [...listBackups(cloudBackupDir(config)), ...listBackups(localBackupDir)].sort(
    (a, b) => b.modifiedAt - a.modifiedAt,
  );
  if (!candidates.length) return;
  const latest = candidates[0];
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: 'V&L Estoque',
    message: 'Encontramos um backup dos seus dados',
    detail: `${latest.label ?? `Backup de ${formatDate(latest.modifiedAt)}`}\n${latest.path}\n\nDeseja restaurar os produtos, movimentações e usuários?`,
    buttons: ['Restaurar dados', 'Escolher outro backup…', 'Começar do zero'],
    defaultId: 0,
    cancelId: 2,
  });
  if (response === 2) return;
  if (response === 1) {
    // Outro arquivo (o de antes de uma atualização, de uma pasta de dados renomeada, de um pendrive...).
    const picked = await dialog.showOpenDialog({
      title: 'Escolher o backup para restaurar',
      defaultPath: dirname(latest.path),
      filters: [{ name: 'Backup do V&L Estoque', extensions: ['vlbak', 'gz'] }],
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths.length) return offerRestore(config);
    const path = picked.filePaths[0];
    candidates.splice(0, candidates.length, {
      path,
      name: basename(path),
      encrypted: isEncryptedBackup(readFileSync(path)),
      kind: 'chosen',
      label: basename(path),
      modifiedAt: statSync(path).mtime,
    });
  }

  let key = null; // chave que abriu o backup (reaproveitada nos anteriores, se precisar)
  for (const [index, candidate] of candidates.entries()) {
    const older = candidates[index + 1];
    try {
      if (candidate.encrypted) {
        const raw = readFileSync(candidate.path);
        if (!key || !backupMatchesKey(raw, key)) key = await recoveryKeyFor(candidate.path, config);
        if (!key) {
          return await startFresh(
            'Sem a chave de recuperação não é possível abrir o backup protegido. Se encontrar a chave depois, ' +
              'apague a pasta de dados do sistema e abra de novo para restaurar.',
          );
        }
      } else {
        const { response: legacy } = await dialog.showMessageBox({
          type: 'warning',
          title: 'V&L Estoque',
          message: 'Backup do formato antigo, sem proteção',
          detail:
            `Backup de ${formatDate(candidate.modifiedAt)}\n\nEste arquivo foi gravado antes da criptografia e não dá para ` +
            'garantir que ninguém o alterou no Google Drive. Restaure só se tiver certeza de que ninguém mais tem acesso à pasta.',
          buttons: ['Restaurar mesmo assim', 'Começar do zero'],
          defaultId: 1,
          cancelId: 1,
        });
        if (legacy !== 0) return;
      }
      setStatus('Restaurando o backup...');
      await backups.restore(candidate.path, key);
      restoredFrom = candidate.modifiedAt;
      if (key) {
        // Mesma chave do computador antigo: o dono já a tem anotada, e a auditoria restaurada continua conferindo.
        config.recoveryKey = key;
        config.recoveryKeyConfirmed = true;
      }
      // A âncora da auditoria era do banco anterior: o banco restaurado começa a sua.
      rmSync(auditAnchorPath, { force: true });
      // Os usuários vieram do backup: a senha provisória gerada nesta instalação não vale.
      finishFirstAccess(config);
      return;
    } catch (error) {
      if (error instanceof RestoreAborted) throw error;
      writeLog(`Falha ao restaurar ${candidate.path}: ${error?.stack ?? error}`);
      const reason =
        error instanceof BackupTamperedError
          ? 'O arquivo foi alterado ou está corrompido. Por segurança, ele não foi usado.'
          : error instanceof BackupKeyError
            ? 'A chave de recuperação não confere com este backup.'
            : `${error?.message ?? error}`;
      const { response: next } = await dialog.showMessageBox({
        type: 'error',
        title: 'V&L Estoque',
        message: 'Não foi possível restaurar este backup',
        detail: `Backup de ${formatDate(candidate.modifiedAt)}\n${reason}${older ? `\n\nO backup anterior é de ${formatDate(older.modifiedAt)}.` : ''}`,
        buttons: older ? ['Tentar o backup anterior', 'Começar do zero'] : ['Começar do zero', 'Fechar o sistema'],
        defaultId: 0,
        cancelId: 1,
      });
      if (older && next === 0) continue;
      if (!older && next === 0) return;
      if (!older) throw new RestoreAborted('Restauração não concluída. Abra o sistema de novo para tentar outra vez.');
      return;
    }
  }
}

// ─── Chave de recuperação ────────────────────────────────────────────────────

/**
 * Mostra a chave que abre os backups. Sem ela, um backup não pode ser restaurado em outro computador.
 * Aparece até a pessoa confirmar que guardou; depois, com Ctrl+Shift+K.
 */
async function showRecoveryKey(config, { force = false } = {}) {
  if (!mainWindow || (config.recoveryKeyConfirmed && !force)) return;
  const formatted = formatRecoveryKey(config.recoveryKey);
  for (;;) {
    const { response, checkboxChecked } = await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'V&L Estoque',
      message: 'Anote a chave de recuperação do backup',
      detail:
        `${formatted}\n\n` +
        'Os backups no Google Drive são protegidos por esta chave. Sem ela, não dá para restaurar os dados em ' +
        'outro computador. Guarde-a fora deste computador (papel no cofre, gerenciador de senhas) e não a mande ' +
        'por e-mail ou mensagem.\n\nPara ver de novo: Ctrl+Shift+K.',
      buttons: ['Copiar a chave', 'Continuar'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      checkboxLabel: 'Guardei a chave em um lugar seguro',
      checkboxChecked: Boolean(config.recoveryKeyConfirmed),
    });
    if (response === 0) {
      clipboard.writeText(formatted);
      // Não deixa a chave na área de transferência por muito tempo.
      setTimeout(() => {
        if (clipboard.readText() === formatted) clipboard.clear();
      }, 120_000);
      continue;
    }
    if (checkboxChecked && !config.recoveryKeyConfirmed) {
      config.recoveryKeyConfirmed = true;
      saveConfig(config);
    }
    return;
  }
}

/** Avisa, uma vez, o novo endereço para os celulares (HTTPS) e onde está o certificado para instalar. */
async function showLanNotice(config) {
  if (!mainWindow || !lanTls || config.lanHttpsNoticeShown) return;
  const addresses = lanTls.ips.length ? lanTls.ips.map((ip) => `https://${ip}:${LAN_TLS_PORT}`).join('\n') : '(sem rede local no momento)';
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'V&L Estoque',
    message: 'Acesso pelo celular agora é protegido (HTTPS)',
    detail:
      `Endereço para os outros aparelhos da rede:\n${addresses}\n\n` +
      'Para o navegador do celular confiar no sistema, instale nele o certificado da loja (uma vez só):\n' +
      `${lanTls.caFile}\n\n` +
      'Envie esse arquivo para o celular e abra-o (Android: Configurações › Segurança › Instalar certificado › ' +
      'Certificado de CA; iPhone: Ajustes › Geral › VPN e Gerenciamento de Dispositivos e depois Ajustes › Geral › ' +
      'Sobre › Confiança de Certificados). O certificado só vale para este sistema na rede da loja.',
    buttons: ['Abrir a pasta do certificado', 'OK'],
    defaultId: 1,
    cancelId: 1,
  });
  if (response === 0) shell.showItemInFolder(lanTls.caFile);
  config.lanHttpsNoticeShown = true;
  saveConfig(config);
}

/** Integração com PDV externo ligada no config.json: mostra a chave uma vez para configurar o outro sistema. */
async function showIntegrationKey(config) {
  if (!mainWindow || config.pdvIntegration !== true || config.pdvApiKeyShown) return;
  await dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'V&L Estoque',
    message: 'Integração com PDV externo ligada',
    detail: `Chave (cabeçalho X-API-Key):\n${config.pdvApiKey}\n\nSó aparelhos da rede local podem usar a integração.`,
    buttons: ['OK'],
  });
  config.pdvApiKeyShown = true;
  saveConfig(config);
}

/** Na primeira vez, encontra a pasta do Google Drive (ou pede uma pasta sincronizada). */
async function setupBackupFolder(config) {
  if (config.backupDir) return;
  const drive = findGoogleDrive();
  if (drive) {
    config.backupDir = join(drive, BACKUP_FOLDER_NAME);
    saveConfig(config);
    await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'V&L Estoque',
      message: 'Backup automático no Google Drive ativado',
      detail: `Os dados serão copiados ao abrir, a cada 4 horas e ao fechar o sistema, para:\n${config.backupDir}`,
      buttons: ['OK'],
    });
    return;
  }
  if (config.backupPromptDismissed) return;
  const { response, checkboxChecked } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'V&L Estoque',
    message: 'Backup na nuvem ainda não configurado',
    detail:
      'Para não perder os dados se o computador der defeito, instale o “Google Drive para computador” ' +
      '(google.com/drive/download) e entre com a sua conta Google. O V&L Estoque encontra a pasta sozinho ' +
      'na próxima vez que abrir.\n\nSe preferir, escolha agora uma pasta que seja sincronizada com a nuvem.\n\n' +
      'Enquanto isso, os backups ficam só neste computador.',
    buttons: ['Escolher pasta...', 'Agora não'],
    defaultId: 1,
    cancelId: 1,
    checkboxLabel: 'Não perguntar novamente',
  });
  if (checkboxChecked) config.backupPromptDismissed = true;
  if (response === 0) {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Pasta sincronizada com a nuvem',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (!canceled && filePaths[0]) config.backupDir = join(filePaths[0], BACKUP_FOLDER_NAME);
  }
  saveConfig(config);
}

/**
 * Faz o backup na pasta da nuvem; se ela não estiver disponível (Drive fechado), neste computador.
 * Se a gravação na nuvem falhar (sem espaço, sem permissão, erro do Drive), grava neste computador
 * também — e avisa a loja: um backup que falha calado só é descoberto no dia em que faz falta.
 */
function runBackup(config) {
  if (!backups) return Promise.resolve();
  backupRunning ??= (async () => {
    const cloudDir = config.backupDir && existsSync(dirname(config.backupDir)) ? config.backupDir : null;
    if (config.backupDir && !cloudDir) writeLog(`Pasta da nuvem indisponível (${config.backupDir}); backup local`);
    try {
      await backups.backup(cloudDir ?? localBackupDir, config.recoveryKey);
      backupFailureShown = false; // voltou a funcionar: um próximo problema avisa de novo
    } catch (error) {
      writeLog(`Falha no backup${cloudDir ? ' na nuvem' : ''}: ${error?.stack ?? error}`);
      let savedLocally = false;
      if (cloudDir) {
        try {
          await backups.backup(localBackupDir, config.recoveryKey);
          savedLocally = true;
        } catch (localError) {
          writeLog(`Falha também no backup local: ${localError?.stack ?? localError}`);
        }
      }
      warnBackupFailure(error, { cloud: Boolean(cloudDir), savedLocally });
    }
  })().finally(() => (backupRunning = null));
  return backupRunning;
}

let backupFailureShown = false;

/** Avisa uma vez (até o backup voltar a funcionar), sem travar o caixa. */
function warnBackupFailure(error, { cloud, savedLocally }) {
  if (backupFailureShown || !mainWindow) return;
  backupFailureShown = true;
  const detail = cloud
    ? savedLocally
      ? `Não foi possível gravar na pasta da nuvem:\n${error?.message ?? error}\n\nO backup foi salvo neste computador (${localBackupDir}), ` +
        'mas ele não protege contra a perda do computador. Confira se o Google Drive está aberto, conectado e com espaço.'
      : `Não foi possível gravar o backup nem na nuvem nem neste computador:\n${error?.message ?? error}\n\nConfira o espaço em disco e o Google Drive.`
    : `Não foi possível gravar o backup:\n${error?.message ?? error}\n\nConfira o espaço em disco.`;
  void dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'V&L Estoque',
    message: 'O backup automático falhou',
    detail: `${detail}\n\nSe continuar, gere o arquivo para o suporte (Ctrl+Shift+L).`,
    buttons: ['OK'],
  });
}

// ─── Arquivo para o suporte ──────────────────────────────────────────────────

const toGB = (bytes) => Math.round((bytes / 1024 ** 3) * 10) / 10;

/** Resumo do computador e do sistema (sem segredos: o support.mjs ainda passa tudo pelo redact). */
async function supportInfo(config) {
  const disk = await statfs(dataRoot).catch(() => null);
  const recent = [...listBackups(cloudBackupDir(config)), ...listBackups(localBackupDir)]
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
    .slice(0, 10)
    .map((b) => ({
      arquivo: b.name,
      pasta: dirname(b.path),
      data: b.modifiedAt.toISOString(),
      protegido: b.encrypted,
      tamanhoKB: Math.round(statSync(b.path).size / 1024),
    }));
  let api = 'sem resposta';
  try {
    api = `HTTP ${(await fetch(`${APP_URL}/api/settings`, { signal: AbortSignal.timeout(3000) })).status}`;
  } catch {
    /* fica "sem resposta" */
  }
  const cpu = cpus();
  return {
    versao: app.getVersion(),
    componentes: { electron: process.versions.electron, node: process.versions.node, chrome: process.versions.chrome },
    windows: `${osVersion()} ${osRelease()} (${arch()})`,
    processador: `${cpu.length} × ${cpu[0]?.model ?? '?'}`,
    memoriaGB: { total: toGB(totalmem()), livre: toGB(freemem()) },
    discoGB: disk ? { total: toGB(disk.blocks * disk.bsize), livre: toGB(disk.bavail * disk.bsize) } : null,
    pastaDeDados: dataRoot,
    abertoHaMinutos: Math.round(process.uptime() / 60),
    api,
    apiEncerrada: apiProcess?.exitCode != null ? `código ${apiProcess.exitCode}` : false,
    httpsNaRede: Boolean(lanTls),
    integracaoPdv: config?.pdvIntegration === true,
    backup: {
      pastaNuvem: config?.backupDir ?? null,
      nuvemDisponivel: Boolean(config?.backupDir && existsSync(dirname(config.backupDir))),
      chaveGuardada: Boolean(config?.recoveryKeyConfirmed),
      ultimos: recent,
    },
  };
}

/** Grava o .zip na Área de Trabalho (a loja decide para quem mandar) e devolve o caminho. */
async function createSupportFile(config) {
  const now = new Date();
  const stamp = now.toLocaleString('sv-SE').slice(0, 16).replace(/[: ]/g, '-'); // AAAA-MM-DD-HH-MM
  const target = join(app.getPath('desktop'), `suporte-vl-estoque-${stamp}.zip`);
  writeLog('Gerando arquivo para o suporte');
  writeFileSync(target, buildSupportPackage({ logsDir, info: await supportInfo(config), now }));
  writeLog(`Arquivo para o suporte salvo em ${target}`);
  return target;
}

/** Ctrl+Shift+L: mesmo arquivo do botão em Configurações, para quando a tela nem abre direito. */
async function supportFileFromShortcut(config) {
  try {
    const target = await createSupportFile(config);
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'V&L Estoque',
      message: 'Arquivo para o suporte criado',
      detail: `Salvo na Área de Trabalho:\n${target}\n\nEnvie este arquivo para o suporte. Ele não contém senhas.`,
      buttons: ['Mostrar o arquivo', 'OK'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) shell.showItemInFolder(target);
  } catch (error) {
    writeLog(`Falha ao gerar o arquivo para o suporte: ${error?.stack ?? error}`);
    dialog.showErrorBox('Não foi possível gerar o arquivo para o suporte', `${error?.message ?? error}`);
  }
}

/** O botão da tela (via preload.cjs). Só a janela do próprio sistema pode pedir. */
function registerSupportHandler(config) {
  ipcMain.handle('support:create', async (event) => {
    if (event.sender !== mainWindow?.webContents || !event.senderFrame?.url.startsWith(APP_URL)) {
      throw new Error('Origem não permitida');
    }
    const target = await createSupportFile(config);
    shell.showItemInFolder(target);
    return { fileName: basename(target) };
  });
}

async function boot() {
  Menu.setApplicationMenu(null);
  createSplash();
  try {
    const config = loadConfig();
    await startServices(config);
    shutdownBackup = () => runBackup(config);
    registerSupportHandler(config);
    await autoLoginFirstAccess(config).catch((error) => writeLog(`Login automático: ${error}`));
    await createMainWindow();
    if (restoredFrom) {
      await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'V&L Estoque',
        message: 'Dados restaurados com sucesso!',
        detail: `Backup de ${formatDate(restoredFrom)}.\nEntre com os usuários e senhas de sempre.`,
        buttons: ['OK'],
      });
    }
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.control || !input.shift) return;
      const key = input.key.toLowerCase();
      if (key === 'k') {
        event.preventDefault();
        void showRecoveryKey(config, { force: true });
      } else if (key === 'l') {
        event.preventDefault();
        void supportFileFromShortcut(config);
      }
    });
    await showRecoveryKey(config);
    await showLanNotice(config);
    await showIntegrationKey(config);
    await setupBackupFolder(config);
    void runBackup(config);
    backupTimer = setInterval(() => void runBackup(config), BACKUP_INTERVAL_MS);
    app.on('before-quit', () => clearInterval(backupTimer));
  } catch (error) {
    writeLog(`ERRO: ${error?.stack ?? error}`);
    splash?.destroy();
    dialog.showErrorBox(
      'Não foi possível iniciar o V&L Estoque',
      `${error?.message ?? error}\n\nDetalhes no arquivo de log:\n${join(logsDir, 'app.log')}`,
    );
    app.quit();
  }
}

// ─── Verificação sem janela (--smoke-test) ───────────────────────────────────

async function smokeTest() {
  const startedAt = Date.now();
  const report = { ok: false, version: app.getVersion(), dataRoot, startedAt: new Date(startedAt).toISOString() };
  try {
    const config = loadConfig();
    Object.assign(report, await startServices(config));
    // Rota pública que lê o banco (a mesma da tela de login) e a tela inicial, servida pela própria API.
    const branding = await fetch(`${APP_URL}/api/settings/branding`);
    const page = await fetch(`${APP_URL}/`);
    report.api = { status: branding.status, store: branding.ok ? (await branding.json()).name : null, web: page.status };
    if (!branding.ok) throw new Error(`A API respondeu ${branding.status}`);
    if (!page.ok || !(page.headers.get('content-type') ?? '').includes('text/html')) throw new Error(`A tela inicial respondeu ${page.status}`);
    report.data = await smokeData(dbConnection(config));
    // Homologação: entra com um usuário da loja (só nos testes do instalador; a senha nunca vai para o relatório).
    const login = process.env.VL_SMOKE_LOGIN;
    if (login) report.login = await smokeLogin(login);
    const left = await backups.pendingMigrations(MIGRATIONS_DIR);
    if (left.length || report.data.migrations.unfinished.length) {
      throw new Error(`Atualizações do banco não aplicadas: ${[...left, ...report.data.migrations.unfinished].join(', ')}`);
    }
    report.ok = true;
  } catch (error) {
    writeLog(`ERRO na verificação: ${error?.stack ?? error}`);
    report.error = `${error?.message ?? error}${error?.cause ? ` (${error.cause?.message ?? error.cause})` : ''}`;
  }
  report.durationMs = Date.now() - startedAt;
  writeSmokeReport(smoke.report ?? join(logsDir, 'verificacao.json'), report);
  writeLog(`Verificação ${report.ok ? 'concluída' : 'falhou'} em ${report.durationMs} ms`);
  await cleanup();
  cleanedUp = true;
  app.exit(report.ok ? 0 : 1);
}

/**
 * Entra pela API com "usuário:senha" e confere a auditoria com a sessão aberta (só na homologação, com
 * VL_SMOKE_LOGIN). Usuário de uma versão anterior precisa aceitar o termo novo no primeiro acesso: com
 * VL_SMOKE_ACCEPT_TERMS=1 (loja de teste), a verificação aceita por ele, como ele faria na tela.
 */
async function smokeLogin(credentials) {
  const [username, ...rest] = credentials.split(':');
  const headers = { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' };
  const response = await fetch(`${APP_URL}/api/auth/login`, { method: 'POST', headers, body: JSON.stringify({ username, password: rest.join(':') }) });
  const cookie = (response.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const result = { username, status: response.status };
  if (!response.ok) return result;
  const session = { ...headers, cookie };
  let integrity = await fetch(`${APP_URL}/api/audit/integrity`, { headers: session });
  let body = await integrity.json().catch(() => null);
  if (integrity.status === 403 && body?.code === 'TERMS_ACCEPTANCE_REQUIRED' && process.env.VL_SMOKE_ACCEPT_TERMS === '1') {
    const { termsVersion } = await (await fetch(`${APP_URL}/api/legal`)).json();
    const accepted = await fetch(`${APP_URL}/api/auth/accept-terms`, { method: 'POST', headers: session, body: JSON.stringify({ version: termsVersion }) });
    result.termsAccepted = accepted.ok;
    integrity = await fetch(`${APP_URL}/api/audit/integrity`, { headers: session });
    body = await integrity.json().catch(() => null);
  }
  return {
    ...result,
    auditIntegrity: integrity.ok ? { ok: body?.ok, problemCount: body?.problemCount } : { status: integrity.status, code: body?.code ?? null },
  };
}

// ─── Encerramento ────────────────────────────────────────────────────────────

let shutdownBackup = null;

async function cleanup() {
  writeLog('Encerrando...');
  await shutdownBackup?.(); // último backup antes de desligar o banco
  if (apiProcess && apiProcess.exitCode == null) apiProcess.kill();
  try {
    await database?.stop();
  } catch (error) {
    writeLog(`Falha ao desligar o banco: ${error}`);
  }
  writeLog('Encerrado.');
}

// Uma única instância: abrir o atalho de novo só traz a janela para frente.
if (!app.requestSingleInstanceLock()) {
  if (smoke.enabled) {
    writeSmokeReport(smoke.report ?? join(logsDir, 'verificacao.json'), { ok: false, error: 'O sistema já está aberto neste computador' });
    app.exit(1);
  } else {
    app.quit();
  }
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(smoke.enabled ? smokeTest : boot);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    if (cleanedUp) return;
    event.preventDefault();
    cleanup().finally(() => {
      cleanedUp = true;
      app.quit();
    });
  });
}
