import { Module } from '@nestjs/common';
import { CurrentAccountsController } from './current-accounts.controller';
import { CurrentAccountsService } from './current-accounts.service';
import { CurrenciesModule } from '../currencies/currencies.module';
import { AccessControlModule } from '@/access-control/access-control.module';

@Module({
  imports: [CurrenciesModule, AccessControlModule],
  controllers: [CurrentAccountsController],
  providers: [CurrentAccountsService],
  exports: [CurrentAccountsService],
})
export class CurrentAccountsModule {}
