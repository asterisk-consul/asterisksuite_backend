import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsNumber, IsOptional, IsUUID, Min, ValidateNested } from 'class-validator';

export class ApplyAdvanceApplicationDto {
  @IsUUID()
  document_id!: string;

  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  amount!: number;
}

export class ApplyAdvanceDto {
  // La forma singular se conserva para clientes anteriores del endpoint.
  @IsUUID()
  @IsOptional()
  document_id?: string;

  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  @IsOptional()
  amount?: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ApplyAdvanceApplicationDto)
  @IsOptional()
  applications?: ApplyAdvanceApplicationDto[];
}
