import { Controller, Get, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import {
  AccountingIntegrityService,
  IntegrityReport,
} from './accounting-integrity.service';
import { ACCOUNTING_READ_ROLES } from './accounting-roles';

class IntegrityQueryDto {
  @IsOptional()
  @IsUUID()
  periodId?: string;

  @IsOptional()
  @IsUUID()
  fiscalYearId?: string;
}

@ApiTags('Accounting Integrity')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('accounting/integrity')
export class AccountingIntegrityController {
  constructor(private readonly service: AccountingIntegrityService) {}

  @ApiOperation({
    summary: 'Verificación de integridad contable (solo lectura)',
    description:
      'Informa asientos descuadrados, huecos de numeración, reversiones inexactas, cuentas postables con hijas, etc. Nunca corrige datos.',
  })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('check')
  check(
    @Query() query: IntegrityQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<IntegrityReport> {
    return this.service.check(actor.role, query);
  }
}
