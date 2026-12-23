import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { AllowCompanyAdmins } from '@/access-control/decorators/allow-company-admins.decorator';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { PermissionsGuard } from '@/access-control/guards/permissions.guard';
import { ArcaInvoiceService } from './arca-invoice.service';

@UseGuards(JwtAuthGuard, PermissionsGuard)
@AllowCompanyAdmins()
@Controller('erp/arca/homologation')
export class ArcaInvoiceController {
  constructor(private readonly service: ArcaInvoiceService) {}

  @Patch('invoices')
  @RequirePermissions('arca.connections.manage')
  enable(@CurrentUser() user: AuthUser, @Body('enabled') enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new BadRequestException('Indicá si querés habilitar las pruebas.');
    return this.service.enable(user.id, enabled);
  }

  @Get('invoices/:id')
  @RequirePermissions('sales.read', 'arca.invoices.authorize')
  preview(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.preview(user.id, id);
  }

  @Post('invoices/:id')
  @RequirePermissions('sales.read', 'arca.invoices.authorize')
  authorize(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string,
    @Body('hash') hash: string, @Body('action') action: string) {
    if (action !== 'submit' && action !== 'consult') throw new BadRequestException('Acción de homologación inválida.');
    return this.service.authorize(user.id, id, hash, action);
  }
}
