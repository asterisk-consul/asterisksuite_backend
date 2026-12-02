import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { AllowCompanyAdmins } from '@/access-control/decorators/allow-company-admins.decorator';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import type { Request } from 'express';
import { BankAccountTransferDto } from './dto/bank-account-transfer.dto';
import { BankAccountsService } from './bank-accounts.service';
import { CreateBankAccountDto } from './dto/create-bank-account.dto';
import { UpdateBankAccountDto } from './dto/update-bank-account.dto';
import { BankAccountAccessGuard } from '@/common/guards/bank-account-access.guard';
import { DeleteBankAccountDto } from './dto/delete-bank-account.dto';
import { CreateBankMovementDto } from './dto/create-bank-movement.dto';
import { ImportBankStatementDto } from './dto/import-bank-statement.dto';
import { CreateBankChargeRuleDto, SuggestedBankChargesQueryDto, UpdateBankChargeRuleDto } from './dto/bank-charge-rule.dto';

@UseGuards(JwtAuthGuard)
@Controller('erp/bank-accounts')
export class BankAccountsController {
  constructor(private readonly bankAccountsService: BankAccountsService) {}

  @Post()
  @RequirePermissions('bank_accounts.create')
  create(@Body() dto: CreateBankAccountDto, @CurrentUser() user: AuthUser) {
    return this.bankAccountsService.create(dto, user.id);
  }

  @Get()
  @RequirePermissions('bank_accounts.read')
  findAll(@Req() req: Request, @CurrentUser() user: AuthUser) {
    const companyRole = req['companyUserRole'] as string | undefined;
    return this.bankAccountsService.findAll(
      companyRole === 'USER' ? user.id : undefined
    );
  }

  @Get(':id')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.read')
  findOne(@Param('id') id: string) {
    return this.bankAccountsService.findOne(id);
  }

  @Patch(':id')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.update')
  update(@Param('id') id: string, @Body() dto: UpdateBankAccountDto, @CurrentUser() user: AuthUser) {
    return this.bankAccountsService.update(id, dto, user.id);
  }

  @Delete(':id')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.delete')
  remove(@Param('id') id: string, @Body() dto: DeleteBankAccountDto, @CurrentUser() user: AuthUser) {
    return this.bankAccountsService.remove(id, dto, user.id);
  }

  @Get(':id/movements')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.read')
  getMovements(@Param('id') id: string) {
    return this.bankAccountsService.getMovements(id);
  }

  @Get(':id/movements/:movementId/details')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.read')
  getMovementDetails(@Param('id') id: string, @Param('movementId') movementId: string) {
    return this.bankAccountsService.getMovementDetails(id, movementId);
  }

  @Post(':id/movements')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_movements.create')
  createMovement(
    @Param('id') id: string,
    @Body() dto: CreateBankMovementDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.bankAccountsService.createMovement(id, dto, user.id);
  }

  @Post(':id/movements/import')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_movements.create')
  importStatementMovements(
    @Param('id') id: string,
    @Body() dto: ImportBankStatementDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.bankAccountsService.importStatementMovements(id, dto, user.id);
  }

  @Post(':id/transfers')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_movements.create')
  transfer(
    @Param('id') id: string,
    @Body() dto: BankAccountTransferDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.bankAccountsService.transfer(id, dto, user.id, req['companyUserRole'] as string | undefined);
  }

  @Post(':id/movements/:movementId/cancel')
  @UseGuards(BankAccountAccessGuard)
  @AllowCompanyAdmins()
  @RequirePermissions('bank_movements.cancel')
  cancelMovement(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('movementId', ParseUUIDPipe) movementId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.bankAccountsService.cancelMovement(id, movementId, user.id);
  }

  @Get(':id/charge-rules')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.read')
  getChargeRules(@Param('id') id: string) {
    return this.bankAccountsService.getChargeRules(id);
  }

  @Get(':id/suggested-charges')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.read')
  getSuggestedCharges(@Param('id') id: string, @Query() query: SuggestedBankChargesQueryDto) {
    return this.bankAccountsService.getSuggestedCharges(id, query);
  }

  @Post(':id/charge-rules')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.update')
  createChargeRule(@Param('id') id: string, @Body() dto: CreateBankChargeRuleDto, @CurrentUser() user: AuthUser) {
    return this.bankAccountsService.createChargeRule(id, dto, user.id);
  }

  @Patch(':id/charge-rules/:ruleId')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.update')
  updateChargeRule(@Param('id') id: string, @Param('ruleId') ruleId: string, @Body() dto: UpdateBankChargeRuleDto, @CurrentUser() user: AuthUser) {
    return this.bankAccountsService.updateChargeRule(id, ruleId, dto, user.id);
  }

  @Delete(':id/charge-rules/:ruleId')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.update')
  removeChargeRule(@Param('id') id: string, @Param('ruleId') ruleId: string, @CurrentUser() user: AuthUser) {
    return this.bankAccountsService.removeChargeRule(id, ruleId, user.id);
  }

  // ═══════════════════════════════════════════
  // USER ROLES
  // ═══════════════════════════════════════════

  @Get(':id/user-roles')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.read')
  getUserRoles(@Param('id') id: string) {
    return this.bankAccountsService.getUserRoles(id);
  }

  @Post(':id/user-roles')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.update')
  addUserRole(
    @Param('id') id: string,
    @Body() body: { user_id: string; role: string },
  ) {
    return this.bankAccountsService.addUserRole(id, body.user_id, body.role);
  }

  @Delete(':id/user-roles/:userId')
  @UseGuards(BankAccountAccessGuard)
  @RequirePermissions('bank_accounts.update')
  removeUserRole(@Param('id') id: string, @Param('userId') userId: string) {
    return this.bankAccountsService.removeUserRole(id, userId);
  }
}
