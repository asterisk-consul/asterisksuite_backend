jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('./party-identity.util', () => ({ assertPartyNameIsUnique: jest.fn(async (_db, name) => name) }));

import { BusinessPartiesService } from './business-parties.service';
import { DocumentAccessService } from '@/access-control/services/document-access.service';

describe('Permisos del directorio de terceros', () => {
  const sellerPermissions = ['sales.read', 'business_parties.read', 'business_parties.create', 'business_parties.update', 'business_parties.export'];

  function makeAccess(permissions: string[]) {
    const contexts = { build: jest.fn().mockResolvedValue({ can: (code: string) => permissions.includes(code) }) };
    return new DocumentAccessService({} as never, contexts as never);
  }

  function makeParties() {
    const business_parties = { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn(), update: jest.fn() };
    const business_party_roles = { upsert: jest.fn() };
    const service = new BusinessPartiesService({ getClientForCurrentContext: () => ({ business_parties, business_party_roles }) } as never);
    return { service, business_parties };
  }

  it('separa los permisos de ventas y terceros del acceso a proveedores', async () => {
    const access = makeAccess(sellerPermissions);
    await expect(access.getBusinessPartyAccess('vendedor', 'USER')).resolves.toMatchObject({ read: 'without-suppliers', create: 'without-suppliers' });
    await expect(access.getBusinessPartyAccess('admin', 'ADMIN')).resolves.toMatchObject({ read: 'all', create: 'all', update: 'all' });
  });

  it.each(['purchases.invoices.read', 'purchases.read', 'documents-purchases.read', 'documents.read'])(
    'mantiene el acceso con %s', async (permission) => {
      await expect(makeAccess([permission]).getBusinessPartyAccess('comprador', 'USER')).resolves.toMatchObject({ read: 'all', create: null, update: null });
    },
  );

  it('separa lectura, alta y edición incluso con ambos catálogos habilitados', async () => {
    const permissionCodes = ['sales.customers.read', 'purchases.suppliers.read', 'sales.customers.create', 'purchases.suppliers.update'];
    await expect(makeAccess(permissionCodes).getBusinessPartyAccess('usuario', 'USER')).resolves.toMatchObject({
      read: 'customers-and-suppliers', create: 'customers', update: 'suppliers', delete: null,
    });
    await expect(makeAccess(['purchases.suppliers.read', 'purchases.suppliers.create']).getBusinessPartyAccess('comprador', 'USER')).resolves.toMatchObject({ read: 'suppliers', create: 'suppliers', update: null });
    await expect(makeAccess(['sales.customers.read', 'sales.customers.update']).getBusinessPartyAccess('vendedor', 'USER')).resolves.toMatchObject({ read: 'customers', create: null, update: 'customers' });
  });

  it('conserva el permiso general para los tipos visibles y mantiene la importación independiente', async () => {
    await expect(makeAccess(['sales.customers.read', 'business_parties.update']).getBusinessPartyAccess('vendedor', 'USER')).resolves.toMatchObject({ read: 'customers', update: 'customers' });
    await expect(makeAccess(['purchases.suppliers.read', 'business_parties.read', 'business_parties.create']).getBusinessPartyAccess('comprador', 'USER')).resolves.toMatchObject({ read: 'all', create: 'all' });
    await expect(makeAccess(['sales.customers.read', 'business_parties.import']).getBusinessPartyAccess('vendedor', 'USER')).resolves.toMatchObject({ canImport: true, create: null, update: null });
    await expect(makeAccess(['purchases.suppliers.read', 'sales.customers.create']).getBusinessPartyAccess('comprador', 'USER')).resolves.toMatchObject({ read: 'suppliers', create: null });
  });

  it('rechaza listados, búsquedas y altas explícitas de proveedor sin acceso', async () => {
    const { service, business_parties } = makeParties();
    await expect(service.findAll('SUPPLIER', 'without-suppliers')).rejects.toMatchObject({ status: 403 });
    await expect(service.search('Proveedor', ['SUPPLIER'], 30, 'without-suppliers')).rejects.toMatchObject({ status: 403 });
    await expect(service.create({ name: 'Proveedor', type: 'SUPPLIER', active: true }, 'without-suppliers')).rejects.toMatchObject({ status: 403 });
    expect(business_parties.findMany).not.toHaveBeenCalled();
  });

  it('mantiene visible como cliente una ficha compartida y aplica la restricción antes de traer los datos', async () => {
    const { service, business_parties } = makeParties();
    const customer = { role: 'CUSTOMER', active: true };
    business_parties.findMany.mockResolvedValue([{ type: 'SUPPLIER', roles: [customer, { role: 'SUPPLIER', active: true }] }]);

    await expect(service.findAll(undefined, 'without-suppliers')).resolves.toEqual([{ type: 'CUSTOMER', roles: [customer] }]);
    expect(business_parties.findMany.mock.calls[0][0].where).toMatchObject({
      deleted_at: null,
      AND: [{ OR: [
        { NOT: { OR: [{ type: 'SUPPLIER' }, { roles: { some: { role: 'SUPPLIER', active: true } } }] } },
        { type: 'CUSTOMER' },
        { roles: { some: customer } },
      ] }],
    });
  });

  it('bloquea por ID una ficha de proveedor fuera del alcance', async () => {
    const { service, business_parties } = makeParties();
    business_parties.findUnique.mockResolvedValue(null);
    await expect(service.findOne('proveedor-id', 'without-suppliers')).rejects.toMatchObject({ status: 404 });
    expect(business_parties.findUnique.mock.calls[0][0].where).toMatchObject({
      id: 'proveedor-id',
      OR: expect.arrayContaining([{ type: 'CUSTOMER' }]),
    });
  });

  it('restringe el listado, las búsquedas y el detalle al rol cliente', async () => {
    const { service, business_parties } = makeParties();
    const customer = { role: 'CUSTOMER', active: true };
    const employeeCustomer = { type: 'EMPLOYEE', roles: [customer, { role: 'EMPLOYEE', active: true }] };
    business_parties.findMany.mockResolvedValue([employeeCustomer]);
    business_parties.findUnique.mockResolvedValue(employeeCustomer);

    await expect(service.findAll(undefined, 'customers')).resolves.toEqual([{ type: 'CUSTOMER', roles: [customer] }]);
    await expect(service.search('', ['EMPLOYEE', 'CUSTOMER'], 30, 'customers')).resolves.toEqual([{ type: 'CUSTOMER', roles: [customer] }]);
    await expect(service.findOne('shared-id', 'customers')).resolves.toEqual({ type: 'CUSTOMER', roles: [customer] });
    await expect(service.findAll('EMPLOYEE', 'customers')).rejects.toMatchObject({ status: 403 });
    await expect(service.create({ type: 'EMPLOYEE', name: 'Empleado', active: true }, 'customers')).rejects.toMatchObject({ status: 403 });
    const customerFilter = { OR: [{ type: { in: ['CUSTOMER'] } }, { roles: { some: { role: { in: ['CUSTOMER'] }, active: true } } }] };
    expect(business_parties.findMany.mock.calls[0][0].where.AND).toEqual([customerFilter]);
    expect(business_parties.findMany.mock.calls[1][0].where.AND).toEqual([customerFilter, customerFilter]);
    expect(business_parties.findUnique.mock.calls[0][0].where).toMatchObject(customerFilter);
  });

  it('impide editar un cliente sin rol proveedor con permiso para editar proveedores', async () => {
    const { service, business_parties } = makeParties();
    business_parties.findUnique.mockResolvedValue({ type: 'CUSTOMER', roles: [], deleted_at: null });
    await expect(service.update('cliente-id', { name: 'Otro nombre' }, 'suppliers')).rejects.toMatchObject({ status: 404 });
    expect(business_parties.update).not.toHaveBeenCalled();
  });

  it('impide agregar un rol comercial cambiando el tipo con permisos de edición', async () => {
    const { service, business_parties } = makeParties();
    business_parties.findUnique.mockResolvedValue({ type: 'CUSTOMER', roles: [], deleted_at: null });
    await expect(service.update('cliente-id', { type: 'SUPPLIER' }, 'customers-and-suppliers')).rejects.toMatchObject({ status: 403 });
    expect(business_parties.update).not.toHaveBeenCalled();
  });

  it('edita la ficha como proveedor sin reemplazar su tipo principal de cliente', async () => {
    const { service, business_parties } = makeParties();
    const record = { id: 'shared-id', type: 'CUSTOMER', name: 'Compartido', active: true, roles: [{ role: 'SUPPLIER', active: true }], vat_condition: 'RESPONSABLE_INSCRIPTO' };
    business_parties.findUnique.mockResolvedValue(record);
    business_parties.update.mockResolvedValue(record);

    await expect(service.update(record.id, { type: 'SUPPLIER', name: 'Nombre nuevo' }, 'suppliers', 'all')).resolves.toMatchObject({ type: 'CUSTOMER' });
    expect(business_parties.update.mock.calls[0][0].data).toMatchObject({ name: 'Nombre nuevo', type: undefined });
  });
});
