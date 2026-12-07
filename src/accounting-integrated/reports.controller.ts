import {
  Body,
  Controller,
  Get,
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
import { DepreciationMethod, OpeningRecognition } from '@prisma/client';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import { R7_ACCOUNTING_READ, R7_ACCOUNTING_WRITE } from './common';
import { ControlsService, EXCEPTION_CATEGORIES } from './controls.service';
import type { ControlCode } from './controls.calculator';
import { IsDecimalString } from './decimal.validator';
import { FixedAssetsService } from './fixed-assets.service';
import { FxService } from './fx.service';
import type { Actor } from './valuation-admin.service';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

class RateDto {
  @Matches(DATE) rateDate!: string;
  @Matches(/^[A-Za-z]{3}$/) currencyCode!: string;
  @IsDecimalString() rate!: string;
}
class ReverseFxDto {
  @IsOptional() @Matches(DATE) accountingDate?: string;
}
class ExceptionDto {
  @IsIn([
    'RECEIVABLES',
    'PAYABLES',
    'INVENTORY',
    'TREASURY',
    'FIXED_ASSETS',
    'IMPORT_COSTS',
  ])
  control!: ControlCode;
  @Matches(/^\d{4}(-\d{2})?$/) periodKey!: string;
  @IsIn([...EXCEPTION_CATEGORIES]) category!: string;
  @IsString() @MaxLength(500) reason!: string;
}
class CategoryDto {
  @IsOptional() @IsUUID() id?: string;
  @IsString() @MaxLength(30) code!: string;
  @IsString() @MaxLength(100) name!: string;
  @IsUUID() assetAccountId!: string;
  @IsUUID() accumulatedAccountId!: string;
  @IsUUID() expenseAccountId!: string;
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsEnum(DepreciationMethod)
  defaultMethod?: DepreciationMethod | null;
  @IsOptional() @IsInt() @Min(1) @Max(1200) defaultUsefulLifeMonths?:
    number | null;
  @IsOptional() active?: boolean;
}
class AssetDto {
  @IsString() @MaxLength(30) code!: string;
  @IsString() @MaxLength(150) name!: string;
  @IsUUID() categoryId!: string;
  @Matches(DATE) acquisitionDate!: string;
  @Matches(DATE) inServiceDate!: string;
  @IsDecimalString() acquisitionCost!: string;
  @IsOptional() @IsDecimalString() residualValue?: string;
  @IsInt() @Min(1) @Max(1200) usefulLifeMonths!: number;
  @IsEnum(DepreciationMethod) method!: DepreciationMethod;
  @IsOptional() @IsDecimalString() decliningRate?: string;
  @IsOptional() @IsUUID() purchaseInvoiceLineId?: string;
  @IsOptional()
  @IsEnum(OpeningRecognition)
  openingRecognition?: OpeningRecognition;
  @IsOptional() @IsDecimalString() openingAccumulated?: string;
  @IsOptional() @IsInt() taxUsefulLifeMonths?: number;
  @IsOptional() @IsDecimalString() taxDepreciationRate?: string;
}
class ActivateDto {
  @IsOptional() @IsUUID() counterpartAccountId?: string;
}
class DisposeDto {
  @Matches(DATE) disposalDate!: string;
  @IsOptional() @IsDecimalString() salePrice?: string;
  @IsOptional() @IsUUID() settlementAccountId?: string;
  @IsString() @MaxLength(200) reason!: string;
}

function actorOf(user: AuthenticatedUser, req: Request): Actor {
  return { id: user.id, role: user.role, ip: req.ip ?? null };
}

@ApiTags('Exchange rates & FX revaluation (R7)')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('fx')
export class FxController {
  constructor(private readonly service: FxService) {}

  @ApiOperation({ summary: 'Tipos de cambio registrados' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('rates')
  rates(
    @Query('currencyCode') c: string | undefined,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.listRates(u.role, c);
  }

  @ApiOperation({
    summary:
      'Registrar el tipo de cambio de una fecha (inmutable si ya se usó en una revaluación)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Put('rates')
  saveRate(
    @Body() dto: RateDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.saveRate(dto, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Vista previa de la revaluación de un periodo' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('revaluations/preview')
  preview(
    @Query('periodId', ParseUUIDPipe) periodId: string,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.preview(periodId, u.role);
  }

  @ApiOperation({ summary: 'Revaluaciones registradas' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('revaluations')
  runs(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.listRuns(u.role);
  }

  @ApiOperation({
    summary: 'Registrar la revaluación cambiaria no realizada del periodo',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('revaluations')
  post(
    @Body('periodId', ParseUUIDPipe) periodId: string,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.post(periodId, actorOf(u, r));
  }

  @ApiOperation({
    summary: 'Revertir una revaluación (al inicio del periodo siguiente)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('revaluations/:id/reverse')
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseFxDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.reverse(id, dto, actorOf(u, r));
  }

  @ApiOperation({
    summary: 'Saldos por moneda (tesorería y cuentas por pagar)',
  })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('balances')
  balances(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.balancesByCurrency(u.role);
  }
}

@ApiTags('Fixed assets (R7)')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('fixed-assets')
export class FixedAssetsController {
  constructor(private readonly service: FixedAssetsService) {}

  @ApiOperation({ summary: 'Categorías de activos fijos' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('categories')
  categories(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.listCategories(u.role);
  }

  @ApiOperation({
    summary:
      'Crear o modificar una categoría (cuentas y parámetros definidos por el contador)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Put('categories')
  saveCategory(
    @Body() dto: CategoryDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.saveCategory(dto, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Registro de activos fijos' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get()
  list(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.listAssets(u.role);
  }

  @ApiOperation({ summary: 'Compras de activo fijo pendientes de alta' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('pending-purchases')
  pending(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.pendingPurchases(u.role);
  }

  @ApiOperation({ summary: 'Registrar un activo (borrador)' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post()
  create(
    @Body() dto: AssetDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.createAsset(dto, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Activar un activo' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post(':id/activate')
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ActivateDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.activate(id, dto, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Baja o venta de un activo' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post(':id/dispose')
  dispose(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DisposeDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.dispose(id, dto, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Vista previa de la depreciación del periodo' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('depreciation/preview')
  preview(
    @Query('periodId', ParseUUIDPipe) periodId: string,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.preview(periodId, u.role);
  }

  @ApiOperation({ summary: 'Depreciaciones registradas' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('depreciation')
  runs(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.listRuns(u.role);
  }

  @ApiOperation({ summary: 'Registrar la depreciación del periodo' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('depreciation')
  post(
    @Body('periodId', ParseUUIDPipe) periodId: string,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.post(periodId, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Revertir la última depreciación' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('depreciation/:id/reverse')
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.reverse(id, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Conciliación de activos fijos con el mayor' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('reconciliation')
  reconciliation(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.reconciliation(u.role);
  }
}

@ApiTags('Accounting controls (R7)')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('accounting-controls')
export class ControlsController {
  constructor(private readonly service: ControlsService) {}

  @ApiOperation({
    summary: 'Seis conciliaciones entre auxiliares y Libro Mayor',
    description:
      'Auxiliar y mayor al cierre de `asOf` (fecha contable, inclusiva; hoy por defecto). Para un periodo, use su último día.',
  })
  @ApiQuery({ name: 'asOf', required: false, example: '2026-11-30' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('summary')
  summary(
    @CurrentUser() u: AuthenticatedUser,
    @Query('asOf') asOf?: string,
  ): Promise<unknown> {
    return this.service.summary(u.role, asOf);
  }

  @ApiOperation({
    summary:
      'Registrar una excepción justificada (solo diferencias no materiales)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('exceptions')
  exception(
    @Body() dto: ExceptionDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.recordException(dto, actorOf(u, r));
  }
}
