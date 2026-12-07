import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { ExpenseNature, RoleName } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import {
  R7_ACCOUNTING_READ,
  R7_ACCOUNTING_WRITE,
  R7_PURCHASING_READ,
  R7_PURCHASING_WRITE,
} from './common';
import { IsDecimalString } from './decimal.validator';
import { PayablesService } from './payables.service';
import type { Actor } from './valuation-admin.service';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

class TermDto {
  @IsOptional() @IsUUID() id?: string;
  @IsString() @MaxLength(30) code!: string;
  @IsString() @MaxLength(80) name!: string;
  @IsInt() @Min(0) @Max(365) days!: number;
  @IsOptional() @IsBoolean() active?: boolean;
}
class CategoryDto {
  @IsOptional() @IsUUID() id?: string;
  @IsString() @MaxLength(30) code!: string;
  @IsString() @MaxLength(100) name!: string;
  @IsEnum(ExpenseNature) nature!: ExpenseNature;
  @IsUUID() accountId!: string;
  @IsOptional() @IsBoolean() active?: boolean;
}
class InstallmentDto {
  @Matches(DATE) dueDate!: string;
  @IsDecimalString() amount!: string;
}
class InstallmentsDto {
  @IsArray()
  @ArrayMaxSize(60)
  @ValidateNested({ each: true })
  @Type(() => InstallmentDto)
  installments!: InstallmentDto[];
}
class PayNowDto {
  @IsString() @MaxLength(30) method!: string;
  @IsOptional() @IsUUID() financialAccountId?: string;
  @IsOptional() @IsString() @MaxLength(100) reference?: string;
}
class SupplierAdvanceDto {
  @IsUUID() supplierId!: string;
  @IsOptional() @Matches(DATE) paidAt?: string;
  @IsDecimalString() amount!: string;
  @IsOptional() @Matches(/^[A-Za-z]{3}$/) currencyCode?: string;
  @IsOptional() @IsDecimalString() exchangeRate?: string;
  @IsString() @MaxLength(30) paymentMethod!: string;
  @IsOptional() @IsUUID() financialAccountId?: string;
  @IsOptional() @IsString() @MaxLength(100) reference?: string;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
}
class ApplyDto {
  @IsUUID() purchaseInvoiceId!: string;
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
class AdjustmentDto {
  @IsUUID() purchaseInvoiceId!: string;
  @IsDecimalString() amount!: string;
  @IsString() @MaxLength(300) reason!: string;
}

function actorOf(user: AuthenticatedUser, req: Request): Actor {
  return { id: user.id, role: user.role, ip: req.ip ?? null };
}

@ApiTags('Payables (R7)')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('payables')
export class PayablesController {
  constructor(private readonly service: PayablesService) {}

  @ApiOperation({ summary: 'Condiciones de pago' })
  @Roles(...R7_PURCHASING_READ)
  @Get('payment-terms')
  terms(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.listTerms(u.role);
  }

