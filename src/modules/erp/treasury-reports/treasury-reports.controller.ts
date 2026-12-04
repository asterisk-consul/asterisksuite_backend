import { Body, Controller, Get, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import type { Request } from 'express';
import { TreasuryReportsService } from './treasury-reports.service';
import { AssignExpenseAccountsDto } from './dto/assign-expense-accounts.dto';

@UseGuards(JwtAuthGuard)
@Controller('erp/treasury')
export class TreasuryReportsController {
  constructor(private readonly reportsService: TreasuryReportsService) {}

  @Get('dashboard')
  @RequirePermissions('treasury.reports.read')
  dashboard(
    @Query('checks_days') checksDays: string | undefined,
    @Req() req: Request,
    @CurrentUser() user: AuthUser,
  ) {
    const companyRole = req['companyUserRole'] as string | undefined;
    const parsedChecksDays = Number(checksDays);
    const safeChecksDays = Number.isFinite(parsedChecksDays)
      ? Math.min(365, Math.max(1, Math.trunc(parsedChecksDays)))
      : undefined;
    return this.reportsService.dashboard(
      safeChecksDays,
      user.id,
      companyRole,
    );
  }

  @Get('movements')
  @RequirePermissions('treasury.reports.read')
  movements(
    @Query('type') type?: string,
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
    @Query('limit') limit?: string,
  ) {
    return this.reportsService.movements({
      type,
      date_from: dateFrom,
      date_to: dateTo,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Get('libro-iva')
  async libroIva(
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
  ) {
    return this.reportsService.libroIva(dateFrom, dateTo);
  }

  @Get('regulatory-payments')
  async regulatoryPayments(
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
  ) {
    return this.reportsService.regulatoryPayments(dateFrom, dateTo);
  }

  @Get('utility-payments')
  async utilityPayments(
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
  ) {
    return this.reportsService.utilityPayments(dateFrom, dateTo);
  }

  @Get('expenses-by-account')
  @RequirePermissions('treasury.reports.read')
  expensesByAccount(
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
    @Query('account_id') accountId?: string,
    @Query('type') type?: string,
  ) {
    return this.reportsService.expensesByAccount({
      date_from: dateFrom,
      date_to: dateTo,
      account_id: accountId,
      type,
    });
  }

  @Get('expenses-by-account/consolidated/companies')
  @RequirePermissions('treasury.reports.read')
  expenseCompanies(@CurrentUser() user: AuthUser) {
    return this.reportsService.listExpenseCompanies(user.id);
  }

  @Get('expenses-by-account/consolidated')
  @RequirePermissions('treasury.reports.read')
  consolidatedExpensesByAccount(
    @Query('date_from') dateFrom: string | undefined,
    @Query('date_to') dateTo: string | undefined,
    @Query('account_id') accountId: string | undefined,
    @Query('type') type: string | undefined,
    @Query('company_ids') companyIds: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.reportsService.consolidatedExpensesByAccount(
      {
        date_from: dateFrom,
        date_to: dateTo,
        account_id: accountId,
        type,
        company_ids: this.parseCompanyIds(companyIds),
      },
      user.id,
    );
  }

  @Get('expenses-by-account/consolidated/export')
  @RequirePermissions('treasury.reports.read')
  async exportConsolidatedExpensesByAccount(
    @Query('format') format: string | undefined,
    @Query('date_from') dateFrom: string | undefined,
    @Query('date_to') dateTo: string | undefined,
    @Query('account_id') accountId: string | undefined,
    @Query('type') type: string | undefined,
    @Query('company_ids') companyIds: string | undefined,
    @CurrentUser() user: AuthUser,
    @Res() response: Response,
  ) {
    const file = await this.reportsService.exportConsolidatedExpensesByAccount(
      {
        date_from: dateFrom,
        date_to: dateTo,
        account_id: accountId,
        type,
        company_ids: this.parseCompanyIds(companyIds),
      },
      user.id,
      format === 'xlsx' ? 'xlsx' : 'pdf',
    );
    response.set({
      'Content-Type': file.contentType,
      'Content-Disposition': `attachment; filename="${file.filename}"`,
      'Cache-Control': 'no-store',
    });
    response.send(file.buffer);
  }

  @Get('expenses-by-account/accounts')
  @RequirePermissions('treasury.reports.read')
  expenseAccountCatalog(
    @Query('company_ids') companyIds: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.reportsService.listAssignmentAccounts(
      this.parseCompanyIds(companyIds),
      user.id,
    );
  }

  @Post('expenses-by-account/assign')
  @RequirePermissions('payments.update')
  assignExpenseAccounts(
    @Body() dto: AssignExpenseAccountsDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.reportsService.assignExpenseAccounts(dto.items, user.id);
  }

  private parseCompanyIds(value?: string): string[] | undefined {
    if (!value) return undefined;
    const ids = value.split(',').map((id) => id.trim()).filter(Boolean);
    return ids.length ? ids : undefined;
  }

  @Get('bank-expenses')
  @RequirePermissions('bank_expenses.read')
  bankExpenses(
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
    @Query('account_id') accountId?: string,
    @Query('currency_code') currencyCode?: string,
    @Query('concept_id') conceptId?: string,
    @Query('concept_type') conceptType?: string,
    @Query('nature') nature?: string,
    @Query('source') source?: string,
  ) {
    return this.reportsService.bankExpenses({
      date_from: dateFrom,
      date_to: dateTo,
      account_id: accountId,
      currency_code: currencyCode,
      concept_id: conceptId,
      concept_type: conceptType,
      nature,
      source,
    });
  }
}
