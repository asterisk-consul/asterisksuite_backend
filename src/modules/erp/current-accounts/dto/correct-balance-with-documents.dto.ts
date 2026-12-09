import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsDateString, IsNumber, IsString, IsUUID, MaxLength, Min, ValidateNested } from 'class-validator';

class ClosingApplicationDto {
  @IsUUID()
  document_id!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  expected_amount!: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  expected_base_amount!: number;
}

export class CorrectBalanceWithDocumentsDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  expected_balance!: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  target_balance!: number;

  @IsDateString()
  date!: string;

  @IsString()
  @MaxLength(255)
  reason!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ArrayUnique((item: ClosingApplicationDto) => typeof item?.document_id === 'string' ? item.document_id.toLowerCase() : item)
  @ValidateNested({ each: true })
  @Type(() => ClosingApplicationDto)
  documents!: ClosingApplicationDto[];
}
