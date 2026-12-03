import { IsBoolean, IsDateString, IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';

export class CreateCheckDto {
  @IsOptional()
  @IsString()
  payment_id?: string;

  @IsOptional()
  @IsString()
  bank_account_id?: string;

  @IsOptional()
  @IsUUID()
  bank_account_company_id?: string;

  @IsOptional()
  @IsUUID()
  bank_account_external_id?: string;

  @IsOptional()
  @IsUUID()
  bank_concept_id?: string;

  @IsOptional()
  @IsUUID()
  bank_concept_external_id?: string;

  @IsNotEmpty()
  @IsString()
  @MaxLength(20)
  check_number!: string;

  @IsNotEmpty()
  @IsString()
  @MaxLength(100)
  bank_name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  bank_branch?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  account_number?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  issuer_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  issuer_id?: string;

  @IsNotEmpty()
  @Min(0.01)
  amount!: number;

  @IsNotEmpty()
  @IsString()
  currency_code!: string;

  @IsOptional()
  @IsNumber()
  exchange_rate?: number;

  @IsOptional()
  @IsString()
  rate_type?: string;

  @IsOptional()
  @IsNumber()
  converted_amount?: number;

  @IsNotEmpty()
  @IsDateString()
  issue_date!: string;

  @IsNotEmpty()
  @IsDateString()
  due_date!: string;

  @IsOptional()
  @IsBoolean()
  is_own?: boolean;

  @IsOptional()
  @IsIn(['PAPER', 'ECHEQ'])
  check_format?: 'PAPER' | 'ECHEQ';

  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;

  @IsOptional()
  @IsDateString()
  payment_date?: string;
}
