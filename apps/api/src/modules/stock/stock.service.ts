import { HttpStatus, Injectable } from '@nestjs/common';
import { DiscardedOperationKind, MovementSource, MovementType, Prisma, PurchaseRequestStatus } from '@prisma/client';
import { toNumber } from '../../common/decimal';
import { AppException, badRequest, ErrorCode, notFound } from '../../common/errors';
import { Paginated, toSkipTake } from '../../common/pagination';
import { assertNotDiscarded, markDiscarded } from '../../common/prisma/discarded';
import { compareIds, lockOperation, lockProduct, transactionWithRetry } from '../../common/prisma/locks';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { needsReorder, suggestOrderQuantity } from '../products/domain/replenishment';
import { productInclude, toProductView } from '../products/product.view';
import { SettingsService } from '../settings/settings.service';
import { ALL_ENTRY_TYPES, ALL_EXIT_TYPES, isEntry, ListMovementsQueryDto } from './stock.dto';

export interface RegisterMovementCommand {
  id?: string;
  productId: string;
  type: MovementType;
  quantity: number;
  note?: string;
  occurredAt?: Date;
  userId: string | null;
  source?: MovementSource;
}

type Tx = Prisma.TransactionClient;

const OPEN_REQUEST_STATUSES = [PurchaseRequestStatus.PENDING, PurchaseRequestStatus.ORDERED];
const AUTO_REQUEST_NOTE = 'Gerada automaticamente: estoque atingiu o ponto de pedido';

/** O que a baixa em lote precisa do produto depois de atualizar o saldo. */
const balanceSelect = {
  id: true,
  currentStock: true,
  costPrice: true,
  replenishmentEnabled: true,
  minimumStock: true,
  safetyStock: true,
  reorderPoint: true,
  avgDailyConsumption: true,
  maxDailyConsumption: true,
  leadTimeDays: true,
} satisfies Prisma.ProductSelect;

type BalanceRow = Prisma.ProductGetPayload<{ select: typeof balanceSelect }>;

const movementInclude = {
  product: { select: { id: true, name: true, sku: true, unit: true } },
  user: { select: { id: true, name: true } },
} satisfies Prisma.StockMovementInclude;

type MovementWithRelations = Prisma.StockMovementGetPayload<{ include: typeof movementInclude }>;

const toMovementView = ({ unitCost: _unitCost, ...movement }: MovementWithRelations) => ({
  ...movement,
  quantity: toNumber(movement.quantity),
  balanceAfter: toNumber(movement.balanceAfter),
  direction: isEntry(movement.type) ? 'IN' : 'OUT',
});

