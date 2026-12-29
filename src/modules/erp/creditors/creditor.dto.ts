import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateNested, ArrayMaxSize, ArrayMinSize } from 'class-validator';

export class SimulationDto {
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(999999999999) capital_amount!: number;
  @IsDateString() first_due_date!: string;
  @IsInt() @Min(1) @Max(360) installments!: number;
  @IsInt() @Min(1) @Max(12) interval_months!: number;
  @IsOptional() @IsDateString() start_date?: string;
  @IsOptional() @IsIn(['MONTHLY', 'BIMONTHLY', 'ANNUAL']) interest_frequency?: string;
  @IsIn(['NONE', 'FIXED', 'ORIGINAL_CAPITAL', 'OUTSTANDING_CAPITAL']) interest_mode!: string;
  @IsNumber({ maxDecimalPlaces: 6 }) @Min(0) @Max(999999999999) interest_value!: number;
}
export class CreateLoanDto extends SimulationDto {
  @IsUUID() party_id!: string;
  @IsString() @MaxLength(150) name!: string;
  @IsString() @MaxLength(10) currency_code!: string;
  @IsIn(['EXISTING_DEBT', 'NEW_FUNDS']) origin!: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}
export class OpeningLoanPaymentDto {
  @IsIn(['INSTALLMENTS', 'AMOUNT']) mode!: string;
  @IsDateString() date!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(360) @IsUUID(undefined, { each: true }) installment_ids?: string[];
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(999999999999) amount?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 6 }) @Min(0.000001) @Max(999999999999) exchange_rate?: number;
}
export class ActivateLoanDto {
  @IsOptional() @IsArray() @ArrayMaxSize(360) @ValidateNested({ each: true }) @Type(() => OpeningLoanPaymentDto) opening_payments?: OpeningLoanPaymentDto[];
}
export class InterestDto {
  @IsOptional() @IsIn(['INTEREST', 'DEBT']) adjustment_type?: string;
  @IsOptional() @IsDateString() new_due_date?: string;
  @IsOptional() @IsNumber() expected_before?: number;
  @IsOptional() @IsNumber() expected_amount?: number;
  @IsUUID() request_key!: string;
  @IsDateString() effective_date!: string;
  @IsString() @MaxLength(500) description!: string;
  @IsIn(['FIXED', 'ORIGINAL_CAPITAL', 'OUTSTANDING_CAPITAL']) mode!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(-999999999999) @Max(999999999999) value!: number;
  @IsInt() @Min(1) @Max(120) months!: number;
  @IsArray() @ArrayMaxSize(360) @IsUUID(undefined, { each: true }) installment_ids!: string[];
  @IsOptional() @IsBoolean() recalculate_interest?: boolean;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 6 }) @Min(0.000001) @Max(999999999999) interest_rate?: number;
  @IsOptional() @IsIn(['MONTHLY', 'BIMONTHLY', 'ANNUAL']) interest_frequency?: string;
  @IsOptional() @IsInt() @Min(1) @Max(120) interest_periods?: number;
  // Compatibilidad con solicitudes anteriores, que expresaban la duración en meses.
  @IsOptional() @IsInt() @Min(1) @Max(120) interest_months?: number;
}
class AllocationDto {
  @IsUUID() installment_id!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) capital!: number;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) interest!: number;
}
export class LoanPaymentDto {
  @IsUUID() request_key!: string;
  @IsIn(['DISBURSEMENT', 'REPAYMENT']) purpose!: string;
  @IsDateString() date!: string;
  @IsIn(['CASH', 'BANK_TRANSFER']) payment_method!: string;
  @IsOptional() @IsString() @MaxLength(10) currency_code?: string;
  @IsOptional() @IsUUID() cash_box_id?: string;
  @IsOptional() @IsUUID() bank_account_id?: string;
  @IsOptional() @IsUUID() account_id?: string;
  @IsOptional() @IsNumber() @Min(0.000001) exchange_rate?: number;
  @IsArray() @ArrayMaxSize(360) @ValidateNested({ each: true }) @Type(() => AllocationDto) allocations!: AllocationDto[];
}
