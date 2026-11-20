/** Finaliza una sesión de forma atómica para evitar registros duplicados al competir con un cierre manual. */
export async function finalizeActiveTaskTimer(client: any, userId: string, description: string | null, options: { onlyIfExpired?: boolean; minElapsedSeconds?: number; onlyIfUnconfirmed?: boolean } = {}) {
  return client.$transaction(async (tx: any) => {
    const timers = tx.task_active_timers;
    const timer = await timers.findUnique({
      where: { user_id: userId },
      include: { task: { select: { board: { select: { task_timer_max_hours: true } } } } },
    });
    if (!timer) return null;
    if (options.onlyIfUnconfirmed && timer.continuation_confirmed_at) return null;

    const runningSeconds = timer.started_at
      ? Math.max(0, Math.floor((Date.now() - new Date(timer.started_at).getTime()) / 1000))
      : 0;
    const maxSeconds = timer.task.board.task_timer_max_hours * 3600;
    const totalSeconds = timer.elapsed_seconds + runningSeconds;
    if (options.onlyIfExpired && totalSeconds < maxSeconds) return null;
    if (options.minElapsedSeconds !== undefined && totalSeconds < options.minElapsedSeconds) return null;

    const claimed = await timers.deleteMany({
      where: {
        user_id: userId,
        task_id: timer.task_id,
        updated_at: timer.updated_at,
        started_at: timer.started_at,
        elapsed_seconds: timer.elapsed_seconds,
      },
    });
    if (!claimed.count) return null;
    const reachedLimit = totalSeconds >= maxSeconds;
    const minutes = Math.max(1, Math.ceil(Math.min(totalSeconds, maxSeconds) / 60));
    const workDescription = reachedLimit
      ? `Detención automática por alcanzar el límite de ${timer.task.board.task_timer_max_hours} horas.`
      : description;
    return tx.task_work_logs.create({
      data: { task_id: timer.task_id, user_id: userId, minutes, description: workDescription },
      select: { id: true, task_id: true, user_id: true, minutes: true, description: true, created_at: true },
    });
  });
}
