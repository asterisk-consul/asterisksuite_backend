import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@/generated/prisma/client';
import { indexProfileIdentities, profileIdentitySelection } from '@/auth/profile-avatar-url';
import type { PrismaService } from '@/prisma/prisma.service';

const PAGE_SIZE = 25;
const FIELDS = {
  title: 'Título',
  description: 'Descripción',
  column_id: 'Lista',
  completed_at: 'Estado',
  position: 'Posición',
  priority: 'Prioridad',
  assigned_to: 'Responsable',
  category_id: 'Categoría',
  party_id: 'Cliente',
  start_at: 'Fecha de inicio',
  due_at: 'Vencimiento',
  remaining_minutes: 'Tiempo restante',
} as const;

const MESSAGES = {
  members: 'actualizó los miembros',
  labels: 'cambió las etiquetas',
  comment_added: 'agregó un comentario',
  comment_edited: 'editó un comentario',
  comment_deleted: 'eliminó un comentario',
  comment_reacted: 'reaccionó a un comentario',
  comment_reaction_changed: 'cambió su reacción en un comentario',
  comment_unreacted: 'quitó su reacción de un comentario',
  checklist_added: 'agregó un checklist',
  checklist_removed: 'eliminó un checklist',
  checklist_item_added: 'agregó un elemento al checklist',
  checklist_item_updated: 'actualizó un elemento del checklist',
  checklist_item_completed: 'completó un elemento del checklist',
  checklist_item_reopened: 'reabrió un elemento del checklist',
  checklist_item_removed: 'eliminó un elemento del checklist',
  relation_added: 'vinculó una tarea',
  relation_removed: 'quitó el vínculo con una tarea',
  erp_link_added: 'vinculó un registro del ERP',
  erp_link_removed: 'quitó un vínculo con el ERP',
  sales_stage_changed: 'cambió la etapa comercial',
  attachment_added: 'agregó un adjunto',
  attachment_removed: 'eliminó un adjunto',
  subtask_added: 'creó una subtarea',
  subtask_removed: 'eliminó una subtarea',
  time: 'registró tiempo',
  restored: 'restauró la tarea',
} as const;

