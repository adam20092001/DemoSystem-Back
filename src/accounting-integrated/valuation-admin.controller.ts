import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  excelFileResponse,
  XLSX_CONTENT_TYPE,
} from '../common/excel/excel-file-response';
import {
  AdvanceTaxMode,
  InventoryValuationMethod,
  OpeningRecognition,
  RoleName,
} from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import { IsDecimalString } from './decimal.validator';
import { R7_ACCOUNTING_READ, R7_ACCOUNTING_WRITE } from './common';
import { Actor, ValuationAdminService } from './valuation-admin.service';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

class UpdateR7SettingsDto {
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsEnum(AdvanceTaxMode)
  advanceTaxMode?: AdvanceTaxMode | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsEnum(InventoryValuationMethod)
  defaultValuationMethod?: InventoryValuationMethod | null;

  @IsOptional()
  @IsDecimalString()
  materialityAmount?: string;
}

class SetMethodDto {
  @ValidateIf((_, v) => v !== null)
  @IsEnum(InventoryValuationMethod)
  method!: InventoryValuationMethod | null;

  @IsOptional()
  @Matches(DATE)
  effectiveDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

class OpeningLineDto {
  @IsUUID() productId!: string;
  @IsDecimalString() quantity!: string;
  @IsDecimalString() unitCost!: string;
}

class CreateOpeningDto {
  @Matches(DATE) accountingDate!: string;
  @IsEnum(OpeningRecognition) recognition!: OpeningRecognition;
  @IsUUID() inventoryAccountId!: string;
  @IsOptional() @IsUUID() counterpartAccountId?: string;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => OpeningLineDto)
  lines!: OpeningLineDto[];
}

class OpeningImportDto {
  @Matches(DATE) accountingDate!: string;
  @IsEnum(OpeningRecognition) recognition!: OpeningRecognition;
  @IsUUID() inventoryAccountId!: string;
  @IsOptional() @IsUUID() counterpartAccountId?: string;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
  @IsOptional() @IsString() @MaxLength(64) previewHash?: string;
}

class RequestAdjustmentDto {
  @IsUUID() productId!: string;
  @IsUUID() locationId!: string;
  @IsBoolean() isIncrease!: boolean;
  @IsDecimalString() quantity!: string;
  @IsOptional() @IsDecimalString() declaredUnitCost?: string;
  @IsString() @MaxLength(300) reason!: string;
}

class NoteDto {
  @IsString() @MaxLength(300) note!: string;
}

function actorOf(user: AuthenticatedUser, req: Request): Actor {
  return { id: user.id, role: user.role, ip: req.ip ?? null };
}

@ApiTags('Valuation Admin (R7)')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('valuation-admin')
export class ValuationAdminController {
  constructor(private readonly service: ValuationAdminService) {}

  @ApiOperation({
    summary:
      'Parámetros contables R7 (anticipos, método por defecto, materialidad)',
  })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('settings')
  getSettings(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.getSettings(user.role);
  }

  @ApiOperation({ summary: 'Modificar parámetros contables R7' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Put('settings')
  updateSettings(
    @Body() dto: UpdateR7SettingsDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.updateSettings(dto, actorOf(user, req));
  }

  @ApiOperation({
    summary:
      'Asignar o cambiar el método de valorización de un producto (con candado)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Patch('products/:productId/method')
  setMethod(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Body() dto: SetMethodDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.setMethod(productId, dto, actorOf(user, req));
  }

  @ApiOperation({ summary: 'Productos con stock sin valorizar' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('unvalued')
  unvalued(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.listUnvalued(user.role);
  }

  @ApiOperation({ summary: 'Kardex valorizado de un producto' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('products/:productId/kardex')
  kardex(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.kardex(productId, { from, to }, user.role);
  }

  @ApiOperation({ summary: 'Saldos iniciales valorizados' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('openings')
  openings(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.listOpenings(user.role);
  }

  @ApiOperation({
    summary: 'Plantilla Excel de carga masiva de saldos iniciales valorizados',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Get('openings/template')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  async openingTemplate(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StreamableFile> {
    return excelFileResponse(
      await this.service.openingTemplate(user.role),
      'plantilla-saldos-iniciales-valorizados',
    );
  }

  @ApiOperation({
    summary:
      'Vista previa de la carga masiva (validación por fila, productos, ubicaciones y conciliación con la apertura)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('openings/import/preview')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    }),
  )
  previewImport(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: OpeningImportDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    if (file === undefined)
      throw new BadRequestException('Falta el archivo (campo `file`)');
    return this.service.previewOpeningImport(
      { buffer: file.buffer, name: file.originalname },
      dto,
      user.role,
    );
  }

  @ApiOperation({
    summary:
      'Confirmar la carga masiva: crea y confirma el saldo inicial en una sola transacción',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('openings/import')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    }),
  )
  confirmImport(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: OpeningImportDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    if (file === undefined)
      throw new BadRequestException('Falta el archivo (campo `file`)');
    if (!dto.previewHash)
      throw new BadRequestException(
        'Falta previewHash (genere antes la vista previa)',
      );
    return this.service.confirmOpeningImport(
      { buffer: file.buffer, name: file.originalname },
      { ...dto, previewHash: dto.previewHash },
      actorOf(user, req),
    );
  }

  @ApiOperation({ summary: 'Registrar un saldo inicial valorizado (borrador)' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('openings')
  createOpening(
    @Body() dto: CreateOpeningDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.createOpening(dto, actorOf(user, req));
  }

  @ApiOperation({
    summary:
      'Confirmar un saldo inicial valorizado (con o sin asiento según reconocimiento)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('openings/:id/confirm')
  confirmOpening(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.confirmOpening(id, actorOf(user, req));
  }

  @ApiOperation({ summary: 'Solicitudes de ajuste de inventario' })
  @Roles(RoleName.ADMIN, RoleName.ACCOUNTANT, RoleName.WAREHOUSE)
  @Get('adjustments')
  adjustments(
    @Query('status') status: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.listAdjustments(user.role, status);
  }

  @ApiOperation({ summary: 'Solicitar un ajuste de inventario (almacén)' })
  @Roles(RoleName.ADMIN, RoleName.ACCOUNTANT, RoleName.WAREHOUSE)
  @Post('adjustments')
  requestAdjustment(
    @Body() dto: RequestAdjustmentDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.requestAdjustment(dto, actorOf(user, req));
  }

  @ApiOperation({
    summary:
      'Aprobar un ajuste de inventario (mueve stock, valoriza y contabiliza)',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('adjustments/:id/approve')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.approveAdjustment(id, actorOf(user, req));
  }

  @ApiOperation({ summary: 'Rechazar un ajuste de inventario' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('adjustments/:id/reject')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: NoteDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.rejectAdjustment(id, dto.note, actorOf(user, req));
  }
}
