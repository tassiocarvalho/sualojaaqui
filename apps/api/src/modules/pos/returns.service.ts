import { HttpStatus, Injectable } from '@nestjs/common';
import { CashSessionStatus, MovementSource, MovementType, PaymentKind, Prisma, RefundMethod, SaleStatus } from '@prisma/client';
import { AuthUser } from '../../common/auth/auth-user';
import { Permission } from '../../common/auth/permissions';
import { toNumber } from '../../common/decimal';
import { AppException, badRequest, ErrorCode, notFound } from '../../common/errors';
import { deterministicUuid } from '../../common/ids';
import { Paginated, toSkipTake } from '../../common/pagination';
import { lockCashSession, lockSale, transactionWithRetry } from '../../common/prisma/locks';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { dateOnly, localDay, todayIso } from '../finance/dates';
import { SettingsService } from '../settings/settings.service';
import { StockService } from '../stock/stock.service';
import { CashService } from './cash.service';
import { expandKit } from './sales.service';
import { netItemValues, PostSaleError, refundForItem, returnableQuantity } from './domain/post-sale';
import { fromCents, toCents } from './domain/sale-calculator';
import { CreateReturnDto, ListReturnsQueryDto } from './post-sale.dto';
import { ReceivablesService } from './receivables.service';
import { StoreCreditsService } from './store-credits.service';
import { SupervisorAuthorizationService } from './supervisor-authorization.service';

const NOT_MONEY: PaymentKind[] = [PaymentKind.CASH, PaymentKind.STORE_CREDIT, PaymentKind.ON_ACCOUNT];

const notEnoughCash = (expected: number) =>
  badRequest(`Não há dinheiro suficiente na gaveta (esperado R$ ${expected.toFixed(2).replace('.', ',')})`);

const returnInclude = {
  sale: { select: { id: true, number: true, occurredAt: true } },
  session: { select: { id: true, terminal: true } },
  customer: { select: { id: true, name: true } },
  user: { select: { id: true, name: true } },
  authorizedBy: { select: { id: true, name: true } },
  storeCredit: { select: { id: true, code: true, amount: true, balance: true, expiresAt: true } },
  items: true,
} satisfies Prisma.SaleReturnInclude;

type ReturnRow = Prisma.SaleReturnGetPayload<{ include: typeof returnInclude }>;

export function toReturnView(r: ReturnRow) {
  return {
    id: r.id,
    number: r.number,
    sale: r.sale,
    session: r.session,
    customer: r.customer,
    user: r.user,
    authorizedBy: r.authorizedBy,
    reason: r.reason,
    refundMethod: r.refundMethod,
    refundMethodName: r.refundMethodName,
    total: toNumber(r.total),
    storeCredit: r.storeCredit
      ? {
          id: r.storeCredit.id,
          code: r.storeCredit.code,
          amount: toNumber(r.storeCredit.amount),
          balance: toNumber(r.storeCredit.balance),
          expiresAt: r.storeCredit.expiresAt ? r.storeCredit.expiresAt.toISOString().slice(0, 10) : null,
        }
      : null,
    createdAt: r.createdAt,
    items: r.items.map((i) => ({
      id: i.id,
      saleItemId: i.saleItemId,
      productId: i.productId,
      productName: i.productName,
      unit: i.unit,
      quantity: toNumber(i.quantity),
      amount: toNumber(i.amount),
      restock: i.restock,
    })),
  };
}

export type ReturnView = ReturnType<typeof toReturnView>;