const PRIORITIES: Record<string, string> = { LOW: 'Baja', NORMAL: 'Normal', HIGH: 'Alta', URGENT: 'Urgente' };
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const IS_UUID = new RegExp(`^${UUID}$`, 'i');
const CURSOR = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{6})\\|((?:audit|time|attachment_added|attachment_removed|subtask_added|subtask_removed|comment_added):${UUID})$`, 'i');
const historyDate = new Intl.DateTimeFormat('es-AR', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'America/Argentina/Buenos_Aires',
});

type Field = keyof typeof FIELDS;
type FieldChange = { field: Field; before: unknown; after: unknown };
type Event = keyof typeof MESSAGES;
type Client = ReturnType<PrismaService['getClientForCurrentContext']>;
type NamedValue = { id: string; name: string };
type HistoryRow = {
  id: string;
  kind: string;
  occurred_at: Date;
  cursor_date: string;
  actor_id: string | null;
  previous: Record<string, unknown> | null;
  current: Record<string, unknown> | null;
  description_changed: boolean;
  details: string | null;
  minutes: number | null;
};

export async function recordTaskHistory(
  tx: Pick<Prisma.TransactionClient, 'audit_logs'>,
  taskId: string,
  userId: string | null,
  event: Event,
  details?: string,
) {
  await tx.audit_logs.create({
    data: {
      table_name: 'task_history',
      record_id: taskId,
      action: 'UPDATE',
      changed_by: userId,
      new_data: { event, ...(details ? { details: details.slice(0, 500) } : {}) },
    },
    select: { id: true },
  });
}

function parseCursor(cursor: unknown) {
  if (cursor === undefined) return null;
  const match = typeof cursor === 'string' && cursor.length <= 100 ? CURSOR.exec(cursor) : null;
  const instant = match ? new Date(`${match[1]}Z`) : null;
  if (!match || !instant || !Number.isFinite(instant.getTime()) || match[1].startsWith('0000') ||
      instant.toISOString().slice(0, 19) !== match[1].slice(0, 19)) {
    throw new BadRequestException('El cursor del historial no es válido');
  }
  return { date: match[1], id: match[2] };
}

function diffFields({ previous, current, description_changed }: HistoryRow) {
  if (!previous || !current) return [];
  return (Object.keys(FIELDS) as Field[]).flatMap<FieldChange>(field => {
    if (field === 'description') return description_changed ? [{ field, before: null, after: null }] : [];
    if (!Object.hasOwn(previous, field) || !Object.hasOwn(current, field)) return [];
    const before = previous[field];
    const after = current[field];
    if (field === 'completed_at' ? Boolean(before) === Boolean(after) : before === after) return [];
    if (field === 'position' && Object.hasOwn(current, 'column_id') && previous.column_id !== current.column_id) return [];
    return [{ field, before, after }];
  });
}

function formatHistoryDetails({ kind, details }: HistoryRow) {
  if (!details) return null;
  const commentEvent = kind.startsWith('comment_');
  if (!commentEvent) return details.slice(0, 500);

  const editPrefix = kind === 'comment_edited' && details.startsWith('Nuevo texto: ')
    ? 'Nuevo texto: '
    : '';
  const preview = (editPrefix ? details.slice(editPrefix.length) : details).replace(/\s+/g, ' ').trim();
  const maxLength = editPrefix ? 72 : 84;
  const compact = preview.length > maxLength
    ? `${preview.slice(0, maxLength - 1).trimEnd()}…`
    : preview;
  return `${editPrefix}${compact}`;
}

function formatValue(field: Field, value: unknown, names: Partial<Record<Field, Map<string, NamedValue>>>) {
  if (field === 'completed_at') return value ? 'Completada' : 'Pendiente';
  if (value == null) return field === 'assigned_to' ? 'Sin responsable' : 'Sin valor';
  if (typeof value === 'number') {
    if (field === 'position') return String(value + 1);
    if (field === 'remaining_minutes') return `${value} min`;
  }
  if (typeof value !== 'string') return 'Sin valor';
  const values = names[field];
  if (values) return values.get(value)?.name ?? 'No disponible';
  if (field === 'priority') return PRIORITIES[value] ?? 'No disponible';
  if (field === 'start_at' || field === 'due_at') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? 'No disponible' : historyDate.format(date);
  }
  return value.slice(0, 200);
}

export async function readTaskHistory(tenant: Client, publicDb: ReturnType<PrismaService['getDefaultClient']>, taskId: string, cursor?: string) {
  const before = parseCursor(cursor);
  const task = await tenant.tasks.findFirst({
    where: { id: taskId, deleted_at: null },
    select: { created_at: true, created_by: true },
  });
  if (!task) throw new NotFoundException('Tarea no encontrada');
  const creatorId = task.created_by ?? (await tenant.audit_logs.findFirst({
    where: { table_name: 'tasks', record_id: taskId, action: 'CREATE', changed_by: { not: null } },
    orderBy: { changed_at: 'asc' },
    select: { changed_by: true },
  }))?.changed_by ?? null;

  const fields = Prisma.join(Object.keys(FIELDS));
  const rows = await tenant.$queryRaw<HistoryRow[]>`
    WITH activity AS (
      SELECT 'audit:' || log.id AS id,
             CASE WHEN log.table_name = 'task_history' THEN COALESCE(log.new_data->>'event', '')
                  WHEN log.action::text = 'RESTORE' THEN 'restored' ELSE 'changed' END AS kind,
             log.changed_at AS occurred_at, log.changed_by AS actor_id,
             log.old_data - 'description' AS previous, log.new_data - 'description' AS current,
             COALESCE(log.old_data ? 'description' AND log.new_data ? 'description'
               AND (log.old_data->'description' IS DISTINCT FROM log.new_data->'description'), false) AS description_changed,
             log.new_data->>'details' AS details, NULL::integer AS minutes
      FROM tenant.audit_logs log
      WHERE (log.table_name = 'task_history' AND log.record_id = ${taskId})
         OR (log.table_name = 'tasks' AND log.record_id IN (${taskId}, ${JSON.stringify({ id: taskId })})
             AND (log.action::text = 'RESTORE' OR (log.action::text = 'UPDATE' AND EXISTS (
               SELECT 1 FROM unnest(ARRAY[${fields}]::text[]) AS fields(key)
               WHERE log.old_data ? fields.key AND log.new_data ? fields.key
                 AND CASE WHEN fields.key = 'completed_at'
                     THEN (log.old_data->>fields.key IS NULL) <> (log.new_data->>fields.key IS NULL)
                     ELSE log.old_data->fields.key IS DISTINCT FROM log.new_data->fields.key END
             ))))
      UNION ALL
      SELECT 'time:' || work.id, 'time', work.created_at, work.user_id, NULL, NULL, false, work.description, work.minutes
      FROM tenant.task_work_logs work
      WHERE work.task_id = ${taskId}::uuid
      UNION ALL
      SELECT 'comment_added:' || comment.id, 'comment_added', comment.created_at, comment.created_by,
             NULL, NULL, false, comment.content, NULL::integer
      FROM tenant.task_comments comment
      WHERE comment.task_id = ${taskId}::uuid
      UNION ALL
      SELECT event.kind || ':' || photo.id, event.kind, event.occurred_at, event.actor_id,
             NULL, NULL, false, file.file_name, NULL
      FROM tenant.entity_photos photo
      JOIN tenant.files file ON file.id = photo.file_id
      CROSS JOIN LATERAL (VALUES
        ('attachment_added', photo.created_at, photo.created_by),
        ('attachment_removed', photo.deleted_at, photo.deleted_by)
      ) AS event(kind, occurred_at, actor_id)
      WHERE photo.entity_type = 'task' AND photo.entity_id = ${taskId}::uuid AND event.occurred_at IS NOT NULL
      UNION ALL
      SELECT event.kind || ':' || child.id, event.kind, event.occurred_at, event.actor_id,
             NULL, NULL, false, child.title, NULL
      FROM tenant.tasks child
      CROSS JOIN LATERAL (VALUES
        ('subtask_added', child.created_at, child.created_by),
        ('subtask_removed', child.deleted_at, child.updated_by)
      ) AS event(kind, occurred_at, actor_id)
      WHERE child.parent_task_id = ${taskId}::uuid AND event.occurred_at IS NOT NULL
    )
    SELECT activity.*, to_char(occurred_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor_date
    FROM activity
    ${before ? Prisma.sql`WHERE (occurred_at, id) < (${before.date}::timestamp, ${before.id})` : Prisma.empty}
    ORDER BY occurred_at DESC, id DESC
    LIMIT ${PAGE_SIZE + 1}
  `;

  const page = rows.slice(0, PAGE_SIZE).map(row => ({ row, changes: row.kind === 'changed' ? diffFields(row) : [] }));
  const refIds = (field: Field) => [...new Set(page.flatMap(({ changes }) =>
    changes.filter(change => change.field === field).flatMap(({ before, after }) => [before, after])
      .filter((value): value is string => typeof value === 'string' && IS_UUID.test(value)),
  ))];
  const userIds = [...new Set([creatorId, ...page.map(({ row }) => row.actor_id), ...refIds('assigned_to')])]
    .filter((id): id is string => id != null);
  const columnIds = refIds('column_id');
  const categoryIds = refIds('category_id');
  const partyIds = refIds('party_id');
  const [users, lists, categories, parties] = await Promise.all([
    userIds.length ? publicDb.users.findMany({ where: { id: { in: userIds } }, select: profileIdentitySelection }) : [],
    columnIds.length ? tenant.task_board_columns.findMany({ where: { id: { in: columnIds } }, select: { id: true, name: true } }) : [],
    categoryIds.length ? tenant.task_categories.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } }) : [],
    partyIds.length ? tenant.business_parties.findMany({ where: { id: { in: partyIds } }, select: { id: true, name: true } }) : [],
  ]);
  const indexById = (values: NamedValue[]) => new Map(values.map(value => [value.id, value]));
  const authors = indexProfileIdentities(users);
  const names = { assigned_to: authors, column_id: indexById(lists), category_id: indexById(categories), party_id: indexById(parties) };
  const author = (id: string | null) => id ? authors.get(id) ?? null : null;
  const last = page.at(-1)?.row;

  return {
    creation: { occurred_at: task.created_at, author: author(creatorId) },
    items: page.map(({ row, changes }) => {
      const moved = changes.some(change => change.field === 'column_id');
      const status = changes.find(change => change.field === 'completed_at');
      let message: string = MESSAGES[row.kind as Event] ?? 'actualizó la tarea';
      if (moved) message = 'movió la tarea';
      else if (status) message = status.after ? 'completó la tarea' : 'reabrió la tarea';
      return {
        id: row.id,
        occurred_at: row.occurred_at,
        author: author(row.actor_id),
        message,
        details: formatHistoryDetails(row),
        minutes: row.minutes,
        changes: changes.map(({ field, before, after }) => ({
          label: FIELDS[field],
          before: field === 'description' ? null : formatValue(field, before, names),
          after: field === 'description' ? null : formatValue(field, after, names),
        })),
      };
    }),
    next_cursor: last && rows.length > PAGE_SIZE ? `${last.cursor_date}|${last.id}` : null,
  };
}
