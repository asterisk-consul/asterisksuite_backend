import { Module } from '@nestjs/common';
import { PrismaModule } from '@/prisma/prisma.module';
import { BankMovementsModule } from '../bank-movements/bank-movements.module';
import { PlatformModulesModule } from '../../core/platform-modules/platform-modules.module';
import { FinancialInvestmentsController } from './financial-investments.controller';
import { FinancialInvestmentsModuleGuard } from './financial-investments-module.guard';
import { FinancialInvestmentsService } from './financial-investments.service';

@Module({ imports: [PrismaModule, BankMovementsModule, PlatformModulesModule], controllers: [FinancialInvestmentsController], providers: [FinancialInvestmentsService, FinancialInvestmentsModuleGuard], exports: [FinancialInvestmentsService] })
export class FinancialInvestmentsModule {}
