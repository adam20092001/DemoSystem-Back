import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateFiscalYearDto {
  @ApiProperty({
    example: 2027,
    description: 'Año calendario del ejercicio (D10).',
  })
  @IsInt()
  @Min(2000)
  @Max(2100)
  year!: number;
}

export class CloseFiscalYearDto {
  @ApiPropertyOptional({
    description: 'Confirma las advertencias de la lista de verificación.',
  })
  @IsOptional()
  @IsBoolean()
  acknowledgeWarnings?: boolean;
}

export class ReopenFiscalYearDto {
  @ApiProperty({
    maxLength: 300,
    description: 'Motivo obligatorio (D9). Solo ADMIN.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}
