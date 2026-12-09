import { Body, Controller, Get, Param, ParseUUIDPipe, Put, Query, Req, UseGuards } from '@nestjs/common';
import { IsBoolean, Matches, ValidateIf } from 'class-validator';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { AllowCompanyAdmins } from '@/access-control/decorators/allow-company-admins.decorator';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { CashFlowModuleGuard } from './cash-flow-module.guard';
import { CashFlowService } from './cash-flow.service';
import { CashFlowCommitmentsService } from './cash-flow-commitments.service';

class SaveCommitmentDto {
  @ValidateIf((_body, value) => value !== null)
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date!: string | null;

  @IsBoolean()
  remind!: boolean;
}

@Controller('erp/treasury/cash-flow')
@UseGuards(JwtAuthGuard, CashFlowModuleGuard)
@AllowCompanyAdmins()
export class CashFlowController {
  constructor(
    private readonly service: CashFlowService,
    private readonly commitments: CashFlowCommitmentsService,
  ) {}

  @Get()
  @RequirePermissions('payments.read')
  get(@Query('from') from: string | undefined, @Query('to') to: string | undefined, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.get({ from, to, userId: request.tenantUserId ?? user.id, companyRole: request.companyUserRole });
  }

  @Get('commitment-alerts')
  @RequirePermissions('payments.read')
  getAlerts(@CurrentUser() user: AuthUser, @Req() request: any) {
    return this.commitments.getAlerts({ userId: user.id, companyRole: request.companyUserRole });
  }

  @Get('documents/:id/commitment')
  @RequirePermissions('payments.read')
  getCommitment(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.commitments.get(id, { userId: user.id, companyRole: request.companyUserRole });
  }

  @Put('documents/:id/commitment')
  @RequirePermissions('payments.read', 'payments.update')
  saveCommitment(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveCommitmentDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.commitments.save(id, { userId: user.id, companyRole: request.companyUserRole }, dto.date, dto.remind);
  }
}
