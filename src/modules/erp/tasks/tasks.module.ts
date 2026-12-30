import { Module } from '@nestjs/common';
import { AccessControlModule } from '@/access-control/access-control.module';
import { PrismaModule } from '@/prisma/prisma.module';
import { FilesModule } from '@/modules/logistica/media/files/files.module';
import { NotificationsModule } from '@/modules/notifications/notifications.module';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';
import { TaskTimerScheduler } from './task-timer.scheduler';
import { TaskErpLinksService } from './task-erp-links.service';
import { TaskRecurrenceService } from './task-recurrence.service';
import { TaskRecurrenceScheduler } from './task-recurrence.scheduler';
import { TaskBoardAccessGuard } from './task-board-access.guard';

@Module({
  imports: [AccessControlModule, PrismaModule, FilesModule, NotificationsModule],
  controllers: [TasksController],
  providers: [TasksService, TaskBoardAccessGuard, TaskTimerScheduler, TaskErpLinksService, TaskRecurrenceService, TaskRecurrenceScheduler],
  exports: [TasksService, TaskRecurrenceService, TaskErpLinksService],
})
export class TasksModule {}
