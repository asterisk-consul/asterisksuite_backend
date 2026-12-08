import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService, type PrismaTransactionClient } from '@/prisma/prisma.service';
import { findAdvanceDocuments, isAdvanceReserved } from '../erp/payments/advance-eligibility';

export interface CreateAssignmentNotificationInput {
  tx: PrismaTransactionClient;
  companyId?: string;
  recipientUserId: string;
  actorUserId: string;
  title: string;
  message: string;
  targetPath: string;
  targetType: string;
  targetId: string;
}

export interface CreateIntakeActivityNotificationInput {
  tx: PrismaTransactionClient;
  companyId?: string;
  recipientUserId?: string | null;
  actorUserId: string;
  title: string;
  message: string;
  targetPath: string;
  targetId: string;
}

export interface CreateDocumentActivityInput {
  tx: PrismaTransactionClient;
  documentId: string;
  auditorUserId?: string | null;
  actorUserId?: string | null;
  eventType: string;
  message: string;
  targetPath: string;
  fromStatus?: number | null;
  toStatus?: number | null;
  notificationTitle?: string;
}

export interface CreateTaskActivityNotificationInput {
  tx: PrismaTransactionClient;
  companyId?: string;
  recipientUserIds: string[];
  actorUserId: string;
  type: 'TASK_ASSIGNED' | 'TASK_MEMBER_ADDED' | 'TASK_COMMENTED' | 'TASK_MENTIONED' | 'TASK_UPDATED' | 'TASK_MOVED' | 'TASK_COMPLETED' | 'TASK_REOPENED';
  title: string;
  message: string;
  targetPath: string;
  taskId: string;
}

@Injectable()
export class NotificationsService {
  constructor(private readonly db: PrismaService) {}

  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  private argentinaDateStart(value = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Argentina/Buenos_Aires',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(value);
    const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
    return new Date(Date.UTC(Number(part('year')), Number(part('month')) - 1, Number(part('day'))));
  }

  private nextArgentinaMidnight(value = new Date()) {
    const tomorrow = this.argentinaDateStart(value);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    // Argentina currently uses UTC-03:00 year-round.
    tomorrow.setUTCHours(3);
    return tomorrow;
  }

  async createAssignment(input: CreateAssignmentNotificationInput) {
    if (!input.companyId) {
      throw new BadRequestException('No se pudo resolver la empresa para validar la asignación');
    }

    const membership = await this.db.getDefaultClient().company_users.findUnique({
      where: {
        company_id_user_id: {
          company_id: input.companyId,
          user_id: input.recipientUserId,
        },
      },
      select: { user_id: true },
    });

    if (!membership) {
      throw new BadRequestException('El usuario asignado no pertenece a esta empresa');
    }

    if (input.recipientUserId === input.actorUserId) return null;

    return input.tx.user_notifications.create({
      data: {
        recipient_user_id: input.recipientUserId,
        actor_user_id: input.actorUserId,
        type: 'ASSIGNMENT',
        title: input.title,
        message: input.message,
        target_path: input.targetPath,
        target_type: input.targetType,
        target_id: input.targetId,
      },
    });
  }

  async createIntakeActivity(input: CreateIntakeActivityNotificationInput) {
    const recipientUserId = input.recipientUserId;
    if (!input.companyId || !recipientUserId || recipientUserId === input.actorUserId) return null;

    const membership = await this.db.getDefaultClient().company_users.findUnique({
      where: {
        company_id_user_id: {
          company_id: input.companyId,
          user_id: recipientUserId,
        },
      },
      select: { user_id: true },
    });
    // La persona que creó la captura puede haber perdido acceso a la empresa.
    // En ese caso no bloqueamos el avance del comprobante por una notificación.
    if (!membership) return null;

    return input.tx.user_notifications.create({
      data: {
        recipient_user_id: recipientUserId,
        actor_user_id: input.actorUserId,
        type: 'INTAKE_UPDATE',
        title: input.title,
        message: input.message.slice(0, 500),
        target_path: input.targetPath,
        target_type: 'INTAKE_RECORD',
        target_id: input.targetId,
      },
    });
  }

  async createDocumentActivity(input: CreateDocumentActivityInput) {
    const event = await input.tx.document_activity_events.create({
      data: {
        document_id: input.documentId,
        actor_user_id: input.actorUserId ?? null,
        event_type: input.eventType,
        message: input.message.slice(0, 500),
        from_status: input.fromStatus ?? null,
        to_status: input.toStatus ?? null,
      },
    });

    if (input.auditorUserId && input.auditorUserId !== input.actorUserId && input.notificationTitle) {
      await input.tx.user_notifications.create({
        data: {
          recipient_user_id: input.auditorUserId,
          actor_user_id: input.actorUserId ?? null,
          type: 'DOCUMENT_AUDIT',
          title: input.notificationTitle,
          message: input.message.slice(0, 500),
          target_path: input.targetPath,
          target_type: 'SALES_DOCUMENT',
          target_id: input.documentId,
        },
      });
    }

    return event;
  }

