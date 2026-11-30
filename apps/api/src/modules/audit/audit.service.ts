import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { hkdfSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { env } from '../../config/env';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Paginated, PaginationQueryDto, toSkipTake } from '../../common/pagination';
import {
  Anchor,
  anchorMac,
  ChainProblem,
  chainHash,
  GENESIS_HASH,
  sameHex,
  verifyBatch,
} from './domain/audit-chain';

export interface AuditEntry {
  userId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  details?: Prisma.InputJsonValue;
  ip?: string;
}

export type AnchorStatus = 'ok' | 'missing' | 'invalid' | 'mismatch' | 'disabled';

export interface IntegrityReport {
  ok: boolean;
  checkedAt: string;
  /** Registros conferidos na cadeia. */
  checked: number;
  lastSeq: number;
  /** Registros anteriores à cadeia (gravados antes desta versão). */
  legacy: number;
  anchor: AnchorStatus;
  problems: ChainProblem[];
  /** Total de problemas (a lista traz só os primeiros). */
  problemCount: number;
}

const MAX_PROBLEMS = 50;
export const TAMPERING_ACTION = 'audit.tampering-detected';
/** Primeiro elo: guarda quantos registros antigos (sem elo) existiam quando a cadeia começou. */
export const CHAIN_START_ACTION = 'audit.chain-start';
const BATCH = 1000;
/** Chave do lock que enfileira as gravações da auditoria (um elo por vez). */
const CHAIN_LOCK = 727_001;

/** Normaliza como o banco devolve: sem undefined, datas em texto. */
const normalizeDetails = (details: Prisma.InputJsonValue | undefined) =>
  details === undefined ? null : (JSON.parse(JSON.stringify(details)) as Prisma.InputJsonValue | null);

/** Registro de quem fez o quê e quando — essencial para investigar diferenças de estoque. */
@Injectable()
export class AuditService implements OnModuleInit {
  private readonly logger = new Logger(AuditService.name);
  private readonly key = Buffer.from(
    env.AUDIT_SECRET
      ? hkdfSync('sha256', env.AUDIT_SECRET, 'vl-estoque', 'audit-chain', 32)
      : hkdfSync('sha256', env.JWT_SECRET, 'vl-estoque', 'audit-chain', 32),
  );
  private anchoredSeq = 0;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Ao iniciar, confere o último elo guardado fora do banco. Se ele não existir mais (registros apagados
   * com o sistema desligado), guarda a prova numa cópia do arquivo e registra o alerta na própria auditoria
   * antes que novas gravações substituam a âncora.
   */
  async onModuleInit() {
    const file = env.AUDIT_ANCHOR_FILE;
    const anchor = this.readAnchor();
    if (!file || !anchor) return;
    try {
      const row = await this.prisma.auditLog.findUnique({ where: { seq: anchor.seq }, select: { hash: true } });
      if (row?.hash && sameHex(row.hash, anchor.hash)) {
        this.anchoredSeq = anchor.seq;
        return;
      }
      const last = await this.prisma.auditLog.aggregate({ _max: { seq: true } });
      const copy = `${file}.alerta-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      copyFileSync(file, copy);
      this.logger.error(`Auditoria alterada fora do sistema: o elo nº ${anchor.seq} não confere (cópia em ${copy})`);
      await this.log({
        action: TAMPERING_ACTION,
        entity: 'audit',
        details: { expectedSeq: anchor.seq, lastSeq: last._max.seq ?? 0, found: Boolean(row) },
      });
    } catch (error) {
      this.logger.error('Falha ao conferir a âncora da auditoria', error as Error);
    }
  }

  /**
   * Registro de operação administrativa (login, cadastros, configurações), gravado depois dela:
   * se a auditoria falhar, a operação já feita continua valendo e a falha vai para o log.
   */
  async log(entry: AuditEntry): Promise<void> {
    try {
      this.anchor(await this.prisma.$transaction((tx) => this.logInTransaction(tx, entry)));
    } catch (error) {
      this.logger.error(`Falha ao registrar auditoria (${entry.action})`, error as Error);
    }
  }

  /**
   * Registro gravado na mesma transação da operação (venda, devolução, caixa, fiado, nota, contas):
   * ou os dois ficam gravados, ou nenhum — não existe operação de dinheiro ou estoque sem o seu registro.
   *
   * Chame como o ÚLTIMO passo da transação: a trava da cadeia (um elo por vez) fica com ela até o fim,
   * e pegá-la depois de todas as travas de negócio é o que impede deadlock (ver common/prisma/locks.ts).
   * Depois do commit, passe o resultado para `anchor`.
   */
  async logInTransaction(tx: Prisma.TransactionClient, ...entries: AuditEntry[]): Promise<{ seq: number; hash: string }> {
    // Um elo por vez: duas gravações simultâneas não podem apontar para o mesmo anterior.
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${CHAIN_LOCK})`);
    let last = await tx.auditLog.findFirst({
      where: { seq: { not: null } },
      orderBy: { seq: 'desc' },
      select: { seq: true, hash: true },
    });
    if (!last) {
      // Cadeia nova: o primeiro elo fixa a quantidade de registros antigos. Um registro sem elo
      // inserido depois (direto no banco) muda essa conta e aparece na conferência.
      const legacyCount = await tx.auditLog.count({ where: { seq: null } });
      last = await this.append(tx, null, {
        action: CHAIN_START_ACTION,
        entity: 'audit',
        details: { legacyCount },
      });
    }
    let link = last as { seq: number; hash: string };
    for (const entry of entries) link = await this.append(tx, link, entry);
    return link;
  }

