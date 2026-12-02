import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { CashFlowModuleGuard } from './cash-flow-module.guard';
import { CashFlowService } from './cash-flow.service';

@Controller('erp/treasury/cash-flow')
@UseGuards(JwtAuthGuard, CashFlowModuleGuard)
export class CashFlowController {
  constructor(private readonly service: CashFlowService) {}

  @Get()
  @RequirePermissions('payments.read')
  get(@Query('from') from: string | undefined, @Query('to') to: string | undefined, @Req() request: any) {
    return this.service.get({ from, to, userId: request.tenantUserId ?? request.user?.id, companyRole: request.companyUserRole });
  }
}
