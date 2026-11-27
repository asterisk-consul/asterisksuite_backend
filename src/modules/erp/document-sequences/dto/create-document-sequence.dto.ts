import {
  IsString,
  IsOptional,
  IsBoolean,
  IsInt,
  MaxLength,
  IsArray,
  IsUUID,
  Min,
  Max,
  IsIn,
  IsNotEmpty,
  Matches,
} from 'class-validator';

export class CreateDocumentSequenceDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/\S/)
  @MaxLength(50)
  name!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/\S/)
  @MaxLength(10)
  point_of_sale!: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  prefix?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483647)
  range_start?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483647)
  range_end?: number;

  /** Número que recibirá el próximo documento emitido con esta secuencia. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483647)
  next_number?: number;

  @IsOptional()
  @IsBoolean()
  automatic?: boolean;

  @IsOptional()
  @IsString()
  @IsIn(['STANDARD', 'NET_ONLY'])
  sales_order_tax_mode?: 'STANDARD' | 'NET_ONLY';

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  document_type_ids?: string[];
}
