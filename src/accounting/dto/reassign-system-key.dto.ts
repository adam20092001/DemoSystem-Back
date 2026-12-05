import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, IsUUID, MaxLength } from 'class-validator';

export class UnassignSystemKeyDto {
  @ApiProperty({ maxLength: 300, description: 'Motivo obligatorio (D9).' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}

export class ReassignSystemKeyDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'Cuenta que pasará a sostener este systemKey. Debe existir, estar ACTIVE, ser postable y no tener ya otro systemKey.',
  })
  @IsUUID()
  accountId!: string;

  @ApiProperty({ maxLength: 300, description: 'Motivo obligatorio (D9).' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}
