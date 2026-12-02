import { resolvePlatformModuleForPath } from './platform-module-routes';

describe('resolvePlatformModuleForPath', () => {
  it('maps investment APIs to the independent investments module', () => {
    expect(resolvePlatformModuleForPath('/api/erp/financial-investments')).toBe('FINANCIAL_INVESTMENTS');
    expect(resolvePlatformModuleForPath('/api/erp/financial-investments/abc/settle')).toBe('FINANCIAL_INVESTMENTS');
    expect(resolvePlatformModuleForPath('/api/erp/treasury/cash-flow?from=2026-11-28')).toBe('CASH_FLOW');
  });

  it('keeps bank account APIs under Treasury', () => {
    expect(resolvePlatformModuleForPath('/api/erp/bank-accounts')).toBe('TREASURY');
  });
});
