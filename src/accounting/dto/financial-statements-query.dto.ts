import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional } from 'class-validator';
import { IsDateOnly } from './is-date-only.decorator';

export class BalanceSheetQueryDto {
  @ApiProperty({
    type: String,
    example: '2026-12-31',
    description: 'Fecha de corte (inclusive).',
  })
  @IsNotEmpty()
  @IsDateOnly()
  asOf!: string;

  @ApiPropertyOptional({
    type: String,
    description: 'Fecha de corte comparativa.',
  })
  @IsOptional()
  @IsDateOnly()
  compareAsOf?: string;
}

export class PeriodStatementQueryDto {
  @ApiProperty({ type: String, example: '2026-01-01' })
  @IsNotEmpty()
  @IsDateOnly()
  from!: string;

  @ApiProperty({ type: String, example: '2026-12-31' })
  @IsNotEmpty()
  @IsDateOnly()
  to!: string;
}

export class IncomeStatementQueryDto extends PeriodStatementQueryDto {
  @ApiPropertyOptional({
    type: String,
    description: 'Inicio del periodo comparativo.',
  })
  @IsOptional()
  @IsDateOnly()
  compareFrom?: string;

  @ApiPropertyOptional({
    type: String,
    description: 'Fin del periodo comparativo.',
  })
  @IsOptional()
  @IsDateOnly()
  compareTo?: string;
}
