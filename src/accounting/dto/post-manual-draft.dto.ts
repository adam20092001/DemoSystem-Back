import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

/** R7 (D-07): cuerpo opcional al contabilizar un asiento manual. */
export class PostManualDraftDto {
  @ApiPropertyOptional({
    maxLength: 300,
    description:
      'Obligatorio (mínimo 20 caracteres) cuando el asiento afecta una cuenta de control.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  controlAccountReason?: string;
}
