import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { PartyType, Prisma } from '@/generated/prisma/client';
import type { BusinessPartyScope } from '@/access-control/business-party-permissions';
import { PrismaService } from '@/prisma/prisma.service';
import { CreateBusinessPartyDto } from './dto/create-business-party.dto';
import { UpdateBusinessPartyDto } from './dto/update-business-party.dto';
import { AddBusinessPartyLocationDto } from './dto/add-business-party-location.dto';
import { LinkBusinessPartyLocationDto } from './dto/link-business-party-location.dto';
import { validateDocumentNumber } from '@/common/validators/document.validator';
import { assertPartyIdentityIsUnique, assertPartyNameIsUnique } from './party-identity.util';
import { normalizePartyVatCondition, requireCommercialVatCondition } from './party-vat-condition';
import { syncPartnerShareAssignments } from '@/modules/erp/documents-sales/partner-share-assignments.util';

// Campos laborales del DTO que pertenecen al empleados vinculado, no al party
const LABOR_FIELDS = [
  'position',
  'department',
  'hire_date',
  'salary',
  'currency_code',
  'is_salesperson',
  'default_commission_rate',
  'commission_base',
] as const;

const SUPPLIER_PARTY: Prisma.business_partiesWhereInput = {
  OR: [{ type: 'SUPPLIER' }, { roles: { some: { role: 'SUPPLIER', active: true } } }],
};

const PARTY_VISIBLE_WITHOUT_SUPPLIER_ACCESS: Prisma.business_partiesWhereInput = {
  OR: [
    { NOT: SUPPLIER_PARTY },
    { type: 'CUSTOMER' },
    { roles: { some: { role: 'CUSTOMER', active: true } } },
  ],
};

type PartyWithRoles = { type: PartyType; roles: { role: PartyType; active: boolean }[] };

const COMMERCIAL_SCOPE_TYPES: Record<Exclude<BusinessPartyScope, 'all' | 'without-suppliers'>, PartyType[]> = {
  customers: ['CUSTOMER'],
  suppliers: ['SUPPLIER'],
  'customers-and-suppliers': ['CUSTOMER', 'SUPPLIER'],
};

function allowsPartyType(scope: BusinessPartyScope, type: string) {
  if (scope === 'all') return true;
  if (scope === 'without-suppliers') return type !== 'SUPPLIER';
  return COMMERCIAL_SCOPE_TYPES[scope].some(allowed => allowed === type);
}

function partyTypeFilter(types: PartyType[]): Prisma.business_partiesWhereInput {
  return { OR: [{ type: { in: types } }, { roles: { some: { role: { in: types }, active: true } } }] };
}

function partyScopeFilter(scope: BusinessPartyScope): Prisma.business_partiesWhereInput {
  if (scope === 'all') return {};
  if (scope === 'without-suppliers') return PARTY_VISIBLE_WITHOUT_SUPPLIER_ACCESS;
  return partyTypeFilter(COMMERCIAL_SCOPE_TYPES[scope]);
}

function hasPartyRole(party: PartyWithRoles, role: PartyType) {
  return party.type === role || party.roles.some(entry => entry.role === role && entry.active);
}

function partyMatchesScope(scope: BusinessPartyScope, party: PartyWithRoles) {
  if (scope === 'all') return true;
  if (scope === 'without-suppliers') return !hasPartyRole(party, 'SUPPLIER') || hasPartyRole(party, 'CUSTOMER');
  return COMMERCIAL_SCOPE_TYPES[scope].some(role => hasPartyRole(party, role));
}

function visibleParty<T extends PartyWithRoles>(scope: BusinessPartyScope, party: T) {
  if (scope === 'all') return party;
  const roles = party.roles.filter(entry => allowsPartyType(scope, entry.role));
  const activeRole = roles.find(entry => entry.active)?.role;
  const type = allowsPartyType(scope, party.type) ? party.type : activeRole ?? party.type;
  return { ...party, type, roles };
}

