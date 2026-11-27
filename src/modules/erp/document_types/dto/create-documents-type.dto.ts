import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class CreateDocumentsTypeDto {
  @IsOptional()
  @IsUUID()
  document_sequence_id?: string;

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  document_sequence_ids?: string[];

  @IsString()
  @IsNotEmpty()
  @Matches(/\S/)
  @MaxLength(20)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/\S/)
  @MaxLength(150)
  description!: string;

  @IsInt()
  @IsIn([1, -1])
  direction!: number;

  @IsBoolean()
  affects_stock!: boolean;

  @IsBoolean()
  affects_accounting!: boolean;

  @IsBoolean()
  affects_tax_book!: boolean;

  @IsBoolean()
  affects_payment!: boolean;

  @IsOptional()
  @IsBoolean()
  calculates_taxes?: boolean;

  @IsOptional()
  @IsBoolean()
  accepts_commercial_adjustments?: boolean;

  @IsBoolean()
  active!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  category?: string;

  @ValidateIf((_object, value) => value !== undefined && value !== null && value !== '')
  @IsString()
  @IsIn(['A', 'B', 'C', 'X'])
  @MaxLength(5)
  letter_type?: string | null;

  @ValidateIf((_object, value) => value !== undefined && value !== null && value !== '')
  @IsString()
  @Matches(/^\d+$/)
  @MaxLength(5)
  afip_code?: string;

  @IsOptional()
  @IsBoolean()
  requires_cae?: boolean;

  @IsOptional()
  @IsBoolean()
  is_electronic?: boolean;

  @IsOptional()
  @IsBoolean()
  requires_fiscal_authorization?: boolean | null;

  @IsOptional()
  custom_fields_config?: any;

  @IsOptional()
  @IsArray()
  enabled_statuses?: number[];

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  hidden_amount_statuses?: number[];

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  tax_ids?: string[];
}
