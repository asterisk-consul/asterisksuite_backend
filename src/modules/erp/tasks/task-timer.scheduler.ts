import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { PrismaService } from '@/prisma/prisma.service';
import type { PrismaClient } from '@/generated/prisma/client';
import { finalizeActiveTaskTimer, timerExpiry, timerIdentity, UNCONFIRMED_CUTOFF_LEAD_SECONDS, type TimerIdentity } from './task-timer.utils';

@Injectable()
export class TaskTimerScheduler {
  private readonly logger = new Logger(TaskTimerScheduler.name);
  private running = false;

  constructor(
    private readonly db: PrismaService,
    private readonly platformModules: PlatformModulesService,
  ) {}

  @Cron(process.env.TASK_TIMER_RECONCILE_CRON?.trim() || '*/5 * * * *')
  async stopExpiredTimers() {
    if (this.running) return;
    this.running = true;
    const publicClient = this.db.getDefaultClient();
    const allowedTenants = (process.env.SCHEDULER_TENANT_DATABASES ?? '').split(',').map(value => value.trim()).filter(Boolean);
    let afterId: string | undefined;
    let stopped = 0;
    const started = Date.now();
    const before = Number(process.env.MEMORY_DIAGNOSTICS_INTERVAL_MS) >= 10_000
      ? this.db.getRuntimeMemoryDiagnostics() : undefined;
    let checked = 0;
    let withTimers = 0;
    let skippedCrm = 0;
    let moduleErrors = 0;
    let tenantErrors = 0;
    let withExpiredTimers = 0;

    try {
      while (true) {
        const companies = await publicClient.companies.findMany({
          where: {
            deleted_at: null,
            schema_name: allowedTenants.length ? { in: allowedTenants } : { not: null },
            ...(afterId ? { id: { gt: afterId } } : {}),
          },
          select: { id: true, name: true, schema_name: true },
          orderBy: { id: 'asc' },
          take: 100,
        });
        if (!companies.length) break;

        for (const company of companies) {
          if (!company.schema_name) continue;
          try {
            // El barrido escribe registros de trabajo. Exigir acceso efectivo de escritura
            // antes de abrir la base tenant, incluso en instalaciones sin catálogo.
            const access = await this.platformModules.getEffectiveModules(company.id, { bypassCache: true });
            if (!access.modules.some(module => module.code === 'CRM' && module.state === 'ENABLED')) {
              skippedCrm++;
              continue;
            }
          } catch (error) {
            moduleErrors++;
            this.logger.warn(`Se omitieron los temporizadores de ${company.name} porque no se pudo verificar CRM: ${String(error)}`);
            continue;
          }
          try {
            checked++;
            stopped += await this.db.withTemporaryTenantClient(company.schema_name, client => {
              withExpiredTimers++;
              return this.stopExpiredForTenant(client);
            }, {
              // started_at es timestamp sin zona en UTC. Usar el mismo reloj que timerExpiry.
              // El cierre vuelve a validar la sesión y su vencimiento en la transacción.
              needed: async pool => {
                const { rows } = await pool.query<{ due: boolean | null }>(`
                  SELECT bool_or(
                    timer.elapsed_seconds + GREATEST(0, FLOOR(EXTRACT(EPOCH FROM
                      ($1::timestamp - timer.started_at)
                    ))) >= board.task_timer_max_hours * 3600 -
                      CASE WHEN timer.continuation_confirmed_at IS NULL THEN $2::int ELSE 0 END
                  ) AS due
                  FROM tenant.task_active_timers timer
                  JOIN tenant.tasks task ON task.id = timer.task_id
                  JOIN tenant.task_boards board ON board.id = task.board_id
                  WHERE timer.started_at IS NOT NULL
                `, [new Date().toISOString(), UNCONFIRMED_CUTOFF_LEAD_SECONDS]);
                const due = rows[0]?.due;
                if (due != null) withTimers++;
                return due === true;
              },
              empty: 0,
            });
          } catch (error) {
            tenantErrors++;
            const code = (error as { code?: string })?.code;
            if (['P2021', 'P2022', '42P01', '42703'].includes(code ?? '')) {
              this.logger.warn(`Autoapagado de temporizadores omitido para ${company.name}: faltan migraciones de temporizadores (última: 20261212_task_multi_timers).`);
              continue;
            }
            this.logger.warn(`No se pudieron revisar los temporizadores de ${company.name}: ${String(error)}`);
          }
        }
        afterId = companies[companies.length - 1].id;
      }
      if (stopped) this.logger.log(`Temporizadores de tareas detenidos automáticamente: ${stopped}`);
    } catch (error) {
      this.logger.error('Falló la revisión automática de temporizadores de tareas', error);
    } finally {
      this.running = false;
      if (before) this.logger.log(JSON.stringify({
        event: 'scheduler_complete', scheduler: 'task_timers', checked, skippedCrm, moduleErrors,
        tenantErrors, withTimers, withExpiredTimers, stopped,
        durationMs: Date.now() - started, before, runtime: this.db.getRuntimeMemoryDiagnostics(),
      }));
    }
  }

  private async stopExpiredForTenant(client: PrismaClient) {
    let after: TimerIdentity | undefined;
    let stopped = 0;
    const pageSize = 500;

    while (true) {
      const timers = await client.task_active_timers.findMany({
        where: {
          started_at: { not: null },
          ...(after ? { OR: [{ user_id: { gt: after.user_id } }, { user_id: after.user_id, task_id: { gt: after.task_id } }] } : {}),
        },
        orderBy: [{ user_id: 'asc' }, { task_id: 'asc' }],
        take: pageSize,
        select: {
          user_id: true,
          task_id: true,
          timer_key: true,
          started_at: true,
          elapsed_seconds: true,
          continuation_confirmed_at: true,
          task: { select: { board: { select: { task_timer_max_hours: true } } } },
        },
      });
      if (!timers.length) break;

      for (const timer of timers) {
        after = timerIdentity(timer);
        if (!timerExpiry(timer)) continue;
        const result = await finalizeActiveTaskTimer(client, after, { expired: true });
        if (result) stopped += 1;
      }

      if (timers.length < pageSize) break;
    }
    return stopped;
  }
}
