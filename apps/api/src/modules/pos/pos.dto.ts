import { CashMovementType, DiscountType, PaymentKind, SaleStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDate,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxDate,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { AUTHORIZABLE_PERMISSIONS, type AuthorizablePermission } from '../../common/auth/permissions';
import { PaginationQueryDto } from '../../common/pagination';
import { PIN_RULE, PIN_RULE_MESSAGE } from '../../common/security/password';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const MONEY = { maxDecimalPlaces: 2 };
const MAX_MONEY = 1_000_000;
/** Tolerância de relógio entre o caixa e o servidor. */
const inNearFuture = () => new Date(Date.now() + 5 * 60_000);

export class TerminalQueryDto {
  @Transform(trim)
  @IsString()
  @Length(1, 40)
  terminal: string;
}

export class OpenCashDto {
  @Transform(trim)
  @Matches(/^[\p{L}\p{N} ._-]{1,40}$/u, { message: 'Nome do terminal inválido (até 40 letras, números, espaço, ponto, hífen ou _)' })
  terminal: string;

  @IsNumber(MONEY, { message: 'Valor do troco inicial inválido' })
  @Min(0)
  @Max(MAX_MONEY)
  openingAmount: number;
}

export class CashMovementDto {
  /**
   * Gerado no caixa ao lançar. Reenviar o mesmo lançamento (a resposta anterior se perdeu) devolve o
   * que já foi gravado em vez de lançar de novo. Opcional só para caixas de versões anteriores.
   */
  @IsOptional()
  @IsUUID()
  id?: string;

  @IsEnum(CashMovementType)
  type: CashMovementType;

  @IsNumber(MONEY, { message: 'Valor inválido' })
  @Min(0.01, { message: 'O valor deve ser maior que zero' })
  @Max(MAX_MONEY)
  amount: number;

  @Transform(trim)
  @IsString()
  @Length(3, 200, { message: 'Informe a justificativa (mínimo de 3 caracteres)' })
  reason: string;
}

export class CloseCashDto {
  @IsNumber(MONEY, { message: 'Valor contado inválido' })
  @Min(0)
  @Max(MAX_MONEY)
  countedCash: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  note?: string;
}

/** Turno passado para este aparelho, com a gaveta contada (ver CashService.transfer). */
export class TransferCashDto {
  /** Gerado no aparelho: o reenvio da mesma transferência (a resposta se perdeu) devolve a gravada. */
  @IsUUID()
  id: string;

  @IsNumber(MONEY, { message: 'Valor contado inválido' })
  @Min(0)
  @Max(MAX_MONEY)
  countedCash: number;

  /** Dinheiro esperado que a pessoa viu ao contar: se mudou até a gravação, ela confere a gaveta de novo. */
  @IsNumber(MONEY, { message: 'Valor esperado inválido' })
  @Min(-MAX_MONEY)
  @Max(MAX_MONEY)
  expectedCash: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class ListCashSessionsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  from?: Date;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  to?: Date;
}

export class DiscountDto {
  @IsEnum(DiscountType)
  type: DiscountType;

  @IsNumber(MONEY, { message: 'Desconto inválido' })
  @Min(0)
  @Max(MAX_MONEY)
  value: number;
}

class SoldKitComponentDto {
  @IsUUID()
  productId: string;

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(100_000)
  quantity: number;
}

export class SaleItemDto {
  @IsUUID()
  productId: string;

  @IsNumber({ maxDecimalPlaces: 3 }, { message: 'Quantidade inválida' })
  @Min(0.001, { message: 'A quantidade deve ser maior que zero' })
  @Max(100_000)
  quantity: number;

  /** Preço que o caixa cobrou (o caixa pode ter vendido offline com o preço salvo no aparelho). */
  @IsNumber(MONEY, { message: 'Preço inválido' })
  @Min(0)
  @Max(MAX_MONEY)
  unitPrice: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => DiscountDto)
  discount?: DiscountDto;

  /**
   * Valor impresso na etiqueta da balança (modo preço). É o que o cliente paga pelo item: o peso em
   * 3 casas nem sempre dá exatamente esse valor. O cálculo confere se ele bate com o peso e o preço.
   */
  @IsOptional()
  @IsNumber(MONEY, { message: 'Valor da etiqueta inválido' })
  @Min(0.01, { message: 'Valor da etiqueta inválido' })
  @Max(MAX_MONEY)
  labelPrice?: number;

  /** Composição observada no balcão, usada para detectar alterações enquanto a venda fica na fila. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => SoldKitComponentDto)
  kitComponents?: SoldKitComponentDto[];
}

/**
 * A forma de pagamento como o caixa a conhecia na hora da venda. Na venda offline, é ela que vale (a forma
 * pode ter mudado de tipo, troco, cliente obrigatório, taxa ou prazo até o envio): o valor cobrado, o troco
 * entregue e a natureza do pagamento são os do balcão.
 */
export class PaymentSnapshotDto {
  @Transform(trim)
  @IsString()
  @Length(1, 60)
  name: string;

  @IsEnum(PaymentKind)
  kind: PaymentKind;

  @IsBoolean()
  allowsChange: boolean;

  @IsBoolean()
  requiresCustomer: boolean;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  feePercent: number;

  @IsInt()
  @Min(0)
  @Max(365)
  settlementDays: number;
}

export class PaymentDto {
  /** Forma de pagamento cadastrada. */
  @ValidateIf((dto: PaymentDto) => !dto.method)
  @IsUUID('all', { message: 'Forma de pagamento inválida' })
  methodId?: string;

  /** Código de uma forma de fábrica (CASH, PIX...) — vendas offline feitas antes das formas configuráveis. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  method?: string;

  @IsNumber(MONEY, { message: 'Valor de pagamento inválido' })
  @Min(0.01)
  @Max(MAX_MONEY)
  amount: number;

  /** Vale-troca usado (formas de natureza "vale-troca"). */
  @IsOptional()
  @IsUUID()
  storeCreditId?: string;

  /** Parcelas do fiado (formas de natureza "fiado"). */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(24)
  installments?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => PaymentSnapshotDto)
  snapshot?: PaymentSnapshotDto;
}

