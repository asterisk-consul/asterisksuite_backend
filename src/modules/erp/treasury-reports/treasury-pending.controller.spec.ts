import { TreasuryPendingController } from './treasury-pending.controller';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('./treasury-pending.service', () => ({ TreasuryPendingService: class {} }));

describe('Treasury pending permissions', () => {
  const user = { id: 'user-id' } as any;
  function setup(allowed: string[]) {
    const findPending = jest.fn().mockResolvedValue({});
    const build = jest.fn().mockResolvedValue({ can: (permission: string) => allowed.includes(permission) });
    return { controller: new TreasuryPendingController({ findPending } as any, { build } as any), findPending, build };
  }

  it('does not expose payments or obligations to a user with only transfer permission', async () => {
    const { controller, findPending } = setup(['cash_box_transfers.read']);
    await controller.findPending({ companyUserRole: 'USER' } as any, user);
    expect(findPending).toHaveBeenCalledWith({ payments: false, transfers: true, creatorId: user.id });
  });

  it('does not expose transfers to a user with only payment permission', async () => {
    const { controller, findPending } = setup(['payments.read']);
    await controller.findPending({ companyUserRole: 'USER' } as any, user);
    expect(findPending).toHaveBeenCalledWith({ payments: true, transfers: false, creatorId: user.id });
  });

  it('does not treat company ADMIN as a bypass of the individual permissions', async () => {
    const { controller, findPending } = setup([]);
    await controller.findPending({ companyUserRole: 'ADMIN' } as any, user);
    expect(findPending).toHaveBeenCalledWith({ payments: false, transfers: false, creatorId: undefined });
  });

  it('allows OWNER to read both groups without requiring RBAC assignments', async () => {
    const { controller, findPending, build } = setup([]);
    await controller.findPending({ companyUserRole: 'OWNER' } as any, user);
    expect(build).not.toHaveBeenCalled();
    expect(findPending).toHaveBeenCalledWith({ payments: true, transfers: true, creatorId: undefined });
  });
});
