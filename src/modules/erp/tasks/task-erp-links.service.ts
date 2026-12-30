import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { requestContext } from '@/common/context/request-context';
import { DocumentAccessService } from '@/access-control/services/document-access.service';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { recordTaskHistory } from './task-history';
import type { CreateTaskErpLinkDto, TaskErpLinkCandidatesQueryDto } from './dto/task.dto';

export type TaskErpRecordType = 'SALES_QUOTE' | 'SALES_ORDER' | 'SALES_INVOICE' | 'PAYMENT' | 'CHECK';

type TaskErpRecord = {
  id: string;
  type: TaskErpRecordType;
  title: string;
  status: string;
  date: Date | null;
  href: string | null;
  party_id: string | null;
  party_name: string | null;
  amount?: string | null;
  paid_amount?: string | null;
  delivery_date?: Date | null;
  currency_code?: string | null;
  linked_tasks?: TaskErpLinkedTask[];
  already_linked_to_current_task?: boolean;
};

type TaskErpLinkedTask = {
  id: string;
  title: string;
  task_number: number;
  task_key: string;
  board_id: string;
  board_name: string;
  column_name: string;
  completed: boolean;
  linked_at: Date;
};

const RECORD_LABELS: Record<TaskErpRecordType, string> = {
  SALES_QUOTE: 'Presupuesto',
  SALES_ORDER: 'Orden de venta',
  SALES_INVOICE: 'Factura de venta',
  PAYMENT: 'Pago o cobro',
  CHECK: 'Cheque',
};

const DOCUMENT_STATUSES: Record<'QUOTE' | 'ORDER' | 'INVOICE', Record<number, string>> = {
  QUOTE: { 0: 'Borrador', 1: 'Enviado', 2: 'Aprobado', 3: 'Rechazado', 4: 'Vencido', 5: 'Convertido', 6: 'Anulado' },
  ORDER: { 0: 'Borrador', 1: 'Aprobada', 2: 'En preparación', 3: 'Lista para despacho', 4: 'Parcial entregada', 5: 'Entregada', 6: 'Facturada', 7: 'Cerrada', 8: 'Cancelada' },
  INVOICE: { 0: 'Borrador', 1: 'Pendiente', 2: 'Confirmada', 3: 'Anulada' },
};
const PAYMENT_STATUSES: Record<string, string> = { DRAFT: 'Borrador', CONFIRMED: 'Confirmado', PAID: 'Pagado', REVERSED: 'Revertido', CANCELLED: 'Cancelado' };
const CHECK_STATUSES: Record<string, string> = { PENDING: 'Pendiente', CONFIRMED: 'Confirmado', CLEARED: 'Debitado', BOUNCED: 'Rechazado', CANCELLED: 'Anulado' };

function isTaskErpRecordType(value: string): value is TaskErpRecordType {
  return Object.hasOwn(RECORD_LABELS, value);
}

@Injectable()
export class TaskErpLinksService {
  constructor(
    private readonly db: PrismaService,
    private readonly documentAccess: DocumentAccessService,
    private readonly permissionContexts: PermissionContextBuilder,
  ) {}

  private get prisma() {
    const context = requestContext.getStore();
    if (!context?.companyId || !context.schema || context.schema === 'public') {
      throw new ForbiddenException('Seleccioná una empresa');
    }
    return this.db.getClientForCurrentContext();
  }

  private async task(taskId: string) {
    const task = await this.prisma.tasks.findFirst({
      where: { id: taskId, deleted_at: null },
      select: { id: true, title: true, party_id: true },
    });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    return task;
  }

  private async assertRecordPermission(type: TaskErpRecordType, user: AuthUser, companyRole?: string) {
    if (type === 'SALES_QUOTE' || type === 'SALES_ORDER' || type === 'SALES_INVOICE') {
      const category = type === 'SALES_QUOTE' ? 'QUOTE' : type === 'SALES_ORDER' ? 'ORDER' : 'INVOICE';
      if (!await this.documentAccess.can(user.id, companyRole, 'sales', category, 'read')) {
        throw new ForbiddenException('No tenés permiso para ver este tipo de documento de venta');
      }
      return;
    }
    if (companyRole === 'OWNER' || companyRole === 'ADMIN') return;
    const context = await this.permissionContexts.build(user.id);
    const permission = type === 'PAYMENT' ? 'payments.read' : 'checks.read';
    if (!context.can(permission)) throw new ForbiddenException('No tenés permiso para ver este registro de tesorería');
  }

