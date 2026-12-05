import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class ClosePeriodDto {
  @ApiPropertyOptional({
    maxLength: 300,
    description: 'Nota opcional del cierre.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;

  @ApiPropertyOptional({
    description:
      'Confirma las advertencias de la lista de verificación. Sin esto, un periodo con advertencias responde 409.',
  })
  @IsOptional()
  @IsBoolean()
  acknowledgeWarnings?: boolean;
}

export class ReopenPeriodDto {
  @ApiProperty({
    maxLength: 300,
    description: 'Motivo obligatorio de la reapertura (D9).',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}
