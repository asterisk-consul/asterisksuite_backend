import { Module } from '@nestjs/common';
import { PartnersController } from './partners.controller';
import { PartnersService } from './partners.service';
import { NotificationsModule } from '@/modules/notifications/notifications.module';
import { AccessControlModule } from '@/access-control/access-control.module';

@Module({
  imports: [NotificationsModule, AccessControlModule],
  controllers: [PartnersController],
  providers: [PartnersService],
  exports: [PartnersService],
})
export class PartnersModule {}