@Injectable()
export class StockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Registra uma entrada ou saída de forma atômica:
   *  1. atualiza o saldo (com trava de linha — duas vendas simultâneas não "furam" o estoque);
   *  2. grava a movimentação no livro de registros;
   *  3. em saídas, gera uma solicitação de pedido se o saldo atingiu o ponto de pedido.
   * É idempotente pelo `id`: reenviar a mesma movimentação (ex.: sincronização offline) não duplica.
   */
  async register(command: RegisterMovementCommand, ip: string) {
    const settings = await this.settings.get();
    const { result, link } = await transactionWithRetry(this.prisma, async (tx) => {
      // Movimentação da fila do aparelho: descartada lá antes de chegar, não entra.
      if (command.id) {
        await lockOperation(tx, command.id);
        await assertNotDiscarded(tx, command.id, DiscardedOperationKind.STOCK_MOVEMENT);
      }
      await lockProduct(tx, command.productId);
      const result = await this.registerInTransaction(tx, command, {
        allowNegative: settings.allowNegativeStock,
        coverageDays: settings.orderCoverageDays,
      });
      const link = result.duplicated ? null : await this.audit.logInTransaction(tx, {
        userId: command.userId ?? undefined,
        action: 'stock.movement',
        entity: 'stock-movement',
        entityId: result.movement.id,
        details: { productId: command.productId, type: command.type, quantity: command.quantity },
        ip,
      });
      return { result, link };
    });
    this.audit.anchor(link);
    return result;
  }

  /**
   * Várias movimentações gravadas juntas (ou nenhuma), em transação própria — usada pela integração
   * com PDV externo. Idempotente pelo id de cada movimentação: o reenvio devolve as já gravadas.
   */
  async registerBatch(commands: (RegisterMovementCommand & { id: string })[]) {
    const settings = await this.settings.get();
    const options = { allowNegative: settings.allowNegativeStock, coverageDays: settings.orderCoverageDays };
    const run = () => transactionWithRetry(this.prisma, (tx) => this.registerManyInTransaction(tx, commands, options));
    try {
      return await run();
    } catch (error) {
      // O mesmo lote chegou duas vezes ao mesmo tempo: o outro já gravou, então agora tudo é reenvio.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return run();
      throw error;
    }
  }

  /**
   * Mesma regra do `register`, dentro de uma transação já aberta — usada pelo caixa:
   * a venda e a baixa de todos os itens são gravadas juntas (ou nada é gravado).
   */
  async registerInTransaction(
    tx: Tx,
    command: RegisterMovementCommand,
    options: { allowNegative: boolean; coverageDays: number; allowTrashed?: boolean },
  ) {
    if (command.id) {
      const existing = await tx.stockMovement.findUnique({ where: { id: command.id }, include: movementInclude });
      if (existing) return { movement: toMovementView(existing), purchaseRequestCreated: false, duplicated: true };
    }

    const entry = isEntry(command.type);
    const target = await tx.product.findUnique({ where: { id: command.productId }, select: { isKit: true, name: true } });
    if (target?.isKit) throw badRequest(`"${target.name}" é um kit: o estoque é o dos itens que o compõem`);
    await this.applyBalanceChange(tx, command, entry, options.allowNegative, options.allowTrashed ?? false);

    const product = await tx.product.findUniqueOrThrow({ where: { id: command.productId }, include: productInclude });
    const movement = await tx.stockMovement.create({
      data: {
        id: command.id,
        productId: command.productId,
        type: command.type,
        quantity: command.quantity,
        balanceAfter: product.currentStock,
        unitCost: command.type === MovementType.OUT_LOSS ? product.costPrice : undefined,
        note: command.note,
        source: command.source ?? MovementSource.APP,
        userId: command.userId,
        occurredAt: command.occurredAt ?? new Date(),
      },
      include: movementInclude,
    });

    const view = toProductView(product);
    const purchaseRequestCreated =
      !entry && (await this.createPurchaseRequestIfNeeded(tx, view, options.coverageDays));

    return { movement: toMovementView(movement), product: view, purchaseRequestCreated, duplicated: false };
  }

  /**
   * Várias movimentações numa transação já aberta (venda, cancelamento, devolução), com as mesmas
   * regras e a mesma idempotência pelo id do `registerInTransaction`, mas com poucas idas ao banco:
   *  - uma consulta para descobrir as já gravadas (reenvio);
   *  - um UPDATE … RETURNING por linha, em ordem crescente de produto: duas vendas com os mesmos
   *    itens em ordens diferentes travam as linhas na mesma sequência e nunca entram em deadlock;
   *  - um único INSERT das movimentações e, se preciso, um das solicitações de pedido.
   * Devolve, por id, o saldo depois da movimentação e se ela já existia (reenvio).
   */
  async registerManyInTransaction(
    tx: Tx,
    commands: (RegisterMovementCommand & { id: string })[],
    options: { allowNegative: boolean; coverageDays: number; allowTrashed?: boolean },
  ) {
    const results = new Map<string, { balanceAfter: number; duplicated: boolean }>();
    if (!commands.length) return { registered: 0, results };
    const already = await tx.stockMovement.findMany({
      where: { id: { in: commands.map((c) => c.id) } },
      select: { id: true, balanceAfter: true },
    });
    for (const m of already) results.set(m.id, { balanceAfter: toNumber(m.balanceAfter), duplicated: true });
    // sort é estável: linhas do mesmo produto mantêm a ordem original.
    const pending = commands.filter((c) => !results.has(c.id)).sort((a, b) => compareIds(a.productId, b.productId));
    if (!pending.length) return { registered: 0, results };

    const now = new Date();
    const movements: Prisma.StockMovementCreateManyInput[] = [];
    const afterExit = new Map<string, BalanceRow>();
    for (const command of pending) {
      const entry = isEntry(command.type);
      const row = await this.updateBalance(tx, command, entry, options.allowNegative, options.allowTrashed ?? false);
      movements.push({
        id: command.id,
        productId: command.productId,
        type: command.type,
        quantity: command.quantity,
        balanceAfter: row.currentStock,
        unitCost: command.type === MovementType.OUT_LOSS ? row.costPrice : undefined,
        note: command.note,
        source: command.source ?? MovementSource.APP,
        userId: command.userId,
        occurredAt: command.occurredAt ?? now,
      });
      results.set(command.id, { balanceAfter: toNumber(row.currentStock), duplicated: false });
      if (!entry) afterExit.set(row.id, row);
    }
    await tx.stockMovement.createMany({ data: movements });
    await this.createPurchaseRequestsIfNeeded(tx, [...afterExit.values()], options.coverageDays);
    return { registered: movements.length, results };
  }

  /**
   * Descarta da fila do aparelho uma movimentação que ainda não chegou. Já gravada: não descarta nada.
   * Senão, marca o id como descartado e o envio atrasado é recusado (ver `register`).
   */
  async discard(id: string, userId: string, ip: string) {
    const { recorded, link } = await transactionWithRetry(this.prisma, async (tx) => {
      await lockOperation(tx, id);
      if (await tx.stockMovement.findUnique({ where: { id }, select: { id: true } })) return { recorded: true, link: null };
      const fresh = await markDiscarded(tx, id, DiscardedOperationKind.STOCK_MOVEMENT);
      const link = fresh
        ? await this.audit.logInTransaction(tx, { userId, action: 'stock.discard', entity: 'stock-movement', entityId: id, ip })
        : null;
      return { recorded: false, link };
    });
    this.audit.anchor(link);
    return { recorded };
  }

  async list(query: ListMovementsQueryDto): Promise<Paginated<ReturnType<typeof toMovementView>>> {
    const typeFilter = query.type
      ? { type: query.type }
      : query.direction
        ? { type: { in: query.direction === 'IN' ? ALL_ENTRY_TYPES : ALL_EXIT_TYPES } }
        : {};

    const where: Prisma.StockMovementWhereInput = {
      ...typeFilter,
      ...(query.productId && { productId: query.productId }),
      ...((query.from || query.to) && { occurredAt: { gte: query.from, lte: query.to } }),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.stockMovement.findMany({
        where,
        include: movementInclude,
        orderBy: { occurredAt: 'desc' },
        ...toSkipTake(query),
      }),
      this.prisma.stockMovement.count({ where }),
    ]);
    return { items: items.map(toMovementView), total, page: query.page, pageSize: query.pageSize };
  }

  private async applyBalanceChange(
    tx: Tx,
    { productId, quantity }: RegisterMovementCommand,
    entry: boolean,
    allowNegative: boolean,
    /** Venda feita offline de um produto que foi para a lixeira nesse meio-tempo: a venda aconteceu. */
    allowTrashed: boolean,
  ) {
    const guard = entry || allowNegative ? {} : { currentStock: { gte: quantity } };
    const notTrashed = allowTrashed ? {} : { deletedAt: null };
    // isKit no próprio UPDATE: se o produto virou kit enquanto esta transação esperava a trava, o
    // PostgreSQL reavalia o filtro sobre a linha nova e não mexe no saldo.
    const { count } = await tx.product.updateMany({
      where: { id: productId, isKit: false, ...notTrashed, ...guard },
      data: { currentStock: entry ? { increment: quantity } : { decrement: quantity } },
    });
    if (count === 1) return;

    const product = await tx.product.findFirst({ where: { id: productId, ...notTrashed } });
    if (!product) throw notFound('Produto');
    if (product.isKit) throw badRequest(`"${product.name}" é um kit: o estoque é o dos itens que o compõem`);
    throw new AppException(
      HttpStatus.CONFLICT,
      `Estoque insuficiente: saldo atual de "${product.name}" é ${toNumber(product.currentStock)}`,
      ErrorCode.INSUFFICIENT_STOCK,
    );
  }

  /** Atualiza o saldo numa única ida ao banco (UPDATE … RETURNING) e já devolve o que a reposição precisa. */
  private async updateBalance(
    tx: Tx,
    { productId, quantity }: RegisterMovementCommand,
    entry: boolean,
    allowNegative: boolean,
    allowTrashed: boolean,
  ): Promise<BalanceRow> {
    const guard = entry || allowNegative ? {} : { currentStock: { gte: quantity } };
    const notTrashed = allowTrashed ? {} : { deletedAt: null };
    try {
      return await tx.product.update({
        where: { id: productId, isKit: false, ...notTrashed, ...guard },
        data: { currentStock: entry ? { increment: quantity } : { decrement: quantity } },
        select: balanceSelect,
      });
    } catch (error) {
      // P2025 = nenhuma linha atendeu ao filtro (não é erro de SQL: a transação continua válida).
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025')) throw error;
    }
    const product = await tx.product.findFirst({ where: { id: productId, ...notTrashed }, select: { name: true, isKit: true, currentStock: true } });
    if (!product) throw notFound('Produto');
    if (product.isKit) throw badRequest(`"${product.name}" é um kit: o estoque é o dos itens que o compõem`);
    throw new AppException(
      HttpStatus.CONFLICT,
      `Estoque insuficiente: saldo atual de "${product.name}" é ${toNumber(product.currentStock)}`,
      ErrorCode.INSUFFICIENT_STOCK,
    );
  }

  /**
   * Solicitações automáticas dos itens que atingiram o ponto de pedido e ainda não têm uma em aberto.
   * As linhas desses produtos já estão travadas por esta transação: outra venda simultânea só
   * consulta depois que esta terminar, e não abre uma segunda solicitação.
   */
  private async createPurchaseRequestsIfNeeded(tx: Tx, rows: BalanceRow[], coverageDays: number) {
    const due = rows.filter(
      (row) =>
        row.replenishmentEnabled &&
        needsReorder(toNumber(row.currentStock), {
          minimumStock: toNumber(row.minimumStock),
          safetyStock: toNumber(row.safetyStock),
          reorderPoint: toNumber(row.reorderPoint),
        }),
    );
    if (!due.length) return;
    const open = await tx.purchaseRequest.findMany({
      where: { productId: { in: due.map((row) => row.id) }, status: { in: OPEN_REQUEST_STATUSES } },
      select: { productId: true },
    });
    const hasOpen = new Set(open.map((r) => r.productId));
    const create = due.filter((row) => !hasOpen.has(row.id));
    if (!create.length) return;
    await tx.purchaseRequest.createMany({
      data: create.map((row) => {
        const stock = toNumber(row.currentStock);
        const profile = {
          avgDailyConsumption: toNumber(row.avgDailyConsumption),
          maxDailyConsumption: toNumber(row.maxDailyConsumption),
          leadTimeDays: row.leadTimeDays,
        };
        return {
          productId: row.id,
          suggestedQuantity: suggestOrderQuantity(stock, profile, coverageDays),
          stockAtRequest: stock,
          reorderPoint: row.reorderPoint,
          note: AUTO_REQUEST_NOTE,
        };
      }),
    });
  }

  /** Abre uma solicitação de pedido automática, se ainda não houver uma em aberto para o item. */
  private async createPurchaseRequestIfNeeded(
    tx: Tx,
    product: ReturnType<typeof toProductView>,
    coverageDays: number,
  ): Promise<boolean> {
    if (!product.replenishmentEnabled || !needsReorder(product.currentStock, product)) return false;

    const open = await tx.purchaseRequest.findFirst({
      where: { productId: product.id, status: { in: OPEN_REQUEST_STATUSES } },
    });
    if (open) return false;

    await tx.purchaseRequest.create({
      data: {
        productId: product.id,
        suggestedQuantity: suggestOrderQuantity(product.currentStock, product, coverageDays),
        stockAtRequest: product.currentStock,
        reorderPoint: product.reorderPoint,
        note: AUTO_REQUEST_NOTE,
      },
    });
    return true;
  }
}
