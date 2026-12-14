import { randomUUID } from 'node:crypto';
import { requestContext } from '@/common/context/request-context';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { TaskTimerScheduler } from './task-timer.scheduler';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('@/generated/prisma/client', () => ({}));
jest.mock('@/modules/notifications/notifications.service', () => ({ NotificationsService: class {} }));
jest.mock('@/modules/notifications/whatsapp-notifications.service', () => ({ WhatsAppNotificationsService: class {} }));
jest.mock('@/modules/core/platform-modules/platform-modules.service', () => ({ PlatformModulesService: class {} }));
jest.mock('@/access-control/guards/permissions.guard', () => ({ PermissionsGuard: class {} }));
jest.mock('@/auth/jwt/jwt-auth.guard', () => ({ JwtAuthGuard: class {} }));

const a = '00000000-0000-4000-8000-000000000001';
const b = '00000000-0000-4000-8000-000000000002';
const user = { id: '00000000-0000-4000-8000-000000000003' } as AuthUser;
const minute = 60_000;
const origin = Date.parse('2026-12-11T00:00:00Z');
const at = (minutes: number, seconds = 0) => jest.setSystemTime(origin + minutes * minute + seconds * 1_000);

type Row = Record<string, any>;
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return value.some(branch => matches(row, branch));
    if (value instanceof Date) return +row[key] === +value;
    if (value && typeof value === 'object') {
      if ('gt' in value) return row[key] > value.gt;
      if ('not' in value) return row[key] !== value.not;
      return matches(row, value);
    }
    return row[key] === value;
  });
}

function fixture() {
  const timers: Row[] = [];
  const workLogs: Row[] = [];
  const tasks = [a, b].map(id => ({ id, deleted_at: null, title: id, board_id: a,
    board: { name: 'CRM', allow_task_timer: true, task_timer_max_hours: id === a ? 1 : 2 },
  }));
  let starts = Promise.resolve();
  let beforeDelete: (() => Promise<void>) | undefined;
  const db = {
    $transaction: async callback => {
      let unlock: (() => void) | undefined;
      const $queryRaw = async () => {
        const previous = starts;
        starts = new Promise<void>(resolve => { unlock = resolve; });
        await previous;
        return [{ locked: true }];
      };
      try { return await callback({ ...db, $queryRaw }); }
      finally { unlock?.(); }
    },
    tasks: { findFirst: async ({ where }) => tasks.find(task => matches(task, where)) ?? null },
    task_active_timers: {
      findUnique: async ({ where }) => {
        const { user_id_task_id, ...fields } = where;
        const timer = timers.find(row => matches(row, { ...user_id_task_id, ...fields }));
        return timer ? { ...timer } : null;
      },
      findMany: async ({ where, take }) => timers.filter(row => matches(row, where))
        .sort((x, y) => x.user_id.localeCompare(y.user_id) || x.task_id.localeCompare(y.task_id))
        .slice(0, take).map(row => ({ ...row })),
      create: async ({ data }) => {
        if (timers.some(row => row.user_id === data.user_id && row.task_id === data.task_id)) throw { code: 'P2002' };
        const row = { elapsed_seconds: 0, ...data, timer_key: randomUUID(), created_at: new Date(), updated_at: new Date(),
          continuation_confirmed_at: null, task: tasks.find(task => task.id === data.task_id) };
        timers.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        const row = timers.find(candidate => matches(candidate, where));
        if (row) Object.assign(row, data, { updated_at: new Date() });
        return { count: Number(!!row) };
      },
      deleteMany: async ({ where }) => {
        if (beforeDelete) await beforeDelete();
        const index = timers.findIndex(candidate => matches(candidate, where));
        if (index < 0) return { count: 0 };
        timers.splice(index, 1);
        return { count: 1 };
      },
    },
    task_work_logs: { create: async ({ data }) => {
      const row = { ...data, id: randomUUID(), created_at: new Date() };
      workLogs.push(row);
      return row;
    } },
  };
  const prisma = {
    getClientForCurrentContext: () => db,
    getRuntimeMemoryDiagnostics: () => ({}),
    getDefaultClient: () => ({ companies: { findMany: async ({ where }) => where.id ? [] : [{ id: a, schema_name: 'test' }] } }),
    withTemporaryTenantClient: async (_, callback) => callback(db),
  };
  const api = new TasksController(new TasksService(prisma as any, {} as any, {} as any));
  const scheduler = new TaskTimerScheduler(prisma as any, {
    getEffectiveModules: async () => ({ modules: [{ code: 'CRM', state: 'ENABLED' }] }),
  } as any);
  return {
    api, scheduler,
    waitForThreeClosers() {
      let release!: () => void;
      let pending = 3;
      const gate = new Promise<void>(resolve => { release = resolve; });
      beforeDelete = () => { if (--pending === 0) release(); return gate; };
    },
    logged: () => workLogs.map(({ task_id, minutes, description }) => ({ task_id, minutes, description })),
  };
}

