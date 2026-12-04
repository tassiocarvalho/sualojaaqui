import { Injectable } from '@nestjs/common';
import { MovementType, Prisma } from '@prisma/client';
import { toNumber } from '../../common/decimal';
import { badRequest, notFound } from '../../common/errors';
import { toJson } from '../../common/json';
import { catalogPage, toSkipTake } from '../../common/pagination';
import { lockProduct, transactionWithRetry } from '../../common/prisma/locks';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { type KitPartRef, normalizeParts, sameParts } from './domain/kit-composition';
import { calculateIndicators, ConsumptionProfile } from './domain/replenishment';
import { productInclude, ProductView, toProductView } from './product.view';
import { CreateProductDto, ListProductsQueryDto, StockStatusFilter, UpdateProductDto } from './products.dto';

interface Actor {
  id: string;
  ip: string;
}

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListProductsQueryDto) {
    const where: Prisma.ProductWhereInput = {
      deletedAt: null,
      ...(query.categoryId && {
        OR: [{ categoryId: query.categoryId }, { category: { parentId: query.categoryId } }],
      }),
      ...(query.search && {
        AND: [
          {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { sku: { contains: query.search, mode: 'insensitive' } },
              { barcode: query.search },
            ],
          },
        ],
      }),
      ...(await this.statusFilter(query.status)),
    };

    if (query.afterId) {
      const rows = await this.prisma.product.findMany({
        where: { AND: [where, { id: { gt: query.afterId } }] },
        include: productInclude,
        orderBy: { id: 'asc' },
        take: query.pageSize + 1,
      });
      return catalogPage(rows, query.pageSize, toProductView);
    }
    const [products, total] = await this.prisma.$transaction([
      this.prisma.product.findMany({ where, include: productInclude, orderBy: [{ name: 'asc' }, { id: 'asc' }], ...toSkipTake(query) }),
      this.prisma.product.count({ where }),
    ]);
    return { items: products.map(toProductView), total, page: query.page, pageSize: query.pageSize };
  }

  async findById(id: string): Promise<ProductView> {
    const product = await this.prisma.product.findFirst({ where: { id, deletedAt: null }, include: productInclude });
    if (!product) throw notFound('Produto');
    return toProductView(product);
  }

  /** Produto pelo código da balança (etiqueta com peso ou preço embutido). */
  async lookupScale(scaleCode: string): Promise<ProductView> {
    const normalized = scaleCode.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
    const product = await this.prisma.product.findFirst({ where: { deletedAt: null, scaleCode: normalized }, include: productInclude });
    if (!product) throw notFound(`Produto com código de balança "${normalized}"`);
    return toProductView(product);
  }

  /** Busca exata por SKU ou código de barras — usada na bipagem. */
  async lookup(code: string): Promise<ProductView> {
    const product = await this.prisma.product.findFirst({
      where: { deletedAt: null, OR: [{ barcode: code }, { sku: code.toUpperCase() }] },
      include: productInclude,
    });
    if (!product) throw notFound(`Produto com código "${code}"`);
    return toProductView(product);
  }

  /**
   * Mesma busca do `lookup` para vários códigos numa consulta só. Devolve o id do produto de cada
   * código (o código de barras tem prioridade sobre o SKU) e recusa com 404 o primeiro que não existir.
   */
  async lookupMany(codes: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(codes)];
    const rows = await this.prisma.product.findMany({
      where: { deletedAt: null, OR: [{ barcode: { in: unique } }, { sku: { in: unique.map((c) => c.toUpperCase()) } }] },
      select: { id: true, sku: true, barcode: true },
    });
    const byBarcode = new Map(rows.filter((r) => r.barcode).map((r) => [r.barcode!, r.id]));
    const bySku = new Map(rows.map((r) => [r.sku, r.id]));
    const found = new Map<string, string>();
    for (const code of unique) {
      const id = byBarcode.get(code) ?? bySku.get(code.toUpperCase());
      if (!id) throw notFound(`Produto com código "${code}"`);
      found.set(code, id);
    }
    return found;
  }

  async create(dto: CreateProductDto, actor: Actor): Promise<ProductView> {
    const { initialStock: rawStock = 0, components, ...input } = dto;
    const isKit = input.isKit ?? false;
    // Kit não tem estoque próprio nem reposição: quem tem são os itens dele.
    const initialStock = isKit ? 0 : rawStock;
    if (isKit) await this.assertComponents(components, null);
    await this.assertScaleCode(input.scaleCode);
    const data = { ...input, ...(isKit && { replenishmentEnabled: false }), ...this.consumptionFor(isKit ? false : (input.replenishmentEnabled ?? true), input) };
    this.assertConsumption(data);
    await this.assertCategory(data.categoryId);

    const product = await this.prisma.$transaction(async (tx) => {
      if (isKit && components?.length) await this.lockComponents(tx, components);
      const created = await tx.product.create({
        data: {
          ...data,
          ...calculateIndicators(data),
          currentStock: initialStock,
          ...(isKit && components?.length && { kitComponents: { create: components.map((c) => ({ componentId: c.productId, quantity: c.quantity })) } }),
        },
        include: productInclude,
      });
      if (isKit && components?.length) await this.recordKitVersion(tx, created.id, components);
      if (initialStock > 0) {
        await tx.stockMovement.create({
          data: {
            productId: created.id,
            type: MovementType.IN_ADJUSTMENT,
            quantity: initialStock,
            balanceAfter: initialStock,
            note: 'Estoque inicial no cadastro',
            userId: actor.id,
            occurredAt: new Date(),
          },
        });
      }
      return created;
    });

    await this.log(actor, 'product.create', product.id, { sku: product.sku, name: product.name });
    return toProductView(product);
  }

  async update(id: string, dto: UpdateProductDto, actor: Actor): Promise<ProductView> {
    const current = await this.prisma.product.findFirst({ where: { id, deletedAt: null } });
    if (!current) throw notFound('Produto');
    if (dto.categoryId) await this.assertCategory(dto.categoryId);
    const { components, ...changes } = dto;
    const isKit = dto.isKit ?? current.isKit;
    if (isKit && !current.isKit && toNumber(current.currentStock) !== 0) {
      throw badRequest('Zere o estoque do produto antes de transformá-lo em kit (kit não tem estoque próprio)');
    }
    if (isKit && (components !== undefined || !current.isKit)) await this.assertComponents(components, id);
    if (isKit && !current.isKit) await this.assertNotAComponent(this.prisma, id, current.name);
    if (dto.scaleCode !== undefined) await this.assertScaleCode(dto.scaleCode, id);

    const enabled = isKit ? false : (dto.replenishmentEnabled ?? current.replenishmentEnabled);
    const profile: ConsumptionProfile = this.consumptionFor(enabled, {
      avgDailyConsumption: dto.avgDailyConsumption ?? toNumber(current.avgDailyConsumption),
      maxDailyConsumption: dto.maxDailyConsumption ?? toNumber(current.maxDailyConsumption),
      leadTimeDays: dto.leadTimeDays ?? current.leadTimeDays,
    });
    this.assertConsumption(profile);

    const product = await transactionWithRetry(this.prisma, async (tx) => {
      // Confere de novo com o produto travado: uma entrada de estoque pode ter chegado depois da leitura acima.
      await lockProduct(tx, id);
      const locked = await tx.product.findFirst({ where: { id, deletedAt: null }, select: { isKit: true, currentStock: true } });
      if (!locked) throw notFound('Produto');
      if (isKit && !locked.isKit && toNumber(locked.currentStock) !== 0) {
        throw badRequest('Zere o estoque do produto antes de transformá-lo em kit (kit não tem estoque próprio)');
      }
      // De novo com o produto travado: um kit pode ter passado a usá-lo depois da conferência acima.
      if (isKit && !locked.isKit) await this.assertNotAComponent(tx, id, current.name);
      if (components !== undefined || (!isKit && current.isKit)) {
        if (isKit && components?.length) await this.lockComponents(tx, components);
        await tx.kitComponent.deleteMany({ where: { kitId: id } });
        if (isKit && components?.length) {
          await tx.kitComponent.createMany({ data: components.map((c) => ({ kitId: id, componentId: c.productId, quantity: c.quantity })) });
        }
        await this.recordKitVersion(tx, id, isKit ? (components ?? []) : []);
      }
      return tx.product.update({
        where: { id },
        data: { ...changes, replenishmentEnabled: enabled, ...profile, ...calculateIndicators(profile) },
        include: productInclude,
      });
    });
    await this.log(actor, 'product.update', id, toJson(dto));
    return toProductView(product);
  }

  /**
   * Histórico das composições do kit (a venda offline enviada depois de o kit mudar só baixa uma
   * composição que ele teve): encerra a versão em vigor e abre a nova. Na mesma transação que grava a
   * composição, com o produto travado. Composição vazia (kit sem itens ou que virou produto simples) só
   * encerra a anterior; composição igual à em vigor não grava nada.
   */
  private async recordKitVersion(tx: Prisma.TransactionClient, kitId: string, components: KitPartRef[]) {
    const next = normalizeParts(components);
    const open = await tx.kitCompositionVersion.findFirst({ where: { kitId, validTo: null }, orderBy: { validFrom: 'desc' } });
    if (open ? next.length && sameParts(next, open.components as unknown as KitPartRef[]) : !next.length) return;
    const now = new Date();
    if (open) await tx.kitCompositionVersion.updateMany({ where: { kitId, validTo: null }, data: { validTo: now } });
    if (next.length) await tx.kitCompositionVersion.create({ data: { kitId, components: toJson(next), validFrom: now } });
  }

  /** Envia para a lixeira: o produto some das listas mas pode ser recuperado dentro do prazo. */
  async moveToTrash(id: string, actor: Actor) {
    const product = await this.prisma.product.findFirst({ where: { id, deletedAt: null } });
    if (!product) throw notFound('Produto');
    await this.prisma.product.update({ where: { id }, data: { deletedAt: new Date() } });
    await this.log(actor, 'product.trash', id, { sku: product.sku, name: product.name });
  }

  /**
   * Filtro por situação do estoque. Produto simples: pelo saldo gravado. Kit: pela mesma conta da ficha
   * (quantos dá para montar com os itens) — sem estoque quando falta algum item ou um item está na
   * lixeira; senão, OK (kit não tem ponto de pedido próprio).
   */
  private async statusFilter(status?: StockStatusFilter): Promise<Prisma.ProductWhereInput> {
    const { fields } = this.prisma.product;
    const simple = (where: Prisma.ProductWhereInput): Prisma.ProductWhereInput => ({ isKit: false, ...where });
    switch (status) {
      case 'OUT_OF_STOCK':
        return { OR: [simple({ currentStock: { lte: 0 } }), { isKit: true, id: { in: await this.unavailableKitIds() } }] };
      case 'CRITICAL':
        return simple({ AND: [{ currentStock: { gt: 0 } }, { currentStock: { lte: fields.safetyStock } }] });
      case 'REORDER':
        return simple({ AND: [{ currentStock: { gt: fields.safetyStock } }, { currentStock: { lte: fields.reorderPoint } }] });
      case 'OK':
        return { OR: [simple({ currentStock: { gt: fields.reorderPoint } }), { isKit: true, id: { notIn: await this.unavailableKitIds() } }] };
      case 'ATTENTION':
        return { OR: [simple({ currentStock: { lte: fields.reorderPoint } }), { isKit: true, id: { in: await this.unavailableKitIds() } }] };
      default:
        return {};
    }
  }

  /** Kits que não dá para montar nenhum: algum item com saldo menor que o do kit, na lixeira, ou kit sem itens. */
  private async unavailableKitIds() {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT k."kitId" AS id
      FROM kit_components k JOIN products c ON c.id = k."componentId"
      WHERE c."deletedAt" IS NOT NULL OR c."currentStock" < k.quantity
      UNION
      SELECT p.id FROM products p
      WHERE p."isKit" AND NOT EXISTS (SELECT 1 FROM kit_components k WHERE k."kitId" = p.id)`;
    return rows.map((r) => r.id);
  }

  /** Reposição desligada: consumo e prazo zerados (EM, ES e PP também ficam zero). */
  private consumptionFor(enabled: boolean, values: Partial<ConsumptionProfile>): ConsumptionProfile {
    if (!enabled) return { avgDailyConsumption: 0, maxDailyConsumption: 0, leadTimeDays: 0 };
    return {
      avgDailyConsumption: values.avgDailyConsumption ?? 0,
      maxDailyConsumption: values.maxDailyConsumption ?? 0,
      leadTimeDays: values.leadTimeDays ?? 0,
    };
  }

  /**
   * Um produto que é item de algum kit não vira kit: o kit passaria a conter outro kit, e a venda dele
   * baixaria o "estoque" de um kit (que não tem estoque próprio) em vez dos itens.
   */
  private async assertNotAComponent(db: Prisma.TransactionClient, productId: string, name: string) {
    const parents = await db.kitComponent.findMany({ where: { componentId: productId }, select: { kit: { select: { name: true } } }, take: 3 });
    if (parents.length) {
      const kits = parents.map((p) => `"${p.kit.name}"`).join(', ');
      throw badRequest(`"${name}" é item do kit ${kits}: um kit não pode conter outro. Tire o produto desse kit antes de transformá-lo em kit.`);
    }
  }

  /**
   * Trava os itens do kit (em ordem de id, como as outras travas de produto) e confere de novo, já com
   * eles travados, que nenhum virou kit: um produto sendo transformado em kit trava a si mesmo, então os
   * dois cadastros passam um de cada vez e o kit nunca fica com outro kit dentro.
   */
  private async lockComponents(tx: Prisma.TransactionClient, components: { productId: string }[]) {
    const ids = [...new Set(components.map((c) => c.productId))].sort();
    for (const id of ids) await lockProduct(tx, id);
    const nested = await tx.product.findFirst({ where: { id: { in: ids }, isKit: true }, select: { name: true } });
    if (nested) throw badRequest(`"${nested.name}" já é um kit: monte o kit só com produtos simples`);
  }

  /** Itens do kit: existem, não são kits e não repetem; um kit precisa de ao menos 1 item. */
  private async assertComponents(components: { productId: string; quantity: number }[] | undefined, kitId: string | null) {
    if (!components?.length) throw badRequest('Informe os itens do kit');
    const ids = components.map((c) => c.productId);
    if (new Set(ids).size !== ids.length) throw badRequest('Item repetido no kit');
    if (kitId && ids.includes(kitId)) throw badRequest('Um kit não pode conter ele mesmo');
    const found = await this.prisma.product.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true, name: true, isKit: true } });
    if (found.length !== ids.length) throw notFound('Item do kit');
    const nested = found.find((p) => p.isKit);
    if (nested) throw badRequest(`"${nested.name}" já é um kit: monte o kit só com produtos simples`);
  }

  private async assertScaleCode(scaleCode: string | null | undefined, exceptId?: string) {
    if (!scaleCode) return;
    const existing = await this.prisma.product.findFirst({ where: { scaleCode, ...(exceptId && { id: { not: exceptId } }) } });
    if (existing) throw badRequest(`O código de balança ${scaleCode} já é do produto "${existing.name}"`);
  }

  private assertConsumption({ avgDailyConsumption, maxDailyConsumption }: ConsumptionProfile) {
    if (maxDailyConsumption < avgDailyConsumption) {
      throw badRequest('O consumo máximo diário não pode ser menor que o consumo médio');
    }
  }

  private async assertCategory(categoryId: string) {
    const exists = await this.prisma.category.findUnique({ where: { id: categoryId } });
    if (!exists) throw notFound('Categoria');
  }

  private log(actor: Actor, action: string, entityId: string, details?: Prisma.InputJsonValue) {
    return this.audit.log({ userId: actor.id, action, entity: 'product', entityId, details, ip: actor.ip });
  }
}
