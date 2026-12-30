import { Module } from '@nestjs/common';
import { BusinessPartiesService } from './business-parties.service';
import { BusinessPartiesController } from './business-parties.controller';
import { PrismaModule } from '@/prisma/prisma.module';
import { AccessControlModule } from '@/access-control/access-control.module';

@Module({
  imports: [PrismaModule, AccessControlModule],
  controllers: [BusinessPartiesController],
  providers: [BusinessPartiesService],
  exports: [BusinessPartiesService],
})
export class BusinessPartiesModule {}
