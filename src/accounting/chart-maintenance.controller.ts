import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiConsumes,
  ApiCookieAuth,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { XLSX_CONTENT_TYPE } from '../common/excel/excel-file-response';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import { ChartCatalogService } from './chart-catalog.service';
import { ChartMaintenanceService } from './chart-maintenance.service';
import type { ImportMode } from './chart-maintenance.service';
import { AccountOrigin } from '@prisma/client';
import { ACCOUNTING_IMPORT_MAX_BYTES } from './accounting-import.utils';
import {
  ACCOUNTING_MANAGE_ROLES,
  ACCOUNTING_READ_ROLES,
} from './accounting-roles';

class InstallCatalogDto {
  @ApiProperty({
    description:
      'previewHash devuelto por la vista previa; si el estado cambió, 409.',
  })
  @IsString()
  @IsNotEmpty()
  previewHash!: string;
}

class LegacyMappingDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  accountId!: string;

  @ApiProperty({
    maxLength: 20,
    description: 'Código destino (el que define el contador).',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  targetCode!: string;
}

class LegacyPreviewDto {
  @ApiProperty({ type: [LegacyMappingDto] })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => LegacyMappingDto)
  mappings!: LegacyMappingDto[];
}

class LegacyApplyDto extends LegacyPreviewDto {
  @ApiProperty({ maxLength: 300 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}

class ImportPreviewDto {
  @ApiPropertyOptional({
    enum: ['CREATE_ONLY', 'UPDATE_NON_HISTORICAL'],
    default: 'CREATE_ONLY',
  })
  @IsOptional()
  @IsIn(['CREATE_ONLY', 'UPDATE_NON_HISTORICAL'])
  mode?: ImportMode;
}

class BulkFilterDto {
  @ApiPropertyOptional({
    enum: AccountOrigin,
    description: 'Por ejemplo PCGE_STANDARD para las cuentas del catálogo.',
  })
  @IsOptional()
  @IsEnum(AccountOrigin)
  origin?: AccountOrigin;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  catalogVersion?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2000)
  @IsUUID('4', { each: true })
  accountIds?: string[];
}

class BulkConfirmDto extends BulkFilterDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  previewHash!: string;

  @ApiProperty({ maxLength: 300 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}

class ConfirmImportDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  batchId!: string;
}

/**
 * Se registra ANTES de ChartOfAccountsController en el módulo para que
 * `GET /chart-of-accounts/catalogs` no sea capturado por `GET :id`.
 */
@ApiTags('Chart of Accounts Maintenance')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('chart-of-accounts')
export class ChartMaintenanceController {
  constructor(
    private readonly catalogs: ChartCatalogService,
    private readonly maintenance: ChartMaintenanceService,
  ) {}

  @ApiOperation({
    summary:
      'Catálogos de plan de cuentas disponibles (versionados, con checksum y procedencia)',
  })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('catalogs')
  listCatalogs(@CurrentUser() actor: AuthenticatedUser): Promise<unknown> {
    return this.catalogs.list(actor.role);
  }

  @ApiOperation({
    summary: 'Vista previa de instalación de un catálogo (no escribe)',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('catalogs/:version/preview')
  @HttpCode(HttpStatus.OK)
  previewCatalog(
    @Param('version') version: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<unknown> {
    return this.catalogs.preview(version, actor.role);
  }

  @ApiOperation({
    summary:
      'Instalar un catálogo (nunca sobrescribe; hojas postables nacen inactivas)',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('catalogs/:version/install')
  @HttpCode(HttpStatus.OK)
  installCatalog(
    @Param('version') version: string,
    @Body() dto: InstallCatalogDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.catalogs.install({
      version,
      previewHash: dto.previewHash,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }

  @ApiOperation({
    summary: 'Vista previa de adecuación de códigos legados (mapeo explícito)',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('legacy-codes/preview')
  @HttpCode(HttpStatus.OK)
  previewLegacy(
    @Body() dto: LegacyPreviewDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<unknown> {
    return this.maintenance.previewLegacyCodes(dto.mappings, actor.role);
  }

  @ApiOperation({
    summary: 'Aplicar la adecuación de códigos legados',
    description:
      'Conserva accountId e historial; guarda legacyCode y un registro de cambio de código.',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('legacy-codes/apply')
  @HttpCode(HttpStatus.OK)
  applyLegacy(
    @Body() dto: LegacyApplyDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.maintenance.applyLegacyCodes({
      mappings: dto.mappings,
      reason: dto.reason,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }

  @ApiOperation({
    summary: 'Plantilla Excel de importación del plan de cuentas',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Get('import/template')
  async importTemplate(): Promise<StreamableFile> {
    const buffer = await this.maintenance.buildTemplate();
    return new StreamableFile(buffer, {
      type: XLSX_CONTENT_TYPE,
      disposition: 'attachment; filename="plantilla-plan-de-cuentas.xlsx"',
      length: buffer.length,
    });
  }

  @ApiOperation({
    summary:
      'Vista previa de importación del plan de cuentas (no escribe cuentas)',
    description:
      'multipart/form-data con `file` (.xlsx, máx. 2 MB / 5000 filas) y `mode` (CREATE_ONLY por defecto | UPDATE_NON_HISTORICAL). Devuelve filas, acciones y errores por fila; si es válido crea un lote vigente 30 minutos.',
  })
  @ApiConsumes('multipart/form-data')
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('import/preview')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: ACCOUNTING_IMPORT_MAX_BYTES, files: 1, fields: 3 },
    }),
  )
  previewImport(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: ImportPreviewDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<unknown> {
    if (file === undefined) {
      throw new BadRequestException('Falta el archivo (campo `file`)');
    }
    return this.maintenance.previewImport({
      file: file.buffer,
      mode: dto.mode ?? 'CREATE_ONLY',
      requesterRole: actor.role,
      actorUserId: actor.id,
    });
  }

  @ApiOperation({
    summary: 'Confirmar la importación del lote validado (todo o nada)',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('import/confirm')
  @HttpCode(HttpStatus.OK)
  confirmImport(
    @Body() dto: ConfirmImportDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.maintenance.confirmImport({
      batchId: dto.batchId,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }

  @ApiOperation({
    summary: 'Vista previa de desactivación masiva (no escribe)',
    description:
      'Elegibles vs bloqueadas: se protegen cuentas con movimientos o borradores, claves del motor, destinos de reclasificación y jerarquías con hijas activas fuera de la selección.',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('bulk-deactivate/preview')
  @HttpCode(HttpStatus.OK)
  previewBulk(
    @Body() dto: BulkFilterDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<unknown> {
    return this.maintenance.previewBulkDeactivate(dto, actor.role);
  }

  @ApiOperation({
    summary:
      'Confirmar la desactivación masiva (motivo obligatorio; 409 si el plan cambió)',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('bulk-deactivate/confirm')
  @HttpCode(HttpStatus.OK)
  confirmBulk(
    @Body() dto: BulkConfirmDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.maintenance.confirmBulkDeactivate({
      filter: {
        origin: dto.origin,
        catalogVersion: dto.catalogVersion,
        accountIds: dto.accountIds,
      },
      previewHash: dto.previewHash,
      reason: dto.reason,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }
}