  private async findRecord(type: TaskErpRecordType, recordId: string, user: AuthUser, companyRole?: string, permissionChecked = false, expectedPartyId?: string | null): Promise<TaskErpRecord | null> {
    if (!permissionChecked) await this.assertRecordPermission(type, user, companyRole);
    if (type === 'SALES_QUOTE' || type === 'SALES_ORDER' || type === 'SALES_INVOICE') {
      const category = type === 'SALES_QUOTE' ? 'QUOTE' : type === 'SALES_ORDER' ? 'ORDER' : 'INVOICE';
      const document = await this.prisma.documents.findFirst({
        where: { id: recordId, deleted_at: null, document_types: { is: { category, direction: 1 } } },
        select: {
          id: true, number: true, status: true, date: true, party_id: true,
          total: true, paid_amount: true, currency_code: true, delivery_date: true,
          document_types: { select: { category: true } },
          business_parties: { select: { name: true } },
        },
      });
      if (!document) return null;
      const statusMap = DOCUMENT_STATUSES[category];
      const showAmounts = category === 'INVOICE' || await this.documentAccess.canViewOrderAmounts(user.id, companyRole);
      return {
        id: document.id,
        type,
        title: `${RECORD_LABELS[type]} N.º ${document.number}`,
        status: statusMap[document.status] ?? `Estado ${document.status}`,
        date: document.date,
        href: type === 'SALES_QUOTE' ? `/erp/budgets/${document.id}` : type === 'SALES_ORDER' ? `/erp/orders/${document.id}` : `/erp/sales/${document.id}`,
        party_id: document.party_id,
        party_name: document.business_parties?.name ?? null,
        amount: showAmounts ? document.total.toString() : null,
        paid_amount: showAmounts && category === 'INVOICE' ? document.paid_amount.toString() : null,
        currency_code: showAmounts ? document.currency_code : null,
        delivery_date: document.delivery_date,
      };
    }

    if (type === 'PAYMENT') {
      const payment = await this.prisma.payments.findFirst({
        where: { id: recordId, deleted_at: null },
        select: { id: true, number: true, type: true, date: true, amount: true, currency_code: true, status: true, party_id: true, party: { select: { name: true } } },
      });
      if (!payment) return null;
      const paymentLabel = payment.type === 'COLLECTION' ? 'Cobro' : payment.type === 'EXPENSE' ? 'Egreso' : 'Pago';
      return {
        id: payment.id, type, title: `${paymentLabel} N.º ${payment.number}`,
        status: PAYMENT_STATUSES[String(payment.status)] ?? String(payment.status), date: payment.date, href: `/erp/treasury/payments/${payment.id}`,
        party_id: payment.party_id, party_name: payment.party?.name ?? null,
        amount: payment.amount.toString(), currency_code: payment.currency_code,
      };
    }

    const check = await this.prisma.checks.findFirst({
      where: { id: recordId, deleted_at: null },
      select: {
        id: true, check_number: true, bank_name: true, issuer_name: true, amount: true, available_amount: true,
        currency_code: true, due_date: true, status: true,
        payment: { select: { party_id: true, party: { select: { name: true } } } },
        payment_allocations: { select: { payment: { select: { party_id: true, party: { select: { name: true } } } } } },
      },
    });
    if (!check) return null;
    const allocatedPayment = expectedPartyId
      ? check.payment_allocations.find(allocation => allocation.payment.party_id === expectedPartyId)?.payment
      : undefined;
    const relatedPayment = allocatedPayment ?? check.payment ?? check.payment_allocations[0]?.payment ?? null;
    return {
      id: check.id, type, title: `Cheque N.º ${check.check_number} · ${check.bank_name}`,
      status: CHECK_STATUSES[String(check.status)] ?? String(check.status), date: check.due_date, href: `/erp/treasury/checks/${check.id}/edit`,
      party_id: relatedPayment?.party_id ?? null, party_name: relatedPayment?.party?.name ?? null,
      amount: (check.available_amount ?? check.amount).toString(), currency_code: check.currency_code,
    };
  }

  private searchFilter(search?: string) {
    const value = search?.trim().slice(0, 120);
    if (!value) return null;
    const number = /^\d+$/.test(value) ? Number(value) : undefined;
    return { value, number };
  }

