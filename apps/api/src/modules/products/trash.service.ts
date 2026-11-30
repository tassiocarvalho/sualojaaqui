import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { badRequest, notFound } from '../../common/errors';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import { productInclude, toProductView } from './product.view';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Só some de vez o produto sem registros que precisam dele: vendas e devoluções (registro financeiro),
 * notas de entrada (inclusive rascunho) e kits que o usam como item. Esses ficam na lixeira.
 */
const PURGEABLE = {
  saleItems: { none: {} },
  returnItems: { none: {} },
  invoiceItems: { none: {} },
  usedInKits: { none: {} },
} satisfies Prisma.ProductWhereInput;

interface Actor {
  id: string;
  ip: string;
}

/**
 * Lixeira de produtos: a exclusão é "suave" por N dias (configurável, padrão 15).
 * Depois do prazo o produto e todo o seu histórico são apagados definitivamente.
 */
@Injectable()
export class TrashService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TrashService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  async list() {
    const { trashRetentionDays } = await this.settings.get();
    const products = await this.prisma.product.findMany({
      where: { deletedAt: { not: null } },
      include: productInclude,
      orderBy: { deletedAt: 'desc' },
    });

    return products.map((product) => {
      const purgeAt = new Date(product.deletedAt!.getTime() + trashRetentionDays * DAY_MS);
      return {
        ...toProductView(product),
        purgeAt,
        daysLeft: Math.max(Math.ceil((purgeAt.getTime() - Date.now()) / DAY_MS), 0),
      };
    });
  }

  async restore(id: string, actor: Actor) {
    const product = await this.findInTrash(id);
    await this.prisma.product.update({ where: { id }, data: { deletedAt: null } });
    await this.log(actor, 'product.restore', id, product.sku);
  }

  /** Exclusão definitiva antecipada (apaga o histórico do produto). */
  async purge(id: string, actor: Actor) {
    const product = await this.findInTrash(id);
    const reason = await this.keptBecause(id);
    if (reason) throw badRequest(`Este produto ${reason} e não pode ser apagado definitivamente (fica na lixeira)`);
    // Condicionada: se foi restaurado entre a conferência e aqui, não apaga.
    const { count } = await this.prisma.product.deleteMany({ where: { id, deletedAt: { not: null }, ...PURGEABLE } });
    if (count === 0) throw badRequest('Este produto saiu da lixeira ou ganhou vínculos agora há pouco. Atualize a tela.');
    await this.log(actor, 'product.purge', id, product.sku);
  }

  /**
   * Roda todo dia às 3h e também quando o sistema inicia. Um produto por vez e cada exclusão conferindo
   * de novo as condições: um produto restaurado no meio da limpeza não é apagado, e um que não pode
   * ser apagado não impede os outros.
   */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async purgeExpired() {
    const { trashRetentionDays } = await this.settings.get();
    const limit = new Date(Date.now() - trashRetentionDays * DAY_MS);
    const expired = await this.prisma.product.findMany({
      where: { deletedAt: { lte: limit }, ...PURGEABLE },
      select: { id: true, sku: true },
    });
    const purged: string[] = [];
    for (const product of expired) {
      try {
        const { count } = await this.prisma.product.deleteMany({ where: { id: product.id, deletedAt: { lte: limit }, ...PURGEABLE } });
        if (count) purged.push(product.sku);
      } catch (error) {
        // Vínculo criado no meio da limpeza: fica para a próxima, sem derrubar as outras exclusões.
        this.logger.warn(`Produto ${product.sku} não foi apagado da lixeira: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (purged.length === 0) return;

    await this.audit.log({
      action: 'product.purge-expired',
      entity: 'product',
      details: { skus: purged },
    });
    this.logger.log(`${purged.length} produto(s) removido(s) definitivamente da lixeira`);
  }

  /** Por que o produto não pode ser apagado definitivamente (null se pode). */
  private async keptBecause(id: string) {
    const links = await this.prisma.product.findUniqueOrThrow({
      where: { id },
      select: { _count: { select: { saleItems: true, returnItems: true, invoiceItems: true, usedInKits: true } } },
    });
    const { saleItems, returnItems, invoiceItems, usedInKits } = links._count;
    if (saleItems || returnItems) return 'tem vendas registradas';
    if (invoiceItems) return 'está em uma nota de entrada';
    if (usedInKits) return 'faz parte de um kit (tire-o do kit antes)';
    return null;
  }

  onApplicationBootstrap() {
    void this.purgeExpired().catch((error) => this.logger.error('Falha ao limpar a lixeira', error));
  }

  private async findInTrash(id: string) {
    const product = await this.prisma.product.findUnique({ where: { id } });
    if (!product) throw notFound('Produto');
    if (!product.deletedAt) throw badRequest('Este produto não está na lixeira');
    return product;
  }

  private log(actor: Actor, action: string, entityId: string, sku: string) {
    return this.audit.log({ userId: actor.id, action, entity: 'product', entityId, details: { sku }, ip: actor.ip });
  }
}
