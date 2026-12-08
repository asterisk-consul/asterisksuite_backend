import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateNested } from 'class-validator';

export class AdvanceSelectionDto {
  @IsUUID() payment_id!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) amount!: number;
}
export class AdvanceDocumentApplicationDto {
  @IsUUID() document_id!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) amount!: number;
}
export class AdvanceFollowupDto {
  @IsIn(['AVAILABLE', 'RESERVED', 'REVIEW']) intent!: 'AVAILABLE' | 'RESERVED' | 'REVIEW';
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  @IsOptional() @IsISO8601({ strict: true }) review_date?: string;
}
export class ConfirmAdvancePaymentDto {
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ArrayUnique((row: AdvanceDocumentApplicationDto) => row.document_id)
  @ValidateNested({ each: true }) @Type(() => AdvanceDocumentApplicationDto)
  applications?: AdvanceDocumentApplicationDto[];
  @IsOptional() @ValidateNested() @Type(() => AdvanceFollowupDto) followup?: AdvanceFollowupDto;
}
export class ApplyDocumentAdvancesDto {
  @IsArray() @ArrayMaxSize(20) @ArrayUnique((row: AdvanceSelectionDto) => row.payment_id)
  @ValidateNested({ each: true }) @Type(() => AdvanceSelectionDto)
  advances!: AdvanceSelectionDto[];
}
export class AdvanceReminderSettingsDto {
  @IsBoolean() reminders_enabled!: boolean;
  @IsInt() @Min(1) @Max(365) reminder_days!: number;
}