  async getCandidates(taskId: string, query: TaskErpLinkCandidatesQueryDto, user: AuthUser, companyRole?: string) {
    if (!query.type) throw new BadRequestException('Elegí el tipo de registro que querés buscar');
    const task = await this.task(taskId);
    await this.assertRecordPermission(query.type, user, companyRole);
    const search = this.searchFilter(query.search);
    const common = task.party_id ? { party_id: task.party_id } : {};
    const contains = search?.value;
    let records: TaskErpRecord[] = [];

    if (query.type === 'SALES_QUOTE' || query.type === 'SALES_ORDER' || query.type === 'SALES_INVOICE') {
      const category = query.type === 'SALES_QUOTE' ? 'QUOTE' : query.type === 'SALES_ORDER' ? 'ORDER' : 'INVOICE';
      const documents = await this.prisma.documents.findMany({
        where: {
          deleted_at: null,
          ...common,
          document_types: { is: { category, direction: 1 } },
          ...(contains ? { OR: [
            ...(search?.number !== undefined ? [{ number: search.number }] : []),
            { ref: { contains, mode: 'insensitive' as const } },
            { descrip: { contains, mode: 'insensitive' as const } },
            { business_parties: { is: { name: { contains, mode: 'insensitive' as const } } } },
          ] } : {}),
        },
        select: { id: true }, orderBy: [{ date: 'desc' }, { number: 'desc' }], take: 25,
      });
      records = (await Promise.all(documents.map(({ id }) => this.findRecord(query.type!, id, user, companyRole, true)))).filter((record): record is TaskErpRecord => !!record);
    } else if (query.type === 'PAYMENT') {
      const payments = await this.prisma.payments.findMany({
        where: {
          deleted_at: null, ...common,
          ...(contains ? { OR: [
            ...(search?.number !== undefined ? [{ number: search.number }] : []),
            { reference: { contains, mode: 'insensitive' as const } },
            { description: { contains, mode: 'insensitive' as const } },
            { party: { is: { name: { contains, mode: 'insensitive' as const } } } },
          ] } : {}),
        },
        select: { id: true }, orderBy: [{ date: 'desc' }, { number: 'desc' }], take: 25,
      });
      records = (await Promise.all(payments.map(({ id }) => this.findRecord('PAYMENT', id, user, companyRole, true)))).filter((record): record is TaskErpRecord => !!record);
    } else {
      const checks = await this.prisma.checks.findMany({
        where: {
          deleted_at: null,
          ...(task.party_id || contains ? { AND: [
            ...(task.party_id ? [{ OR: [
              { payment: { is: { party_id: task.party_id } } },
              { payment_allocations: { some: { payment: { party_id: task.party_id } } } },
            ] }] : []),
            ...(contains ? [{ OR: [
              { check_number: { contains, mode: 'insensitive' as const } },
              { bank_name: { contains, mode: 'insensitive' as const } },
              { issuer_name: { contains, mode: 'insensitive' as const } },
            ] }] : []),
          ] } : {}),
        },
        select: { id: true }, orderBy: [{ due_date: 'desc' }, { created_at: 'desc' }], take: 25,
      });
      records = (await Promise.all(checks.map(({ id }) => this.findRecord('CHECK', id, user, companyRole, true)))).filter((record): record is TaskErpRecord => !!record);
    }

    const linked = await this.prisma.task_erp_links.findMany({ where: { task_id: taskId }, select: { record_type: true, record_id: true } });
    const existing = new Set(linked.map(link => `${link.record_type}:${link.record_id}`));
    if (!records.length) return records;

    const existingLinks = await this.prisma.task_erp_links.findMany({
      where: {
        record_type: query.type,
        record_id: { in: records.map(record => record.id) },
        task: { deleted_at: null },
      },
      orderBy: { created_at: 'desc' },
      select: {
        record_id: true,
        created_at: true,
        task: {
          select: {
            id: true, title: true, task_number: true, completed_at: true,
            board: { select: { id: true, name: true, task_key_prefix: true } },
            column: { select: { name: true } },
          },
        },
      },
    });
    const linksByRecord = new Map<string, TaskErpLinkedTask[]>();
    for (const link of existingLinks) {
      const task = link.task;
      const recordLinks = linksByRecord.get(link.record_id) ?? [];
      recordLinks.push({
        id: task.id,
        title: task.title,
        task_number: task.task_number,
        task_key: `${task.board.task_key_prefix}${task.task_number}`,
        board_id: task.board.id,
        board_name: task.board.name,
        column_name: task.column.name,
        completed: Boolean(task.completed_at),
        linked_at: link.created_at,
      });
      linksByRecord.set(link.record_id, recordLinks);
    }
    return records.map(record => ({
      ...record,
      linked_tasks: linksByRecord.get(record.id) ?? [],
      already_linked_to_current_task: existing.has(`${record.type}:${record.id}`),
    }));
  }

