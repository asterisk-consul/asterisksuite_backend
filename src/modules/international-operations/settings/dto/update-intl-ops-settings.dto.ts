import { IsArray, IsInt, IsObject, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class UpdateIntlOpsSettingsDto {
  @IsOptional()
  @IsObject()
  container_fields?: Record<string, boolean>;

  @IsOptional()
  @IsObject()
  operation_fields?: Record<string, boolean>;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  operation_statuses?: string[] | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  container_statuses?: string[] | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  container_description_prefix?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483646)
  container_description_next_number?: number;
}
