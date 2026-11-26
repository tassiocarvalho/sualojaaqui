import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Cadeia de integridade da auditoria.
 *
 * Cada registro guarda um HMAC-SHA256 calculado sobre o seu conteúdo e o HMAC do registro anterior.
 * Quem altera um registro, apaga um do meio ou insere um falso direto no banco quebra a cadeia, a não
 * ser que conheça a chave (que não fica no banco). O IP fica de fora porque a LGPD manda apagá-lo.
 */

export const GENESIS_HASH = '0'.repeat(64);

export interface ChainRecord {
  seq: number;
  userId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  details: unknown;
  createdAt: Date;
}

/**
 * JSON com as chaves em ordem alfabética: o PostgreSQL (jsonb) reordena as chaves ao gravar,
 * então o texto precisa ser o mesmo na gravação e na conferência.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

export function chainHash(key: Buffer, prevHash: string, record: ChainRecord): string {
  const payload = canonicalJson({
    v: 1,
    seq: record.seq,
    prev: prevHash,
    userId: record.userId ?? null,
    action: record.action,
    entity: record.entity,
    entityId: record.entityId ?? null,
    details: record.details ?? null,
    createdAt: record.createdAt.toISOString(),
  });
  return createHmac('sha256', key).update(payload).digest('hex');
}

export interface Anchor {
  seq: number;
  hash: string;
  mac: string;
}

export function anchorMac(key: Buffer, seq: number, hash: string): string {
  return createHmac('sha256', key).update(`anchor:${seq}:${hash}`).digest('hex');
}

export function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

export type ChainProblemKind = 'altered' | 'gap' | 'outside-chain' | 'anchor';

export interface ChainProblem {
  kind: ChainProblemKind;
  seq: number | null;
  id: string | null;
  createdAt: string | null;
  message: string;
}

export interface StoredRecord extends ChainRecord {
  id: string;
  hash: string;
}

/**
 * Confere um trecho da cadeia, em ordem de seq. Recebe o último elo já conferido
 * (para processar em lotes) e devolve o novo último elo.
 */
export function verifyBatch(
  key: Buffer,
  records: StoredRecord[],
  previous: { seq: number; hash: string },
  problems: ChainProblem[],
): { seq: number; hash: string } {
  let last = previous;
  for (const record of records) {
    if (record.seq !== last.seq + 1) {
      // O elo anterior sumiu: não dá para conferir este registro contra ele, e o buraco já é o problema.
      problems.push({
        kind: 'gap',
        seq: record.seq,
        id: record.id,
        createdAt: record.createdAt.toISOString(),
        message:
          record.seq > last.seq + 1
            ? `Faltam ${record.seq - last.seq - 1} registro(s) entre o nº ${last.seq} e o nº ${record.seq} (apagados)`
            : `Número repetido ou fora de ordem (${record.seq})`,
      });
    } else if (!sameHex(chainHash(key, last.hash, record), record.hash)) {
      problems.push({
        kind: 'altered',
        seq: record.seq,
        id: record.id,
        createdAt: record.createdAt.toISOString(),
        message: `O registro nº ${record.seq} foi alterado depois de gravado`,
      });
    }
    last = { seq: record.seq, hash: record.hash };
  }
  return last;
}
