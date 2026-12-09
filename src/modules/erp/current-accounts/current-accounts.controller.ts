import { Body, Controller, Delete, ForbiddenException, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { CurrentAccountsService } from './current-accounts.service';
import { CreateCurrentAccountEntryDto } from './dto/create-current-account-entry.dto';
import { CreateCurrentAccountWithholdingDto } from './dto/create-current-account-withholding.dto';
import { DocumentAccessService } from '@/access-control/services/document-access.service';
import { CloseSmallDocumentBalanceDto } from './dto/close-small-document-balance.dto';
import { CorrectBalanceWithDocumentsDto } from './dto/correct-balance-with-documents.dto';
import { UpsertSmallBalanceLimitDto } from './dto/upsert-small-balance-limit.dto';
import { ApplyExistingWithholdingsDto } from './dto/apply-existing-withholdings.dto';

@UseGuards(JwtAuthGuard)
@Controller('erp/current-accounts')
export class CurrentAccountsController {
  constructor(private readonly currentAccountsService: CurrentAccountsService, private readonly documentAccess: DocumentAccessService) {}

  private async adjustmentDocumentAccess(userId: string, role?: string) {
    const [sales, purchases, orderAmounts] = await Promise.all([
      this.documentAccess.allowedCategories(userId, role, 'sales', 'read'),
      this.documentAccess.allowedCategories(userId, role, 'purchases', 'read'),
      this.documentAccess.canViewOrderAmounts(userId, role),
    ]);
    return { sales, purchases, orderAmounts };
  }

  @Get('small-balance-limits')
  @RequirePermissions('treasury.current_accounts.read')
  getSmallBalanceLimits() {
    return this.currentAccountsService.getSmallBalanceLimits();
  }

  @Patch('small-balance-limits/:currencyCode')
  @RequirePermissions('payments.update')
  upsertSmallBalanceLimit(
    @Param('currencyCode') currencyCode: string,
    @Body() dto: UpsertSmallBalanceLimitDto,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    const role = request['companyUserRole'] as string | undefined;
    if (role !== 'OWNER' && role !== 'ADMIN') throw new ForbiddenException('Solo OWNER o ADMIN pueden configurar el cierre de saldos menores');
    return this.currentAccountsService.upsertSmallBalanceLimit(currencyCode, dto, user.id);
  }

  @Get('party/:partyId/small-balance-candidates')
  @RequirePermissions('treasury.current_accounts.read', 'payments.read')
  async getSmallBalanceCandidates(
    @Param('partyId', ParseUUIDPipe) partyId: string,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    const role = request['companyUserRole'] as string | undefined;
    return this.currentAccountsService.getSmallBalanceCandidates(partyId, await this.adjustmentDocumentAccess(user.id, role));
  }

  @Post('party/:partyId/close-small-document-balance')
  @RequirePermissions('treasury.current_accounts.create', 'payments.update')
  async closeSmallDocumentBalance(
    @Param('partyId', ParseUUIDPipe) partyId: string,
    @Body() dto: CloseSmallDocumentBalanceDto,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    const role = request['companyUserRole'] as string | undefined;
    await this.documentAccess.assertAnyDocument(user.id, role, dto.document_id, 'read');
    return this.currentAccountsService.closeSmallDocumentBalance(partyId, dto, await this.adjustmentDocumentAccess(user.id, role), user.id);
  }

  @Post('party/:partyId/balance-correction-with-documents')
  @RequirePermissions('treasury.current_accounts.create', 'payments.update')
  async correctBalanceWithDocuments(
    @Param('partyId', ParseUUIDPipe) partyId: string,
    @Body() dto: CorrectBalanceWithDocumentsDto,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    const role = request['companyUserRole'] as string | undefined;
    const access = await this.adjustmentDocumentAccess(user.id, role);
    return this.currentAccountsService.correctBalanceWithDocuments(partyId, dto, access, user.id);
  }

  @Get('documents/:documentId/balance-adjustments')
  async listDocumentAdjustments(
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    const role = request['companyUserRole'] as string | undefined;
    await this.documentAccess.assertAnyDocument(user.id, role, documentId, 'read');
    const orderAmounts = await this.documentAccess.canViewOrderAmounts(user.id, role);
    return this.currentAccountsService.listDocumentAdjustments(documentId, orderAmounts);
  }

  @Delete('documents/:documentId/balance-adjustments/:adjustmentId')
  async reverseDocumentOnlyAdjustment(
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Param('adjustmentId', ParseUUIDPipe) adjustmentId: string,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    const role = request['companyUserRole'] as string | undefined;
    if (role !== 'OWNER' && role !== 'ADMIN') throw new ForbiddenException('Solo OWNER o ADMIN pueden revertir ajustes de comprobantes');
    await this.documentAccess.assertAnyDocument(user.id, role, documentId, 'read');
    return this.currentAccountsService.reverseDocumentOnlyAdjustment(documentId, adjustmentId, user.id);
  }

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

  @Get('party/:partyId/unallocated-withholdings')
  @RequirePermissions('treasury.current_accounts.read')
  getUnallocatedWithholdings(@Param('partyId', ParseUUIDPipe) partyId: string) {
    return this.currentAccountsService.getUnallocatedWithholdings(partyId);
  }

  @Post('party/:partyId/apply-existing-withholdings')
  @RequirePermissions('treasury.current_accounts.create')
  async applyExistingWithholdings(
    @Param('partyId', ParseUUIDPipe) partyId: string,
    @Body() dto: ApplyExistingWithholdingsDto,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    const role = request['companyUserRole'] as string | undefined;
    await this.documentAccess.assertAnyDocument(user.id, role, dto.document_id, 'read');
    return this.currentAccountsService.applyExistingWithholdings(partyId, dto, user.id);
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
