import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { CurrenciesModule } from '../currencies/currencies.module';
import { CurrentAccountsModule } from '../current-accounts/current-accounts.module';
import { DocumentsSalesModule } from '../documents-sales/documents_sales.module';
import { AccessControlModule } from '@/access-control/access-control.module';
import { BankMovementsModule } from '../bank-movements/bank-movements.module';
import { CreditCardsModule } from '../credit-cards/credit-cards.module';
import { IntercompanyTreasuryModule } from '../intercompany-treasury/intercompany-treasury.module';
import { CashBoxesModule } from '@/modules/logistica/cash-boxes/cash-boxes.module';
import { CreditorAccessGuard } from '../creditors/creditor-access.guard';
import { DocumentsPurchasesModule } from '../documents-purchases/documents_purchases.module';
import { AdvanceAssistanceService } from './advance-assistance.service';
import { AdvanceAssistanceController } from './advance-assistance.controller';
import { AdvanceRemindersScheduler } from './advance-reminders.scheduler';
import { HistoricalPaymentsController } from './historical-payments.controller';

@Module({
  imports: [CurrenciesModule, CurrentAccountsModule, DocumentsSalesModule, DocumentsPurchasesModule, AccessControlModule, BankMovementsModule, CreditCardsModule, IntercompanyTreasuryModule, CashBoxesModule],
  controllers: [PaymentsController, AdvanceAssistanceController, HistoricalPaymentsController],
  providers: [PaymentsService, AdvanceAssistanceService, AdvanceRemindersScheduler, CreditorAccessGuard],
  exports: [PaymentsService, AdvanceAssistanceService],
})
export class PaymentsModule {}
