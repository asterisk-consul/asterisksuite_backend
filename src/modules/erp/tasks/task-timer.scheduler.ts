import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { PrismaService } from '@/prisma/prisma.service';
import { finalizeActiveTaskTimer } from './task-timer.utils';

@Injectable()
export class TaskTimerScheduler {
  private readonly logger = new Logger(TaskTimerScheduler.name);
  private running = false;

  constructor(
    private readonly db: PrismaService,
    private readonly platformModules: PlatformModulesService,
  ) {}

  @Cron(process.env.TASK_TIMER_RECONCILE_CRON ?? '* * * * *')
  async stopExpiredTimers() {
    if (this.running) return;
    this.running = true;
    const publicClient = this.db.getDefaultClient();
    const allowedTenants = (process.env.SCHEDULER_TENANT_DATABASES ?? '').split(',').map(value => value.trim()).filter(Boolean);
    let afterId: string | undefined;
    let stopped = 0;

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
            if (!(await this.platformModules.hasModuleOrLegacyAccess(company.id, 'CRM'))) continue;
            stopped += await this.db.withTemporaryTenantClient(company.schema_name, client => this.stopExpiredForTenant(client));
          } catch (error) {
            const code = (error as { code?: string })?.code;
            if (code === 'P2021' || code === 'P2022') {
              this.logger.warn(`Autoapagado de temporizadores omitido para ${company.name}: falta aplicar la migración 20261120_task_timer_limits.`);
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
    }
  }

  private async stopExpiredForTenant(client: any) {
    let afterUserId: string | undefined;
    let stopped = 0;
    const pageSize = 500;

    while (true) {
      const timers = await client.task_active_timers.findMany({
        where: { started_at: { not: null }, ...(afterUserId ? { user_id: { gt: afterUserId } } : {}) },
        orderBy: { user_id: 'asc' },
        take: pageSize,
        select: {
          user_id: true,
          task_id: true,
          started_at: true,
          elapsed_seconds: true,
          continuation_confirmed_at: true,
          task: { select: { board: { select: { task_timer_max_hours: true } } } },
        },
      });
      if (!timers.length) break;

      for (const timer of timers) {
        afterUserId = timer.user_id;
        const maxHours = timer.task.board.task_timer_max_hours;
        const runningSeconds = Math.max(0, Math.floor((Date.now() - new Date(timer.started_at).getTime()) / 1000));
        const totalSeconds = timer.elapsed_seconds + runningSeconds;
        const maxSeconds = maxHours * 3600;
        let description: string;
        let options: { onlyIfExpired?: boolean; minElapsedSeconds?: number; onlyIfUnconfirmed?: boolean };
        if (totalSeconds >= maxSeconds) {
          description = `Detención automática por alcanzar el límite de ${maxHours} horas.`;
          options = { onlyIfExpired: true };
        } else {
          const noResponseLimit = maxSeconds - 15 * 60 + 15;
          if (timer.continuation_confirmed_at || totalSeconds < noResponseLimit) continue;
          description = 'Detención automática por falta de respuesta al aviso de continuidad.';
          options = { minElapsedSeconds: noResponseLimit, onlyIfUnconfirmed: true };
        }
        const result = await finalizeActiveTaskTimer(client, timer.user_id, description, options);
        if (result) stopped += 1;
      }

      if (timers.length < pageSize) break;
    }
    return stopped;
  }
}