/** Itens de um kit que o gerente confere e valida na conciliação (o que de fato saiu do balcão). */
export class KitResolutionDto {
  /** Posição do item na venda (0 = primeiro). */
  @IsInt()
  @Min(0)
  @Max(499)
  index: number;

  /**
   * Saiu o próprio produto, vendido como produto simples (vale só para o que hoje é simples: o kit que
   * virou produto simples perto da hora da venda). Sem os itens.
   */
  @IsOptional()
  @IsBoolean()
  simple?: boolean;

  @ValidateIf((dto: KitResolutionDto) => dto.simple !== true || dto.components !== undefined)
  @ValidateNested({ each: true })
  @Type(() => SoldKitComponentDto)
  @IsArray()
  @ArrayMinSize(1, { message: 'Informe os itens que saíram no kit' })
  @ArrayMaxSize(30)
  components?: SoldKitComponentDto[];
}

/** Item retirado do cupom antes de finalizar — vai para a auditoria. */
export class RemovedItemDto {
  @IsUUID()
  productId: string;

  @Transform(trim)
  @IsString()
  @MaxLength(120)
  name: string;

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(100_000)
  quantity: number;

  @Type(() => Date)
  @IsDate()
  at: Date;
}

export class CreateSaleDto {
  /** Gerado no caixa: reenviar a mesma venda (sincronização offline) não duplica. */
  @IsUUID()
  id: string;

  @IsUUID()
  sessionId: string;

  @ValidateNested({ each: true })
  @Type(() => SaleItemDto)
  @IsArray()
  @ArrayMinSize(1, { message: 'A venda não tem itens' })
  @ArrayMaxSize(500)
  items: SaleItemDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => DiscountDto)
  orderDiscount?: DiscountDto;

  @ValidateNested({ each: true })
  @Type(() => PaymentDto)
  @IsArray()
  @ArrayMinSize(1, { message: 'Informe a forma de pagamento' })
  @ArrayMaxSize(10)
  payments: PaymentDto[];

  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => RemovedItemDto)
  @IsArray()
  @ArrayMaxSize(500)
  removedItems?: RemovedItemDto[];

  @Type(() => Date)
  @IsDate()
  @MaxDate(inNearFuture, { message: 'Data da venda no futuro' })
  occurredAt: Date;

  /** Cliente identificado (opcional). */
  @IsOptional()
  @IsUUID()
  customerId?: string;

  /** CPF/CNPJ "na nota" (só números; validado no serviço). */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/\D/g, '') || undefined : value))
  @Matches(/^(\d{11}|\d{14})$/, { message: 'CPF deve ter 11 números ou CNPJ 14 números' })
  customerDocument?: string;

  /** Venda registrada sem internet e enviada depois. */
  @IsOptional()
  @IsBoolean()
  offline?: boolean;

  /**
   * Venda offline: comprovante de quem vendeu (GET /auth/offline-token no momento da venda).
   * Quem envia pode ser outra pessoa, logada depois no mesmo caixa (ver common/auth/offline-operator.ts).
   */
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  operatorToken?: string;

  @IsOptional()
  @IsUUID()
  expectedOperatorId?: string;

  /**
   * Conciliação: venda da fila que o servidor recusou e que o gerente atesta (ela aconteceu e foi paga).
   * Exige a permissão de conciliar (ou a autorização de um gerente) e fica na auditoria com o motivo.
   */
  @IsOptional()
  @IsBoolean()
  reconcile?: boolean;

  /** Motivo da recusa que a conciliação resolve (vai para a auditoria). */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  reconcileReason?: string;

  /** Conciliação: itens dos kits validados pelo gerente (os que de fato saíram do balcão). */
  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => KitResolutionDto)
  @IsArray()
  @ArrayMaxSize(500)
  kitResolutions?: KitResolutionDto[];
}

/** Venda em andamento cancelada inteira no caixa (Esc) antes de finalizar — só para a auditoria. */
export class AbandonSaleDto {
  @IsUUID()
  saleId: string;

  @ValidateNested({ each: true })
  @Type(() => RemovedItemDto)
  @IsArray()
  @ArrayMaxSize(500)
  items: RemovedItemDto[];

  @IsNumber(MONEY)
  @Min(0)
  @Max(MAX_MONEY)
  total: number;
}

export class CancelSaleDto {
  @Transform(trim)
  @IsString()
  @Length(3, 200, { message: 'Informe o motivo do cancelamento (mínimo de 3 caracteres)' })
  reason: string;
}

export class ListSalesQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @IsOptional()
  @IsEnum(SaleStatus)
  status?: SaleStatus;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  from?: Date;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  to?: Date;

  @IsOptional()
  @IsUUID()
  customerId?: string;

  /** Número da venda (cupom). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  number?: number;
}

export class SalesReportQueryDto {
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  from?: Date;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  to?: Date;
}

export class AuthorizeDto {
  @Transform(trim)
  @IsString()
  @Length(1, 50)
  username: string;

  @Matches(PIN_RULE, { message: PIN_RULE_MESSAGE })
  pin: string;

  @IsIn(AUTHORIZABLE_PERMISSIONS)
  permission: AuthorizablePermission;

  /** Id da venda, quando a autorização é de desconto (fica válida até a venda sincronizar). */
  @IsOptional()
  @IsUUID()
  scope?: string;
}
