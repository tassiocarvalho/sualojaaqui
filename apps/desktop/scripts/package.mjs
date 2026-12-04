/**
 * Gera o instalador do Windows (VL-Estoque-Setup-<versão>.exe).
 *
 *   npm run dist -w @vl/desktop
 *   node scripts/package.mjs --skip-prepare   (reaproveita a pasta "stage" já montada)
 *
 * 1. compila a API e as telas;
 * 2. monta uma pasta "stage" só com o necessário para rodar (sem código-fonte nem ferramentas de desenvolvimento);
 * 3. instala as dependências de produção nessa pasta, nas versões exatas do package-lock.json da raiz
 *    (as mesmas dos testes): o lockfile do app sai dele (stage-lock.mjs) e "npm ci" instala só o que está nele;
 * 4. empacota com o electron-builder (instalador NSIS) e grava o SHA-256 do instalador em release/SHA256.txt.
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arch, build, Platform } from 'electron-builder';
import { stageLockfile } from './stage-lock.mjs';

const desktopDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(desktopDir, '..', '..');
const apiDir = join(repoRoot, 'apps', 'api');
const webDir = join(repoRoot, 'apps', 'web');
const stageDir = join(desktopDir, '.stage');
const releaseDir = join(desktopDir, 'release');

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const run = (command, cwd = repoRoot) => execSync(command, { cwd, stdio: 'inherit' });
const step = (message) => console.log(`\n▶ ${message}\n`);
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const desktopPkg = readJson(join(desktopDir, 'package.json'));
const apiPkg = readJson(join(apiDir, 'package.json'));
const rootPkg = readJson(join(repoRoot, 'package.json'));

if (!process.argv.includes('--skip-prepare')) {
  step('Compilando API e telas');
  run('npm run build');

  step('Montando a pasta do aplicativo');
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  cpSync(join(desktopDir, 'src'), join(stageDir, 'desktop'), { recursive: true });
  cpSync(join(apiDir, 'dist'), join(stageDir, 'api', 'dist'), { recursive: true });
  cpSync(join(apiDir, 'prisma', 'schema.prisma'), join(stageDir, 'api', 'prisma', 'schema.prisma'));
  cpSync(join(apiDir, 'prisma', 'migrations'), join(stageDir, 'api', 'prisma', 'migrations'), { recursive: true });
  cpSync(join(webDir, 'dist'), join(stageDir, 'web', 'dist'), { recursive: true });

  // Dependências de produção: as da API + banco embutido + CLI do Prisma (aplica as migrations).
  const pick = (name) => apiPkg.dependencies[name] ?? apiPkg.devDependencies[name];
  const stagePkg = {
    name: 'vl-estoque',
    productName: 'VL Estoque',
    version: desktopPkg.version,
    description: desktopPkg.description,
    author: desktopPkg.author,
    main: 'desktop/main.mjs',
    dependencies: {
      ...apiPkg.dependencies,
      'embedded-postgres': pick('embedded-postgres'),
      pg: pick('pg'),
      prisma: pick('prisma'),
    },
    overrides: rootPkg.overrides,
    allowScripts: rootPkg.allowScripts,
  };
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify(stagePkg, null, 2));
  const lock = stageLockfile(readJson(join(repoRoot, 'package-lock.json')), {
    name: stagePkg.name,
    version: stagePkg.version,
    dependencies: stagePkg.dependencies,
  });
  writeFileSync(join(stageDir, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);

  step(`Instalando dependências de produção (${Object.keys(lock.packages).length - 1} pacotes do package-lock.json da raiz)`);
  run('npm ci --omit=dev --no-fund --no-audit', stageDir);
  console.log(`Lockfile do app: sha256 ${sha256(join(stageDir, 'package-lock.json'))}`);
  run('npx prisma generate --schema api/prisma/schema.prisma', stageDir);
}

step('Gerando o instalador');
await build({
  targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
  config: {
    appId: 'br.com.vl.estoque',
    productName: 'VL Estoque',
    copyright: `© ${new Date().getFullYear()} V&L Mercadinho e Panificadora`,
    electronVersion: desktopPkg.devDependencies.electron,
    directories: { app: stageDir, output: releaseDir, buildResources: join(desktopDir, 'build') },
    asar: false, // binários do PostgreSQL e do Prisma precisam ficar acessíveis no disco
    npmRebuild: false, // módulos nativos usam N-API (compatíveis com o Node do Electron)
    files: ['**/*'],
    // O electron-builder ignora pastas ocultas em node_modules; o cliente gerado do Prisma vive em .prisma/.
    afterPack: async ({ appOutDir }) => {
      cpSync(join(stageDir, 'node_modules', '.prisma'), join(appOutDir, 'resources', 'app', 'node_modules', '.prisma'), {
        recursive: true,
      });
    },
    win: { icon: join(desktopDir, 'build', 'icon.ico') },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: 'VL Estoque',
      uninstallDisplayName: 'VL Estoque',
      artifactName: 'VL-Estoque-Setup-${version}.${ext}',
      installerLanguages: ['pt_BR'],
      language: '1046',
      deleteAppDataOnUninstall: false, // os dados do estoque ficam preservados ao desinstalar
    },
  },
});

const setup = join(releaseDir, `VL-Estoque-Setup-${desktopPkg.version}.exe`);
if (existsSync(setup)) {
  // O hash identifica o arquivo homologado: é o que se confere antes de entregar à loja.
  const hash = sha256(setup);
  writeFileSync(join(releaseDir, 'SHA256.txt'), `${hash}  VL-Estoque-Setup-${desktopPkg.version}.exe\n`);
  console.log(`\n✅ Instalador gerado: ${setup}\n   SHA-256 ${hash}\n`);
} else {
  console.log(`\n✅ Instalador gerado em ${releaseDir}\n`);
}
