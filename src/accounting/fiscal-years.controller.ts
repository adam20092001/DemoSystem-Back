import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { RoleName } from '@prisma/client';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import {
  ACCOUNTING_MANAGE_ROLES,
  ACCOUNTING_READ_ROLES,
} from './accounting-roles';
import {
  CloseFiscalYearDto,
  CreateFiscalYearDto,
  ReopenFiscalYearDto,
} from './dto/fiscal-year.dto';
import { FiscalYearsService } from './fiscal-years.service';

@ApiTags('Accounting Fiscal Years')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@ApiUnauthorizedResponse({ description: 'Sin cookie de sesión válida.' })
@ApiForbiddenResponse({ description: 'Rol sin permiso para este endpoint.' })
@Controller('accounting/fiscal-years')
export class FiscalYearsController {
  constructor(private readonly service: FiscalYearsService) {}

  @ApiOperation({ summary: 'Listar ejercicios contables' })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get()
  list(@CurrentUser() actor: AuthenticatedUser): Promise<unknown> {
    return this.service.list(actor.role);
  }

  @ApiOperation({
    summary:
      'Abrir el ejercicio de un año con sus 12 periodos (ADMIN/ACCOUNTANT)',
    description:
      'Libro continuo: no genera asientos de arrastre; informa si el saldo inicial calculado cuadra con el cierre previo.',
  })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post()
  create(
    @Body() dto: CreateFiscalYearDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.service.create({
      year: dto.year,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }

  @ApiOperation({
    summary: 'Detalle de un ejercicio (periodos y ciclos de cierre)',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get(':id')
  detail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.findById(id, actor.role);
  }

  @ApiOperation({
    summary: 'Lista de verificación del cierre anual (informativa)',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get(':id/close-checklist')
  checklist(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.getCloseChecklist(id, actor.role);
  }

  @ApiOperation({
    summary: 'Vista previa del resultado del ejercicio (sin asientos)',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get(':id/result-preview')
  resultPreview(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.previewResult(id, actor.role);
  }

  @ApiOperation({
    summary: 'Cerrar el ejercicio (ADMIN/ACCOUNTANT)',
    description:
      'Atómico: asientos CLOSING_RESULT y CLOSING_TRANSFER, cierre de diciembre y del ejercicio.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @Roles(...ACCOUNTING_MANAGE_ROLES)
  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CloseFiscalYearDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.service.close({
      fiscalYearId: id,
      acknowledgeWarnings: dto.acknowledgeWarnings,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }

  @ApiOperation({
    summary: 'Reabrir el último ejercicio cerrado (solo ADMIN, con motivo)',
    description:
      'Atómico: reabre ejercicio y diciembre y revierte los asientos de cierre en la fecha contable del original.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @Roles(RoleName.ADMIN)
  @Post(':id/reopen')
  @HttpCode(HttpStatus.OK)
  reopen(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReopenFiscalYearDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ): Promise<unknown> {
    return this.service.reopen({
      fiscalYearId: id,
      reason: dto.reason,
      requesterRole: actor.role,
      actorUserId: actor.id,
      ipAddress: request.ip ?? null,
    });
  }
}
