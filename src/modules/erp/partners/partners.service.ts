import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { WhatsAppNotificationsService } from '@/modules/notifications/whatsapp-notifications.service';
import { CreatePartnerDto } from './dto/create-partner.dto';
import { UpdatePartnerDto } from './dto/update-partner.dto';
import { validateDocumentNumber } from '@/common/validators/document.validator';
import { assertPartyIdentityIsUnique, assertPartyNameIsUnique } from '@/modules/master-data/business-parties/party-identity.util';
import { normalizePartyVatCondition, requireCommercialVatCondition } from '@/modules/master-data/business-parties/party-vat-condition';
import { syncPartnerShareAssignments } from '@/modules/erp/documents-sales/partner-share-assignments.util';
import * as bcrypt from 'bcrypt';

@Injectable()
export class PartnersService {
  constructor(
    private db: PrismaService,
    private readonly whatsAppNotifications: WhatsAppNotificationsService,
  ) {}
  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  private validateSharePercentage(value?: string | null) {
    if (value == null || value === '') return;
    const percentage = Number(value);
    if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
      throw new BadRequestException('El porcentaje de participación debe estar entre 0% y 100%');
    }
  }

  private parseShareEffectiveDate(value?: string | Date | null) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('Indicá una fecha válida desde la que aplica la participación.');
    return date;
  }

  async create(dto: CreatePartnerDto, userId: string) {
    const partnerKind = dto.partner_kind ?? 'PARTNER';
    if (dto.user_id && dto.create_user) {
      throw new BadRequestException('No se puede enviar user_id y create_user al mismo tiempo');
    }

    // Validar formato de documento
    validateDocumentNumber(dto.document_type, dto.document_number);
    validateDocumentNumber(dto.document_type, dto.tax_id);
    if (partnerKind === 'PARTNER') this.validateSharePercentage(dto.share_percentage);
    const shareEffectiveFrom = partnerKind === 'PARTNER'
      ? this.parseShareEffectiveDate(dto.share_percentage_effective_from) ?? new Date(new Date().toISOString().slice(0, 10))
      : null;

    await assertPartyIdentityIsUnique(this.prisma, [dto.document_number, dto.tax_id], { partyId: dto.party_id });
    const partyName = dto.party_id ? null : await assertPartyNameIsUnique(this.prisma, dto.business_name || `${dto.first_name} ${dto.last_name}`);
    const existingParty = dto.party_id
      ? await this.prisma.business_parties.findFirst({ where: { id: dto.party_id, deleted_at: null } })
      : null;
    if (dto.party_id && !existingParty) throw new NotFoundException('business_party no encontrado');
    if (existingParty && existingParty.type !== 'PARTNER') {
      throw new BadRequestException(`El business_party tiene tipo "${existingParty.type}", se esperaba "PARTNER"`);
    }
    const vatCondition = normalizePartyVatCondition(dto.vat_condition ?? existingParty?.vat_condition);
    if (dto.customer_enabled) requireCommercialVatCondition(vatCondition);

    let finalUserId = dto.user_id;
    const preparedWhatsAppPhone = dto.create_user
      ? await this.whatsAppNotifications.prepareManagedPhone(dto.create_user.whatsapp_phone)
      : null;

    // Crear usuario en public.users si se solicita
    if (dto.create_user) {
      const publicPrisma = this.db.getDefaultClient();
      const companyId = getCurrentCompanyId();
      if (!companyId) throw new BadRequestException('No se pudo determinar la empresa actual para crear el acceso.');

      const existing = await publicPrisma.users.findUnique({
        where: { email: dto.create_user.email },
      });
      if (existing) {
        throw new BadRequestException('El email ya está registrado');
      }

      const passwordHash = await bcrypt.hash(dto.create_user.password, 10);
      const newUser = await publicPrisma.users.create({
        data: {
          name: dto.create_user.name,
          email: dto.create_user.email,
          password_hash: passwordHash,
          role: dto.create_user.role ?? 'PLATFORM_USER',
        },
      });

      await publicPrisma.company_users.create({
        data: { company_id: companyId, user_id: newUser.id, role: 'USER' },
      });

      finalUserId = newUser.id;
      if (preparedWhatsAppPhone) {
        await this.whatsAppNotifications.saveManagedPhone(newUser.id, preparedWhatsAppPhone);
      }
    }

    const partner = await this.prisma.$transaction(async (tx) => {
      // Auto-crear business_party si no se provee party_id
      let partyId = existingParty?.id;
      if (!partyId) {
        const party = await tx.business_parties.create({
          data: {
            type: 'PARTNER',
            name: partyName!,
            email: dto.email,
            tax_id: dto.tax_id || dto.document_number,
            document_type: dto.document_type,
            vat_condition: vatCondition,
            exemption_rate: dto.exemption_rate,
            active: dto.is_active ?? true,
            created_by: userId,
            party_locations: dto.locations
              ? { create: dto.locations.map((l) => ({ location_id: l.location_id, label: l.label })) }
              : undefined,
            party_contacts: dto.contacts
              ? { create: dto.contacts.map((c) => ({ first_name: c.first_name, last_name: c.last_name, role: c.role, phone: c.phone, email: c.email })) }
              : undefined,
            party_bank_accounts: dto.bank_accounts
              ? { create: dto.bank_accounts.map((b) => ({ cbu: b.cbu, alias: b.alias, bank_name: b.bank_name, account_type: b.account_type, currency: b.currency, description: b.description, holder_name: b.holder_name, is_default: b.is_default ?? false })) }
              : undefined,
          },
        });
        partyId = party.id;
      }

      // Crear partner
      const partner = await tx.partners.create({
        data: {
          party_id: partyId,
          user_id: finalUserId,
          partner_kind: partnerKind,
          first_name: dto.first_name,
          last_name: dto.last_name,
          document_type: dto.document_type,
          document_number: dto.document_number,
          share_percentage: partnerKind === 'PARTNER' ? dto.share_percentage : null,
          share_percentage_effective_from: partnerKind === 'PARTNER' && Number(dto.share_percentage) > 0 ? shareEffectiveFrom : null,
          capital_contributed: partnerKind === 'PARTNER' ? dto.capital_contributed : null,
          is_salesperson: partnerKind === 'PARTNER' && (dto.is_salesperson ?? false),
          default_commission_rate: partnerKind === 'PARTNER' && dto.default_commission_rate != null ? String(dto.default_commission_rate) : null,
          commission_base: dto.commission_base ?? 'INVOICED',
          is_active: dto.is_active ?? true,
          created_by: userId,
        },
      });

      // Mantener la clasificación común alineada cuando el alta se inicia desde RR. HH.
      await tx.business_party_roles.upsert({
        where: { party_id_role: { party_id: partyId, role: 'PARTNER' } },
        create: { party_id: partyId, role: 'PARTNER', active: dto.is_active ?? true, created_by: userId },
        update: { active: dto.is_active ?? true, updated_by: userId },
      });
      if (dto.customer_enabled) {
        await tx.business_parties.update({
          where: { id: partyId },
          data: {
            vat_condition: vatCondition,
            roles: {
              upsert: {
                where: { party_id_role: { party_id: partyId, role: 'CUSTOMER' } },
                create: { role: 'CUSTOMER', active: true, created_by: userId },
                update: { active: true, updated_by: userId },
              },
            },
          },
        });
      }
      if (dto.creditor_enabled) {
        await tx.business_party_roles.upsert({
          where: { party_id_role: { party_id: partyId, role: 'CREDITOR' } },
          create: { party_id: partyId, role: 'CREDITOR', active: true, created_by: userId },
          update: { active: true, updated_by: userId },
        });
      }

      return partner;
    });

    // Bidireccional: actualizar users.partner_id en public
    if (finalUserId) {
      const publicPrisma = this.db.getDefaultClient();
      await publicPrisma.users.update({
        where: { id: finalUserId },
        data: { partner_id: partner.id },
      });
    }

    if (partnerKind === 'PARTNER' && Number(partner.share_percentage) > 0 && shareEffectiveFrom) {
      await syncPartnerShareAssignments(this.prisma, {
        partnerId: partner.id,
        sharePercentage: partner.share_percentage?.toString() ?? null,
        effectiveFrom: shareEffectiveFrom,
        userId,
      });
    }

    return partner;
  }

  async findAll() {
    const partners = await this.prisma.partners.findMany({
      where: { deleted_at: null },
      orderBy: { last_name: 'asc' },
      include: { party: { select: { id: true, name: true } } },
    });

    // Cross-DB lookup: resolver usuarios vinculados desde public.users
    const userIds = partners.filter(p => p.user_id).map(p => p.user_id!) as string[];
    const users = userIds.length > 0
      ? await this.db.getDefaultClient().users.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true, active: true },
        })
      : [];
    const userMap = new Map(users.map(u => [u.id, u]));

    return partners.map(p => ({
      ...p,
      user: p.user_id ? (userMap.get(p.user_id) ?? null) : null,
    }));
  }

  async findOne(id: string) {
    const partner = await this.prisma.partners.findFirst({
      where: { id, deleted_at: null },
      include: {
        party: {
          include: {
            party_locations: { include: { locations: true } },
            party_contacts: true,
            party_bank_accounts: true,
            roles: { where: { role: { in: ['CUSTOMER', 'CREDITOR'] } }, select: { role: true, active: true } },
          },
        },
      },
    });
    if (!partner) throw new NotFoundException('Socio no encontrado');

    let user = null;
    if (partner.user_id) {
      user = await this.db.getDefaultClient().users.findUnique({
        where: { id: partner.user_id },
        select: { id: true, name: true, email: true, active: true },
      });
    }

    return { ...partner, user };
  }

  async update(id: string, dto: UpdatePartnerDto, userId: string) {
    const partner = await this.findOne(id);
    const partnerKind = dto.partner_kind ?? partner.partner_kind ?? 'PARTNER';

    if (dto.business_name !== undefined && partner.party_id) {
      dto.business_name = await assertPartyNameIsUnique(this.prisma, dto.business_name, partner.party_id, partner.party?.name);
    }

    if (partnerKind === 'PARTNER' && dto.share_percentage !== undefined) this.validateSharePercentage(dto.share_percentage);
    const nextSharePercentage = dto.share_percentage === undefined
      ? Number(partner.share_percentage ?? 0)
      : Number(dto.share_percentage ?? 0);
    const sharePercentageChanged = dto.share_percentage !== undefined
      && nextSharePercentage !== Number(partner.share_percentage ?? 0);
    if (partnerKind === 'PARTNER' && sharePercentageChanged && dto.share_percentage_effective_from === undefined) {
      throw new BadRequestException('Indicá desde qué fecha rige el nuevo porcentaje de participación.');
    }
    const nextShareEffectiveFrom = partnerKind === 'PARTNER'
      ? this.parseShareEffectiveDate(dto.share_percentage_effective_from !== undefined
        ? dto.share_percentage_effective_from
        : partner.share_percentage_effective_from)
      : null;
    if (partnerKind === 'PARTNER' && sharePercentageChanged && !nextShareEffectiveFrom) {
      throw new BadRequestException('Indicá desde qué fecha rige el nuevo porcentaje de participación.');
    }
    if (partnerKind === 'PARTNER' && nextSharePercentage > 0 && !nextShareEffectiveFrom) {
      throw new BadRequestException('Indicá desde qué fecha aplica la participación societaria.');
    }

    if (dto.document_type !== undefined || dto.document_number !== undefined) {
      validateDocumentNumber(dto.document_type ?? partner.document_type ?? undefined, dto.document_number ?? partner.document_number ?? undefined);
      await assertPartyIdentityIsUnique(
        this.prisma,
        [dto.document_number ?? partner.document_number],
        { partyId: partner.party_id ?? undefined, partnerId: id },
      );
    }
    if (dto.tax_id !== undefined) {
      validateDocumentNumber(dto.document_type ?? partner.document_type ?? undefined, dto.tax_id);
      await assertPartyIdentityIsUnique(this.prisma, [dto.tax_id], { partyId: partner.party_id ?? undefined, partnerId: id });
    }

    // Extraer campos de business_party del DTO
    const { locations, contacts, bank_accounts, business_name, email, tax_id, vat_condition, exemption_rate, customer_enabled, creditor_enabled, ...partnerData } = dto;
    const vatCondition = normalizePartyVatCondition(vat_condition !== undefined ? vat_condition : partner.party?.vat_condition);
    const customerEnabled = customer_enabled ?? partner.party?.roles.some(role => role.role === 'CUSTOMER' && role.active) ?? false;
    if (customerEnabled) {
      if (!partner.party_id) throw new BadRequestException('El socio necesita una ficha de tercero vinculada.');
      requireCommercialVatCondition(vatCondition);
    }
    const normalizedPartnerData: Record<string, any> = { ...partnerData };
    if (partnerKind === 'INVESTOR') {
      normalizedPartnerData.partner_kind = 'INVESTOR';
      normalizedPartnerData.share_percentage = null;
      normalizedPartnerData.share_percentage_effective_from = null;
      normalizedPartnerData.capital_contributed = null;
      normalizedPartnerData.is_salesperson = false;
      normalizedPartnerData.default_commission_rate = null;
    } else if (dto.share_percentage_effective_from !== undefined) {
      normalizedPartnerData.share_percentage_effective_from = nextShareEffectiveFrom;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // Actualizar business_party si hay campos relacionados
      if (partner.party_id && (business_name || email || tax_id || vat_condition !== undefined || exemption_rate !== undefined || locations || contacts || bank_accounts || customer_enabled !== undefined || creditor_enabled !== undefined)) {
        const partyUpdateData: Record<string, any> = {};
        if (business_name !== undefined) partyUpdateData.name = business_name;
        if (email !== undefined) partyUpdateData.email = email;
        if (tax_id !== undefined) partyUpdateData.tax_id = tax_id;
        if (vat_condition !== undefined || customerEnabled) partyUpdateData.vat_condition = vatCondition;
        if (exemption_rate !== undefined) partyUpdateData.exemption_rate = exemption_rate;

        await tx.business_parties.update({
          where: { id: partner.party_id },
          data: {
            ...partyUpdateData,
            roles: customer_enabled === undefined ? undefined : {
              upsert: {
                where: { party_id_role: { party_id: partner.party_id, role: 'CUSTOMER' } },
                create: { role: 'CUSTOMER', active: customer_enabled, created_by: userId },
                update: { active: customer_enabled, updated_by: userId },
              },
            },
            party_locations: locations
              ? { deleteMany: {}, create: locations.map((l) => ({ location_id: l.location_id, label: l.label })) }
              : undefined,
            party_contacts: contacts
              ? { deleteMany: {}, create: contacts.map((c) => ({ first_name: c.first_name, last_name: c.last_name, role: c.role, phone: c.phone, email: c.email })) }
              : undefined,
            party_bank_accounts: bank_accounts
              ? { deleteMany: {}, create: bank_accounts.map((b) => ({ cbu: b.cbu, alias: b.alias, bank_name: b.bank_name, account_type: b.account_type, currency: b.currency, description: b.description, holder_name: b.holder_name, is_default: b.is_default ?? false })) }
              : undefined,
          },
        });
      }

      const updated = await tx.partners.update({
        where: { id },
        data: {
          ...normalizedPartnerData,
          updated_at: new Date(),
          updated_by: userId,
        },
      });

      if (partner.party_id) {
        await tx.business_party_roles.upsert({
          where: { party_id_role: { party_id: partner.party_id, role: 'PARTNER' } },
          create: { party_id: partner.party_id, role: 'PARTNER', active: updated.is_active, created_by: userId },
          update: { active: updated.is_active, updated_by: userId },
        });

        if (creditor_enabled !== undefined) {
          await tx.business_party_roles.upsert({
            where: { party_id_role: { party_id: partner.party_id, role: 'CREDITOR' } },
            create: { party_id: partner.party_id, role: 'CREDITOR', active: creditor_enabled, created_by: userId },
            update: { active: creditor_enabled, updated_by: userId },
          });
        }
      }

      if (dto.is_salesperson === false || dto.is_active === false || partnerKind === 'INVESTOR') {
        const settings = await tx.sales_flow_settings.findUnique({ where: { settings_key: 'default' } });
        const assignments = Array.isArray(settings?.default_commission_assignments)
          ? settings.default_commission_assignments as Array<{ seller_type: string; seller_id: string }>
          : [];
        const retained = assignments.filter((assignment) => !(assignment.seller_type === 'PARTNER' && assignment.seller_id === id));
        if (settings && retained.length !== assignments.length) {
          await tx.sales_flow_settings.update({
            where: { settings_key: 'default' },
            data: { default_commission_assignments: retained as any, updated_by: userId, active_from: new Date() },
          });
        }
      }

      return updated;
    });

    const effectiveDateChanged = dto.share_percentage_effective_from !== undefined
      && this.parseShareEffectiveDate(partner.share_percentage_effective_from)?.getTime() !== nextShareEffectiveFrom?.getTime();
    if (partnerKind === 'PARTNER' && nextShareEffectiveFrom && (sharePercentageChanged || effectiveDateChanged)) {
      await syncPartnerShareAssignments(this.prisma, {
        partnerId: id,
        sharePercentage: normalizedPartnerData.share_percentage !== undefined
          ? normalizedPartnerData.share_percentage
          : partner.share_percentage?.toString() ?? null,
        effectiveFrom: nextShareEffectiveFrom,
        previousEffectiveFrom: partner.share_percentage_effective_from,
        userId,
      });
    }
    return updated;
  }

  async findByUserId(userId: string) {
    return this.prisma.partners.findFirst({
      where: { user_id: userId, deleted_at: null, is_active: true, partner_kind: 'PARTNER' },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        is_salesperson: true,
        partner_kind: true,
        is_active: true,
      },
    });
  }

  /**
   * Vincular partner con user existente
   */
  async linkUser(id: string, userId: string) {
    const partner = await this.findOne(id);

    const publicPrisma = this.db.getDefaultClient();
    const user = await publicPrisma.users.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('Usuario no encontrado');

    // Si el partner ya tiene un user vinculado, desvincularlo primero
    if (partner.user_id && partner.user_id !== userId) {
      await publicPrisma.users.update({
        where: { id: partner.user_id },
        data: { partner_id: null },
      });
    }

    await this.prisma.partners.update({
      where: { id },
      data: { user_id: userId },
    });

    await publicPrisma.users.update({
      where: { id: userId },
      data: { partner_id: id },
    });

    return { message: 'Socio vinculado al usuario', partner_id: id, user_id: userId };
  }

  /**
   * Desvincular partner de su user
   */
  async unlinkUser(id: string) {
    const partner = await this.findOne(id);
    if (!partner.user_id) {
      return { message: 'El socio no tiene usuario vinculado' };
    }

    const publicPrisma = this.db.getDefaultClient();

    await this.prisma.partners.update({
      where: { id },
      data: { user_id: null },
    });

    await publicPrisma.users.update({
      where: { id: partner.user_id },
      data: { partner_id: null },
    });

    return { message: 'Socio desvinculado del usuario', partner_id: id };
  }

  async remove(id: string, userId: string) {
    await this.findOne(id);
    return this.prisma.partners.update({
      where: { id },
      data: { deleted_at: new Date(), deleted_by: userId, is_active: false },
    });
  }
}