const scenario = (name: string, run: (f: ReturnType<typeof fixture>) => Promise<void>) => {
  it(name, () => requestContext.run({ schema: 'tenant_test', companyId: a }, () => run(fixture())));
};

beforeEach(() => { jest.useFakeTimers(); at(0); });
afterEach(() => jest.useRealTimers());

scenario('counts the overlap for both tasks and leaves B running after A finishes', async ({ api, logged }) => {
  const first = await api.openTaskTimer(a, user);
  at(15);
  const second = await api.openTaskTimer(b, user);
  at(30);
  const { timers, next_cursor } = await api.listTaskTimers(undefined, user);
  expect(next_cursor).toBeNull();
  expect(await api.listTaskTimers(a, user)).toMatchObject({ timers: [{ task_id: b }], next_cursor: null });
  const otherUser = { ...user, id: a };
  expect(await api.listTaskTimers(undefined, otherUser)).toEqual({ timers: [], next_cursor: null });
  await expect(api.finishTaskTimerForTask(a, { timer_key: first!.timer_key }, otherUser)).rejects.toMatchObject({ status: 404 });
  expect(timers.map(timer => [timer.task_id, timer.started_at?.getTime()])).toEqual([[a, origin], [b, origin + 15 * minute]]);
  expect(await api.getActiveTaskTimer(user)).toBeNull();
  for (const act of [() => api.pauseTaskTimer(user), () => api.resumeTaskTimer(user),
    () => api.confirmTaskTimerContinuation(user), () => api.finishTaskTimer({}, user)]) {
    await expect(act()).rejects.toMatchObject({ status: 409, response: {
      code: 'TASK_TIMER_AMBIGUOUS', message: 'Hay varios temporizadores activos. Indicá la tarea que querés modificar.',
    } });
  }
  expect(await api.listTaskTimers(undefined, user)).toEqual({ timers, next_cursor: null });
  expect(logged()).toEqual([]);
  await expect(api.finishTaskTimerForTask(a, { timer_key: first!.timer_key }, user)).resolves.toMatchObject({ success: true, work_log: { task_id: a, minutes: 30 } });
  expect(await api.getActiveTaskTimer(user)).toMatchObject({ task_id: b, paused: false });
  await expect(api.finishTaskTimerForTask(b, { timer_key: second!.timer_key }, user)).resolves.toMatchObject({ success: true, work_log: { task_id: b, minutes: 15 } });
  expect(logged()).toEqual([{ task_id: a, minutes: 30, description: null }, { task_id: b, minutes: 15, description: null }]);
});

scenario('does not duplicate an active pair or let stale mutations affect a replacement', async ({ api, logged }) => {
  const [first, duplicate] = await Promise.all([api.openTaskTimer(a, user), api.openTaskTimer(a, user)]);
  expect(duplicate).toEqual(first);
  const old = { timer_key: first!.timer_key };
  await api.finishTaskTimerForTask(a, old, user);
  const replacement = await api.openTaskTimer(a, user);
  expect(replacement!.timer_key).not.toBe(old.timer_key);
  for (const route of ['pauseTaskTimerForTask', 'resumeTaskTimerForTask', 'confirmTaskTimerForTask', 'finishTaskTimerForTask'] as const) {
    await expect(api[route](a, old, user)).rejects.toMatchObject({ status: 404 });
  }
  expect(await api.listTaskTimers(undefined, user)).toEqual({ timers: [replacement], next_cursor: null });
  expect(logged()).toHaveLength(1);
});

