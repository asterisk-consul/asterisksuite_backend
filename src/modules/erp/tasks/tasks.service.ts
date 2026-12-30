import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { requestContext } from '@/common/context/request-context';
import { Prisma, TaskPriority } from '@/generated/prisma/client';
import { TaskSalesStage } from '@/generated/prisma/enums';
import { TASK_SALES_STAGE_LABELS, TaskSalesPipelineQueryDto } from './dto/task-sales.dto';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { WhatsAppNotificationsService } from '@/modules/notifications/whatsapp-notifications.service';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { indexProfileIdentities, profileIdentitySelection, withAvatar } from '@/auth/profile-avatar-url';
import { CONTINUATION_PROMPT_LEAD_SECONDS, elapsedTimerSeconds, finalizeActiveTaskTimer, timerExpiry, timerIdentity, timerInclude, timerState, type TaskTimer, type TimerIdentity } from './task-timer.utils';
import { readTaskHistory, recordTaskHistory } from './task-history';
import { CreateTaskBoardDto, CreateTaskCategoryDto, CreateTaskChecklistDto, CreateTaskChecklistItemDto, CreateTaskColumnDto, CreateTaskCommentDto, CreateTaskDto, CreateTaskExternalShareDto, CreateTaskLabelDto, CreateTaskManualWorkLogDto, CreateTaskRelationDto, CreateTaskSubtaskDto, FinishTaskTimerDto, MoveAllTasksDto, MoveTaskColumnDto, ReactToTaskCommentDto, SetTaskCompletionDto, TASK_COMMENT_REACTION_EMOJIS, TaskBoardQueryDto, TaskColumnPreferencesDto, TaskMemberInputDto, TaskPriorityDto, TaskRelationCandidatesQueryDto, TaskWorkLogInputDto, UpdateTaskBoardDto, UpdateTaskBoardSettingsDto, UpdateTaskCategoryDto, UpdateTaskChecklistItemDto, UpdateTaskCommentDto, UpdateTaskLabelDto, UpdateTaskDto } from './dto/task.dto';

const DEFAULT_COLUMNS = [
  { name: 'Pendiente', color: 'neutral', is_closed: false },
  { name: 'En curso', color: 'info', is_closed: false },
  { name: 'En revisión', color: 'warning', is_closed: false },
  { name: 'Finalizada', color: 'success', is_closed: true },
];

const SALES_TASK_PAGE_SIZE = 8;
const SALES_TASK_SELECT = {
  id: true,
  board_id: true,
  task_number: true,
  title: true,
  due_at: true,
  completed_at: true,
  sales_stage: true,
  board: { select: { name: true, task_key_prefix: true } },
  party: { select: { id: true, name: true } },
  column: { select: { name: true } },
} satisfies Prisma.tasksSelect;

const DEFAULT_TASK_CATEGORIES = [
  { name: 'Soporte', color: 'info' },
  { name: 'Desarrollo', color: 'primary' },
  { name: 'Implementación', color: 'warning' },
  { name: 'Capacitación', color: 'success' },
  { name: 'Oportunidad de mejora', color: 'error' },
  { name: 'I+D', color: 'neutral' },
];

function suggestTaskKeyPrefix(name: string) {
  const stopWords = new Set(['Y', 'DE', 'DEL', 'LA', 'EL', 'EN', 'PARA', 'POR']);
  const words = (name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().match(/[A-Z0-9]+/g) ?? []).filter(word => !stopWords.has(word));
  if (words.length > 1) return words.map(word => word[0]).join('').slice(0, 4) || 'TK';
  return (words[0] ?? 'TK').slice(0, 3);
}

