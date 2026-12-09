import { ArrayMinSize, ArrayUnique, IsArray, IsUUID } from 'class-validator';

export class ApplyExistingWithholdingsDto {
  @IsUUID()
  document_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  withholding_ids!: string[];
}
