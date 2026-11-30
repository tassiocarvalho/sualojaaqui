/**
 * Criptografia dos backups (AES-256-GCM) e chave de recuperação.
 *
 * A chave de recuperação (160 bits aleatórios) é mostrada ao dono uma vez para ele guardar fora do
 * computador. Dela saem duas chaves: a que cifra os backups e a da cadeia de integridade da auditoria.
 * O GCM autentica o arquivo: um backup alterado no Google Drive (mesmo 1 byte) é recusado na restauração.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O, 1/I: fácil de ler e digitar
const KEY_BYTES = 20;
const MAGIC = Buffer.from('VLBK', 'ascii');
const VERSION = 2;
const HEADER_BYTES = MAGIC.length + 1 + 4; // magic + versão + identificador da chave
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function generateRecoveryKey() {
  return randomBytes(KEY_BYTES).toString('base64');
}

/** 20 bytes → 32 caracteres em 8 grupos: "ABCD-EFGH-...". */
export function formatRecoveryKey(base64) {
  const bytes = Buffer.from(base64, 'base64');
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join('-');
}

/** Aceita a chave digitada com ou sem hífens/espaços e em minúsculas. Devolve null se inválida. */
export function parseRecoveryKey(text) {
  const clean = String(text ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '');
  if (clean.length !== 32) return null;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) return null;
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return bytes.length === KEY_BYTES ? Buffer.from(bytes).toString('base64') : null;
}

const derive = (recoveryKey, info) =>
  Buffer.from(hkdfSync('sha256', Buffer.from(recoveryKey, 'base64'), 'vl-estoque-backup', info, 32));

export const backupEncryptionKey = (recoveryKey) => derive(recoveryKey, 'backup-encryption');

/** Segredo da cadeia da auditoria (texto, para a variável AUDIT_SECRET da API). */
export const auditSecret = (recoveryKey) => derive(recoveryKey, 'audit-chain').toString('base64url');

/**
 * Chave dos segredos guardados no banco, como a senha do e-mail (variável DATA_SECRET da API).
 * Vem da chave de recuperação: depois de restaurar o backup num computador novo, continuam legíveis.
 */
export const dataSecret = (recoveryKey) => derive(recoveryKey, 'data-encryption').toString('base64url');

const keyId = (key) => createHash('sha256').update(key).update('key-id').digest().subarray(0, 4);

export const isEncryptedBackup = (buffer) => buffer.length > HEADER_BYTES && buffer.subarray(0, 4).equals(MAGIC);

export function encryptBackup(plain, recoveryKey) {
  const key = backupEncryptionKey(recoveryKey);
  const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), keyId(key)]);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([header, iv, cipher.getAuthTag(), data]);
}

export class BackupKeyError extends Error {}
export class BackupTamperedError extends Error {}

/** A chave confere com o arquivo? (sem decifrar: serve para avisar "chave errada" na hora). */
export function backupMatchesKey(buffer, recoveryKey) {
  return isEncryptedBackup(buffer) && buffer.subarray(5, 9).equals(keyId(backupEncryptionKey(recoveryKey)));
}

export function decryptBackup(buffer, recoveryKey) {
  if (!isEncryptedBackup(buffer)) throw new BackupTamperedError('O arquivo não é um backup protegido');
  if (buffer[4] !== VERSION) throw new BackupTamperedError(`Versão de backup desconhecida (${buffer[4]})`);
  if (!backupMatchesKey(buffer, recoveryKey)) throw new BackupKeyError('A chave de recuperação não é a deste backup');
  const header = buffer.subarray(0, HEADER_BYTES);
  const iv = buffer.subarray(HEADER_BYTES, HEADER_BYTES + IV_BYTES);
  const tag = buffer.subarray(HEADER_BYTES + IV_BYTES, HEADER_BYTES + IV_BYTES + TAG_BYTES);
  const data = buffer.subarray(HEADER_BYTES + IV_BYTES + TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', backupEncryptionKey(recoveryKey), iv);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new BackupTamperedError('O backup foi alterado ou está corrompido');
  }
}