scenario('applies pause and continuity to the selected timer only', async ({ api, logged }) => {
  const first = await api.openTaskTimer(a, user);
  at(5);
  const second = await api.openTaskTimer(b, user);
  const target = { timer_key: second!.timer_key };
  at(15);
  const paused = await api.pauseTaskTimerForTask(b, target, user);
  expect(paused).toMatchObject({ task_id: b, paused: true, elapsed_seconds: 600 });
  expect(await api.openTaskTimer(b, user)).toEqual(paused);
  at(45);
  expect(await api.confirmTaskTimerForTask(a, { timer_key: first!.timer_key }, user))
    .toMatchObject({ task_id: a, continuation_confirmed: true });
  expect(await api.resumeTaskTimerForTask(b, target, user))
    .toMatchObject({ task_id: b, paused: false, elapsed_seconds: 600, continuation_confirmed: false });
  at(60);
  const { timers } = await api.listTaskTimers(undefined, user);
  expect(timers).toEqual([expect.objectContaining({ task_id: b, started_at: new Date(origin + 45 * minute), elapsed_seconds: 600 })]);
  at(140, 14);
  expect(await api.listTaskTimers(undefined, user)).toMatchObject({ timers: [{ task_id: b }] });
  at(140, 15);
  expect(await api.listTaskTimers(undefined, user)).toEqual({ timers: [], next_cursor: null });
  expect(logged()).toEqual([
    { task_id: a, minutes: 60, description: 'Detención automática por alcanzar el límite de 1 horas.' },
    { task_id: b, minutes: 106, description: 'Detención automática por falta de respuesta al aviso de continuidad.' },
  ]);
});

scenario('records only one work log when two manual finishes compete with the scheduler', async ({ api, scheduler, logged, waitForThreeClosers }) => {
  const first = await api.openTaskTimer(a, user);
  const second = await api.openTaskTimer(b, user);
  at(45);
  await api.confirmTaskTimerForTask(a, { timer_key: first!.timer_key }, user);
  at(60);
  waitForThreeClosers();
  const finish = () => api.finishTaskTimerForTask(a, { timer_key: first!.timer_key }, user);
  const [auto, f1, f2] = await Promise.allSettled([scheduler.stopExpiredTimers(), finish(), finish()]);
  expect(auto.status).toBe('fulfilled');
  expect([f1, f2].filter(result => result.status === 'fulfilled').length).toBeLessThanOrEqual(1);
  expect(logged()).toEqual([{ task_id: a, minutes: 60, description: 'Detención automática por alcanzar el límite de 1 horas.' }]);
  expect(await api.listTaskTimers(undefined, user)).toEqual({ timers: [second], next_cursor: null });
});

scenario('preserves singleton start/read/pause/resume/confirm/finish and their payloads', async ({ api, logged }) => {
  expect(await api.getActiveTaskTimer(user)).toBeNull();
  const original = await api.startTaskTimer(a, user);
  expect(original).toMatchObject({ task_id: a, timer_key: new Date().toISOString(), elapsed_seconds: 0, paused: false });
  await expect(api.startTaskTimer(b, user)).rejects.toMatchObject({ status: 400, response: {
    code: 'TASK_TIMER_ALREADY_RUNNING', message: 'Ya tenés otro temporizador abierto. Finalizalo antes de iniciar este.',
  } });
  at(10);
  expect(await api.pauseTaskTimer(user)).toMatchObject({ task_id: a, elapsed_seconds: 600, paused: true });
  at(20);
  expect(await api.resumeTaskTimer(user)).toMatchObject({ task_id: a, elapsed_seconds: 600, paused: false });
  at(55);
  expect(await api.confirmTaskTimerContinuation(user)).toMatchObject({ task_id: a, continuation_confirmed: true });
  expect(await api.finishTaskTimer({ description: ' nota ' }, user)).toMatchObject({ success: true, work_log: { task_id: a, minutes: 45, description: 'nota' } });
  expect(await api.getActiveTaskTimer(user)).toBeNull();
  expect(logged()).toEqual([{ task_id: a, minutes: 45, description: 'nota' }]);
});
