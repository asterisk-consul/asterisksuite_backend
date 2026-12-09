import { IsDateString, IsNumber, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';

export class CloseSmallDocumentBalanceDto {
  @IsUUID()
  document_id!: string;

  @IsDateString()
  date!: string;

  @IsString()
  @MaxLength(255)
  reason!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  expected_amount?: number;
}
