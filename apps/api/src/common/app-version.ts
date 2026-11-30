import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Versão do sistema: a do package.json mais próximo (apps/api em desenvolvimento; a raiz do pacote
 * no app instalado, que recebe a versão do desktop). Todas são iguais (scripts/check-versions.mjs).
 */
function findVersion(start: string): string {
  for (let dir = start; ; dir = dirname(dir)) {
    const file = join(dir, 'package.json');
    if (existsSync(file)) {
      const { version } = JSON.parse(readFileSync(file, 'utf8')) as { version?: string };
      if (version) return version;
    }
    if (dirname(dir) === dir) return '0.0.0';
  }
}

export const APP_VERSION = process.env.APP_VERSION || findVersion(__dirname);
