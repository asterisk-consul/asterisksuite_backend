import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { PermissionsGuard } from '@/access-control/guards/permissions.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { CreditorsService } from './creditors.service';
import { ActivateLoanDto, CreateLoanDto, InterestDto, LoanPaymentDto, SimulationDto } from './creditor.dto';
import { CreditorAccessGuard } from './creditor-access.guard';

@Controller('erp/creditors')
@UseGuards(JwtAuthGuard, CreditorAccessGuard, PermissionsGuard)
export class CreditorsController {
  constructor(private service: CreditorsService) {}
  @Get('parties') @RequirePermissions('creditors.read') parties(@Query('search') search?: string) { return this.service.parties(search); }
  @Post('parties/:id') @RequirePermissions('creditors.create', 'business_parties.update') attach(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) { return this.service.attachParty(id, req.user.id); }
  @Post('simulate') @RequirePermissions('creditors.read') simulate(@Body() dto: SimulationDto) { return this.service.simulate(dto); }
  @Get('summary') @RequirePermissions('creditors.read') summary(@Query('party_id') partyId?: string, @Query('currency_view') currencyView?: string, @Query('hide_settled') hideSettled?: string) { return this.service.summary(partyId, currencyView, hideSettled !== 'false'); }
  @Get() @RequirePermissions('creditors.read')
  list(
    @Query('page') page?: string,
    @Query('search') search?: string,
    @Query('party_id') partyId?: string,
    @Query('hide_settled') hideSettled?: string,
    @Query('operation_type') operationType?: string,
  ) {
    return this.service.list(Math.max(1, Math.min(100000, Math.floor(Number(page) || 1))), search, partyId, hideSettled !== 'false', operationType);
  }
  @Post() @RequirePermissions('creditors.create') create(@Body() dto: CreateLoanDto, @Req() req: any) { return this.service.create(dto, req.user.id); }
  @Get(':id') @RequirePermissions('creditors.read') get(@Param('id', ParseUUIDPipe) id: string, @Query('currency_view') currencyView?: string) { return this.service.getView(id, currencyView); }
  @Post(':id/activate') @RequirePermissions('creditors.confirm') activate(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ActivateLoanDto, @Req() req: any) { return this.service.activate(id, req.user.id, dto); }
  @Post(':id/cancel') @RequirePermissions('creditors.cancel') cancel(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) { return this.service.cancel(id, req.user.id); }
  @Post(':id/interest/preview') @RequirePermissions('creditors.interest') preview(@Param('id', ParseUUIDPipe) id: string, @Body() dto: InterestDto, @Req() req: any) { return this.service.interest(id, dto, req.user.id, true); }
  @Post(':id/interest') @RequirePermissions('creditors.interest') interest(@Param('id', ParseUUIDPipe) id: string, @Body() dto: InterestDto, @Req() req: any) { return this.service.interest(id, dto, req.user.id); }
  @Post(':id/adjustments/preview') @RequirePermissions('creditors.interest') previewAdjustment(@Param('id', ParseUUIDPipe) id: string, @Body() dto: InterestDto, @Req() req: any) { return this.service.interest(id, { ...dto, adjustment_type: 'DEBT' }, req.user.id, true); }
  @Post(':id/adjustments') @RequirePermissions('creditors.interest') adjustment(@Param('id', ParseUUIDPipe) id: string, @Body() dto: InterestDto, @Req() req: any) { return this.service.interest(id, { ...dto, adjustment_type: 'DEBT' }, req.user.id); }
  @Post(':id/payments') @RequirePermissions('creditors.pay', 'payments.create') payment(@Param('id', ParseUUIDPipe) id: string, @Body() dto: LoanPaymentDto, @Req() req: any) { return this.service.createPayment(id, dto, req.user.id); }
}
