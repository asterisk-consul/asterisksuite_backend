import { Module } from '@nestjs/common';
import { AuthModule } from '@/auth/auth.module';
import { AccessControlModule } from '@/access-control/access-control.module';
import { PrismaModule } from '@/prisma/prisma.module';
import { DocumentsSalesModule } from '@/modules/erp/documents-sales/documents_sales.module';
import { DocumentsPurchasesModule } from '@/modules/erp/documents-purchases/documents_purchases.module';
import { TasksModule } from '@/modules/erp/tasks/tasks.module';
import { FilesModule } from '@/modules/logistica/media/files/files.module';
import { BusinessPartiesModule } from '@/modules/master-data/business-parties/business-parties.module';
import { PartyContactsModule } from '@/modules/master-data/contacts/contacts.module';
import { LocationsModule } from '@/modules/master-data/locations/locations.module';
import { BankAccountsModule } from '@/modules/erp/bank-accounts/bank-accounts.module';
import { CashBoxesModule } from '@/modules/logistica/cash-boxes/cash-boxes.module';
import { CashBoxMovementsModule } from '@/modules/logistica/cash-box-movements/cash-box-movements.module';
import { ProductsModule } from '@/modules/master-data/products/products.module';
import { EngineeringModule } from '@/modules/master-data/products/engineering/engineering.module';
import { PaymentsModule } from '@/modules/erp/payments/payments.module';
import { HrModule } from '@/modules/erp/hr/hr.module';
import { CurrentAccountsModule } from '@/modules/erp/current-accounts/current-accounts.module';
import { InternationalOperationsModule } from '@/modules/international-operations/international-operations.module';
import { StockModule } from '@/modules/logistica/warehouse/stock/stock.module';
import { PriceListsModule } from '@/modules/erp/pricing/price-lists/price-lists.module';
import { ListPricesModule } from '@/modules/erp/pricing/list-prices/list-prices.module';
import { ChecksModule } from '@/modules/erp/checks/checks.module';
import { WarehousesModule } from '@/modules/logistica/warehouse/warehouses/warehouses.module';
import { PalletsModule } from '@/modules/logistica/warehouse/pallets/pallets.module';
import { ReplenishmentModule } from '@/modules/logistica/warehouse/replenishment/replenishment.module';
import { PickingModule } from '@/modules/logistica/warehouse/picking/picking.module';
import { CreditorsModule } from '@/modules/erp/creditors/creditors.module';
import { FinancialInvestmentsModule } from '@/modules/erp/financial-investments/financial-investments.module';
import { DocumentsTypesErpModule } from '@/modules/erp/document_types/documents-types.module';
import { DocumentSequencesModule } from '@/modules/erp/document-sequences/document-sequences.module';
import { McpController } from './mcp.controller';
import { McpOAuthProvider } from './mcp-oauth.provider';
import { McpToolsService } from './mcp-tools.service';

@Module({
  imports: [AuthModule, AccessControlModule, PrismaModule, DocumentsPurchasesModule, DocumentsSalesModule, TasksModule, FilesModule, BusinessPartiesModule, PartyContactsModule, LocationsModule, ProductsModule, EngineeringModule, BankAccountsModule, CashBoxesModule, CashBoxMovementsModule, PaymentsModule, HrModule, CurrentAccountsModule, InternationalOperationsModule, StockModule, PriceListsModule, ListPricesModule, ChecksModule, WarehousesModule, PalletsModule, ReplenishmentModule, PickingModule, CreditorsModule, FinancialInvestmentsModule, DocumentsTypesErpModule, DocumentSequencesModule],
  controllers: [McpController],
  providers: [McpOAuthProvider, McpToolsService],
  exports: [McpOAuthProvider],
})
export class McpModule {}
