import { Controller, Get, Global, Module, Query } from '@nestjs/common';
import { IsIn, IsOptional } from 'class-validator';
import { RequirePermissions } from '../../common/auth/decorators';
import { Permission } from '../../common/auth/permissions';
import { PaginationQueryDto } from '../../common/pagination';
import { AuditService, TAMPERING_ACTION } from './audit.service';

/** Filtros oferecidos na tela de auditoria. */
const FILTERABLE_ACTIONS = ['sale.price-divergence', TAMPERING_ACTION] as const;

class AuditQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsIn(FILTERABLE_ACTIONS)
  action?: (typeof FILTERABLE_ACTIONS)[number];
}

@Controller('audit')
class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @RequirePermissions(Permission.AUDIT_READ)
  list(@Query() query: AuditQueryDto) {
    return this.audit.list(query);
  }

  /** Confere se algum registro foi alterado, apagado ou inserido por fora do sistema. */
  @Get('integrity')
  @RequirePermissions(Permission.AUDIT_READ)
  integrity() {
    return this.audit.verify();
  }
}

@Global()
@Module({
  controllers: [AuditController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