  /** Atualiza a âncora fora do banco com o último elo — só depois do commit (senão apontaria para um elo desfeito). */
  anchor(link: { seq: number; hash: string } | null | undefined) {
    if (link) this.writeAnchor(link.seq, link.hash);
  }

  private async append(
    tx: Prisma.TransactionClient,
    last: { seq: number | null; hash: string | null } | null,
    entry: AuditEntry,
  ): Promise<{ seq: number; hash: string }> {
    const seq = (last?.seq ?? 0) + 1;
    const details = normalizeDetails(entry.details);
    const record = {
      seq,
      userId: entry.userId ?? null,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId ?? null,
      details,
      createdAt: new Date(),
    };
    const hash = chainHash(this.key, last?.hash ?? GENESIS_HASH, record);
    await tx.auditLog.create({ data: { ...record, details: details ?? Prisma.DbNull, ip: entry.ip, hash } });
    return { seq, hash };
  }

  async list(query: PaginationQueryDto & { action?: string }): Promise<Paginated<unknown>> {
    const where: Prisma.AuditLogWhereInput = query.action ? { action: query.action } : {};
    const [items, total] = await this.prisma.$transaction([
      this.prisma.auditLog.findMany({
        where,
        ...toSkipTake(query),
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          action: true,
          entity: true,
          entityId: true,
          details: true,
          ip: true,
          createdAt: true,
          seq: true,
          user: { select: { name: true, username: true } },
        },
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return { items, total, page: query.page, pageSize: query.pageSize };
  }

  /** Confere a cadeia inteira e o último elo guardado fora do banco. */
  async verify(): Promise<IntegrityReport> {
    const problems: ChainProblem[] = [];
    let last = { seq: 0, hash: GENESIS_HASH };
    let checked = 0;
    let chainStart: { action: string; details: unknown } | null = null;

    for (;;) {
      const rows = await this.prisma.auditLog.findMany({
        where: { seq: { gt: last.seq } },
        orderBy: { seq: 'asc' },
        take: BATCH,
        select: { id: true, seq: true, hash: true, userId: true, action: true, entity: true, entityId: true, details: true, createdAt: true },
      });
      if (!rows.length) break;
      if (!chainStart && rows[0].seq === 1) chainStart = rows[0];
      last = verifyBatch(
        this.key,
        rows.map((row) => ({ ...row, seq: row.seq!, hash: row.hash ?? '' })),
        last,
        problems,
      );
      checked += rows.length;
      if (rows.length < BATCH) break;
    }

    // Registros sem elo: só podem ser os que já existiam quando a cadeia começou (a conta está no 1º elo, assinado).
    const legacy = await this.prisma.auditLog.count({ where: { seq: null } });
    if (checked > 0) {
      const expected =
        chainStart?.action === CHAIN_START_ACTION
          ? Number((chainStart.details as { legacyCount?: unknown } | null)?.legacyCount)
          : NaN;
      if (!Number.isInteger(expected)) {
        problems.push({
          kind: 'gap',
          seq: 1,
          id: null,
          createdAt: null,
          message: 'O primeiro registro da cadeia foi apagado ou trocado',
        });
      } else if (legacy !== expected) {
        problems.push({
          kind: 'outside-chain',
          seq: null,
          id: null,
          createdAt: null,
          message:
            legacy > expected
              ? `${legacy - expected} registro(s) gravado(s) direto no banco, por fora do sistema`
              : `${expected - legacy} registro(s) antigo(s) apagado(s) direto no banco`,
        });
      }
    }

    const alerts = await this.prisma.auditLog.findMany({
      where: { action: TAMPERING_ACTION },
      orderBy: { createdAt: 'desc' },
      take: MAX_PROBLEMS,
      select: { id: true, seq: true, createdAt: true, details: true },
    });
    for (const alert of alerts) {
      const details = (alert.details ?? {}) as { expectedSeq?: number; lastSeq?: number };
      problems.push({
        kind: 'anchor',
        seq: alert.seq,
        id: alert.id,
        createdAt: alert.createdAt.toISOString(),
        message: `Ao iniciar, o sistema percebeu registros apagados com ele desligado (esperava até o nº ${details.expectedSeq}, havia até o nº ${details.lastSeq})`,
      });
    }

    const anchor = await this.checkAnchor(last, problems);

    return {
      ok: problems.length === 0,
      checkedAt: new Date().toISOString(),
      checked,
      lastSeq: last.seq,
      legacy,
      anchor,
      problems: problems.slice(0, MAX_PROBLEMS),
      problemCount: problems.length,
    };
  }

  // ─── Âncora fora do banco ──────────────────────────────────────────────────

  /**
   * Guarda o último elo num arquivo fora do banco. Sem ele, apagar os registros mais recentes
   * (o fim da cadeia) não deixaria rastro.
   */
  private writeAnchor(seq: number, hash: string) {
    const file = env.AUDIT_ANCHOR_FILE;
    if (!file || seq <= this.anchoredSeq) return;
    try {
      const anchor: Anchor = { seq, hash, mac: anchorMac(this.key, seq, hash) };
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(anchor), 'utf8');
      renameSync(`${file}.tmp`, file);
      this.anchoredSeq = seq;
    } catch (error) {
      this.logger.error('Falha ao gravar a âncora da auditoria', error as Error);
    }
  }

  private readAnchor(): Anchor | null {
    const file = env.AUDIT_ANCHOR_FILE;
    if (!file || !existsSync(file)) return null;
    try {
      const anchor = JSON.parse(readFileSync(file, 'utf8')) as Anchor;
      const valid =
        Number.isInteger(anchor?.seq) &&
        typeof anchor.hash === 'string' &&
        typeof anchor.mac === 'string' &&
        sameHex(anchorMac(this.key, anchor.seq, anchor.hash), anchor.mac);
      return valid ? anchor : null;
    } catch {
      return null;
    }
  }

  private async checkAnchor(last: { seq: number; hash: string }, problems: ChainProblem[]): Promise<AnchorStatus> {
    const file = env.AUDIT_ANCHOR_FILE;
    if (!file) return 'disabled';
    if (!existsSync(file)) return last.seq === 0 ? 'ok' : 'missing';
    const anchor = this.readAnchor();
    if (!anchor) return 'invalid';

    const row = await this.prisma.auditLog.findUnique({ where: { seq: anchor.seq }, select: { hash: true } });
    // Conferido pelo próprio elo (e não por last.seq): um registro gravado durante a conferência não é alarme falso.
    if (!row?.hash || !sameHex(row.hash, anchor.hash)) {
      problems.push({
        kind: 'anchor',
        seq: anchor.seq,
        id: null,
        createdAt: null,
        message:
          !row && anchor.seq > last.seq
            ? `Os últimos ${anchor.seq - last.seq} registro(s) da auditoria foram apagados (o último era o nº ${anchor.seq})`
            : `O registro nº ${anchor.seq} não é mais o mesmo que foi gravado`,
      });
      return 'mismatch';
    }
    // A âncora pode estar um pouco atrás das gravações em andamento: basta o elo dela conferir.
    return 'ok';
  }
}
