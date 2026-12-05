import {
  AccountCashFlowCategory,
  AccountStatementSection,
  AccountType,
} from '@prisma/client';
import { NormalBalance } from './account-hierarchy.utils';

const S = AccountStatementSection;
const T = AccountType;

/** Naturaleza de la sección: determina el signo con que sus cuentas se presentan. */
export const SECTION_NATURE: Readonly<
  Record<AccountStatementSection, NormalBalance | null>
> = {
  [S.CURRENT_ASSET]: 'DEBIT',
  [S.NON_CURRENT_ASSET]: 'DEBIT',
  [S.CURRENT_LIABILITY]: 'CREDIT',
  [S.NON_CURRENT_LIABILITY]: 'CREDIT',
  [S.EQUITY_CAPITAL]: 'CREDIT',
  [S.EQUITY_RESERVES]: 'CREDIT',
  [S.EQUITY_RETAINED]: 'CREDIT',
  [S.EQUITY_OTHER]: 'CREDIT',
  [S.REVENUE_OPERATING]: 'CREDIT',
  [S.COST_OF_SALES]: 'DEBIT',
  [S.EXPENSE_SELLING]: 'DEBIT',
  [S.EXPENSE_ADMIN]: 'DEBIT',
  [S.INCOME_FINANCIAL]: 'CREDIT',
  [S.EXPENSE_FINANCIAL]: 'DEBIT',
  [S.INCOME_OTHER]: 'CREDIT',
  [S.EXPENSE_OTHER]: 'DEBIT',
  [S.INCOME_TAX]: 'DEBIT',
  [S.NONE]: null,
};

/** Tipos de cuenta compatibles con cada sección. */
const SECTION_TYPES: Readonly<
  Record<AccountStatementSection, readonly AccountType[]>
> = {
  [S.CURRENT_ASSET]: [T.ASSET],
  [S.NON_CURRENT_ASSET]: [T.ASSET],
  [S.CURRENT_LIABILITY]: [T.LIABILITY],
  [S.NON_CURRENT_LIABILITY]: [T.LIABILITY],
  [S.EQUITY_CAPITAL]: [T.EQUITY],
  [S.EQUITY_RESERVES]: [T.EQUITY],
  [S.EQUITY_RETAINED]: [T.EQUITY],
  [S.EQUITY_OTHER]: [T.EQUITY],
  [S.REVENUE_OPERATING]: [T.REVENUE, T.CONTRA_REVENUE],
  [S.COST_OF_SALES]: [T.COST, T.EXPENSE],
  [S.EXPENSE_SELLING]: [T.EXPENSE, T.COST],
  [S.EXPENSE_ADMIN]: [T.EXPENSE, T.COST],
  [S.INCOME_FINANCIAL]: [T.REVENUE, T.CONTRA_REVENUE],
  [S.EXPENSE_FINANCIAL]: [T.EXPENSE, T.COST],
  [S.INCOME_OTHER]: [T.REVENUE, T.CONTRA_REVENUE],
  [S.EXPENSE_OTHER]: [T.EXPENSE, T.COST],
  [S.INCOME_TAX]: [T.EXPENSE],
  [S.NONE]: Object.values(T),
};

export function isBalanceSheetSection(
  section: AccountStatementSection,
): boolean {
  return (
    section === S.CURRENT_ASSET ||
    section === S.NON_CURRENT_ASSET ||
    section === S.CURRENT_LIABILITY ||
    section === S.NON_CURRENT_LIABILITY ||
    section === S.EQUITY_CAPITAL ||
    section === S.EQUITY_RESERVES ||
    section === S.EQUITY_RETAINED ||
    section === S.EQUITY_OTHER
  );
}

export function isResultSection(section: AccountStatementSection): boolean {
  return section !== S.NONE && !isBalanceSheetSection(section);
}

/** Devuelve los problemas de compatibilidad (vacío = válido). Nunca adivina valores. */
export function classificationProblems(input: {
  type: AccountType;
  section: AccountStatementSection | null | undefined;
  cashFlowCategory: AccountCashFlowCategory | null | undefined;
}): { field: string; code: string; message: string }[] {
  const problems: { field: string; code: string; message: string }[] = [];
  if (input.section !== null && input.section !== undefined) {
    if (!SECTION_TYPES[input.section].includes(input.type)) {
      problems.push({
        field: 'statementSection',
        code: 'SECTION_TYPE_MISMATCH',
        message: `La sección ${input.section} no es compatible con el tipo ${input.type}`,
      });
    }
  }
  if (
    input.cashFlowCategory === AccountCashFlowCategory.CASH_EQUIVALENT &&
    input.type !== AccountType.ASSET
  ) {
    problems.push({
      field: 'cashFlowCategory',
      code: 'CASH_EQUIVALENT_REQUIRES_ASSET',
      message: 'Solo una cuenta de activo puede ser efectivo y equivalentes',
    });
  }
  return problems;
}
