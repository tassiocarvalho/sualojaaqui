import { Body, Controller, Get, Injectable, Module, Param, Post, UseGuards } from '@nestjs/common';
import { MovementSource, MovementType } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsNumber, IsString, Length, Max, Min, ValidateNested } from 'class-validator';
import { Public } from '../../common/auth/decorators';
import { deterministicUuid } from '../../common/ids';
import { ProductsModule } from '../products/products.module';
import { ProductsService } from '../products/products.service';
import { StockModule } from '../stock/stock.module';
import { StockService } from '../stock/stock.service';
import { ApiKeyGuard } from './api-key.guard';

/**
 * Adaptador de entrada para o sistema de caixa (PDV).
 *
 * O PDV chama esta API com o cabeçalho X-API-Key para:
 *  - consultar se há estoque de um produto antes de vender;
 *  - informar as vendas realizadas (baixa automática no estoque).
 *
 * As regras de estoque continuam no StockService: trocar de PDV exige mudar apenas este adaptador.
 */

class SaleItemDto {
  /** SKU ou código de barras. */
  @IsString()
  @Length(1, 40)
  code: string;

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(1_000_000)
  quantity: number;
}

class RegisterSaleDto {
  /** Identificador da venda no PDV (cupom/NFC-e). Reenviar a mesma venda não duplica a baixa. */
  @IsString()
  @Length(1, 80)
  externalId: string;

  @ValidateNested({ each: true })
  @Type(() => SaleItemDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  items: SaleItemDto[];
}

@Injectable()
class PdvIntegrationService {
  constructor(
    private readonly products: ProductsService,
    private readonly stock: StockService,
  ) {}

  async availability(code: string) {
    const product = await this.products.lookup(code);
    return {
      sku: product.sku,
      barcode: product.barcode,
      name: product.name,
      unit: product.unit,
      currentStock: product.currentStock,
      available: product.currentStock > 0,
    };
  }

  /**
   * Baixa todos os itens da venda numa transação só: se um item falhar (código desconhecido, saldo
   * insuficiente, kit), nada é baixado e o PDV pode reenviar a venda inteira depois.
   * Os ids das movimentações vêm do externalId e da posição do item, então o reenvio não duplica.
   */
  async registerSale({ externalId, items }: RegisterSaleDto) {
    const productIds = await this.products.lookupMany(items.map((item) => item.code));
    const commands = items.map((item, index) => ({
      id: deterministicUuid(`pdv:${externalId}:${index}`),
      productId: productIds.get(item.code)!,
      type: MovementType.OUT_SALE,
      quantity: item.quantity,
      note: `Venda PDV ${externalId}`,
      source: MovementSource.PDV,
      userId: null,
    }));
    const { results } = await this.stock.registerBatch(commands);
    return {
      externalId,
      items: commands.map((command, index) => ({ code: items[index].code, ...results.get(command.id)! })),
    };
  }
}

@Public()
@UseGuards(ApiKeyGuard)
// Limite próprio: uma chave vazada não consegue disparar milhares de baixas por minuto.
@Throttle({ default: { limit: 120, ttl: 60_000 } })
@Controller('integration/pdv')
class PdvIntegrationController {
  constructor(private readonly pdv: PdvIntegrationService) {}

  @Get('products/:code/availability')
  availability(@Param('code') code: string) {
    return this.pdv.availability(code);
  }

  @Post('sales')
  registerSale(@Body() dto: RegisterSaleDto) {
    return this.pdv.registerSale(dto);
  }
}

@Module({
  imports: [ProductsModule, StockModule],
  controllers: [PdvIntegrationController],
  providers: [PdvIntegrationService],
})
export class IntegrationModule {}
