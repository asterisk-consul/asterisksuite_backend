import type { Prisma, PrismaClient } from '@/generated/prisma/client';

export const CONTINUATION_PROMPT_LEAD_SECONDS = 15 * 60;
export const UNCONFIRMED_CUTOFF_LEAD_SECONDS = CONTINUATION_PROMPT_LEAD_SECONDS - 15;

export const timerInclude = {
  task: { select: { title: true, board_id: true, board: { select: { name: true, allow_task_timer: true, task_timer_max_hours: true } } } },
} satisfies Prisma.task_active_timersInclude;

export type TaskTimer = Prisma.task_active_timersGetPayload<{ include: typeof timerInclude }>;
export type TimerIdentity = Pick<TaskTimer, 'user_id' | 'task_id' | 'timer_key'>;
type TimerClock = Pick<TaskTimer, 'started_at' | 'elapsed_seconds' | 'continuation_confirmed_at'> & {
  task: { board: { task_timer_max_hours: number } };
};

export function timerIdentity({ user_id, task_id, timer_key }: TimerIdentity): TimerIdentity {
  return { user_id, task_id, timer_key };
}

export function timerState(timer: TaskTimer) {
  const { started_at, elapsed_seconds, continuation_confirmed_at } = timer;
  return { ...timerIdentity(timer), started_at, elapsed_seconds, continuation_confirmed_at };
}

export function elapsedTimerSeconds(timer: TimerClock, now = Date.now()) {
  return timer.elapsed_seconds + (timer.started_at ? Math.max(0, Math.floor((now - timer.started_at.getTime()) / 1000)) : 0);
}

function timerLimitSeconds(timer: TimerClock) {
  return timer.task.board.task_timer_max_hours * 3600 -
    (timer.continuation_confirmed_at ? 0 : UNCONFIRMED_CUTOFF_LEAD_SECONDS);
}

export function timerExpiry(timer: TimerClock, elapsed = elapsedTimerSeconds(timer)) {
  if (elapsed < timerLimitSeconds(timer)) return null;
  const hours = timer.task.board.task_timer_max_hours;
  return timer.continuation_confirmed_at
    ? `Detención automática por alcanzar el límite de ${hours} horas.`
    : 'Detención automática por falta de respuesta al aviso de continuidad.';
}

/** Compare and delete inside the work-log transaction so only one closer can write. */
export async function finalizeActiveTaskTimer(
  client: PrismaClient,
  identity: TimerIdentity,
  options: { description?: string | null; expired?: boolean } = {},
) {
  return client.$transaction(async tx => {
    const timers = tx.task_active_timers;
    const { user_id, task_id, timer_key } = identity;
    const timer = await timers.findUnique({ where: { user_id_task_id: { user_id, task_id }, timer_key }, include: timerInclude });
    if (!timer) return null;

    const totalSeconds = elapsedTimerSeconds(timer);
    const expiry = timerExpiry(timer, totalSeconds);
    if (options.expired && !expiry) return null;

    const claimed = await timers.deleteMany({ where: timerState(timer) });
    if (!claimed.count) return null;
    // El tiempo entre el vencimiento y la revisión no cuenta como trabajo.
    const minutes = Math.max(1, Math.ceil(Math.min(totalSeconds, timerLimitSeconds(timer)) / 60));
    const description = expiry ?? options.description ?? null;
    return tx.task_work_logs.create({
      data: { task_id, user_id, minutes, description },
      select: { id: true, task_id: true, user_id: true, minutes: true, description: true, created_at: true },
    });
  });
}
