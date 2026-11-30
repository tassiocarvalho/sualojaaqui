import { afterEach, describe, expect, it, vi } from 'vitest';

/** Carrega o módulo de criptografia como numa instalação com estes segredos. */
async function installation(secrets: { JWT_SECRET: string; DATA_SECRET?: string }) {
  vi.resetModules();
  vi.doMock('../../config/env', () => ({ env: secrets }));
  return import('./crypto');
}

const RECOVERY_DERIVED = 'segredo-de-dados-derivado-da-chave-de-recuperacao';

describe('segredos guardados no banco', () => {
  afterEach(() => vi.doUnmock('../../config/env'));

  it('com a chave de dados, o banco restaurado em outra instalação continua legível', async () => {
    const oldPc = await installation({ JWT_SECRET: 'jwt-do-computador-antigo-0123456789abcdef', DATA_SECRET: RECOVERY_DERIVED });
    const stored = oldPc.encryptSecret('senha-do-email');
    expect(stored.startsWith('v2:')).toBe(true);

    // Computador novo: JWT_SECRET novo, mesma chave de recuperação (restaurou o backup com ela).
    const newPc = await installation({ JWT_SECRET: 'jwt-do-computador-novo-fedcba9876543210', DATA_SECRET: RECOVERY_DERIVED });
    expect(newPc.decryptSecret(stored)).toBe('senha-do-email');
  });

  it('formato antigo: lido na própria instalação e marcado para regravar no formato novo', async () => {
    const before = await installation({ JWT_SECRET: 'jwt-desta-instalacao-0123456789abcdef' });
    const legacy = before.encryptSecret('senha-antiga');
    expect(legacy.startsWith('v1:')).toBe(true);
    expect(before.needsReencryption(legacy)).toBe(false); // sem chave de dados não há para onde migrar

    const upgraded = await installation({ JWT_SECRET: 'jwt-desta-instalacao-0123456789abcdef', DATA_SECRET: RECOVERY_DERIVED });
    expect(upgraded.decryptSecret(legacy)).toBe('senha-antiga');
    expect(upgraded.needsReencryption(legacy)).toBe(true);
    expect(upgraded.needsReencryption(upgraded.encryptSecret('x'))).toBe(false);
  });

  it('chave errada ou valor alterado: não lê (sem erro)', async () => {
    const a = await installation({ JWT_SECRET: 'jwt-a-0123456789abcdef0123456789', DATA_SECRET: RECOVERY_DERIVED });
    const stored = a.encryptSecret('segredo');
    const b = await installation({ JWT_SECRET: 'jwt-b-0123456789abcdef0123456789', DATA_SECRET: 'outra-chave-de-recuperacao-0123456789abcdef' });
    expect(b.decryptSecret(stored)).toBeUndefined();
    expect(a.decryptSecret(stored.slice(0, -4) + 'AAAA')).toBeUndefined();
  });
});
