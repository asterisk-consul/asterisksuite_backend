import { Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { EmployeesService } from './employees.service';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';
import { LinkUserDto } from './dto/link-user.dto';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';

@UseGuards(JwtAuthGuard)
@Controller('erp/employees')
export class EmployeesController {
  constructor(
    private readonly employeesService: EmployeesService,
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

  @RequirePermissions('employees.create')
  @Post()
  async create(@Body() dto: CreateEmployeeDto, @CurrentUser() user: AuthUser, @Req() req: any) {
    if (dto.creditor_enabled) await this.assertCreditorRoleAccess(req);
    return this.employeesService.create(dto, user.id);
  }

  @RequirePermissions('employees.read')
  @Get()
  findAll() {
    return this.employeesService.findAll();
  }

  // Sin @RequirePermissions: endpoint self-scoped (solo retorna el empleado del usuario logueado).
  // Necesario para que cualquier vendedor vea "Mis ventas" sin requerir employees.read.
  @Get('me')
  findMe(@CurrentUser() user: AuthUser) {
    return this.employeesService.findByUserId(user.id);
  }

  @RequirePermissions('employees.read')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.employeesService.findOne(id);
  }

  @RequirePermissions('employees.update')
  @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: UpdateEmployeeDto, @CurrentUser() user: AuthUser, @Req() req: any) {
    if (dto.creditor_enabled !== undefined) await this.assertCreditorRoleAccess(req);
    return this.employeesService.update(id, dto, user.id);
  }

  @RequirePermissions('employees.update')
  @Patch(':id/link-user')
  linkUser(@Param('id') id: string, @Body() dto: LinkUserDto) {
    return this.employeesService.linkUser(id, dto.user_id);
  }

  @RequirePermissions('employees.update')
  @Patch(':id/unlink-user')
  unlinkUser(@Param('id') id: string) {
    return this.employeesService.unlinkUser(id);
  }

  @RequirePermissions('employees.delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.employeesService.remove(id, user.id);
  }
}
