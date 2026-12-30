import { Module } from '@nestjs/common';
import { AccessControlModule } from '@/access-control/access-control.module';
import { PaymentsModule } from '../payments/payments.module';
import { CreditorsController } from './creditors.controller';
import { CreditorsService } from './creditors.service';
import { CreditorAccessGuard } from './creditor-access.guard';

@Module({ imports: [AccessControlModule, PaymentsModule], controllers: [CreditorsController], providers: [CreditorsService, CreditorAccessGuard], exports: [CreditorsService] })
export class CreditorsModule {}
