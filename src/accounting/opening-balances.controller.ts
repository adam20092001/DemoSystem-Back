import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
  ApiCookieAuth,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { XLSX_CONTENT_TYPE } from '../common/excel/excel-file-response';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import { ACCOUNTING_IMPORT_MAX_BYTES } from './accounting-import.utils';
import {
  ACCOUNTING_MANAGE_ROLES,
  ACCOUNTING_READ_ROLES,
} from './accounting-roles';
import { OpeningBalancesService } from './opening-balances.service';

class PreviewOpeningDto {
  @ApiProperty({
    example: '2026-07-01',
    description:
      'Primer día del libro. El asiento de apertura lleva el día anterior.',
  })
  @IsString()
  @IsNotEmpty()
  ledgerStartDate!: string;

  @ApiPropertyOptional({
    description:
      'Declara arranque a mitad de año: admite cuentas de resultado acumuladas.',
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  declarePartialYear?: boolean;
}

class ConfirmOpeningDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  batchId!: string;
}

class RevertOpeningDto {
  @ApiProperty({ maxLength: 300 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}

@ApiTags('Accounting Opening Balances')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('accounting/opening-balances')
export class OpeningBalancesController {
  constructor(private readonly service: OpeningBalancesService) {}

  @ApiOperation({ summary: 'Estado del asiento de apertura vigente' })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get()
  status(@CurrentUser() actor: AuthenticatedUser): Promise<unknown> {
    return this.service.getStatus(actor.role);
  }

  @ApiOperation({ summary: 'Plantilla Excel de saldos iniciales' })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Get('template')
  async template(): Promise<StreamableFile> {
    const buffer = await this.service.buildTemplate();
    return new StreamableFile(buffer, {
      type: XLSX_CONTENT_TYPE,
      disposition: 'attachment; filename="plantilla-saldos-iniciales.xlsx"',
      length: buffer.length,
    });
  }

  @ApiOperation({
    summary: 'Vista previa de saldos iniciales (no escribe asientos)',
    description:
      'multipart/form-data con `file` (.xlsx, máx. 2 MB / 5000 filas), `ledgerStartDate` y `declarePartialYear`. Devuelve filas validadas y errores por fila; si es válido crea un lote vigente 30 minutos.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        ledgerStartDate: { type: 'string' },
        declarePartialYear: { type: 'boolean' },
      },
    },
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: ACCOUNTING_IMPORT_MAX_BYTES, files: 1, fields: 5 },
    }),
  )
  preview(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: PreviewOpeningDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<unknown> {
    if (file === undefined) {
      throw new BadRequestException('Falta el archivo (campo `file`)');
    }
    return this.service.preview({
      file: file.buffer,
      ledgerStartDate: dto.ledgerStartDate,
      declarePartialYear: dto.declarePartialYear === true,
      requesterRole: actor.role,
      actorUserId: actor.id,
    });
  }

  @ApiOperation({
    summary: 'Contabilizar el asiento de apertura del lote validado',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  confirm(
    @Body() dto: ConfirmOpeningDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.service.confirm({
      batchId: dto.batchId,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }

  @ApiOperation({
    summary: 'Revertir la apertura (solo antes del primer cierre, con motivo)',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post('revert')
  @HttpCode(HttpStatus.OK)
  revert(
    @Body() dto: RevertOpeningDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.service.revert({
      reason: dto.reason,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }
}
