import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsInt,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const DATE_BASES = ['DOCUMENT', 'COLLECTION'] as const;
export type SalesLedgerDateBasis = (typeof DATE_BASES)[number];

export class SalesLedgerReportDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsUUID('4', { each: true })
  company_ids!: string[];

  @IsDateString()
  date_from!: string;

  @IsDateString()
  date_to!: string;

  @IsOptional()
  @IsIn(DATE_BASES)
  date_basis?: SalesLedgerDateBasis;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  search?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  seller?: string[];

  @IsOptional()
  @IsIn(['SILLAS_HOTELERAS', 'DISMO', 'MERCADO_LIBRE'])
  seller_group?: 'SILLAS_HOTELERAS' | 'DISMO' | 'MERCADO_LIBRE';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(10, { each: true })
  point_of_sale?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(160, { each: true })
  customer?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(160, { each: true })
  document_reference?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(160, { each: true })
  product_name?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(160, { each: true })
  company_name?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  status_search?: string[];

  @IsOptional()
  @IsIn(['ORDER', 'INVOICE'])
  category?: 'ORDER' | 'INVOICE';

  @IsOptional()
  @IsBoolean()
  include_metadata?: boolean;

  @IsOptional()
  @IsBoolean()
  apply_commissionable_products?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  page_size = 25;
}

export class ExportSalesLedgerReportDto extends SalesLedgerReportDto {
  @IsIn(['xlsx', 'csv'])
  format!: 'xlsx' | 'csv';
}
