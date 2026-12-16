import { SellerGroupsService } from './seller-groups.service';
import { SellerGroupsController } from './seller-groups.controller';
import { Module } from '@nestjs/common';
import { PrismaModule } from '@/prisma/prisma.module';
import { AccessControlModule } from '@/access-control/access-control.module';
import { ManagementReportsController } from './management-reports.controller';
import { ManagementReportsService } from './management-reports.service';
import { FinancialResultsReportService } from './financial-results-report.service';
import { SalesProductsReportService } from './sales-products-report.service';
import { SalesLedgerReportService } from './sales-ledger-report.service';

@Module({
  imports: [PrismaModule, AccessControlModule],
  controllers: [ManagementReportsController, SellerGroupsController],
  providers: [SellerGroupsService, ManagementReportsService, FinancialResultsReportService, SalesProductsReportService, SalesLedgerReportService],
  exports: [ManagementReportsService, FinancialResultsReportService, SalesProductsReportService, SalesLedgerReportService],
})
export class ManagementReportsModule {}
