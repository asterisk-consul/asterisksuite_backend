import { IsArray, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, Min } from 'class-validator';

export class TaskRecurrenceRuleDto {
  @IsIn(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']) frequency!: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  @IsInt() @Min(1) @Max(365) interval = 1;
  @IsOptional() @IsArray() weekdays?: number[];
  @IsOptional() @IsIn(['DAY_OF_MONTH', 'LAST_DAY', 'LAST_WEEKDAY']) monthly_mode?: 'DAY_OF_MONTH' | 'LAST_DAY' | 'LAST_WEEKDAY';
  @IsDateString() starts_at!: string;
  @IsOptional() @IsInt() @Min(0) @Max(525600) due_offset_minutes?: number | null;
  @IsOptional() @IsDateString() ends_at?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(10000) occurrence_limit?: number | null;
}

export class CreateTaskRecurrenceDto extends TaskRecurrenceRuleDto {
  @IsUUID() destination_column_id!: string;
}

export class UpdateTaskRecurrenceDto {
  @IsOptional() @IsIn(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']) frequency?: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  @IsOptional() @IsInt() @Min(1) @Max(365) interval?: number;
  @IsOptional() @IsArray() weekdays?: number[];
  @IsOptional() @IsIn(['DAY_OF_MONTH', 'LAST_DAY', 'LAST_WEEKDAY']) monthly_mode?: 'DAY_OF_MONTH' | 'LAST_DAY' | 'LAST_WEEKDAY';
  @IsOptional() @IsDateString() starts_at?: string;
  @IsOptional() @IsInt() @Min(0) @Max(525600) due_offset_minutes?: number | null;
  @IsOptional() @IsDateString() ends_at?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(10000) occurrence_limit?: number | null;
  @IsOptional() @IsUUID() destination_column_id?: string;
  @IsOptional() @IsIn(['ACTIVE', 'PAUSED', 'CANCELLED']) status?: 'ACTIVE' | 'PAUSED' | 'CANCELLED';
}

export class TaskRecurrencePreviewDto extends TaskRecurrenceRuleDto {
  @IsOptional() @IsInt() @Min(1) @Max(12) count?: number;
}

export class TaskRecurrenceBoardQueryDto {
  @IsOptional() @IsIn(['ACTIVE', 'PAUSED', 'FINISHED', 'CANCELLED', 'ALL']) status?: string;
  @IsOptional() @IsInt() @Min(1) @Max(200) take?: number;
  @IsOptional() @IsString() cursor?: string;
}

export class TaskRecurrenceOccurrencesQueryDto {
  @IsDateString() from!: string;
  @IsDateString() to!: string;
}
