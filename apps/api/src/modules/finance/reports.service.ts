import { Injectable } from '@nestjs/common';
import { PayableStatus, Prisma, ReceivableStatus, RefundMethod, SaleStatus } from '@prisma/client';
import { toNumber } from '../../common/decimal';
import { badRequest } from '../../common/errors';
import { PrismaService } from '../../common/prisma/prisma.service';
import { MERCHANDISE_CATEGORY } from '../purchases/invoices.service';
import { addDays, dateOnly, isoDate, localDay, todayIso } from './dates';
import { buildCashFlow, FlowEvent, settlementDate } from './domain/cash-flow';

// Nas consultas abaixo: formas que não são dinheiro entrando ('STORE_CREDIT': o vale abate crédito já dado;
// 'ON_ACCOUNT': o fiado vira conta a receber). A taxa segue netOfFee (domain/cash-flow.ts): arredondada
// em cada pagamento, ROUND(centavos × taxa / 100).
const MAX_DAYS = 366;
const MAX_SETTLEMENT_DAYS = 365;
const cents = (value: number) => Math.round(value * 100);
const reais = (value: number) => value / 100;

/** Começo e fim (UTC) de um período de dias locais, para filtrar colunas de data e hora. */
function bounds(from: string, to: string) {
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T23:59:59.999`);
  return { start, end };
}

@Injectable()
export class FinanceReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private period(from?: string, to?: string, defaults?: () => { from: string; to: string }) {
    const fallback = defaults?.() ?? { from: `${todayIso().slice(0, 7)}-01`, to: todayIso() };
    const range = { from: from ?? fallback.from, to: to ?? fallback.to };
    if (range.from > range.to) throw badRequest('A data inicial deve ser anterior à final');
    if ((dateOnly(range.to).getTime() - dateOnly(range.from).getTime()) / 86_400_000 > MAX_DAYS) {
      throw badRequest(`O período máximo é de ${MAX_DAYS} dias`);
    }
    return range;
  }

  /**
   * Fluxo de caixa (RF25): o que entrou e saiu (realizado) e o que vai entrar e sair (previsto),
   * dia a dia. Vendas no cartão caem no prazo da forma, sem a taxa; fiado e contas pelo vencimento.
   */
  async cashFlow(query: { from?: string; to?: string }) {
    const today = todayIso();
    const { from, to } = this.period(query.from, query.to, () => ({ from: `${today.slice(0, 7)}-01`, to: addDays(today, 30) }));
    // Vendas de antes do período podem cair na conta dentro dele (prazo do cartão). Volta só o maior prazo
    // que existe de fato (nas formas e nos pagamentos já gravados), não um ano inteiro a cada consulta.
    const salesFrom = bounds(addDays(from, -(await this.maxSettlementDays())), to).start;
    const { start, end } = bounds(from, to);

    // As somas são feitas no banco: chegam aqui algumas linhas por forma de pagamento e intervalo de 15 minutos,
    // não uma por venda. O dia local é decidido aqui (no fuso do computador da loja), e todo fuso real é
    // múltiplo de 15 minutos — o intervalo nunca atravessa a meia-noite local.
    const [sales, receipts, receivables, overdueReceivables, payablesPaid, payablesOpen, overduePayables, refunds] = await Promise.all([
      this.salesBySlot(salesFrom, end),
      this.receiptsBySlot(salesFrom, end),
      this.prisma.receivable.groupBy({
        by: ['dueDate'],
        where: { status: ReceivableStatus.OPEN, dueDate: { gte: dateOnly(today), lte: dateOnly(to) } },
        _sum: { amount: true, paidAmount: true },
      }),
      this.prisma.receivable.aggregate({ where: { status: ReceivableStatus.OPEN, dueDate: { lt: dateOnly(today) } }, _sum: { amount: true, paidAmount: true } }),
      this.prisma.$queryRaw<{ day: Date; category: string; total: Prisma.Decimal }[]>`
        SELECT p."paidAt" AS day, c.name AS category, SUM(COALESCE(p."paidAmount", p.amount)) AS total
        FROM payables p JOIN expense_categories c ON c.id = p."categoryId"
        WHERE p.status = 'PAID' AND p."paidAt" BETWEEN ${from}::date AND ${to}::date
        GROUP BY 1, 2`,
      this.prisma.payable.groupBy({
        by: ['dueDate', 'categoryId'],
        where: { status: PayableStatus.OPEN, dueDate: { gte: dateOnly(today), lte: dateOnly(to) } },
        _sum: { amount: true },
      }),
      this.prisma.payable.aggregate({ where: { status: PayableStatus.OPEN, dueDate: { lt: dateOnly(today) } }, _sum: { amount: true } }),
      this.prisma.saleReturn.findMany({
        where: { createdAt: { gte: start, lte: end }, refundMethod: { in: [RefundMethod.CASH, RefundMethod.ORIGINAL] } },
        select: { createdAt: true, total: true },
      }),
    ]);

    const events: FlowEvent[] = [];
    let feesCents = 0;
    for (const row of sales) {
      const date = settlementDate(localDay(row.slot), row.settlementDays);
      if (date < from || date > to) continue;
      feesCents += Number(row.fee);
      events.push({
        date,
        cents: Number(row.net),
        direction: 'IN',
        category: `Vendas · ${row.methodName}`,
      });
    }
    for (const row of receipts) {
      events.push({ date: settlementDate(localDay(row.slot), row.settlementDays), cents: Number(row.net), direction: 'IN', category: 'Fiado recebido' });
    }
    for (const row of receivables) {
      const balance = cents(toNumber(row._sum.amount ?? 0)) - cents(toNumber(row._sum.paidAmount ?? 0));
      events.push({ date: isoDate(row.dueDate)!, cents: balance, direction: 'IN', category: 'Fiado a receber', pending: true });
    }

    const categoryNames = new Map(
      (await this.prisma.expenseCategory.findMany({ where: { id: { in: payablesOpen.map((p) => p.categoryId) } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]),
    );
    for (const row of payablesPaid) {
      events.push({ date: isoDate(row.day)!, cents: cents(toNumber(row.total)), direction: 'OUT', category: row.category });
    }
    for (const row of payablesOpen) {
      events.push({ date: isoDate(row.dueDate)!, cents: cents(toNumber(row._sum.amount ?? 0)), direction: 'OUT', category: categoryNames.get(row.categoryId) ?? '', pending: true });
    }
    for (const r of refunds) {
      events.push({ date: localDay(r.createdAt), cents: cents(toNumber(r.total)), direction: 'OUT', category: 'Devoluções a clientes' });
    }

    const flow = buildCashFlow(events, from, to, today);
    return {
      period: { from, to },
      today,
      ...flow,
      overdue: {
        receivables: reais(cents(toNumber(overdueReceivables._sum.amount ?? 0)) - cents(toNumber(overdueReceivables._sum.paidAmount ?? 0))),
        payables: reais(cents(toNumber(overduePayables._sum.amount ?? 0))),
      },
      cardFees: reais(feesCents),
    };
  }

  /**
   * Maior prazo de recebimento possível: o das formas cadastradas (pagamentos sem prazo gravado usam o
   * da forma) e o gravado em cada pagamento e recebimento (a forma pode ter tido prazo maior no passado).
   * Os índices em "settlementDays" fazem cada máximo ser uma leitura só.
   */
  private async maxSettlementDays() {
    const [methods, payments, receipts] = await Promise.all([
      this.prisma.paymentMethod.aggregate({ _max: { settlementDays: true } }),
      this.prisma.salePayment.aggregate({ _max: { settlementDays: true } }),
      this.prisma.customerReceipt.aggregate({ _max: { settlementDays: true } }),
    ]);
    const days = Math.max(0, methods._max.settlementDays ?? 0, payments._max.settlementDays ?? 0, receipts._max.settlementDays ?? 0);
    return Math.min(days, MAX_SETTLEMENT_DAYS);
  }

  /**
   * Vendas por intervalo de 15 minutos e forma de pagamento, já pelo líquido. Mesmas regras de antes,
   * feitas pelo banco: fiado e vale não são dinheiro entrando; o troco sai do dinheiro entregue (dos
   * pagamentos em dinheiro da venda, na ordem); a taxa da forma é arredondada em cada pagamento.
   */
  private salesBySlot(fromTime: Date, toTime: Date) {
    return this.prisma.$queryRaw<{ slot: Date; settlementDays: number; methodName: string; net: Prisma.Decimal; fee: Prisma.Decimal }[]>`
      WITH pay AS (
        SELECT s.id AS sale_id, p.id AS payment_id, s."occurredAt" AS at, ROUND(s."change" * 100) AS change_cents,
               p."methodName" AS method_name, p."methodKind"::text AS kind,
               COALESCE(p."feePercent", m."feePercent", 0) AS fee_percent,
               COALESCE(p."settlementDays", m."settlementDays", 0) AS settlement_days,
               ROUND(p.amount * 100) AS cents
        FROM sales s JOIN sale_payments p ON p."saleId" = s.id
        LEFT JOIN payment_methods m ON m.id = p."paymentMethodId"
        WHERE s.status = 'COMPLETED'
          AND s."occurredAt" BETWEEN (${fromTime.toISOString()}::timestamptz AT TIME ZONE 'UTC') AND (${toTime.toISOString()}::timestamptz AT TIME ZONE 'UTC')
          AND p."methodKind" NOT IN ('STORE_CREDIT', 'ON_ACCOUNT')
      ),
      net AS (
        SELECT pay.*,
          cents - CASE WHEN kind = 'CASH' THEN GREATEST(0, LEAST(cents, change_cents - COALESCE(
            SUM(cents) FILTER (WHERE kind = 'CASH') OVER (PARTITION BY sale_id ORDER BY payment_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)))
          ELSE 0 END AS amount
        FROM pay
      ),
      charged AS (
        SELECT net.*, ROUND(net.amount * net.fee_percent / 100) AS fee
        FROM net
      )
      SELECT date_bin('15 minutes', at, TIMESTAMP '2000-01-01') AS slot, settlement_days AS "settlementDays", method_name AS "methodName",
             SUM(amount - fee) AS net, SUM(fee) AS fee
      FROM charged
      GROUP BY 1, 2, 3`;
  }

  /** Recebimentos do fiado por intervalo de 15 minutos e forma, pelo líquido (taxa por recebimento). */
  private receiptsBySlot(fromTime: Date, toTime: Date) {
    return this.prisma.$queryRaw<{ slot: Date; settlementDays: number; net: Prisma.Decimal }[]>`
      SELECT date_bin('15 minutes', r."occurredAt", TIMESTAMP '2000-01-01') AS slot,
             COALESCE(r."settlementDays", m."settlementDays", 0) AS "settlementDays",
             SUM(ROUND(r.amount * 100) - ROUND(ROUND(r.amount * 100) * COALESCE(r."feePercent", m."feePercent", 0) / 100)) AS net
      FROM customer_receipts r LEFT JOIN payment_methods m ON m.id = r."paymentMethodId"
      WHERE r."occurredAt" BETWEEN (${fromTime.toISOString()}::timestamptz AT TIME ZONE 'UTC') AND (${toTime.toISOString()}::timestamptz AT TIME ZONE 'UTC')
      GROUP BY 1, 2`;
  }

  /**
   * Resultado do período (DRE gerencial): vendas − devoluções − custo das mercadorias vendidas
   * − taxas de cartão − perdas de estoque − despesas = resultado. Compra de mercadoria não é despesa:
   * ela vira custo quando a mercadoria é vendida (CMV pelo custo médio).
   */
  async result(query: { from?: string; to?: string }) {
    const { from, to } = this.period(query.from, query.to);
    const { start, end } = bounds(from, to);
    const startUtc = start.toISOString();
    const endUtc = end.toISOString();
    // Somas no banco (cada parcela arredondada como antes, item a item e pagamento a pagamento):
    // o período inteiro vira poucas linhas, em vez de todas as vendas com itens e pagamentos.
    const inPeriod = (column: Prisma.Sql) =>
      Prisma.sql`${column} BETWEEN (${startUtc}::timestamptz AT TIME ZONE 'UTC') AND (${endUtc}::timestamptz AT TIME ZONE 'UTC')`;
    const sum = (rows: { total: Prisma.Decimal | null }[]) => Number(rows[0]?.total ?? 0);

    const [salesTotals, cmvRows, feeRows, returnsTotals, returnedCostRows, lossRows, payables, openReceivables] = await Promise.all([
      this.prisma.sale.aggregate({
        where: { status: SaleStatus.COMPLETED, occurredAt: { gte: start, lte: end } },
        _sum: { grossTotal: true, itemsDiscount: true, orderDiscount: true, total: true },
        _count: true,
      }),
      this.prisma.$queryRaw<{ total: Prisma.Decimal | null }[]>`
        SELECT SUM(ROUND(i."unitCost" * i.quantity * 100)) AS total
        FROM sale_items i JOIN sales s ON s.id = i."saleId"
        WHERE s.status = 'COMPLETED' AND ${inPeriod(Prisma.sql`s."occurredAt"`)}`,
      // Taxa das formas que não são dinheiro na mão (cartão, PIX...): fiado, vale e dinheiro não têm taxa.
      this.prisma.$queryRaw<{ total: Prisma.Decimal | null }[]>`
        SELECT SUM(ROUND(ROUND(p.amount * 100) * COALESCE(p."feePercent", m."feePercent", 0) / 100)) AS total
        FROM sale_payments p JOIN sales s ON s.id = p."saleId" LEFT JOIN payment_methods m ON m.id = p."paymentMethodId"
        WHERE s.status = 'COMPLETED' AND ${inPeriod(Prisma.sql`s."occurredAt"`)}
          AND p."methodKind" NOT IN ('STORE_CREDIT', 'ON_ACCOUNT', 'CASH')`,
      this.prisma.saleReturn.aggregate({ where: { createdAt: { gte: start, lte: end } }, _sum: { total: true } }),
      this.prisma.$queryRaw<{ total: Prisma.Decimal | null }[]>`
        SELECT SUM(ROUND(i."unitCost" * i.quantity * 100)) AS total
        FROM sale_return_items i JOIN sale_returns r ON r.id = i."returnId"
        WHERE i.restock AND ${inPeriod(Prisma.sql`r."createdAt"`)}`,
      this.prisma.$queryRaw<{ total: Prisma.Decimal | null }[]>`
        SELECT SUM(ROUND(COALESCE(m."unitCost", p."costPrice") * m.quantity * 100)) AS total
        FROM stock_movements m JOIN products p ON p.id = m."productId"
        WHERE m.type = 'OUT_LOSS' AND ${inPeriod(Prisma.sql`m."occurredAt"`)}`,
      this.prisma.payable.findMany({
        where: { status: { not: PayableStatus.CANCELED }, dueDate: { gte: dateOnly(from), lte: dateOnly(to) } },
        select: { amount: true, paidAmount: true, status: true, category: { select: { name: true, code: true } } },
      }),
      this.prisma.receivable.aggregate({ where: { status: ReceivableStatus.OPEN }, _sum: { amount: true, paidAmount: true } }),
    ]);

    const grossCents = cents(toNumber(salesTotals._sum.grossTotal ?? 0));
    const discountCents = cents(toNumber(salesTotals._sum.itemsDiscount ?? 0)) + cents(toNumber(salesTotals._sum.orderDiscount ?? 0));
    const revenueCents = cents(toNumber(salesTotals._sum.total ?? 0));
    const cmvCents = sum(cmvRows);
    const feesCents = sum(feeRows);
    const returnsCents = cents(toNumber(returnsTotals._sum.total ?? 0));
    const returnedCostCents = sum(returnedCostRows);
    const lossesCents = sum(lossRows);

    const expenses = new Map<string, number>();
    let purchasesCents = 0;
    for (const p of payables) {
      const value = cents(toNumber(p.status === PayableStatus.PAID ? (p.paidAmount ?? p.amount) : p.amount));
      if (p.category.code === MERCHANDISE_CATEGORY) {
        purchasesCents += value;
        continue;
      }
      expenses.set(p.category.name, (expenses.get(p.category.name) ?? 0) + value);
    }
    const expensesCents = [...expenses.values()].reduce((a, b) => a + b, 0);

    const netRevenue = revenueCents - returnsCents;
    const cmv = cmvCents - returnedCostCents;
    const grossProfit = netRevenue - cmv;
    const result = grossProfit - feesCents - lossesCents - expensesCents;
    const percent = (value: number) => (netRevenue > 0 ? Math.round((value / netRevenue) * 1000) / 10 : 0);

    return {
      period: { from, to },
      salesCount: salesTotals._count,
      lines: {
        grossSales: reais(grossCents),
        discounts: reais(discountCents),
        sales: reais(revenueCents),
        returns: reais(returnsCents),
        netRevenue: reais(netRevenue),
        cmv: reais(cmv),
        grossProfit: reais(grossProfit),
        grossMargin: percent(grossProfit),
        cardFees: reais(feesCents),
        losses: reais(lossesCents),
        expenses: reais(expensesCents),
        result: reais(result),
        resultMargin: percent(result),
      },
      expenses: [...expenses.entries()].map(([category, value]) => ({ category, amount: reais(value), percent: percent(value) })).sort((a, b) => b.amount - a.amount),
      info: {
        merchandisePurchases: reais(purchasesCents),
        openReceivables: reais(cents(toNumber(openReceivables._sum.amount)) - cents(toNumber(openReceivables._sum.paidAmount))),
      },
    };
  }
}