@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly whatsapp: WhatsAppNotificationsService,
  ) {}

  private context() {
    const context = requestContext.getStore();
    if (!context?.companyId || !context.schema || context.schema === 'public') {
      throw new ForbiddenException('Seleccioná una empresa');
    }
    return context;
  }

  private get tenant() {
    this.context();
    return this.db.getClientForCurrentContext();
  }

  getTaskHistory(taskId: string, cursor?: string) {
    return readTaskHistory(this.tenant, this.db.getDefaultClient(), taskId.toLowerCase(), cursor);
  }

  private normalizeCompanyTaxId(value?: string | null) {
    return (value ?? '').replace(/\D/g, '');
  }

  private async getShareableTask(taskId: string) {
    const task = await this.tenant.tasks.findFirst({
      where: { id: taskId, deleted_at: null },
      select: { id: true, party_id: true, party: { select: { id: true, name: true, tax_id: true, deleted_at: true, type: true, roles: { where: { role: 'CUSTOMER', active: true }, select: { role: true }, take: 1 } } } },
    });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const taxId = this.normalizeCompanyTaxId(task.party?.tax_id);
    if (!task.party_id || !task.party || task.party.deleted_at || (task.party.type !== 'CUSTOMER' && !task.party.roles.length) || taxId.length !== 11) {
      throw new BadRequestException('La tarea debe estar asociada a un cliente con CUIT para compartirla');
    }
    return { ...task, normalizedTaxId: taxId };
  }

  private async findMatchingRecipientCompany(taskId: string, recipientCompanyId: string) {
    const task = await this.getShareableTask(taskId);
    const companyId = this.context().companyId!;
    const companies = await this.db.getDefaultClient().$queryRaw<Array<{ id: string; name: string }>>`
      SELECT id, name
      FROM public.companies
      WHERE id = ${recipientCompanyId}::uuid
        AND id <> ${companyId}::uuid
        AND deleted_at IS NULL
        AND regexp_replace(COALESCE(tax_id, ''), '[^0-9]', '', 'g') = ${task.normalizedTaxId}
      LIMIT 1
    `;
    const company = companies[0];
    if (!company) throw new BadRequestException('La empresa receptora no coincide con el CUIT del cliente asociado a la tarea');
    return { task, company };
  }

  async getTaskShareCandidates(taskId: string) {
    const task = await this.getShareableTask(taskId);
    const companyId = this.context().companyId!;
    return this.db.getDefaultClient().$queryRaw<Array<{ id: string; name: string }>>`
      SELECT id, name
      FROM public.companies
      WHERE id <> ${companyId}::uuid
        AND deleted_at IS NULL
        AND regexp_replace(COALESCE(tax_id, ''), '[^0-9]', '', 'g') = ${task.normalizedTaxId}
      ORDER BY name ASC
      LIMIT 25
    `;
  }

  async getTaskShareUsers(taskId: string, recipientCompanyId: string) {
    const { company } = await this.findMatchingRecipientCompany(taskId, recipientCompanyId);
    const users = await this.db.getDefaultClient().company_users.findMany({
      where: { company_id: company.id, user: { active: true, deleted_at: null } },
      select: { user: { select: profileIdentitySelection } },
      orderBy: { user: { name: 'asc' } },
      take: 200,
    });
    return users.map(({ user }) => withAvatar(user));
  }

  async getTaskExternalShares(taskId: string) {
    const companyId = this.context().companyId!;
    const task = await this.tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const shares = await this.db.getDefaultClient().task_external_shares.findMany({
      where: { owner_company_id: companyId, source_task_id: taskId, active: true },
      orderBy: [{ created_at: 'asc' }],
      select: {
        id: true,
        include_subtasks: true,
        created_at: true,
        recipient_company: { select: { id: true, name: true } },
        users: { select: { user: { select: profileIdentitySelection } }, orderBy: { user: { name: 'asc' } } },
      },
    });
    return shares.map(share => ({
      id: share.id,
      include_subtasks: share.include_subtasks,
      created_at: share.created_at,
      company: share.recipient_company,
      users: share.users.map(({ user }) => withAvatar(user)),
    }));
  }

  async createTaskExternalShare(taskId: string, dto: CreateTaskExternalShareDto, user: AuthUser) {
    const { task, company } = await this.findMatchingRecipientCompany(taskId, dto.recipient_company_id);
    const ownerCompanyId = this.context().companyId!;
    const publicDb = this.db.getDefaultClient();
    const recipientUsers = await publicDb.company_users.findMany({
      where: { company_id: company.id, user_id: { in: [...new Set(dto.user_ids)] }, user: { active: true, deleted_at: null } },
      select: { user_id: true },
      take: dto.user_ids.length,
    });
    if (recipientUsers.length !== new Set(dto.user_ids).size) {
      throw new BadRequestException('Elegí usuarios activos que pertenezcan a la empresa receptora');
    }

    const share = await publicDb.$transaction(async tx => {
      const current = await tx.task_external_shares.findFirst({
        where: { owner_company_id: ownerCompanyId, recipient_company_id: company.id, source_task_id: task.id },
        select: { id: true },
      });
      const saved = current
        ? await tx.task_external_shares.update({
          where: { id: current.id },
          data: { source_party_id: task.party_id!, include_subtasks: dto.include_subtasks ?? true, active: true, created_by: user.id },
          select: { id: true },
        })
        : await tx.task_external_shares.create({
          data: {
            owner_company_id: ownerCompanyId,
            recipient_company_id: company.id,
            source_task_id: task.id,
            source_party_id: task.party_id!,
            include_subtasks: dto.include_subtasks ?? true,
            active: true,
            created_by: user.id,
          },
          select: { id: true },
        });
      await tx.task_external_share_users.deleteMany({ where: { share_id: saved.id } });
      await tx.task_external_share_users.createMany({ data: [...new Set(dto.user_ids)].map(userId => ({ share_id: saved.id, user_id: userId })) });
      return tx.task_external_shares.findUniqueOrThrow({
        where: { id: saved.id },
        select: {
          id: true,
          include_subtasks: true,
          created_at: true,
          recipient_company: { select: { id: true, name: true } },
          users: { select: { user: { select: profileIdentitySelection } }, orderBy: { user: { name: 'asc' } } },
        },
      });
    });
    return { id: share.id, include_subtasks: share.include_subtasks, created_at: share.created_at, company: share.recipient_company, users: share.users.map(({ user: recipient }) => withAvatar(recipient)) };
  }

  async deleteTaskExternalShare(shareId: string) {
    const ownerCompanyId = this.context().companyId!;
    const share = await this.db.getDefaultClient().task_external_shares.findFirst({ where: { id: shareId, owner_company_id: ownerCompanyId }, select: { id: true } });
    if (!share) throw new NotFoundException('Compartición no encontrada');
    await this.db.getDefaultClient().task_external_shares.delete({ where: { id: share.id } });
    return { success: true };
  }

  async hasSharedTasks() {
    const companyId = this.context().companyId!;
    const userId = requestContext.getStore()?.userId;
    if (!userId) return false;
    const share = await this.db.getDefaultClient().task_external_shares.findFirst({
      where: { recipient_company_id: companyId, active: true, users: { some: { user_id: userId } }, owner_company: { deleted_at: null } },
      select: { id: true },
    });
    return !!share;
  }

  async getSharedTasks() {
    const context = this.context();
    const userId = requestContext.getStore()?.userId;
    if (!userId) throw new ForbiddenException('No se pudo validar el usuario de la empresa');
    const shares = await this.db.getDefaultClient().task_external_shares.findMany({
      where: { recipient_company_id: context.companyId, active: true, users: { some: { user_id: userId } }, owner_company: { deleted_at: null } },
      orderBy: [{ updated_at: 'desc' }],
      take: 200,
      select: {
        id: true,
        source_task_id: true,
        source_party_id: true,
        include_subtasks: true,
        owner_company: { select: { id: true, name: true, schema_name: true, subdomain: true } },
      },
    });
    const sharesByOwner = new Map<string, typeof shares>();
    for (const share of shares) {
      const ownerShares = sharesByOwner.get(share.owner_company.id) ?? [];
      ownerShares.push(share);
      sharesByOwner.set(share.owner_company.id, ownerShares);
    }

    const result: Array<Record<string, any>> = [];
    for (const ownerShares of sharesByOwner.values()) {
      const owner = ownerShares[0]!.owner_company;
      const tenantDb = owner.schema_name || (owner.subdomain ? `${owner.subdomain}_db` : '');
      if (!/^[a-zA-Z0-9_]+$/.test(tenantDb)) continue;
      const source = this.db.getTenantClient(tenantDb);
      const shareByTaskId = new Map<string, (typeof ownerShares)[number]>(ownerShares.map(share => [share.source_task_id, share]));
      const roots = await source.tasks.findMany({
        where: {
          deleted_at: null,
          OR: ownerShares.map(share => ({ id: share.source_task_id, party_id: share.source_party_id })),
        },
        orderBy: [{ due_at: 'asc' }, { created_at: 'asc' }],
        take: ownerShares.length,
        select: {
          id: true,
          task_number: true,
          title: true,
          description: true,
          priority: true,
          party_id: true,
          parent_task_id: true,
          start_at: true,
          due_at: true,
          remaining_minutes: true,
          completed_at: true,
          board: { select: { name: true, task_key_prefix: true } },
          column: { select: { name: true, is_closed: true } },
        },
      });
      if (!roots.length) continue;

      const rootIds = roots.map(task => task.id);
      const rootsWithSubtasks = roots.filter(root => shareByTaskId.get(root.id)?.include_subtasks).map(root => root.id);
      const visibleChildren = rootsWithSubtasks.length ? await source.$queryRaw<Array<{
        root_task_id: string; id: string; task_number: number; title: string; description: string | null; priority: string; parent_task_id: string | null;
        start_at: Date | null; due_at: Date | null; remaining_minutes: number | null; completed_at: Date | null; depth: number;
        task_key_prefix: string; status: string; status_closed: boolean;
      }>>`
        WITH RECURSIVE task_tree AS (
          SELECT t.id AS root_task_id, t.id, t.party_id AS root_party_id, ARRAY[t.id]::uuid[] AS path, 0 AS depth
          FROM tenant.tasks t
          WHERE t.id = ANY(${rootsWithSubtasks}::uuid[]) AND t.deleted_at IS NULL

          UNION ALL

          SELECT parent.root_task_id, child.id, parent.root_party_id, parent.path || child.id, parent.depth + 1
          FROM tenant.tasks child
          JOIN task_tree parent ON child.parent_task_id = parent.id
          WHERE child.deleted_at IS NULL
            AND child.party_id = parent.root_party_id
            AND parent.depth < 12
            AND NOT (child.id = ANY(parent.path))
        )
        SELECT tree.root_task_id, task.id, task.task_number, task.title, task.description, task.priority::text AS priority,
               task.parent_task_id, task.start_at, task.due_at, task.remaining_minutes, task.completed_at, tree.depth,
               task_board.task_key_prefix, task_column.name AS status, task_column.is_closed AS status_closed
        FROM task_tree tree
        JOIN tenant.tasks task ON task.id = tree.id
        JOIN tenant.task_boards task_board ON task_board.id = task.board_id
        JOIN tenant.task_board_columns task_column ON task_column.id = task.column_id
        WHERE tree.depth > 0
        ORDER BY tree.root_task_id, tree.depth, task.position, task.created_at
        LIMIT 5000
      ` : [];
      const visibleTaskIds = [...rootIds, ...visibleChildren.map(task => task.id)];
      const workLogs = visibleTaskIds.length ? await source.$queryRaw<Array<{ task_id: string; minutes: number }>>`
        SELECT tracked.task_id, COALESCE(SUM(tracked.minutes), 0)::int AS minutes
        FROM (
          SELECT task_id, minutes FROM tenant.task_work_logs WHERE task_id = ANY(${visibleTaskIds}::uuid[])
          UNION ALL
          SELECT task_id, FLOOR((elapsed_seconds + CASE WHEN started_at IS NULL THEN 0 ELSE EXTRACT(EPOCH FROM (now() - started_at)) END) / 60)::int AS minutes
          FROM tenant.task_active_timers WHERE task_id = ANY(${visibleTaskIds}::uuid[])
        ) tracked
        GROUP BY tracked.task_id
      ` : [];
      const directMinutes = new Map(workLogs.map(row => [row.task_id, row.minutes]));
      const childrenByParent = new Map<string, typeof visibleChildren>();
      const progressByTaskId = new Map<string, { total: number; completed: number }>();
      for (const child of visibleChildren) {
        const items = childrenByParent.get(child.root_task_id) ?? [];
        items.push(child);
        childrenByParent.set(child.root_task_id, items);
        if (child.parent_task_id) {
          const progress = progressByTaskId.get(child.parent_task_id) ?? { total: 0, completed: 0 };
          progress.total++;
          if (child.completed_at) progress.completed++;
          progressByTaskId.set(child.parent_task_id, progress);
        }
      }

      for (const root of roots) {
        const share = shareByTaskId.get(root.id);
        if (!share) continue;
        const subtasks = childrenByParent.get(root.id) ?? [];
        const completedSubtasks = subtasks.filter(task => !!task.completed_at).length;
        const rootMinutes = directMinutes.get(root.id) ?? 0;
        const subtaskMinutes = subtasks.reduce((sum, task) => sum + (directMinutes.get(task.id) ?? 0), 0);
        result.push({
          share_id: share.id,
          source_company: { id: owner.id, name: owner.name },
          task: {
            id: root.id,
            key: `${root.board.task_key_prefix}${root.task_number}`,
            title: root.title,
            description: root.description,
            priority: root.priority,
            start_at: root.start_at,
            due_at: root.due_at,
            remaining_minutes: root.remaining_minutes,
            completed_at: root.completed_at,
            status: root.column.name,
            status_closed: root.column.is_closed,
            work_minutes: rootMinutes,
            total_work_minutes: rootMinutes + subtaskMinutes,
            total_remaining_minutes: (root.remaining_minutes ?? 0) + subtasks.reduce((sum, task) => sum + (task.remaining_minutes ?? 0), 0),
            subtasks_count: subtasks.length,
            completed_subtasks_count: completedSubtasks,
            subtasks: subtasks.map(task => ({
              id: task.id,
              key: `${task.task_key_prefix}${task.task_number}`,
              title: task.title,
              description: task.description,
              priority: task.priority,
              start_at: task.start_at,
              due_at: task.due_at,
              remaining_minutes: task.remaining_minutes,
              completed_at: task.completed_at,
              status: task.status,
              status_closed: task.status_closed,
              work_minutes: directMinutes.get(task.id) ?? 0,
              depth: task.depth,
              subtasks_count: progressByTaskId.get(task.id)?.total ?? 0,
              completed_subtasks_count: progressByTaskId.get(task.id)?.completed ?? 0,
            })),
          },
        });
      }
    }
    return result.sort((a, b) => String(a.task.due_at ?? '9999').localeCompare(String(b.task.due_at ?? '9999')));
  }

  private async allocateTaskNumber(tx: any, boardId: string) {
    const board = await tx.task_boards.update({
      where: { id: boardId },
      data: { task_number_counter: { increment: 1 } },
      select: { task_number_counter: true },
    });
    return board.task_number_counter as number;
  }

  private async getTaskWorkMinuteTotals(taskIds: string[], excludeUserId: string): Promise<Map<string, { total_minutes: number; total_remaining_minutes: number }>> {
    if (!taskIds.length) return new Map<string, { total_minutes: number; total_remaining_minutes: number }>();
    const totals = await this.tenant.$queryRaw<Array<{ root_task_id: string; total_minutes: number; total_remaining_minutes: number }>>`
      WITH RECURSIVE task_tree AS (
        SELECT t.id AS root_task_id, t.id AS task_id, ARRAY[t.id]::uuid[] AS path, 0 AS depth
        FROM tenant.tasks t
        WHERE t.id = ANY(${taskIds}::uuid[]) AND t.deleted_at IS NULL

        UNION ALL

        SELECT tree.root_task_id, child.id, tree.path || child.id, tree.depth + 1
        FROM tenant.tasks child
        JOIN task_tree tree ON child.parent_task_id = tree.task_id
        WHERE child.deleted_at IS NULL
          AND tree.depth < 12
          AND NOT (child.id = ANY(tree.path))
      )
      , tracked AS (
        SELECT task_id, minutes FROM tenant.task_work_logs WHERE task_id IN (SELECT task_id FROM task_tree)
        UNION ALL
        SELECT task_id, FLOOR((elapsed_seconds + CASE WHEN started_at IS NULL THEN 0 ELSE EXTRACT(EPOCH FROM (now() - started_at)) END) / 60)::int AS minutes
        FROM tenant.task_active_timers WHERE task_id IN (SELECT task_id FROM task_tree) AND user_id <> ${excludeUserId}::uuid
      )
      , tracked_totals AS (
        SELECT task_id, SUM(minutes)::int AS minutes FROM tracked GROUP BY task_id
      )
      SELECT tree.root_task_id,
             COALESCE(SUM(tracked_totals.minutes), 0)::int AS total_minutes,
             COALESCE(SUM(task.remaining_minutes), 0)::int AS total_remaining_minutes
      FROM task_tree tree
      JOIN tenant.tasks task ON task.id = tree.task_id
      LEFT JOIN tracked_totals ON tracked_totals.task_id = tree.task_id
      GROUP BY tree.root_task_id
    `;
    return new Map<string, { total_minutes: number; total_remaining_minutes: number }>(totals.map(row => [row.root_task_id, { total_minutes: row.total_minutes, total_remaining_minutes: row.total_remaining_minutes }]));
  }

  async getNotificationSettings() {
    const companyId = this.context().companyId!;
    const row = await (this.db.getDefaultClient() as any).company_whatsapp_notification_settings.findUnique({
      where: { company_id: companyId },
      select: { in_app_tasks_enabled: true, task_changes_enabled: true },
    });
    return {
      in_app_enabled: row?.in_app_tasks_enabled ?? true,
      task_changes_enabled: row?.task_changes_enabled ?? true,
    };
  }

  async updateNotificationSettings(settingsInput: { in_app_enabled: boolean; task_changes_enabled: boolean }, user: AuthUser) {
    const companyId = this.context().companyId!;
    const settings = (this.db.getDefaultClient() as any).company_whatsapp_notification_settings;
    const row = await settings.upsert({
      where: { company_id: companyId },
      create: { company_id: companyId, in_app_tasks_enabled: settingsInput.in_app_enabled, task_changes_enabled: settingsInput.task_changes_enabled, configured_by: user.id },
      update: { in_app_tasks_enabled: settingsInput.in_app_enabled, task_changes_enabled: settingsInput.task_changes_enabled, configured_by: user.id },
      select: { in_app_tasks_enabled: true, task_changes_enabled: true },
    });
    return { in_app_enabled: row.in_app_tasks_enabled, task_changes_enabled: row.task_changes_enabled };
  }

  async assertBoardAccess(boardId: string, userId: string, companyRole?: string, requireManager = false) {
    const board = await this.tenant.task_boards.findFirst({
      where: { id: boardId, active: true, deleted_at: null },
      select: { id: true, created_by: true },
    });
    if (!board) throw new NotFoundException('Tablero no encontrado');
    if (companyRole === 'OWNER' || companyRole === 'ADMIN') return board;
    const membership = await this.tenant.task_board_members.findUnique({
      where: { board_id_user_id: { board_id: boardId, user_id: userId } },
      select: { role: true },
    });
    if (!membership) throw new NotFoundException('Tablero no encontrado');
    if (requireManager && membership.role !== 'MANAGER') throw new ForbiddenException('Solo quien administra este tablero puede gestionar sus participantes');
    return board;
  }

  async assertRequestBoardAccess(params: Record<string, string | undefined>, userId: string, companyRole?: string) {
    if (companyRole === 'OWNER' || companyRole === 'ADMIN') return;
    const tenant = this.tenant as any;
    let boardId = params.boardId;
    if (!boardId && params.taskId) boardId = (await tenant.tasks.findFirst({ where: { id: params.taskId, deleted_at: null }, select: { board_id: true } }))?.board_id;
    if (!boardId && params.columnId) boardId = (await tenant.task_board_columns.findFirst({ where: { id: params.columnId, deleted_at: null }, select: { board_id: true } }))?.board_id;
    if (!boardId && params.categoryId) boardId = (await tenant.task_categories.findUnique({ where: { id: params.categoryId }, select: { board_id: true } }))?.board_id;
    if (!boardId && params.seriesId) boardId = (await tenant.task_recurrence_series.findUnique({ where: { id: params.seriesId }, select: { board_id: true } }))?.board_id;
    if (!boardId && params.checklistId) {
      const row = await tenant.task_checklists.findUnique({ where: { id: params.checklistId }, select: { task: { select: { board_id: true } } } });
      boardId = row?.task?.board_id;
    }
    if (!boardId && params.itemId) {
      const row = await tenant.task_checklist_items.findUnique({ where: { id: params.itemId }, select: { checklist: { select: { task: { select: { board_id: true } } } } } });
      boardId = row?.checklist?.task?.board_id;
    }
    if (!boardId && params.linkId) {
      const row = await tenant.task_erp_links.findUnique({ where: { id: params.linkId }, select: { task: { select: { board_id: true } } } });
      boardId = row?.task?.board_id;
    }
    if (!boardId && params.shareId) {
      const row = await (this.db.getDefaultClient() as any).task_external_shares.findFirst({
        where: { id: params.shareId, owner_company_id: this.context().companyId },
        select: { source_task_id: true },
      });
      if (row?.source_task_id) boardId = (await tenant.tasks.findFirst({ where: { id: row.source_task_id, deleted_at: null }, select: { board_id: true } }))?.board_id;
    }
    if (boardId) await this.assertBoardAccess(boardId, userId, companyRole);
  }

  async getBoardMembers(boardId: string, userId: string, companyRole?: string) {
    await this.assertBoardAccess(boardId, userId, companyRole);
    const memberships = await this.tenant.task_board_members.findMany({
      where: { board_id: boardId },
      orderBy: [{ role: 'asc' }, { created_at: 'asc' }],
      select: { user_id: true, role: true, created_by: true, created_at: true },
    });
    if (!memberships.length) return [];
    const users = await this.db.getDefaultClient().users.findMany({
      where: { id: { in: memberships.map(item => item.user_id) }, active: true, deleted_at: null, companyUsers: { some: { company_id: this.context().companyId } } },
      select: profileIdentitySelection,
      orderBy: { name: 'asc' },
    });
    const userById = new Map(users.map(item => [item.id, withAvatar(item)]));
    return memberships.flatMap(item => {
      const user = userById.get(item.user_id);
      return user ? [{ ...user, role: item.role, created_by: item.created_by, created_at: item.created_at }] : [];
    });
  }

  async updateBoardMembers(boardId: string, members: Array<{ user_id: string; role: 'MANAGER' | 'MEMBER' }>, user: AuthUser, companyRole?: string) {
    const board = await this.assertBoardAccess(boardId, user.id, companyRole, true);
    const requested = new Map(members.map(member => [member.user_id, member.role]));
    if (board.created_by) requested.set(board.created_by, 'MANAGER');
    const companyMembers = requested.size ? await this.db.getDefaultClient().company_users.findMany({
      where: { company_id: this.context().companyId, user_id: { in: [...requested.keys()] }, user: { active: true, deleted_at: null } },
      select: { user_id: true },
    }) : [];
    const validIds = new Set(companyMembers.map(member => member.user_id));
    if ([...requested.keys()].some(id => !validIds.has(id))) throw new BadRequestException('Todos los participantes deben ser usuarios activos de la empresa');
    await this.tenant.$transaction(async tx => {
      await tx.task_board_members.deleteMany({ where: { board_id: boardId, user_id: { notIn: [...requested.keys()] } } });
      if (requested.size) await tx.task_board_members.createMany({
        data: [...requested].map(([userId, role]) => ({ board_id: boardId, user_id: userId, role, created_by: user.id })),
        skipDuplicates: true,
      });
      for (const [userId, role] of requested) {
        await tx.task_board_members.update({ where: { board_id_user_id: { board_id: boardId, user_id: userId } }, data: { role } });
      }
    });
    return this.getBoardMembers(boardId, user.id, companyRole);
  }

  async getBoards(skip = 0, take = 50, userId?: string, companyRole?: string) {
    const pageSkip = Number.isFinite(skip) ? Math.max(0, Math.floor(skip)) : 0;
    const pageSize = Number.isFinite(take) ? Math.min(100, Math.max(1, Math.floor(take))) : 50;
    const boards = await this.tenant.task_boards.findMany({
      where: {
        active: true,
        deleted_at: null,
        ...(companyRole === 'OWNER' || companyRole === 'ADMIN' ? {} : { members: { some: { user_id: userId ?? '' } } }),
      },
      orderBy: [{ is_default: 'desc' }, { name: 'asc' }, { id: 'asc' }],
      skip: pageSkip,
      take: pageSize,
      select: {
        id: true,
        name: true,
        task_key_prefix: true,
        description: true,
        party_id: true,
        party: { select: { id: true, name: true } },
        is_default: true,
        require_work_log_on_transition: true,
        allow_task_timer: true,
        task_timer_max_hours: true,
        created_at: true,
        created_by: true,
        members: { where: { user_id: userId ?? '' }, select: { role: true }, take: 1 },
        _count: {
          select: {
            columns: { where: { deleted_at: null } },
            tasks: { where: { deleted_at: null } },
          },
        },
      },
    });
    return boards;
  }

  async getMyTasks(date: string, userId: string, companyRole?: string) {
    const dateAsUtc = new Date(`${date}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(dateAsUtc.getTime()) || dateAsUtc.toISOString().slice(0, 10) !== date) {
      throw new BadRequestException('La fecha de consulta no es válida');
    }

    // Las fechas CRM se interpretan en Argentina (UTC-3). La bandeja reúne
    // vencidas, las que vencen hasta el día elegido y las que no tienen fecha.
    const endOfSelectedDay = new Date(`${date}T23:59:59.999-03:00`);
    const tenant = this.tenant;
    const tasks = await tenant.tasks.findMany({
      where: {
        deleted_at: null,
        completed_at: null,
        board: { is: { active: true, deleted_at: null, ...(companyRole === 'OWNER' || companyRole === 'ADMIN' ? {} : { members: { some: { user_id: userId } } }) } },
        column: { is: { deleted_at: null, is_closed: false } },
        assigned_to: userId,
        AND: [
          { OR: [{ due_at: null }, { due_at: { lte: endOfSelectedDay } }] },
          { OR: [{ start_at: null }, { start_at: { lte: endOfSelectedDay } }] },
        ],
      },
      orderBy: [
        { priority: 'desc' },
        { due_at: { sort: 'asc', nulls: 'last' } },
        { updated_at: 'desc' },
        { task_number: 'desc' },
      ],
      take: 201,
      select: {
        id: true,
        board_id: true,
        column_id: true,
        party_id: true,
        category_id: true,
        parent_task_id: true,
        task_number: true,
        title: true,
        description: true,
        priority: true,
        assigned_to: true,
        start_at: true,
        due_at: true,
        remaining_minutes: true,
        position: true,
        created_at: true,
        updated_at: true,
        completed_at: true,
        party: { select: { id: true, name: true } },
        category: { select: { id: true, name: true, color: true, active: true } },
        board: { select: { id: true, name: true, task_key_prefix: true, allow_task_timer: true } },
        column: { select: { id: true, name: true, is_closed: true } },
        members: { select: { user_id: true, role: true } },
        labels: { select: { label: { select: { id: true, name: true, color: true } } } },
        _count: {
          select: {
            comments: true,
            checklists: true,
            subtasks: { where: { deleted_at: null } },
            relations_from: { where: { target_task: { deleted_at: null } } },
            relations_to: { where: { source_task: { deleted_at: null } } },
          },
        },
      },
    });
    const limited = tasks.length > 200;
    const visibleTasks = tasks.slice(0, 200);
    const attachmentCounts = visibleTasks.length
      ? await tenant.entity_photos.groupBy({
          by: ['entity_id'],
          where: {
            entity_type: 'task',
            entity_id: { in: visibleTasks.map(task => task.id) },
            deleted_at: null,
            files: { deleted_at: null },
          },
          _count: { _all: true },
        })
      : [];
    const attachmentsByTask = new Map(attachmentCounts.map(row => [row.entity_id, row._count._all]));
    return {
      items: visibleTasks.map(task => ({
        ...task,
        labels: task.labels.map(({ label }) => label),
        comments_count: task._count.comments,
        checklist_count: task._count.checklists,
        subtasks_count: task._count.subtasks,
        relations_count: task._count.relations_from + task._count.relations_to,
        attachments_count: attachmentsByTask.get(task.id) ?? 0,
      })),
      limited,
    };
  }

  async getTaskFollowUps(userId: string, days = 7, companyRole?: string) {
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw new BadRequestException('La antigüedad debe estar entre 1 y 365 días');
    }
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const tasks = await this.tenant.tasks.findMany({
      where: {
        deleted_at: null,
        completed_at: null,
        created_at: { lt: cutoff },
        board: { is: { active: true, deleted_at: null, ...(companyRole === 'OWNER' || companyRole === 'ADMIN' ? {} : { members: { some: { user_id: userId } } }) } },
        column: { is: { deleted_at: null, is_closed: false } },
        AND: [{ OR: [{ start_at: null }, { start_at: { lte: cutoff } }] }],
        OR: [
          { assigned_to: null, members: { none: {} } },
          { assigned_to: userId },
        ],
      },
      orderBy: [{ created_at: 'asc' }, { priority: 'desc' }, { task_number: 'asc' }],
      take: 501,
      select: {
        id: true,
        board_id: true,
        column_id: true,
        party_id: true,
        category_id: true,
        parent_task_id: true,
        task_number: true,
        title: true,
        description: true,
        priority: true,
        assigned_to: true,
        start_at: true,
        due_at: true,
        remaining_minutes: true,
        position: true,
        created_at: true,
        updated_at: true,
        completed_at: true,
        party: { select: { id: true, name: true } },
        category: { select: { id: true, name: true, color: true, active: true } },
        board: { select: { id: true, name: true, task_key_prefix: true } },
        column: { select: { id: true, name: true, is_closed: true } },
      },
    });
    const limited = tasks.length > 500;
    const items = tasks.slice(0, 500);
    return {
      unassigned: items.filter(task => task.assigned_to === null),
      mine: items.filter(task => task.assigned_to === userId),
      limited,
      days,
    };
  }

  async createBoard(dto: CreateTaskBoardDto, user: AuthUser) {
    const tenant = this.tenant;
    await this.validateParty(dto.party_id);
    const names = dto.columns?.length ? dto.columns.map(name => name.trim()) : DEFAULT_COLUMNS.map(column => column.name);
    if (names.some(name => !name) || new Set(names.map(name => name.toLocaleLowerCase('es'))).size !== names.length) {
      throw new BadRequestException('Los nombres de las columnas deben ser distintos y no pueden estar vacíos');
    }
    return tenant.$transaction(async (tx) => {
      const board = await tx.task_boards.create({
        data: {
          name: dto.name.trim(),
          task_key_prefix: (dto.task_key_prefix?.trim() || suggestTaskKeyPrefix(dto.name)).toUpperCase(),
          description: dto.description?.trim() || null,
          party_id: dto.party_id ?? null,
          is_default: (await tx.task_boards.count({ where: { deleted_at: null } })) === 0,
          require_work_log_on_transition: dto.require_work_log_on_transition ?? false,
          allow_task_timer: dto.allow_task_timer ?? false,
          task_timer_max_hours: dto.task_timer_max_hours ?? 8,
          created_by: user.id,
          columns: {
            create: names.map((name, position) => ({
              name,
              position,
              color: DEFAULT_COLUMNS[position]?.color ?? 'neutral',
              is_closed: position === names.length - 1 && names.length > 1,
            })),
          },
        },
        select: { id: true, name: true, task_key_prefix: true, description: true, is_default: true, require_work_log_on_transition: true, allow_task_timer: true, task_timer_max_hours: true },
      });
      await tx.task_board_members.create({ data: { board_id: board.id, user_id: user.id, role: 'MANAGER', created_by: user.id } });
      await tx.task_categories.createMany({ data: DEFAULT_TASK_CATEGORIES.map(category => ({ ...category, board_id: board.id, created_by: user.id })), skipDuplicates: true });
      return board;
    });
  }

  async updateBoard(boardId: string, dto: UpdateTaskBoardDto, user: AuthUser) {
    const tenant = this.tenant;
    const board = await tenant.task_boards.findFirst({
      where: { id: boardId, active: true, deleted_at: null },
      select: { id: true },
    });
    if (!board) throw new NotFoundException('Tablero no encontrado');
    await this.validateParty(dto.party_id);

    const desiredColumns = dto.columns.map(column => ({ ...column, name: column.name.trim() }));
    if (desiredColumns.some(column => !column.name) || new Set(desiredColumns.map(column => column.name.toLocaleLowerCase('es'))).size !== desiredColumns.length) {
      throw new BadRequestException('Los nombres de las columnas deben ser distintos y no pueden estar vacíos');
    }
    const existingColumns = await tenant.task_board_columns.findMany({
      where: { board_id: boardId, deleted_at: null },
      orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
      select: {
        id: true,
        name: true,
        is_closed: true,
        color: true,
        _count: { select: { tasks: { where: { deleted_at: null } } } },
      },
    });
    const existingById = new Map(existingColumns.map(column => [column.id, column]));
    const requestedIds = desiredColumns.flatMap(column => column.id ? [column.id] : []);
    if (new Set(requestedIds).size !== requestedIds.length || requestedIds.some(id => !existingById.has(id))) {
      throw new BadRequestException('Una o más listas no pertenecen a este tablero');
    }
    const retainedIds = new Set(requestedIds);
    const removedColumns = existingColumns.filter(column => !retainedIds.has(column.id));
    const populatedRemovedColumns = removedColumns.filter(column => column._count.tasks > 0);
    if (populatedRemovedColumns.length) {
      throw new BadRequestException(`Mové las tareas de estas listas antes de quitarlas: ${populatedRemovedColumns.map(column => column.name).join(', ')}`);
    }

    return tenant.$transaction(async tx => {
      await tx.task_boards.update({
        where: { id: boardId },
        data: {
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          party_id: dto.party_id ?? null,
          updated_by: user.id,
        },
      });
      for (const [position, column] of desiredColumns.entries()) {
        if (column.id) {
          await tx.task_board_columns.update({
            where: { id: column.id },
            data: { name: column.name, position, updated_by: user.id },
          });
        } else {
          await tx.task_board_columns.create({
            data: { board_id: boardId, name: column.name, position, color: 'neutral', is_closed: false, created_by: user.id },
          });
        }
      }
      if (removedColumns.length) {
        await tx.task_board_columns.updateMany({
          where: { id: { in: removedColumns.map(column => column.id) }, board_id: boardId, deleted_at: null },
          data: { deleted_at: new Date(), updated_by: user.id },
        });
      }
      return tx.task_boards.findUnique({
        where: { id: boardId },
        select: {
          id: true,
          name: true,
          task_key_prefix: true,
          description: true,
          party_id: true,
          party: { select: { id: true, name: true } },
          is_default: true,
          require_work_log_on_transition: true,
          allow_task_timer: true,
          task_timer_max_hours: true,
          columns: {
            where: { deleted_at: null },
            orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
            select: { id: true, name: true, position: true, color: true, is_closed: true },
          },
        },
      });
    });
  }

  async createColumn(boardId: string, dto: CreateTaskColumnDto, user: AuthUser) {
    const tenant = this.tenant;
    const board = await tenant.task_boards.findFirst({ where: { id: boardId, active: true, deleted_at: null }, select: { id: true } });
    if (!board) throw new NotFoundException('Tablero no encontrado');
    const name = dto.name.trim();
    const existing = await tenant.task_board_columns.findFirst({
      where: { board_id: boardId, deleted_at: null, name: { equals: name, mode: 'insensitive' } },
      select: { id: true },
    });
    if (existing) throw new BadRequestException('Ya existe una lista con ese nombre en este tablero');
    const count = await tenant.task_board_columns.count({ where: { board_id: boardId, deleted_at: null } });
    if (count >= 50) throw new BadRequestException('El tablero admite hasta 50 listas');
    return tenant.task_board_columns.create({
      data: { board_id: boardId, name, position: count, color: 'neutral', created_by: user.id },
      select: { id: true, name: true, position: true, color: true, is_closed: true },
    });
  }

  async updateBoardSettings(boardId: string, dto: UpdateTaskBoardSettingsDto, user: AuthUser) {
    const tenant = this.tenant;
    const board = await tenant.task_boards.findFirst({ where: { id: boardId, active: true, deleted_at: null }, select: { id: true } });
    if (!board) throw new NotFoundException('Tablero no encontrado');
    return tenant.task_boards.update({
      where: { id: boardId },
      data: { require_work_log_on_transition: dto.require_work_log_on_transition, ...(dto.allow_task_timer !== undefined ? { allow_task_timer: dto.allow_task_timer } : {}), ...(dto.task_timer_max_hours !== undefined ? { task_timer_max_hours: dto.task_timer_max_hours } : {}), updated_by: user.id },
      select: { id: true, require_work_log_on_transition: true, allow_task_timer: true, task_timer_max_hours: true },
    });
  }

  async moveColumn(columnId: string, dto: MoveTaskColumnDto, user: AuthUser) {
    const tenant = this.tenant;
    const column = await tenant.task_board_columns.findFirst({ where: { id: columnId, deleted_at: null }, select: { id: true, board_id: true } });
    if (!column) throw new NotFoundException('Lista no encontrada');
    const columns = await tenant.task_board_columns.findMany({
      where: { board_id: column.board_id, deleted_at: null },
      orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
      take: 50,
      select: { id: true },
    });
    const currentIndex = columns.findIndex(item => item.id === column.id);
    const targetIndex = Math.min(dto.position, columns.length - 1);
    if (currentIndex === -1 || currentIndex === targetIndex) return { success: true };
    const reordered = [...columns];
    const [moved] = reordered.splice(currentIndex, 1);
    reordered.splice(targetIndex, 0, moved!);
    await tenant.$transaction(reordered.map((item, position) => tenant.task_board_columns.update({ where: { id: item.id }, data: { position, updated_by: user.id } })));
    return { success: true };
  }

  async copyColumn(columnId: string, user: AuthUser) {
    const tenant = this.tenant;
    const source = await tenant.task_board_columns.findFirst({
      where: { id: columnId, deleted_at: null },
      select: { id: true, board_id: true, name: true, color: true, is_closed: true },
    });
    if (!source) throw new NotFoundException('Lista no encontrada');
    const sourceTasks = await tenant.tasks.findMany({
      where: { column_id: source.id, deleted_at: null },
      orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
      take: 501,
      select: {
        title: true, description: true, priority: true, party_id: true, assigned_to: true, start_at: true, due_at: true,
        category_id: true,
        labels: { select: { label_id: true } },
      },
    });
    if (sourceTasks.length > 500) throw new BadRequestException('Esta lista supera las 500 tareas; no se puede duplicar completa en una sola operación');
    const position = await tenant.task_board_columns.count({ where: { board_id: source.board_id, deleted_at: null } });
    const copyName = `${source.name.slice(0, 72)} (copia)`;
    return tenant.$transaction(async tx => {
      const copy = await tx.task_board_columns.create({
        data: { board_id: source.board_id, name: copyName, color: source.color, is_closed: source.is_closed, position, created_by: user.id },
        select: { id: true, name: true, position: true, color: true, is_closed: true },
      });
      for (const [index, task] of sourceTasks.entries()) {
        const taskNumber = await this.allocateTaskNumber(tx, source.board_id);
        await tx.tasks.create({
          data: {
            board_id: source.board_id,
            column_id: copy.id,
            task_number: taskNumber,
            title: task.title,
            description: task.description,
            priority: task.priority,
            party_id: task.party_id,
            category_id: task.category_id,
            assigned_to: task.assigned_to,
            start_at: task.start_at,
            due_at: task.due_at,
            position: index,
            completed_at: source.is_closed ? new Date() : null,
            created_by: user.id,
            labels: task.labels.length ? { create: task.labels.map(({ label_id }) => ({ label: { connect: { id: label_id } } })) } : undefined,
          },
          select: { id: true },
        });
      }
      return { ...copy, copied_tasks: sourceTasks.length };
    });
  }

  async moveAllTasks(columnId: string, dto: MoveAllTasksDto, user: AuthUser) {
    const tenant = this.tenant;
    const source = await tenant.task_board_columns.findFirst({ where: { id: columnId, deleted_at: null }, select: { id: true, board_id: true } });
    if (!source) throw new NotFoundException('Lista de origen no encontrada');
    const boardSettings = await tenant.task_boards.findUnique({ where: { id: source.board_id }, select: { require_work_log_on_transition: true } });
    if (boardSettings?.require_work_log_on_transition) {
      throw new BadRequestException('Este tablero exige registrar tiempo por tarea; desactivá la regla o mové las tareas una por una');
    }
    const target = await tenant.task_board_columns.findFirst({ where: { id: dto.target_column_id, board_id: source.board_id, deleted_at: null }, select: { id: true, is_closed: true } });
    if (!target) throw new BadRequestException('La lista de destino debe pertenecer al mismo tablero');
    if (target.id === source.id) throw new BadRequestException('Elegí una lista de destino diferente');
    const tasks = await tenant.tasks.findMany({
      where: { column_id: source.id, deleted_at: null },
      orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
      take: 1001,
      select: { id: true },
    });
    if (tasks.length > 1000) throw new BadRequestException('Esta acción admite hasta 1.000 tareas por vez');
    const maxPosition = await tenant.tasks.aggregate({ where: { column_id: target.id, deleted_at: null }, _max: { position: true } });
    await tenant.$transaction(async tx => {
      for (const [index, task] of tasks.entries()) {
        await tx.tasks.update({
          where: { id: task.id },
          data: { column_id: target.id, position: (maxPosition._max.position ?? -1) + index + 1, completed_at: target.is_closed ? new Date() : null, updated_by: user.id },
        });
      }
    });
    return { moved_tasks: tasks.length };
  }

  async updateColumnPreferences(columnId: string, userId: string, dto: TaskColumnPreferencesDto) {
    if (dto.is_pinned === undefined && dto.is_watching === undefined) throw new BadRequestException('No hay preferencias para actualizar');
    const tenant = this.tenant;
    const column = await tenant.task_board_columns.findFirst({ where: { id: columnId, deleted_at: null }, select: { id: true } });
    if (!column) throw new NotFoundException('Lista no encontrada');
    return tenant.task_board_column_preferences.upsert({
      where: { column_id_user_id: { column_id: columnId, user_id: userId } },
      create: { column_id: columnId, user_id: userId, is_pinned: dto.is_pinned ?? false, is_watching: dto.is_watching ?? false },
      update: { ...(dto.is_pinned !== undefined ? { is_pinned: dto.is_pinned } : {}), ...(dto.is_watching !== undefined ? { is_watching: dto.is_watching } : {}) },
      select: { is_pinned: true, is_watching: true },
    });
  }

  private async buildBoardTaskWhere(query: TaskBoardQueryDto, userId: string): Promise<Record<string, any>> {
    const taskWhere: Record<string, any> = {
      deleted_at: null,
      ...(query.party_ids ? { party_id: { in: this.parseFilterIds(query.party_ids) } } : query.party_id ? { party_id: query.party_id } : {}),
      ...(query.label_ids ? { labels: { some: { label_id: { in: this.parseFilterIds(query.label_ids) } } } } : {}),
      ...(query.category_ids ? { category_id: { in: this.parseFilterIds(query.category_ids) } } : {}),
      ...(query.completion === 'OPEN' ? { completed_at: null } : query.completion === 'COMPLETED' ? { completed_at: { not: null } } : {}),
      ...(query.priority ? { priority: query.priority } : {}),
    };
    const memberIds = query.member_ids ? query.member_ids.split(',').filter(id => id === 'NONE' || id === 'ME' || /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) : [];
    const selectedMembers = memberIds.filter(id => !['NONE', 'ME'].includes(id));
    if (memberIds.length) {
      const or: any[] = [];
      if (memberIds.includes('NONE')) or.push({ assigned_to: null, members: { none: {} } });
      const actualIds = [...new Set([...selectedMembers, ...(memberIds.includes('ME') ? [userId] : [])])];
      if (actualIds.length) or.push({ OR: [{ assigned_to: { in: actualIds } }, { members: { some: { user_id: { in: actualIds } } } }] });
      taskWhere.AND = [...(taskWhere.AND ?? []), { OR: or }];
    }
    if (query.due_status === 'NO_DUE') taskWhere.due_at = null;
    if (query.due_status && ['OVERDUE', 'TODAY', 'TOMORROW'].includes(query.due_status)) {
      const dateParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      const datePart = (type: string) => dateParts.find(part => part.type === type)?.value ?? '';
      const start = new Date(`${datePart('year')}-${datePart('month')}-${datePart('day')}T03:00:00.000Z`);
      const tomorrow = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      const nextDay = new Date(tomorrow.getTime() + 24 * 60 * 60 * 1000);
      taskWhere.completed_at = null;
      taskWhere.due_at = query.due_status === 'OVERDUE' ? { lt: start } : query.due_status === 'TODAY' ? { gte: start, lt: tomorrow } : { gte: tomorrow, lt: nextDay };
    }
    const search = query.search?.trim();
    if (search) {
      const keyMatch = search.match(/\b([a-z0-9]{1,8})-?(\d{1,9})\b/i);
      const companyId = this.context().companyId!;
      const matchingUsers = await this.db.getDefaultClient().company_users.findMany({
        where: { company_id: companyId, user: { active: true, deleted_at: null, name: { contains: search, mode: 'insensitive' } } },
        select: { user_id: true }, take: 100,
      });
      const matchingUserIds = matchingUsers.map(row => row.user_id);
      taskWhere.AND = [...(taskWhere.AND ?? []), { OR: [
        { title: { contains: search, mode: 'insensitive' } },
        ...(keyMatch ? [{ task_number: Number(keyMatch[2]), board: { task_key_prefix: { equals: keyMatch[1], mode: 'insensitive' } } }] : []),
        { description: { contains: search, mode: 'insensitive' } },
        { party: { name: { contains: search, mode: 'insensitive' } } },
        { labels: { some: { label: { name: { contains: search, mode: 'insensitive' } } } } },
        { category: { name: { contains: search, mode: 'insensitive' } } },
        ...(matchingUserIds.length ? [{ assigned_to: { in: matchingUserIds } }, { members: { some: { user_id: { in: matchingUserIds } } } }] : []),
      ] }];
    }
    return taskWhere;
  }

  async getBoard(boardId: string, query: TaskBoardQueryDto, userId: string) {
    const taskWhere = await this.buildBoardTaskWhere(query, userId);
    const board = await this.tenant.task_boards.findFirst({
      where: { id: boardId, active: true, deleted_at: null },
      select: {
        id: true,
        name: true,
        task_key_prefix: true,
        description: true,
        party_id: true,
        party: { select: { id: true, name: true } },
        is_default: true,
        require_work_log_on_transition: true,
        allow_task_timer: true,
        task_timer_max_hours: true,
        columns: {
          where: { deleted_at: null },
          orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
          select: {
            id: true,
            name: true,
            position: true,
            color: true,
            is_closed: true,
            preferences: { where: { user_id: userId }, select: { is_pinned: true, is_watching: true }, take: 1 },
            _count: {
              select: {
                tasks: { where: taskWhere as any },
              },
            },
            tasks: {
              where: taskWhere as any,
              orderBy: [{ position: 'asc' }, { updated_at: 'desc' }],
              take: 100,
              select: {
                id: true,
                task_number: true,
                title: true,
                description: true,
                priority: true,
                assigned_to: true,
                start_at: true,
                due_at: true,
                remaining_minutes: true,
                position: true,
                created_at: true,
                updated_at: true,
                completed_at: true,
                party: { select: { id: true, name: true } },
                category: { select: { id: true, name: true, color: true, active: true } },
                members: { select: { user_id: true, role: true } },
                labels: { select: { label: { select: { id: true, name: true, color: true } } } },
                _count: { select: { comments: true, checklists: true, subtasks: true } },
              },
            },
          },
        },
      },
    });
    if (!board) throw new NotFoundException('Tablero no encontrado');
    const decorated = await this.attachAssignees(board.columns.flatMap(column => column.tasks));
    const workMinutesByTask = await this.getTaskWorkMinuteTotals(decorated.map(task => task.id), userId);
    const taskMap = new Map(decorated.map(task => [task.id, {
      ...task,
      work_minutes_total: workMinutesByTask.get(task.id)?.total_minutes ?? 0,
      remaining_minutes_total: workMinutesByTask.get(task.id)?.total_remaining_minutes ?? 0,
    }]));
    return {
      ...board,
      columns: [...board.columns]
        .sort((a, b) => Number(b.preferences[0]?.is_pinned ?? false) - Number(a.preferences[0]?.is_pinned ?? false) || a.position - b.position)
        .map(column => ({
        ...column,
        is_pinned: column.preferences[0]?.is_pinned ?? false,
        is_watching: column.preferences[0]?.is_watching ?? false,
        total_tasks: column._count.tasks,
        tasks: column.tasks.map(task => ({
          ...(taskMap.get(task.id) ?? task),
          labels: task.labels.map(({ label }) => label),
          category: task.category,
          comments_count: task._count.comments,
          checklist_count: task._count.checklists,
          subtasks_count: task._count.subtasks,
        })),
        limited: column._count.tasks > column.tasks.length,
      })),
    };
  }

  async getBoardColumns(boardId: string) {
    const tenant = this.tenant;
    const board = await tenant.task_boards.findFirst({
      where: { id: boardId, active: true, deleted_at: null },
      select: { id: true },
    });
    if (!board) throw new NotFoundException('Tablero no encontrado');
    return tenant.task_board_columns.findMany({
      where: { board_id: board.id, deleted_at: null },
      orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
      select: { id: true, name: true, position: true, is_closed: true },
    });
  }

  async getBoardTimeSummary(boardId: string, query: TaskBoardQueryDto, userId: string) {
    const tenant = this.tenant;
    const board = await tenant.task_boards.findFirst({
      where: { id: boardId, active: true, deleted_at: null },
      select: { id: true },
    });
    if (!board) throw new NotFoundException('Tablero no encontrado');

    const periodStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const taskWhere = await this.buildBoardTaskWhere(query, userId);
    const filteredBoardTasks = { ...taskWhere, board_id: boardId };
    const recentlyActiveWithoutTimeWhere = {
      ...filteredBoardTasks,
      AND: [
        ...(taskWhere.AND ?? []),
        { OR: [{ created_at: { gte: periodStart } }, { updated_at: { gte: periodStart } }, { completed_at: { gte: periodStart } }] },
        { work_logs: { none: { created_at: { gte: periodStart } } } },
      ],
    };

    const [loggedTime, withoutTimeCount, withoutTimeTasks] = await Promise.all([
      tenant.task_work_logs.aggregate({
        where: {
          created_at: { gte: periodStart },
          task: { is: filteredBoardTasks as any },
        },
        _sum: { minutes: true },
      }),
      tenant.tasks.count({ where: recentlyActiveWithoutTimeWhere as any }),
      tenant.tasks.findMany({
        where: recentlyActiveWithoutTimeWhere as any,
        orderBy: [{ updated_at: 'desc' }, { created_at: 'desc' }],
        take: 100,
        select: {
          id: true,
          task_number: true,
          title: true,
          assigned_to: true,
          completed_at: true,
          column: { select: { id: true, name: true } },
        },
      }),
    ]);

    return {
      period_start: periodStart.toISOString(),
      total_minutes: loggedTime._sum.minutes ?? 0,
      without_time_count: withoutTimeCount,
      without_time_limited: withoutTimeCount > withoutTimeTasks.length,
      without_time_tasks: withoutTimeTasks,
    };
  }

  async getSalesPipeline(query: TaskSalesPipelineQueryDto, userId: string, companyRole?: string) {
    const { stage, page = 1 } = query;
    const tenant = this.tenant;
    const filters = await this.buildBoardTaskWhere(query, userId);
    const scope: Prisma.tasksWhereInput = {
      ...filters,
      board: { active: true, deleted_at: null, ...(companyRole === 'OWNER' || companyRole === 'ADMIN' ? {} : { members: { some: { user_id: userId } } }) },
      column: { deleted_at: null },
    };
    const stages = stage ? [stage] : Object.values(TaskSalesStage);
    const counts = await tenant.tasks.groupBy({
      by: ['sales_stage'],
      where: { ...scope, sales_stage: { in: stages } },
      _count: { _all: true },
    });
    const countFor = (value: TaskSalesStage) => counts.find(row => row.sales_stage === value)?._count._all ?? 0;
    const groups = await Promise.all(stages.map(async value => ({
      stage: value,
      total: countFor(value),
      items: countFor(value) <= (page - 1) * SALES_TASK_PAGE_SIZE ? [] : await tenant.tasks.findMany({
        where: { ...scope, sales_stage: value },
        orderBy: [{ due_at: 'asc' }, { updated_at: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * SALES_TASK_PAGE_SIZE,
        take: SALES_TASK_PAGE_SIZE,
        select: SALES_TASK_SELECT,
      }),
    })));
    return { groups };
  }

  async getSalesCandidates(search: string, userId: string, companyRole?: string) {
    const term = search.trim();
    if (term.length < 2) return [];
    const match: Prisma.tasksWhereInput[] = [
      { title: { contains: term, mode: 'insensitive' } },
      { party: { name: { contains: term, mode: 'insensitive' } } },
    ];
    for (let prefixLength = 1; prefixLength <= Math.min(term.length - 1, 8); prefixLength++) {
      const prefix = term.slice(0, prefixLength);
      const number = term.slice(prefixLength).replace(/^-/, '');
      if (/^[a-z0-9]+$/i.test(prefix) && /^\d{1,9}$/.test(number)) {
        match.push({ task_number: Number(number), board: { task_key_prefix: prefix.toUpperCase() } });
      }
    }
    return this.tenant.tasks.findMany({
      where: {
        deleted_at: null,
        sales_stage: null,
        board: { active: true, deleted_at: null, ...(companyRole === 'OWNER' || companyRole === 'ADMIN' ? {} : { members: { some: { user_id: userId } } }) },
        column: { deleted_at: null },
        OR: match,
      },
      orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
      take: 20,
      select: SALES_TASK_SELECT,
    });
  }

  async updateSalesStage(taskId: string, stage: TaskSalesStage | null, userId: string) {
    return this.tenant.$transaction(async tx => {
      const scope: Prisma.tasksWhereInput = {
        id: taskId,
        deleted_at: null,
        board: { active: true, deleted_at: null },
        column: { deleted_at: null },
      };
      const changed = await tx.tasks.updateMany({
        where: {
          ...scope,
          ...(stage === null
            ? { sales_stage: { not: null } }
            : { OR: [{ sales_stage: null }, { sales_stage: { not: stage } }] }),
        },
        data: { sales_stage: stage, updated_by: userId },
      });
      if (changed.count) {
        await recordTaskHistory(tx, taskId, userId, 'sales_stage_changed', stage === null
          ? 'Quitó la tarea de Oportunidades'
          : TASK_SALES_STAGE_LABELS[stage]);
      }
      const task = await tx.tasks.findFirst({ where: scope, select: SALES_TASK_SELECT });
      if (!task) throw new NotFoundException('Tarea no encontrada');
      return task;
    });
  }

  async getTasksByParty(partyId: string, limit = 100, userId?: string, companyRole?: string) {
    this.context();
    const tenant = this.db.getClientForCurrentContext();
    const party = await tenant.business_parties.findFirst({
      where: {
        id: partyId,
        deleted_at: null,
        OR: [
          { type: 'CUSTOMER' },
          { roles: { some: { role: 'CUSTOMER', active: true } } },
        ],
      },
      select: { id: true },
    });
    if (!party) throw new NotFoundException('Cliente no encontrado');
    const tasks = await tenant.tasks.findMany({
      where: { party_id: partyId, deleted_at: null, board: companyRole === 'OWNER' || companyRole === 'ADMIN' ? undefined : { members: { some: { user_id: userId ?? '' } } } },
      orderBy: [{ due_at: 'asc' }, { updated_at: 'desc' }],
      take: Math.min(limit, 200),
      select: {
        id: true,
        board_id: true,
        task_number: true,
        title: true,
        description: true,
        priority: true,
        assigned_to: true,
        due_at: true,
        position: true,
        updated_at: true,
        completed_at: true,
        sales_stage: true,
        party: { select: { id: true, name: true } },
        board: { select: { name: true, task_key_prefix: true } },
        column: { select: { name: true, is_closed: true } },
        members: { select: { user_id: true, role: true } },
      },
    });
    return this.attachAssignees(tasks);
  }

  async getMembers() {
    const context = this.context();
    const members = await this.db.getDefaultClient().company_users.findMany({
      where: { company_id: context.companyId, user: { active: true, deleted_at: null } },
      select: { user: { select: profileIdentitySelection } },
      take: 500,
    });
    return members.map(({ user }) => withAvatar(user)).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  }

  async getWorkLogs(taskId: string) {
    const tenant = this.tenant;
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const logs = await tenant.task_work_logs.findMany({
      where: { task_id: taskId },
      orderBy: { created_at: 'desc' },
      take: 200,
      select: { id: true, user_id: true, minutes: true, description: true, created_at: true },
    });
    const userIds = [...new Set(logs.map(log => log.user_id))];
    const users = userIds.length ? await this.db.getDefaultClient().users.findMany({ where: { id: { in: userIds } }, select: profileIdentitySelection, take: userIds.length }) : [];
    const byId = indexProfileIdentities(users);
    const [timeTotals] = await tenant.$queryRaw<Array<{
      direct_minutes: number; subtasks_minutes: number; direct_remaining_minutes: number; subtasks_remaining_minutes: number;
    }>>`
      WITH RECURSIVE task_tree AS (
        SELECT t.id, ARRAY[t.id]::uuid[] AS path
        FROM tenant.tasks t
        WHERE t.id = ${taskId}::uuid AND t.deleted_at IS NULL

        UNION ALL

        SELECT child.id, parent.path || child.id
        FROM tenant.tasks child
        JOIN task_tree parent ON child.parent_task_id = parent.id
        WHERE child.deleted_at IS NULL
          AND NOT (child.id = ANY(parent.path))
      )
      , tracked AS (
        SELECT task_id, minutes FROM tenant.task_work_logs WHERE task_id IN (SELECT id FROM task_tree)
        UNION ALL
        SELECT task_id, FLOOR((elapsed_seconds + CASE WHEN started_at IS NULL THEN 0 ELSE EXTRACT(EPOCH FROM (now() - started_at)) END) / 60)::int AS minutes
        FROM tenant.task_active_timers WHERE task_id IN (SELECT id FROM task_tree)
      )
      , tracked_totals AS (
        SELECT task_id, SUM(minutes)::int AS minutes FROM tracked GROUP BY task_id
      )
      SELECT
        COALESCE(SUM(CASE WHEN tree.id = ${taskId}::uuid THEN tracked_totals.minutes ELSE 0 END), 0)::int AS direct_minutes,
        COALESCE(SUM(CASE WHEN tree.id <> ${taskId}::uuid THEN tracked_totals.minutes ELSE 0 END), 0)::int AS subtasks_minutes,
        COALESCE(MAX(CASE WHEN tree.id = ${taskId}::uuid THEN task.remaining_minutes ELSE NULL END), 0)::int AS direct_remaining_minutes,
        COALESCE(SUM(CASE WHEN tree.id <> ${taskId}::uuid THEN task.remaining_minutes ELSE 0 END), 0)::int AS subtasks_remaining_minutes
      FROM task_tree tree
      JOIN tenant.tasks task ON task.id = tree.id
      LEFT JOIN tracked_totals ON tracked_totals.task_id = tree.id
    `;
    const directMinutes = timeTotals?.direct_minutes ?? 0;
    const subtasksMinutes = timeTotals?.subtasks_minutes ?? 0;
    return {
      items: logs.map(log => {
        const user = byId.get(log.user_id);
        return { ...log, user_name: user?.name ?? 'Usuario', user_avatar: user?.avatar ?? null };
      }),
      direct_minutes: directMinutes,
      subtasks_minutes: subtasksMinutes,
      total_minutes: directMinutes + subtasksMinutes,
      direct_remaining_minutes: timeTotals?.direct_remaining_minutes ?? 0,
      subtasks_remaining_minutes: timeTotals?.subtasks_remaining_minutes ?? 0,
      total_remaining_minutes: (timeTotals?.direct_remaining_minutes ?? 0) + (timeTotals?.subtasks_remaining_minutes ?? 0),
      limited: logs.length === 200,
    };
  }

  async addManualWorkLog(taskId: string, dto: CreateTaskManualWorkLogDto, user: AuthUser) {
    const tenant = this.tenant;
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    return tenant.$transaction(async tx => {
      const log = await tx.task_work_logs.create({
        data: { task_id: taskId, user_id: user.id, minutes: dto.minutes, description: dto.description?.trim() || null },
        select: { id: true, user_id: true, minutes: true, description: true, created_at: true },
      });
      if (dto.remaining_minutes !== undefined) {
        await tx.tasks.update({ where: { id: taskId }, data: { remaining_minutes: dto.remaining_minutes } });
      }
      return log;
    });
  }

  private timerResponse(timer: TaskTimer, legacy = false) {
    return {
      task_id: timer.task_id,
      task_title: timer.task.title,
      board_id: timer.task.board_id,
      board_name: timer.task.board.name,
      board_allows_timer: timer.task.board.allow_task_timer,
      max_timer_hours: timer.task.board.task_timer_max_hours,
      timer_key: legacy ? timer.created_at.toISOString() : timer.timer_key,
      continuation_confirmed: !!timer.continuation_confirmed_at,
      started_at: timer.started_at,
      elapsed_seconds: timer.elapsed_seconds,
      paused: !timer.started_at,
    };
  }

  private async findTimer(identity: TimerIdentity) {
    const { user_id, task_id, timer_key } = identity;
    return this.tenant.task_active_timers.findUnique({
      where: { user_id_task_id: { user_id, task_id }, timer_key },
      include: timerInclude,
    });
  }

  private async reconcileTimer(timer: TaskTimer, legacy = false) {
    if (timerExpiry(timer)) {
      const identity = timerIdentity(timer);
      if (await finalizeActiveTaskTimer(this.tenant, identity, { expired: true })) return null;
      const current = await this.findTimer(identity);
      return current ? this.timerResponse(current, legacy) : null;
    }
    return this.timerResponse(timer, legacy);
  }

  async listTaskTimers(user: AuthUser, cursor?: string) {
    const take = 100;
    const rows = await this.tenant.task_active_timers.findMany({
      where: { user_id: user.id, ...(cursor ? { task_id: { gt: cursor } } : {}) },
      orderBy: { task_id: 'asc' },
      include: timerInclude,
      take: take + 1,
    });
    const page = rows.slice(0, take);
    const timers: ReturnType<TasksService['timerResponse']>[] = [];
    for (const row of page) {
      const timer = await this.reconcileTimer(row);
      if (timer) timers.push(timer);
    }
    return { timers, next_cursor: rows.length > take ? page[page.length - 1].task_id : null };
  }

  private async findSingletonTimer(user: AuthUser, mutation = false) {
    const rows = await this.tenant.task_active_timers.findMany({
      where: { user_id: user.id }, take: 2, include: timerInclude,
    });
    if (rows.length > 1 && mutation) {
      throw new ConflictException({ code: 'TASK_TIMER_AMBIGUOUS', message: 'Hay varios temporizadores activos. Indicá la tarea que querés modificar.' });
    }
    return rows.length === 1 ? rows[0] : null;
  }

  async getActiveTaskTimer(user: AuthUser) {
    const timer = await this.findSingletonTimer(user);
    return timer ? this.reconcileTimer(timer, true) : null;
  }

  async startTaskTimer(taskId: string, user: AuthUser, legacy = true) {
    const tenant = this.tenant;
    if (legacy) await this.getActiveTaskTimer(user);
    const task = await tenant.tasks.findFirst({
      where: { id: taskId, deleted_at: null },
      select: { id: true, board: { select: { allow_task_timer: true } } },
    });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    if (!task.board.allow_task_timer) throw new BadRequestException('El temporizador no está habilitado para este tablero');

    const timer = await tenant.$transaction(async tx => {
      // Serialize starts for this user so the legacy singleton check remains safe.
      await tx.$queryRaw`
        WITH acquired AS (SELECT pg_advisory_xact_lock(hashtextextended(${`task-timer:${user.id}`}, 0)))
        SELECT TRUE AS locked FROM acquired`;
      const timers = tx.task_active_timers;
      const where = { user_id: user.id, task_id: task.id };
      let existing: TaskTimer | null;
      if (legacy) {
        const rows = await timers.findMany({ where: { user_id: user.id }, take: 2, include: timerInclude });
        if (rows.length > 1 || (rows[0] && rows[0].task_id !== task.id)) {
          throw new BadRequestException({ code: 'TASK_TIMER_ALREADY_RUNNING', message: 'Ya tenés otro temporizador abierto. Finalizalo antes de iniciar este.' });
        }
        existing = rows[0] ?? null;
      } else {
        existing = await timers.findUnique({ where: { user_id_task_id: where }, include: timerInclude });
      }
      if (existing) {
        if (legacy && !existing.started_at) {
          const started_at = new Date();
          const changed = await timers.updateMany({ where: timerState(existing), data: { started_at } });
          if (changed.count) return { ...existing, started_at };
          return timers.findUnique({ where: { user_id_task_id: where, timer_key: existing.timer_key }, include: timerInclude });
        }
        return existing;
      }
      return timers.create({ data: { ...where, started_at: new Date() }, include: timerInclude });
    });
    if (!timer) return null;
    return legacy ? this.reconcileTimer(timer, true) : this.timerResponse(timer);
  }

  private async updateTimer(timer: TaskTimer, data: Partial<Pick<TaskTimer, 'started_at' | 'elapsed_seconds' | 'continuation_confirmed_at'>>, legacy: boolean) {
    const changed = await this.tenant.task_active_timers.updateMany({ where: timerState(timer), data });
    if (!changed.count) throw new ConflictException('El temporizador cambió. Actualizá su estado y volvé a intentar.');
    return this.reconcileTimer({ ...timer, ...data }, legacy);
  }

  async pauseTaskTimer(user: AuthUser, target?: Pick<TimerIdentity, 'task_id' | 'timer_key'>) {
    const timer = target ? await this.findTimer({ ...target, user_id: user.id }) : await this.findSingletonTimer(user, true);
    if (!timer) throw new NotFoundException('No hay un temporizador activo');
    return timer.started_at
      ? this.updateTimer(timer, { started_at: null, elapsed_seconds: elapsedTimerSeconds(timer) }, !target)
      : this.reconcileTimer(timer, !target);
  }

  async resumeTaskTimer(user: AuthUser, target?: Pick<TimerIdentity, 'task_id' | 'timer_key'>) {
    const timer = target ? await this.findTimer({ ...target, user_id: user.id }) : await this.findSingletonTimer(user, true);
    if (!timer) throw new NotFoundException('No hay un temporizador pausado');
    if (timer.started_at) return this.reconcileTimer(timer, !target);
    if (!timer.task.board.allow_task_timer) throw new BadRequestException('El temporizador está deshabilitado para este tablero');
    return this.updateTimer(timer, { started_at: new Date() }, !target);
  }

  async confirmTaskTimerContinuation(user: AuthUser, target?: Pick<TimerIdentity, 'task_id' | 'timer_key'>) {
    const timer = target ? await this.findTimer({ ...target, user_id: user.id }) : await this.findSingletonTimer(user, true);
    if (!timer?.started_at) throw new NotFoundException('No hay un temporizador corriendo');
    if (timer.continuation_confirmed_at) return this.reconcileTimer(timer, !target);

    const elapsedSeconds = elapsedTimerSeconds(timer);
    const maxSeconds = timer.task.board.task_timer_max_hours * 3600;
    const promptAtSeconds = maxSeconds - CONTINUATION_PROMPT_LEAD_SECONDS;
    if (timerExpiry(timer, elapsedSeconds)) {
      await finalizeActiveTaskTimer(this.tenant, timerIdentity(timer), { expired: true });
      throw new BadRequestException(elapsedSeconds >= maxSeconds
        ? 'El temporizador alcanzó el tope configurado y se detuvo'
        : 'El tiempo para confirmar venció y el temporizador se detuvo');
    }
    if (elapsedSeconds < promptAtSeconds) {
      throw new BadRequestException('El aviso de continuidad no está disponible para este temporizador');
    }
    return this.updateTimer(timer, { continuation_confirmed_at: new Date() }, !target);
  }

  async finishTaskTimer(dto: FinishTaskTimerDto, user: AuthUser, target?: Pick<TimerIdentity, 'task_id' | 'timer_key'>) {
    const timer = target ? { ...target, user_id: user.id } : await this.findSingletonTimer(user, true);
    const result = timer && await finalizeActiveTaskTimer(this.tenant, timerIdentity(timer), { description: dto.description?.trim() || null });
    if (!result) throw new NotFoundException('No hay un temporizador para finalizar');
    return { success: true, work_log: result };
  }

  async getLabels() {
    return this.tenant.task_labels.findMany({
      where: { active: true },
      orderBy: { name: 'asc' },
      take: 200,
      select: { id: true, name: true, color: true },
    });
  }

  async getCategories(boardId?: string, userId?: string, companyRole?: string) {
    const tenant = this.tenant;
    if (!boardId) {
      const visibleBoards: Array<{ id: string }> = [];
      let skip = 0;
      while (true) {
        const page = await this.getBoards(skip, 100, userId, companyRole);
        visibleBoards.push(...page);
        if (page.length < 100) break;
        skip += page.length;
      }
      return tenant.task_categories.findMany({ where: { board_id: { in: visibleBoards.map(board => board.id) }, active: true }, orderBy: [{ name: 'asc' }, { board_id: 'asc' }], take: 500, select: { id: true, board_id: true, name: true, color: true, active: true, board: { select: { name: true } } } });
    }
    await this.assertBoardAccess(boardId, userId ?? this.context().userId!, companyRole ?? this.context().role);
    const existing = await tenant.task_categories.findMany({ where: { board_id: boardId }, select: { name: true }, take: 200 });
    const existingNames = new Set(existing.map(item => item.name.toLocaleLowerCase('es')));
    const missing = DEFAULT_TASK_CATEGORIES.filter(item => !existingNames.has(item.name.toLocaleLowerCase('es')));
    if (missing.length) {
      await tenant.task_categories.createMany({ data: missing.map(item => ({ ...item, board_id: boardId })), skipDuplicates: true });
    }
    return tenant.task_categories.findMany({ where: { board_id: boardId }, orderBy: [{ active: 'desc' }, { name: 'asc' }], take: 200, select: { id: true, board_id: true, name: true, color: true, active: true } });
  }

  async createCategory(boardId: string, dto: CreateTaskCategoryDto, user: AuthUser, companyRole?: string) {
    const tenant = this.tenant;
    await this.assertBoardAccess(boardId, user.id, companyRole);
    const name = dto.name.trim();
    const existing = await tenant.task_categories.findFirst({ where: { board_id: boardId, name: { equals: name, mode: 'insensitive' } } });
    if (existing) {
      if (!existing.active) return tenant.task_categories.update({ where: { id: existing.id }, data: { active: true, color: dto.color ?? existing.color }, select: { id: true, board_id: true, name: true, color: true, active: true } });
      throw new BadRequestException('Ya existe una categoría con ese nombre');
    }
    return tenant.task_categories.create({ data: { board_id: boardId, name, color: dto.color ?? 'neutral', created_by: user.id }, select: { id: true, board_id: true, name: true, color: true, active: true } });
  }

  async copyCategoriesToBoard(boardId: string, categories: CreateTaskCategoryDto[], user: AuthUser, companyRole?: string) {
    const tenant = this.tenant;
    await this.assertBoardAccess(boardId, user.id, companyRole);
    const unique = new Map<string, { name: string; color: string }>();
    for (const category of categories) {
      const name = category.name.trim();
      if (!name) throw new BadRequestException('Las categorías copiadas deben tener un nombre');
      const key = name.toLocaleLowerCase('es');
      if (!unique.has(key)) unique.set(key, { name, color: category.color ?? 'neutral' });
    }

    return tenant.$transaction(async tx => {
      let created = 0;
      let reactivated = 0;
      let existing = 0;
      for (const category of unique.values()) {
        const current = await tx.task_categories.findFirst({
          where: { board_id: boardId, name: { equals: category.name, mode: 'insensitive' } },
          select: { id: true, active: true },
        });
        if (!current) {
          await tx.task_categories.create({ data: { board_id: boardId, name: category.name, color: category.color, created_by: user.id } });
          created++;
        } else if (!current.active) {
          await tx.task_categories.update({ where: { id: current.id }, data: { active: true, color: category.color } });
          reactivated++;
        } else {
          existing++;
        }
      }
      return { created, reactivated, existing, total: unique.size };
    });
  }

  async updateCategory(categoryId: string, dto: UpdateTaskCategoryDto) {
    const tenant = this.tenant;
    if (dto.name !== undefined && (typeof dto.name !== 'string' || !dto.name.trim())) throw new BadRequestException('El nombre de la categoría no puede quedar vacío');
    const current = await tenant.task_categories.findUnique({ where: { id: categoryId }, select: { id: true, board_id: true } });
    if (!current) throw new NotFoundException('Categoría no encontrada');
    if (dto.name?.trim()) {
      const duplicate = await tenant.task_categories.findFirst({ where: { id: { not: categoryId }, board_id: current.board_id, name: { equals: dto.name.trim(), mode: 'insensitive' } }, select: { id: true } });
      if (duplicate) throw new BadRequestException('Ya existe una categoría con ese nombre');
    }
    return tenant.task_categories.update({ where: { id: categoryId }, data: { ...(dto.name !== undefined ? { name: dto.name.trim() } : {}), ...(dto.color !== undefined ? { color: dto.color } : {}), ...(dto.active !== undefined ? { active: dto.active } : {}) }, select: { id: true, board_id: true, name: true, color: true, active: true } });
  }

  private parseFilterIds(value: string) {
    return [...new Set(value.split(',').map(item => item.trim()).filter(item => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item)))];
  }

  async createLabel(dto: CreateTaskLabelDto, user: AuthUser) {
    const tenant = this.tenant;
    const name = dto.name?.trim() || null;
    if (name) {
      const existing = await tenant.task_labels.findUnique({ where: { name } });
      if (existing) {
        if (!existing.active) return tenant.task_labels.update({ where: { id: existing.id }, data: { active: true, color: dto.color ?? existing.color } });
        return existing;
      }
    }
    return tenant.task_labels.create({
      data: { name, color: dto.color ?? 'primary', created_by: user.id },
      select: { id: true, name: true, color: true },
    });
  }

  async updateLabel(labelId: string, dto: UpdateTaskLabelDto) {
    const tenant = this.tenant;
    const current = await tenant.task_labels.findUnique({ where: { id: labelId }, select: { id: true } });
    if (!current) throw new NotFoundException('Etiqueta no encontrada');

    const name = dto.name === undefined ? undefined : dto.name?.trim() || null;
    if (typeof name === 'string') {
      const duplicate = await tenant.task_labels.findUnique({ where: { name }, select: { id: true } });
      if (duplicate && duplicate.id !== labelId) throw new BadRequestException('Ya existe una etiqueta con ese nombre');
    }

    return tenant.task_labels.update({
      where: { id: labelId },
      data: { ...(dto.name !== undefined ? { name } : {}), ...(dto.color !== undefined ? { color: dto.color } : {}) },
      select: { id: true, name: true, color: true },
    });
  }

  private async requireTaskComment(taskId: string, commentId: string) {
    const tenant = this.tenant;
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const comment = await tenant.task_comments.findFirst({
      where: { id: commentId, task_id: taskId },
      select: { id: true, created_by: true, content: true },
    });
    if (!comment) throw new NotFoundException('Comentario no encontrado');
    return comment;
  }

  async getComments(taskId: string, userId: string) {
    const tenant = this.tenant;
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const comments = await tenant.$queryRaw(Prisma.sql`
      SELECT id, content, created_at, created_by, edited_at
      FROM "tenant"."task_comments"
      WHERE task_id = ${taskId}::uuid
      ORDER BY created_at ASC
      LIMIT 200
    `) as Array<{ id: string; content: string; created_at: Date; created_by: string; edited_at: Date | null }>;
    if (!comments.length) return [];
    const commentIds = comments.map(comment => comment.id);
    const commentIdParams = Prisma.join(commentIds.map(id => Prisma.sql`${id}::uuid`));
    const emojiParams = Prisma.join(TASK_COMMENT_REACTION_EMOJIS.map(emoji => Prisma.sql`${emoji}::varchar`));
    const [users, reactionCounts, userReactions] = await Promise.all([
      this.db.getDefaultClient().users.findMany({
        where: { id: { in: [...new Set(comments.map(comment => comment.created_by))] } },
        select: profileIdentitySelection,
        take: comments.length,
      }),
      tenant.$queryRaw(Prisma.sql`
        SELECT comment_id::text AS comment_id, emoji, COUNT(*)::int AS count
        FROM "tenant"."task_comment_reactions"
        WHERE comment_id IN (${commentIdParams}) AND emoji IN (${emojiParams})
        GROUP BY comment_id, emoji
      `) as Promise<Array<{ comment_id: string; emoji: string; count: number }>>,
      tenant.$queryRaw(Prisma.sql`
        SELECT comment_id::text AS comment_id, emoji
        FROM "tenant"."task_comment_reactions"
        WHERE comment_id IN (${commentIdParams}) AND user_id = ${userId}::uuid
      `) as Promise<Array<{ comment_id: string; emoji: string }>>,
    ]);
    const byId = indexProfileIdentities(users);
    const ownReactionKeys = new Set(userReactions.map(reaction => `${reaction.comment_id}:${reaction.emoji}`));
    const reactionsByComment = new Map<string, Array<{ emoji: string; count: number; reacted_by_me: boolean }>>();
    for (const reaction of reactionCounts) {
      const reactions = reactionsByComment.get(reaction.comment_id) ?? [];
      reactions.push({
        emoji: reaction.emoji,
        count: reaction.count,
        reacted_by_me: ownReactionKeys.has(`${reaction.comment_id}:${reaction.emoji}`),
      });
      reactionsByComment.set(reaction.comment_id, reactions);
    }
    return comments.map(comment => ({
      ...comment,
      author: byId.get(comment.created_by) ?? null,
      reactions: reactionsByComment.get(comment.id) ?? [],
    }));
  }

  async getCommentReactionUsers(taskId: string, commentId: string, emoji: string) {
    if (!TASK_COMMENT_REACTION_EMOJIS.includes(emoji as typeof TASK_COMMENT_REACTION_EMOJIS[number])) {
      throw new BadRequestException('La reacción no es válida');
    }
    await this.requireTaskComment(taskId, commentId);
    const rows = await this.tenant.$queryRaw(Prisma.sql`
      SELECT user_id::text AS user_id
      FROM "tenant"."task_comment_reactions"
      WHERE comment_id = ${commentId}::uuid AND emoji = ${emoji}
      ORDER BY created_at ASC
    `) as Array<{ user_id: string }>;
    const userIds = rows.map(row => row.user_id);
    if (!userIds.length) return { users: [] as string[] };

    const users = await this.db.getDefaultClient().users.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true },
      take: userIds.length,
    });
    const namesById = new Map(users.map(user => [user.id, user.name]));
    return { users: userIds.map(id => namesById.get(id) || 'Usuario') };
  }

  async createComment(taskId: string, dto: CreateTaskCommentDto, user: Pick<AuthUser, 'id'>) {
    const tenant = this.tenant;
    const context = this.context();
    const inAppEnabled = await this.getInAppTasksNotificationsEnabled(context.companyId!);
    const task = await tenant.tasks.findFirst({
      where: { id: taskId, deleted_at: null },
      select: { id: true, title: true, board_id: true, assigned_to: true, created_by: true, members: { select: { user_id: true } } },
    });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const content = dto.content.trim();
    const recipients = [...new Set([task.assigned_to, task.created_by, ...task.members.map(member => member.user_id)].filter((id): id is string => !!id))];
    const targetPath = this.taskPath(task.board_id, task.id);
    const comment = await tenant.$transaction(async tx => {
      const created = await tx.task_comments.create({
        data: { task_id: taskId, content, created_by: user.id },
        select: { id: true, content: true, created_at: true, created_by: true },
      });
      if (inAppEnabled) {
        await this.notifications.createTaskActivity({
          tx,
          companyId: context.companyId,
          recipientUserIds: recipients,
          actorUserId: user.id,
          type: 'TASK_COMMENTED',
          title: `Nuevo comentario en ${task.title}`,
          message: content.length > 280 ? `${content.slice(0, 277)}…` : content,
          targetPath,
          taskId: task.id,
        });
      }
      return created;
    });
    await this.enqueueTaskWhatsApp({
      companyId: context.companyId!, recipientUserIds: recipients, eventType: 'TASK_COMMENTED',
      taskId: task.id, boardId: task.board_id, taskTitle: task.title, detail: content, actorUserId: user.id,
    });
    return comment;
  }

  async updateComment(taskId: string, commentId: string, dto: UpdateTaskCommentDto, user: AuthUser) {
    const comment = await this.requireTaskComment(taskId, commentId);
    if (comment.created_by !== user.id) throw new ForbiddenException('Solo puedes editar tus propios comentarios');
    const content = dto.content.trim();
    if (!content) throw new BadRequestException('El comentario no puede estar vacío');
    return this.tenant.$transaction(async tx => {
      const rows = await tx.$queryRaw(Prisma.sql`
        UPDATE "tenant"."task_comments"
        SET content = ${content}, edited_at = CURRENT_TIMESTAMP
        WHERE id = ${commentId}::uuid AND task_id = ${taskId}::uuid
        RETURNING id, task_id, content, created_at, created_by, edited_at
      `) as Array<{ id: string; task_id: string; content: string; created_at: Date; created_by: string; edited_at: Date }>;
      const updated = rows[0];
      if (!updated) throw new NotFoundException('Comentario no encontrado');
      await recordTaskHistory(tx, taskId, user.id, 'comment_edited', `Nuevo texto: ${content}`);
      return updated;
    });
  }

  async deleteComment(taskId: string, commentId: string, user: AuthUser) {
    const comment = await this.requireTaskComment(taskId, commentId);
    if (comment.created_by !== user.id) throw new ForbiddenException('Solo puedes eliminar tus propios comentarios');
    await this.tenant.$transaction(async tx => {
      const deleted = await tx.task_comments.deleteMany({ where: { id: commentId, task_id: taskId } });
      if (!deleted.count) throw new NotFoundException('Comentario no encontrado');
      await recordTaskHistory(tx, taskId, user.id, 'comment_deleted');
    });
    return { success: true };
  }

  async setCommentReaction(taskId: string, commentId: string, dto: ReactToTaskCommentDto, user: AuthUser) {
    const comment = await this.requireTaskComment(taskId, commentId);
    await this.tenant.$transaction(async tx => {
      const existingRows = await tx.$queryRaw(Prisma.sql`
        SELECT emoji FROM "tenant"."task_comment_reactions"
        WHERE comment_id = ${commentId}::uuid AND user_id = ${user.id}::uuid
      `) as Array<{ emoji: string }>;
      const previousEmoji = existingRows[0]?.emoji;
      if (previousEmoji === dto.emoji) return;
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "tenant"."task_comment_reactions" (comment_id, user_id, emoji)
        VALUES (${commentId}::uuid, ${user.id}::uuid, ${dto.emoji})
        ON CONFLICT (comment_id, user_id) DO UPDATE SET emoji = EXCLUDED.emoji
      `);
      const excerpt = comment.content.trim().replace(/\s+/g, ' ').slice(0, 140);
      const details = `${previousEmoji ? `${previousEmoji} → ` : ''}${dto.emoji}${excerpt ? ` · “${excerpt}${comment.content.trim().length > 140 ? '…' : ''}”` : ''}`;
      await recordTaskHistory(tx, taskId, user.id, previousEmoji ? 'comment_reaction_changed' : 'comment_reacted', details);
    });
    return { success: true };
  }

  async removeCommentReaction(taskId: string, commentId: string, user: AuthUser) {
    const comment = await this.requireTaskComment(taskId, commentId);
    await this.tenant.$transaction(async tx => {
      const existingRows = await tx.$queryRaw(Prisma.sql`
        SELECT emoji FROM "tenant"."task_comment_reactions"
        WHERE comment_id = ${commentId}::uuid AND user_id = ${user.id}::uuid
      `) as Array<{ emoji: string }>;
      const emoji = existingRows[0]?.emoji;
      if (!emoji) return;
      await tx.$executeRaw(Prisma.sql`
        DELETE FROM "tenant"."task_comment_reactions"
        WHERE comment_id = ${commentId}::uuid AND user_id = ${user.id}::uuid
      `);
      const excerpt = comment.content.trim().replace(/\s+/g, ' ').slice(0, 140);
      await recordTaskHistory(tx, taskId, user.id, 'comment_unreacted', `${emoji}${excerpt ? ` · “${excerpt}${comment.content.trim().length > 140 ? '…' : ''}”` : ''}`);
    });
    return { success: true };
  }

  async getChecklists(taskId: string) {
    const tenant = this.tenant;
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    return tenant.task_checklists.findMany({
      where: { task_id: taskId },
      orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
      select: {
        id: true, title: true, position: true,
        items: { orderBy: [{ position: 'asc' }, { created_at: 'asc' }], select: { id: true, content: true, completed: true, position: true, assigned_to: true, due_at: true } },
      },
    });
  }

  async createChecklist(taskId: string, dto: CreateTaskChecklistDto, user: AuthUser) {
    const tenant = this.tenant;
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const position = await tenant.task_checklists.count({ where: { task_id: taskId } });
    if (position >= 20) throw new BadRequestException('Cada tarea admite hasta 20 checklist');
    return tenant.$transaction(async tx => {
      const checklist = await tx.task_checklists.create({
        data: { task_id: taskId, title: dto.title.trim(), position, created_by: user.id },
        select: { id: true, title: true, position: true, items: true },
      });
      await recordTaskHistory(tx, taskId, user.id, 'checklist_added', checklist.title);
      return checklist;
    });
  }

  async deleteChecklist(checklistId: string, user: AuthUser) {
    return this.tenant.$transaction(async tx => {
      const checklist = await tx.task_checklists.findUnique({ where: { id: checklistId }, select: { task_id: true, title: true } });
      if (!checklist) throw new NotFoundException('Lista de comprobación no encontrada');
      await tx.task_checklists.delete({ where: { id: checklistId } });
      await recordTaskHistory(tx, checklist.task_id, user.id, 'checklist_removed', checklist.title);
      return { success: true };
    });
  }

  async createChecklistItem(checklistId: string, dto: CreateTaskChecklistItemDto, user: AuthUser) {
    const tenant = this.tenant;
    const checklist = await tenant.task_checklists.findUnique({ where: { id: checklistId }, select: { task_id: true } });
    if (!checklist) throw new NotFoundException('Lista de comprobación no encontrada');
    const position = await tenant.task_checklist_items.count({ where: { checklist_id: checklistId } });
    if (position >= 100) throw new BadRequestException('Cada checklist admite hasta 100 elementos');
    return tenant.$transaction(async tx => {
      const item = await tx.task_checklist_items.create({
        data: { checklist_id: checklistId, content: dto.content.trim(), position, created_by: user.id },
        select: { id: true, content: true, completed: true, position: true, assigned_to: true, due_at: true },
      });
      await recordTaskHistory(tx, checklist.task_id, user.id, 'checklist_item_added', item.content);
      return item;
    });
  }

  async updateChecklistItem(itemId: string, dto: UpdateTaskChecklistItemDto, user: AuthUser) {
    if (dto.assigned_to !== undefined) await this.validateMember(dto.assigned_to);
    return this.tenant.$transaction(async tx => {
      const item = await tx.task_checklist_items.findUnique({
        where: { id: itemId },
        select: { content: true, completed: true, assigned_to: true, due_at: true, checklist: { select: { task_id: true } } },
      });
      if (!item) throw new NotFoundException('Elemento de checklist no encontrado');
      const updated = await tx.task_checklist_items.update({
        where: { id: itemId },
        data: {
          ...(dto.content !== undefined ? { content: dto.content.trim() } : {}),
          ...(dto.completed !== undefined ? { completed: dto.completed } : {}),
          ...(dto.assigned_to !== undefined ? { assigned_to: dto.assigned_to ?? null } : {}),
          ...(dto.due_at !== undefined ? { due_at: dto.due_at ? new Date(dto.due_at) : null } : {}),
          updated_by: user.id,
        },
        select: { id: true, content: true, completed: true, position: true, assigned_to: true, due_at: true },
      });
      if (updated.completed !== item.completed) {
        await recordTaskHistory(tx, item.checklist.task_id, user.id, updated.completed ? 'checklist_item_completed' : 'checklist_item_reopened', updated.content);
      } else if (updated.content !== item.content || updated.assigned_to !== item.assigned_to || updated.due_at?.getTime() !== item.due_at?.getTime()) {
        await recordTaskHistory(tx, item.checklist.task_id, user.id, 'checklist_item_updated', updated.content);
      }
      return updated;
    });
  }

  async deleteChecklistItem(itemId: string, user: AuthUser) {
    return this.tenant.$transaction(async tx => {
      const item = await tx.task_checklist_items.findUnique({
        where: { id: itemId },
        select: { content: true, checklist: { select: { task_id: true } } },
      });
      if (!item) throw new NotFoundException('Elemento de checklist no encontrado');
      await tx.task_checklist_items.delete({ where: { id: itemId } });
      await recordTaskHistory(tx, item.checklist.task_id, user.id, 'checklist_item_removed', item.content);
      return { success: true };
    });
  }

  async createSubtask(parentTaskId: string, dto: CreateTaskSubtaskDto, user: Pick<AuthUser, 'id'>) {
    const tenant = this.tenant;
    await this.validateCategory(dto.category_id);
    const parent = await tenant.tasks.findFirst({
      where: { id: parentTaskId, deleted_at: null },
      select: { id: true, board_id: true, column_id: true, party_id: true, column: { select: { is_closed: true } }, board: { select: { active: true, deleted_at: true } } },
    });
    if (!parent || !parent.board.active || parent.board.deleted_at) throw new NotFoundException('Tarea no encontrada');
    if (dto.category_id) {
      const category = await tenant.task_categories.findFirst({ where: { id: dto.category_id, board_id: parent.board_id }, select: { id: true } });
      if (!category) throw new BadRequestException('La categoría no pertenece a este tablero');
    }
    return tenant.$transaction(async tx => {
      const [maxPosition, taskNumber] = await Promise.all([
        tx.tasks.aggregate({ where: { column_id: parent.column_id, deleted_at: null }, _max: { position: true } }),
        this.allocateTaskNumber(tx, parent.board_id),
      ]);
      return tx.tasks.create({
        data: {
          board_id: parent.board_id,
          column_id: parent.column_id,
          task_number: taskNumber,
          parent_task_id: parent.id,
          party_id: parent.party_id,
          category_id: dto.category_id ?? null,
          title: dto.title.trim(),
          priority: (dto.priority ?? TaskPriorityDto.NORMAL) as TaskPriority,
          description: dto.description?.trim() || null,
          due_at: dto.due_at ? new Date(dto.due_at) : null,
          remaining_minutes: dto.remaining_minutes ?? null,
          position: (maxPosition._max.position ?? -1) + 1,
          completed_at: parent.column.is_closed ? new Date() : null,
          created_by: user.id,
        },
        select: { id: true, title: true, board_id: true, column_id: true, parent_task_id: true, task_number: true, completed_at: true },
      });
    });
  }

  async getTaskRelationCandidates(taskId: string, query: TaskRelationCandidatesQueryDto, userId?: string, companyRole?: string) {
    const tenant = this.tenant;
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const search = query.search?.trim();
    const linkedId = search?.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
    const keyMatch = search?.match(/\b([a-z0-9]{1,8})-?(\d{1,9})\b/i);
    const searchConditions: any[] = [];
    if (search) searchConditions.push({ title: { contains: search, mode: 'insensitive' } });
    if (linkedId) searchConditions.push({ id: linkedId });
    if (keyMatch) searchConditions.push({ task_number: Number(keyMatch[2]), board: { task_key_prefix: { equals: keyMatch[1], mode: 'insensitive' } } });
    return tenant.tasks.findMany({
      where: {
        id: { not: taskId },
        deleted_at: null,
        board: companyRole === 'OWNER' || companyRole === 'ADMIN' ? undefined : { members: { some: { user_id: userId ?? '' } } },
        AND: [
          { relations_from: { none: { target_task_id: taskId } } },
          { relations_to: { none: { source_task_id: taskId } } },
          ...(search ? [{ OR: searchConditions }] : []),
        ],
      },
      orderBy: { updated_at: 'desc' },
      take: 50,
      select: {
        id: true, task_number: true, title: true, board: { select: { name: true, task_key_prefix: true } }, column: { select: { name: true } },
      },
    });
  }

  async getSubtaskCandidates(taskId: string, query: TaskRelationCandidatesQueryDto, userId: string, companyRole?: string) {
    const tenant = this.tenant;
    await this.assertRequestBoardAccess({ taskId }, userId, companyRole);
    const parent = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true, board_id: true, parent_task_id: true } });
    if (!parent) throw new NotFoundException('Tarea no encontrada');

    const excludedIds = new Set<string>([taskId]);
    const existingChildren = await tenant.tasks.findMany({ where: { parent_task_id: taskId, deleted_at: null }, select: { id: true }, take: 500 });
    existingChildren.forEach(task => excludedIds.add(task.id));
    let ancestorId = parent.parent_task_id;
    while (ancestorId && !excludedIds.has(ancestorId)) {
      excludedIds.add(ancestorId);
      const ancestor = await tenant.tasks.findUnique({ where: { id: ancestorId }, select: { parent_task_id: true } });
      ancestorId = ancestor?.parent_task_id ?? null;
    }

    const search = query.search?.trim();
    const keyMatch = search?.match(/\b([a-z0-9]{1,8})-?(\d{1,9})\b/i);
    const searchConditions: any[] = [];
    if (search) searchConditions.push({ title: { contains: search, mode: 'insensitive' } });
    if (keyMatch) searchConditions.push({ task_number: Number(keyMatch[2]), board: { task_key_prefix: { equals: keyMatch[1], mode: 'insensitive' } } });

    return tenant.tasks.findMany({
      where: {
        board_id: parent.board_id,
        id: { notIn: [...excludedIds] },
        parent_task_id: null,
        deleted_at: null,
        ...(search ? { OR: searchConditions } : {}),
      },
      orderBy: { updated_at: 'desc' },
      take: 50,
      select: { id: true, task_number: true, title: true, board: { select: { name: true, task_key_prefix: true } }, column: { select: { name: true } } },
    });
  }

  async attachSubtasks(parentTaskId: string, childTaskIds: string[], user: AuthUser, companyRole?: string) {
    const tenant = this.tenant;
    const taskIds = [...new Set(childTaskIds)];
    if (taskIds.length !== childTaskIds.length) throw new BadRequestException('No repitas la misma tarea en la selección');
    if (taskIds.includes(parentTaskId)) throw new BadRequestException('Una tarea no puede ser subtarea de sí misma');
    await this.assertRequestBoardAccess({ taskId: parentTaskId }, user.id, companyRole);

    const parent = await tenant.tasks.findFirst({
      where: { id: parentTaskId, deleted_at: null },
      select: { id: true, board_id: true, column_id: true, party_id: true, parent_task_id: true },
    });
    if (!parent) throw new NotFoundException('Tarea principal no encontrada');

    const children = await tenant.tasks.findMany({
      where: { id: { in: taskIds }, board_id: parent.board_id, parent_task_id: null, deleted_at: null },
      select: { id: true, title: true },
    });
    if (children.length !== taskIds.length) {
      throw new BadRequestException('Solo puedes asociar tareas raíz, activas y del mismo tablero como subtareas');
    }

    let ancestorId = parent.parent_task_id;
    while (ancestorId) {
      if (taskIds.includes(ancestorId)) throw new BadRequestException('No se puede asociar una tarea antecesora como subtarea');
      const ancestor = await tenant.tasks.findUnique({ where: { id: ancestorId }, select: { parent_task_id: true } });
      ancestorId = ancestor?.parent_task_id ?? null;
    }

    return tenant.$transaction(async tx => {
      await tx.tasks.updateMany({
        where: { id: { in: taskIds }, board_id: parent.board_id, parent_task_id: null, deleted_at: null },
        data: { parent_task_id: parent.id, column_id: parent.column_id, party_id: parent.party_id, updated_by: user.id },
      });
      await tx.task_relations.deleteMany({
        where: {
          OR: taskIds.flatMap(childId => [
            { source_task_id: parent.id, target_task_id: childId },
            { source_task_id: childId, target_task_id: parent.id },
          ]),
        },
      });
      return { attached: children.length, task_ids: taskIds };
    });
  }

  async createTaskRelation(taskId: string, dto: CreateTaskRelationDto, user: AuthUser, companyRole?: string) {
    if (taskId === dto.related_task_id) throw new BadRequestException('Una tarea no puede relacionarse consigo misma');
    const tenant = this.tenant;
    const [current, related] = await Promise.all([
      tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true, title: true } }),
      tenant.tasks.findFirst({ where: { id: dto.related_task_id, deleted_at: null }, select: { id: true, title: true } }),
    ]);
    if (!current || !related) throw new NotFoundException('No se encontró una de las tareas relacionadas');
    await this.assertRequestBoardAccess({ taskId: dto.related_task_id }, user.id, companyRole);

    let sourceTaskId = taskId;
    let targetTaskId = dto.related_task_id;
    let relationType: 'BLOCKS' | 'RELATES_TO' | 'COMPLEMENTS' = 'RELATES_TO';
    if (dto.relation_type === 'BLOCKS' || dto.relation_type === 'BLOCKED_BY') {
      relationType = 'BLOCKS';
      if (dto.relation_type === 'BLOCKED_BY') [sourceTaskId, targetTaskId] = [targetTaskId, sourceTaskId];
    } else {
      relationType = dto.relation_type;
      if (sourceTaskId.localeCompare(targetTaskId) > 0) [sourceTaskId, targetTaskId] = [targetTaskId, sourceTaskId];
    }

    const existing = await tenant.task_relations.findFirst({ where: { OR: [
      { source_task_id: taskId, target_task_id: dto.related_task_id },
      { source_task_id: dto.related_task_id, target_task_id: taskId },
    ] }, select: { source_task_id: true } });
    if (existing) throw new BadRequestException('Estas tareas ya tienen una relación');
    return tenant.$transaction(async tx => {
      const relation = await tx.task_relations.create({
        data: { source_task_id: sourceTaskId, target_task_id: targetTaskId, relation_type: relationType, created_by: user.id },
      });
      await recordTaskHistory(tx, current.id, user.id, 'relation_added', related.title);
      await recordTaskHistory(tx, related.id, user.id, 'relation_added', current.title);
      return relation;
    });
  }

  async deleteTaskRelation(taskId: string, relatedTaskId: string, user: AuthUser) {
    return this.tenant.$transaction(async tx => {
      const result = await tx.task_relations.deleteMany({ where: { OR: [
        { source_task_id: taskId, target_task_id: relatedTaskId },
        { source_task_id: relatedTaskId, target_task_id: taskId },
      ] } });
      if (!result.count) throw new NotFoundException('Relación entre tareas no encontrada');
      const tasks = await tx.tasks.findMany({ where: { id: { in: [taskId, relatedTaskId] } }, select: { id: true, title: true } });
      const titles = new Map<string, string>(tasks.map(task => [task.id, task.title]));
      await recordTaskHistory(tx, taskId, user.id, 'relation_removed', titles.get(relatedTaskId));
      await recordTaskHistory(tx, relatedTaskId, user.id, 'relation_removed', titles.get(taskId));
      return { success: true };
    });
  }

  async convertChecklistItemToTask(itemId: string, user: AuthUser) {
    const tenant = this.tenant;
    const context = this.context();
    const source = await tenant.task_checklist_items.findFirst({
      where: { id: itemId },
      select: {
        assigned_to: true,
        checklist: {
          select: {
            task: {
              select: {
                board_id: true, column_id: true, party_id: true, deleted_at: true,
                board: { select: { active: true, deleted_at: true } },
                column: { select: { is_closed: true, deleted_at: true } },
              },
            },
          },
        },
      },
    });
    if (!source || source.checklist.task.deleted_at || source.checklist.task.board.deleted_at || !source.checklist.task.board.active || source.checklist.task.column.deleted_at) {
      throw new NotFoundException('El elemento o su tablero ya no están disponibles');
    }
    await this.validateMember(source.assigned_to);

    const inAppEnabled = await this.getInAppTasksNotificationsEnabled(context.companyId!);
    const created = await tenant.$transaction(async tx => {
      const item = await tx.task_checklist_items.findFirst({
        where: { id: itemId },
        select: {
          id: true, content: true, assigned_to: true, due_at: true,
          checklist: {
            select: {
              task: {
                select: {
                  id: true, board_id: true, column_id: true, party_id: true, deleted_at: true,
                  board: { select: { active: true, deleted_at: true } },
                  column: { select: { is_closed: true, deleted_at: true } },
                },
              },
            },
          },
        },
      });
      if (!item || item.checklist.task.deleted_at || item.checklist.task.board.deleted_at || !item.checklist.task.board.active || item.checklist.task.column.deleted_at) {
        throw new NotFoundException('El elemento o su tablero ya no están disponibles');
      }

      const parent = item.checklist.task;
      const maxPosition = await tx.tasks.aggregate({
        where: { column_id: parent.column_id, deleted_at: null },
        _max: { position: true },
      });
      const taskNumber = await this.allocateTaskNumber(tx, parent.board_id);
      const task = await tx.tasks.create({
        data: {
          board_id: parent.board_id,
          column_id: parent.column_id,
          task_number: taskNumber,
          parent_task_id: parent.id,
          party_id: parent.party_id,
          title: item.content,
          assigned_to: item.assigned_to,
          due_at: item.due_at,
          position: (maxPosition._max.position ?? -1) + 1,
          completed_at: parent.column.is_closed ? new Date() : null,
          created_by: user.id,
        },
        select: { id: true, board_id: true, title: true, assigned_to: true },
      });
      await tx.task_checklist_items.delete({ where: { id: item.id } });

      if (inAppEnabled && task.assigned_to) {
        await this.notifications.createTaskActivity({
          tx, companyId: context.companyId, recipientUserIds: [task.assigned_to], actorUserId: user.id,
          type: 'TASK_ASSIGNED', title: 'Te asignaron una tarea', message: task.title,
          targetPath: this.taskPath(task.board_id, task.id), taskId: task.id,
        });
      }
      return task;
    });

    if (created.assigned_to) {
      await this.enqueueTaskWhatsApp({
        companyId: context.companyId!, recipientUserIds: [created.assigned_to], eventType: 'TASK_ASSIGNED',
        taskId: created.id, boardId: created.board_id, taskTitle: created.title, actorUserId: user.id,
      });
    }
    return { id: created.id };
  }

  async createTask(boardId: string, dto: CreateTaskDto, user: Pick<AuthUser, 'id'>) {
    const tenant = this.tenant;
    const context = this.context();
    const board = await tenant.task_boards.findFirst({ where: { id: boardId, active: true, deleted_at: null }, select: { id: true, party_id: true } });
    if (!board) throw new NotFoundException('Tablero no encontrado');
    const column = await tenant.task_board_columns.findFirst({ where: { id: dto.column_id, board_id: boardId, deleted_at: null }, select: { id: true, is_closed: true } });
    if (!column) throw new BadRequestException('La columna no pertenece a este tablero');
    if (board.party_id && dto.party_id && board.party_id !== dto.party_id) {
      throw new BadRequestException('Las tareas de este tablero deben pertenecer al cliente asociado');
    }
    const partyId = board.party_id ?? dto.party_id;
    await this.validateParty(partyId);
    await this.validateMember(dto.assigned_to);
    const taskMembers = this.withoutResponsible(dto.members ?? [], dto.assigned_to);
    await this.validateMembers(taskMembers);
    await this.validateBoardParticipants(boardId, [dto.assigned_to, ...taskMembers.map(member => member.user_id)]);
    await this.validateLabels(dto.label_ids);
    await this.validateCategory(dto.category_id);
    if (dto.category_id) {
      const category = await tenant.task_categories.findFirst({ where: { id: dto.category_id, board_id: boardId }, select: { id: true } });
      if (!category) throw new BadRequestException('La categoría no pertenece a este tablero');
    }
    const maxPosition = await tenant.tasks.aggregate({ where: { column_id: column.id, deleted_at: null }, _max: { position: true } });
    const title = dto.title.trim();
    const description = dto.description?.trim() || null;
    const inAppEnabled = await this.getInAppTasksNotificationsEnabled(context.companyId!);
    const task = await tenant.$transaction(async tx => {
      const taskNumber = await this.allocateTaskNumber(tx, boardId);
      const created = await tx.tasks.create({
        data: {
          board_id: boardId,
          column_id: column.id,
          task_number: taskNumber,
          title,
          description,
          priority: (dto.priority ?? TaskPriorityDto.NORMAL) as TaskPriority,
          sales_stage: dto.sales_stage,
          party_id: partyId ?? null,
          category_id: dto.category_id ?? null,
          assigned_to: dto.assigned_to ?? null,
          remaining_minutes: dto.remaining_minutes ?? null,
          start_at: dto.start_at ? new Date(dto.start_at) : null,
          due_at: dto.due_at ? new Date(dto.due_at) : null,
          position: (maxPosition._max.position ?? -1) + 1,
          completed_at: column.is_closed ? new Date() : null,
          created_by: user.id,
          labels: dto.label_ids?.length ? { create: dto.label_ids.map(label_id => ({ label: { connect: { id: label_id } } })) } : undefined,
        },
        select: { id: true, board_id: true, task_number: true, title: true, assigned_to: true, description: true },
      });
      if (taskMembers.length) {
        await tx.task_members.createMany({
          data: taskMembers.map(member => ({ task_id: created.id, user_id: member.user_id, role: member.role, created_by: user.id })),
          skipDuplicates: true,
        });
      }
      if (inAppEnabled) {
        if (created.assigned_to) {
          await this.notifications.createTaskActivity({
            tx, companyId: context.companyId, recipientUserIds: [created.assigned_to], actorUserId: user.id,
            type: 'TASK_ASSIGNED', title: 'Te asignaron una tarea', message: created.title,
            targetPath: this.taskPath(created.board_id, created.id), taskId: created.id,
          });
        }
        if (taskMembers.length) {
          await this.notifications.createTaskActivity({
            tx, companyId: context.companyId, recipientUserIds: taskMembers.map(member => member.user_id), actorUserId: user.id,
            type: 'TASK_MEMBER_ADDED', title: 'Te sumaron a una tarea', message: created.title,
            targetPath: this.taskPath(created.board_id, created.id), taskId: created.id,
          });
        }
        const mentionedIds = this.extractMentionedUserIds(created.description)
          .filter(id => id !== created.assigned_to && !taskMembers.some(member => member.user_id === id));
        if (mentionedIds.length) {
          await this.notifications.createTaskActivity({
            tx, companyId: context.companyId, recipientUserIds: mentionedIds, actorUserId: user.id,
            type: 'TASK_MENTIONED', title: 'Te mencionaron en una tarea', message: created.title,
            targetPath: this.taskPath(created.board_id, created.id), taskId: created.id,
          });
        }
      }
      return created;
    });
    const mentionedIds = this.extractMentionedUserIds(task.description)
      .filter(id => id !== task.assigned_to && !taskMembers.some(member => member.user_id === id));
    if (task.assigned_to) await this.enqueueTaskWhatsApp({ companyId: context.companyId!, recipientUserIds: [task.assigned_to], eventType: 'TASK_ASSIGNED', taskId: task.id, boardId: task.board_id, taskTitle: task.title, actorUserId: user.id });
    if (taskMembers.length) await this.enqueueTaskWhatsApp({ companyId: context.companyId!, recipientUserIds: taskMembers.map(member => member.user_id), eventType: 'TASK_MEMBER_ADDED', taskId: task.id, boardId: task.board_id, taskTitle: task.title, actorUserId: user.id });
    if (mentionedIds.length) await this.enqueueTaskWhatsApp({ companyId: context.companyId!, recipientUserIds: mentionedIds, eventType: 'TASK_MENTIONED', taskId: task.id, boardId: task.board_id, taskTitle: task.title, actorUserId: user.id });
    return { id: task.id };
  }

  async setTaskCompletion(taskId: string, dto: SetTaskCompletionDto, user: AuthUser) {
    const tenant = this.tenant;
    const context = this.context();
    const inAppEnabled = await this.getInAppTasksNotificationsEnabled(context.companyId!);
    const taskChangesEnabled = await this.getTaskChangesNotificationsEnabled(context.companyId!);
    const completionEvent: { value: { type: 'TASK_COMPLETED' | 'TASK_REOPENED'; title: string; message: string; taskTitle: string; boardId: string; recipientIds: string[] } | null } = { value: null };
    const result = await tenant.$transaction(async tx => {
      const task = await tx.tasks.findFirst({
        where: { id: taskId, deleted_at: null },
        select: { id: true, title: true, created_by: true, assigned_to: true, members: { select: { user_id: true } }, board_id: true, column_id: true, completed_at: true, column: { select: { is_closed: true } }, board: { select: { require_work_log_on_transition: true } } },
      });
      if (!task) throw new NotFoundException('Tarea no encontrada');
      if (!!task.completed_at === dto.completed) return { success: true, completed: dto.completed, column_id: task.column_id, position: undefined, completed_at: task.completed_at };

      let targetColumn: { id: string; is_closed: boolean } | null = null;
      if (dto.completed) {
        targetColumn = await tx.task_board_columns.findFirst({
          where: { board_id: task.board_id, deleted_at: null, is_closed: true },
          orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
          select: { id: true, is_closed: true },
        });
      } else if (task.column.is_closed) {
        targetColumn = await tx.task_board_columns.findFirst({
          where: { board_id: task.board_id, deleted_at: null, is_closed: false },
          orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
          select: { id: true, is_closed: true },
        });
      }

      await this.recordTransitionWorkLog(tx, task.id, user.id, task.board.require_work_log_on_transition, dto.work_log);

      const data: Record<string, unknown> = {
        completed_at: dto.completed ? new Date() : null,
        updated_by: user.id,
      };
      if (targetColumn && targetColumn.id !== task.column_id) {
        const maxPosition = await tx.tasks.aggregate({ where: { column_id: targetColumn.id, deleted_at: null }, _max: { position: true } });
        data.column_id = targetColumn.id;
        data.position = (maxPosition._max.position ?? -1) + 1;
      }
      const updated = await tx.tasks.update({
        where: { id: task.id },
        data: data as any,
        select: { id: true, column_id: true, position: true, completed_at: true },
      });
      const event = dto.completed ? 'TASK_COMPLETED' : 'TASK_REOPENED';
      const title = dto.completed ? `Se completó ${task.title}` : `Reabrieron ${task.title}`;
      const message = dto.completed ? 'La marcaron como completada.' : 'La reabrieron y volvió a estar pendiente.';
      const recipientIds = [...new Set([task.created_by, task.assigned_to, ...task.members.map(member => member.user_id)].filter((id): id is string => !!id && id !== user.id))];
      if (taskChangesEnabled && recipientIds.length) {
        completionEvent.value = { type: event, title, message, taskTitle: task.title, boardId: task.board_id, recipientIds };
        if (inAppEnabled) {
          await this.notifications.createTaskActivity({
            tx, companyId: context.companyId, recipientUserIds: recipientIds, actorUserId: user.id,
            type: event, title, message, targetPath: this.taskPath(task.board_id, task.id), taskId: task.id,
          });
        }
      }
      return { success: true, completed: dto.completed, ...updated };
    });
    const completion = completionEvent.value;
    if (completion) {
      await this.enqueueTaskWhatsApp({
        companyId: context.companyId!, recipientUserIds: completion.recipientIds, eventType: completion.type,
        taskId, boardId: completion.boardId, taskTitle: completion.taskTitle, actorUserId: user.id,
        detail: completion.message,
      });
    }
    return result;
  }

  async updateTask(taskId: string, dto: UpdateTaskDto, user: Pick<AuthUser, 'id'>) {
    const tenant = this.tenant;
    const context = this.context();
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true, title: true, description: true, priority: true, party_id: true, assigned_to: true, category_id: true, start_at: true, due_at: true, created_by: true, board_id: true, column_id: true, position: true, column: { select: { name: true } }, members: { select: { user_id: true, role: true } }, labels: { select: { label_id: true } }, board: { select: { party_id: true, require_work_log_on_transition: true } } } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const targetColumn = dto.column_id
      ? await tenant.task_board_columns.findFirst({
        where: { id: dto.column_id, board_id: task.board_id, deleted_at: null },
        select: { id: true, name: true, is_closed: true },
      })
      : undefined;
    if (dto.column_id) {
      if (!targetColumn) throw new BadRequestException('La columna no pertenece al tablero de esta tarea');
    }
    if (dto.party_id !== undefined) {
      if (task.board.party_id && dto.party_id && task.board.party_id !== dto.party_id) {
        throw new BadRequestException('Las tareas de este tablero deben pertenecer al cliente asociado');
      }
      await this.validateParty(dto.party_id);
    }
    if (dto.assigned_to !== undefined) await this.validateMember(dto.assigned_to);
    const assignedTo = dto.assigned_to !== undefined ? dto.assigned_to : task.assigned_to;
    const nextMembers = this.withoutResponsible(dto.members ?? task.members, assignedTo);
    const sortedMembers = (items: Array<{ user_id: string; role: string }>) => items.map(item => `${item.user_id}:${item.role}`).sort().join('|');
    const membersChanged = (dto.members !== undefined || dto.assigned_to !== undefined) && sortedMembers(nextMembers) !== sortedMembers(task.members);
    const labelsChanged = dto.label_ids !== undefined && [...dto.label_ids].sort().join('|') !== task.labels.map(item => item.label_id).sort().join('|');
    const sameDate = (incoming: string | null | undefined, current: Date | null) => incoming === undefined || (incoming ? new Date(incoming).getTime() : null) === (current?.getTime() ?? null);
    if (dto.members !== undefined) await this.validateMembers(nextMembers);
    if (dto.members !== undefined || dto.assigned_to !== undefined) await this.validateBoardParticipants(task.board_id, [assignedTo, ...nextMembers.map(member => member.user_id)]);
    if (dto.label_ids !== undefined) await this.validateLabels(dto.label_ids);
    if (dto.category_id !== undefined && dto.category_id !== task.category_id) {
      await this.validateCategory(dto.category_id);
      if (dto.category_id) {
        const category = await tenant.task_categories.findFirst({ where: { id: dto.category_id, board_id: task.board_id }, select: { id: true } });
        if (!category) throw new BadRequestException('La categoría no pertenece al tablero de esta tarea');
      }
    }
    const taskMoved = !!targetColumn && targetColumn.id !== task.column_id;
    const taskUpdated = taskMoved
      || (dto.title !== undefined && dto.title.trim() !== task.title)
      || (dto.description !== undefined && (dto.description?.trim() || null) !== task.description)
      || (dto.priority !== undefined && dto.priority !== task.priority)
      || (dto.party_id !== undefined && (dto.party_id ?? null) !== task.party_id)
      || (dto.category_id !== undefined && (dto.category_id ?? null) !== task.category_id)
      || (dto.assigned_to !== undefined && (dto.assigned_to ?? null) !== task.assigned_to)
      || !sameDate(dto.start_at, task.start_at)
      || !sameDate(dto.due_at, task.due_at)
      || membersChanged
      || labelsChanged;
    const taskUpdateNotice: { value: { type: 'TASK_UPDATED' | 'TASK_MOVED'; title: string; message: string; recipientIds: string[]; taskTitle: string; boardId: string } | null } = { value: null };
    let addedMemberIds: string[] = [];
    let addedMentions: string[] = [];
    const inAppEnabled = await this.getInAppTasksNotificationsEnabled(context.companyId!);
    const taskChangesEnabled = await this.getTaskChangesNotificationsEnabled(context.companyId!);
    const data: Record<string, unknown> = { updated_by: user.id };
    if (dto.title !== undefined) data.title = dto.title.trim();
    if (dto.description !== undefined) data.description = dto.description?.trim() || null;
    if (dto.priority !== undefined) data.priority = dto.priority as TaskPriority;
    if (dto.party_id !== undefined) data.party_id = dto.party_id ?? null;
    if (dto.category_id !== undefined) data.category_id = dto.category_id ?? null;
    if (dto.assigned_to !== undefined) data.assigned_to = dto.assigned_to ?? null;
    if (dto.start_at !== undefined) data.start_at = dto.start_at ? new Date(dto.start_at) : null;
    if (dto.due_at !== undefined) data.due_at = dto.due_at ? new Date(dto.due_at) : null;
    if (targetColumn && targetColumn.id !== task.column_id) {
      const maxPosition = await tenant.tasks.aggregate({
        where: { column_id: targetColumn.id, deleted_at: null },
        _max: { position: true },
      });
      data.column_id = targetColumn.id;
      data.position = dto.position ?? (maxPosition._max.position ?? -1) + 1;
      data.completed_at = targetColumn.is_closed ? new Date() : null;
    } else if (targetColumn && dto.position !== undefined) {
      data.position = dto.position;
      data.completed_at = targetColumn.is_closed ? new Date() : null;
    }
    const updated = await tenant.$transaction(async tx => {
      if (targetColumn && targetColumn.id !== task.column_id) {
        await this.recordTransitionWorkLog(tx, task.id, user.id, task.board.require_work_log_on_transition, dto.work_log);
      }
      const targetPosition = typeof data.position === 'number' ? data.position : task.position;
      if (targetColumn && targetColumn.id !== task.column_id) {
        await tx.tasks.updateMany({
          where: { column_id: task.column_id, deleted_at: null, id: { not: task.id }, position: { gt: task.position } },
          data: { position: { decrement: 1 } },
        });
        await tx.tasks.updateMany({
          where: { column_id: targetColumn.id, deleted_at: null, id: { not: task.id }, position: { gte: targetPosition } },
          data: { position: { increment: 1 } },
        });
      } else if (targetColumn && dto.position !== undefined && dto.position !== task.position) {
        const range = dto.position < task.position
          ? { gte: dto.position, lt: task.position }
          : { gt: task.position, lte: dto.position };
        await tx.tasks.updateMany({
          where: { column_id: task.column_id, deleted_at: null, id: { not: task.id }, position: range },
          data: { position: dto.position < task.position ? { increment: 1 } : { decrement: 1 } },
        });
      }
      if (dto.label_ids !== undefined) {
        await tx.task_label_assignments.deleteMany({ where: { task_id: task.id } });
        if (dto.label_ids.length) {
          await tx.task_label_assignments.createMany({ data: dto.label_ids.map(label_id => ({ task_id: task.id, label_id })), skipDuplicates: true });
        }
      }
      if (dto.members !== undefined || dto.assigned_to !== undefined) {
        await tx.task_members.deleteMany({ where: { task_id: task.id } });
        if (nextMembers.length) {
          await tx.task_members.createMany({
            data: nextMembers.map(member => ({ task_id: task.id, user_id: member.user_id, role: member.role, created_by: user.id })),
            skipDuplicates: true,
          });
        }
      }
      const result = await tx.tasks.update({
        where: { id: task.id },
        data: data as any,
        select: {
          id: true, board_id: true, title: true, description: true, assigned_to: true,
          column_id: true, category_id: true, party_id: true, priority: true,
          start_at: true, due_at: true, position: true, completed_at: true,
        },
      });
      if (membersChanged) await recordTaskHistory(tx, task.id, user.id, 'members');
      if (labelsChanged) await recordTaskHistory(tx, task.id, user.id, 'labels');
      const existingMemberIds = new Set(task.members.map(member => member.user_id));
      addedMemberIds = nextMembers.map(member => member.user_id).filter(id => !existingMemberIds.has(id));
      const previousMentions = new Set(this.extractMentionedUserIds(task.description));
      addedMentions = this.extractMentionedUserIds(result.description)
        .filter(id => !previousMentions.has(id) && id !== result.assigned_to && !addedMemberIds.includes(id));
      const specificallyNotified = new Set([
        ...(result.assigned_to && result.assigned_to !== task.assigned_to ? [result.assigned_to] : []),
        ...addedMemberIds,
        ...addedMentions,
      ]);
      const relatedRecipientIds = [...new Set([
        task.created_by,
        task.assigned_to,
        ...task.members.map(member => member.user_id),
        result.assigned_to,
        ...nextMembers.map(member => member.user_id),
      ].filter((id): id is string => !!id && id !== user.id && !specificallyNotified.has(id)))];
      if (taskUpdated && taskChangesEnabled && relatedRecipientIds.length) {
        const type = taskMoved ? 'TASK_MOVED' : 'TASK_UPDATED';
        const title = taskMoved ? `Movieron ${result.title}` : `Actualización en ${result.title}`;
        const message = taskMoved
          ? `La movieron de “${task.column.name}” a “${targetColumn!.name}”.`
          : 'Se actualizaron los datos de la tarea.';
        taskUpdateNotice.value = { type, title, message, recipientIds: relatedRecipientIds, taskTitle: result.title, boardId: result.board_id };
        if (inAppEnabled) {
          await this.notifications.createTaskActivity({
            tx, companyId: context.companyId, recipientUserIds: relatedRecipientIds, actorUserId: user.id,
            taskId: result.id, targetPath: this.taskPath(result.board_id, result.id), type, title, message,
          });
        }
      }
      if (inAppEnabled) {
        if (result.assigned_to && result.assigned_to !== task.assigned_to) {
          await this.notifications.createTaskActivity({
            tx, companyId: context.companyId, recipientUserIds: [result.assigned_to], actorUserId: user.id,
            type: 'TASK_ASSIGNED', title: 'Te asignaron una tarea', message: result.title,
            targetPath: this.taskPath(result.board_id, result.id), taskId: result.id,
          });
        }
        if (addedMemberIds.length) {
          await this.notifications.createTaskActivity({
            tx, companyId: context.companyId, recipientUserIds: addedMemberIds, actorUserId: user.id,
            type: 'TASK_MEMBER_ADDED', title: 'Te sumaron a una tarea', message: result.title,
            targetPath: this.taskPath(result.board_id, result.id), taskId: result.id,
          });
        }
        if (addedMentions.length) {
          await this.notifications.createTaskActivity({
            tx, companyId: context.companyId, recipientUserIds: addedMentions, actorUserId: user.id,
            type: 'TASK_MENTIONED', title: 'Te mencionaron en una tarea', message: result.title,
            targetPath: this.taskPath(result.board_id, result.id), taskId: result.id,
          });
        }
      }
      return result;
    });
    if (updated.assigned_to && updated.assigned_to !== task.assigned_to) await this.enqueueTaskWhatsApp({ companyId: context.companyId!, recipientUserIds: [updated.assigned_to], eventType: 'TASK_ASSIGNED', taskId: updated.id, boardId: updated.board_id, taskTitle: updated.title, actorUserId: user.id });
    if (addedMemberIds.length) await this.enqueueTaskWhatsApp({ companyId: context.companyId!, recipientUserIds: addedMemberIds, eventType: 'TASK_MEMBER_ADDED', taskId: updated.id, boardId: updated.board_id, taskTitle: updated.title, actorUserId: user.id });
    if (addedMentions.length) await this.enqueueTaskWhatsApp({ companyId: context.companyId!, recipientUserIds: addedMentions, eventType: 'TASK_MENTIONED', taskId: updated.id, boardId: updated.board_id, taskTitle: updated.title, actorUserId: user.id });
    const updateNotice = taskUpdateNotice.value;
    if (updateNotice) await this.enqueueTaskWhatsApp({ companyId: context.companyId!, recipientUserIds: updateNotice.recipientIds, eventType: updateNotice.type, taskId: updated.id, boardId: updateNotice.boardId, taskTitle: updateNotice.taskTitle, actorUserId: user.id, detail: updateNotice.message });
    return { id: updated.id };
  }

  async getTask(taskId: string) {
    const task = await this.tenant.tasks.findFirst({
      where: { id: taskId, deleted_at: null },
      select: {
        id: true, board_id: true, column_id: true, task_number: true, title: true, description: true, priority: true,
        assigned_to: true, start_at: true, due_at: true, remaining_minutes: true, position: true, created_at: true,
        updated_at: true, completed_at: true, sales_stage: true, party: { select: { id: true, name: true } },
        board: { select: { name: true, task_key_prefix: true } },
        category: { select: { id: true, name: true, color: true, active: true } },
        members: { select: { user_id: true, role: true } },
        labels: { select: { label: { select: { id: true, name: true, color: true } } } },
        parent_task: { select: { id: true, task_number: true, title: true, board_id: true, column_id: true, priority: true, assigned_to: true, completed_at: true, board: { select: { name: true, task_key_prefix: true } }, column: { select: { name: true } } } },
        subtasks: {
          where: { deleted_at: null },
          orderBy: [{ created_at: 'asc' }],
          take: 100,
          select: { id: true, task_number: true, title: true, board_id: true, column_id: true, priority: true, assigned_to: true, due_at: true, completed_at: true, board: { select: { name: true, task_key_prefix: true } }, column: { select: { name: true } } },
        },
        _count: { select: { comments: true, checklists: true } },
      },
    });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const relations = await this.tenant.task_relations.findMany({
      where: {
        OR: [
          { source_task_id: taskId, target_task: { deleted_at: null } },
          { target_task_id: taskId, source_task: { deleted_at: null } },
        ],
      },
      take: 100,
      orderBy: { created_at: 'desc' },
      select: {
        source_task_id: true,
        target_task_id: true,
        relation_type: true,
        source_task: { select: { id: true, task_number: true, title: true, board_id: true, column_id: true, priority: true, assigned_to: true, completed_at: true, board: { select: { name: true, task_key_prefix: true } }, column: { select: { name: true } } } },
        target_task: { select: { id: true, task_number: true, title: true, board_id: true, column_id: true, priority: true, assigned_to: true, completed_at: true, board: { select: { name: true, task_key_prefix: true } }, column: { select: { name: true } } } },
      },
    });
    const [decorated] = await this.attachAssignees([task]);
    return {
      ...decorated,
      labels: task.labels.map(({ label }) => label),
      category: task.category,
      relations: relations.map(relation => ({
        relation_type: relation.relation_type,
        direction: relation.source_task_id === taskId ? 'OUTGOING' : 'INCOMING',
        task: relation.source_task_id === taskId ? relation.target_task : relation.source_task,
      })),
      comments_count: task._count.comments,
      checklist_count: task._count.checklists,
    };
  }

  private taskPath(boardId: string, taskId: string) {
    return `/erp/tasks?board_id=${encodeURIComponent(boardId)}&task_id=${encodeURIComponent(taskId)}`;
  }

  private async getInAppTasksNotificationsEnabled(companyId: string) {
    const row = await (this.db.getDefaultClient() as any).company_whatsapp_notification_settings.findUnique({
      where: { company_id: companyId },
      select: { in_app_tasks_enabled: true },
    });
    return row?.in_app_tasks_enabled !== false;
  }

  private async getTaskChangesNotificationsEnabled(companyId: string) {
    const row = await (this.db.getDefaultClient() as any).company_whatsapp_notification_settings.findUnique({
      where: { company_id: companyId },
      select: { task_changes_enabled: true },
    });
    return row?.task_changes_enabled !== false;
  }

  private extractMentionedUserIds(description?: string | null) {
    if (!description) return [];
    const ids = new Set<string>();
    const spanRegex = /<span\b[^>]*data-task-mention\s*=\s*["']true["'][^>]*>/gi;
    const idRegex = /\bdata-user-id\s*=\s*["']([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})["']/i;
    for (const match of description.matchAll(spanRegex)) {
      const id = match[0].match(idRegex)?.[1]?.toLowerCase();
      if (id) ids.add(id);
      if (ids.size >= 30) break;
    }
    return [...ids];
  }

  private async enqueueTaskWhatsApp(input: {
    companyId: string;
    recipientUserIds: string[];
    eventType: 'TASK_ASSIGNED' | 'TASK_MEMBER_ADDED' | 'TASK_COMMENTED' | 'TASK_MENTIONED' | 'TASK_UPDATED' | 'TASK_MOVED' | 'TASK_COMPLETED' | 'TASK_REOPENED';
    taskId: string;
    boardId: string;
    taskTitle: string;
    actorUserId: string;
    detail?: string;
  }) {
    try {
      await this.whatsapp.enqueueTaskActivity(input);
    } catch (error) {
      this.logger.warn(`No se pudo encolar el aviso WhatsApp de tarea ${input.taskId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async deleteTask(taskId: string, user: AuthUser) {
    const tenant = this.tenant;
    const task = await tenant.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { id: true } });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    const activeTimer = await (tenant as any).task_active_timers.findFirst({ where: { task_id: task.id }, select: { user_id: true } });
    if (activeTimer) throw new BadRequestException('Finalizá los temporizadores asociados antes de eliminar esta tarea');
    await tenant.tasks.update({ where: { id: task.id }, data: { deleted_at: new Date(), updated_by: user.id } });
    return { success: true };
  }

  private async validateParty(partyId?: string | null) {
    if (!partyId) return;
    const party = await this.tenant.business_parties.findFirst({
      where: {
        id: partyId,
        deleted_at: null,
        OR: [
          { type: 'CUSTOMER' },
          { roles: { some: { role: 'CUSTOMER', active: true } } },
        ],
      },
      select: { id: true },
    });
    if (!party) throw new BadRequestException('El cliente no pertenece a esta empresa o está eliminado');
  }

  private async validateMember(userId?: string | null) {
    if (!userId) return;
    const context = this.context();
    const member = await this.db.getDefaultClient().company_users.findFirst({
      where: { company_id: context.companyId, user_id: userId, user: { active: true, deleted_at: null } },
      select: { user_id: true },
    });
    if (!member) throw new BadRequestException('La persona asignada debe ser usuaria activa de esta empresa');
  }

  private withoutResponsible(members: TaskMemberInputDto[], assignedTo?: string | null) {
    return members.filter(member => member.user_id !== assignedTo);
  }

  private async validateMembers(members: TaskMemberInputDto[]) {
    const userIds = [...new Set(members.map(member => member.user_id))];
    if (!userIds.length) return;
    const context = this.context();
    const activeMembers = await this.db.getDefaultClient().company_users.findMany({
      where: { company_id: context.companyId, user_id: { in: userIds }, user: { active: true, deleted_at: null } },
      select: { user_id: true },
      take: userIds.length,
    });
    if (activeMembers.length !== userIds.length) throw new BadRequestException('Todos los miembros deben ser usuarios activos de esta empresa');
  }

  private async validateBoardParticipants(boardId: string, userIds: Array<string | null | undefined>) {
    const ids = [...new Set(userIds.filter((id): id is string => !!id))];
    if (!ids.length) return;
    const activeIds = await this.tenant.task_board_members.findMany({ where: { board_id: boardId, user_id: { in: ids } }, select: { user_id: true }, take: ids.length });
    if (activeIds.length !== ids.length) throw new BadRequestException('Solo se pueden asignar personas que participan en este tablero');
  }

  private async validateLabels(labelIds?: string[]) {
    if (!labelIds?.length) return;
    const labels = await this.tenant.task_labels.findMany({
      where: { id: { in: [...new Set(labelIds)] }, active: true },
      select: { id: true },
    });
    if (labels.length !== new Set(labelIds).size) throw new BadRequestException('Una o más etiquetas no están disponibles en esta empresa');
  }

  private async validateCategory(categoryId?: string | null) {
    if (!categoryId) return;
    const category = await this.tenant.task_categories.findFirst({ where: { id: categoryId, active: true }, select: { id: true } });
    if (!category) throw new BadRequestException('La categoría no está disponible en esta empresa');
  }

  private async recordTransitionWorkLog(tx: any, taskId: string, userId: string, required: boolean, input?: TaskWorkLogInputDto) {
    if (input) {
      await tx.task_work_logs.create({
        data: { task_id: taskId, user_id: userId, minutes: input.minutes, description: input.description?.trim() || null },
      });
      if (input.remaining_minutes !== undefined) {
        await tx.tasks.update({ where: { id: taskId }, data: { remaining_minutes: input.remaining_minutes } });
      }
      return;
    }
    if (required) throw new BadRequestException({ code: 'TASK_WORK_LOG_REQUIRED', message: 'Registrá el tiempo trabajado para cambiar la tarea de estado.' });
  }

  private async attachAssignees<T extends { id: string; assigned_to: string | null; members?: Array<{ user_id: string; role: string }> }>(items: T[]) {
    const userIds = [...new Set(items.flatMap(item => [item.assigned_to, ...(item.members ?? []).map(member => member.user_id)]).filter((id): id is string => !!id))];
    if (!userIds.length) return items.map(item => ({ ...item, assignee: null, members: [] }));
    const users = await this.db.getDefaultClient().users.findMany({
      where: { id: { in: userIds } },
      select: profileIdentitySelection,
      take: userIds.length,
    });
    const byId = indexProfileIdentities(users);
    return items.map(item => ({
      ...item,
      assignee: item.assigned_to ? byId.get(item.assigned_to) ?? null : null,
      members: (item.members ?? []).map(member => {
        const user = byId.get(member.user_id);
        return { ...member, name: user?.name ?? 'Usuario', avatar: user?.avatar ?? null };
      }),
    }));
  }
}