  async createTaskActivity(input: CreateTaskActivityNotificationInput) {
    if (!input.companyId || !input.recipientUserIds.length) return 0;
    const recipientIds = [...new Set(input.recipientUserIds)]
      .filter(id => id !== input.actorUserId)
      .slice(0, 60);
    if (!recipientIds.length) return 0;

    const members = await this.db.getDefaultClient().company_users.findMany({
      where: {
        company_id: input.companyId,
        user_id: { in: recipientIds },
        user: { active: true, deleted_at: null },
      },
      select: { user_id: true },
      take: recipientIds.length,
    });
    const activeIds = members.map(member => member.user_id);
    if (!activeIds.length) return 0;

    const result = await input.tx.user_notifications.createMany({
      data: activeIds.map(recipientUserId => ({
        recipient_user_id: recipientUserId,
        actor_user_id: input.actorUserId,
        type: input.type,
        title: input.title.slice(0, 160),
        message: input.message.slice(0, 500),
        target_path: input.targetPath.slice(0, 500),
        target_type: 'TASK',
        target_id: input.taskId,
      })),
    });
    return result.count;
  }

  async listForUser(userId: string, requestedTake?: string) {
    const parsedTake = Number(requestedTake);
    const take = Number.isInteger(parsedTake) && parsedTake > 0
      ? Math.min(parsedTake, 50)
      : 30;
    const now = new Date();
    await this.prisma.user_notifications.updateMany({
      where: { recipient_user_id: userId, dismissed_until: { lte: now } },
      data: { dismissed_until: null, read_at: null },
    });
    await this.removeResolvedCheckReminders(userId);
    await this.removeResolvedAdvanceReminders(userId);

    const where = { recipient_user_id: userId, dismissed_until: null };

    const [rows, unreadCount, totalCount] = await Promise.all([
      this.prisma.user_notifications.findMany({
        where,
        orderBy: { created_at: 'desc' },
        take,
      }),
      this.prisma.user_notifications.count({ where: { ...where, read_at: null } }),
      this.prisma.user_notifications.count({ where }),
    ]);

    const actorIds = [...new Set(rows.map(row => row.actor_user_id).filter(Boolean))] as string[];
    const actors = actorIds.length
      ? await this.db.getDefaultClient().users.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, name: true },
        })
      : [];
    const actorNames = new Map(actors.map(actor => [actor.id, actor.name]));

    return {
      items: rows.map(row => ({
        id: row.id,
        type: row.type,
        title: row.title,
        message: row.message,
        target_path: row.target_path,
        target_type: row.target_type,
        target_id: row.target_id,
        created_at: row.created_at,
        read_at: row.read_at,
        actor: row.actor_user_id
          ? { id: row.actor_user_id, name: actorNames.get(row.actor_user_id) ?? 'Usuario' }
          : null,
      })),
      unread_count: unreadCount,
      total_count: totalCount,
    };
  }

  private async removeResolvedAdvanceReminders(userId: string) {
    const reminders = await this.prisma.user_notifications.findMany({ where: { recipient_user_id: userId, type: 'ADVANCE_REMINDER' },
      select: { id: true, target_id: true }, take: 50, orderBy: { created_at: 'asc' } });
    if (!reminders.length) return;
    const ids = reminders.map(n => n.target_id).filter((id): id is string => Boolean(id));
    const [payments, applications] = await Promise.all([
      this.prisma.payments.findMany({ where: { id: { in: ids } }, include: { advance_followup: true } }),
      this.prisma.payment_documents.groupBy({ by: ['payment_id'], where: { payment_id: { in: ids }, deleted_at: null }, _sum: { amount_applied: true } }),
    ]);
    const byId = new Map<string,(typeof payments)[number]>(payments.map(p => [p.id,p] as const));
    const appliedById = new Map<string,number>(applications.map(a => [a.payment_id,Number(a._sum.amount_applied ?? 0)] as const));
    const eligibility = new Map<string,boolean>(); // Acotado a los 50 avisos de esta consulta.
    const remove: string[] = [];
    for (const n of reminders) {
      const p = n.target_id ? byId.get(n.target_id) : null;
      if (!p || p.deleted_at || p.payment_mode !== 'ADVANCE' || !['CONFIRMED','PAID'].includes(p.status)
        || !p.party_id || isAdvanceReserved(p.advance_followup)) { remove.push(n.id); continue; }
      if (Number(p.amount) - (appliedById.get(p.id) ?? 0) <= 0.01) { remove.push(n.id); continue; }
      const key = `${p.party_id}|${p.type}|${p.currency_code}|${p.exchange_rate ?? ''}`;
      if (!eligibility.has(key)) eligibility.set(key, Boolean((await findAdvanceDocuments(this.prisma, p.party_id, p.type as 'PAYMENT' | 'COLLECTION', { limit: 1, payment: p })).length));
      if (!eligibility.get(key)) remove.push(n.id);
    }
    if (remove.length) await this.prisma.user_notifications.deleteMany({ where: { id: { in: remove }, recipient_user_id: userId } });
  }

  private async removeResolvedCheckReminders(userId: string) {
    const today = this.argentinaDateStart();
    const upcomingLimit = new Date(today);
    upcomingLimit.setUTCDate(upcomingLimit.getUTCDate() + 2);
    const reminders = await this.prisma.user_notifications.findMany({
      where: {
        recipient_user_id: userId,
        type: { in: ['CHECK_DUE', 'CHECK_OVERDUE'] },
        target_type: { in: ['CHECK_DUE', 'CHECK_OVERDUE'] },
      },
      select: { id: true, type: true, target_id: true },
      orderBy: { created_at: 'desc' },
      take: 500,
    });
    if (!reminders.length) return;

    const checkIds = [...new Set(reminders.map(row => row.target_id).filter(Boolean))] as string[];
    const activeChecks = checkIds.length
      ? await this.prisma.checks.findMany({
          where: {
            id: { in: checkIds },
            status: { in: ['PENDING', 'CONFIRMED'] },
            OR: [
              { due_date: { lte: today } },
              { due_date: { gt: today, lte: upcomingLimit } },
            ],
            deleted_at: null,
          },
          select: { id: true, due_date: true },
        })
      : [];
    const activeOverdueIds = new Set(activeChecks
      .filter(check => check.due_date <= today)
      .map(check => check.id));
    const activeUpcomingIds = new Set(activeChecks
      .filter(check => check.due_date > today && check.due_date <= upcomingLimit)
      .map(check => check.id));
    const resolvedIds = reminders.filter(row => {
      const activeIds = row.type === 'CHECK_DUE' ? activeUpcomingIds : activeOverdueIds;
      return !row.target_id || !activeIds.has(row.target_id);
    })
      .map(row => row.id);
    if (resolvedIds.length) {
      await this.prisma.user_notifications.deleteMany({
        where: { recipient_user_id: userId, id: { in: resolvedIds } },
      });
    }
  }

  async listActiveDismissals(userId: string) {
    const now = new Date();
    await this.prisma.user_notification_alert_dismissals.deleteMany({
      where: { recipient_user_id: userId, dismissed_until: { lte: now } },
    });
    const rows = await this.prisma.user_notification_alert_dismissals.findMany({
      where: { recipient_user_id: userId, dismissed_until: { gt: now } },
      select: { alert_key: true },
      take: 500,
    });
    return { alert_keys: rows.map(row => row.alert_key) };
  }

  async dismissAlert(userId: string, alertKey: string) {
    const key = alertKey.trim();
    if (!key || key.length > 200) throw new BadRequestException('Identificador de alerta inválido');
    const dismissedUntil = this.nextArgentinaMidnight();
    await this.prisma.user_notification_alert_dismissals.upsert({
      where: { recipient_user_id_alert_key: { recipient_user_id: userId, alert_key: key } },
      create: { recipient_user_id: userId, alert_key: key, dismissed_until: dismissedUntil },
      update: { dismissed_until: dismissedUntil, created_at: new Date() },
    });
    return { success: true, dismissed_until: dismissedUntil };
  }

  async dismiss(id: string, userId: string) {
    const now = new Date();
    const result = await this.prisma.user_notifications.updateMany({
      where: { id, recipient_user_id: userId },
      data: { read_at: now, dismissed_until: this.nextArgentinaMidnight(now) },
    });
    if (result.count === 0) throw new NotFoundException('Notificación no encontrada');
    return { success: true };
  }

  async markRead(id: string, userId: string) {
    const result = await this.prisma.user_notifications.updateMany({
      where: { id, recipient_user_id: userId, read_at: null },
      data: { read_at: new Date() },
    });

    if (result.count === 0) {
      const exists = await this.prisma.user_notifications.findFirst({
        where: { id, recipient_user_id: userId },
        select: { id: true },
      });
      if (!exists) throw new NotFoundException('Notificación no encontrada');
    }

    return { success: true };
  }

  async markAllRead(userId: string) {
    const readAt = new Date();
    const result = await this.prisma.user_notifications.updateMany({
      where: { recipient_user_id: userId, read_at: null, dismissed_until: null },
      data: { read_at: readAt },
    });
    return { success: true, updated: result.count, read_at: readAt };
  }

  async dismissAllUnread(userId: string) {
    const now = new Date();
    const result = await this.prisma.user_notifications.updateMany({
      where: { recipient_user_id: userId, read_at: null, dismissed_until: null },
      data: { read_at: now, dismissed_until: this.nextArgentinaMidnight(now) },
    });
    return { success: true, updated: result.count };
  }

  async remove(id: string, userId: string) {
    const result = await this.prisma.user_notifications.deleteMany({
      where: { id, recipient_user_id: userId },
    });

    if (result.count === 0) throw new NotFoundException('Notificación no encontrada');
    return { success: true };
  }
}
