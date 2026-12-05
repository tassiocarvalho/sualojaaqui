import { HttpStatus, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { CashSessionStatus, DiscardedOperationKind, MovementSource, MovementType, PaymentKind, Prisma, SaleStatus, type PaymentMethod } from '@prisma/client';
import { AuthUser } from '../../common/auth/auth-user';
import { OFFLINE_OPERATOR_AUDIENCE, OFFLINE_OPERATOR_TTL_SECONDS, type OfflineOperatorPayload } from '../../common/auth/offline-operator';
import { hasPermission, Permission } from '../../common/auth/permissions';
import { toNumber } from '../../common/decimal';
import { AppException, badRequest, ErrorCode, notFound } from '../../common/errors';
import { isValidDocument } from '../../common/document';
import { deterministicUuid } from '../../common/ids';
import { toJson } from '../../common/json';
import { Paginated, toSkipTake } from '../../common/pagination';
import { assertNotDiscarded, markDiscarded } from '../../common/prisma/discarded';
import { compareIds, lockCashSession, lockCustomer, lockOperation, lockSale, transactionWithRetry } from '../../common/prisma/locks';
import { PrismaService } from '../../common/prisma/prisma.service';
import { type AuditEntry, AuditService } from '../audit/audit.service';
import { type KitPartRef, sameParts, statesDuring } from '../products/domain/kit-composition';
import { SettingsService } from '../settings/settings.service';
import { StockService } from '../stock/stock.service';
import { calculateSale, fromCents, SaleRuleError, settlePayments } from './domain/sale-calculator';
import { saleFingerprint } from './domain/sale-fingerprint';
import { AbandonSaleDto, CancelSaleDto, CreateSaleDto, ListSalesQueryDto, type PaymentDto } from './pos.dto';
import { ReceivablesService } from './receivables.service';
import { saleInclude, toSaleView, type SaleView } from './sale.view';
import { StoreCreditsService } from './store-credits.service';
import { SupervisorAuthorizationService } from './supervisor-authorization.service';

const money = (value: number) => value.toFixed(2).replace('.', ',');
/** reconciled: o comprovante não valeu e o gerente atestou quem vendeu (conciliação). */
type OperatorProof = 'sender' | 'token' | 'reconciled';
/**
 * Folga entre o relógio do caixa (hora da venda) e o do servidor (emissão do comprovante do operador).
 * Computador de loja com relógio errado é comum (minutos, às vezes horas de fuso mal configurado):
 * a folga só impede usar um comprovante obtido muito depois para assinar uma venda antiga.
 */
const OPERATOR_CLOCK_SKEW_SECONDS = 12 * 60 * 60;
type SaleProduct = Prisma.ProductGetPayload<{ include: { kitComponents: { include: { component: { select: { costPrice: true; isKit: true } } } } } }>;
/** A venda já foi gravada por um envio simultâneo (ver create). */
class AlreadyRecorded extends Error {}
/** Formas de fábrica: o tipo delas nunca muda (ver o cadastro de formas de pagamento). */
const FACTORY_KINDS: PaymentKind[] = [PaymentKind.CASH, PaymentKind.STORE_CREDIT, PaymentKind.ON_ACCOUNT];
/** Vale-troca e fiado nunca dão troco. */
const NO_CHANGE_KINDS: PaymentKind[] = [PaymentKind.STORE_CREDIT, PaymentKind.ON_ACCOUNT];
/** Forma de pagamento que mudou entre a venda offline e o envio (vai para a auditoria). */
interface PaymentDivergence {
  methodId: string;
  rule: string;
  changed: string[];
  atSale: Record<string, unknown>;
  today: Record<string, unknown>;
}
/** Kit cuja composição vendida não pode ser confirmada: vai para a validação do gerente. */
interface PendingKit {
  index: number;
  product: SaleProduct;
  reason: string;
  sold: KitPartRef[] | null;
  versions: { validFrom: Date; validTo: Date | null; components: KitPartRef[] }[];
}
const cashClosed = (message = 'Este caixa já foi fechado') => new AppException(HttpStatus.CONFLICT, message, ErrorCode.CASH_CLOSED);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Quem registrou a venda no caixa (pode ter sido desativado depois: a venda aconteceu enquanto ele estava lá). */
const toOperator = (user: Prisma.UserGetPayload<object>): AuthUser => ({
  id: user.id,
  name: user.name,
  username: user.username,
  role: user.role,
  email: user.email,
  mustChangePassword: false,
  hasPin: user.pinHash !== null,
  termsAccepted: true,
});

/** Itens de estoque de um item vendido: o próprio produto ou, no kit, os itens dele (composição da venda). */
export function expandKit(item: { productId: string; quantity: Prisma.Decimal | number; kitComponents: Prisma.JsonValue | null }, quantity?: number) {
  const sold = quantity ?? toNumber(item.quantity);
  const components = Array.isArray(item.kitComponents) ? (item.kitComponents as unknown as { productId: string; quantity: number }[]) : null;
  if (!components?.length) return [{ productId: item.productId, quantity: sold, kit: false }];
  return components.map((c) => ({ productId: c.productId, quantity: Math.round(sold * c.quantity * 1000) / 1000, kit: true }));
}

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stock: StockService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly authorization: SupervisorAuthorizationService,
    private readonly credits: StoreCreditsService,
    private readonly receivables: ReceivablesService,
    private readonly jwt: JwtService,
  ) {}

  /**
   * Finaliza uma venda: confere preços, descontos e pagamentos, grava a venda e dá baixa
   * no estoque de todos os itens numa única transação. Idempotente pelo id gerado no caixa.
   */
  async create(dto: CreateSaleDto, user: AuthUser, token: string | undefined, ip: string) {
    const fingerprint = saleFingerprint(dto);
    const existing = await this.findExisting(dto.id);
    if (existing) return this.duplicateOf(existing, fingerprint);

    const offline = dto.offline === true;
    // Conciliação: venda da fila recusada antes (ver CreateSaleDto.reconcile). Quem concilia é o gerente
    // que envia ou o que autoriza com o PIN no caixa; os ajustes feitos para aceitar a venda vão para a auditoria.
    const reconcile = dto.reconcile === true;
    if (reconcile && !offline) throw badRequest('Só uma venda da fila do caixa pode ser conciliada');
    const reconciledById = reconcile
      ? ((await this.authorization.resolve(user, Permission.SALE_RECONCILE, token, { scope: dto.id, reason: 'Registrar uma venda recusada pelo servidor' })) ?? user.id)
      : null;
    const adjustments: string[] = [];

    const session = await this.prisma.cashSession.findUnique({ where: { id: dto.sessionId } });
    if (!session) throw notFound('Caixa');
    // Venda offline que chega depois do fechamento (o caixa foi fechado em outro aparelho): ela aconteceu
    // no balcão e o dinheiro está na gaveta. Entra no turno dela sem mudar o fechamento já conferido;
    // o relatório do caixa mostra à parte o que chegou depois. Venda online num caixa fechado continua recusada.
    if (session.status !== CashSessionStatus.OPEN && !offline) throw cashClosed();

    // Quem vendeu (na venda offline, pode não ser quem está enviando agora). Autorizações e o nome na venda são dele.
    const { operator, proof } = await this.resolveOperator(dto, user, reconcile ? adjustments : null);

    const productIds = [...new Set(dto.items.map((item) => item.productId))];
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      include: { kitComponents: { include: { component: { select: { costPrice: true, isKit: true } } } } },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    for (const item of dto.items) if (!byId.has(item.productId)) throw notFound('Produto da venda');
    const { parts, kitChanges } = await this.soldCompositions(dto, byId, offline, reconcile ? adjustments : null);

    const divergences = this.checkPrices(dto, byId, offline);
    const { payments, divergences: paymentDivergences } = await this.resolvePayments(dto, offline);
    const customer = await this.resolveCustomer(dto, payments, offline, reconcile ? adjustments : null);
    await this.checkStoreCredits(payments, customer.id, offline);
    const onAccountCents = payments.filter((p) => p.method.kind === PaymentKind.ON_ACCOUNT).reduce((sum, p) => sum + Math.round(p.amount * 100), 0);

    let totals: ReturnType<typeof calculateSale>;
    let settlement: ReturnType<typeof settlePayments>;
    try {
      totals = calculateSale(dto.items, dto.orderDiscount);
      settlement = settlePayments(
        totals.totalCents,
        payments.map((p) => ({ amount: p.amount, allowsChange: p.method.allowsChange })),
      );
    } catch (error) {
      if (error instanceof SaleRuleError) throw badRequest(error.message);
      throw error;
    }

    const settings = await this.settings.get();
    const discountAuthorizedById =
      totals.maxDiscountPercent > settings.pos.maxDiscountPercent
        ? await this.discountAuthorization(operator, user, token, dto.id, settings.pos.maxDiscountPercent, reconcile ? adjustments : null)
        : null;

    let result;
    try {
      // Ordem das travas: a venda (pelo id) → caixa → cliente → vale → produtos (ver common/prisma/locks.ts).
      result = await transactionWithRetry(this.prisma, async (tx) => {
        // Descartada da fila do caixa antes de chegar (envio que tinha ficado sem resposta): não entra.
        await lockOperation(tx, dto.id);
        await assertNotDiscarded(tx, dto.id, DiscardedOperationKind.SALE);
        // O mesmo envio chegou duas vezes ao mesmo tempo: o segundo esperou a trava e encontra o primeiro
        // gravado. Responde "já registrada" antes de conferir fiado ou estoque de novo (que já contam esta venda).
        if (await tx.sale.findUnique({ where: { id: dto.id }, select: { id: true } })) throw new AlreadyRecorded();
        // O fechamento do caixa espera esta venda terminar (ou ela encontra o caixa já fechado).
        const status = await lockCashSession(tx, session.id, 'share');
        const afterClose = offline && status === CashSessionStatus.CLOSED;
        if (status !== CashSessionStatus.OPEN && !afterClose) throw cashClosed();
        // Venda offline com horário fora do turno: o caixa que vendeu não sabia que o turno tinha sido
        // fechado em outro aparelho, ou o relógio dele está errado. A venda aconteceu (o dinheiro está na
        // gaveta) e entra no turno em que foi feita; a auditoria registra o horário para a conferência.
        let outsideShift = false;
        if (offline) {
          const shift = await tx.cashSession.findUniqueOrThrow({ where: { id: session.id }, select: { openedAt: true, closedAt: true } });
          outsideShift = dto.occurredAt < shift.openedAt || Boolean(shift.closedAt && dto.occurredAt > shift.closedAt);
        }

        // Fiado: o limite é conferido com o cliente travado — duas vendas simultâneas não estouram o limite.
        let creditAuthorizedById: string | null = null;
        if (onAccountCents) {
          await lockCustomer(tx, customer.id!);
          creditAuthorizedById = await this.receivables.assertCredit(
            customer.id!,
            fromCents(onAccountCents),
            { user: operator, token, saleId: dto.id, offline },
            tx,
          );
        }

        const created = await tx.sale.create({
          data: {
            id: dto.id,
            sessionId: session.id,
            // Hora da gravação tirada depois da trava do caixa: comparada com o fechamento, diz quais
            // vendas chegaram depois dele (uma que esperou o fechamento terminar fica com hora posterior).
            createdAt: new Date(),
            operatorId: operator.id,
            grossTotal: fromCents(totals.grossCents),
            itemsDiscount: fromCents(totals.itemsDiscountCents),
            orderDiscountType: dto.orderDiscount?.value ? dto.orderDiscount.type : null,
            orderDiscountValue: dto.orderDiscount?.value ? dto.orderDiscount.value : null,
            orderDiscount: fromCents(totals.orderDiscountCents),
            total: fromCents(totals.totalCents),
            paidTotal: fromCents(settlement.paidCents),
            change: fromCents(settlement.changeCents),
            discountAuthorizedById,
            customerId: customer.id,
            customerName: customer.name,
            customerDocument: customer.document,
            removedItems: dto.removedItems?.length ? toJson(dto.removedItems) : undefined,
            offline,
            requestHash: fingerprint,
            occurredAt: dto.occurredAt,
            items: {
              // createMany: um INSERT para todos os itens (em vez de um por item).
              createMany: {
                data: dto.items.map((item, index) => {
                  const product = byId.get(item.productId)!;
                  const calculated = totals.items[index];
                  // Kit: a composição que saiu (cancelamento e devolução devolvem exatamente estes itens).
                  const kit = parts[index];
                  return {
                    position: index + 1,
                    productId: product.id,
                    productName: product.name,
                    sku: product.sku,
                    unit: product.unit,
                    quantity: item.quantity,
                    unitPrice: item.unitPrice,
                    // Kit: custo = soma dos custos dos itens.
                    unitCost: kit
                      ? Math.round(kit.reduce((sum, c) => sum + toNumber(c.costPrice) * c.quantity, 0) * 10_000) / 10_000
                      : product.costPrice,
                    kitComponents: kit ? toJson(kit.map((c) => ({ productId: c.componentId, quantity: c.quantity }))) : undefined,
                    discountType: item.discount?.value ? item.discount.type : null,
                    discountValue: item.discount?.value ? item.discount.value : null,
                    discount: fromCents(calculated.discountCents),
                    total: fromCents(calculated.totalCents),
                  };
                }),
              },
            },
            payments: {
              createMany: {
                data: payments.map((p) => ({
                  paymentMethodId: p.method.id,
                  methodName: p.method.name,
                  methodKind: p.method.kind,
                  feePercent: p.method.feePercent,
                  settlementDays: p.method.settlementDays,
                  amount: p.amount,
                  storeCreditId: p.method.kind === PaymentKind.STORE_CREDIT ? p.storeCreditId : null,
                  installments: p.method.kind === PaymentKind.ON_ACCOUNT ? (p.installments ?? 1) : null,
                })),
              },
            },
          },
        });

        // Vale-troca: desconta o saldo (vales em ordem de id, como as outras travas). Fiado: gera as parcelas a receber.
        const creditPayments = payments.filter((p) => p.method.kind === PaymentKind.STORE_CREDIT).sort((a, b) => compareIds(a.storeCreditId!, b.storeCreditId!));
        for (const p of creditPayments) {
          await this.credits.redeem(tx, { creditId: p.storeCreditId!, amount: p.amount, saleId: dto.id, userId: operator.id, offline });
        }
        if (onAccountCents) {
          await this.receivables.createForSale(tx, {
            customerId: customer.id!,
            saleId: dto.id,
            saleNumber: created.number,
            amount: fromCents(onAccountCents),
            installments: Math.max(...payments.filter((p) => p.method.kind === PaymentKind.ON_ACCOUNT).map((p) => p.installments ?? 1)),
            occurredAt: dto.occurredAt,
          });
        }

        // Venda offline já aconteceu no balcão: nunca é barrada por saldo do sistema.
        const allowNegative = offline || !settings.pos.blockSaleWithoutStock;
        const lines = dto.items.flatMap((item, index) => {
          const product = byId.get(item.productId)!;
          const kit = parts[index];
          return kit
            ? kit.map((c, k) => ({
                id: deterministicUuid(`sale:${dto.id}:${index}:${k}`),
                productId: c.componentId,
                quantity: Math.round(item.quantity * c.quantity * 1000) / 1000,
                note: `Venda nº ${created.number} (kit ${product.name})`,
              }))
            : [{ id: deterministicUuid(`sale:${dto.id}:${index}`), productId: item.productId, quantity: item.quantity, note: `Venda nº ${created.number}` }];
        });
        await this.stock.registerManyInTransaction(
          tx,
          lines.map((line) => ({ ...line, type: MovementType.OUT_SALE, source: MovementSource.PDV, userId: operator.id, occurredAt: dto.occurredAt })),
          { allowNegative, coverageDays: settings.orderCoverageDays, allowTrashed: offline },
        );
        const view = toSaleView(await tx.sale.findUniqueOrThrow({ where: { id: created.id }, include: saleInclude }));
        // Último passo: a venda e o registro dela na auditoria são gravados juntos (ou nenhum).
        const entries = this.saleAuditEntries(view, dto, divergences, user, ip, { operator, proof, afterClose, sessionId: session.id });
        if (paymentDivergences.length) {
          entries.push({
            userId: operator.id,
            action: 'sale.payment-divergence',
            entity: 'sale',
            entityId: view.id,
            details: toJson({ number: view.number, payments: paymentDivergences }),
            ip,
          });
        }
        if (creditAuthorizedById) {
          entries.push({
            userId: user.id,
            action: 'sale.credit-override',
            entity: 'sale',
            entityId: view.id,
            details: { number: view.number, amount: fromCents(onAccountCents), authorizedById: creditAuthorizedById },
            ip,
          });
        }
        const base = { userId: operator.id, entity: 'sale', entityId: view.id, ip };
        if (kitChanges.length) {
          // Kit alterado entre a venda offline e o envio: a baixa foi pela composição vendida.
          entries.push({ ...base, action: 'sale.kit-changed', details: toJson({ number: view.number, items: kitChanges }) });
        }
        if (outsideShift) {
          entries.push({
            ...base,
            action: 'sale.outside-shift',
            details: { number: view.number, occurredAt: dto.occurredAt.toISOString(), sessionId: session.id, sentById: user.id },
          });
        }
        if (reconcile) {
          entries.push({
            userId: reconciledById!,
            action: 'sale.reconcile',
            entity: 'sale',
            entityId: view.id,
            details: toJson({ number: view.number, total: view.total, sentById: user.id, reason: dto.reconcileReason ?? null, adjustments }),
            ip,
          });
        }
        return { view, link: await this.audit.logInTransaction(tx, ...entries) };
      });
    } catch (error) {
      // A mesma venda chegou duas vezes ao mesmo tempo (reenvio offline): devolve a que foi gravada.
      if (error instanceof AlreadyRecorded || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) {
        const duplicate = await this.findExisting(dto.id);
        if (duplicate) return this.duplicateOf(duplicate, fingerprint);
      }
      throw error;
    }

    this.audit.anchor(result.link);
    return { sale: result.view, duplicated: false };
  }

  /**
   * Composição de cada item: null para produto simples; para kit, os itens que saíram e o custo deles.
   * O caixa manda a composição que viu na hora da venda (lista vazia: viu um produto simples):
   *  - igual à atual: vale a atual;
   *  - venda online diferente: recusada (o kit mudou no meio do atendimento; o operador refaz o item);
   *  - venda offline diferente: vale a vendida, se o kit teve essa composição numa época em que o caixa
   *    podia conhecê-la (kit_composition_versions); a diferença vai para a auditoria;
   *  - venda offline de um caixa antigo, sem a composição (o campo nem veio): vale o que o produto era na
   *    hora da venda pelo histórico, se foi uma coisa só perto dela (o relógio do caixa pode estar errado):
   *    os itens da composição daquela data, mesmo que hoje ele seja produto simples, ou o próprio produto,
   *    se ele nunca foi kit naquela época.
   * Nos demais casos (composição que o kit nunca teve, produto simples que virou kit, item que virou kit
   * ou saiu do cadastro, troca ou conversão perto da hora da venda) ninguém escolhe sozinho: a venda pede a
   * validação do gerente (KIT_VALIDATION_REQUIRED, com as composições conhecidas). Na conciliação, ele
   * informa os itens que de fato saíram, ou que saiu o próprio produto, se hoje ele é simples
   * (kitResolutions), e só então o estoque se move.
   */
  private async soldCompositions(dto: CreateSaleDto, byId: Map<string, SaleProduct>, offline: boolean, adjustments: string[] | null) {
    const conflict = (name: string, detail: string) =>
      new AppException(HttpStatus.CONFLICT, `A composição de "${name}" mudou${detail}. Confira o kit e passe o item de novo.`, ErrorCode.CONFLICT);
    // Validação do gerente por item: os itens que saíram, ou null quando saiu o próprio produto (simples hoje).
    const resolutions = new Map<number, KitPartRef[] | null>();
    for (const resolution of dto.kitResolutions ?? []) {
      if (resolutions.has(resolution.index)) throw badRequest('O mesmo item do kit foi validado duas vezes');
      if (resolution.simple && resolution.components?.length) throw badRequest('Informe os itens que saíram ou que saiu o próprio produto, não os dois');
      resolutions.set(resolution.index, resolution.simple ? null : (resolution.components ?? []).map((c) => ({ productId: c.productId, quantity: c.quantity })));
    }
    if (resolutions.size && !adjustments) throw badRequest('Os itens do kit só são validados na conciliação do gerente');
    if ([...resolutions.keys()].some((index) => index >= dto.items.length)) throw badRequest('O item do kit validado não existe nesta venda');

    const currentOf = (product: SaleProduct): KitPartRef[] =>
      product.isKit ? product.kitComponents.map((c) => ({ productId: c.componentId, quantity: toNumber(c.quantity) })) : [];
    type Decision = { refs: KitPartRef[] | null; source: 'current' | 'sold' | 'version' | 'validated' };
    const decisions: (Decision | null)[] = [];
    const checks: { index: number; product: SaleProduct; sold: KitPartRef[] | null }[] = [];

    dto.items.forEach((item, index) => {
      const product = byId.get(item.productId)!;
      const current = currentOf(product);
      // undefined: caixa de versão antiga, que não manda a composição; []: o caixa viu um produto simples.
      const sold = item.kitComponents?.map((c) => ({ productId: c.productId, quantity: c.quantity }));
      if (sold === undefined) {
        if (!offline) {
          // Online o operador está no balcão: vale o cadastro de agora.
          decisions[index] = { refs: product.isKit ? current : null, source: 'current' };
        } else {
          // Offline, o histórico diz o que o produto era na hora da venda (hoje ele pode ser outra coisa).
          decisions[index] = null;
          checks.push({ index, product, sold: null });
        }
      } else if (!product.isKit && !sold.length) {
        decisions[index] = { refs: null, source: 'current' }; // produto simples, vendido como simples
      } else if (product.isKit && sameParts(sold, current)) {
        decisions[index] = { refs: current, source: 'current' };
      } else if (!offline) {
        throw conflict(product.name, ' durante a venda');
      } else {
        decisions[index] = null;
        checks.push({ index, product, sold });
      }
    });

    // A composição vendida precisa ser uma que o kit teve numa época em que o caixa podia conhecê-la:
    // o catálogo do aparelho não é mais velho que o comprovante do operador (OFFLINE_OPERATOR_TTL_SECONDS),
    // e o relógio dele pode estar adiantado ou atrasado (OPERATOR_CLOCK_SKEW_SECONDS).
    const pending: PendingKit[] = [];
    const history = checks.length
      ? await this.prisma.kitCompositionVersion.findMany({
          where: { kitId: { in: [...new Set(checks.map((c) => c.product.id))] } },
          select: { kitId: true, components: true, validFrom: true, validTo: true },
          orderBy: { validFrom: 'asc' },
        })
      : [];
    const at = dto.occurredAt.getTime();
    const skew = OPERATOR_CLOCK_SKEW_SECONDS * 1000;
    for (const check of checks) {
      const versions = history
        .filter((v) => v.kitId === check.product.id)
        .map((v) => ({ validFrom: v.validFrom, validTo: v.validTo, components: v.components as unknown as KitPartRef[] }));
      if (check.sold) {
        const known =
          check.sold.length > 0 &&
          versions.some(
            (v) =>
              v.validFrom.getTime() <= at + skew &&
              (!v.validTo || v.validTo.getTime() >= at - OFFLINE_OPERATOR_TTL_SECONDS * 1000) &&
              sameParts(check.sold!, v.components),
          );
        if (known) decisions[check.index] = { refs: check.sold, source: 'sold' };
        else {
          const reason = check.sold.length
            ? 'a composição enviada pelo caixa não é nenhuma que o kit teve'
            : 'na hora da venda era um produto simples, e agora é kit';
          pending.push({ ...check, reason, versions });
        }
      } else {
        // Caixa antigo: o que o produto era perto da hora da venda, pelo histórico. Uma coisa só decide:
        // a composição daquela data (mesmo que hoje ele seja produto simples) ou o próprio produto, se ele
        // era e continua simples. Duas (troca de composição, conversão em kit ou em simples): o gerente valida.
        const { simple, kits } = statesDuring(versions, check.product.createdAt, new Date(at - skew), new Date(at + skew));
        if (!simple && kits.length === 1) decisions[check.index] = { refs: kits[0], source: 'version' };
        else if (simple && !kits.length && !check.product.isKit) decisions[check.index] = { refs: null, source: 'current' };
        else {
          const reason =
            kits.length > 1
              ? 'o caixa não mandou a composição e o kit mudou perto da hora da venda'
              : simple && kits.length
                ? `o caixa não mandou a composição e o produto ${check.product.isKit ? 'virou kit' : 'deixou de ser kit'} perto da hora da venda`
                : simple && versions.length
                  ? 'na hora da venda era um produto simples, e agora é kit'
                  : 'o caixa não mandou a composição e não há composição registrada para a hora da venda';
          pending.push({ ...check, reason, versions });
        }
      }
    }

    // Os itens precisam ser produtos simples que existem: um item que virou kit (ou saiu do cadastro) não tem estoque próprio.
    const validatedIds = [...resolutions.values()].flatMap((refs) => refs?.map((r) => r.productId) ?? []);
    const refIds = [...new Set([...decisions.flatMap((d) => d?.refs?.map((r) => r.productId) ?? []), ...validatedIds])];
    const components = new Map(
      (await this.prisma.product.findMany({ where: { id: { in: refIds } }, select: { id: true, name: true, costPrice: true, isKit: true } })).map((p) => [p.id, p]),
    );
    const validParts = (kitId: string, refs: KitPartRef[]) => {
      const ids = refs.map((r) => r.productId);
      return new Set(ids).size === ids.length && ids.every((id) => id !== kitId && components.get(id) && !components.get(id)!.isKit);
    };
    decisions.forEach((decision, index) => {
      if (!decision?.refs) return;
      const kitProduct = byId.get(dto.items[index].productId)!;
      if (validParts(kitProduct.id, decision.refs)) return;
      if (!offline) throw conflict(kitProduct.name, ': um item dele virou kit ou saiu do cadastro');
      decisions[index] = null;
      pending.push({ index, product: kitProduct, reason: 'um item do kit virou kit ou saiu do cadastro', sold: decision.refs, versions: [] });
    });

    // A validação do gerente vale só para os kits que precisam dela: um item já confirmado (ou um produto
    // simples) não tem a baixa trocada na conciliação.
    const needed = new Set(pending.map((kit) => kit.index));
    for (const index of resolutions.keys()) {
      if (!needed.has(index)) throw badRequest(`O item ${index + 1} da venda não precisa de validação: a composição dele já foi confirmada`);
    }
    const unresolved = pending.filter((kit) => !resolutions.has(kit.index));
    if (unresolved.length) throw await this.kitValidationRequired(unresolved, currentOf);
    for (const kit of pending) {
      const refs = resolutions.get(kit.index)!;
      if (refs === null) {
        // Saiu o próprio produto: só vale para o que hoje é produto simples (um kit não tem estoque próprio).
        if (kit.product.isKit) throw badRequest(`"${kit.product.name}" é kit hoje: informe os itens que saíram do balcão`);
        decisions[kit.index] = { refs: null, source: 'validated' };
        adjustments?.push(`Kit "${kit.product.name}": validado pelo gerente como produto simples (saiu o próprio produto)`);
        continue;
      }
      if (!refs.length || !validParts(kit.product.id, refs)) {
        throw badRequest(`Itens validados inválidos no kit "${kit.product.name}": use produtos simples do cadastro, sem repetir e sem o próprio kit`);
      }
      decisions[kit.index] = { refs, source: 'validated' };
    }

    const kitChanges: { productId: string; name: string; source: string; sold: KitPartRef[] | null; current: KitPartRef[]; used: KitPartRef[] }[] = [];
    const parts = decisions.map((decision, index) => {
      if (!decision?.refs) return null;
      const item = dto.items[index];
      const product = byId.get(item.productId)!;
      const current = currentOf(product);
      if (decision.source !== 'current' || !sameParts(decision.refs, current)) {
        const sold = item.kitComponents?.map((c) => ({ productId: c.productId, quantity: c.quantity })) ?? null;
        kitChanges.push({ productId: product.id, name: product.name, source: decision.source, sold, current, used: decision.refs });
        if (decision.source === 'validated') {
          const list = decision.refs.map((r) => `${r.quantity} × ${components.get(r.productId)!.name}`).join(', ');
          adjustments?.push(`Kit "${product.name}": composição validada pelo gerente (${list})`);
        }
      }
      return decision.refs.map((ref) => ({ componentId: ref.productId, quantity: ref.quantity, costPrice: components.get(ref.productId)!.costPrice }));
    });
    return { parts, kitChanges };
  }

  /** Recusa que pede a validação do gerente, com o que se sabe de cada kit (nomes dos itens, para ele conferir). */
  private async kitValidationRequired(pending: PendingKit[], currentOf: (product: SaleProduct) => KitPartRef[]) {
    const ids = new Set<string>();
    for (const kit of pending) {
      for (const ref of [...(kit.sold ?? []), ...currentOf(kit.product), ...kit.versions.flatMap((v) => v.components)]) ids.add(ref.productId);
    }
    const names = new Map((await this.prisma.product.findMany({ where: { id: { in: [...ids] } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]));
    const named = (refs: KitPartRef[]) => refs.map((r) => ({ productId: r.productId, name: names.get(r.productId) ?? 'Produto excluído', quantity: r.quantity }));
    return new AppException(
      HttpStatus.CONFLICT,
      `A composição de ${pending.map((k) => `"${k.product.name}"`).join(', ')} não pode ser confirmada (${pending[0].reason}). ` +
        'Com o gerente, confira os itens que saíram e registre a venda: nada sai do estoque antes disso.',
      ErrorCode.KIT_VALIDATION_REQUIRED,
      {
        kits: pending.map((kit) => ({
          index: kit.index,
          productId: kit.product.id,
          name: kit.product.name,
          reason: kit.reason,
          // Hoje é produto simples: o gerente também pode validar que saiu o próprio produto.
          simpleNow: !kit.product.isKit,
          sold: kit.sold ? named(kit.sold) : null,
          current: named(currentOf(kit.product)),
          versions: kit.versions.slice(-5).map((v) => ({ validFrom: v.validFrom, validTo: v.validTo, components: named(v.components) })),
        })),
      },
    );
  }

  /**
   * Descarta da fila do caixa uma venda que ainda não chegou. Se ela já foi gravada (o envio que ficou
   * sem resposta chegou), não descarta nada e devolve o número dela. Senão, marca o id como descartado:
   * se esse envio chegar depois, é recusado. Com a venda travada pelo id, uma gravação em andamento
   * termina antes desta conferência.
   */
  async discard(id: string, user: AuthUser, ip: string) {
    const { result, link } = await transactionWithRetry(this.prisma, async (tx) => {
      await lockOperation(tx, id);
      const sale = await tx.sale.findUnique({ where: { id }, select: { number: true } });
      if (sale) return { result: { recorded: true, number: sale.number }, link: null };
      const fresh = await markDiscarded(tx, id, DiscardedOperationKind.SALE);
      const link = fresh
        ? await this.audit.logInTransaction(tx, { userId: user.id, action: 'sale.discard', entity: 'sale', entityId: id, ip })
        : null;
      return { result: { recorded: false, number: null }, link };
    });
    this.audit.anchor(link);
    return result;
  }

  /** Cancela uma venda do turno aberto e devolve os itens ao estoque. */
  async cancel(id: string, dto: CancelSaleDto, user: AuthUser, token: string | undefined, ip: string) {
    const sale = await this.prisma.sale.findUnique({
      where: { id },
      include: { session: true, items: true, payments: true, _count: { select: { returns: true } } },
    });
    // Conferências antecipadas (resposta rápida, antes de pedir o PIN); valem de verdade as feitas na transação.
    if (!sale) throw notFound('Venda');
    if (sale.status === SaleStatus.CANCELED) throw badRequest('Esta venda já foi cancelada');
    if (sale._count.returns > 0) throw badRequest('Esta venda já tem devolução: faça a devolução dos itens restantes em vez de cancelar');
    if (sale.session.status !== CashSessionStatus.OPEN) throw cashClosed('O caixa desta venda já foi fechado: não é possível cancelar');

    const authorizedById = await this.authorization.resolve(user, Permission.POS_CANCEL, token, {
      reason: 'Cancelar venda',
    });
    const settings = await this.settings.get();

    // Ordem das travas: caixa → venda → parcelas/vale → produtos (ver common/prisma/locks.ts).
    const updated = await transactionWithRetry(this.prisma, async (tx) => {
      if ((await lockCashSession(tx, sale.sessionId, 'share')) !== CashSessionStatus.OPEN) {
        throw cashClosed('O caixa desta venda já foi fechado: não é possível cancelar');
      }
      // Com a venda travada, uma devolução simultânea espera; a conferência é refeita aqui dentro.
      if ((await lockSale(tx, id)) !== SaleStatus.COMPLETED) throw badRequest('Esta venda já foi cancelada');
      if ((await tx.saleReturn.count({ where: { saleId: id } })) > 0) {
        throw badRequest('Esta venda já tem devolução: faça a devolução dos itens restantes em vez de cancelar');
      }
      await tx.sale.update({
        where: { id },
        data: { status: SaleStatus.CANCELED, canceledAt: new Date(), canceledById: user.id, cancelReason: dto.reason },
      });

      await this.receivables.cancelForSale(tx, id);
      const creditPayments = sale.payments.filter((p) => p.storeCreditId).sort((a, b) => compareIds(a.storeCreditId!, b.storeCreditId!));
      for (const p of creditPayments) {
        await this.credits.reverse(tx, { creditId: p.storeCreditId!, amount: toNumber(p.amount), saleId: id, userId: user.id });
      }

      await this.stock.registerManyInTransaction(
        tx,
        sale.items.flatMap((item) =>
          expandKit(item).map((line, k) => ({
            id: deterministicUuid(line.kit ? `sale-cancel:${id}:${item.position}:${k}` : `sale-cancel:${id}:${item.position}`),
            productId: line.productId,
            type: MovementType.IN_SALE_CANCEL,
            quantity: line.quantity,
            note: `Cancelamento da venda nº ${sale.number}${line.kit ? ` (kit ${item.productName})` : ''}`,
            source: MovementSource.PDV,
            userId: user.id,
          })),
        ),
        { allowNegative: true, coverageDays: settings.orderCoverageDays, allowTrashed: true },
      );
      const row = await tx.sale.findUniqueOrThrow({ where: { id }, include: saleInclude });
      const link = await this.audit.logInTransaction(tx, {
        userId: user.id,
        action: 'sale.cancel',
        entity: 'sale',
        entityId: id,
        details: { number: sale.number, total: toNumber(sale.total), reason: dto.reason, authorizedById },
        ip,
      });
      return { row, link };
    });

    this.audit.anchor(updated.link);
    return toSaleView(updated.row);
  }

  async list(query: ListSalesQueryDto, user: AuthUser): Promise<Paginated<SaleView>> {
    const where: Prisma.SaleWhereInput = {
      ...this.accessFilter(user),
      ...(query.sessionId && { sessionId: query.sessionId }),
      ...(query.customerId && { customerId: query.customerId }),
      ...(query.status && { status: query.status }),
      ...(query.number && { number: query.number }),
      ...((query.from || query.to) && { occurredAt: { gte: query.from, lte: query.to } }),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.sale.findMany({ where, include: saleInclude, orderBy: { occurredAt: 'desc' }, ...toSkipTake(query) }),
      this.prisma.sale.count({ where }),
    ]);
    return { items: items.map(toSaleView), total, page: query.page, pageSize: query.pageSize };
  }

  async findOne(id: string, user: AuthUser): Promise<SaleView> {
    const sale = await this.prisma.sale.findFirst({ where: { id, ...this.accessFilter(user) }, include: saleInclude });
    if (!sale) throw notFound('Venda');
    return toSaleView(sale);
  }

  async logAbandon(dto: AbandonSaleDto, user: AuthUser, ip: string) {
    await this.audit.log({
      userId: user.id,
      action: 'sale.abandon',
      entity: 'sale',
      entityId: dto.saleId,
      details: toJson({ total: dto.total, items: dto.items }),
      ip,
    });
  }

  async logReprint(id: string, user: AuthUser, ip: string) {
    const sale = await this.findOne(id, user);
    await this.audit.log({
      userId: user.id,
      action: 'sale.reprint',
      entity: 'sale',
      entityId: id,
      details: { number: sale.number },
      ip,
    });
  }

  /** Operador sem acesso a relatórios só enxerga as vendas dos caixas abertos (reimpressão do turno). */
  private accessFilter(user: AuthUser): Prisma.SaleWhereInput {
    return hasPermission(user.role, Permission.SALES_READ) ? {} : { session: { status: CashSessionStatus.OPEN } };
  }

  /**
   * Venda que já está gravada com este id. Reenvio da mesma venda (mesma impressão digital): devolve a
   * gravada. Outro conteúdo com o mesmo id é outra venda (cupom aberto em outra aba, guardado de novo):
   * recusada, para o caixa não tratar como registrada uma venda paga que não entrou. Vendas gravadas
   * antes da impressão digital (requestHash vazio) aceitam o reenvio como antes.
   */
  private async duplicateOf(sale: SaleView, fingerprint: string) {
    const { requestHash } = await this.prisma.sale.findUniqueOrThrow({ where: { id: sale.id }, select: { requestHash: true } });
    if (requestHash && requestHash !== fingerprint) {
      throw new AppException(
        HttpStatus.CONFLICT,
        `Este cupom já foi registrado como a venda nº ${sale.number}, com outro conteúdo. Confira essa venda e, se for outra, passe os itens num cupom novo.`,
        ErrorCode.SALE_ID_CONFLICT,
        { number: sale.number },
      );
    }
    return { sale, duplicated: true };
  }

  private async findExisting(id: string) {
    const sale = await this.prisma.sale.findUnique({ where: { id }, include: saleInclude });
    return sale ? toSaleView(sale) : null;
  }

  /**
   * Formas de pagamento da venda (pelo id ou, em vendas offline antigas, pelo código de fábrica).
   * Online, vale a forma de hoje, e ela precisa estar ativa. Offline, a venda já aconteceu: vale a forma
   * como estava no balcão (ver effectiveMethod), mesmo desativada. Forma excluída depois da venda (só uma
   * forma nunca usada pode ser excluída): recriada com o mesmo nome, ela volta a valer.
   */
  private async resolvePayments(dto: CreateSaleDto, offline: boolean) {
    const ids = dto.payments.flatMap((p) => (p.methodId ? [p.methodId] : []));
    const codes = dto.payments.flatMap((p) => (!p.methodId && p.method ? [p.method] : []));
    const methods = await this.prisma.paymentMethod.findMany({
      where: { OR: [{ id: { in: ids } }, { code: { in: codes } }] },
    });
    const removed = dto.payments.filter((p) => p.methodId && p.snapshot && !methods.some((m) => m.id === p.methodId)).map((p) => p.snapshot!.name);
    const recreated = removed.length ? await this.prisma.paymentMethod.findMany({ where: { name: { in: removed, mode: 'insensitive' } } }) : [];
    const divergences: PaymentDivergence[] = [];
    const payments = dto.payments.map((payment) => {
      const method =
        methods.find((m) => (payment.methodId ? m.id === payment.methodId : m.code === payment.method)) ??
        (payment.snapshot ? recreated.find((m) => m.name.toLowerCase() === payment.snapshot!.name.toLowerCase()) : undefined);
      if (!method) {
        const name = payment.snapshot?.name;
        throw new AppException(
          HttpStatus.CONFLICT,
          name
            ? `A forma de pagamento "${name}" desta venda foi excluída depois da venda. Recrie a forma com o mesmo nome (Configurações → Formas de pagamento) e envie de novo: a venda continua guardada na fila.`
            : 'A forma de pagamento desta venda foi excluída depois da venda. A venda continua guardada na fila: confira com o gerente como ela foi paga.',
          ErrorCode.PAYMENT_METHOD_REMOVED,
          { methodName: name ?? null },
        );
      }
      if (!method.active && !offline) throw badRequest(`A forma de pagamento "${method.name}" está desativada`);
      return {
        method: offline ? this.effectiveMethod(method, payment, divergences) : method,
        amount: payment.amount,
        storeCreditId: payment.storeCreditId,
        installments: payment.installments,
      };
    });
    return { payments, divergences };
  }

  /**
   * A forma de pagamento como valeu no balcão (venda offline). A loja pode ter mudado a forma até o envio
   * (tipo, troco, cliente obrigatório, taxa, prazo, nome): o valor cobrado, o troco entregue e a natureza
   * do pagamento são os da venda.
   *  - Com o registro que o caixa guardou da forma (snapshot): vale o registro. O tipo das formas de
   *    fábrica (dinheiro, vale-troca e fiado) nunca muda, e uma forma da loja não vira uma delas.
   *  - Venda de um caixa de versão anterior (sem o registro): vale a forma de hoje, mas troco e cliente
   *    obrigatório não recusam a venda (eles já aconteceram no balcão); o fiado continua exigindo cliente.
   * Toda diferença vai para a auditoria (sale.payment-divergence).
   */
  private effectiveMethod(method: PaymentMethod, payment: PaymentDto, divergences: PaymentDivergence[]): PaymentMethod {
    const factory = FACTORY_KINDS.includes(method.kind);
    const snapshot = payment.snapshot;
    let effective: PaymentMethod;
    if (snapshot) {
      if (!factory && FACTORY_KINDS.includes(snapshot.kind)) throw badRequest(`Registro inválido da forma de pagamento "${snapshot.name}"`);
      const kind = factory ? method.kind : snapshot.kind;
      if (snapshot.allowsChange && NO_CHANGE_KINDS.includes(kind)) throw badRequest(`Registro inválido da forma de pagamento "${snapshot.name}"`);
      effective = {
        ...method,
        name: snapshot.name,
        kind,
        allowsChange: snapshot.allowsChange,
        requiresCustomer: kind === PaymentKind.ON_ACCOUNT || snapshot.requiresCustomer,
        feePercent: new Prisma.Decimal(snapshot.feePercent),
        settlementDays: snapshot.settlementDays,
      };
    } else {
      effective = {
        ...method,
        allowsChange: method.allowsChange || !NO_CHANGE_KINDS.includes(method.kind),
        requiresCustomer: method.kind === PaymentKind.ON_ACCOUNT,
      };
    }
    const view = (m: PaymentMethod) => ({
      name: m.name,
      kind: m.kind,
      allowsChange: m.allowsChange,
      requiresCustomer: m.requiresCustomer,
      feePercent: toNumber(m.feePercent),
      settlementDays: m.settlementDays,
    });
    const [atSale, today] = [view(effective), view(method)];
    const changed = (Object.keys(today) as (keyof typeof today)[]).filter((key) => atSale[key] !== today[key]);
    if (changed.length) {
      divergences.push({ methodId: method.id, rule: snapshot ? 'registro do caixa' : 'caixa de versão anterior: troco e cliente como no balcão', changed, atSale, today });
    }
    return effective;
  }

  /** Vale-troca: precisa do código, estar ativo e ter saldo (online). O saldo é descontado na transação da venda. */
  private async checkStoreCredits(payments: { method: { kind: PaymentKind }; amount: number; storeCreditId?: string }[], customerId: string | null, offline: boolean) {
    const byCredit = new Map<string, number>();
    for (const p of payments.filter((p) => p.method.kind === PaymentKind.STORE_CREDIT)) {
      if (!p.storeCreditId) throw badRequest('Informe o código do vale-troca');
      byCredit.set(p.storeCreditId, (byCredit.get(p.storeCreditId) ?? 0) + Math.round(p.amount * 100));
    }
    if (offline) return;
    for (const [creditId, cents] of byCredit) {
      const credit = await this.credits.findOne(creditId);
      if (credit.status !== 'ACTIVE') throw badRequest(`O vale ${credit.code} não pode ser usado (${credit.status === 'EXPIRED' ? 'vencido' : credit.status === 'USED' ? 'sem saldo' : 'cancelado'})`);
      if (cents > Math.round(credit.balance * 100)) throw badRequest(`O saldo do vale ${credit.code} é de R$ ${credit.balance.toFixed(2).replace('.', ',')}`);
      if (credit.customer && customerId && credit.customer.id !== customerId) {
        throw badRequest(`O vale ${credit.code} é de outro cliente (${credit.customer.name})`);
      }
    }
  }

  /** Cliente identificado e/ou CPF na nota. Formas como o fiado exigem cliente. */
  private async resolveCustomer(
    dto: CreateSaleDto,
    payments: { method: { name: string; requiresCustomer: boolean } }[],
    offline: boolean,
    adjustments: string[] | null,
  ) {
    if (dto.customerDocument && !isValidDocument(dto.customerDocument)) {
      throw badRequest('CPF/CNPJ do consumidor inválido: confira os números');
    }
    let customer: { id: string; name: string; document: string | null } | null = null;
    let document = dto.customerDocument ?? null;
    if (dto.customerId) {
      const found = await this.prisma.customer.findUnique({ where: { id: dto.customerId } });
      if (!found || found.anonymizedAt) {
        // Conciliação: o cliente foi apagado (ou teve os dados apagados pela LGPD) depois da venda. Ela
        // entra sem cliente e sem o documento, se nenhuma forma de pagamento exigir um cliente.
        if (!adjustments || payments.some((p) => p.method.requiresCustomer)) throw notFound('Cliente');
        adjustments.push('O cliente da venda não existe mais (ou teve os dados apagados): a venda entrou sem cliente');
        document = null;
      } else {
        if (!found.active && !offline) throw badRequest(`O cliente "${found.name}" está inativo`);
        customer = found;
      }
    }
    const needsCustomer = payments.find((p) => p.method.requiresCustomer);
    if (needsCustomer && !customer) {
      throw badRequest(`A forma "${needsCustomer.method.name}" exige identificar o cliente da venda`);
    }
    return {
      id: customer?.id ?? null,
      name: customer?.name ?? null,
      document: document ?? customer?.document ?? null,
    };
  }

  /**
   * Desconto acima do limite do operador: liberado pelo perfil dele ou por um supervisor (token preso à
   * venda). Na conciliação, se a liberação feita no caixa não vale mais, responde pelo desconto quem
   * concilia (ou o gerente que autoriza com o PIN no caixa).
   */
  private async discountAuthorization(
    operator: AuthUser,
    sender: AuthUser,
    token: string | undefined,
    saleId: string,
    limitPercent: number,
    adjustments: string[] | null,
  ) {
    const reason = `Desconto acima de ${limitPercent}%`;
    try {
      return await this.authorization.resolve(operator, Permission.POS_DISCOUNT, token, { scope: saleId, reason });
    } catch (error) {
      if (!adjustments || operator.id === sender.id) throw error;
      const authorizedById = (await this.authorization.resolve(sender, Permission.POS_DISCOUNT, token, { scope: saleId, reason })) ?? sender.id;
      adjustments.push('Desconto acima do limite sem liberação válida do caixa: liberado na conciliação');
      return authorizedById;
    }
  }

  /**
   * Online, o preço precisa ser o do cadastro (o caixa acabou de consultar o produto).
   * Offline, o caixa usou o preço salvo no aparelho: a venda é aceita e a diferença vai para a auditoria.
   */
  private checkPrices(
    dto: CreateSaleDto,
    products: Map<string, { name: string; salePrice: Prisma.Decimal }>,
    offline: boolean,
  ) {
    const divergences: { productId: string; name: string; charged: number; registered: number }[] = [];
    for (const item of dto.items) {
      const product = products.get(item.productId)!;
      const registered = toNumber(product.salePrice);
      if (Math.round(item.unitPrice * 100) === Math.round(registered * 100)) continue;
      if (!offline) {
        throw new AppException(
          HttpStatus.CONFLICT,
          `O preço de "${product.name}" mudou para R$ ${money(registered)}. Remova e bipe o item de novo.`,
          ErrorCode.CONFLICT,
        );
      }
      divergences.push({ productId: item.productId, name: product.name, charged: item.unitPrice, registered });
    }
    return divergences;
  }

  /**
   * Quem fez a venda. Online, é quem está logado. Offline, é quem estava logado no caixa na hora da venda,
   * provado pelo comprovante assinado pelo servidor (ver common/auth/offline-operator.ts): o envio pode
   * acontecer depois, com outra pessoa logada, e as autorizações de supervisor estão presas a quem vendeu.
   */
  private async resolveOperator(dto: CreateSaleDto, sender: AuthUser, adjustments: string[] | null): Promise<{ operator: AuthUser; proof: OperatorProof }> {
    try {
      return await this.verifiedOperator(dto, sender);
    } catch (error) {
      if (!adjustments || !(error instanceof AppException)) throw error;
      return this.attestedOperator(dto, sender, adjustments, error.message);
    }
  }

  /**
   * Conciliação: o comprovante de quem vendeu não vale (vencido, de outro aparelho) ou quem vendeu não
   * pode mais entrar para enviar. O gerente atesta: a venda fica no nome de quem a registrou no caixa,
   * se a conta ainda existir; senão, no de quem envia.
   */
  private async attestedOperator(dto: CreateSaleDto, sender: AuthUser, adjustments: string[], why: string) {
    const claimed = dto.expectedOperatorId ?? (dto.operatorToken ? this.jwt.decode<{ sub?: unknown } | null>(dto.operatorToken)?.sub : undefined);
    const user = typeof claimed === 'string' && UUID.test(claimed) ? await this.prisma.user.findUnique({ where: { id: claimed } }) : null;
    adjustments.push(`Sem comprovante válido de quem vendeu (${why}): venda no nome de ${user?.name ?? sender.name}, atestada na conciliação`);
    return { operator: user && user.id !== sender.id ? toOperator(user) : sender, proof: 'reconciled' as const };
  }

  private async verifiedOperator(dto: CreateSaleDto, sender: AuthUser): Promise<{ operator: AuthUser; proof: OperatorProof }> {
    if (dto.offline !== true || !dto.operatorToken) {
      if (dto.expectedOperatorId && dto.expectedOperatorId !== sender.id) {
        throw badRequest('Entre com o operador que registrou a venda para enviá-la');
      }
      return { operator: sender, proof: 'sender' };
    }
    const soldAt = Math.floor(dto.occurredAt.getTime() / 1000);
    let payload: OfflineOperatorPayload;
    try {
      payload = await this.jwt.verifyAsync<OfflineOperatorPayload>(dto.operatorToken, {
        audience: OFFLINE_OPERATOR_AUDIENCE,
        clockTimestamp: soldAt,
      });
    } catch {
      throw badRequest('Comprovante do operador inválido');
    }
    if (payload.typ !== 'offline-operator' || payload.canSell === false || !payload.iat || !payload.exp || soldAt < payload.iat - OPERATOR_CLOCK_SKEW_SECONDS) {
      throw badRequest('Comprovante do operador inválido para a data da venda');
    }
    if (dto.expectedOperatorId && payload.sub !== dto.expectedOperatorId) {
      throw badRequest('O comprovante não pertence ao operador que registrou a venda');
    }
    if (payload.sub === sender.id) return { operator: sender, proof: 'token' };

    const user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || (payload.canSell !== true && !hasPermission(user.role, Permission.POS_SELL))) throw badRequest('Comprovante do operador inválido');
    // Pode ter sido desativado depois: a venda aconteceu enquanto ele estava no caixa.
    return { operator: toOperator(user), proof: 'token' };
  }

  /** Registros da venda na auditoria (gravados na transação da própria venda). */
  private saleAuditEntries(
    sale: SaleView,
    dto: CreateSaleDto,
    divergences: { productId: string; name: string; charged: number; registered: number }[],
    user: AuthUser,
    ip: string,
    origin: { operator: AuthUser; proof: OperatorProof; afterClose: boolean; sessionId: string },
  ): AuditEntry[] {
    // Quem registrou foi o operador; quem enviou (sincronização offline) pode ser outra pessoa.
    const base = { userId: origin.operator.id, entity: 'sale', entityId: sale.id, ip };
    const entries: AuditEntry[] = [
      {
        ...base,
        action: 'sale.create',
        details: {
          number: sale.number,
          total: sale.total,
          offline: sale.offline,
          ...(origin.operator.id !== user.id && { sentById: user.id }),
          ...(dto.offline && origin.proof === 'sender' && { operatorProof: 'sem comprovante: operador autenticado no envio' }),
        },
      },
    ];
    if (origin.afterClose) {
      entries.push({
        ...base,
        action: 'sale.after-close',
        details: { number: sale.number, total: sale.total, sessionId: origin.sessionId, sentById: user.id },
      });
    }
    const discount = sale.itemsDiscount + sale.orderDiscount;
    if (discount > 0) {
      entries.push({ ...base, action: 'sale.discount', details: { number: sale.number, discount, authorizedBy: sale.discountAuthorizedBy?.name ?? null } });
    }
    if (dto.removedItems?.length) {
      entries.push({ ...base, action: 'sale.items-removed', details: toJson({ number: sale.number, items: dto.removedItems }) });
    }
    if (divergences.length) {
      entries.push({ ...base, action: 'sale.price-divergence', details: toJson({ number: sale.number, items: divergences }) });
    }
    return entries;
  }
}
