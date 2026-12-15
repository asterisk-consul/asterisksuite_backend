jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));

import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '@/access-control/guards/permissions.guard';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { requestContext } from '@/common/context/request-context';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { PrismaService } from '@/prisma/prisma.service';
import { ArcaHomologationClient } from './arca-homologation.client';
import { ArcaSettingsController } from './arca-settings.controller';
import { ArcaSettingsService } from './arca-settings.service';

describe('Permisos de ARCA', () => {
  function checkPermission(
    handler: keyof ArcaSettingsController,
    permissions: string[],
    companyUserRole = 'USER',
  ) {
    const request = { user: { id: 'user' }, companyUserRole };
    const context = {
      getClass: () => ArcaSettingsController,
      getHandler: () => ArcaSettingsController.prototype[handler],
      switchToHttp: () => ({ getRequest: () => request }),
    } as ExecutionContext;
    const builder = {
      build: async () => ({ can: (code: string) => permissions.includes(code) }),
    } as unknown as PermissionContextBuilder;
    return new PermissionsGuard(new Reflector(), builder).canActivate(context);
  }

  it('exige un permiso de ARCA para consultar la configuración', async () => {
    await expect(checkPermission('getSettings', ['companies.update'])).rejects.toThrow('permisos');
    await expect(checkPermission('getSettings', ['arca.read'])).resolves.toBe(true);
    await expect(checkPermission('getSettings', ['arca.connections.manage'])).resolves.toBe(true);
  });

  it.each(['saveCredentials', 'testConnection', 'simulateConnection', 'selectPointOfSale'] as const)(
    'protege la modificación %s',
    async (handler) => {
      await expect(checkPermission(handler, ['arca.read'])).rejects.toThrow('permisos');
      await expect(checkPermission(handler, ['arca.connections.manage'])).resolves.toBe(true);
      await expect(checkPermission(handler, [], 'ADMIN')).resolves.toBe(true);
    },
  );

  function withModule(enabled: boolean, readOnly: boolean) {
    const db = {
      getDefaultClient: () => ({
        company_users: { findUnique: async () => ({ company: { deleted_at: null } }) },
        company_arca_settings: { findUnique: async () => null },
      }),
    } as unknown as PrismaService;
    const modules = {
      getModule: async () => ({ enabled, readOnly }),
    } as unknown as PlatformModulesService;
    return new ArcaSettingsService(db, {} as ArcaHomologationClient, modules);
  }

  it('permite consultar en modo solo lectura y bloquea las operaciones', async () => {
    const service = withModule(true, true);
    await requestContext.run({ companyId: 'company' }, async () => {
      await expect(service.getSettings('user')).resolves.toMatchObject({ configured: false });
      await expect(service.testConnection('user')).rejects.toThrow('únicamente para consulta');
    });
  });

  it('bloquea la consulta cuando ARCA está deshabilitado para la empresa', async () => {
    const service = withModule(false, false);
    await requestContext.run({ companyId: 'company' }, async () => {
      await expect(service.getSettings('user')).rejects.toThrow('no está habilitado');
    });
  });
});
