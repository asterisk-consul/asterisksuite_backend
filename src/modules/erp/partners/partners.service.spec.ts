jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('@/modules/notifications/whatsapp-notifications.service', () => ({ WhatsAppNotificationsService: class {} }));
jest.mock('@/modules/master-data/business-parties/party-identity.util', () => ({
  assertPartyIdentityIsUnique: jest.fn(),
  assertPartyNameIsUnique: jest.fn(),
}));

import { PartnersService } from './partners.service';

describe('Cliente interno en la ficha del socio', () => {
  const partnerId = 'bc75adf4-463c-4efa-bab1-7244b47264cd';
  const partyId = '6f564212-21e6-4d7b-90c3-664938ef2728';

  function setup(vatCondition: string | null, customerEnabled = false) {
    const partner = {
      id: partnerId,
      partner_kind: 'PARTNER',
      party_id: partyId,
      is_active: true,
      party: { vat_condition: vatCondition, roles: [{ role: 'CUSTOMER', active: customerEnabled }] },
    };
    const tx = {
      business_parties: { update: jest.fn() },
      partners: { update: jest.fn().mockResolvedValue(partner) },
      business_party_roles: { upsert: jest.fn() },
    };
    const transaction = jest.fn((callback) => callback(tx));
    const db = { getClientForCurrentContext: () => ({ $transaction: transaction }) };
    const service = new PartnersService(db as never, {} as never);
    jest.spyOn(service, 'findOne').mockResolvedValue(partner as never);
    return { service, tx, transaction };
  }

  it('habilita el rol sobre la misma ficha y guarda su condición fiscal', async () => {
    const { service, tx } = setup(null);
    await service.update(partnerId, { customer_enabled: true, vat_condition: 'RI' }, 'user');

    expect(tx.business_parties.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: partyId },
      data: expect.objectContaining({
        vat_condition: 'RESPONSABLE_INSCRIPTO',
        roles: { upsert: expect.objectContaining({
          create: { role: 'CUSTOMER', active: true, created_by: 'user' },
        }) },
      }),
    }));
    expect(tx.business_party_roles.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: { active: true, updated_by: 'user' },
      where: { party_id_role: { party_id: partyId, role: 'PARTNER' } },
    }));
  });

  it('rechaza habilitar con una condición de IVA faltante antes de escribir', async () => {
    const { service, transaction } = setup(null);
    await expect(service.update(partnerId, { customer_enabled: true }, 'user')).rejects.toThrow('condición frente al IVA');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('permite deshabilitar solo el rol de cliente interno', async () => {
    const { service, tx } = setup('EXENTO', true);
    await service.update(partnerId, { customer_enabled: false }, 'user');
    expect(tx.business_parties.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        roles: { upsert: expect.objectContaining({ update: { active: false, updated_by: 'user' } }) },
      }),
    }));
  });
});
