// erp.modules.ts

import { Module } from '@nestjs/common';

import { AccountsModule } from './accounts/accounts.module';
import { alarteModule } from './alerts/sales_alerts.module';
import { CurrenciesModule } from './currencies/currencies.module';
import { CurrencyRatesModule } from './currency-rates/currency-rates.module';
// import { DocumentsSalesModule } from './documents-purchases/documents_purchases.module';
import { DocumentsSalesModule } from './documents-sales/documents_sales.module';
import { SalesReportModule } from './documents-sales/sales-reports/sales_reports.module';
import { DocumentsTypesErpModule } from './document_types/documents-types.module';
import { DocumentSequencesModule } from './document-sequences/document-sequences.module';
import { BankConceptsModule } from './bank-concepts/bank-concepts.module';
import { CommercialAdjustmentConceptsModule } from './commercial-adjustment-concepts/commercial-adjustment-concepts.module';
import { BankMovementsModule } from './bank-movements/bank-movements.module';
import { PricingEngineModule } from './pricing/pricing-engine.module';
import { ExchangeModule } from './pricing/exchange/exchange.module';
import { ProductPricingModule } from './pricing/product-pricing/product-pricing.module';
import { VariantPricesModule } from './pricing/variant-prices/variant-prices.module';
import { PurchasesModule } from './purchase/purchases.module';
import { RatePriceModule } from './services/rate-price.module';
import { TaxesModule } from './taxes/taxes.module';
import { DocumentsPurchasesModule } from './documents-purchases/documents_purchases.module';
import { EmployeesModule } from './employees/employees.module';
import { PartnersModule } from './partners/partners.module';
import { AuditModule } from './audit/audit.module';
import { PaymentsModule } from './payments/payments.module';
import { BankAccountsModule } from './bank-accounts/bank-accounts.module';
import { CurrentAccountsModule } from './current-accounts/current-accounts.module';
import { PaymentReportsModule } from './payment-reports/payment-reports.module';
import { ChecksModule } from './checks/checks.module';
import { TreasuryReportsModule } from './treasury-reports/treasury-reports.module';
import { HrModule } from './hr/hr.module';
import { TaxEngineModule } from './tax-engine/tax-engine.module';
import { FiscalModule } from './fiscal/fiscal.module';
import { FiscalAuthorizationsModule } from './fiscal-authorizations/fiscal-authorizations.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { ProductSuppliersModule } from './pricing/product-suppliers/product-suppliers.module';
import { PriceListsModule } from './pricing/price-lists/price-lists.module';
import { ListPricesModule } from './pricing/list-prices/list-prices.module';
import { ManagementReportsModule } from './management-reports/management-reports.module';
import { FinancialInvestmentsModule } from './financial-investments/financial-investments.module';
import { WhatsAppReportsModule } from './whatsapp-reports/whatsapp-reports.module';
import { ArcaModule } from './arca/arca.module';
import { TasksModule } from './tasks/tasks.module';
import { CreditorsModule } from './creditors/creditors.module';
import { CashFlowModule } from './cash-flow/cash-flow.module';

@Module({
  imports: [
    CreditorsModule,
    CashFlowModule,
    AccountsModule,
    alarteModule,
    CurrenciesModule,
    CurrencyRatesModule,
    DocumentsSalesModule,
    SalesReportModule,
    DocumentsPurchasesModule,
    DocumentsTypesErpModule,
    DocumentSequencesModule,
    BankConceptsModule,
    CommercialAdjustmentConceptsModule,
    BankMovementsModule,
    PricingEngineModule,
    ExchangeModule,
    ProductPricingModule,
    VariantPricesModule,
    PurchasesModule,
    RatePriceModule,
    TaxesModule,
    EmployeesModule,
    PartnersModule,
    AuditModule,
    PaymentsModule,
    BankAccountsModule,
    CurrentAccountsModule,
    PaymentReportsModule,
    ChecksModule,
    TreasuryReportsModule,
    HrModule,
    TaxEngineModule,
    FiscalModule,
    FiscalAuthorizationsModule,
    DashboardModule,
    ProductSuppliersModule,
    PriceListsModule,
    ListPricesModule,
    ManagementReportsModule,
    FinancialInvestmentsModule,
    WhatsAppReportsModule,
    ArcaModule,
    TasksModule,
  ],
  exports: [
    CashFlowModule,
    AccountsModule,
    alarteModule,
    CurrenciesModule,
    CurrencyRatesModule,
    DocumentsSalesModule,
    SalesReportModule,
    DocumentsPurchasesModule,
    DocumentsTypesErpModule,
    DocumentSequencesModule,
    BankConceptsModule,
    CommercialAdjustmentConceptsModule,
    BankMovementsModule,
    PricingEngineModule,
    ExchangeModule,
    ProductPricingModule,
    VariantPricesModule,
    PurchasesModule,
    RatePriceModule,
    TaxesModule,
    EmployeesModule,
    PartnersModule,
    AuditModule,
    PaymentsModule,
    BankAccountsModule,
    CurrentAccountsModule,
    PaymentReportsModule,
    ChecksModule,
    TreasuryReportsModule,
    HrModule,
    TaxEngineModule,
    FiscalModule,
    FiscalAuthorizationsModule,
    DashboardModule,
    ProductSuppliersModule,
    PriceListsModule,
    ListPricesModule,
    ManagementReportsModule,
    FinancialInvestmentsModule,
    WhatsAppReportsModule,
    ArcaModule,
    TasksModule,
  ],
})
export class ErpModulesModule {}
