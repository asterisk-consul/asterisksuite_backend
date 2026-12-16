import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';

type GroupInput = { name: string; employee_ids: string[]; partner_ids: string[] };

@Injectable()
export class SellerGroupsService {
  constructor(private readonly db: PrismaService) {}

  private client() { return this.db.getClientForCurrentContext(); }

  async list() {
    const db = this.client();
    const groups = await db.seller_groups.findMany({
      orderBy: { name: 'asc' },
      include: { members: { include: {
        employee: { select: { id: true, first_name: true, last_name: true } },
        partner: { select: { id: true, first_name: true, last_name: true } },
      } } },
    });
    return groups.map(group => ({
      id: group.id, code: group.code, name: group.name,
      members: group.members.flatMap(member => {
        const person = member.employee ?? member.partner;
        return person ? [{ id: person.id, type: member.employee ? 'EMPLOYEE' : 'PARTNER',
          name: (person.first_name + ' ' + person.last_name).trim() }] : [];
      }),
    }));
  }

  async sellers(search = '') {
    const db = this.client();
    const term = search.trim().slice(0, 100);
    const nameFilter = term.split(/\s+/).filter(Boolean).map(part => ({ OR: [
      { first_name: { contains: part, mode: 'insensitive' as const } },
      { last_name: { contains: part, mode: 'insensitive' as const } },
    ] }));
    const [employees, partners] = await Promise.all([
      db.employees.findMany({
        where: { deleted_at: null, AND: nameFilter, OR: [
          { is_salesperson: true }, { sales_ordenes: { some: {} } }, { seller_group_members: { some: {} } },
        ] },
        select: { id: true, first_name: true, last_name: true, seller_group_members: { select: { group_id: true } } },
        orderBy: [{ last_name: 'asc' }, { first_name: 'asc' }], take: 100,
      }),
      db.partners.findMany({
        where: { deleted_at: null, AND: nameFilter, OR: [
          { is_salesperson: true }, { sales_ordenes: { some: {} } }, { seller_group_members: { some: {} } },
        ] },
        select: { id: true, first_name: true, last_name: true, seller_group_members: { select: { group_id: true } } },
        orderBy: [{ last_name: 'asc' }, { first_name: 'asc' }], take: 100,
      }),
    ]);
    return [
      ...employees.map(p => ({ ...p, type: 'EMPLOYEE' as const })),
      ...partners.map(p => ({ ...p, type: 'PARTNER' as const })),
    ].map(p => ({ id: p.id, type: p.type, name: (p.first_name + ' ' + p.last_name).trim(),
      group_id: p.seller_group_members[0]?.group_id ?? null }));
  }

  async save(input: GroupInput, id?: string) {
    const name = input.name.trim();
    const code = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 80);
    if (!code) throw new BadRequestException('Ingresá un nombre de grupo válido.');
    const employeeIds = [...new Set(input.employee_ids)];
    const partnerIds = [...new Set(input.partner_ids)];
    const db = this.client();
    try {
      await db.$transaction(async tx => {
        if (id && !await tx.seller_groups.findUnique({ where: { id }, select: { id: true } })) {
          throw new NotFoundException('Grupo inexistente.');
        }
        const [employees, partners] = await Promise.all([
          tx.employees.count({ where: { id: { in: employeeIds }, deleted_at: null } }),
          tx.partners.count({ where: { id: { in: partnerIds }, deleted_at: null } }),
        ]);
        if (employees !== employeeIds.length || partners !== partnerIds.length) {
          throw new BadRequestException('Hay vendedores inexistentes o eliminados.');
        }
        const occupied = await tx.seller_group_members.findFirst({ where: {
          ...(id ? { group_id: { not: id } } : {}),
          OR: [{ employee_id: { in: employeeIds } }, { partner_id: { in: partnerIds } }],
        }, select: { id: true } });
        if (occupied) throw new ConflictException('Un vendedor ya pertenece a otro grupo. Quitalo de ese grupo primero.');
        const group = id
          ? await tx.seller_groups.update({ where: { id }, data: { name } })
          : await tx.seller_groups.create({ data: { name, code } });
        if (id) await tx.seller_group_members.deleteMany({ where: { group_id: id } });
        const members = [
          ...employeeIds.map(employee_id => ({ group_id: group.id, employee_id })),
          ...partnerIds.map(partner_id => ({ group_id: group.id, partner_id })),
        ];
        if (members.length) await tx.seller_group_members.createMany({ data: members });
      });
    } catch (error: any) {
      if (error?.code === 'P2002') throw new ConflictException('El código del grupo o un vendedor ya está asignado.');
      throw error;
    }
    return { ok: true };
  }

  async remove(id: string) {
    const result = await this.client().seller_groups.deleteMany({ where: { id } });
    if (!result.count) throw new NotFoundException('Grupo inexistente.');
    return { ok: true };
  }
}
