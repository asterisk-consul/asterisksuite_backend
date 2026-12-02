import { Module } from '@nestjs/common';
import { PrismaModule } from '@/prisma/prisma.module';
import { PlatformModulesModule } from '@/modules/core/platform-modules/platform-modules.module';
import { CashFlowController } from './cash-flow.controller';
import { CashFlowModuleGuard } from './cash-flow-module.guard';
import { CashFlowService } from './cash-flow.service';

@Module({
  imports: [PrismaModule, PlatformModulesModule],
  controllers: [CashFlowController],
  providers: [CashFlowService, CashFlowModuleGuard],
})
export class CashFlowModule {}
