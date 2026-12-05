import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import { R7_PURCHASING_READ, R7_PURCHASING_WRITE } from './common';
import { IsDecimalString } from './decimal.validator';
import { PurchaseReturnsService } from './purchase-returns.service';
import type { Actor } from './valuation-admin.service';

class ReturnLineDto {
  @IsUUID() purchaseReceiptLineId!: string;
  @IsDecimalString() quantity!: string;
  @IsOptional() @IsUUID() locationId?: string;
}
class CreateReturnDto {
  @IsUUID() purchaseReceiptId!: string;
  @IsString() @MaxLength(300) reason!: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ReturnLineDto)
  lines!: ReturnLineDto[];
}
class ReasonDto {
  @IsString() @MaxLength(200) reason!: string;
}
class SettleDto {
  @IsDecimalString() amount!: string;
  @IsOptional() @IsString() @MaxLength(200) reason?: string;
}

function actorOf(user: AuthenticatedUser, req: Request): Actor {
  return { id: user.id, role: user.role, ip: req.ip ?? null };
}

@ApiTags('Purchase returns (R7)')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('purchase-returns')
export class PurchaseReturnsController {
  constructor(private readonly service: PurchaseReturnsService) {}

  @ApiOperation({ summary: 'Devoluciones físicas a proveedores' })
  @Roles(...R7_PURCHASING_READ)
  @Get()
  list(@CurrentUser() u: AuthenticatedUser): Promise<unknown> {
    return this.service.list(u.role);
  }

  @ApiOperation({
    summary: 'Líneas de una recepción con cantidad disponible para devolver',
  })
  @Roles(...R7_PURCHASING_READ)
  @Get('receipts/:receiptId/lines')
  lines(
    @Param('receiptId', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.returnableLines(id, u.role);
  }

  @ApiOperation({
    summary:
      'Registrar la devolución física (retira stock, valoriza y asienta; no ajusta deuda ni IGV)',
  })
  @Roles(...R7_PURCHASING_WRITE)
  @Post()
  create(
    @Body() dto: CreateReturnDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.create({ ...dto, idempotencyKey: key }, actorOf(u, r));
  }

  @ApiOperation({
    summary:
      'Anular una devolución (reingresa stock y costo; sin regularizaciones vigentes)',
  })
  @Roles(...R7_PURCHASING_WRITE)
  @Post(':id/cancel')
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.cancel(id, dto.reason, actorOf(u, r));
  }

  @ApiOperation({
    summary:
      'Regularización financiera con el proveedor (reduce la obligación; IGV bajo criterio del usuario)',
  })
  @Roles(...R7_PURCHASING_WRITE)
  @Post(':id/settle')
  settle(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SettleDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.settle(id, dto, actorOf(u, r));
  }

  @ApiOperation({ summary: 'Anular una regularización financiera' })
  @Roles(...R7_PURCHASING_WRITE)
  @Post('settlements/:paymentId/cancel')
  cancelSettlement(
    @Param('paymentId', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() u: AuthenticatedUser,
    @Req() r: Request,
  ): Promise<unknown> {
    return this.service.cancelSettlement(id, dto.reason, actorOf(u, r));
  }
}
