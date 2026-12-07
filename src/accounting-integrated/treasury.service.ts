import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountCashFlowCategory,
  AccountingSourceType,
  AccountingSystemKey,
  FinancialAccountType,
  OpeningRecognition,
  Prisma,
  RoleName,
  TreasurySourceKind,
  TreasuryTransactionType,
} from '@prisma/client';
import { createHash } from 'node:crypto';
import { AccountingEngine } from '../accounting/accounting.engine';
import { AccountingMappingMissingException } from '../accounting/accounting-errors';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { isValidDateOnly } from '../common/date/business-date';
import { PrismaService } from '../database/prisma.service';
import {
  assertRole,
  businessConflict,
  dec,
  nextDocumentNumber,
  R7_ACCOUNTING_READ,
  R7_ACCOUNTING_WRITE,
  round2,
  todayLima,
  ZERO,
} from './common';
import { BankRow } from './bank-statement.parser';
import { TREASURY_LEDGER_SQL } from './treasury.sql';
import type { Actor } from './valuation-admin.service';

export interface LedgerRow {
  kind: string;
  source_id: string;
  fa_id: string;
  day: Date;
  amount: Prisma.Decimal;
  base: Prisma.Decimal;
  description: string;
  reference: string | null;
  user_id: string;
  is_reversal: boolean;
}

const INFLOW_TYPES: TreasuryTransactionType[] = [
  'OPENING_BALANCE',
  'BANK_INTEREST_INCOME',
  'OTHER_INCOME',
];

/**
 * R7 (E, D-06, D-13, D-15): tesorería integrada. Cuentas financieras (banco, caja, caja chica, fondo
 * de vendedor), libro unificado (vista sobre cobros/pagos existentes), movimientos propios
 * (saldos iniciales, transferencias, comisiones, intereses, rendiciones), extractos y conciliación
 * bancaria manual asistida. Nunca duplica un cobro/pago ya registrado en otro módulo.
 */
