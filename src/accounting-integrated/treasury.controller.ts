import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AccountCashFlowCategory,
  FinancialAccountType,
  OpeningRecognition,
  RoleName,
  TreasurySourceKind,
  TreasuryTransactionType,
} from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import { parseBankStatement } from './bank-statement.parser';
import { R7_ACCOUNTING_READ, R7_ACCOUNTING_WRITE } from './common';
import { IsDecimalString } from './decimal.validator';
import { TreasuryService } from './treasury.service';
import type { Actor } from './valuation-admin.service';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

class CreateAccountDto {
  @IsString() @MaxLength(30) code!: string;
  @IsString() @MaxLength(120) name!: string;
  @IsEnum(FinancialAccountType) type!: FinancialAccountType;
  @Matches(/^[A-Za-z]{3}$/) currencyCode!: string;
  @IsUUID() accountId!: string;
  @IsOptional() @IsUUID() custodianUserId?: string;
  @IsOptional() @IsBoolean() receivesCollections?: boolean;
  @IsOptional() @IsBoolean() allowOverdraft?: boolean;
  @IsOptional() @IsString() @MaxLength(80) bankName?: string;
  @IsOptional() @IsString() @MaxLength(40) accountNumber?: string;
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsEnum(AccountCashFlowCategory)
  cashFlowCategory?: AccountCashFlowCategory | null;
}
class UpdateAccountDto {
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
  @IsOptional() @IsBoolean() receivesCollections?: boolean;
  @IsOptional() @IsBoolean() allowOverdraft?: boolean;
  @IsOptional() @IsString() @MaxLength(80) bankName?: string;
  @IsOptional() @IsString() @MaxLength(40) accountNumber?: string;
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsEnum(AccountCashFlowCategory)
  cashFlowCategory?: AccountCashFlowCategory | null;
}
class TransactionDto {
  @IsEnum(TreasuryTransactionType) type!: TreasuryTransactionType;
  @IsUUID() financialAccountId!: string;
  @IsOptional() @IsUUID() counterAccountId?: string;
  @IsDecimalString() amount!: string;
  @IsOptional() @IsDecimalString() counterAmount?: string;
  @IsOptional() @IsDecimalString() exchangeRate?: string;
  @Matches(DATE) transactionDate!: string;
  @IsString() @MaxLength(200) description!: string;
  @IsOptional() @IsString() @MaxLength(100) reference?: string;
  @IsOptional() @IsEnum(OpeningRecognition) recognition?: OpeningRecognition;
  @IsOptional() @IsUUID() counterpartAccountId?: string;
}
class ReasonDto {
  @IsString() @MaxLength(200) reason!: string;
}
class MatchDto {
  @IsEnum(TreasurySourceKind) sourceKind!: TreasurySourceKind;
  @IsUUID() sourceId!: string;
  @IsOptional() @IsDecimalString() amount?: string;
}
class ImportOptsDto {
  @IsOptional() @IsDecimalString() openingBalance?: string;
  @IsOptional() @Matches(/^-?\d+(\.\d{1,2})?$/) closingBalance?: string;
}

function actorOf(user: AuthenticatedUser, req: Request): Actor {
  return { id: user.id, role: user.role, ip: req.ip ?? null };
}

const TREASURY_READ = [...R7_ACCOUNTING_READ, RoleName.SELLER];

@ApiTags('Treasury (R7)')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('treasury')
export class TreasuryController {
  constructor(private readonly service: TreasuryService) {}

  @ApiOperation({
    summary: 'Cuentas financieras con saldo (el vendedor ve solo su fondo)',
  })
  @Roles(...TREASURY_READ)
  @Get('accounts')
  accounts(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.listAccounts(user.role, user);
  }

