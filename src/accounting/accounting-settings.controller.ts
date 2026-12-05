import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { CashFlowInterestClassification } from '@prisma/client';
import {
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import { AccountingSettingsService } from './accounting-settings.service';
import {
  ACCOUNTING_MANAGE_ROLES,
  ACCOUNTING_READ_ROLES,
} from './accounting-roles';
import type { FlowCategory } from './accounting-settings.service';

class UpdateSettingsDto {
  @ApiPropertyOptional({ enum: CashFlowInterestClassification, nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsEnum(CashFlowInterestClassification)
  cashFlowInterestPaid?: CashFlowInterestClassification | null;

  @ApiPropertyOptional({ enum: CashFlowInterestClassification, nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsEnum(CashFlowInterestClassification)
  cashFlowInterestReceived?: CashFlowInterestClassification | null;
}

class ClassifyEntryDto {
  @ApiProperty({ enum: ['OPERATING', 'INVESTING', 'FINANCING'] })
  @IsIn(['OPERATING', 'INVESTING', 'FINANCING'])
  category!: FlowCategory;

  @ApiProperty({ maxLength: 300 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}

@ApiTags('Accounting Settings')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('accounting')
export class AccountingSettingsController {
  constructor(private readonly service: AccountingSettingsService) {}

  @ApiOperation({
    summary:
      'Parámetros contables (clasificación de intereses del flujo de efectivo)',
  })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('settings')
  get(@CurrentUser() actor: AuthenticatedUser): Promise<unknown> {
    return this.service.get(actor.role);
  }

  @ApiOperation({
    summary:
      'Actualizar parámetros contables (sin valores por defecto; null los limpia)',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Patch('settings')
  update(
    @Body() dto: UpdateSettingsDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.service.update({
      cashFlowInterestPaid: dto.cashFlowInterestPaid,
      cashFlowInterestReceived: dto.cashFlowInterestReceived,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }

  @ApiOperation({
    summary: 'Clasificar explícitamente el flujo de efectivo de un asiento',
    description:
      'Solo asientos de periodos abiertos. Se usa cuando la clasificación por cuenta es insuficiente.',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Put('cash-flow-classifications/:entryId')
  classify(
    @Param('entryId', ParseUUIDPipe) entryId: string,
    @Body() dto: ClassifyEntryDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.service.classifyEntry({
      entryId,
      category: dto.category,
      reason: dto.reason,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }

  @ApiOperation({
    summary: 'Retirar la clasificación explícita de flujo de un asiento',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Delete('cash-flow-classifications/:entryId')
  clearClassification(
    @Param('entryId', ParseUUIDPipe) entryId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.service.clearEntryClassification({
      entryId,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }
}
