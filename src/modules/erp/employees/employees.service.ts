import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { WhatsAppNotificationsService } from '@/modules/notifications/whatsapp-notifications.service';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';
import { validateDocumentNumber } from '@/common/validators/document.validator';
import { assertPartyIdentityIsUnique, assertPartyNameIsUnique } from '@/modules/master-data/business-parties/party-identity.util';
import { normalizePartyVatCondition, requireCommercialVatCondition } from '@/modules/master-data/business-parties/party-vat-condition';
import * as bcrypt from 'bcrypt';

@Injectable()
export class EmployeesService {
  constructor(
    private db: PrismaService,
    private readonly whatsAppNotifications: WhatsAppNotificationsService,
  ) {}
  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  async create(dto: CreateEmployeeDto, userId: string) {
    // Validar que no envíen ambos user_id y create_user
    if (dto.user_id && dto.create_user) {
      throw new BadRequestException('No se puede enviar user_id y create_user al mismo tiempo');
    }

    // Validar formato de documento
    validateDocumentNumber(dto.document_type, dto.document_number);
    validateDocumentNumber(dto.document_type, dto.tax_id);

    await assertPartyIdentityIsUnique(this.prisma, [dto.document_number, dto.tax_id], { partyId: dto.party_id });
    const partyName = dto.party_id ? null : await assertPartyNameIsUnique(this.prisma, dto.business_name || `${dto.first_name} ${dto.last_name}`);
    let existingParty: any = null;
    if (dto.party_id) {
      existingParty = await this.prisma.business_parties.findFirst({
        where: { id: dto.party_id, deleted_at: null },
        select: { id: true, type: true, vat_condition: true },
      });
      if (!existingParty) throw new NotFoundException('business_party no encontrado');
      if (existingParty.type !== 'EMPLOYEE') {
        throw new BadRequestException(`El business_party tiene tipo "${existingParty.type}", se esperaba "EMPLOYEE"`);
      }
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

    // Auto-crear business_party si no se provee party_id
    let partyId = dto.party_id;
    if (partyId) {
      // Validar que el party exista y sea tipo EMPLOYEE
      if (dto.vat_condition !== undefined) {
        await this.prisma.business_parties.update({ where: { id: partyId }, data: { vat_condition: vatCondition } });
      }
    } else {
      const party = await this.prisma.business_parties.create({
        data: {
          type: 'EMPLOYEE',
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

    // Crear employee
    const employee = await this.prisma.employees.create({
      data: {
        party_id: partyId,
        user_id: finalUserId,
        first_name: dto.first_name,
        last_name: dto.last_name,
        document_type: dto.document_type,
        document_number: dto.document_number,
        position: dto.position,
        department: dto.department,
        hire_date: dto.hire_date ? new Date(dto.hire_date) : undefined,
        salary: dto.salary,
        currency_code: dto.currency_code ?? 'USD',
        default_commission_rate: dto.default_commission_rate ?? null,
        is_salesperson: dto.is_salesperson ?? false,
        is_active: dto.is_active ?? true,
        created_by: userId,
      },
    });

    // El alta de RR. HH. también debe dejar el rol común disponible en Terceros.
    await this.prisma.business_party_roles.upsert({
      where: { party_id_role: { party_id: partyId, role: 'EMPLOYEE' } },
      create: { party_id: partyId, role: 'EMPLOYEE', active: dto.is_active ?? true, created_by: userId },
      update: { active: dto.is_active ?? true, updated_by: userId },
    });
    if (dto.customer_enabled) {
      await this.prisma.business_party_roles.upsert({
        where: { party_id_role: { party_id: partyId, role: 'CUSTOMER' } },
        create: { party_id: partyId, role: 'CUSTOMER', active: true, created_by: userId },
        update: { active: true, updated_by: userId },
      });
    }
    if (dto.creditor_enabled) {
      await this.prisma.business_party_roles.upsert({
        where: { party_id_role: { party_id: partyId, role: 'CREDITOR' } },
        create: { party_id: partyId, role: 'CREDITOR', active: true, created_by: userId },
        update: { active: true, updated_by: userId },
      });
    }

    // Bidireccional: actualizar users.employee_id en public
    if (finalUserId) {
      const publicPrisma = this.db.getDefaultClient();
      await publicPrisma.users.update({
        where: { id: finalUserId },
        data: { employee_id: employee.id },
      });
    }

    return employee;
  }

  async findAll() {
    const employees = await this.prisma.employees.findMany({
      where: { deleted_at: null },
      orderBy: { last_name: 'asc' },
      include: { party: { select: { id: true, name: true } } },
    });

    // Cross-DB lookup: resolver usuarios vinculados desde public.users
    const userIds = employees.filter(e => e.user_id).map(e => e.user_id!) as string[];
    const users = userIds.length > 0
      ? await this.db.getDefaultClient().users.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true, active: true },
        })
      : [];
    const userMap = new Map(users.map(u => [u.id, u]));

    return employees.map(e => ({
      ...e,
      user: e.user_id ? (userMap.get(e.user_id) ?? null) : null,
    }));
  }

  async findOne(id: string) {
    const employee = await this.prisma.employees.findFirst({
      where: { id, deleted_at: null },
      include: {
        party: {
          include: {
            roles: true,
            party_locations: { include: { locations: true } },
            party_contacts: true,
            party_bank_accounts: true,
          },
        },
      },
    });
    if (!employee) throw new NotFoundException('Empleado no encontrado');

    // Cross-DB lookup: resolver user desde public.users
    let user = null;
    if (employee.user_id) {
      user = await this.db.getDefaultClient().users.findUnique({
        where: { id: employee.user_id },
        select: { id: true, name: true, email: true, active: true },
      });
    }

    return { ...employee, user };
  }

  async findByUserId(userId: string) {
    const employee = await this.prisma.employees.findFirst({
      where: { user_id: userId, deleted_at: null },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        is_salesperson: true,
        default_commission_rate: true,
        position: true,
        department: true,
      },
    });
    return employee ?? null;
  }

  async update(id: string, dto: UpdateEmployeeDto, userId: string) {
    const employee = await this.findOne(id);

    if (dto.business_name !== undefined && employee.party_id) {
      dto.business_name = await assertPartyNameIsUnique(this.prisma, dto.business_name, employee.party_id, employee.party?.name);
    }

    if (dto.document_type !== undefined || dto.document_number !== undefined) {
      validateDocumentNumber(dto.document_type ?? employee.document_type ?? undefined, dto.document_number ?? employee.document_number ?? undefined);
      await assertPartyIdentityIsUnique(
        this.prisma,
        [dto.document_number ?? employee.document_number],
        { partyId: employee.party_id ?? undefined, employeeId: id },
      );
    }
    if (dto.tax_id !== undefined) {
      validateDocumentNumber(dto.document_type ?? employee.document_type ?? undefined, dto.tax_id);
      await assertPartyIdentityIsUnique(this.prisma, [dto.tax_id], { partyId: employee.party_id ?? undefined, employeeId: id });
    }

    // Extraer campos de business_party del DTO
    const { locations, contacts, bank_accounts, business_name, email, tax_id, vat_condition, exemption_rate, customer_enabled, creditor_enabled, ...employeeData } = dto;
    const currentCustomerEnabled = employee.party?.roles?.some((role: any) => role.role === 'CUSTOMER' && role.active) ?? false;
    const nextCustomerEnabled = customer_enabled ?? currentCustomerEnabled;
    const nextVatCondition = normalizePartyVatCondition(vat_condition !== undefined ? vat_condition : employee.party?.vat_condition);
    if (nextCustomerEnabled) requireCommercialVatCondition(nextVatCondition);

    // Actualizar business_party si hay campos relacionados
    if (employee.party_id && (business_name || email || tax_id || vat_condition !== undefined || exemption_rate !== undefined || locations || contacts || bank_accounts || customer_enabled !== undefined)) {
      const partyUpdateData: Record<string, any> = {};
      if (business_name !== undefined) partyUpdateData.name = business_name;
      if (email !== undefined) partyUpdateData.email = email;
      if (tax_id !== undefined) partyUpdateData.tax_id = tax_id;
      if (vat_condition !== undefined || customer_enabled === true) partyUpdateData.vat_condition = nextVatCondition;
      if (exemption_rate !== undefined) partyUpdateData.exemption_rate = exemption_rate;

      await this.prisma.business_parties.update({
        where: { id: employee.party_id },
        data: {
          ...partyUpdateData,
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

    const updated = await this.prisma.employees.update({
      where: { id },
      data: {
        ...employeeData,
        hire_date: employeeData.hire_date ? new Date(employeeData.hire_date) : undefined,
        updated_at: new Date(),
        updated_by: userId,
      },
    });

    if (employee.party_id) {
      await this.prisma.business_party_roles.upsert({
        where: { party_id_role: { party_id: employee.party_id, role: 'EMPLOYEE' } },
        create: { party_id: employee.party_id, role: 'EMPLOYEE', active: updated.is_active, created_by: userId },
        update: { active: updated.is_active, updated_by: userId },
      });
      if (customer_enabled !== undefined) {
        await this.prisma.business_party_roles.upsert({
          where: { party_id_role: { party_id: employee.party_id, role: 'CUSTOMER' } },
          create: { party_id: employee.party_id, role: 'CUSTOMER', active: customer_enabled, created_by: userId },
          update: { active: customer_enabled, updated_by: userId },
        });
      }
      if (creditor_enabled !== undefined) {
        await this.prisma.business_party_roles.upsert({
          where: { party_id_role: { party_id: employee.party_id, role: 'CREDITOR' } },
          create: { party_id: employee.party_id, role: 'CREDITOR', active: creditor_enabled, created_by: userId },
          update: { active: creditor_enabled, updated_by: userId },
        });
      }
    }

    return updated;
  }

  /**
   * Vincular employee con user existente
   */
  async linkUser(id: string, userId: string) {
    const employee = await this.findOne(id);

    // Validar que el user existe en public
    const publicPrisma = this.db.getDefaultClient();
    const user = await publicPrisma.users.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('Usuario no encontrado');

    // Si el employee ya tiene un user vinculado, desvincularlo primero
    if (employee.user_id && employee.user_id !== userId) {
      await publicPrisma.users.update({
        where: { id: employee.user_id },
        data: { employee_id: null },
      });
    }

    // Vincular: employee.user_id → user, users.employee_id → employee
    await this.prisma.employees.update({
      where: { id },
      data: { user_id: userId },
    });

    await publicPrisma.users.update({
      where: { id: userId },
      data: { employee_id: id },
    });

    return { message: 'Empleado vinculado al usuario', employee_id: id, user_id: userId };
  }

  /**
   * Desvincular employee de su user
   */
  async unlinkUser(id: string) {
    const employee = await this.findOne(id);
    if (!employee.user_id) {
      return { message: 'El empleado no tiene usuario vinculado' };
    }

    const publicPrisma = this.db.getDefaultClient();

    // Limpiar ambos lados
    await this.prisma.employees.update({
      where: { id },
      data: { user_id: null },
    });

    await publicPrisma.users.update({
      where: { id: employee.user_id },
      data: { employee_id: null },
    });

    return { message: 'Empleado desvinculado del usuario', employee_id: id };
  }

  async remove(id: string, userId: string) {
    await this.findOne(id);
    return this.prisma.employees.update({
      where: { id },
      data: { deleted_at: new Date(), deleted_by: userId, is_active: false },
    });
  }
}