  @ApiOperation({ summary: 'Crear o modificar una condición de pago' })
  @Roles(...R7_PURCHASING_WRITE)
  @Put('payment-terms')
  saveTerm(
    @Body() dto: TermDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.saveTerm(dto, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Categorías de gasto' })
  @Roles(...R7_PURCHASING_READ)
  @Get('expense-categories')
  categories(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.listCategories(u.role);
  }

  @ApiOperation({
    summary: 'Crear o modificar una categoría de gasto (contador)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Put('expense-categories')
  saveCategory(
    @Body() dto: CategoryDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.saveCategory(dto, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Gastos por categoría y mes' })
  @Roles(...R7_PURCHASING_READ)
  @Get('expense-report')
  expenseReport(
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.expenseReport({ from, to }, u.role);
  }

  @ApiOperation({ summary: 'Cuotas de una factura con su estado de pago' })
  @Roles(...R7_PURCHASING_READ)
  @Get('invoices/:id/installments')
  installments(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.installments(id, u.role);
  }

  @ApiOperation({
    summary: 'Definir las cuotas de una factura (suman el total)',
  })
  @Roles(...R7_PURCHASING_WRITE)
  @Put('invoices/:id/installments')
  setInstallments(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InstallmentsDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.setInstallments(id, dto.installments, actorOf(u, r));
  }

  @ApiOperation({
    summary:
      'Pagar de inmediato el saldo de una factura confirmada (gasto pagado directamente)',
  })
  @Roles(...R7_PURCHASING_WRITE)
  @Post('invoices/:id/pay-immediately')
  payNow(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PayNowDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.payImmediately(
      id,
      { ...dto, idempotencyKey: key },
      actorOf(u, r),
    );
  }

  @ApiOperation({ summary: 'Anticipos a proveedores' })
  @Roles(...R7_PURCHASING_READ)
  @Get('advances')
  advances(
    @Query('supplierId') supplierId: string | undefined,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.listSupplierAdvances({ supplierId }, u.role);
  }

  @ApiOperation({ summary: 'Registrar un anticipo a proveedor' })
  @Roles(...R7_PURCHASING_WRITE)
  @Post('advances')
  createAdvance(
    @Body() dto: SupplierAdvanceDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.createSupplierAdvance(
      { ...dto, idempotencyKey: key },
      actorOf(u, r),
    );
  }

  @ApiOperation({ summary: 'Aplicar un anticipo a una factura del proveedor' })
  @Roles(...R7_PURCHASING_WRITE)
  @Post('advances/:id/apply')
  apply(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApplyDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.applySupplierAdvance(id, dto, actorOf(u, r));
  }

  @ApiOperation({
    summary: 'Registrar la devolución del anticipo por el proveedor',
  })
  @Roles(...R7_PURCHASING_WRITE)
  @Post('advances/:id/refund')
  refund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RefundDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.refundSupplierAdvance(id, dto, actorOf(u, r));
  }

  @ApiOperation({
    summary: 'Anular un anticipo sin aplicaciones ni devoluciones',
  })
  @Roles(...R7_PURCHASING_WRITE)
  @Post('advances/:id/cancel')
  cancelAdvance(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.cancelSupplierAdvance(id, dto.reason, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Ajustes de compra internos' })
  @Roles(...R7_PURCHASING_READ)
  @Get('adjustments')
  adjustments(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.listPurchaseAdjustments(u.role);
  }

  @ApiOperation({
    summary:
      'Registrar un descuento recibido sobre una factura (ajuste interno)',
  })
  @Roles(...R7_PURCHASING_WRITE)
  @Post('adjustments')
  createAdjustment(
    @Body() dto: AdjustmentDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.createPurchaseAdjustment(dto, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Anular un ajuste de compra' })
  @Roles(...R7_PURCHASING_WRITE)
  @Post('adjustments/:id/cancel')
  cancelAdjustment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.cancelPurchaseAdjustment(id, dto.reason, actorOf(u, r));
  }

  @ApiOperation({
    summary: 'Estado de cuenta de un proveedor',
    description:
      'Intervalo inclusivo por fecha contable, en moneda funcional: openingBalance + movimientos = closingBalance al cierre de `to` (hoy por defecto). Los anticipos se informan al cierre de `to`.',
  })
  @ApiQuery({ name: 'from', required: false, example: '2026-11-01' })
  @ApiQuery({ name: 'to', required: false, example: '2026-11-30' })
  @Roles(...R7_PURCHASING_READ)
  @Get('suppliers/:id/statement')
  statement(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<unknown> {
    return this.service.supplierStatement(id, { from, to }, u.role);
  }

  @ApiOperation({
    summary: 'Conciliación de cuentas por pagar: auxiliar vs. Libro Mayor',
  })
  @Roles(...R7_ACCOUNTING_READ, RoleName.PURCHASING)
  @Get('ledger-reconciliation')
  reconciliation(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.ledgerReconciliation(u.role);
  }
}
