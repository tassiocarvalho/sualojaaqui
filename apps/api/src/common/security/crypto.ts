import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { env } from '../../config/env';

/**
 * Criptografia de segredos guardados no banco (ex.: senha do e-mail de envio), com AES-256-GCM.
 *
 * - v2: chave derivada do DATA_SECRET. No app desktop, ele vem da chave de recuperação do backup, então
 *   o banco restaurado num computador novo (com a mesma chave de recuperação) continua legível.
 * - v1 (formato anterior): chave derivada do JWT_SECRET, que é diferente em cada instalação. Ainda é
 *   lido, e quem lê regrava em v2 (`needsReencryption`) para o próximo backup já levar o formato novo.
 * Sem DATA_SECRET (servidor sem o app desktop), tudo continua em v1.
 */
const derive = (secret: string) => Buffer.from(hkdfSync('sha256', secret, 'vl-estoque', 'settings-encryption', 32));
const legacyKey = derive(env.JWT_SECRET);
const dataKey = env.DATA_SECRET ? derive(env.DATA_SECRET) : null;

export function encryptSecret(plain: string): string {
  const [version, key] = dataKey ? ['v2', dataKey] : ['v1', legacyKey];
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [version, iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

/** Devolve undefined se o valor não puder ser lido (ex.: formato v1 de outra instalação). */
export function decryptSecret(encoded: string | undefined): string | undefined {
  const [version, iv, tag, data] = encoded?.split(':') ?? [];
  const key = version === 'v2' ? dataKey : version === 'v1' ? legacyKey : null;
  if (!key || !iv || !tag || !data) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

/** Valor no formato antigo que pode passar para o novo (há DATA_SECRET). */
export const needsReencryption = (encoded: string | undefined) => Boolean(dataKey && encoded?.startsWith('v1:'));