function assertPartyType(scope: BusinessPartyScope, type: string) {
  if (!allowsPartyType(scope, type)) {
    throw new ForbiddenException('No tenés permiso para acceder a este tipo de tercero.');
  }
}

@Injectable()
export class BusinessPartiesService {
  constructor(private db: PrismaService) {}

  // Getter privado para reutilizar en todos los métodos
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

  private validateCommercialVatCondition(
    type: string,
    vatCondition?: string | null,
    customerEnabled = false,
  ) {
    if (type === 'CUSTOMER' || type === 'SUPPLIER' || customerEnabled) requireCommercialVatCondition(vatCondition);
  }

  // ✅ CREATE con relaciones + auto-creación de employee/partner
  async create(data: CreateBusinessPartyDto, scope: BusinessPartyScope = 'all', readScope = scope) {
    assertPartyType(scope, data.type);
    const name = await assertPartyNameIsUnique(this.prisma, data.name);
    const taxId = data.type === 'TAX_AUTHORITY' ? null : data.tax_id?.trim() || null;
    const documentType = data.type === 'TAX_AUTHORITY' ? null : data.document_type?.trim() || null;
    validateDocumentNumber(documentType ?? undefined, taxId ?? undefined);
    await assertPartyIdentityIsUnique(this.prisma, [taxId]);
    const vatCondition = normalizePartyVatCondition(data.vat_condition);
    const customerEnabled = (data.type === 'EMPLOYEE' || data.type === 'PARTNER') && data.customer_enabled === true;
    this.validateCommercialVatCondition(data.type, vatCondition, customerEnabled);

    const laborData = this.pickLaborFields(data);
    const {
      locations, contacts, bank_accounts, first_name, last_name,
      position, department, hire_date, salary, currency_code, is_salesperson,
      default_commission_rate, commission_base, customer_enabled, creditor_enabled,
      partner_kind, share_percentage, capital_contributed, share_percentage_effective_from,
      ...partyData
    } = data;

    if (data.type === 'PARTNER' && (partner_kind ?? 'PARTNER') === 'PARTNER') {
      this.validateSharePercentage(share_percentage);
    }
    const partnerShareEffectiveFrom = data.type === 'PARTNER' && (partner_kind ?? 'PARTNER') === 'PARTNER'
      ? share_percentage_effective_from
        ? new Date(`${share_percentage_effective_from.slice(0, 10)}T00:00:00.000Z`)
        : Number(share_percentage) > 0 ? new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`) : null
      : null;

    const party = await this.prisma.business_parties.create({
      data: {
        ...partyData,
        name,
        tax_id: taxId,
        document_type: documentType,
        vat_condition: vatCondition,

        party_locations: locations
          ? {
              create: locations.map((l) => ({
                location_id: l.location_id,
                label: l.label,
              })),
            }
          : undefined,

        party_contacts: contacts
          ? {
              create: contacts.map((c) => ({
                first_name: c.first_name,
                last_name: c.last_name,
                role: c.role,
                phone: c.phone,
                email: c.email,
              })),
            }
          : undefined,

        party_bank_accounts: bank_accounts
          ? {
              create: bank_accounts.map((b) => ({
                cbu: b.cbu,
                alias: b.alias,
                bank_name: b.bank_name,
                account_type: b.account_type,
                currency: b.currency,
                description: b.description,
                holder_name: b.holder_name,
                is_default: b.is_default ?? false,
              })),
            }
          : undefined,
      },

      include: this.fullInclude(),
    });

    // Auto-crear employee o partner si el tipo lo indica
    if (party.type === 'EMPLOYEE') {
      const nameParts = party.name.split(' ');
      const firstName = first_name || nameParts[0] || party.name;
      const lastName = last_name || nameParts.slice(1).join(' ') || '';

      const employee = await this.prisma.employees.create({
        data: {
          party_id: party.id,
          first_name: firstName,
          last_name: lastName,
          document_type: party.document_type ?? undefined,
          document_number: party.tax_id,
          currency_code: 'USD',
          is_active: party.active,
          created_by: party.created_by,
        },
      });

      // Aplicar datos laborales provistos en el payload (si vienen)
      const employeeData = this.buildEmployeeUpdate(laborData);
      if (Object.keys(employeeData).length > 0) {
        await this.prisma.employees.update({ where: { id: employee.id }, data: employeeData });
      }
    }

    if (party.type === 'PARTNER') {
      const nameParts = party.name.split(' ');
      const firstName = first_name || nameParts[0] || party.name;
      const lastName = last_name || nameParts.slice(1).join(' ') || '';

      const partnerKind = partner_kind ?? 'PARTNER';
      const isPartnerSalesperson = partnerKind === 'PARTNER' && (is_salesperson ?? false);

      const createdPartner = await this.prisma.partners.create({
        data: {
          party_id: party.id,
          first_name: firstName,
          last_name: lastName,
          partner_kind: partnerKind,
          document_type: party.document_type ?? undefined,
          document_number: party.tax_id,
          share_percentage: partnerKind === 'PARTNER' && share_percentage != null && share_percentage !== '' ? String(share_percentage) : null,
          share_percentage_effective_from: partnerKind === 'PARTNER' && Number(share_percentage) > 0 ? partnerShareEffectiveFrom : null,
          capital_contributed: partnerKind === 'PARTNER' && capital_contributed != null && capital_contributed !== '' ? String(capital_contributed) : null,
          is_salesperson: isPartnerSalesperson,
          default_commission_rate: isPartnerSalesperson && default_commission_rate != null ? String(default_commission_rate) : null,
          commission_base: commission_base ?? 'INVOICED',
          is_active: party.active,
          created_by: party.created_by,
        },
      });
      if (partnerKind === 'PARTNER' && Number(share_percentage) > 0 && partnerShareEffectiveFrom) {
        await syncPartnerShareAssignments(this.prisma, {
          partnerId: createdPartner.id,
          sharePercentage: share_percentage ?? null,
          effectiveFrom: partnerShareEffectiveFrom,
        });
      }
    }

    await this.prisma.business_party_roles.upsert({
      where: { party_id_role: { party_id: party.id, role: party.type } },
      create: { party_id: party.id, role: party.type, active: party.active, created_by: party.created_by },
      update: { active: party.active, updated_by: party.updated_by },
    });
    if (customerEnabled) {
      await this.prisma.business_party_roles.upsert({
        where: { party_id_role: { party_id: party.id, role: 'CUSTOMER' } },
        create: { party_id: party.id, role: 'CUSTOMER', active: party.type === 'PARTNER' || party.active, created_by: party.created_by },
        update: { active: party.type === 'PARTNER' || party.active, updated_by: party.updated_by },
      });
    }
    if (creditor_enabled && data.type !== 'CREDITOR') {
      await this.prisma.business_party_roles.upsert({
        where: { party_id_role: { party_id: party.id, role: 'CREDITOR' } },
        create: { party_id: party.id, role: 'CREDITOR', active: true, created_by: party.created_by },
        update: { active: true, updated_by: party.updated_by },
      });
    }

    return this.findOne(party.id, readScope);
  }

  // ✅ FIND ALL
  async findAll(type?: string, scope: BusinessPartyScope = 'all') {
    if (type) assertPartyType(scope, type);
    const constraints = scope === 'all' ? [] : [partyScopeFilter(scope)];
    if (type) constraints.push(partyTypeFilter([type as PartyType]));

    const parties = await this.prisma.business_parties.findMany({
      where: { deleted_at: null, AND: constraints },
      orderBy: { created_at: 'desc' },
      include: this.fullInclude(),
    });
    return scope === 'all' ? parties : parties.map(party => visibleParty(scope, party));
  }

  async search(query: string, types: string[] = [], requestedLimit = 30, scope: BusinessPartyScope = 'all') {
    const term = query.trim();
    const limit = Math.min(Math.max(requestedLimit, 1), 100);
    const visibleTypes = types.filter(type => allowsPartyType(scope, type)) as PartyType[];
    if (types.length && !visibleTypes.length) assertPartyType(scope, types[0]);

    const parties = await this.prisma.business_parties.findMany({
      where: {
        active: true,
        deleted_at: null,
        AND: [
          ...(scope === 'all' ? [] : [partyScopeFilter(scope)]),
          ...(visibleTypes.length ? [partyTypeFilter(visibleTypes)] : []),
          ...(term
            ? [{
                OR: [
                  { name: { contains: term, mode: 'insensitive' as const } },
                  { business_names: { contains: term, mode: 'insensitive' as const } },
                  { tax_id: { contains: term, mode: 'insensitive' as const } },
                  { email: { contains: term, mode: 'insensitive' as const } },
                ],
              }]
            : []),
        ],
      },
      take: limit,
      orderBy: { name: 'asc' },
      select: {
        id: true,
        type: true,
        name: true,
        business_names: true,
        tax_id: true,
        email: true,
        vat_condition: true,
        exemption_rate: true,
        active: true,
        roles: { select: { id: true, role: true, active: true } },
      },
    });
    return scope === 'all' ? parties : parties.map(party => visibleParty(scope, party));
  }

  // ✅ FIND ONE
  async findOne(id: string, scope: BusinessPartyScope = 'all') {
    const party = await this.prisma.business_parties.findUnique({
      where: scope === 'all' ? { id } : { id, deleted_at: null, ...partyScopeFilter(scope) },
      include: this.fullInclude(),
    });

    if (!party) throw new NotFoundException('Business party not found');
    if (!allowsPartyType(scope, party.type)) return visibleParty(scope, party);

    // El empleado vinculado (solo para type EMPLOYEE) + su usuario de acceso (cross-DB)
    if (party.type === 'EMPLOYEE') {
      const employee = await this.prisma.employees.findFirst({
        where: { party_id: id, deleted_at: null },
        select: {
          id: true,
          user_id: true,
          first_name: true,
          last_name: true,
          position: true,
          department: true,
          hire_date: true,
          salary: true,
          currency_code: true,
          is_salesperson: true,
          default_commission_rate: true,
          commission_base: true,
          is_active: true,
        },
      });
      if (employee?.user_id) {
        (employee as any).user = await this.db
          .getDefaultClient()
          .users.findUnique({
            where: { id: employee.user_id },
            select: { id: true, name: true, email: true, active: true },
          });
      }
      (party as any).employee = employee ?? null;
    }

    if (party.type === 'PARTNER') {
      const partner = await this.prisma.partners.findFirst({
        where: { party_id: id, deleted_at: null },
        select: {
          id: true,
          first_name: true,
          last_name: true,
          partner_kind: true,
          share_percentage: true,
          share_percentage_effective_from: true,
          capital_contributed: true,
          is_salesperson: true,
          default_commission_rate: true,
          commission_base: true,
          is_active: true,
        },
      });
      (party as any).partner = partner ?? null;
    }

    return visibleParty(scope, party);
  }

  // ✅ UPDATE (con sync de relaciones)
  async update(id: string, data: UpdateBusinessPartyDto, scope: BusinessPartyScope = 'all', readScope = scope) {
    if (data.type) assertPartyType(scope, data.type);
    const current = await this.findOne(id);
    if (scope !== 'all' && (current.deleted_at || !partyMatchesScope(scope, current))) {
      throw new NotFoundException('Business party not found');
    }
    const commercialEdit = scope !== 'all' && scope !== 'without-suppliers';
    const changesType = data.type && data.type !== current.type;
    if (!allowsPartyType(scope, current.type) || (commercialEdit && changesType)) {
      if (current.type !== 'CUSTOMER' && current.type !== 'SUPPLIER') assertPartyType(scope, current.type);
      if (data.type && !hasPartyRole(current, data.type)) {
        throw new ForbiddenException('Editar una ficha comercial no permite asignarle otro tipo.');
      }
      // Editing the secondary commercial role must preserve the record's primary type.
      data = { ...data, type: undefined };
    }
    const name = await assertPartyNameIsUnique(this.prisma, data.name ?? current.name, id, current.name);
    const type = data.type ?? current.type;
    const taxId = type === 'TAX_AUTHORITY' ? null : data.tax_id !== undefined ? data.tax_id?.trim() || null : current.tax_id;
    const documentType = type === 'TAX_AUTHORITY' ? null : data.document_type !== undefined ? data.document_type?.trim() || null : current.document_type;
    if (taxId !== current.tax_id) {
      await assertPartyIdentityIsUnique(this.prisma, [taxId], { partyId: id });
    }
    validateDocumentNumber(documentType ?? undefined, taxId ?? undefined);
    const vatCondition = normalizePartyVatCondition(
      data.vat_condition !== undefined ? data.vat_condition : current.vat_condition,
    );
    const hasActiveCustomerRole = current.roles?.some(
      (role) => role.role === 'CUSTOMER' && role.active,
    ) ?? false;
    const supportsInternalCustomer = type === 'EMPLOYEE' || type === 'PARTNER';
    const customerEnabled = supportsInternalCustomer && (data.customer_enabled ?? hasActiveCustomerRole);
    this.validateCommercialVatCondition(type, vatCondition, customerEnabled);

    const laborData = this.pickLaborFields(data);
    const {
      locations, contacts, bank_accounts, first_name, last_name,
      position, department, hire_date, salary, currency_code, is_salesperson,
      default_commission_rate, commission_base, customer_enabled, creditor_enabled,
      partner_kind, share_percentage, capital_contributed, share_percentage_effective_from,
      ...partyData
    } = data;

    const updated = await this.prisma.business_parties.update({
      where: { id },
      data: {
        ...partyData,
        name,
        tax_id: taxId,
        document_type: documentType,
        vat_condition: vatCondition,
        // 🔥 LOCATIONS sync
        party_locations: locations
          ? {
              deleteMany: {},
              create: locations.map((l) => ({
                location_id: l.location_id,
                label: l.label,
              })),
            }
          : undefined,

        // 🔥 CONTACTS sync
        party_contacts: contacts
          ? {
              deleteMany: {},
              create: contacts.map((c) => ({
                first_name: c.first_name,
                last_name: c.last_name,
                role: c.role,
                phone: c.phone,
                email: c.email,
              })),
            }
          : undefined,

        // 🔥 BANK ACCOUNTS sync
        party_bank_accounts: bank_accounts
          ? {
              deleteMany: {},
              create: bank_accounts.map((b) => ({
                cbu: b.cbu,
                alias: b.alias,
                bank_name: b.bank_name,
                account_type: b.account_type,
                currency: b.currency,
                description: b.description,
                holder_name: b.holder_name,
                is_default: b.is_default ?? false,
              })),
            }
          : undefined,
      },

      include: this.fullInclude(),
    });

    // 🔥 EMPLOYEE sync: persistir datos laborales en el empleado vinculado
    if (updated.type === 'EMPLOYEE') {
      if (data.tax_id !== undefined || data.document_type !== undefined) {
        await this.prisma.employees.updateMany({
          where: { party_id: id, deleted_at: null },
          data: {
            ...(data.tax_id !== undefined ? { document_number: data.tax_id } : {}),
            ...(data.document_type !== undefined ? { document_type: data.document_type } : {}),
          },
        });
      }
      const employeeData = this.buildEmployeeUpdate(laborData);
      if (first_name !== undefined) employeeData.first_name = first_name;
      if (last_name !== undefined) employeeData.last_name = last_name;
      if (Object.keys(employeeData).length > 0) {
        const employee = await this.prisma.employees.findFirst({
          where: { party_id: id, deleted_at: null },
          select: { id: true },
        });
        if (employee) {
          await this.prisma.employees.update({ where: { id: employee.id }, data: employeeData });
        }
      }

      if (data.name !== undefined && first_name === undefined && last_name === undefined) {
        const employee = await this.prisma.employees.findFirst({
          where: { party_id: id, deleted_at: null },
          select: { id: true },
        });
        if (employee) {
          const nameParts = updated.name.split(' ');
          await this.prisma.employees.update({
            where: { id: employee.id },
            data: { first_name: nameParts[0] ?? updated.name, last_name: nameParts.slice(1).join(' ') },
          });
        }
      }

    }

    if (updated.type === 'PARTNER' && (data.tax_id !== undefined || data.document_type !== undefined)) {
      await this.prisma.partners.updateMany({
        where: { party_id: id, deleted_at: null },
        data: {
          ...(data.tax_id !== undefined ? { document_number: data.tax_id } : {}),
          ...(data.document_type !== undefined ? { document_type: data.document_type } : {}),
        },
      });
    }

    if (updated.type === 'PARTNER') {
      const currentPartner = await this.prisma.partners.findFirst({
        where: { party_id: id, deleted_at: null },
      });
      const nextPartnerKind = partner_kind ?? currentPartner?.partner_kind ?? 'PARTNER';
      if (nextPartnerKind === 'PARTNER') this.validateSharePercentage(share_percentage);
      const nextSharePercentage = share_percentage === undefined
        ? Number(currentPartner?.share_percentage ?? 0)
        : Number(share_percentage ?? 0);
      const sharePercentageChanged = share_percentage !== undefined
        && nextSharePercentage !== Number(currentPartner?.share_percentage ?? 0);
      const effectiveFromInput = share_percentage_effective_from !== undefined
        ? share_percentage_effective_from
        : currentPartner?.share_percentage_effective_from;
      const nextShareEffectiveFrom = effectiveFromInput
        ? effectiveFromInput instanceof Date
          ? new Date(Date.UTC(effectiveFromInput.getUTCFullYear(), effectiveFromInput.getUTCMonth(), effectiveFromInput.getUTCDate()))
          : new Date(`${String(effectiveFromInput).slice(0, 10)}T00:00:00.000Z`)
        : null;
      if (nextPartnerKind === 'PARTNER' && sharePercentageChanged && !nextShareEffectiveFrom) {
        throw new BadRequestException('Indicá desde qué fecha rige el nuevo porcentaje de participación.');
      }
      if (nextPartnerKind === 'PARTNER' && nextSharePercentage > 0 && (!nextShareEffectiveFrom || Number.isNaN(nextShareEffectiveFrom.getTime()))) {
        throw new BadRequestException('Indicá desde qué fecha aplica la participación societaria.');
      }
      const previousShareEffectiveFrom = currentPartner?.share_percentage_effective_from ?? null;
      const effectiveDateChanged = share_percentage_effective_from !== undefined
        && (previousShareEffectiveFrom?.getTime() ?? null) !== (nextShareEffectiveFrom?.getTime() ?? null);

      const nameParts = updated.name.split(' ');
      const partnerData: Record<string, any> = {
        first_name: first_name ?? currentPartner?.first_name ?? nameParts[0] ?? updated.name,
        last_name: last_name ?? currentPartner?.last_name ?? nameParts.slice(1).join(' '),
        is_active: updated.active,
        ...(data.document_type !== undefined ? { document_type: data.document_type } : {}),
        ...(data.tax_id !== undefined ? { document_number: data.tax_id } : {}),
      };

      if (partner_kind !== undefined || !currentPartner) partnerData.partner_kind = nextPartnerKind;
      if (nextPartnerKind === 'INVESTOR') {
        Object.assign(partnerData, {
          partner_kind: 'INVESTOR',
          share_percentage: null,
          share_percentage_effective_from: null,
          capital_contributed: null,
          is_salesperson: false,
          default_commission_rate: null,
        });
      } else {
        if (share_percentage !== undefined) partnerData.share_percentage = share_percentage == null || share_percentage === '' ? null : String(share_percentage);
        if (share_percentage_effective_from !== undefined || (!currentPartner && nextSharePercentage > 0)) {
          partnerData.share_percentage_effective_from = nextShareEffectiveFrom
            ?? new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
        }
        if (capital_contributed !== undefined) partnerData.capital_contributed = capital_contributed == null || capital_contributed === '' ? null : String(capital_contributed);
        if (is_salesperson !== undefined) partnerData.is_salesperson = is_salesperson;
        if (default_commission_rate !== undefined && (is_salesperson ?? currentPartner?.is_salesperson)) {
          partnerData.default_commission_rate = default_commission_rate == null ? null : String(default_commission_rate);
        }
        if (commission_base !== undefined) partnerData.commission_base = commission_base;
      }

      if (currentPartner) {
        await this.prisma.partners.update({ where: { id: currentPartner.id }, data: partnerData });
      } else {
        const createdPartner = await this.prisma.partners.create({
          data: {
            ...partnerData,
            party_id: id,
            document_type: data.document_type ?? updated.document_type,
            document_number: data.tax_id ?? updated.tax_id,
            share_percentage: partnerData.share_percentage ?? null,
            share_percentage_effective_from: partnerData.share_percentage_effective_from ?? null,
            capital_contributed: partnerData.capital_contributed ?? null,
            is_salesperson: partnerData.is_salesperson ?? false,
            default_commission_rate: partnerData.default_commission_rate ?? null,
            commission_base: partnerData.commission_base ?? 'INVOICED',
            created_by: updated.created_by,
          },
        });
        if (nextPartnerKind === 'PARTNER' && nextSharePercentage > 0 && nextShareEffectiveFrom) {
          await syncPartnerShareAssignments(this.prisma, {
            partnerId: createdPartner.id,
            sharePercentage: createdPartner.share_percentage?.toString() ?? null,
            effectiveFrom: createdPartner.share_percentage_effective_from ?? nextShareEffectiveFrom,
          });
        }
      }

      if (currentPartner && nextPartnerKind === 'PARTNER' && nextShareEffectiveFrom && (sharePercentageChanged || effectiveDateChanged)) {
        await syncPartnerShareAssignments(this.prisma, {
          partnerId: currentPartner.id,
          sharePercentage: partnerData.share_percentage !== undefined
            ? partnerData.share_percentage
            : currentPartner.share_percentage?.toString() ?? null,
          effectiveFrom: nextShareEffectiveFrom,
          previousEffectiveFrom: previousShareEffectiveFrom,
        });
      }
    }

    await this.prisma.business_party_roles.upsert({
      where: { party_id_role: { party_id: id, role: updated.type } },
      create: { party_id: id, role: updated.type, active: updated.active },
      update: { active: updated.active },
    });

    if (supportsInternalCustomer && customer_enabled !== undefined) {
      await this.prisma.business_party_roles.upsert({
        where: { party_id_role: { party_id: id, role: 'CUSTOMER' } },
        create: { party_id: id, role: 'CUSTOMER', active: customerEnabled },
        update: { active: customerEnabled },
      });
    }

    if (creditor_enabled !== undefined) {
      await this.prisma.business_party_roles.upsert({
        where: { party_id_role: { party_id: id, role: 'CREDITOR' } },
        create: { party_id: id, role: 'CREDITOR', active: creditor_enabled },
        update: { active: creditor_enabled },
      });
    }

    // Devolver findOne para incluir employee + user
    return this.findOne(id, readScope);
  }

  // ✅ SOFT DELETE
  async remove(id: string, scope: BusinessPartyScope = 'all') {
    const party = await this.findOne(id);
    assertPartyType(scope, party.type);
    for (const role of party.roles) {
      if (role.active) assertPartyType(scope, role.role);
    }

    return this.prisma.business_parties.update({
      where: { id },
      data: { active: false },
    });
  }

  async addLocation(partyId: string, dto: AddBusinessPartyLocationDto) {
    if (!dto.address.trim()) throw new BadRequestException('La dirección es obligatoria.');
    const partyExists = await this.prisma.business_parties.findUnique({
      where: { id: partyId },
      select: { id: true },
    });
    if (!partyExists) throw new NotFoundException('No se encontró el cliente seleccionado.');

    return this.prisma.party_locations.create({
      data: {
        label: dto.label?.trim() || null,
        business_parties: { connect: { id: partyId } },
        locations: {
          create: {
            address: dto.address.trim(),
            city: dto.city?.trim() || null,
            province: dto.province?.trim() || null,
            country: dto.country?.trim() || null,
            postal_code: dto.postalCode?.trim() || null,
          },
        },
      },
      include: { locations: true },
    });
  }

  async linkLocation(partyId: string, dto: LinkBusinessPartyLocationDto) {
    const partyExists = await this.prisma.business_parties.findUnique({
      where: { id: partyId },
      select: { id: true },
    });
    if (!partyExists) throw new NotFoundException('No se encontró el cliente seleccionado.');

    const locationExists = await this.prisma.locations.findFirst({
      where: { id: dto.location_id, deleted_at: null },
      select: { id: true },
    });
    if (!locationExists) throw new NotFoundException('No se encontró la ubicación seleccionada.');

    const existingLink = await this.prisma.party_locations.findFirst({
      where: { party_id: partyId, location_id: dto.location_id, deleted_at: null },
      include: { locations: true },
    });
    if (existingLink) return existingLink;

    return this.prisma.party_locations.create({
      data: {
        party_id: partyId,
        location_id: dto.location_id,
        label: dto.label?.trim() || null,
      },
      include: { locations: true },
    });
  }

  // 🔥 INCLUDE CENTRALIZADO (clave para frontend)
  private fullInclude() {
    return {
      party_locations: {
        include: {
          locations: true,
        },
      },
      party_contacts: true,
      party_bank_accounts: true,
      roles: true,
      employees: {
        where: { deleted_at: null },
        select: { is_salesperson: true },
      },
      partners: {
        where: { deleted_at: null },
        select: { is_salesperson: true, partner_kind: true },
      },
    };
  }

  // Extrae los campos laborales presentes en el payload (pueden faltar)
  private pickLaborFields(data: Record<string, any>): Partial<Record<(typeof LABOR_FIELDS)[number], any>> {
    const picked: any = {};
    for (const field of LABOR_FIELDS) {
      if (data[field] !== undefined) {
        picked[field] = data[field];
      }
    }
    return picked;
  }

  // Convierte campos laborales del DTO en data para prisma.employees.update
  private buildEmployeeUpdate(laborData: Record<string, any>) {
    const data: Record<string, any> = {};
    if (laborData.position !== undefined) data.position = laborData.position;
    if (laborData.department !== undefined) data.department = laborData.department;
    if (laborData.hire_date !== undefined) {
      data.hire_date = laborData.hire_date ? new Date(laborData.hire_date) : null;
    }
    if (laborData.salary !== undefined) {
      data.salary = laborData.salary === '' || laborData.salary === null ? null : String(laborData.salary);
    }
    if (laborData.currency_code !== undefined) data.currency_code = laborData.currency_code;
    if (laborData.is_salesperson !== undefined) data.is_salesperson = laborData.is_salesperson;
    if (laborData.default_commission_rate !== undefined) {
      data.default_commission_rate =
        laborData.default_commission_rate === null ? null : String(laborData.default_commission_rate);
    }
    if (laborData.commission_base !== undefined) data.commission_base = laborData.commission_base;
    return data;
  }
}
