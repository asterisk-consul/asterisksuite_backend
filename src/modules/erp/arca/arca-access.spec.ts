jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));

import { ExecutionContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '@/access-control/guards/permissions.guard';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { requestContext } from '@/common/context/request-context';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { PrismaService } from '@/prisma/prisma.service';
import { ArcaHomologationClient } from './arca-homologation.client';
import { ArcaInvoiceController } from './arca-invoice.controller';
import { ArcaSettingsController } from './arca-settings.controller';
import { ArcaSettingsService } from './arca-settings.service';

describe('Permisos de ARCA', () => {
  function checkPermission(
    handler: keyof ArcaSettingsController | keyof ArcaInvoiceController,
    permissions: string[],
    companyUserRole = 'USER',
  ) {
    const request = { user: { id: 'user' }, companyUserRole };
    const controller = handler in ArcaInvoiceController.prototype ? ArcaInvoiceController : ArcaSettingsController;
    const context = {
      getClass: () => controller,
      getHandler: () => Reflect.get(controller.prototype, handler),
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    const builder = {
      build: async () => ({ can: (code: string) => permissions.includes(code) }),
    } as unknown as PermissionContextBuilder;
    return new PermissionsGuard(new Reflector(), builder).canActivate(context);
  }

  it.each(['preview', 'authorize'] as const)('requiere ventas y autorización de homologación para %s', async handler => {
    await expect(checkPermission(handler, ['sales.read', 'arca.connections.manage'])).rejects.toThrow('permisos');
    await expect(checkPermission(handler, ['arca.invoices.authorize'])).rejects.toThrow('permisos');
    await expect(checkPermission(handler, ['sales.read', 'arca.invoices.authorize'])).resolves.toBe(true);
  });

  it('separa la activación de la empresa de la autorización individual', async () => {
    await expect(checkPermission('enable', ['sales.read', 'arca.invoices.authorize'])).rejects.toThrow('permisos');
    await expect(checkPermission('enable', ['arca.connections.manage'])).resolves.toBe(true);
  });

  it('exige un permiso de ARCA para consultar la configuración', async () => {
    await expect(checkPermission('getSettings', ['companies.update'])).rejects.toThrow('permisos');
    await expect(checkPermission('getSettings', ['arca.read'])).resolves.toBe(true);
    await expect(checkPermission('getSettings', ['arca.connections.manage'])).resolves.toBe(true);
  });

  it('exige ver pagos y acceder a ARCA para comparar VEP', async () => {
    await expect(checkPermission('registeredVeps', ['arca.read'])).rejects.toThrow('permisos');
    await expect(checkPermission('registeredVeps', ['payments.read'])).rejects.toThrow('permisos');
    await expect(checkPermission('registeredVeps', ['payments.read', 'arca.read'])).resolves.toBe(true);
  });

  it.each(['voucherTypes', 'lastAuthorized', 'generateRequest', 'generateHomologationRequest', 'saveCredentials', 'testConnection', 'simulateConnection', 'selectPointOfSale'] as const)(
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

  it('recibe CUIT y dos archivos por multipart y detecta un CSR renombrado como clave', async () => {
    const service = withModule(true, false);
    const save = jest.spyOn(service, 'saveCredentials');
    const moduleRef = await Test.createTestingModule({
      controllers: [ArcaSettingsController],
      providers: [{ provide: ArcaSettingsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard).useValue({
        canActivate(context: ExecutionContext) {
          context.switchToHttp().getRequest().user = { id: 'user' };
          return true;
        },
      })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();
    const app = moduleRef.createNestApplication();
    app.use((_req, _res, next) => requestContext.run({ companyId: 'company' }, next));
    await app.init();
    try {
      const response = await request(app.getHttpServer())
        .post('/erp/arca/settings/credentials')
        .field('issuer_cuit', '30123456789')
        .attach('certificate', Buffer.alloc(64 * 1024), 'test.crt')
        .attach('private_key', Buffer.from('-----BEGIN CERTIFICATE REQUEST-----'), 'test.key')
        .expect(400);
      expect(save).toHaveBeenCalledWith('user', '30123456789',
        expect.objectContaining({ originalname: 'test.crt', size: 65536 }),
        expect.objectContaining({ originalname: 'test.key' }), false);
      expect(response.body.message).toContain('CSR');
    } finally {
      await app.close();
    }
  });

  it('permite consultar en modo solo lectura y bloquea las operaciones', async () => {
    const service = withModule(true, true);
    await requestContext.run({ companyId: 'company' }, async () => {
      await expect(service.getSettings('user')).resolves.toMatchObject({ configured: false });
      await expect(service.testConnection('user')).rejects.toThrow('únicamente para consulta');
    });
  });

  it('rechaza parámetros inválidos y exige una prueba de conexión para la numeración', async () => {
    const service = withModule(true, false);
    await requestContext.run({ companyId: 'company' }, async () => {
      await expect(service.queryNumbering('user', false, { point: 1, type: 1.5 })).rejects.toThrow('inválido');
      await expect(service.queryNumbering('user', false)).rejects.toThrow('Probá la conexión');
      await expect(service.registeredVeps('user', ['abc'])).rejects.toThrow('números de VEP');
      await expect(service.registeredVeps('user', Array(501).fill('100'))).rejects.toThrow('500');
    });
  });

  it('compara únicamente los números importados con los de la empresa activa', async () => {
    const findMany = jest.fn().mockResolvedValue([{ vep_number: '10', status: 'PAID' }]);
    const db = {
      getDefaultClient: () => ({ company_users: { findUnique: async () => ({ company: { deleted_at: null } }) } }),
      getClientForCurrentContext: () => ({ withholding_remittances: { findMany } }),
    } as unknown as PrismaService;
    const modules = { getModule: jest.fn().mockResolvedValue({ enabled: true }) } as unknown as PlatformModulesService;
    const service = new ArcaSettingsService(db, {} as ArcaHomologationClient, modules);
    await requestContext.run({ companyId: 'company' }, async () => {
      await expect(service.registeredVeps('user', ['10', '11'])).resolves.toEqual([{ vep_number: '10', status: 'PAID' }]);
      expect(modules.getModule).toHaveBeenCalledWith('company', 'TREASURY');
      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { company_id: 'company', deleted_at: null, vep_number: { in: ['10', '11'] } },
      }));
    });
  });

  it('bloquea la consulta cuando ARCA está deshabilitado para la empresa', async () => {
    const service = withModule(false, false);
    await requestContext.run({ companyId: 'company' }, async () => {
      await expect(service.getSettings('user')).rejects.toThrow('no está habilitado');
    });
  });
});
