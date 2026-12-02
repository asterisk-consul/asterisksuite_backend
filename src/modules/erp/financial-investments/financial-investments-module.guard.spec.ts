import { ForbiddenException } from '@nestjs/common';
jest.mock('@/modules/core/platform-modules/platform-modules.service', () => ({ PlatformModulesService: class {} }));
import { FinancialInvestmentsModuleGuard } from './financial-investments-module.guard';
import { requestContext } from '@/common/context/request-context';

const context = (method: string) => ({ switchToHttp: () => ({ getRequest: () => ({ method }) }) }) as any;

describe('FinancialInvestmentsModuleGuard', () => {
  const guardFor = (module: any) => new FinancialInvestmentsModuleGuard({ getModule: jest.fn().mockResolvedValue(module) } as any);

  it('requires the company-specific module even when global module enforcement is in audit mode', async () => {
    const guard = guardFor(null);
    await expect(requestContext.run({ companyId: 'company-a' } as any, () => guard.canActivate(context('GET')))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows reads in read-only mode and rejects money-changing actions', async () => {
    const guard = guardFor({ enabled: true, readOnly: true, reason: 'Suscripción vencida' });
    await expect(requestContext.run({ companyId: 'company-a' } as any, () => guard.canActivate(context('GET')))).resolves.toBe(true);
    await expect(requestContext.run({ companyId: 'company-a' } as any, () => guard.canActivate(context('POST')))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows writes for an enabled module', async () => {
    const guard = guardFor({ enabled: true, readOnly: false });
    await expect(requestContext.run({ companyId: 'company-a' } as any, () => guard.canActivate(context('POST')))).resolves.toBe(true);
  });
});
