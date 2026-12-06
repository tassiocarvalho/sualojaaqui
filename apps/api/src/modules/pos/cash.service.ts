import { HttpStatus, Injectable } from '@nestjs/common';
import { CashMovementType, CashSessionStatus, DiscardedOperationKind, PaymentKind, Prisma, SaleStatus } from '@prisma/client';
import { AuthUser } from '../../common/auth/auth-user';
import { hasPermission, Permission } from '../../common/auth/permissions';
import { toNumber } from '../../common/decimal';
import { AppException, badRequest, ErrorCode, notFound } from '../../common/errors';
import { toJson } from '../../common/json';
import { Paginated, toSkipTake } from '../../common/pagination';
import { assertNotDiscarded, markDiscarded } from '../../common/prisma/discarded';
import { lockCashSessionRow, lockOperation, POS_TRANSACTION, transactionWithRetry } from '../../common/prisma/locks';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { cashDifference, CashSummary, normalizeCashSummary, summarizeCashSession } from './domain/cash-summary';
import { CashMovementDto, CloseCashDto, ListCashSessionsQueryDto, OpenCashDto, TransferCashDto } from './pos.dto';
import { SupervisorAuthorizationService } from './supervisor-authorization.service';

const person = { select: { id: true, name: true } } as const;

const sessionInclude = {
  openedBy: person,
  closedBy: person,
  movements: {
    orderBy: { createdAt: 'asc' },
    include: { user: person, authorizedBy: person },
  },
  transfers: { orderBy: { createdAt: 'asc' }, include: { user: person, authorizedBy: person } },
} satisfies Prisma.CashSessionInclude;

type SessionWithRelations = Prisma.CashSessionGetPayload<{ include: typeof sessionInclude }>;

const movementInclude = {
  user: person,
  authorizedBy: person,
  session: { select: { terminal: true } },
} satisfies Prisma.CashMovementInclude;

type MovementWithRelations = Prisma.CashMovementGetPayload<{ include: typeof movementInclude }>;

const transferInclude = {
  user: person,
  authorizedBy: person,
  session: { select: { terminal: true } },
} satisfies Prisma.CashTransferInclude;

type TransferWithRelations = Prisma.CashTransferGetPayload<{ include: typeof transferInclude }>;

/** O Prisma fora de transação ou o cliente de uma transação aberta. */
type Db = Prisma.TransactionClient;

const cashClosed = (message = 'Este caixa já foi fechado') =>
  new AppException(HttpStatus.CONFLICT, message, ErrorCode.CASH_CLOSED);

/** Sem identificação (deviceId ausente): a tela é de uma versão anterior, guardada no navegador. */
const cashOtherDevice = (deviceId?: string) =>
  new AppException(
    HttpStatus.CONFLICT,
    deviceId
      ? 'Este turno está com outro aparelho: o que mexe no dinheiro da gaveta (sangria, suprimento, devolução e recebimento de fiado em dinheiro) e o fechamento são feitos nele. Para fazer aqui, transfira o turno para este aparelho (com um supervisor e a gaveta contada).'
      : 'Esta tela é de uma versão anterior do sistema e não identifica o aparelho. Atualize a página (F5) e tente de novo.',
    ErrorCode.CASH_OTHER_DEVICE,
  );

const cents = (value: number) => Math.round(value * 100);
const money = (value: number) => `R$ ${value.toFixed(2).replace('.', ',')}`;

const cashChanged = (expectedCash: number) =>
  new AppException(
    HttpStatus.CONFLICT,
    `O dinheiro esperado na gaveta mudou enquanto ela era contada (agora ${money(expectedCash)}). Confira a gaveta de novo.`,
    ErrorCode.CASH_CHANGED,
    { expectedCash },
  );

/**
 * O pedido vem do aparelho responsável pelo turno? Turno sem aparelho (aberto antes desta regra): qualquer um.
 * Num turno com aparelho, um pedido sem identificação (caixa de versão anterior) não: não se sabe de onde vem.
 */
const heldBy = (holder: string | null, deviceId: string | undefined) => holder === null || holder === deviceId;

