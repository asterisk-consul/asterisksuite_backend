import { Module } from '@nestjs/common';
import { EmployeesController } from './employees.controller';
import { EmployeesService } from './employees.service';
import { NotificationsModule } from '@/modules/notifications/notifications.module';
import { AccessControlModule } from '@/access-control/access-control.module';

@Module({
  imports: [NotificationsModule, AccessControlModule],
  controllers: [EmployeesController],
  providers: [EmployeesService],
  exports: [EmployeesService],
})
export class EmployeesModule {}
