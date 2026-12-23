import { FiscalValidationService } from '@/common/services/fiscal-validation.service';
import { ArcaInvoiceService } from './arca-invoice.service';
import { ArcaInvoiceController } from './arca-invoice.controller';
import { Module } from '@nestjs/common';
import { AccessControlModule } from '@/access-control/access-control.module';
import { PlatformModulesModule } from '@/modules/core/platform-modules/platform-modules.module';
import { PrismaModule } from '@/prisma/prisma.module';
import { ArcaHomologationClient } from './arca-homologation.client';
import { ArcaSettingsController } from './arca-settings.controller';
import { ArcaSettingsService } from './arca-settings.service';

@Module({
  imports: [PrismaModule, PlatformModulesModule, AccessControlModule],
  controllers: [ArcaSettingsController, ArcaInvoiceController],
  providers: [FiscalValidationService, ArcaInvoiceService, ArcaHomologationClient, ArcaSettingsService],
})
export class ArcaModule {}