/** O turno visto pelo aparelho que pergunta: com ele, com outro ou sem aparelho (aberto antes desta regra). */
const deviceRelation = (holder: string | null, deviceId: string | undefined) =>
  holder === null ? ('unassigned' as const) : holder === deviceId ? ('this' as const) : ('other' as const);

const transferLine = (transfer: SessionWithRelations['transfers'][number]) => ({
  id: transfer.id,
  expectedCash: toNumber(transfer.expectedCash),
  countedCash: toNumber(transfer.countedCash),
  difference: toNumber(transfer.difference),
  note: transfer.note,
  user: transfer.user,
  authorizedBy: transfer.authorizedBy,
  createdAt: transfer.createdAt,
});

@Injectable()
export class CashService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly authorization: SupervisorAuthorizationService,
  ) {}

  /** Turno aberto do terminal (com o resumo em tempo real e se ele está com este aparelho) ou null. */
  async current(terminal: string, deviceId?: string) {
    let session = await this.prisma.cashSession.findFirst({
      where: { terminal, status: CashSessionStatus.OPEN },
      include: sessionInclude,
    });
    // Turno aberto antes da regra de aparelho: o primeiro aparelho que abre a tela do caixa fica com ele
    // (o aparelho com um lançamento pendente está com a tela aberta), e não o primeiro que tenta fechar.
    if (session && session.deviceId === null && deviceId) {
      await this.claim(this.prisma, session.id, deviceId);
      session = await this.prisma.cashSession.findUnique({ where: { id: session.id }, include: sessionInclude });
    }
    return session ? this.toView(session, await this.summarize(session), deviceId) : null;
  }

  /** O turno fica com o aparelho que o abriu (ver CashSession.deviceId). */
  async open(dto: OpenCashDto, user: AuthUser, ip: string, deviceId?: string) {
    const existing = await this.prisma.cashSession.findFirst({
      where: { terminal: dto.terminal, status: CashSessionStatus.OPEN },
    });
    if (existing) throw badRequest(`O terminal "${dto.terminal}" já tem um caixa aberto`);

    let session: SessionWithRelations;
    try {
      // O caixa e o registro da abertura na auditoria são gravados juntos (ou nenhum).
      const opened = await this.prisma.$transaction(async (tx) => {
        const created = await tx.cashSession.create({
          data: { terminal: dto.terminal, openingAmount: dto.openingAmount, openedById: user.id, deviceId: deviceId ?? null },
          include: sessionInclude,
        });
        const link = await this.audit.logInTransaction(tx, {
          userId: user.id,
          action: 'cash.open',
          entity: 'cash',
          entityId: created.id,
          details: { terminal: dto.terminal, openingAmount: dto.openingAmount },
          ip,
        });
        return { created, link };
      }, POS_TRANSACTION);
      this.audit.anchor(opened.link);
      session = opened.created;
    } catch (error) {
      // Dois cliques simultâneos: o índice único do banco barra o segundo.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw badRequest(`O terminal "${dto.terminal}" já tem um caixa aberto`);
      }
      throw error;
    }
    return this.toView(session, await this.summarize(session), deviceId);
  }

  /**
   * Sangria (retirada) ou suprimento (entrada) de dinheiro, sempre com justificativa. Idempotente pelo id
   * gerado no caixa: o reenvio de um lançamento cuja resposta se perdeu devolve o que já foi gravado, e o
   * dinheiro esperado na gaveta muda uma vez só. O reenvio não pede de novo a autorização do supervisor
   * (ela é de uso único e já valeu para o lançamento gravado). Lançamento novo só do aparelho com o turno.
   */
  async addMovement(sessionId: string, dto: CashMovementDto, user: AuthUser, token: string | undefined, ip: string, deviceId?: string) {
    if (dto.id) {
      const recorded = await this.prisma.cashMovement.findUnique({ where: { id: dto.id }, include: movementInclude });
      if (recorded) return this.replayed(recorded, sessionId, dto);
    }
    const session = await this.findOpen(sessionId);
    // Antes de pedir o supervisor: de outro aparelho não sai lançamento neste turno.
    if (!heldBy(session.deviceId, deviceId)) throw cashOtherDevice(deviceId);
    const label = dto.type === CashMovementType.WITHDRAWAL ? 'A sangria' : 'O suprimento';
    const authorizedById = await this.authorization.resolve(user, Permission.CASH_MOVEMENT, token, { reason: label });

    // Sangria trava o caixa de forma exclusiva: duas sangrias simultâneas não passam juntas da conta
    // da gaveta, e o fechamento não acontece no meio. Suprimento só precisa que o caixa siga aberto.
    const withdrawal = dto.type === CashMovementType.WITHDRAWAL;
    let movement: { created: MovementWithRelations; link: Awaited<ReturnType<AuditService['logInTransaction']>> | null; replay: boolean };
    try {
      movement = await transactionWithRetry(this.prisma, async (tx) => {
        // Ordem das travas: o lançamento (pelo id) → caixa (ver common/prisma/locks.ts). Com o id travado,
        // dois envios do mesmo lançamento passam um de cada vez, e o segundo encontra o primeiro gravado.
        if (dto.id) {
          await lockOperation(tx, dto.id);
          await assertNotDiscarded(tx, dto.id, DiscardedOperationKind.CASH_MOVEMENT);
          const recorded = await tx.cashMovement.findUnique({ where: { id: dto.id }, include: movementInclude });
          if (recorded) return { created: recorded, link: null, replay: true };
        }
        // Com o caixa travado, uma transferência do turno não passa no meio deste lançamento.
        await this.lockDrawer(tx, sessionId, session.deviceId, deviceId, withdrawal ? 'exclusive' : 'share');
        if (withdrawal) {
          const { expectedCash } = await this.summarize(session, tx);
          if (dto.amount > expectedCash) {
            throw badRequest(`Sangria maior que o dinheiro esperado na gaveta (${expectedCash.toFixed(2).replace('.', ',')})`);
          }
        }
        const created = await tx.cashMovement.create({
          data: { id: dto.id, sessionId, type: dto.type, amount: dto.amount, reason: dto.reason, userId: user.id, authorizedById },
          include: movementInclude,
        });
        const link = await this.audit.logInTransaction(tx, {
          userId: user.id,
          action: dto.type === CashMovementType.WITHDRAWAL ? 'cash.withdrawal' : 'cash.supply',
          entity: 'cash',
          entityId: sessionId,
          details: { amount: dto.amount, reason: dto.reason, authorizedById, ...(dto.id && { movementId: dto.id }) },
          ip,
        });
        return { created, link, replay: false };
      });
    } catch (error) {
      // O mesmo lançamento gravado ao mesmo tempo por outro envio: devolve o que foi gravado.
      if (dto.id && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const recorded = await this.prisma.cashMovement.findUnique({ where: { id: dto.id }, include: movementInclude });
        if (recorded) return this.replayed(recorded, sessionId, dto);
      }
      throw error;
    }

    if (movement.replay) return this.replayed(movement.created, sessionId, dto);
    this.audit.anchor(movement.link);
    return this.movementView(movement.created, false);
  }

  /**
   * Desiste de uma sangria ou suprimento cujo envio ficou sem resposta. Se o lançamento já foi gravado,
   * nada é descartado e a resposta diz isso (para desfazer, lança-se o contrário). Senão, o id fica
   * marcado e o envio atrasado, se chegar depois, é recusado: a gaveta não muda sem ninguém saber.
   */
  async discardMovement(id: string, user: AuthUser, ip: string) {
    const { result, link } = await transactionWithRetry(this.prisma, async (tx) => {
      await lockOperation(tx, id);
      const recorded = await tx.cashMovement.findUnique({ where: { id }, include: movementInclude });
      if (recorded) return { result: { recorded: true, movement: this.movementView(recorded, true) }, link: null };
      const fresh = await markDiscarded(tx, id, DiscardedOperationKind.CASH_MOVEMENT);
      const link = fresh
        ? await this.audit.logInTransaction(tx, { userId: user.id, action: 'cash.movement-discard', entity: 'cash', entityId: id, ip })
        : null;
      return { result: { recorded: false, movement: null }, link };
    });
    this.audit.anchor(link);
    return result;
  }

  /** Lançamento já gravado devolvido a um reenvio: precisa ser o mesmo (caixa, tipo e valor). */
  private replayed(recorded: MovementWithRelations, sessionId: string, dto: CashMovementDto) {
    const same =
      recorded.sessionId === sessionId && recorded.type === dto.type && Math.round(toNumber(recorded.amount) * 100) === Math.round(dto.amount * 100);
    if (!same) {
      throw new AppException(HttpStatus.CONFLICT, 'Este lançamento já foi registrado com outros dados. Confira as sangrias e suprimentos do caixa.', ErrorCode.CONFLICT);
    }
    return this.movementView(recorded, true);
  }

  /** duplicated: o lançamento já estava gravado (reenvio), nada foi lançado agora. */
  private movementView(movement: MovementWithRelations, duplicated: boolean) {
    const { session, ...rest } = movement;
    return { ...rest, amount: toNumber(movement.amount), terminal: session.terminal, duplicated };
  }

  /**
   * Fecha o turno: congela o resumo e a diferença entre o dinheiro contado e o esperado. Só o aparelho com
   * o turno fecha: uma sangria ou um suprimento sem confirmação do servidor só ele sabe (e ele não deixa
   * fechar com um pendente). Outro aparelho fecha depois de assumir o turno (transfer).
   */
  async close(sessionId: string, dto: CloseCashDto, user: AuthUser, ip: string, deviceId?: string) {
    const session = await this.findOpen(sessionId);
    if (!heldBy(session.deviceId, deviceId)) throw cashOtherDevice(deviceId);

    // Trava exclusiva: o fechamento espera as vendas, sangrias e recebimentos em andamento terminarem
    // e só então soma o turno. O que chegar depois encontra o caixa fechado e é recusado —
    // nada fica gravado num caixa que já foi conferido.
    const { link } = await transactionWithRetry(this.prisma, async (tx) => {
      const locked = await lockCashSessionRow(tx, sessionId, 'exclusive');
      if (locked?.status !== CashSessionStatus.OPEN) throw cashClosed();
      if (!heldBy(locked.deviceId, deviceId)) throw cashOtherDevice(deviceId);
      const summary = await this.summarize(session, tx);
      const difference = cashDifference(dto.countedCash, summary.expectedCash);
      await tx.cashSession.update({
        where: { id: sessionId },
        data: {
          status: CashSessionStatus.CLOSED,
          closedById: user.id,
          closedAt: new Date(),
          expectedCash: summary.expectedCash,
          countedCash: dto.countedCash,
          difference,
          closingSummary: toJson(summary),
          closingNote: dto.note,
        },
      });
      // O fechamento e o registro dele na auditoria são gravados juntos (ou nenhum).
      const link = await this.audit.logInTransaction(tx, {
        userId: user.id,
        action: 'cash.close',
        entity: 'cash',
        entityId: sessionId,
        details: { terminal: session.terminal, expectedCash: summary.expectedCash, countedCash: dto.countedCash, difference },
        ip,
      });
      return { link };
    });

    this.audit.anchor(link);
    return this.report(sessionId, user, deviceId);
  }

  /**
   * Passa o turno para este aparelho (o anterior travou, quebrou ou ficou sem rede), com a autorização de um
   * supervisor e a gaveta contada. A diferença entre o contado e o esperado fica registrada: é nela que
   * aparece, por exemplo, um suprimento que o aparelho anterior lançou e nunca chegou ao servidor. Daí em
   * diante o aparelho anterior não lança mais nada neste turno (o que ele ainda tiver sem confirmação é
   * recusado), e a gaveta não conta nada duas vezes. Idempotente pelo id gerado no aparelho; quem conta
   * informa o esperado que viu na tela, e se ele mudou até a gravação a contagem é refeita.
   */
  async transfer(sessionId: string, dto: TransferCashDto, user: AuthUser, token: string | undefined, ip: string, deviceId: string | undefined) {
    if (!deviceId) throw badRequest('Este aparelho não se identificou. Atualize a página e tente de novo.');
    const recorded = await this.prisma.cashTransfer.findUnique({ where: { id: dto.id }, include: transferInclude });
    if (recorded) return this.replayedTransfer(recorded, sessionId, deviceId, dto);
    const session = await this.findOpen(sessionId);
    if (session.deviceId === deviceId) throw badRequest('Este turno já está com este aparelho');
    // Antes de pedir o supervisor: o esperado que a pessoa viu ao contar ainda é o de agora.
    const { expectedCash } = await this.summarize(session);
    if (cents(expectedCash) !== cents(dto.expectedCash)) throw cashChanged(expectedCash);
    const authorizedById = await this.authorization.resolve(user, Permission.CASH_TRANSFER, token, { reason: 'Transferir o turno para este aparelho' });

    let result: { created: TransferWithRelations; link: Awaited<ReturnType<AuditService['logInTransaction']>> | null; replay: boolean };
    try {
      result = await transactionWithRetry(this.prisma, async (tx) => {
        // Ordem das travas: a transferência (pelo id) → caixa (ver common/prisma/locks.ts).
        await lockOperation(tx, dto.id);
        const again = await tx.cashTransfer.findUnique({ where: { id: dto.id }, include: transferInclude });
        if (again) return { created: again, link: null, replay: true };
        // Exclusiva: vendas, sangrias, suprimentos e o fechamento esperam, e a gaveta é conferida parada.
        const locked = await lockCashSessionRow(tx, sessionId, 'exclusive');
        if (locked?.status !== CashSessionStatus.OPEN) throw cashClosed();
        if (locked.deviceId === deviceId) throw badRequest('Este turno já está com este aparelho');
        const summary = await this.summarize(session, tx);
        if (cents(summary.expectedCash) !== cents(dto.expectedCash)) throw cashChanged(summary.expectedCash);
        const difference = cashDifference(dto.countedCash, summary.expectedCash);
        const created = await tx.cashTransfer.create({
          data: {
            id: dto.id,
            sessionId,
            fromDeviceId: locked.deviceId,
            toDeviceId: deviceId,
            expectedCash: summary.expectedCash,
            countedCash: dto.countedCash,
            difference,
            note: dto.note,
            userId: user.id,
            authorizedById,
          },
          include: transferInclude,
        });
        await tx.cashSession.update({ where: { id: sessionId }, data: { deviceId } });
        // A transferência e o registro dela na auditoria são gravados juntos (ou nenhum).
        const link = await this.audit.logInTransaction(tx, {
          userId: user.id,
          action: 'cash.transfer',
          entity: 'cash',
          entityId: sessionId,
          details: {
            terminal: session.terminal,
            transferId: dto.id,
            expectedCash: summary.expectedCash,
            countedCash: dto.countedCash,
            difference,
            authorizedById,
            note: dto.note ?? null,
          },
          ip,
        });
        return { created, link, replay: false };
      });
    } catch (error) {
      // A mesma transferência gravada ao mesmo tempo por outro envio: devolve a gravada.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const again = await this.prisma.cashTransfer.findUnique({ where: { id: dto.id }, include: transferInclude });
        if (again) return this.replayedTransfer(again, sessionId, deviceId, dto);
      }
      throw error;
    }
    if (result.replay) return this.replayedTransfer(result.created, sessionId, deviceId, dto);
    this.audit.anchor(result.link);
    return { ...transferLine(result.created), sessionId, terminal: result.created.session.terminal, duplicated: false };
  }

  /** Transferência já gravada devolvida a um reenvio: precisa ser a mesma (turno, aparelho e contagem). */
  private replayedTransfer(recorded: TransferWithRelations, sessionId: string, deviceId: string, dto: TransferCashDto) {
    const same = recorded.sessionId === sessionId && recorded.toDeviceId === deviceId && cents(toNumber(recorded.countedCash)) === cents(dto.countedCash);
    if (!same) {
      throw new AppException(HttpStatus.CONFLICT, 'Esta transferência já foi registrada com outros dados. Confira o turno do caixa.', ErrorCode.CONFLICT);
    }
    return { ...transferLine(recorded), sessionId, terminal: recorded.session.terminal, duplicated: true };
  }

  /**
   * Dinheiro que entra ou sai da gaveta fora da venda (sangria, suprimento, devolução e recebimento do fiado
   * em dinheiro) só no aparelho com o turno. Conferência antecipada, antes de pedir o supervisor; a que vale
   * é a de `lockDrawer`, com o caixa travado.
   */
  assertDrawerHolder(holder: string | null, deviceId: string | undefined) {
    if (!heldBy(holder, deviceId)) throw cashOtherDevice(deviceId);
  }

  /**
   * Na transação: trava o caixa, confere que ele segue aberto e com este aparelho e, se o turno ainda não tem
   * aparelho, fica com ele. Quem vai assumir o turno trava de forma exclusiva, para dois aparelhos não o
   * disputarem com a trava compartilhada (o que daria impasse). `holder`: o aparelho lido antes da trava.
   */
  async lockDrawer(tx: Db, sessionId: string, holder: string | null, deviceId: string | undefined, mode: 'share' | 'exclusive') {
    const claiming = holder === null && Boolean(deviceId);
    const locked = await lockCashSessionRow(tx, sessionId, claiming ? 'exclusive' : mode);
    if (locked?.status !== CashSessionStatus.OPEN) throw cashClosed();
    if (!heldBy(locked.deviceId, deviceId)) throw cashOtherDevice(deviceId);
    if (locked.deviceId === null && deviceId && !(await this.claim(tx, sessionId, deviceId))) throw cashOtherDevice(deviceId);
  }

  /** Turno sem aparelho (aberto antes desta regra): o primeiro aparelho que mexe na gaveta fica com ele. */
  private async claim(db: Db, sessionId: string, deviceId: string) {
    // false: outro aparelho ficou com ele antes (o pedido não pode seguir como se fosse o responsável).
    const updated = await db.$executeRaw`
      UPDATE cash_sessions SET "deviceId" = ${deviceId}::uuid WHERE id = ${sessionId}::uuid AND "deviceId" IS NULL AND status = 'OPEN'`;
    return updated === 1;
  }

  async list(query: ListCashSessionsQueryDto): Promise<Paginated<ReturnType<CashService['toListView']>>> {
    const where: Prisma.CashSessionWhereInput =
      query.from || query.to ? { openedAt: { gte: query.from, lte: query.to } } : {};
    const [items, total] = await this.prisma.$transaction([
      this.prisma.cashSession.findMany({
        where,
        include: {
          openedBy: { select: { id: true, name: true } },
          closedBy: { select: { id: true, name: true } },
          _count: { select: { sales: true } },
        },
        orderBy: { openedAt: 'desc' },
        ...toSkipTake(query),
      }),
      this.prisma.cashSession.count({ where }),
    ]);
    const late = await this.lateSalesBySession(items.filter((s) => s.status === CashSessionStatus.CLOSED).map((s) => s.id));
    return {
      items: items.map((s) => ({ ...this.toListView(s), lateSales: late.get(s.id) ?? null })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  /**
   * Vendas que chegaram depois do fechamento, por caixa, numa consulta só (para a lista de caixas),
   * com à parte as feitas fora do horário do turno (ver `lateSales`).
   */
  private async lateSalesBySession(sessionIds: string[]) {
    type Late = { count: number; total: number; outsideShift: { count: number; total: number } | null };
    if (!sessionIds.length) return new Map<string, Late>();
    const rows = await this.prisma.$queryRaw<
      { sessionId: string; count: bigint; total: Prisma.Decimal; outsideCount: bigint; outsideTotal: Prisma.Decimal | null }[]
    >`
      SELECT s."sessionId", count(*) AS count, sum(s.total) AS total,
             count(*) FILTER (WHERE s."occurredAt" < c."openedAt" OR s."occurredAt" > c."closedAt") AS "outsideCount",
             sum(s.total) FILTER (WHERE s."occurredAt" < c."openedAt" OR s."occurredAt" > c."closedAt") AS "outsideTotal"
      FROM sales s JOIN cash_sessions c ON c.id = s."sessionId"
      WHERE s."sessionId" = ANY(${sessionIds}::uuid[]) AND s.status = 'COMPLETED' AND s."createdAt" > c."closedAt"
      GROUP BY s."sessionId"`;
    return new Map<string, Late>(
      rows.map((r) => [
        r.sessionId,
        {
          count: Number(r.count),
          total: toNumber(r.total),
          outsideShift: Number(r.outsideCount) ? { count: Number(r.outsideCount), total: toNumber(r.outsideTotal ?? 0) } : null,
        },
      ]),
    );
  }

  /** Relatório do turno (abertura, vendas por forma de pagamento, sangrias e fechamento) — usado na reimpressão. */
  async report(sessionId: string, user: AuthUser, deviceId?: string) {
    const session = await this.prisma.cashSession.findUnique({ where: { id: sessionId }, include: sessionInclude });
    if (!session) throw notFound('Caixa');
    const canSeeAll = hasPermission(user.role, Permission.SALES_READ);
    // O operador vê o turno fechado que abriu ou que fechou (o turno transferido é fechado por outra pessoa).
    if (!canSeeAll && session.status === CashSessionStatus.CLOSED && session.openedById !== user.id && session.closedById !== user.id) {
      throw notFound('Caixa');
    }
    const summary =
      session.status === CashSessionStatus.CLOSED && session.closingSummary
        ? normalizeCashSummary(session.closingSummary)
        : await this.summarize(session);
    const lateSales =
      session.status === CashSessionStatus.CLOSED && session.closedAt
        ? await this.lateSales({ id: session.id, openedAt: session.openedAt, closedAt: session.closedAt })
        : null;
    return { ...this.toView(session, summary, deviceId), lateSales };
  }

  /**
   * Vendas feitas sem internet neste caixa que só chegaram depois do fechamento (o caixa foi fechado em
   * outro aparelho). O fechamento conferido não muda; elas aparecem à parte e explicam a sobra na gaveta.
   * `outsideShift` separa as que têm horário fora do turno — feitas depois do fechamento por um caixa
   * que não sabia dele, ou com o relógio errado — das que eram do turno e só chegaram atrasadas.
   */
  private async lateSales(session: { id: string; openedAt: Date; closedAt: Date }) {
    const sales = await this.prisma.sale.findMany({
      where: { sessionId: session.id, status: SaleStatus.COMPLETED, createdAt: { gt: session.closedAt } },
      select: { total: true, change: true, occurredAt: true, payments: { select: { methodKind: true, amount: true } } },
    });
    if (!sales.length) return null;
    const cents = (value: Prisma.Decimal) => Math.round(toNumber(value) * 100);
    const sum = (list: typeof sales) => {
      const totalCents = list.reduce((acc, s) => acc + cents(s.total), 0);
      const cashCents = list.reduce(
        (acc, s) => acc + s.payments.filter((p) => p.methodKind === PaymentKind.CASH).reduce((paid, p) => paid + cents(p.amount), 0) - cents(s.change),
        0,
      );
      return { count: list.length, total: totalCents / 100, cash: cashCents / 100 };
    };
    const outside = sales.filter((s) => s.occurredAt < session.openedAt || s.occurredAt > session.closedAt);
    return { ...sum(sales), outsideShift: outside.length ? sum(outside) : null };
  }

  async findOpen(sessionId: string, db: Db = this.prisma) {
    const session = await db.cashSession.findUnique({ where: { id: sessionId } });
    if (!session) throw notFound('Caixa');
    if (session.status !== CashSessionStatus.OPEN) throw cashClosed();
    return session;
  }

  /**
   * Dinheiro que deveria estar na gaveta agora (sangria e devolução em dinheiro não podem passar disso).
   * Dentro de uma transação, passe o `tx` (com o caixa já travado) para a conta não mudar até o fim dela.
   */
  async expectedCash(sessionId: string, db: Db = this.prisma) {
    const session = await this.findOpen(sessionId, db);
    return (await this.summarize(session, db)).expectedCash;
  }

  /**
   * Resumo do turno. O banco entrega os totais já somados (por situação da venda, forma de pagamento,
   * tipo de movimento): poucas linhas por maior que seja o turno — o fechamento e a sangria fazem essa
   * conta com o caixa travado, e quanto mais curta, menos as vendas dos outros caixas esperam.
   */
  private async summarize(session: { id: string; openingAmount: Prisma.Decimal }, db: Db = this.prisma) {
    const sessionId = session.id;
    // Em sequência: dentro de uma transação as consultas usam a mesma conexão de qualquer forma.
    const sales = await db.sale.groupBy({ by: ['status'], where: { sessionId }, _count: true, _sum: { total: true, change: true } });
    const payments = await db.salePayment.groupBy({
      by: ['paymentMethodId', 'methodName', 'methodKind'],
      where: { sale: { sessionId, status: SaleStatus.COMPLETED } },
      _sum: { amount: true },
    });
    const movements = await db.cashMovement.groupBy({ by: ['type'], where: { sessionId }, _sum: { amount: true } });
    const activeMethods = await db.paymentMethod.findMany({ where: { active: true }, orderBy: [{ position: 'asc' }, { name: 'asc' }] });
    const receipts = await db.customerReceipt.groupBy({
      by: ['paymentMethodId', 'methodName', 'methodKind'],
      where: { sessionId },
      _sum: { amount: true },
    });
    const refunds = await db.saleReturn.groupBy({ by: ['refundMethod'], where: { sessionId }, _sum: { total: true } });

    const completed = sales.find((s) => s.status === SaleStatus.COMPLETED);
    const canceled = sales.find((s) => s.status === SaleStatus.CANCELED);
    return summarizeCashSession(
      toNumber(session.openingAmount),
      [
        {
          canceled: false,
          count: completed?._count ?? 0,
          total: toNumber(completed?._sum.total ?? 0),
          change: toNumber(completed?._sum.change ?? 0),
          payments: payments.map((p) => ({ id: p.paymentMethodId, name: p.methodName, kind: p.methodKind, amount: toNumber(p._sum.amount ?? 0) })),
        },
        { canceled: true, count: canceled?._count ?? 0, total: 0, change: 0, payments: [] },
      ],
      movements.map((m) => ({ type: m.type, amount: toNumber(m._sum.amount ?? 0) })),
      activeMethods.map((m) => ({ id: m.id, name: m.name, kind: m.kind })),
      {
        receipts: receipts.map((r) => ({ method: { id: r.paymentMethodId, name: r.methodName, kind: r.methodKind }, amount: toNumber(r._sum.amount ?? 0) })),
        refunds: refunds.map((r) => ({ refundMethod: r.refundMethod, total: toNumber(r._sum.total ?? 0) })),
      },
    );
  }

  private toView(session: SessionWithRelations, summary: CashSummary, deviceId?: string) {
    return {
      id: session.id,
      terminal: session.terminal,
      status: session.status,
      /** O turno visto por quem pergunta: com este aparelho, com outro ou sem aparelho (anterior à regra). */
      device: deviceRelation(session.deviceId, deviceId),
      openingAmount: toNumber(session.openingAmount),
      openedAt: session.openedAt,
      openedBy: session.openedBy,
      closedAt: session.closedAt,
      closedBy: session.closedBy,
      expectedCash: session.expectedCash === null ? null : toNumber(session.expectedCash),
      countedCash: session.countedCash === null ? null : toNumber(session.countedCash),
      difference: session.difference === null ? null : toNumber(session.difference),
      closingNote: session.closingNote,
      summary,
      movements: session.movements.map((m) => ({
        id: m.id,
        type: m.type,
        amount: toNumber(m.amount),
        reason: m.reason,
        user: m.user,
        authorizedBy: m.authorizedBy,
        createdAt: m.createdAt,
      })),
      /** Turno passado de um aparelho para outro, com a gaveta contada na hora. */
      transfers: session.transfers.map(transferLine),
    };
  }

  private toListView(
    session: Prisma.CashSessionGetPayload<{
      include: { openedBy: { select: { id: true; name: true } }; closedBy: { select: { id: true; name: true } }; _count: { select: { sales: true } } };
    }>,
  ) {
    const summary = session.closingSummary as unknown as CashSummary | null;
    return {
      id: session.id,
      terminal: session.terminal,
      status: session.status,
      openingAmount: toNumber(session.openingAmount),
      openedAt: session.openedAt,
      openedBy: session.openedBy,
      closedAt: session.closedAt,
      closedBy: session.closedBy,
      salesCount: session._count.sales,
      salesTotal: summary?.salesTotal ?? null,
      expectedCash: session.expectedCash === null ? null : toNumber(session.expectedCash),
      countedCash: session.countedCash === null ? null : toNumber(session.countedCash),
      difference: session.difference === null ? null : toNumber(session.difference),
    };
  }
}
