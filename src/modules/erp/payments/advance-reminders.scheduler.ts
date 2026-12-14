import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import { PrismaService } from '@/prisma/prisma.service';

@Injectable()
export class AdvanceRemindersScheduler implements OnModuleDestroy {
  private readonly logger = new Logger(AdvanceRemindersScheduler.name);
  private worker?: ChildProcess;

  constructor(private readonly db: PrismaService) {}

  @Cron('23 * * * *', { timeZone: 'America/Argentina/Buenos_Aires' })
  async run() {
    if (this.worker) {
      this.logger.warn('La revisión anterior de anticipos sigue en curso.');
      return;
    }
    const before = this.db.getRuntimeMemoryDiagnostics();
    const started = Date.now();
    try {
      const child = spawn(process.execPath, [join(__dirname, 'advance-reminders.worker.js')], {
        stdio: 'inherit',
        timeout: 55 * 60_000,
      });
      this.worker = child;
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (code === 0) resolve();
          else reject(new Error(`Revisión de anticipos interrumpida (${signal ?? code})`));
        });
      });
    } catch (error) {
      this.logger.error('Falló el proceso auxiliar de anticipos', error);
    } finally {
      const workerPid = this.worker?.pid;
      this.worker = undefined;
      this.logger.log(JSON.stringify({
        event: 'scheduler_complete', scheduler: 'advance_reminders', workerPid,
        durationMs: Date.now() - started, before, runtime: this.db.getRuntimeMemoryDiagnostics(),
      }));
    }
  }

  onModuleDestroy() {
    this.worker?.kill('SIGTERM');
  }
}
