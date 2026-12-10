import { Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { PartnersService } from './partners.service';
import { CreatePartnerDto } from './dto/create-partner.dto';
import { UpdatePartnerDto } from './dto/update-partner.dto';
import { LinkUserDto } from './dto/link-user.dto';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';

@UseGuards(JwtAuthGuard)
@Controller('erp/partners')
export class PartnersController {
  constructor(
    private readonly partnersService: PartnersService,
    private readonly permissionContexts: PermissionContextBuilder,
    private readonly platformModules: PlatformModulesService,
  ) {}

  private async assertCreditorRoleAccess(req: any) {
    const companyId = getCurrentCompanyId();
    const module = companyId ? await this.platformModules.getModule(companyId, 'CREDITORS') : null;
    if (!module || module.state !== 'ENABLED') {
      throw new ForbiddenException('El módulo Acreedores no está habilitado para esta empresa.');
    }
    if (req.companyUserRole !== 'OWNER' && !(await this.permissionContexts.build(req.user.id)).can('creditors.create')) {
      throw new ForbiddenException('No tenés permiso para asociar acreedores.');
    }
  }

  @RequirePermissions('partners.create')
  @Post()
  async create(@Body() dto: CreatePartnerDto, @CurrentUser() user: AuthUser, @Req() req: any) {
    if (dto.creditor_enabled) await this.assertCreditorRoleAccess(req);
    return this.partnersService.create(dto, user.id);
  }

  @RequirePermissions('partners.read')
  @Get()
  findAll() {
    return this.partnersService.findAll();
  }

  // Sin permiso de listado: devuelve únicamente el socio vinculado al usuario autenticado.
  @Get('me')
  findMe(@CurrentUser() user: AuthUser) {
    return this.partnersService.findByUserId(user.id);
  }

  @RequirePermissions('partners.read')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.partnersService.findOne(id);
  }

  @RequirePermissions('partners.update')
  @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: UpdatePartnerDto, @CurrentUser() user: AuthUser, @Req() req: any) {
    if (dto.creditor_enabled !== undefined) await this.assertCreditorRoleAccess(req);
    return this.partnersService.update(id, dto, user.id);
  }

  @RequirePermissions('partners.update')
  @Patch(':id/link-user')
  linkUser(@Param('id') id: string, @Body() dto: LinkUserDto) {
    return this.partnersService.linkUser(id, dto.user_id);
  }

  @RequirePermissions('partners.update')
  @Patch(':id/unlink-user')
  unlinkUser(@Param('id') id: string) {
    return this.partnersService.unlinkUser(id);
  }

  @RequirePermissions('partners.delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.partnersService.remove(id, user.id);
  }
}
