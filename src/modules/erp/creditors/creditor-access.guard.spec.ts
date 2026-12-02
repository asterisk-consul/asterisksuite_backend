jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('@/modules/core/platform-modules/platform-modules.service', () => ({ PlatformModulesService: class {} }));
jest.mock('@/access-control/authorization/permission-context.builder', () => ({ PermissionContextBuilder: class {} }));
jest.mock('@/common/context/request-context.helpers', () => ({ getCurrentCompanyId: () => 'company' }));
import { CreditorAccessGuard } from './creditor-access.guard';

describe('Acceso al módulo de acreedores', () => {
  const context = (request: any) => ({ switchToHttp: () => ({ getRequest: () => request }) }) as any;
  const request = (path: string) => ({ originalUrl: path, url: path, path, method: 'POST', params: { id: 'id' }, body: {}, user: { id: 'user' }, companyUserRole: 'OWNER' });
  function fixture(enabled = true) {
    const prisma = { creditor_loan_payments: { findUnique: jest.fn().mockResolvedValue(null) }, payments: { findUnique: jest.fn().mockResolvedValue({}) } };
    const modules = { getModule: jest.fn().mockResolvedValue({ enabled, readOnly: false }) };
    const guard = new CreditorAccessGuard({ getClientForCurrentContext: () => prisma } as any, modules as any, { build: jest.fn().mockResolvedValue({ can: () => false }) } as any);
    return { prisma, modules, guard };
  }
  it('el endpoint de crear pagos del préstamo no evade el interruptor por terminar en /payments', async () => {
    const { guard, prisma, modules } = fixture(false);
    await expect(guard.canActivate(context(request('/api/erp/creditors/id/payments')))).rejects.toThrow('no está habilitado');
    expect(modules.getModule).toHaveBeenCalledWith('company', 'CREDITORS');
    expect(prisma.creditor_loan_payments.findUnique).not.toHaveBeenCalled();
  });
  it('también bloquea un pago vinculado abierto desde Tesorería si se apaga el módulo', async () => {
    const { guard, prisma } = fixture(false);
    prisma.creditor_loan_payments.findUnique.mockResolvedValue({ loan_id: 'loan', purpose: 'REPAYMENT' } as never);
    await expect(guard.canActivate(context(request('/api/erp/payments/id/confirm')))).rejects.toThrow('no está habilitado');
  });
  it('los pagos habituales no dependen de tener Acreedores activado', async () => {
    const { guard, modules } = fixture(false);
    await expect(guard.canActivate(context(request('/api/erp/payments/id/confirm')))).resolves.toBe(true);
    expect(modules.getModule).not.toHaveBeenCalled();
  });
  it('los pagos vinculados exigen el permiso propio además del permiso de pagos', async () => {
    const { guard, prisma } = fixture();
    prisma.creditor_loan_payments.findUnique.mockResolvedValue({ loan_id: 'loan', purpose: 'REPAYMENT' } as never);
    const req = request('/api/erp/payments/id/confirm');
    req.companyUserRole = 'USER';
    await expect(guard.canActivate(context(req))).rejects.toThrow('permiso');
  });
});