  @ApiOperation({ summary: 'Crear una cuenta financiera' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('accounts')
  create(
    @Body() dto: CreateAccountDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.createAccount(dto, actorOf(user, req));
  }

  @ApiOperation({ summary: 'Modificar o desactivar una cuenta financiera' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Patch('accounts/:id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAccountDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.updateAccount(id, dto, actorOf(user, req));
  }

  @ApiOperation({ summary: 'Libro unificado de tesorería' })
  @Roles(...TREASURY_READ)
  @Get('ledger')
  ledger(
    @Query('accountId') accountId: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('userId') userId: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.ledger(
      { accountId, from, to, userId },
      user.role,
      user,
    );
  }

  @ApiOperation({ summary: 'Estado de cuenta de una cuenta financiera' })
  @Roles(...TREASURY_READ)
  @Get('accounts/:id/statement')
  statement(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.statement(id, { from, to }, user.role, user);
  }

  @ApiOperation({
    summary: 'Fondos de vendedores: cobrado, rendido y pendiente',
  })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('seller-funds')
  sellerFunds(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.sellerFunds(user.role);
  }

  @ApiOperation({ summary: 'Movimientos propios de tesorería' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('transactions')
  transactions(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.listTransactions(user.role);
  }

  @ApiOperation({
    summary:
      'Registrar saldo inicial, transferencia, comisión, interés, otro ingreso/egreso o rendición',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('transactions')
  createTransaction(
    @Body() dto: TransactionDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.createTransaction(
      { ...dto, idempotencyKey: key },
      actorOf(user, req),
    );
  }

  @ApiOperation({ summary: 'Anular un movimiento de tesorería' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('transactions/:id/cancel')
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.cancelTransaction(id, dto.reason, actorOf(user, req));
  }

  // ---- extractos
  @ApiOperation({
    summary:
      'Vista previa de un extracto (CSV/XLSX): valida y detecta duplicados',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('accounts/:id/statements/preview')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    }),
  )
  async previewStatement(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    if (file === undefined)
      throw new BadRequestException('Falta el archivo (campo `file`)');
    const rows = await parseBankStatement(file.buffer, file.originalname);
    return this.service.previewStatement(id, rows, user.role);
  }

  @ApiOperation({ summary: 'Importar un extracto bancario (CSV/XLSX)' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('accounts/:id/statements')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    }),
  )
  async importStatement(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: ImportOptsDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    if (file === undefined)
      throw new BadRequestException('Falta el archivo (campo `file`)');
    const rows = await parseBankStatement(file.buffer, file.originalname);
    return this.service.importStatement(
      id,
      {
        fileName: file.originalname,
        rows,
        openingBalance: dto.openingBalance,
        closingBalance: dto.closingBalance,
      },
      actorOf(user, req),
    );
  }

  @ApiOperation({ summary: 'Extractos importados de una cuenta' })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('accounts/:id/statements')
  statements(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.listStatements(id, user.role);
  }

  @ApiOperation({
    summary: 'Líneas de un extracto con su estado de conciliación',
  })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('statements/:statementId/lines')
  lines(
    @Param('statementId', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.statementLines(id, user.role);
  }

  @ApiOperation({
    summary:
      'Sugerencias de conciliación para una línea (nunca se confirman solas)',
  })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('lines/:lineId/suggestions')
  suggestions(
    @Param('lineId', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.suggestions(id, user.role);
  }

  @ApiOperation({
    summary: 'Conciliar una línea del extracto con un movimiento del libro',
  })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('lines/:lineId/matches')
  match(
    @Param('lineId', ParseUUIDPipe) id: string,
    @Body() dto: MatchDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.match(id, dto, actorOf(user, req));
  }

  @ApiOperation({ summary: 'Deshacer una conciliación' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Delete('matches/:matchId')
  unmatch(
    @Param('matchId', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.unmatch(id, actorOf(user, req));
  }

  @ApiOperation({ summary: 'Ignorar una línea del extracto con motivo' })
  @Roles(...R7_ACCOUNTING_WRITE)
  @Post('lines/:lineId/ignore')
  ignore(
    @Param('lineId', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<unknown> {
    return this.service.ignoreLine(id, dto.reason, actorOf(user, req));
  }

  @ApiOperation({
    summary: 'Conciliación bancaria de una cuenta (libro vs. extracto)',
  })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('accounts/:id/bank-reconciliation')
  bankReconciliation(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.bankReconciliation(id, user.role);
  }

  @ApiOperation({
    summary: 'Conciliación de tesorería con contabilidad (auxiliar vs. mayor)',
  })
  @Roles(...R7_ACCOUNTING_READ)
  @Get('reconciliation')
  reconciliation(@CurrentUser() user: AuthenticatedUser): Promise<unknown> {
    return this.service.ledgerReconciliation(user.role);
  }
}
