import { BadRequestException, Body, Controller, Get, Patch, Post, Query, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { AllowCompanyAdmins } from '@/access-control/decorators/allow-company-admins.decorator';
import { RequireAnyPermission, RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { PermissionsGuard } from '@/access-control/guards/permissions.guard';
import { ArcaSettingsService } from './arca-settings.service';

type ArcaCredentialFiles = {
  certificate?: Express.Multer.File[];
  private_key?: Express.Multer.File[];
};

function isProduction(environment?: string) {
  if (!environment || environment === 'HOMOLOGATION') return false;
  if (environment === 'PRODUCTION') return true;
  throw new BadRequestException('Ambiente de ARCA inválido.');
}

@UseGuards(JwtAuthGuard, PermissionsGuard)
@AllowCompanyAdmins()
@Controller('erp/arca/settings')
export class ArcaSettingsController {
  constructor(private readonly service: ArcaSettingsService) {}

  @Get()
  @RequireAnyPermission('arca.read', 'arca.connections.manage')
  getSettings(@CurrentUser() user: AuthUser, @Query('environment') environment?: string) {
    return this.service.getSettings(user.id, isProduction(environment));
  }

  @Post('credentials')
  @RequirePermissions('arca.connections.manage')
  @UseInterceptors(FileFieldsInterceptor(
    [
      { name: 'certificate', maxCount: 1 },
      { name: 'private_key', maxCount: 1 },
    ],
    // Busboy dispara los límites de partes y bytes al alcanzarlos.
    { limits: { files: 2, fileSize: 64 * 1024 + 1, fields: 1, fieldSize: 32, parts: 4 } },
  ))
  saveCredentials(
    @CurrentUser() user: AuthUser,
    @Body('issuer_cuit') issuerCuit: string,
    @UploadedFiles() files: ArcaCredentialFiles,
    @Query('environment') environment?: string,
  ) {
    return this.service.saveCredentials(
      user.id,
      issuerCuit,
      files?.certificate?.[0],
      files?.private_key?.[0],
      isProduction(environment),
    );
  }

  @Post('voucher-types')
  @RequirePermissions('arca.connections.manage')
  voucherTypes(@CurrentUser() user: AuthUser, @Query('environment') environment?: string) {
    return this.service.queryNumbering(user.id, isProduction(environment));
  }

  @Post('last-authorized')
  @RequirePermissions('arca.connections.manage')
  lastAuthorized(@CurrentUser() user: AuthUser, @Query('environment') environment?: string,
    @Body('voucher_type') type?: number, @Body('point_of_sale') point?: number) {
    if (!type || !point) throw new BadRequestException('Seleccioná el tipo de comprobante y el punto de venta.');
    return this.service.queryNumbering(user.id, isProduction(environment), { type, point });
  }

  @Post('veps/registered')
  @RequirePermissions('payments.read')
  @RequireAnyPermission('arca.read', 'arca.connections.manage')
  registeredVeps(@CurrentUser() user: AuthUser, @Body('numbers') numbers: string[]) {
    return this.service.registeredVeps(user.id, numbers);
  }

  @Post('test')
  @RequirePermissions('arca.connections.manage')
  testConnection(@CurrentUser() user: AuthUser, @Query('environment') environment?: string) {
    return this.service.testConnection(user.id, isProduction(environment));
  }

  @Post('production/request')
  @RequirePermissions('arca.connections.manage')
  generateRequest(@CurrentUser() user: AuthUser, @Body('cuit') cuit: string, @Body('alias') alias: string) {
    return this.service.generateRequest(user.id, cuit, alias, true);
  }

  @Post('homologation/request')
  @RequirePermissions('arca.connections.manage')
  generateHomologationRequest(@CurrentUser() user: AuthUser, @Body('cuit') cuit: string, @Body('alias') alias: string) {
    return this.service.generateRequest(user.id, cuit, alias, false);
  }

  @Post('simulate-test')
  @RequirePermissions('arca.connections.manage')
  simulateConnection(@CurrentUser() user: AuthUser) {
    return this.service.simulateConnection(user.id);
  }

  @Patch('point-of-sale')
  @RequirePermissions('arca.connections.manage')
  selectPointOfSale(@CurrentUser() user: AuthUser, @Body('point_of_sale') pointOfSale?: number | null, @Query('environment') environment?: string) {
    return this.service.selectPointOfSale(user.id, pointOfSale ?? null, isProduction(environment));
  }
}
