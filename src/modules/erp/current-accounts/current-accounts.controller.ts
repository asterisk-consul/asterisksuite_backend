import { Body, Controller, Delete, ForbiddenException, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { CurrentAccountsService } from './current-accounts.service';
import { CreateCurrentAccountEntryDto } from './dto/create-current-account-entry.dto';
import { CreateCurrentAccountWithholdingDto } from './dto/create-current-account-withholding.dto';

@UseGuards(JwtAuthGuard)
@Controller('erp/current-accounts')
export class CurrentAccountsController {
  constructor(private readonly currentAccountsService: CurrentAccountsService) {}

  @Post('entries')
  @RequirePermissions('treasury.current_accounts.create')
  addEntry(@Body() dto: CreateCurrentAccountEntryDto, @CurrentUser() user: AuthUser) {
    return this.currentAccountsService.addEntry(dto, user.id);
  }

  @Post('party/:partyId/withholdings')
  @RequirePermissions('treasury.current_accounts.create')
  registerWithholdings(
    @Param('partyId') partyId: string,
    @Body() dto: CreateCurrentAccountWithholdingDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.currentAccountsService.registerWithholdings(partyId, dto, user.id);
  }

  @Delete('party/:partyId/opening-balance')
  @RequirePermissions('treasury.current_accounts.create')
  deleteOpeningBalance(@Param('partyId') partyId: string, @CurrentUser() user: AuthUser) {
    return this.currentAccountsService.deleteOpeningBalance(partyId, user.id);
  }

  @Delete('party/:partyId/entries/:entryId')
  deleteManualAdjustment(
    @Param('partyId') partyId: string,
    @Param('entryId') entryId: string,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    const role = request['companyUserRole'] as string | undefined;
    if (role !== 'OWNER' && role !== 'ADMIN') {
      throw new ForbiddenException('Solo OWNER o ADMIN pueden eliminar ajustes manuales de cuenta corriente');
    }
    return this.currentAccountsService.deleteManualAdjustment(partyId, entryId, user.id);
  }

  @Get('party/:partyId')
  @RequirePermissions('treasury.current_accounts.read')
  findByParty(@Param('partyId') partyId: string) {
    return this.currentAccountsService.findByParty(partyId);
  }

  @Get('party/:partyId/entries')
  @RequirePermissions('treasury.current_accounts.read')
  getEntries(@Param('partyId') partyId: string) {
    return this.currentAccountsService.getEntries(partyId);
  }

  @Get('party/:partyId/statement')
  @RequirePermissions('treasury.current_accounts.read')
  getStatement(@Param('partyId') partyId: string) {
    return this.currentAccountsService.getStatement(partyId);
  }

  @Get('party/:partyId/balance')
  @RequirePermissions('treasury.current_accounts.read')
  getBalance(@Param('partyId') partyId: string) {
    return this.currentAccountsService.getBalance(partyId);
  }

  @Get('party/:partyId/statement-usd')
  @RequirePermissions('treasury.current_accounts.read')
  getUsdStatement(@Param('partyId', ParseUUIDPipe) partyId: string) {
    return this.currentAccountsService.getUsdStatement(partyId);
  }

  @Get('usd-balances')
  @RequirePermissions('treasury.current_accounts.read')
  getUsdBalances() {
    return this.currentAccountsService.getUsdBalances();
  }

  @Get('active')
  @RequirePermissions('treasury.current_accounts.read')
  findActive() {
    return this.currentAccountsService.findActive();
  }

  @Get()
  @RequirePermissions('treasury.current_accounts.read')
  findAll(
    @Query('party_type') partyType?: string,
    @Query('balance_filter') balanceFilter?: string,
  ) {
    return this.currentAccountsService.findAll({
      party_type: partyType,
      balance_filter: balanceFilter,
    });
  }
}
