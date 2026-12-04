import { ArrayNotEmpty, IsArray, IsNotEmpty, IsString, IsUUID, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export class AssignExpenseAccountItemDto {
  @IsUUID()
  @IsNotEmpty()
  payment_id!: string;

  @IsUUID()
  @IsNotEmpty()
  company_id!: string;

  @IsUUID()
  @IsNotEmpty()
  account_id!: string;
}

export class AssignExpenseAccountsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => AssignExpenseAccountItemDto)
  items!: AssignExpenseAccountItemDto[];
}
