import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ImportCostTreatment, ImportExpenseCategory } from '@prisma/client';
import {
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import {
  R7_ACCOUNTING_WRITE,
  R7_PURCHASING_READ,
  R7_PURCHASING_WRITE,
} from './common';
import { ImportCapitalizationService } from './import-capitalization.service';
import type { Actor } from './valuation-admin.service';

class PolicyDto {
  @IsEnum(ImportCostTreatment) treatment!: ImportCostTreatment;
}
class CapitalizeDto {
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) accountingDate?: string;
}
class ReverseDto {
  @IsString() @MaxLength(200) reason!: string;
}

function actorOf(user: AuthenticatedUser, req: Request): Actor {
  return { id: user.id, role: user.role, ip: req.ip ?? null };
}

@ApiTags('Import Capitalization (R7)')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('import-capitalization')
export class ImportCapitalizationController {
  constructor(private readonly service: ImportCapitalizationService) {}

  @ApiOperation({
    summary: 'Políticas de capitalización por categoría de gasto',
  })
  @Roles(...R7_PURCHASING_READ)
  @Get('policies')
  policies(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.listPolicies(user.role);
  }

  @ApiOperation({ summary: 'Definir la política de una categoría (contador)' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Put('policies/:category')
  setPolicy(
    @Param('category', new ParseEnumPipe(ImportExpenseCategory))
    category: ImportExpenseCategory,
    @Body() dto: PolicyDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.setPolicy(category, dto.treatment, actorOf(user, req));
  }

  @ApiOperation({
    summary: 'Vista previa de la capitalización de una operación',
  })
  @Roles(...R7_PURCHASING_READ)
  @Get('operations/:operationId/preview')
  preview(
    @Param('operationId', ParseUUIDPipe) operationId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.preview(operationId, user.role);
  }

  @ApiOperation({ summary: 'Capitalizaciones registradas de una operación' })
  @Roles(...R7_PURCHASING_READ)
  @Get('operations/:operationId')
  list(
    @Param('operationId', ParseUUIDPipe) operationId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.list(operationId, user.role);
  }

  @ApiOperation({
    summary: 'Resumen de costo final y trazabilidad de una operación',
  })
  @Roles(...R7_PURCHASING_READ)
  @Get('operations/:operationId/cost-summary')
  costSummary(
    @Param('operationId', ParseUUIDPipe) operationId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.costSummary(operationId, user.role);
  }

  @ApiOperation({
    summary:
      'Capitalizar los costos pendientes (idempotente por Idempotency-Key)',
  })
  @Roles(...R7_PURCHASING_WRITE)
  @Post('operations/:operationId/capitalize')
  capitalize(
    @Param('operationId', ParseUUIDPipe) operationId: string,
    @Body() dto: CapitalizeDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.capitalize(
      operationId,
      { accountingDate: dto.accountingDate, idempotencyKey: key },
      actorOf(user, req),
    );
  }

  @ApiOperation({ summary: 'Revertir una capitalización' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post(':id/reverse')
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.reverse(id, dto.reason, actorOf(user, req));
  }
}
