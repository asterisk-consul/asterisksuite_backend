import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { PrismaClient } from '@/generated/prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { CreateTaskRecurrenceDto, TaskRecurrenceBoardQueryDto, TaskRecurrenceOccurrencesQueryDto, UpdateTaskRecurrenceDto } from './dto/task-recurrence.dto';
import { followingRecurrenceAt, nextRecurrenceAt, previewRecurrence, type RecurrenceRule, validateRecurrenceRule } from './task-recurrence.utils';

type TenantClient = PrismaClient;
type RecurrenceShape = RecurrenceRule & { weekdays?: number[]; monthly_mode?: 'DAY_OF_MONTH' | 'LAST_DAY' | 'LAST_WEEKDAY' };

@Injectable()
export class TaskRecurrenceService {
  constructor(private readonly db: PrismaService, private readonly notifications: NotificationsService) {}

  preview(rule: RecurrenceRule, count = 4) {
    try {
      return { timezone: 'America/Argentina/Buenos_Aires', dates: previewRecurrence(rule, count).map(date => date.toISOString()) };
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'La regla de repetición no es válida.');
    }
  }

  async createForTask(taskId: string, dto: CreateTaskRecurrenceDto, user: Pick<AuthUser, 'id'>) {
    const tenant = this.db.getClientForCurrentContext();
    const rule = this.asRule(dto);
    try { validateRecurrenceRule(rule); } catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Regla inválida'); }
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true, board_id: true, title: true, description: true, party_id: true, category_id: true, assigned_to: true, priority: true, remaining_minutes: true, labels: { select: { label_id: true } }, members: { select: { user_id: true, role: true } } } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const column = await tenant.task_board_columns.findFirst({ where: { id: dto.destination_column_id, board_id: task.board_id, deleted_at: null, is_closed: false }, select: { id: true } });
    if (!column) throw new BadRequestException('Elegí una lista abierta del mismo tablero.');
    const active = await tenant.task_recurrence_series.findFirst({ where: { source_task_id: task.id, status: { in: ['ACTIVE', 'PAUSED'] } }, select: { id: true } });
    if (active) throw new ConflictException('Esta tarea ya tiene una recurrencia activa.');
    const first = this.firstOccurrence(rule);
    let series;
    try {
      series = await tenant.task_recurrence_series.create({
        data: {
        board_id: task.board_id, source_task_id: task.id, destination_column_id: column.id, created_by: user.id,
        title: task.title, description: task.description, party_id: task.party_id, category_id: task.category_id,
        assigned_to: task.assigned_to, priority: task.priority, remaining_minutes: task.remaining_minutes,
        label_ids: task.labels.map(label => label.label_id), members: task.members,
        frequency: dto.frequency, interval: dto.interval, weekdays: dto.weekdays ?? [], monthly_mode: dto.monthly_mode ?? 'DAY_OF_MONTH',
        starts_at: new Date(dto.starts_at), due_offset_minutes: dto.due_offset_minutes ?? null,
        ends_at: dto.ends_at ? new Date(dto.ends_at) : null, occurrence_limit: dto.occurrence_limit ?? null,
        next_run_at: first,
        },
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') throw new ConflictException('Esta tarea ya tiene una recurrencia activa.');
      throw error;
    }
    return this.withSummary(series);
  }

  async getForTask(taskId: string) {
    const tenant = this.db.getClientForCurrentContext();
    const row = await tenant.task_recurrence_series.findFirst({
      where: { OR: [{ source_task_id: taskId }, { occurrences: { some: { generated_task_id: taskId } } }] },
      include: { destination_column: { select: { id: true, name: true } } },
      orderBy: { created_at: 'desc' },
    });
    return row ? this.withSummary(row) : null;
  }

  async listBoard(boardId: string, query: TaskRecurrenceBoardQueryDto) {
    const tenant = this.db.getClientForCurrentContext();
    const board = await tenant.task_boards.findFirst({ where: { id: boardId, deleted_at: null }, select: { id: true } });
    if (!board) throw new NotFoundException('Tablero no encontrado');
    const take = Math.min(Math.max(query.take ?? 50, 1), 200);
    const rows = await tenant.task_recurrence_series.findMany({
      where: { board_id: boardId, ...(query.status && query.status !== 'ALL' ? { status: query.status } : {}), ...(query.cursor ? { id: { gt: query.cursor } } : {}) },
      take: take + 1, orderBy: { id: 'asc' }, include: { destination_column: { select: { id: true, name: true } }, source_task: { select: { id: true, task_number: true, board: { select: { task_key_prefix: true } } } } },
    });
    const hasMore = rows.length > take;
    return { items: rows.slice(0, take).map(row => this.withSummary(row)), next_cursor: hasMore ? rows[take - 1]?.id ?? null : null };
  }

  async projectBoardOccurrences(boardId: string, query: TaskRecurrenceOccurrencesQueryDto) {
    const tenant = this.db.getClientForCurrentContext();
    const from = new Date(query.from);
    const to = new Date(query.to);
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from || to.getTime() - from.getTime() > 366 * 86400000) {
      throw new BadRequestException('El rango debe ser válido y no puede superar 366 días.');
    }
    const board = await tenant.task_boards.findFirst({ where: { id: boardId, deleted_at: null }, select: { id: true } });
    if (!board) throw new NotFoundException('Tablero no encontrado');
    const series = await tenant.task_recurrence_series.findMany({
      where: { board_id: boardId, status: 'ACTIVE', next_run_at: { lte: to } },
      orderBy: { next_run_at: 'asc' }, take: 201,
      select: { id: true, source_task_id: true, title: true, description: true, party_id: true, category_id: true, assigned_to: true, priority: true, frequency: true, interval: true, weekdays: true, monthly_mode: true, starts_at: true, due_offset_minutes: true, ends_at: true, occurrence_limit: true, occurrences_created: true, next_run_at: true, destination_column: { select: { id: true, name: true, deleted_at: true, is_closed: true } } },
    });
    const hasMoreSeries = series.length > 200;
    const projections: Array<Record<string, unknown>> = [];
    for (const item of series.slice(0, 200)) {
      if (item.destination_column.deleted_at || item.destination_column.is_closed) continue;
      const remaining = item.occurrence_limit == null ? 1000 : Math.max(0, item.occurrence_limit - item.occurrences_created);
      if (!remaining) continue;
      const rule = this.asRule(item as unknown as Partial<RecurrenceShape>);
      let cursor = new Date(Math.max(item.next_run_at.getTime(), from.getTime()) - 1);
      for (let count = 0; count < remaining && projections.length < 2000; count++) {
        const scheduled = nextRecurrenceAt(rule, cursor);
        if (!scheduled || scheduled >= to) break;
        cursor = scheduled;
        if (scheduled < from) continue;
        const dueAt = item.due_offset_minutes == null ? null : new Date(scheduled.getTime() + item.due_offset_minutes * 60000);
        projections.push({
          id: `recurrence:${item.id}:${scheduled.toISOString()}`, series_id: item.id, source_task_id: item.source_task_id, board_id: boardId,
          title: item.title, description: item.description,
          party_id: item.party_id, category_id: item.category_id, assigned_to: item.assigned_to, priority: item.priority,
          start_at: scheduled.toISOString(), due_at: dueAt?.toISOString() ?? null,
          destination_column_id: item.destination_column.id, destination_column_name: item.destination_column.name,
          frequency: item.frequency, interval: item.interval, status: 'SCHEDULED',
        });
      }
      if (projections.length >= 2000) break;
    }
    return { items: projections, truncated: hasMoreSeries || projections.length >= 2000 };
  }

  async update(seriesId: string, dto: UpdateTaskRecurrenceDto) {
    const tenant = this.db.getClientForCurrentContext();
    const current = await tenant.task_recurrence_series.findUnique({ where: { id: seriesId } });
    if (!current) throw new NotFoundException('Recurrencia no encontrada');
    if (current.status === 'CANCELLED' || current.status === 'FINISHED') throw new ConflictException('La serie ya terminó.');
    const rule = this.asRule({ ...current, ...dto, starts_at: dto.starts_at ?? current.starts_at, ends_at: dto.ends_at === undefined ? current.ends_at : dto.ends_at } as RecurrenceShape);
    try { validateRecurrenceRule(rule); } catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Regla inválida'); }
    const destination = dto.destination_column_id ?? current.destination_column_id;
    const column = await tenant.task_board_columns.findFirst({ where: { id: destination, board_id: current.board_id, deleted_at: null, is_closed: false }, select: { id: true } });
    if (!column) throw new BadRequestException('Elegí una lista abierta del mismo tablero.');
    let next = current.next_run_at;
    const changedRule = dto.frequency !== undefined || dto.interval !== undefined || dto.starts_at !== undefined || dto.weekdays !== undefined || dto.monthly_mode !== undefined || dto.ends_at !== undefined || dto.occurrence_limit !== undefined;
    if (changedRule) next = nextRecurrenceAt(rule, new Date(), false) ?? this.firstOccurrence(rule);
    let status = dto.status === 'ACTIVE' && current.status === 'PAUSED'
      ? 'ACTIVE'
      : dto.status ?? current.status;
    if (status === 'ACTIVE' && next <= new Date()) {
      const future = followingRecurrenceAt(rule, new Date());
      if (future) next = future;
      else status = 'FINISHED';
    }
    const updated = await tenant.task_recurrence_series.update({
      where: { id: seriesId },
      data: {
        ...(dto.frequency ? { frequency: dto.frequency } : {}), ...(dto.interval ? { interval: dto.interval } : {}),
        ...(dto.weekdays ? { weekdays: dto.weekdays } : {}), ...(dto.monthly_mode ? { monthly_mode: dto.monthly_mode } : {}),
        ...(dto.starts_at ? { starts_at: new Date(dto.starts_at) } : {}),
        ...(dto.due_offset_minutes !== undefined ? { due_offset_minutes: dto.due_offset_minutes } : {}),
        ...(dto.ends_at !== undefined ? { ends_at: dto.ends_at ? new Date(dto.ends_at) : null } : {}),
        ...(dto.occurrence_limit !== undefined ? { occurrence_limit: dto.occurrence_limit } : {}),
        destination_column_id: destination, next_run_at: next, status, version: { increment: 1 },
      },
      include: { destination_column: { select: { id: true, name: true } } },
    });
    return this.withSummary(updated);
  }

  async processDueTenant(client: TenantClient, companyId: string, now = new Date()) {
    const due = await client.task_recurrence_series.findMany({ where: { status: 'ACTIVE', next_run_at: { lte: now } }, orderBy: { next_run_at: 'asc' }, take: 20 });
    let generated = 0;
    for (const snapshot of due) {
      try {
        const didGenerate = await client.$transaction(async tx => {
          const claimed = await tx.task_recurrence_series.updateMany({ where: { id: snapshot.id, status: 'ACTIVE', version: snapshot.version, next_run_at: { lte: now } }, data: { version: { increment: 1 } } });
          if (!claimed.count) return false;
          const rule = this.asRule(snapshot as unknown as Partial<RecurrenceShape>);
          const occurrenceAt = snapshot.next_run_at;
          await tx.task_recurrence_occurrences.create({ data: { series_id: snapshot.id, scheduled_at: occurrenceAt } });
          const column = await tx.task_board_columns.findFirst({ where: { id: snapshot.destination_column_id, board_id: snapshot.board_id, deleted_at: null, is_closed: false }, select: { id: true } });
          if (!column) {
            await tx.task_recurrence_occurrences.update({ where: { series_id_scheduled_at: { series_id: snapshot.id, scheduled_at: occurrenceAt } }, data: { status: 'FAILED', skipped_reason: 'La lista de destino ya no está disponible.' } });
            await tx.task_recurrence_series.update({ where: { id: snapshot.id }, data: { status: 'PAUSED', version: { increment: 1 } } });
            return false;
          }
          const taskNumber = (await tx.task_boards.update({ where: { id: snapshot.board_id }, data: { task_number_counter: { increment: 1 } }, select: { task_number_counter: true } })).task_number_counter;
          const maxPosition = await tx.tasks.aggregate({ where: { column_id: column.id, deleted_at: null }, _max: { position: true } });
          const dueAt = snapshot.due_offset_minutes == null ? null : new Date(occurrenceAt.getTime() + snapshot.due_offset_minutes * 60000);
          const labels = Array.isArray(snapshot.label_ids) ? snapshot.label_ids.filter((id): id is string => typeof id === 'string') : [];
          const members = Array.isArray(snapshot.members) ? snapshot.members.filter((member): member is { user_id: string; role: string } => !!member && typeof member === 'object' && typeof (member as any).user_id === 'string') : [];
          const created = await tx.tasks.create({ data: {
            board_id: snapshot.board_id, column_id: column.id, task_number: taskNumber, title: snapshot.title,
            description: snapshot.description, priority: snapshot.priority, party_id: snapshot.party_id,
            category_id: snapshot.category_id, assigned_to: snapshot.assigned_to, remaining_minutes: snapshot.remaining_minutes,
            start_at: occurrenceAt, due_at: dueAt, position: (maxPosition._max.position ?? -1) + 1,
            created_by: snapshot.created_by,
            labels: labels.length ? { create: labels.map(label_id => ({ label: { connect: { id: label_id } } })) } : undefined,
            members: members.length ? { create: members.map(member => ({ user_id: member.user_id, role: member.role, created_by: snapshot.created_by })) } : undefined,
          }, select: { id: true } });
          await tx.task_recurrence_occurrences.update({ where: { series_id_scheduled_at: { series_id: snapshot.id, scheduled_at: occurrenceAt } }, data: { generated_task_id: created.id, status: 'CREATED' } });
          const recipients = [...new Set([snapshot.assigned_to, ...members.map(member => member.user_id)].filter((id): id is string => !!id))];
          if (recipients.length) await this.notifications.createTaskActivity({
            tx, companyId, recipientUserIds: recipients, actorUserId: snapshot.created_by,
            type: 'TASK_ASSIGNED', title: 'Se creó una tarea recurrente', message: snapshot.title,
            targetPath: `/erp/tasks?board_id=${encodeURIComponent(snapshot.board_id)}&task_id=${encodeURIComponent(created.id)}`,
            taskId: created.id,
          });
          const count = snapshot.occurrences_created + 1;
          const next = followingRecurrenceAt(rule, occurrenceAt);
          const reachedCount = snapshot.occurrence_limit != null && count >= snapshot.occurrence_limit;
          await tx.task_recurrence_series.update({ where: { id: snapshot.id }, data: { occurrences_created: count, next_run_at: next ?? occurrenceAt, status: reachedCount || !next ? 'FINISHED' : 'ACTIVE', version: { increment: 1 } } });
          return true;
        });
        if (didGenerate) generated++;
      } catch {
        // A uniqueness conflict or transient tenant error is retried on the next scheduler tick.
      }
    }
    return generated;
  }

  private firstOccurrence(rule: RecurrenceShape) {
    try {
      const first = previewRecurrence(rule, 1)[0];
      if (!first) throw new Error();
      return first;
    } catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'No hay turnos futuros para esta regla.'); }
  }

  private asRule(value: Partial<RecurrenceShape>): RecurrenceShape {
    return {
      frequency: value.frequency as RecurrenceShape['frequency'], interval: value.interval ?? 1,
      weekdays: Array.isArray(value.weekdays) ? value.weekdays : [], monthly_mode: value.monthly_mode ?? 'DAY_OF_MONTH',
      starts_at: value.starts_at ?? new Date(), due_offset_minutes: value.due_offset_minutes ?? null,
      ends_at: value.ends_at ?? null, occurrence_limit: value.occurrence_limit ?? null,
    };
  }

  private withSummary<T extends { frequency: string; interval: number; weekdays: unknown; next_run_at: Date; status: string }>(row: T) {
    const weekdayNames = ['lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'];
    const days = Array.isArray(row.weekdays) ? row.weekdays.map(day => weekdayNames[Number(day) - 1]).filter(Boolean) : [];
    const frequencyNames: Record<string, string> = { DAILY: 'día', WEEKLY: 'semana', MONTHLY: 'mes', YEARLY: 'año' };
    return { ...row, summary: `Cada ${row.interval} ${frequencyNames[row.frequency] ?? row.frequency}${row.interval === 1 ? '' : 's'}${days.length ? ` · ${days.join(' y ')}` : ''}`, next_run_at: row.status === 'ACTIVE' ? row.next_run_at : null };
  }
}
