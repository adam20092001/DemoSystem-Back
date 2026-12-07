import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { RoleName } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import { R7_ACCOUNTING_READ, R7_ACCOUNTING_WRITE } from './common';
import { IsDecimalString } from './decimal.validator';
import { ReceivablesService } from './receivables.service';
import type { Actor } from './valuation-admin.service';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SELLING = [RoleName.ADMIN, RoleName.ACCOUNTANT, RoleName.SELLER];
/** Operaciones sobre una venta (matriz de R7): sin ACCOUNTANT. */
const SALE_OPERATION = [RoleName.ADMIN, RoleName.SELLER];
const READ = [...R7_ACCOUNTING_READ, RoleName.SELLER];

class AdvanceDto {
  @IsUUID() customerId!: string;
  @IsOptional() @Matches(DATE) receivedAt?: string;
  @IsDecimalString() amount!: string;
  @IsOptional() @IsDecimalString() originalAmount?: string;
  @IsOptional() @Matches(/^[A-Za-z]{3}$/) originalCurrencyCode?: string;
  @IsOptional() @IsDecimalString() exchangeRate?: string;
  @IsString() @MaxLength(30) paymentMethod!: string;
  @IsOptional() @IsUUID() financialAccountId?: string;
  @IsOptional() @IsString() @MaxLength(100) reference?: string;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
  @IsOptional() @IsString() @MaxLength(60) fiscalVoucherReference?: string;
}
class ApplyDto {
  @IsUUID() saleId!: string;
  @IsDecimalString() amount!: string;
}
class RefundDto {
  @IsDecimalString() amount!: string;
  @IsString() @MaxLength(200) reason!: string;
  @IsString() @MaxLength(30) paymentMethod!: string;
  @IsOptional() @IsUUID() financialAccountId?: string;
}
class ReasonDto {
  @IsString() @MaxLength(200) reason!: string;
}
class AdjLineDto {
  @IsUUID() saleItemId!: string;
  @IsOptional() @IsDecimalString() quantity?: string;
  @IsOptional() @IsDecimalString() amount?: string;
  @IsOptional() @IsBoolean() returnToStock?: boolean;
  @IsOptional() @IsUUID() locationId?: string;
}
class AdjustmentDto {
  @IsUUID() saleId!: string;
  @IsIn(['RETURN', 'PRICE_ADJUSTMENT']) type!: 'RETURN' | 'PRICE_ADJUSTMENT';
  @IsString() @MaxLength(300) reason!: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AdjLineDto)
  lines!: AdjLineDto[];
}
class DueDateDto {
  @IsOptional() @Matches(DATE) dueDate?: string;
  @IsOptional() @IsInt() @Min(0) paymentTermsDays?: number;
}

function actorOf(user: AuthenticatedUser, req: Request): Actor {
  return { id: user.id, role: user.role, ip: req.ip ?? null };
}

@ApiTags('Receivables (R7)')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('receivables')
export class ReceivablesController {
  constructor(private readonly service: ReceivablesService) {}

  @ApiOperation({ summary: 'Anticipos de clientes' })
  @Roles(...READ)
  @Get('advances')
  advances(
    @Query('customerId') customerId: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.listAdvances({ customerId }, user.role, user);
  }

  @ApiOperation({
    summary:
      'Registrar un anticipo de cliente (requiere política de IGV definida por el contador)',
  })
  @Roles(...SELLING)
  @Post('advances')
  createAdvance(
    @Body() dto: AdvanceDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.createAdvance(
      { ...dto, paymentMethod: dto.paymentMethod, idempotencyKey: key },
      actorOf(user, req),
    );
  }

  @ApiOperation({
    summary:
      'Aplicar un anticipo a una venta (vía PaymentEngine, sin mover tesorería)',
  })
  @Roles(...SALE_OPERATION)
  @Post('advances/:id/apply')
  apply(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApplyDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.applyAdvance(id, dto, actorOf(user, req));
  }

  @ApiOperation({ summary: 'Devolver el saldo de un anticipo' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('advances/:id/refund')
  refund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RefundDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.refundAdvance(id, dto, actorOf(user, req));
  }

  @ApiOperation({
    summary: 'Anular un anticipo sin aplicaciones ni devoluciones',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('advances/:id/cancel')
  cancelAdvance(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.cancelAdvance(id, dto.reason, actorOf(user, req));
  }

  @ApiOperation({
    summary:
      'Ajustes comerciales internos (no son notas de crédito electrónicas)',
  })
  @Roles(...READ)
  @Get('adjustments')
  adjustments(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.listAdjustments(user.role, user);
  }

  @ApiOperation({ summary: 'Crear un ajuste comercial interno (borrador)' })
  @Roles(...SALE_OPERATION)
  @Post('adjustments')
  createAdjustment(
    @Body() dto: AdjustmentDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.createAdjustment(dto, actorOf(user, req));
  }

  @ApiOperation({
    summary:
      'Confirmar un ajuste comercial (aplica al saldo y/o genera saldo a favor)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('adjustments/:id/confirm')
  confirmAdjustment(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.confirmAdjustment(id, actorOf(user, req));
  }

  @ApiOperation({ summary: 'Anular un ajuste comercial' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('adjustments/:id/cancel')
  cancelAdjustment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.cancelAdjustment(id, dto.reason, actorOf(user, req));
  }

  @ApiOperation({
    summary: 'Definir vencimiento / plazo de una venta a crédito',
  })
  @Roles(...SALE_OPERATION)
  @Patch('sales/:saleId/due-date')
  dueDate(
    @Param('saleId', ParseUUIDPipe) id: string,
    @Body() dto: DueDateDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.setDueDate(id, dto, actorOf(user, req));
  }

  @ApiOperation({
    summary: 'Antigüedad de la deuda a una fecha de corte',
    description:
      'Saldo histórico de cada venta al cierre de `asOf` (inclusivo, America/Lima; hoy por defecto). ' +
      'Las ventas sin vencimiento pactado van al tramo NO_DUE_DATE con dueDate y daysPastDue en null. ' +
      'El vencimiento usado es el vigente (no se guarda su historial).',
  })
  @ApiQuery({ name: 'asOf', required: false, example: '2026-11-30' })
  @ApiQuery({ name: 'customerId', required: false })
  @Roles(...READ)
  @Get('aging')
  aging(
    @Query('customerId') customerId: string | undefined,
    @Query('asOf') asOf: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.aging({ customerId, asOf }, user.role, user);
  }

  @ApiOperation({
    summary: 'Estado de cuenta de un cliente',
    description:
      'Intervalo inclusivo en America/Lima: openingBalance + movimientos = closingBalance al cierre de `to` (hoy por defecto). ' +
      'advanceBalance son los anticipos disponibles al cierre de `to`.',
  })
  @ApiQuery({ name: 'from', required: false, example: '2026-11-01' })
  @ApiQuery({ name: 'to', required: false, example: '2026-11-30' })
  @Roles(...READ)
  @Get('customers/:customerId/statement')
  statement(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.customerStatement(
      customerId,
      { from, to },
      user.role,
      user,
    );
  }

  @ApiOperation({
    summary: 'Conciliación de cuentas por cobrar (auxiliar vs. mayor)',
  })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('reconciliation')
  reconciliation(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.reconciliation(user.role);
  }
}
