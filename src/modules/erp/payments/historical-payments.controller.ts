import { Body, Controller, ForbiddenException, Get, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { PaymentsService } from './payments.service';

@UseGuards(JwtAuthGuard)
@Controller('erp/payment-maintenance')
export class HistoricalPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  private authorize(request: any) {
    if (!['OWNER', 'ADMIN'].includes(request['companyUserRole'])) {
      throw new ForbiddenException('Solo OWNER o ADMIN puede regularizar comprobantes');
    }
  }

  @Get('historical-payments')
  preview(@Req() request: any, @Query('cursor', new ParseUUIDPipe({ optional: true })) cursor?: string) {
    this.authorize(request);
    return this.payments.previewHistoricalPayments(cursor);
  }

  @Post('historical-payments')
  repair(@Req() request: any, @Body('ids') ids: string[], @CurrentUser() user: AuthUser) {
    this.authorize(request);
    return this.payments.repairHistoricalPayments(ids, user.id);
  }
}
