import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { PrismaService } from '@/prisma/prisma.service';
import { TaskRecurrenceService } from './task-recurrence.service';

@Injectable()
export class TaskRecurrenceScheduler {
  private readonly logger = new Logger(TaskRecurrenceScheduler.name);
  private running = false;

  constructor(
    private readonly db: PrismaService,
    private readonly platformModules: PlatformModulesService,
    private readonly recurrences: TaskRecurrenceService,
  ) {}

  @Cron(process.env.TASK_RECURRENCE_CRON?.trim() || '* * * * *')
  async generateDueTasks() {
    if (this.running) return;
    this.running = true;
    const publicClient = this.db.getDefaultClient();
    const allowedTenants = (process.env.SCHEDULER_TENANT_DATABASES ?? '').split(',').map(value => value.trim()).filter(Boolean);
    let afterId: string | undefined;
    let checked = 0;
    let generated = 0;
    try {
      while (true) {
        const companies = await publicClient.companies.findMany({
          where: { deleted_at: null, schema_name: allowedTenants.length ? { in: allowedTenants } : { not: null }, ...(afterId ? { id: { gt: afterId } } : {}) },
          select: { id: true, name: true, schema_name: true }, orderBy: { id: 'asc' }, take: 100,
        });
        if (!companies.length) break;
        for (const company of companies) {
          if (!company.schema_name) continue;
          try {
            const access = await this.platformModules.getEffectiveModules(company.id, { bypassCache: true });
            if (!access.modules.some(module => module.code === 'CRM' && module.state === 'ENABLED')) continue;
            const count = await this.db.withTemporaryTenantClient(company.schema_name, client => this.recurrences.processDueTenant(client, company.id), {
              needed: async pool => {
                const { rows } = await pool.query<{ due: boolean | null }>(
                  `SELECT EXISTS (SELECT 1 FROM tenant.task_recurrence_series WHERE status = 'ACTIVE' AND next_run_at <= $1::timestamp) AS due`,
                  [new Date().toISOString()],
                );
                return rows[0]?.due === true;
              },
              empty: 0,
            });
            generated += count;
            checked++;
          } catch (error) {
            this.logger.warn(`No se pudieron procesar recurrencias para ${company.name}: ${String(error)}`);
          }
        }
        afterId = companies[companies.length - 1].id;
      }
      if (generated) this.logger.log(`Tareas recurrentes generadas: ${generated} en ${checked} empresas.`);
    } catch (error) {
      this.logger.error('Falló la generación de tareas recurrentes', error);
    } finally {
      this.running = false;
    }
  }
}
