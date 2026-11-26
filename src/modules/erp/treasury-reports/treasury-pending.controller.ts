import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { RequireAnyPermission } from '@/access-control/decorators/require-permissions.decorator';
import { TreasuryPendingService } from './treasury-pending.service';

@Controller('erp/treasury/pending')
@UseGuards(JwtAuthGuard)
export class TreasuryPendingController {
  constructor(private readonly service: TreasuryPendingService, private readonly permissions: PermissionContextBuilder) {}

  @Get()
  @RequireAnyPermission('payments.read', 'cash_box_transfers.read')
  async findPending(@Req() req: Request, @CurrentUser() user: AuthUser) {
    const role = req['companyUserRole'] as string | undefined;
    const context = role === 'OWNER' ? null : await this.permissions.build(user.id);
    return this.service.findPending({
      payments: role === 'OWNER' || Boolean(context?.can('payments.read')),
      transfers: role === 'OWNER' || Boolean(context?.can('cash_box_transfers.read')),
      creatorId: role === 'USER' ? user.id : undefined,
    });
  }
}
