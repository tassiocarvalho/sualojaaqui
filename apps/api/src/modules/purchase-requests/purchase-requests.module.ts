import {
  Body,
  Controller,
  Get,
  Injectable,
  Module,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Prisma, PurchaseRequestStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { AuthUser } from '../../common/auth/auth-user';
import { ClientIp, CurrentUser, RequirePermissions } from '../../common/auth/decorators';
import { Permission } from '../../common/auth/permissions';
import { toNumber } from '../../common/decimal';
import { badRequest, conflict, notFound } from '../../common/errors';
import { Paginated, PaginationQueryDto, toSkipTake } from '../../common/pagination';
import { lockProduct, transactionWithRetry } from '../../common/prisma/locks';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';

const { PENDING, ORDERED, RECEIVED, CANCELED } = PurchaseRequestStatus;

/** Fluxo permitido: Pendente → Pedido feito → Recebido (ou Cancelado em qualquer etapa aberta). */
const ALLOWED_TRANSITIONS: Record<PurchaseRequestStatus, PurchaseRequestStatus[]> = {
  PENDING: [ORDERED, CANCELED],
  ORDERED: [RECEIVED, CANCELED],
  RECEIVED: [],
  CANCELED: [],
};

class ListPurchaseRequestsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsEnum(PurchaseRequestStatus)
  status?: PurchaseRequestStatus;
}

class CreatePurchaseRequestDto {
  @IsUUID()
  productId: string;

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(1_000_000)
  quantity: number;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsString()
  @MaxLength(200)
  note?: string;
}

class UpdateStatusDto {
  @IsEnum(PurchaseRequestStatus)
  status: PurchaseRequestStatus;
}

const requestInclude = {
  product: {
    select: {
      id: true,
      name: true,
      sku: true,
      barcode: true,
      unit: true,
      currentStock: true,
      lastCost: true,
      // Fornecedor preferencial (ou o da última compra) para agrupar o pedido.
      suppliers: {
        orderBy: [{ preferred: 'desc' }, { lastPurchaseAt: { sort: 'desc', nulls: 'last' } }],
        take: 1,
        select: { lastCost: true, supplierCode: true, preferred: true, supplier: { select: { id: true, name: true, tradeName: true, phone: true } } },
      },
    },
  },
  createdBy: { select: { id: true, name: true } },
} satisfies Prisma.PurchaseRequestInclude;

type RequestWithRelations = Prisma.PurchaseRequestGetPayload<{ include: typeof requestInclude }>;

const toRequestView = (request: RequestWithRelations) => {
  const { suppliers, ...product } = request.product;
  const preferred = suppliers[0];
  return {
    ...request,
    suggestedQuantity: toNumber(request.suggestedQuantity),
    receivedQuantity: toNumber(request.receivedQuantity),
    remainingQuantity: toNumber(Prisma.Decimal.max(0, request.suggestedQuantity.sub(request.receivedQuantity))),
    stockAtRequest: toNumber(request.stockAtRequest),
    reorderPoint: toNumber(request.reorderPoint),
    product: { ...product, currentStock: toNumber(product.currentStock), lastCost: toNumber(product.lastCost) },
    supplier: preferred
      ? {
          ...preferred.supplier,
          supplierCode: preferred.supplierCode,
          preferred: preferred.preferred,
          lastCost: preferred.lastCost === null ? null : toNumber(preferred.lastCost),
        }
      : null,
    automatic: request.createdById === null,
  };
};

@Injectable()
class PurchaseRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListPurchaseRequestsQueryDto): Promise<Paginated<ReturnType<typeof toRequestView>>> {
    const where: Prisma.PurchaseRequestWhereInput = query.status ? { status: query.status } : {};
    const [items, total] = await this.prisma.$transaction([
      this.prisma.purchaseRequest.findMany({
        where,
        include: requestInclude,
        orderBy: { createdAt: 'desc' },
        ...toSkipTake(query),
      }),
      this.prisma.purchaseRequest.count({ where }),
    ]);
    return { items: items.map(toRequestView), total, page: query.page, pageSize: query.pageSize };
  }

  async create(dto: CreatePurchaseRequestDto, actor: AuthUser, ip: string) {
    // Com o produto travado: a solicitação automática (baixa de estoque) usa a mesma trava,
    // então nem duas manuais nem uma manual e uma automática abrem duas para o mesmo produto.
    const request = await transactionWithRetry(this.prisma, async (tx) => {
      await lockProduct(tx, dto.productId);
      const product = await tx.product.findFirst({ where: { id: dto.productId, deletedAt: null } });
      if (!product) throw notFound('Produto');

      const open = await tx.purchaseRequest.findFirst({
        where: { productId: product.id, status: { in: [PENDING, ORDERED] } },
      });
      if (open) throw conflict('Já existe uma solicitação em aberto para este produto');

      return tx.purchaseRequest.create({
        data: {
          productId: product.id,
          suggestedQuantity: dto.quantity,
          stockAtRequest: product.currentStock,
          reorderPoint: product.reorderPoint,
          note: dto.note,
          createdById: actor.id,
        },
        include: requestInclude,
      });
    });
    await this.audit.log({ userId: actor.id, action: 'purchase.create', entity: 'purchase', entityId: request.id, ip });
    return toRequestView(request);
  }

  async updateStatus(id: string, status: PurchaseRequestStatus, actor: AuthUser, ip: string) {
    const request = await this.prisma.purchaseRequest.findUnique({ where: { id } });
    if (!request) throw notFound('Solicitação');
    if (!ALLOWED_TRANSITIONS[request.status].includes(status)) {
      throw badRequest('Mudança de situação não permitida para esta solicitação');
    }

    const closed = status === RECEIVED || status === CANCELED;
    // Só grava se a situação ainda é a que foi conferida: duas mudanças ao mesmo tempo
    // (ex.: "recebido" e "cancelado") não passam as duas.
    const { count } = await this.prisma.purchaseRequest.updateMany({
      where: { id, status: request.status },
      data: { status, closedAt: closed ? new Date() : null },
    });
    if (count === 0) throw badRequest('A situação desta solicitação acabou de mudar. Atualize a tela e tente de novo.');
    const updated = await this.prisma.purchaseRequest.findUniqueOrThrow({ where: { id }, include: requestInclude });
    await this.audit.log({
      userId: actor.id,
      action: 'purchase.status',
      entity: 'purchase',
      entityId: id,
      details: { from: request.status, to: status },
      ip,
    });
    return toRequestView(updated);
  }
}

@Controller('purchase-requests')
class PurchaseRequestsController {
  constructor(private readonly requests: PurchaseRequestsService) {}

  @Get()
  @RequirePermissions(Permission.PURCHASE_READ)
  list(@Query() query: ListPurchaseRequestsQueryDto) {
    return this.requests.list(query);
  }

  @Post()
  @RequirePermissions(Permission.PURCHASE_MANAGE)
  create(@Body() dto: CreatePurchaseRequestDto, @CurrentUser() user: AuthUser, @ClientIp() ip: string) {
    return this.requests.create(dto, user, ip);
  }

  @Patch(':id/status')
  @RequirePermissions(Permission.PURCHASE_MANAGE)
  updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { status }: UpdateStatusDto,
    @CurrentUser() user: AuthUser,
    @ClientIp() ip: string,
  ) {
    return this.requests.updateStatus(id, status, user, ip);
  }
}

@Module({
  controllers: [PurchaseRequestsController],
  providers: [PurchaseRequestsService],
})
export class PurchaseRequestsModule {}
