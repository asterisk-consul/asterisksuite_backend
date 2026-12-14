import { PrismaService } from '@/prisma/prisma.service';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { AdvanceRemindersJob } from './advance-reminders.job';

async function main() {
  const db = new PrismaService();
  try {
    await new AdvanceRemindersJob(db, new PlatformModulesService(db)).run();
  } finally {
    await db.onModuleDestroy();
  }
}

main().catch(error => {
  console.error('[AdvanceRemindersWorker]', error);
  process.exitCode = 1;
});
