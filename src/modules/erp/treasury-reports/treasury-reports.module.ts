import { Module } from '@nestjs/common';
import { PrismaModule } from '@/prisma/prisma.module';
import { TreasuryReportsController } from './treasury-reports.controller';
import { TreasuryReportsService } from './treasury-reports.service';
import { CurrenciesModule } from '../currencies/currencies.module';
import { AccessControlModule } from '@/access-control/access-control.module';
import { TreasuryPendingController } from './treasury-pending.controller';
import { TreasuryPendingService } from './treasury-pending.service';

@Module({
  imports: [PrismaModule, CurrenciesModule, AccessControlModule],
  controllers: [TreasuryReportsController, TreasuryPendingController],
  providers: [TreasuryReportsService, TreasuryPendingService],
})
export class TreasuryReportsModule {}
