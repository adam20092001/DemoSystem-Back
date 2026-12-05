import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  AccountCashFlowCategory,
  AccountOrigin,
  AccountStatementSection,
  AccountStatus,
  AccountType,
  AccountingSystemKey,
} from '@prisma/client';

export class ChartAccountResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: '1041' })
  code!: string;

  @ApiProperty({ example: 'Cuentas corrientes en instituciones financieras' })
  name!: string;

  @ApiProperty({ enum: AccountType })
  type!: AccountType;

  @ApiProperty({
    enum: AccountingSystemKey,
    nullable: true,
    description:
      'null si esta cuenta no resuelve ningún evento automático de AccountingEngine todavía.',
  })
  systemKey!: AccountingSystemKey | null;

  @ApiProperty({ nullable: true, type: String, format: 'uuid' })
  parentId!: string | null;

  @ApiProperty({ minimum: 1 })
  level!: number;

  @ApiProperty()
  isPostable!: boolean;

  @ApiProperty({ enum: AccountStatus })
  status!: AccountStatus;

  @ApiProperty({
    enum: ['DEBIT', 'CREDIT'],
    description:
      'Naturaleza contable explícita (R6). Una cuenta correctora puede tener naturaleza contraria a la habitual de su tipo.',
  })
  normalBalance!: 'DEBIT' | 'CREDIT';

  @ApiProperty({
    enum: AccountStatementSection,
    nullable: true,
    description: 'Sección del estado financiero; null = sin clasificar.',
  })
  statementSection!: AccountStatementSection | null;

  @ApiProperty({ enum: AccountCashFlowCategory, nullable: true })
  cashFlowCategory!: AccountCashFlowCategory | null;

  @ApiProperty({ enum: AccountOrigin })
  origin!: AccountOrigin;

  @ApiProperty({ nullable: true, type: String })
  catalogVersion!: string | null;

  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Código anterior tras una adecuación de códigos legados.',
  })
  legacyCode!: string | null;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty()
  updatedAt!: Date;
}

export class PaginatedChartAccountsResponseDto {
  @ApiProperty({ type: [ChartAccountResponseDto] })
  data!: ChartAccountResponseDto[];

  @ApiProperty()
  page!: number;

  @ApiProperty()
  limit!: number;

  @ApiProperty()
  total!: number;

  @ApiProperty()
  totalPages!: number;
}

export class AccountTreeNodeResponseDto extends ChartAccountResponseDto {
  @ApiPropertyOptional({ type: () => [AccountTreeNodeResponseDto] })
  children!: AccountTreeNodeResponseDto[];
}
