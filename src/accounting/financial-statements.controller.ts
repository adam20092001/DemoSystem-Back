import { Controller, Get, Header, Query, StreamableFile } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import {
  XLSX_CONTENT_TYPE,
  excelFileResponse,
} from '../common/excel/excel-file-response';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { COOKIE_AUTH_NAME } from '../config/swagger';
import { ACCOUNTING_READ_ROLES } from './accounting-roles';
import {
  BalanceSheetQueryDto,
  IncomeStatementQueryDto,
  PeriodStatementQueryDto,
} from './dto/financial-statements-query.dto';
import { FinancialStatementsService } from './financial-statements.service';

@ApiTags('Accounting Financial Statements')
@ApiCookieAuth(COOKIE_AUTH_NAME)
@Controller('accounting/reports')
export class FinancialStatementsController {
  constructor(private readonly service: FinancialStatementsService) {}

  @ApiOperation({
    summary: 'Estado de situación financiera',
    description:
      'Informe de gestión (no certificado, sin validez tributaria). Antes del cierre anual la utilidad del ejercicio se presenta como línea calculada; después del cierre vale 0 porque ya está en resultados acumulados. `status=INCOMPLETE` lista las cuentas sin clasificar.',
  })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('balance-sheet')
  balanceSheet(
    @Query() q: BalanceSheetQueryDto,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.balanceSheet(q, u.role);
  }

  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('balance-sheet/export.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  async balanceSheetXlsx(
    @Query() q: BalanceSheetQueryDto,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<StreamableFile> {
    return excelFileResponse(
      await this.service.exportBalanceSheetXlsx(q, u.role),
      'estado-situacion-financiera',
    );
  }

  @ApiOperation({
    summary: 'Estado de resultados (por función) con comparativo opcional',
  })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('income-statement')
  incomeStatement(
    @Query() q: IncomeStatementQueryDto,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.incomeStatement(q, u.role);
  }

  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('income-statement/export.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  async incomeStatementXlsx(
    @Query() q: IncomeStatementQueryDto,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<StreamableFile> {
    return excelFileResponse(
      await this.service.exportIncomeStatementXlsx(q, u.role),
      'estado-resultados',
    );
  }

  @ApiOperation({
    summary: 'Estado de flujo de efectivo',
    description:
      'Atribución por asiento: solo los asientos con línea de efectivo generan flujo (una compra financiada con deuda no aparece). Contrapartidas sin categoría o intereses sin configurar dejan el estado INCOMPLETE.',
  })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('cash-flow')
  cashFlow(
    @Query() q: PeriodStatementQueryDto,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.cashFlow(q, u.role);
  }

  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('cash-flow/export.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  async cashFlowXlsx(
    @Query() q: PeriodStatementQueryDto,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<StreamableFile> {
    return excelFileResponse(
      await this.service.exportCashFlowXlsx(q, u.role),
      'estado-flujo-efectivo',
    );
  }

  @ApiOperation({ summary: 'Estado de cambios en el patrimonio' })
  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('equity-changes')
  equityChanges(
    @Query() q: PeriodStatementQueryDto,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<unknown> {
    return this.service.equityChanges(q, u.role);
  }

  @Roles(...ACCOUNTING_READ_ROLES)
  @Get('equity-changes/export.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  async equityChangesXlsx(
    @Query() q: PeriodStatementQueryDto,
    @CurrentUser() u: AuthenticatedUser,
  ): Promise<StreamableFile> {
    return excelFileResponse(
      await this.service.exportEquityChangesXlsx(q, u.role),
      'estado-cambios-patrimonio',
    );
  }
}
