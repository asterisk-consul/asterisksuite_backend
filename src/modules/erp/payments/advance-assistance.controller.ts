import { Body, Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { DocumentAccessService } from '@/access-control/services/document-access.service';
import { AdvanceAssistanceService } from './advance-assistance.service';
import { AdvanceFollowupDto, AdvanceReminderSettingsDto, ApplyDocumentAdvancesDto } from './dto/advance-assistance.dto';

class AdvanceContextQuery {
  @IsUUID() party_id!: string;
  @IsIn(['PAYMENT','COLLECTION']) type!: 'PAYMENT' | 'COLLECTION';
  @IsOptional() @IsUUID() document_id?: string;
  @IsOptional() @IsIn(['true','false']) include_unassigned?: string;
}
@UseGuards(JwtAuthGuard)
@Controller('erp/advance-assistance')
export class AdvanceAssistanceController {
  constructor(private readonly service: AdvanceAssistanceService, private readonly access: DocumentAccessService,
    private readonly permissions: PermissionContextBuilder) {}

  @Get('context') @RequirePermissions('payments.read')
  async context(@Query() query: AdvanceContextQuery, @CurrentUser() user: AuthUser, @Req() req: Request) {
    const scope = query.type === 'COLLECTION' ? 'sales' : 'purchases';
    const role = req['companyUserRole'] as string | undefined;
    if (query.document_id) await this.access.assertDocument(user.id, role, scope, query.document_id, 'read');
    const categories = await this.access.allowedCategories(user.id, role, scope, 'read');
    return this.service.context(query.party_id, query.type, query.document_id, categories, query.include_unassigned === 'true');
  }

  @Patch('payments/:id/followup') @RequirePermissions('payments.update')
  followup(@Param('id',new ParseUUIDPipe()) id: string, @Body() dto: AdvanceFollowupDto, @CurrentUser() user: AuthUser) {
    return this.service.followup(id, dto, user.id);
  }

  @Post('documents/:id/confirm') @RequirePermissions('payments.read','payments.update')
  async confirm(@Param('id',new ParseUUIDPipe()) id: string, @Body() dto: ApplyDocumentAdvancesDto,
    @CurrentUser() user: AuthUser, @Req() req: Request) {
    const role = req['companyUserRole'] as string | undefined;
    await this.access.assertAnyDocument(user.id, role, id, 'confirm');
    const prices = ['OWNER','ADMIN'].includes(role ?? '') || (await this.permissions.build(user.id)).can('product-prices.update');
    return this.service.documentAction(id, dto.advances, user.id, true, prices);
  }

  @Post('documents/:id/apply') @RequirePermissions('payments.read','payments.update')
  async apply(@Param('id',new ParseUUIDPipe()) id: string, @Body() dto: ApplyDocumentAdvancesDto,
    @CurrentUser() user: AuthUser, @Req() req: Request) {
    await this.access.assertAnyDocument(user.id, req['companyUserRole'] as string | undefined, id, 'read');
    return this.service.documentAction(id, dto.advances, user.id, false);
  }

  @Get('settings') @RequirePermissions('payments.read')
  settings() { return this.service.settings(); }

  @Patch('settings') @RequirePermissions('payments.update')
  updateSettings(@Body() dto: AdvanceReminderSettingsDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    if (!['OWNER','ADMIN'].includes(req['companyUserRole'] as string)) throw new ForbiddenException('Solo administradores pueden configurar los recordatorios de la empresa');
    return this.service.updateSettings(dto, user.id);
  }
}
