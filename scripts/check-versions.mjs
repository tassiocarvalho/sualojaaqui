/**
 * Confere que o projeto inteiro tem uma versão só (a da raiz) e que ela está no CHANGELOG.md.
 * Roda junto com o lint (e no CI). Para mudar a versão de tudo de uma vez:
 *   npm run version:set -- 1.5.0
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));

const expected = read('package.json').version;
const problems = [];
for (const workspace of read('package.json').workspaces) {
  const { name, version } = read(join(workspace, 'package.json'));
  if (version !== expected) problems.push(`${name} (${workspace}) está em ${version}, a raiz em ${expected}`);
}
const lock = read('package-lock.json');
for (const path of ['', ...read('package.json').workspaces]) {
  const version = lock.packages?.[path]?.version;
  if (version !== expected) problems.push(`package-lock.json: ${path || 'raiz'} está em ${version}`);
}
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
if (!new RegExp(`^## ${expected.replace(/\./g, '\\.')}\\b`, 'm').test(changelog)) {
  problems.push(`CHANGELOG.md não tem a seção "## ${expected}"`);
}

if (problems.length) {
  console.error(`Versões desencontradas:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  console.error('Use: npm run version:set -- <versão> (e descreva a versão no CHANGELOG.md)');
  process.exit(1);
}
console.log(`Versão ${expected} em todo o projeto`);
