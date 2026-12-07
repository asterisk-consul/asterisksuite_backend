export interface TaxInput {
  tax_id: string;

  tax_rate: number;

  tax_amount: number;

  converted_tax_amount?: number | null;

  calculation_level: string;

  is_included_in_price: boolean;
}

export interface ItemInput {
  item_instructions?: string | null;

  product_id: string | null;

  variant_id?: string | null;

  warehouse_id?: string | null;

  quantity: number;

  purchase_unit_id?: string | null;

  unit_conversion_factor?: number;

  stock_quantity?: number;

  currency: string;

  exchange_rate: number;

  rate_type?: string | null;

  original_unit_price: number;

  unit_price: number;

  discount_percentage?: number;

  converted_unit_price?: number | null;

  price: number;

  commission_base_amount?: number | null;

  commissionable_snapshot?: boolean | null;

  converted_price?: number | null;

  exempt_amount: number;

  taxable_base: number;

  total_taxes: number;

  total: number;

  taxes: TaxInput[];
}
