export const CUSTOMER_READ_PERMISSION = {
  code: 'sales.customers.read',
  description: 'Ver clientes',
};

export const SUPPLIER_READ_PERMISSION = {
  code: 'purchases.suppliers.read',
  description: 'Ver proveedores',
};

export const BUSINESS_PARTY_PERMISSIONS = [
  CUSTOMER_READ_PERMISSION,
  { code: 'sales.customers.create', description: 'Crear clientes' },
  { code: 'sales.customers.update', description: 'Editar clientes' },
  SUPPLIER_READ_PERMISSION,
  { code: 'purchases.suppliers.create', description: 'Crear proveedores' },
  { code: 'purchases.suppliers.update', description: 'Editar proveedores' },
];

export type BusinessPartyScope = 'all' | 'without-suppliers' | 'customers' | 'suppliers' | 'customers-and-suppliers';
export type BusinessPartyAccess = {
  read: BusinessPartyScope;
  create: BusinessPartyScope | null;
  update: BusinessPartyScope | null;
  delete: BusinessPartyScope | null;
  canImport: boolean;
};

export function commercialPartyScope(customers: boolean, suppliers: boolean): BusinessPartyScope | null {
  if (customers && suppliers) return 'customers-and-suppliers';
  if (customers) return 'customers';
  return suppliers ? 'suppliers' : null;
}