  async getLinks(taskId: string, user: AuthUser, companyRole?: string) {
    const task = await this.task(taskId);
    const links = await this.prisma.task_erp_links.findMany({ where: { task_id: taskId }, orderBy: { created_at: 'desc' } });
    const result: Array<TaskErpRecord & { link_id: string; linked_at: Date }> = [];
    const allowedTypes = new Set<TaskErpRecordType>();
    const recordTypes = new Set<string>(links.map(link => String(link.record_type)));
    for (const rawType of recordTypes) {
      if (!isTaskErpRecordType(rawType)) continue;
      const type = rawType;
      try {
        await this.assertRecordPermission(type, user, companyRole);
        allowedTypes.add(type);
      } catch (error) {
        if (!(error instanceof ForbiddenException)) throw error;
      }
    }
    for (const link of links) {
      const rawType = String(link.record_type);
      if (!isTaskErpRecordType(rawType)) continue;
      const type = rawType;
      if (!allowedTypes.has(type)) continue;
      try {
        const record = await this.findRecord(type, link.record_id, user, companyRole, true, task.party_id);
        if (record) result.push({ ...record, link_id: link.id, linked_at: link.created_at });
      } catch (error) {
        if (!(error instanceof ForbiddenException)) throw error;
      }
    }
    return result;
  }

  async getTasksForRecord(recordType: string, recordId: string, user: AuthUser, companyRole?: string) {
    if (!isTaskErpRecordType(recordType)) throw new BadRequestException('Tipo de registro del ERP inválido');
    const record = await this.findRecord(recordType, recordId, user, companyRole);
    if (!record) throw new NotFoundException('No se encontró el registro del ERP');

    const links = await this.prisma.task_erp_links.findMany({
      where: {
        record_type: recordType,
        record_id: recordId,
        ...(companyRole === 'OWNER' || companyRole === 'ADMIN' ? {} : { task: { board: { members: { some: { user_id: user.id } } } } }),
      },
      orderBy: { created_at: 'desc' },
      select: {
        created_at: true,
        task: {
          select: {
            id: true, title: true, task_number: true, completed_at: true, deleted_at: true,
            board: { select: { id: true, name: true, task_key_prefix: true } },
            column: { select: { name: true } },
          },
        },
      },
    });

    return links.flatMap(({ created_at, task }) => task.deleted_at ? [] : [{
      id: task.id,
      title: task.title,
      task_number: task.task_number,
      task_key: `${task.board.task_key_prefix}${task.task_number}`,
      board_id: task.board.id,
      board_name: task.board.name,
      column_name: task.column.name,
      completed: Boolean(task.completed_at),
      linked_at: created_at,
    }]);
  }

  async createLink(taskId: string, dto: CreateTaskErpLinkDto, user: AuthUser, companyRole?: string) {
    const task = await this.task(taskId);
    const record = await this.findRecord(dto.type, dto.record_id, user, companyRole, false, task.party_id);
    if (!record) throw new NotFoundException('No se encontró el registro del ERP');
    if (task.party_id && record.party_id !== task.party_id) {
      throw new BadRequestException('El registro debe pertenecer al mismo cliente asociado a la tarea');
    }
    const duplicate = await this.prisma.task_erp_links.findFirst({ where: { task_id: taskId, record_type: dto.type, record_id: dto.record_id } });
    if (duplicate) throw new ConflictException('Ese registro ya está vinculado a la tarea');

    const saved = await this.prisma.$transaction(async tx => {
      const link = await tx.task_erp_links.create({ data: { task_id: taskId, record_type: dto.type, record_id: dto.record_id, created_by: user.id } });
      await recordTaskHistory(tx, taskId, user.id, 'erp_link_added', `${RECORD_LABELS[dto.type]} · ${record.title}`);
      return link;
    });
    return { ...record, link_id: saved.id, linked_at: saved.created_at };
  }

  async deleteLink(taskId: string, linkId: string, user: AuthUser) {
    const link = await this.prisma.task_erp_links.findFirst({ where: { id: linkId, task_id: taskId } });
    if (!link) throw new NotFoundException('Vínculo no encontrado');
    const type = link.record_type as TaskErpRecordType;
    await this.prisma.$transaction(async tx => {
      await tx.task_erp_links.delete({ where: { id: linkId } });
      const label = Object.hasOwn(RECORD_LABELS, type) ? RECORD_LABELS[type] : 'Registro del ERP';
      await recordTaskHistory(tx, taskId, user.id, 'erp_link_removed', label);
    });
    return { success: true };
  }
}