@Injectable()
export class TreasuryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingEngine,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------ cuentas
  async createAccount(
    input: {
      code: string;
      name: string;
      type: FinancialAccountType;
      currencyCode: string;
      accountId: string;
      custodianUserId?: string;
      receivesCollections?: boolean;
      allowOverdraft?: boolean;
      bankName?: string;
      accountNumber?: string;
      cashFlowCategory?: AccountCashFlowCategory | null;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'administrar cuentas financieras',
    );
    return this.prisma.$transaction(async (tx) => {
      const account = await tx.account.findUnique({
        where: { id: input.accountId },
        select: { id: true, status: true, isPostable: true, type: true },
      });
      if (account === null)
        throw new NotFoundException('La cuenta contable no existe');
      if (
        account.status !== 'ACTIVE' ||
        !account.isPostable ||
        account.type !== 'ASSET'
      )
        throw businessConflict(
          'La cuenta contable debe ser de activo, activa y de movimiento',
          'FINANCIAL_ACCOUNT_LEDGER_INVALID',
        );
      const used = await tx.financialAccount.findUnique({
        where: { accountId: input.accountId },
      });
      if (used !== null)
        throw businessConflict(
          'La cuenta contable ya está asociada a otra cuenta financiera',
          'FINANCIAL_ACCOUNT_LEDGER_IN_USE',
        );
      const company = await tx.companySettings.findFirstOrThrow({
        select: { currencyCode: true },
      });
      const currency = input.currencyCode.toUpperCase();
      if (currency !== company.currencyCode && currency !== 'USD')
        throw new BadRequestException(
          'Solo se admiten cuentas en moneda funcional o USD',
        );
      if (input.type === 'SELLER_FUND' && !input.custodianUserId)
        throw new BadRequestException(
          'Un fondo de vendedor requiere responsable',
        );
      if (input.receivesCollections && input.type !== 'SELLER_FUND')
        throw new BadRequestException(
          'Solo un fondo de vendedor puede recibir cobros automáticos',
        );
      const row = await tx.financialAccount.create({
        data: {
          code: input.code.trim().toUpperCase(),
          name: input.name.trim(),
          type: input.type,
          currencyCode: currency,
          accountId: input.accountId,
          custodianUserId: input.custodianUserId ?? null,
          receivesCollections: input.receivesCollections ?? false,
          allowOverdraft:
            input.type === 'BANK' ? (input.allowOverdraft ?? false) : false,
          bankName: input.bankName ?? null,
          accountNumber: input.accountNumber ?? null,
          cashFlowCategory: input.cashFlowCategory ?? null,
          createdByUserId: actor.id,
        },
        select: { id: true, code: true },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'TREASURY',
        action: AuditAction.TREASURY_ACCOUNT_CREATED,
        entityType: 'FinancialAccount',
        entityId: row.id,
        description: `Cuenta financiera ${row.code} creada`,
        metadata: { documentId: row.id, number: row.code, kind: input.type },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: row.id, code: row.code };
    });
  }

  async updateAccount(
    id: string,
    input: {
      name?: string;
      status?: 'ACTIVE' | 'INACTIVE';
      receivesCollections?: boolean;
      allowOverdraft?: boolean;
      bankName?: string;
      accountNumber?: string;
      cashFlowCategory?: AccountCashFlowCategory | null;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'administrar cuentas financieras',
    );
    const current = await this.prisma.financialAccount.findUnique({
      where: { id },
    });
    if (current === null)
      throw new NotFoundException('Cuenta financiera no encontrada');
    if (input.receivesCollections && current.type !== 'SELLER_FUND')
      throw new BadRequestException(
        'Solo un fondo de vendedor puede recibir cobros automáticos',
      );
    if (input.status === 'INACTIVE') {
      const bal = await this.balanceOf(this.prisma, id);
      if (!bal.amount.isZero())
        throw businessConflict(
          'No se puede desactivar una cuenta con saldo distinto de cero',
          'FINANCIAL_ACCOUNT_HAS_BALANCE',
        );
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.financialAccount.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.receivesCollections !== undefined
            ? { receivesCollections: input.receivesCollections }
            : {}),
          ...(input.allowOverdraft !== undefined && current.type === 'BANK'
            ? { allowOverdraft: input.allowOverdraft }
            : {}),
          ...(input.bankName !== undefined ? { bankName: input.bankName } : {}),
          ...(input.accountNumber !== undefined
            ? { accountNumber: input.accountNumber }
            : {}),
          ...(input.cashFlowCategory !== undefined
            ? { cashFlowCategory: input.cashFlowCategory }
            : {}),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'TREASURY',
        action: AuditAction.TREASURY_ACCOUNT_UPDATED,
        entityType: 'FinancialAccount',
        entityId: id,
        description: `Cuenta financiera ${current.code} modificada`,
        metadata: { documentId: id, changedFields: Object.keys(input) },
        ipAddress: actor.ip,
        client: tx,
      });
    });
    return { id };
  }

  private async balanceOf(
    client: Prisma.TransactionClient | PrismaService,
    faId: string,
    upTo?: string,
  ): Promise<{ amount: Prisma.Decimal; base: Prisma.Decimal }> {
    const rows = await client.$queryRawUnsafe<
      { amount: Prisma.Decimal | null; base: Prisma.Decimal | null }[]
    >(
      `SELECT COALESCE(SUM(amount),0) AS amount, COALESCE(SUM(base),0) AS base
       FROM (${TREASURY_LEDGER_SQL}) l WHERE fa_id = $1::uuid ${upTo ? 'AND day <= $2::date' : ''}`,
      ...(upTo ? [faId, upTo] : [faId]),
    );
    return { amount: dec(rows[0].amount ?? 0), base: dec(rows[0].base ?? 0) };
  }

  async listAccounts(
    role: RoleName,
    user: { id: string },
  ): Promise<Record<string, unknown>[]> {
    const canSeeAll = R7_ACCOUNTING_READ.includes(role);
    if (!canSeeAll && role !== RoleName.SELLER)
      throw businessConflict('Sin acceso a tesorería', 'TREASURY_FORBIDDEN');
    const rows = await this.prisma.financialAccount.findMany({
      where: canSeeAll ? {} : { custodianUserId: user.id },
      orderBy: { code: 'asc' },
      include: {
        account: { select: { code: true, name: true } },
        custodianUser: { select: { username: true } },
      },
    });
    const balances = await this.prisma.$queryRawUnsafe<
      { fa_id: string; amount: Prisma.Decimal; base: Prisma.Decimal }[]
    >(
      `SELECT fa_id, SUM(amount) AS amount, SUM(base) AS base FROM (${TREASURY_LEDGER_SQL}) l GROUP BY fa_id`,
    );
    const byId = new Map(balances.map((b) => [b.fa_id, b]));
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      type: r.type,
      currencyCode: r.currencyCode,
      status: r.status,
      ledgerAccount: `${r.account.code} · ${r.account.name}`,
      accountId: r.accountId,
      custodian: r.custodianUser?.username ?? null,
      custodianUserId: r.custodianUserId,
      receivesCollections: r.receivesCollections,
      allowOverdraft: r.allowOverdraft,
      bankName: r.bankName,
      accountNumber: canSeeAll ? r.accountNumber : null,
      cashFlowCategory: r.cashFlowCategory,
      balance: dec(byId.get(r.id)?.amount ?? 0).toFixed(2),
      balanceBase: dec(byId.get(r.id)?.base ?? 0).toFixed(2),
    }));
  }

  // ------------------------------------------------------------------ libro y estado de cuenta
  async ledger(
    query: { accountId?: string; from?: string; to?: string; userId?: string },
    role: RoleName,
    user: { id: string },
  ): Promise<Record<string, unknown>[]> {
    const seller = role === RoleName.SELLER;
    if (!R7_ACCOUNTING_READ.includes(role) && !seller)
      throw businessConflict('Sin acceso a tesorería', 'TREASURY_FORBIDDEN');
    const params: unknown[] = [];
    let where = 'WHERE 1=1';
    if (query.accountId) {
      params.push(query.accountId);
      where += ` AND l.fa_id = $${params.length}::uuid`;
    }
    if (query.from) {
      params.push(query.from);
      where += ` AND l.day >= $${params.length}::date`;
    }
    if (query.to) {
      params.push(query.to);
      where += ` AND l.day <= $${params.length}::date`;
    }
    if (seller) {
      params.push(user.id);
      where += ` AND (l.user_id = $${params.length}::uuid OR l.fa_id IN (SELECT id FROM financial_accounts WHERE custodian_user_id = $${params.length}::uuid))`;
    } else if (query.userId) {
      params.push(query.userId);
      where += ` AND l.user_id = $${params.length}::uuid`;
    }
    const rows = await this.prisma.$queryRawUnsafe<LedgerRow[]>(
      `SELECT l.*, fa.code AS fa_code, fa.name AS fa_name, u.username AS user_name
       FROM (${TREASURY_LEDGER_SQL}) l
       JOIN financial_accounts fa ON fa.id = l.fa_id
       JOIN users u ON u.id = l.user_id
       ${where} ORDER BY l.day ASC, l.kind ASC, l.source_id ASC LIMIT 2000`,
      ...params,
    );
    return (rows as unknown as Record<string, unknown>[]).map((r) => ({
      kind: r.kind,
      sourceId: r.source_id,
      accountId: r.fa_id,
      accountCode: r.fa_code,
      accountName: r.fa_name,
      date: (r.day as Date).toISOString().slice(0, 10),
      amount: dec(r.amount as Prisma.Decimal).toFixed(2),
      base: dec(r.base as Prisma.Decimal).toFixed(2),
      description: r.description,
      reference: r.reference,
      user: r.user_name,
      isReversal: r.is_reversal,
    }));
  }

  async statement(
    accountId: string,
    query: { from?: string; to?: string },
    role: RoleName,
    user: { id: string },
  ): Promise<Record<string, unknown>> {
    const acct = await this.prisma.financialAccount.findUnique({
      where: { id: accountId },
    });
    if (acct === null)
      throw new NotFoundException('Cuenta financiera no encontrada');
    if (
      !R7_ACCOUNTING_READ.includes(role) &&
      !(role === RoleName.SELLER && acct.custodianUserId === user.id)
    )
      throw businessConflict('Sin acceso a esta cuenta', 'TREASURY_FORBIDDEN');
    const from = query.from ?? '1900-01-01';
    const to = query.to ?? todayLima();
    const opening = await this.prisma.$queryRawUnsafe<
      { amount: Prisma.Decimal | null }[]
    >(
      `SELECT COALESCE(SUM(amount),0) AS amount FROM (${TREASURY_LEDGER_SQL}) l WHERE fa_id=$1::uuid AND day < $2::date`,
      accountId,
      from,
    );
    const rows = await this.ledger(
      { accountId, from, to },
      RoleName.ADMIN,
      user,
    );
    let running = dec(opening[0].amount ?? 0);
    const lines = rows.map((r) => {
      running = running.plus(dec(r.amount as string));
      return { ...r, balance: running.toFixed(2) };
    });
    return {
      account: {
        id: acct.id,
        code: acct.code,
        name: acct.name,
        currencyCode: acct.currencyCode,
      },
      from,
      to,
      openingBalance: dec(opening[0].amount ?? 0).toFixed(2),
      lines,
      closingBalance: running.toFixed(2),
    };
  }

  /** D-06: cobrado, rendido y pendiente por fondo de vendedor. */
  async sellerFunds(role: RoleName): Promise<Record<string, unknown>[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar fondos de vendedores');
    const funds = await this.prisma.financialAccount.findMany({
      where: { type: 'SELLER_FUND' },
      include: {
        custodianUser: {
          select: { username: true, firstName: true, lastName: true },
        },
      },
    });
    const rows = await this.prisma.$queryRawUnsafe<
      { fa_id: string; collected: Prisma.Decimal; remitted: Prisma.Decimal }[]
    >(
      `SELECT fa_id,
         COALESCE(SUM(CASE WHEN kind IN ('PAYMENT','CUSTOMER_ADVANCE') THEN base ELSE 0 END),0) AS collected,
         COALESCE(SUM(CASE WHEN kind = 'TREASURY_TRANSACTION' AND base < 0 THEN -base ELSE 0 END),0) AS remitted
       FROM (${TREASURY_LEDGER_SQL}) l GROUP BY fa_id`,
    );
    const byId = new Map(rows.map((r) => [r.fa_id, r]));
    return funds.map((f) => {
      const collected = dec(byId.get(f.id)?.collected ?? 0);
      const remitted = dec(byId.get(f.id)?.remitted ?? 0);
      return {
        accountId: f.id,
        code: f.code,
        seller: f.custodianUser?.username ?? null,
        collected: collected.toFixed(2),
        remitted: remitted.toFixed(2),
        pending: collected.minus(remitted).toFixed(2),
        receivesCollections: f.receivesCollections,
      };
    });
  }

  // ------------------------------------------------------------------ movimientos
  async createTransaction(
    input: {
      type: TreasuryTransactionType;
      financialAccountId: string;
      counterAccountId?: string;
      amount: string;
      counterAmount?: string;
      exchangeRate?: string;
      transactionDate: string;
      description: string;
      reference?: string;
      recognition?: OpeningRecognition;
      counterpartAccountId?: string;
      idempotencyKey?: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'registrar movimientos de tesorería',
    );
    if (!isValidDateOnly(input.transactionDate))
      throw new BadRequestException('Fecha inválida');
    if (input.transactionDate > todayLima())
      throw businessConflict(
        'La fecha no puede ser futura',
        'TREASURY_DATE_FUTURE',
      );
    const amount = dec(input.amount);
    if (amount.lessThanOrEqualTo(0))
      throw new BadRequestException('El importe debe ser positivo');
    return this.prisma.$transaction(async (tx) => {
      if (input.idempotencyKey) {
        const prior = await tx.treasuryTransaction.findUnique({
          where: {
            createdByUserId_idempotencyKey: {
              createdByUserId: actor.id,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (prior !== null)
          return { id: prior.id, number: prior.number, replay: true };
      }
      const [first, second] = await Promise.all([
        tx.financialAccount.findUnique({
          where: { id: input.financialAccountId },
        }),
        input.counterAccountId
          ? tx.financialAccount.findUnique({
              where: { id: input.counterAccountId },
            })
          : null,
      ]);
      if (first === null)
        throw new NotFoundException('Cuenta financiera no encontrada');
      if (first.status !== 'ACTIVE')
        throw businessConflict(
          'La cuenta está inactiva',
          'FINANCIAL_ACCOUNT_INACTIVE',
        );
      const company = await tx.companySettings.findFirstOrThrow({
        select: { currencyCode: true },
      });
      const rate = input.exchangeRate ? dec(input.exchangeRate) : null;
      const baseOf = (
        acct: { currencyCode: string },
        amt: Prisma.Decimal,
      ): Prisma.Decimal => {
        if (acct.currencyCode === company.currencyCode) return amt;
        if (rate === null || rate.lessThanOrEqualTo(0))
          throw new BadRequestException(
            'Indique el tipo de cambio para cuentas en moneda extranjera',
          );
        return round2(amt.mul(rate));
      };
      const isTransfer =
        input.type === 'TRANSFER' || input.type === 'SELLER_REMITTANCE';
      let counterAmount: Prisma.Decimal | null = null;
      let counterBase: Prisma.Decimal | null = null;
      if (isTransfer) {
        if (second === null)
          throw new BadRequestException('Indique la cuenta de destino');
        if (second.status !== 'ACTIVE')
          throw businessConflict(
            'La cuenta de destino está inactiva',
            'FINANCIAL_ACCOUNT_INACTIVE',
          );
        if (second.id === first.id)
          throw new BadRequestException('Origen y destino deben ser distintos');
        if (input.type === 'SELLER_REMITTANCE' && first.type !== 'SELLER_FUND')
          throw businessConflict(
            'La rendición debe salir de un fondo de vendedor',
            'REMITTANCE_SOURCE_INVALID',
          );
        counterAmount =
          first.currencyCode === second.currencyCode
            ? amount
            : dec(input.counterAmount ?? 0);
        if (counterAmount.lessThanOrEqualTo(0))
          throw new BadRequestException('Indique el importe de destino');
        counterBase = baseOf(second, counterAmount);
      } else if (input.counterAccountId) {
        throw new BadRequestException(
          'Este tipo de movimiento no admite cuenta de destino',
        );
      }
      const base = baseOf(first, amount);
      // Saldo: salidas no pueden dejar la cuenta en negativo salvo sobregiro autorizado en bancos.
      const outflow = !INFLOW_TYPES.includes(input.type);
      if (outflow && !first.allowOverdraft) {
        const bal = await this.balanceOf(tx, first.id);
        if (bal.amount.minus(amount).isNegative())
          throw businessConflict(
            'Saldo insuficiente en la cuenta financiera',
            'TREASURY_INSUFFICIENT_BALANCE',
          );
      }
      if (input.type === 'OPENING_BALANCE') {
        const existing = await tx.treasuryTransaction.count({
          where: {
            financialAccountId: first.id,
            type: 'OPENING_BALANCE',
            status: 'CONFIRMED',
          },
        });
        if (existing > 0)
          throw businessConflict(
            'La cuenta ya tiene saldo inicial',
            'TREASURY_OPENING_EXISTS',
          );
        if (!input.recognition)
          throw new BadRequestException(
            'Indique si el saldo ya fue reconocido',
          );
        if (input.recognition === 'POST_NEW' && !input.counterpartAccountId)
          throw businessConflict(
            'La contrapartida autorizada por el contador es obligatoria',
            'OPENING_COUNTERPART_REQUIRED',
          );
      }
      if (
        ['OTHER_INCOME', 'OTHER_EXPENSE'].includes(input.type) &&
        !input.counterpartAccountId
      )
        throw new BadRequestException(
          'Indique la cuenta contable de contrapartida',
        );
      const counterpartAccountId =
        input.type === 'BANK_INTEREST_INCOME'
          ? await this.interestCounterpart(tx, input.counterpartAccountId)
          : (input.counterpartAccountId ?? null);
      const number = await nextDocumentNumber(tx, 'TREASURY', 'TES');
      const row = await tx.treasuryTransaction.create({
        data: {
          number,
          type: input.type,
          transactionDate: new Date(`${input.transactionDate}T00:00:00.000Z`),
          financialAccountId: first.id,
          counterAccountId: second?.id ?? null,
          amount,
          counterAmount,
          exchangeRate: rate,
          baseAmount: base,
          counterBaseAmount: counterBase,
          recognition:
            input.type === 'OPENING_BALANCE' ? input.recognition : null,
          counterpartAccountId,
          description: input.description.trim().slice(0, 200),
          reference: input.reference ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          createdByUserId: actor.id,
        },
        select: { id: true },
      });
      const lines = await this.buildEntryLines(
        tx,
        input,
        first,
        second,
        base,
        counterBase,
      );
      if (lines !== null)
        await this.accounting.postGeneric(tx, {
          sourceType: AccountingSourceType.TREASURY,
          sourceId: row.id,
          description: `${number} ${input.description}`.slice(0, 200),
          accountingDateOnly: input.transactionDate,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          lines,
        });
      await this.audit.record({
        userId: actor.id,
        module: 'TREASURY',
        action: AuditAction.TREASURY_TRANSACTION_CREATED,
        entityType: 'TreasuryTransaction',
        entityId: row.id,
        description: `Movimiento de tesorería ${number} registrado`,
        metadata: { documentId: row.id, number, kind: input.type },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: row.id, number, replay: false };
    });
  }

  /**
   * La contrapartida de un interés ganado es siempre la cuenta asignada a la
   * clave BANK_INTEREST_INCOME: se guarda la misma que recibe el asiento.
   */
  private async interestCounterpart(
    tx: Prisma.TransactionClient,
    requested: string | undefined,
  ): Promise<string> {
    const account = await tx.account.findFirst({
      where: {
        systemKey: AccountingSystemKey.BANK_INTEREST_INCOME,
        status: 'ACTIVE',
        isPostable: true,
      },
      select: { id: true },
    });
    if (account === null)
      throw new AccountingMappingMissingException([
        AccountingSystemKey.BANK_INTEREST_INCOME,
      ]);
    if (requested !== undefined && requested !== account.id)
      throw new BadRequestException(
        'La contrapartida de un interés ganado es la cuenta asignada a BANK_INTEREST_INCOME: no envíe otra',
      );
    return account.id;
  }

  private async buildEntryLines(
    tx: Prisma.TransactionClient,
    input: {
      type: TreasuryTransactionType;
      recognition?: OpeningRecognition;
      counterpartAccountId?: string;
    },
    first: { accountId: string },
    second: { accountId: string } | null,
    base: Prisma.Decimal,
    counterBase: Prisma.Decimal | null,
  ): Promise<Parameters<AccountingEngine['postGeneric']>[1]['lines'] | null> {
    switch (input.type) {
      case 'OPENING_BALANCE': {
        if (input.recognition === 'LINK_EXISTING') {
          const exists = await tx.accountingEntryLine.findFirst({
            where: {
              accountId: first.accountId,
              debitAmount: { gt: 0 },
              entry: {
                sourceType: AccountingSourceType.OPENING,
                eventType: 'ORIGINAL',
              },
            },
            select: { id: true },
          });
          if (exists === null)
            throw businessConflict(
              'No existe un asiento de apertura con débito en la cuenta contable de esta cuenta financiera',
              'OPENING_ENTRY_NOT_FOUND',
            );
          return null;
        }
        return [
          { accountId: first.accountId, debitAmount: base, creditAmount: ZERO },
          {
            accountId: input.counterpartAccountId,
            debitAmount: ZERO,
            creditAmount: base,
          },
        ];
      }
      case 'BANK_FEE':
        return [
          {
            systemKey: AccountingSystemKey.BANK_FEES_EXPENSE,
            debitAmount: base,
            creditAmount: ZERO,
          },
          { accountId: first.accountId, debitAmount: ZERO, creditAmount: base },
        ];
      case 'BANK_INTEREST_INCOME':
        return [
          { accountId: first.accountId, debitAmount: base, creditAmount: ZERO },
          {
            systemKey: AccountingSystemKey.BANK_INTEREST_INCOME,
            debitAmount: ZERO,
            creditAmount: base,
          },
        ];
      case 'OTHER_INCOME':
        return [
          { accountId: first.accountId, debitAmount: base, creditAmount: ZERO },
          {
            accountId: input.counterpartAccountId,
            debitAmount: ZERO,
            creditAmount: base,
          },
        ];
      case 'OTHER_EXPENSE':
        return [
          {
            accountId: input.counterpartAccountId,
            debitAmount: base,
            creditAmount: ZERO,
          },
          { accountId: first.accountId, debitAmount: ZERO, creditAmount: base },
        ];
      default: {
        // Transferencia / rendición: la diferencia entre ambas patas es diferencia de cambio realizada.
        const to = counterBase as Prisma.Decimal;
        const diff = to.minus(base);
        const lines: Parameters<AccountingEngine['postGeneric']>[1]['lines'] = [
          {
            accountId: (second as { accountId: string }).accountId,
            debitAmount: to,
            creditAmount: ZERO,
          },
          { accountId: first.accountId, debitAmount: ZERO, creditAmount: base },
        ];
        if (diff.greaterThan(0))
          lines.push({
            systemKey: AccountingSystemKey.FX_GAIN_REALIZED,
            debitAmount: ZERO,
            creditAmount: diff,
          });
        else if (diff.isNegative())
          lines.push({
            systemKey: AccountingSystemKey.FX_LOSS_REALIZED,
            debitAmount: diff.neg(),
            creditAmount: ZERO,
          });
        // Equilibrio: Dr to = Cr base + Cr diff(gain) | Dr to + Dr loss = Cr base  → ajustar el débito.
        if (diff.greaterThan(0)) lines[0] = { ...lines[0], debitAmount: to };
        return lines;
      }
    }
  }

  async cancelTransaction(
    id: string,
    reason: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'anular movimientos de tesorería',
    );
    if (reason.trim().length < 10)
      throw businessConflict(
        'Indique el motivo (mínimo 10 caracteres)',
        'REVERSAL_REASON_REQUIRED',
      );
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        { status: string; type: string }[]
      >(Prisma.sql`
        SELECT status::text, type::text FROM treasury_transactions WHERE id = ${id}::uuid FOR UPDATE`);
      if (rows[0] === undefined)
        throw new NotFoundException('Movimiento no encontrado');
      if (rows[0].status === 'CANCELLED')
        throw businessConflict(
          'El movimiento ya fue anulado',
          'TREASURY_ALREADY_CANCELLED',
        );
      const matched = await tx.bankReconciliationMatch.count({
        where: {
          sourceKind: 'TREASURY_TRANSACTION',
          sourceId: id,
          cancelledAt: null,
        },
      });
      if (matched > 0)
        throw businessConflict(
          'El movimiento está conciliado con un extracto; desconcílielo primero',
          'TREASURY_MATCHED',
        );
      const t = await tx.treasuryTransaction.findUniqueOrThrow({
        where: { id },
      });
      const hasEntry = await tx.accountingEntry.findFirst({
        where: {
          sourceType: AccountingSourceType.TREASURY,
          sourceId: id,
          eventType: 'ORIGINAL',
        },
        select: { id: true },
      });
      if (hasEntry !== null)
        await this.accounting.reverseOriginalForSource(tx, {
          sourceType: AccountingSourceType.TREASURY,
          sourceId: id,
          sourceNumber: t.number,
          postedAt: new Date(),
          actorUserId: actor.id,
          ipAddress: actor.ip,
        });
      await tx.treasuryTransaction.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledByUserId: actor.id,
          cancellationReason: reason.trim().slice(0, 200),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'TREASURY',
        action: AuditAction.TREASURY_TRANSACTION_CANCELLED,
        entityType: 'TreasuryTransaction',
        entityId: id,
        description: `Movimiento ${t.number} anulado`,
        metadata: { documentId: id, number: t.number, reason },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id, status: 'CANCELLED' };
    });
  }

  async listTransactions(role: RoleName): Promise<Record<string, unknown>[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar movimientos de tesorería');
    const rows = await this.prisma.treasuryTransaction.findMany({
      orderBy: [{ transactionDate: 'desc' }, { createdAt: 'desc' }],
      take: 200,
      include: {
        financialAccount: { select: { code: true } },
        counterAccount: { select: { code: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      type: r.type,
      status: r.status,
      date: r.transactionDate.toISOString().slice(0, 10),
      account: r.financialAccount.code,
      counterAccount: r.counterAccount?.code ?? null,
      amount: r.amount.toFixed(2),
      counterAmount: r.counterAmount?.toFixed(2) ?? null,
      description: r.description,
      recognition: r.recognition,
    }));
  }

  // ------------------------------------------------------------------ extractos y conciliación
  private statementHash(accountId: string, rows: BankRow[]): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          accountId,
          rows: rows.map((r) => [
            r.date,
            r.description,
            r.reference ?? '',
            r.amount.toFixed(2),
          ]),
        }),
      )
      .digest('hex');
  }

  async previewStatement(
    accountId: string,
    rows: BankRow[],
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_WRITE, 'importar extractos bancarios');
    const hash = this.statementHash(accountId, rows);
    const duplicate = await this.prisma.bankStatement.findUnique({
      where: {
        financialAccountId_fileHash: {
          financialAccountId: accountId,
          fileHash: hash,
        },
      },
      select: { id: true },
    });
    const dates = rows.map((r) => r.date).sort();
    return {
      rowCount: rows.length,
      periodFrom: dates[0] ?? null,
      periodTo: dates[dates.length - 1] ?? null,
      totalIn: rows
        .filter((r) => r.amount.greaterThan(0))
        .reduce((s, r) => s.plus(r.amount), ZERO)
        .toFixed(2),
      totalOut: rows
        .filter((r) => r.amount.isNegative())
        .reduce((s, r) => s.plus(r.amount.neg()), ZERO)
        .toFixed(2),
      duplicateOf: duplicate?.id ?? null,
      sample: rows
        .slice(0, 10)
        .map((r) => ({ ...r, amount: r.amount.toFixed(2) })),
    };
  }

  async importStatement(
    accountId: string,
    input: {
      fileName: string;
      rows: BankRow[];
      openingBalance?: string;
      closingBalance?: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'importar extractos bancarios');
    if (input.rows.length === 0)
      throw new BadRequestException('El extracto no tiene filas');
    const hash = this.statementHash(accountId, input.rows);
    return this.prisma.$transaction(async (tx) => {
      const acct = await tx.financialAccount.findUnique({
        where: { id: accountId },
      });
      if (acct === null)
        throw new NotFoundException('Cuenta financiera no encontrada');
      const dup = await tx.bankStatement.findUnique({
        where: {
          financialAccountId_fileHash: {
            financialAccountId: accountId,
            fileHash: hash,
          },
        },
      });
      if (dup !== null)
        throw businessConflict(
          'Este extracto ya fue importado',
          'BANK_STATEMENT_DUPLICATE',
        );
      const dates = input.rows.map((r) => r.date).sort();
      const net = input.rows.reduce((s, r) => s.plus(r.amount), ZERO);
      const opening = dec(input.openingBalance ?? 0);
      const closing =
        input.closingBalance !== undefined
          ? dec(input.closingBalance)
          : opening.plus(net);
      if (!opening.plus(net).equals(closing))
        throw businessConflict(
          'Saldo inicial + movimientos no coincide con el saldo final del extracto',
          'BANK_STATEMENT_UNBALANCED',
        );
      const st = await tx.bankStatement.create({
        data: {
          financialAccountId: accountId,
          periodFrom: new Date(`${dates[0]}T00:00:00.000Z`),
          periodTo: new Date(`${dates[dates.length - 1]}T00:00:00.000Z`),
          openingBalance: opening,
          closingBalance: closing,
          fileName: input.fileName.slice(0, 200),
          fileHash: hash,
          createdByUserId: actor.id,
          lines: {
            create: input.rows.map((r, i) => ({
              lineNumber: i + 1,
              txDate: new Date(`${r.date}T00:00:00.000Z`),
              description: r.description.slice(0, 300),
              reference: r.reference?.slice(0, 100) ?? null,
              amount: r.amount,
            })),
          },
        },
        select: { id: true },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'TREASURY',
        action: AuditAction.BANK_STATEMENT_IMPORTED,
        entityType: 'BankStatement',
        entityId: st.id,
        description: 'Extracto bancario importado',
        metadata: { documentId: st.id, count: input.rows.length },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: st.id, lines: input.rows.length };
    });
  }

  async listStatements(
    accountId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar extractos');
    const rows = await this.prisma.bankStatement.findMany({
      where: { financialAccountId: accountId },
      orderBy: { periodTo: 'desc' },
      include: { lines: { select: { status: true } } },
    });
    return rows.map((s) => ({
      id: s.id,
      fileName: s.fileName,
      periodFrom: s.periodFrom.toISOString().slice(0, 10),
      periodTo: s.periodTo.toISOString().slice(0, 10),
      openingBalance: s.openingBalance.toFixed(2),
      closingBalance: s.closingBalance.toFixed(2),
      lines: s.lines.length,
      pending: s.lines.filter((l) => l.status === 'PENDING').length,
    }));
  }

  async statementLines(
    statementId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar extractos');
    const rows = await this.prisma.bankStatementLine.findMany({
      where: { statementId },
      orderBy: { lineNumber: 'asc' },
      include: { matches: { where: { cancelledAt: null } } },
    });
    return rows.map((l) => ({
      id: l.id,
      lineNumber: l.lineNumber,
      date: l.txDate.toISOString().slice(0, 10),
      description: l.description,
      reference: l.reference,
      amount: l.amount.toFixed(2),
      status: l.status,
      matches: l.matches.map((m) => ({
        id: m.id,
        sourceKind: m.sourceKind,
        sourceId: m.sourceId,
        amount: m.amount.toFixed(2),
      })),
    }));
  }

  /** Candidatos del libro con el mismo importe (±5 días) aún sin conciliar. */
  async suggestions(
    lineId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>[]> {
    assertRole(
      role,
      R7_ACCOUNTING_READ,
      'consultar sugerencias de conciliación',
    );
    const line = await this.prisma.bankStatementLine.findUnique({
      where: { id: lineId },
      include: { statement: { select: { financialAccountId: true } } },
    });
    if (line === null) throw new NotFoundException('Línea no encontrada');
    const rows = await this.prisma.$queryRawUnsafe<LedgerRow[]>(
      `SELECT l.* FROM (${TREASURY_LEDGER_SQL}) l
       WHERE l.fa_id = $1::uuid AND l.amount = $2::numeric AND l.day BETWEEN ($3::date - 5) AND ($3::date + 5)
         AND NOT EXISTS (SELECT 1 FROM bank_reconciliation_matches m WHERE m.source_id = l.source_id AND m.cancelled_at IS NULL)
       ORDER BY ABS(l.day - $3::date) ASC LIMIT 5`,
      line.statement.financialAccountId,
      line.amount.toFixed(2),
      line.txDate.toISOString().slice(0, 10),
    );
    return rows.map((r) => ({
      kind: r.kind,
      sourceId: r.source_id,
      date: r.day.toISOString().slice(0, 10),
      amount: dec(r.amount).toFixed(2),
      description: r.description,
      reference: r.reference,
    }));
  }

  async match(
    lineId: string,
    input: {
      sourceKind: TreasurySourceKind;
      sourceId: string;
      amount?: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'conciliar extractos');
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM bank_statement_lines WHERE id = ${lineId}::uuid FOR UPDATE`);
      if (locked[0] === undefined)
        throw new NotFoundException('Línea no encontrada');
      const line = await tx.bankStatementLine.findUniqueOrThrow({
        where: { id: lineId },
        include: {
          statement: { select: { financialAccountId: true } },
          matches: { where: { cancelledAt: null } },
        },
      });
      if (line.status === 'IGNORED')
        throw businessConflict('La línea está ignorada', 'BANK_LINE_IGNORED');
      const source = await tx.$queryRawUnsafe<LedgerRow[]>(
        `SELECT l.* FROM (${TREASURY_LEDGER_SQL}) l WHERE l.fa_id = $1::uuid AND l.source_id = $2::uuid AND l.kind = $3 AND l.is_reversal = false`,
        line.statement.financialAccountId,
        input.sourceId,
        input.sourceKind,
      );
      if (source.length === 0)
        throw businessConflict(
          'El movimiento no pertenece a la cuenta del extracto',
          'BANK_MATCH_SOURCE_INVALID',
        );
      const sourceAmount = dec(source[0].amount);
      if (sourceAmount.isNegative() !== line.amount.isNegative())
        throw businessConflict(
          'El signo del movimiento no coincide con la línea del extracto',
          'BANK_MATCH_SIGN',
        );
      const already = line.matches.reduce((s, m) => s.plus(m.amount), ZERO);
      const take =
        input.amount !== undefined
          ? dec(input.amount)
          : line.amount.abs().minus(already);
      if (
        take.lessThanOrEqualTo(0) ||
        already.plus(take).greaterThan(line.amount.abs())
      )
        throw businessConflict(
          'El importe conciliado excede la línea del extracto',
          'BANK_MATCH_EXCEEDS_LINE',
        );
      const usedBySource = await tx.bankReconciliationMatch.aggregate({
        where: {
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          cancelledAt: null,
        },
        _sum: { amount: true },
      });
      if (
        dec(usedBySource._sum.amount ?? 0)
          .plus(take)
          .greaterThan(sourceAmount.abs())
      )
        throw businessConflict(
          'El movimiento ya está conciliado por ese importe',
          'BANK_MATCH_SOURCE_EXHAUSTED',
        );
      await tx.bankReconciliationMatch.create({
        data: {
          statementLineId: lineId,
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          amount: take,
          createdByUserId: actor.id,
        },
      });
      const full = already.plus(take).equals(line.amount.abs());
      if (full)
        await tx.bankStatementLine.update({
          where: { id: lineId },
          data: { status: 'MATCHED' },
        });
      await this.audit.record({
        userId: actor.id,
        module: 'TREASURY',
        action: AuditAction.BANK_STATEMENT_MATCHED,
        entityType: 'BankStatementLine',
        entityId: lineId,
        description: 'Línea de extracto conciliada',
        metadata: {
          documentId: lineId,
          kind: input.sourceKind,
          status: full ? 'MATCHED' : 'PARTIAL',
        },
        ipAddress: actor.ip,
        client: tx,
      });
      return { lineId, status: full ? 'MATCHED' : 'PENDING' };
    });
  }

  async unmatch(
    matchId: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'conciliar extractos');
    return this.prisma.$transaction(async (tx) => {
      const m = await tx.bankReconciliationMatch.findUnique({
        where: { id: matchId },
      });
      if (m === null || m.cancelledAt !== null)
        throw new NotFoundException('Conciliación no encontrada');
      await tx.bankReconciliationMatch.update({
        where: { id: matchId },
        data: { cancelledAt: new Date() },
      });
      await tx.bankStatementLine.update({
        where: { id: m.statementLineId },
        data: { status: 'PENDING' },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'TREASURY',
        action: AuditAction.BANK_STATEMENT_UNMATCHED,
        entityType: 'BankStatementLine',
        entityId: m.statementLineId,
        description: 'Conciliación deshecha',
        metadata: { documentId: m.statementLineId },
        ipAddress: actor.ip,
        client: tx,
      });
      return { lineId: m.statementLineId, status: 'PENDING' };
    });
  }

  async ignoreLine(
    lineId: string,
    reason: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'conciliar extractos');
    if (reason.trim().length < 5)
      throw new BadRequestException('Indique el motivo');
    await this.prisma.$transaction(async (tx) => {
      const line = await tx.bankStatementLine.findUnique({
        where: { id: lineId },
        include: { matches: { where: { cancelledAt: null } } },
      });
      if (line === null) throw new NotFoundException('Línea no encontrada');
      if (line.matches.length > 0)
        throw businessConflict(
          'La línea tiene conciliaciones activas',
          'BANK_LINE_MATCHED',
        );
      await tx.bankStatementLine.update({
        where: { id: lineId },
        data: { status: 'IGNORED', ignoredReason: reason.slice(0, 200) },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'TREASURY',
        action: AuditAction.BANK_STATEMENT_LINE_IGNORED,
        entityType: 'BankStatementLine',
        entityId: lineId,
        description: 'Línea de extracto ignorada',
        metadata: { documentId: lineId, reason },
        ipAddress: actor.ip,
        client: tx,
      });
    });
    return { lineId, status: 'IGNORED' };
  }

  /** Conciliación bancaria: saldo del libro vs. extracto y pendientes de ambos lados. */
  async bankReconciliation(
    accountId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar la conciliación bancaria');
    const last = await this.prisma.bankStatement.findFirst({
      where: { financialAccountId: accountId },
      orderBy: { periodTo: 'desc' },
    });
    const book = await this.balanceOf(
      this.prisma,
      accountId,
      last?.periodTo.toISOString().slice(0, 10),
    );
    const pendingLines = await this.prisma.bankStatementLine.findMany({
      where: {
        statement: { financialAccountId: accountId },
        status: 'PENDING',
      },
      orderBy: { txDate: 'asc' },
    });
    const unmatchedBook =
      last === null
        ? []
        : await this.prisma.$queryRawUnsafe<LedgerRow[]>(
            `SELECT l.* FROM (${TREASURY_LEDGER_SQL}) l WHERE l.fa_id = $1::uuid AND l.day <= $2::date AND l.is_reversal = false
        AND NOT EXISTS (SELECT 1 FROM bank_reconciliation_matches m WHERE m.source_id = l.source_id AND m.cancelled_at IS NULL) ORDER BY l.day`,
            accountId,
            last.periodTo.toISOString().slice(0, 10),
          );
    const pendingStatement = pendingLines.reduce(
      (s, l) => s.plus(l.amount),
      ZERO,
    );
    const unmatchedBookTotal = unmatchedBook.reduce(
      (s, r) => s.plus(dec(r.amount)),
      ZERO,
    );
    return {
      statementClosingBalance: last?.closingBalance.toFixed(2) ?? null,
      statementDate: last?.periodTo.toISOString().slice(0, 10) ?? null,
      bookBalance: book.amount.toFixed(2),
      pendingStatementLines: pendingLines.map((l) => ({
        id: l.id,
        date: l.txDate.toISOString().slice(0, 10),
        description: l.description,
        amount: l.amount.toFixed(2),
      })),
      unmatchedBookItems: unmatchedBook.map((r) => ({
        kind: r.kind,
        sourceId: r.source_id,
        date: r.day.toISOString().slice(0, 10),
        amount: dec(r.amount).toFixed(2),
        description: r.description,
      })),
      difference:
        last === null
          ? null
          : last.closingBalance.minus(book.amount).toFixed(2),
      explainedByPending:
        last === null
          ? null
          : pendingStatement.minus(unmatchedBookTotal).toFixed(2),
    };
  }

  /** Conciliación de tesorería con contabilidad: auxiliar por cuenta financiera vs. mayor. */
  async ledgerReconciliation(role: RoleName): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar conciliaciones');
    const accounts = await this.prisma.financialAccount.findMany({
      include: { account: { select: { code: true, name: true } } },
    });
    const bal = await this.prisma.$queryRawUnsafe<
      { fa_id: string; base: Prisma.Decimal }[]
    >(
      `SELECT fa_id, SUM(base) AS base FROM (${TREASURY_LEDGER_SQL}) l GROUP BY fa_id`,
    );
    const byFa = new Map(bal.map((b) => [b.fa_id, dec(b.base)]));
    const gl = await this.prisma.accountingEntryLine.groupBy({
      by: ['accountId'],
      where: { accountId: { in: accounts.map((a) => a.accountId) } },
      _sum: { debitAmount: true, creditAmount: true },
    });
    const glBy = new Map(
      gl.map((g) => [
        g.accountId,
        dec(g._sum.debitAmount ?? 0).minus(dec(g._sum.creditAmount ?? 0)),
      ]),
    );
    const rows = accounts.map((a) => {
      const aux = byFa.get(a.id) ?? ZERO;
      const ledger = glBy.get(a.accountId) ?? ZERO;
      return {
        accountId: a.id,
        code: a.code,
        ledgerAccount: `${a.account.code} · ${a.account.name}`,
        auxiliary: aux.toFixed(2),
        ledger: ledger.toFixed(2),
        difference: aux.minus(ledger).toFixed(2),
      };
    });
    return {
      rows,
      totalDifference: rows
        .reduce((s, r) => s.plus(r.difference), ZERO)
        .toFixed(2),
    };
  }
}