const saleForReturn = {
  items: { orderBy: { position: 'asc' }, include: { returnItems: { select: { quantity: true, amount: true } } } },
  payments: true,
  customer: { select: { id: true, name: true } },
  receivables: { select: { amount: true, paidAmount: true, status: true } },
  returns: { select: { id: true, number: true, total: true, refundMethod: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
} satisfies Prisma.SaleInclude;

type SaleForReturn = Prisma.SaleGetPayload<{ include: typeof saleForReturn }>;

/** Troca e devolução (RF15): parcial ou total, mesmo depois do fechamento do turno. */
@Injectable()
export class ReturnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stock: StockService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly authorization: SupervisorAuthorizationService,
    private readonly credits: StoreCreditsService,
    private readonly receivables: ReceivablesService,
    private readonly cash: CashService,
  ) {}

  /** O que ainda pode ser devolvido da venda, quanto vale e as formas de reembolso possíveis. */
  async preview(filter: { saleId?: string; number?: number }) {
    const sale = await this.prisma.sale.findFirst({
      where: filter.saleId ? { id: filter.saleId } : { number: filter.number },
      include: saleForReturn,
    });
    if (!sale) throw notFound('Venda');
    const { pos } = await this.settings.get();
    const days = this.daysSince(sale.occurredAt);
    const items = this.itemStates(sale);
    const originalMethods = sale.payments.filter((p) => !NOT_MONEY.includes(p.methodKind)).map((p) => p.methodName);
    const openAccount = sale.receivables
      .filter((r) => r.status === 'OPEN')
      .reduce((sum, r) => sum + toCents(toNumber(r.amount)) - toCents(toNumber(r.paidAmount)), 0);
    return {
      sale: {
        id: sale.id,
        number: sale.number,
        status: sale.status,
        occurredAt: sale.occurredAt,
        total: toNumber(sale.total),
        customer: sale.customer,
        payments: sale.payments.map((p) => ({ name: p.methodName, kind: p.methodKind, amount: toNumber(p.amount) })),
      },
      daysSinceSale: days,
      deadlineDays: pos.returnDays,
      withinDeadline: pos.returnDays === 0 || days <= pos.returnDays,
      items: items.map(({ item, state }) => ({
        saleItemId: item.id,
        productId: item.productId,
        productName: item.productName,
        unit: item.unit,
        soldQuantity: state.soldQuantity,
        returnedQuantity: state.returnedQuantity,
        returnableQuantity: returnableQuantity(state),
        paidTotal: fromCents(state.netCents),
        refundableRemaining: fromCents(state.netCents - state.refundedCents),
      })),
      previousReturns: sale.returns.map((r) => ({ ...r, total: toNumber(r.total) })),
      refundOptions: {
        cash: true,
        original: originalMethods.length > 0 ? originalMethods.join(' + ') : null,
        storeCredit: true,
        account: openAccount > 0 ? fromCents(openAccount) : null,
      },
    };
  }

  async create(dto: CreateReturnDto, user: AuthUser, token: string | undefined, ip: string, deviceId?: string) {
    const existing = await this.prisma.saleReturn.findUnique({ where: { id: dto.id }, include: returnInclude });
    if (existing) return toReturnView(existing);

    const sale = await this.prisma.sale.findUnique({ where: { id: dto.saleId }, include: saleForReturn });
    if (!sale) throw notFound('Venda');
    if (sale.status !== SaleStatus.COMPLETED) throw badRequest('Venda cancelada não pode ter devolução');
    const session = dto.sessionId ? await this.prisma.cashSession.findUnique({ where: { id: dto.sessionId } }) : null;
    if (dto.sessionId && (!session || session.status !== CashSessionStatus.OPEN)) {
      throw new AppException(HttpStatus.CONFLICT, 'Este caixa já foi fechado', ErrorCode.CASH_CLOSED);
    }
    // Devolução em dinheiro tira da gaveta: só no aparelho com o turno (antes de pedir o supervisor).
    const cashRefund = dto.refundMethod === RefundMethod.CASH;
    if (cashRefund && session) this.cash.assertDrawerHolder(session.deviceId, deviceId);

    const settings = await this.settings.get();
    const days = this.daysSince(sale.occurredAt);
    const late = settings.pos.returnDays > 0 && days > settings.pos.returnDays;
    const authorizedById = await this.authorization.resolve(user, Permission.POS_RETURN, token, {
      reason: late ? `A devolução fora do prazo (${days} dias; o prazo é de ${settings.pos.returnDays})` : 'A devolução',
    });

    if (new Set(dto.items.map((i) => i.saleItemId)).size !== dto.items.length) throw badRequest('Item repetido na devolução');
    // Conferência antecipada (resposta rápida); a que vale é refeita na transação, com a venda travada.
    const preview = this.planReturn(sale, dto);

    let refundMethodName: string | null = null;
    if (dto.refundMethod === RefundMethod.CASH) {
      if (!dto.sessionId) throw badRequest('Abra o caixa para devolver em dinheiro');
      const expected = await this.cash.expectedCash(dto.sessionId);
      if (preview.totalCents > toCents(expected)) throw notEnoughCash(expected);
      refundMethodName = 'Dinheiro';
    } else if (dto.refundMethod === RefundMethod.ORIGINAL) {
      const original = sale.payments.filter((p) => !NOT_MONEY.includes(p.methodKind));
      if (!original.length) throw badRequest('Esta venda não foi paga com cartão, PIX ou vale: devolva em dinheiro ou em vale-troca');
      refundMethodName = [...new Set(original.map((p) => p.methodName))].join(' + ');
    } else if (dto.refundMethod === RefundMethod.ACCOUNT) {
      if (!sale.payments.some((p) => p.methodKind === PaymentKind.ON_ACCOUNT)) throw badRequest('Esta venda não foi feita no fiado');
      refundMethodName = 'Abatido do fiado';
    } else {
      refundMethodName = 'Vale-troca';
    }
    const note = `Devolução da venda nº ${sale.number}`;
    let result: { row: ReturnRow; created: boolean; link?: { seq: number; hash: string } };
    try {
      // Ordem das travas: caixa → venda → vale/parcelas → produtos (ver common/prisma/locks.ts).
      result = await transactionWithRetry(this.prisma, async (tx) => {
        if (session && cashRefund) {
          // Em dinheiro, trava exclusiva: a conta da gaveta não muda no meio, e o turno segue com este aparelho.
          await this.cash.lockDrawer(tx, session.id, session.deviceId, deviceId, 'exclusive');
        } else if (session && (await lockCashSession(tx, session.id, 'share')) !== CashSessionStatus.OPEN) {
          throw new AppException(HttpStatus.CONFLICT, 'Este caixa já foi fechado', ErrorCode.CASH_CLOSED);
        }
        // Com a venda travada, outra devolução ou um cancelamento da mesma venda esperam esta terminar.
        const saleStatus = await lockSale(tx, sale.id);
        // Clique duplo: a mesma devolução foi gravada enquanto esta esperava a trava.
        const already = await tx.saleReturn.findUnique({ where: { id: dto.id }, include: returnInclude });
        if (already) return { row: already, created: false };
        if (saleStatus !== SaleStatus.COMPLETED) throw badRequest('Venda cancelada não pode ter devolução');

        // Refaz a conta com o que já foi devolvido até agora (inclusive por quem terminou enquanto esta esperava).
        const current = await tx.sale.findUniqueOrThrow({ where: { id: sale.id }, include: saleForReturn });
        const { lines, totalCents } = this.planReturn(current, dto);
        if (dto.refundMethod === RefundMethod.CASH) {
          const expected = await this.cash.expectedCash(dto.sessionId!, tx);
          if (totalCents > toCents(expected)) throw notEnoughCash(expected);
        }

        const saleReturn = await tx.saleReturn.create({
          data: {
            id: dto.id,
            saleId: sale.id,
            sessionId: dto.sessionId ?? null,
            customerId: sale.customerId,
            userId: user.id,
            authorizedById,
            reason: dto.reason,
            refundMethod: dto.refundMethod,
            refundMethodName,
            total: fromCents(totalCents),
            items: {
              createMany: {
                data: lines.map(({ line, item, cents }) => ({
                  saleItemId: item.id,
                  productId: item.productId,
                  productName: item.productName,
                  unit: item.unit,
                  quantity: line.quantity,
                  amount: fromCents(cents),
                  unitCost: item.unitCost,
                  restock: line.restock,
                })),
              },
            },
          },
        });

        if (dto.refundMethod === RefundMethod.STORE_CREDIT) {
          const credit = await this.credits.issue(tx, {
            amount: fromCents(totalCents),
            customerId: sale.customerId,
            validityDays: settings.pos.voucherValidityDays,
            userId: user.id,
            note,
          });
          await tx.saleReturn.update({ where: { id: saleReturn.id }, data: { storeCreditId: credit.id } });
        } else if (dto.refundMethod === RefundMethod.ACCOUNT) {
          await this.receivables.reduceForReturn(tx, sale.id, totalCents);
        }

        const movements = lines.flatMap(({ line, item }, index) =>
          expandKit(item, line.quantity).flatMap((part, k) => {
            const suffix = part.kit ? `:${k}` : '';
            const base = { productId: part.productId, quantity: part.quantity, source: MovementSource.PDV, userId: user.id };
            const entry = {
              ...base,
              id: deterministicUuid(`return:${dto.id}:${index}${suffix}`),
              type: MovementType.IN_SALE_RETURN,
              note: `${note} (devolução nº ${saleReturn.number})${part.kit ? ` · kit ${item.productName}` : ''}`,
            };
            // Produto avariado: entra e sai como perda (fica registrado no histórico e nos relatórios).
            const loss = {
              ...base,
              id: deterministicUuid(`return-loss:${dto.id}:${index}${suffix}`),
              type: MovementType.OUT_LOSS,
              note: `Avaria na devolução nº ${saleReturn.number}`,
            };
            return line.restock ? [entry] : [entry, loss];
          }),
        );
        await this.stock.registerManyInTransaction(tx, movements, {
          allowNegative: true,
          coverageDays: settings.orderCoverageDays,
          allowTrashed: true,
        });
        const row = await tx.saleReturn.findUniqueOrThrow({ where: { id: saleReturn.id }, include: returnInclude });
        const view = toReturnView(row);
        // Último passo: a devolução e o registro dela na auditoria são gravados juntos (ou nenhum).
        const link = await this.audit.logInTransaction(tx, {
          userId: user.id,
          action: 'sale.return',
          entity: 'sale',
          entityId: sale.id,
          details: {
            saleNumber: sale.number,
            returnNumber: view.number,
            total: view.total,
            refundMethod: dto.refundMethod,
            reason: dto.reason,
            late,
            authorizedById,
            voucher: view.storeCredit?.code ?? null,
          },
          ip,
        });
        return { row, created: true, link };
      });
    } catch (error) {
      // A mesma devolução chegou duas vezes ao mesmo tempo: devolve a que foi gravada.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const duplicate = await this.prisma.saleReturn.findUnique({ where: { id: dto.id }, include: returnInclude });
        if (duplicate) return toReturnView(duplicate);
      }
      throw error;
    }
    this.audit.anchor(result.link);
    return toReturnView(result.row);
  }

  async findOne(id: string) {
    const row = await this.prisma.saleReturn.findUnique({ where: { id }, include: returnInclude });
    if (!row) throw notFound('Devolução');
    return toReturnView(row);
  }

  async list(query: ListReturnsQueryDto): Promise<Paginated<ReturnView>> {
    const where: Prisma.SaleReturnWhereInput = {
      ...(query.saleId && { saleId: query.saleId }),
      ...(query.sessionId && { sessionId: query.sessionId }),
      ...((query.from || query.to) && { createdAt: { gte: query.from, lte: query.to } }),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.saleReturn.findMany({ where, include: returnInclude, orderBy: { createdAt: 'desc' }, ...toSkipTake(query) }),
      this.prisma.saleReturn.count({ where }),
    ]);
    return { items: rows.map(toReturnView), total, page: query.page, pageSize: query.pageSize };
  }

  /** Quanto cada item devolvido vale e o total, conferindo o que ainda pode ser devolvido da venda. */
  private planReturn(sale: SaleForReturn, dto: CreateReturnDto) {
    const states = this.itemStates(sale);
    const lines = dto.items.map((line) => {
      const found = states.find(({ item }) => item.id === line.saleItemId);
      if (!found) throw badRequest('Item não pertence a esta venda');
      try {
        return { line, item: found.item, cents: refundForItem(found.state, line.quantity) };
      } catch (error) {
        if (error instanceof PostSaleError) throw badRequest(`${found.item.productName}: ${error.message}`);
        throw error;
      }
    });
    const totalCents = lines.reduce((sum, l) => sum + l.cents, 0);
    if (totalCents <= 0) throw badRequest('Não há valor a devolver nesta seleção');
    return { lines, totalCents };
  }

  /** Dias inteiros entre a data da venda e hoje (no calendário local). */
  private daysSince(date: Date) {
    return Math.round((dateOnly(todayIso()).getTime() - dateOnly(localDay(date)).getTime()) / 86_400_000);
  }

  private itemStates(sale: SaleForReturn) {
    const net = netItemValues(
      sale.items.map((i) => toCents(toNumber(i.total))),
      toCents(toNumber(sale.orderDiscount)),
    );
    return sale.items.map((item, index) => ({
      item,
      state: {
        netCents: net[index],
        soldQuantity: toNumber(item.quantity),
        returnedQuantity: Math.round(item.returnItems.reduce((sum, r) => sum + toNumber(r.quantity), 0) * 1000) / 1000,
        refundedCents: item.returnItems.reduce((sum, r) => sum + toCents(toNumber(r.amount)), 0),
      },
    }));
  }
}
