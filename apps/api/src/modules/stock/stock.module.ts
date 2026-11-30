import { Body, Controller, ForbiddenException, Get, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { MovementType } from '@prisma/client';
import { AuthUser } from '../../common/auth/auth-user';
import { ClientIp, CurrentUser, RequirePermissions, RequirePin } from '../../common/auth/decorators';
import { hasPermission, Permission } from '../../common/auth/permissions';
import { badRequest } from '../../common/errors';
import { ADJUSTMENT_TYPES, ListMovementsQueryDto, RegisterEntryDto, RegisterExitDto } from './stock.dto';
import { StockService } from './stock.service';

/** Ajuste manual de inventário é restrito ao administrador. */
function assertCanAdjust(user: AuthUser, type: MovementType) {
  if (ADJUSTMENT_TYPES.includes(type) && !hasPermission(user.role, Permission.STOCK_ADJUST)) {
    throw new ForbiddenException('Somente o administrador pode registrar ajustes de estoque');
  }
}

@Controller('stock')
class StockController {
  constructor(private readonly stock: StockService) {}

  @Post('entries')
  @RequirePermissions(Permission.STOCK_IN)
  @RequirePin('stockIn')
  registerEntry(@Body() { expectedOperatorId, ...dto }: RegisterEntryDto, @CurrentUser() user: AuthUser, @ClientIp() ip: string) {
    if (expectedOperatorId && expectedOperatorId !== user.id) throw badRequest('Entre com quem registrou a movimentação para enviá-la');
    assertCanAdjust(user, dto.type);
    return this.stock.register({ ...dto, userId: user.id }, ip);
  }

  @Post('exits')
  @RequirePermissions(Permission.STOCK_OUT)
  @RequirePin('stockOut')
  registerExit(@Body() { expectedOperatorId, ...dto }: RegisterExitDto, @CurrentUser() user: AuthUser, @ClientIp() ip: string) {
    if (expectedOperatorId && expectedOperatorId !== user.id) throw badRequest('Entre com quem registrou a movimentação para enviá-la');
    assertCanAdjust(user, dto.type);
    return this.stock.register({ ...dto, userId: user.id }, ip);
  }

  @Get('movements')
  @RequirePermissions(Permission.MOVEMENT_READ)
  list(@Query() query: ListMovementsQueryDto) {
    return this.stock.list(query);
  }

  /**
   * A movimentação com este id já está gravada? O aparelho confere antes de descartar da fila offline
   * um registro cujo envio ficou sem resposta. Para quem registra entradas ou saídas; só responde sim/não.
   */
  @Get('movements/:id/status')
  async status(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    if (!hasPermission(user.role, Permission.STOCK_IN) && !hasPermission(user.role, Permission.STOCK_OUT)) {
      throw new ForbiddenException('Seu perfil não tem permissão para esta ação');
    }
    return { recorded: await this.stock.exists(id) };
  }
}

@Module({
  controllers: [StockController],
  providers: [StockService],
  exports: [StockService],
})
export class StockModule {}
