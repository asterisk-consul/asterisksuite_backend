jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import { mkdtempSync, writeFileSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { PrismaService } from '@/prisma/prisma.service';
import { PhotosController } from '../photos/photos.controller';
import { PhotosService } from '../photos/photos.service';
import { FilesController } from './files.controller';
import { FilesService } from './files.service';

describe('Galería de archivos por entidad', () => {
  let app: INestApplication;
  let fixture: { directory: string; path: string } | undefined;

  afterEach(async () => {
    await app?.close();
    if (fixture) {
      unlinkSync(fixture.path);
      rmdirSync(fixture.directory);
      fixture = undefined;
    }
  });

  it('sirve el nombre y la miniatura y excluye los vínculos eliminados antes y después de recargar', async () => {
    const documentId = 'documento';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTLsAAAAASUVORK5CYII=', 'base64');
    const directory = mkdtempSync(join(tmpdir(), 'asterisk-attachments-'));
    fixture = { directory, path: join(directory, 'comprobante.png') };
    writeFileSync(fixture.path, png);
    const image = { file_name: 'comprobante.png', file_size: png.length, mime_type: 'image/png', deleted_at: null, file_path: fixture.path };
    const attachment = {
      id: 'adjunto',
      entity_type: 'document',
      entity_id: documentId,
      file_id: 'imagen',
      photo_type: 'default',
      files: image,
      deleted_at: null as Date | null,
    };
    const photos = [
      attachment,
      { ...attachment, id: 'eliminado', deleted_at: new Date() },
      { ...attachment, id: 'copia-en-otro-doc', entity_id: 'otro' },
      { ...attachment, id: 'archivo-eliminado', file_id: 'pdf', files: { ...image, deleted_at: new Date() } },
    ];
    const prisma = {
      files: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(image),
      },
      entity_photos: {
        findMany: jest.fn(({ where }) => photos.filter(photo =>
          photo.entity_type === where.entity_type
          && photo.entity_id === where.entity_id
          && (where.deleted_at !== null || photo.deleted_at === null)
          && (where.files?.deleted_at !== null || photo.files.deleted_at === null),
        )),
        findFirst: jest.fn(({ where }) => photos.find(photo => photo.id === where.id && photo.deleted_at === null) ?? null),
        updateMany: jest.fn(({ where, data }) => {
          const matching = photos.filter(photo =>
            photo.entity_type === where.entity_type && photo.entity_id === where.entity_id
            && photo.file_id === where.file_id && photo.deleted_at === null,
          );
          for (const photo of matching) photo.deleted_at = data.deleted_at;
          return { count: matching.length };
        }),
        count: jest.fn(({ where }) => photos.filter(photo => photo.file_id === where.file_id && photo.deleted_at === null).length),
      },
    };

    const module = await Test.createTestingModule({
      controllers: [PhotosController, FilesController],
      providers: [
        PhotosService,
        FilesService,
        { provide: PrismaService, useValue: { getClientForCurrentContext: () => prisma } },
        { provide: PermissionContextBuilder, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();

    const api = app.getHttpAdapter().getInstance();
    const listRoutes = api.router.stack.filter(({ route }) =>
      route?.path === '/api/media/photos/:entityType/:entityId' && route.methods.get,
    );
    expect(listRoutes).toHaveLength(1);

    const controller = app.get(FilesController);
    const user = { id: 'usuario' } as AuthUser;
    const req = { companyUserRole: 'OWNER' } as unknown as Request;
    const list = await controller.findByEntity('document', documentId, user, req);
    expect(list).toEqual([expect.objectContaining({
      id: 'adjunto',
      file_name: 'comprobante.png',
      mime_type: 'image/png',
      thumb_url: '/api/media/files/imagen/thumb',
    })]);
    const thumbnail = await app.get(FilesService).getStoredFile('imagen', 'thumb');
    expect(thumbnail?.record.mime_type).toBe('image/png');
    expect(readFileSync(thumbnail!.filePath)).toEqual(png);

    await expect(controller.deletePhoto('adjunto', user, req)).resolves.toMatchObject({ deleted_associations: 1 });
    await expect(controller.findByEntity('document', documentId, user, req)).resolves.toEqual([]);
    await expect(controller.deletePhoto('adjunto', user, req)).rejects.toMatchObject({ status: 404 });
    const otherDocument = await controller.findByEntity('document', 'otro', user, req);
    expect(otherDocument).toEqual([expect.objectContaining({ id: 'copia-en-otro-doc' })]);
  });

  it('autoriza leer adjuntos de pagos con payments.read sin requerir media.read', async () => {
    const paymentId = 'pago';
    const findByEntity = jest.fn().mockResolvedValue([{ id: 'adjunto', created_by: 'usuario' }]);
    const filesService = {
      assertPaymentAttachmentTarget: jest.fn().mockResolvedValue({ id: paymentId, status: 'CONFIRMED' }),
      findByEntity,
    } as unknown as FilesService;
    const permissions = {
      build: jest.fn().mockResolvedValue({ can: (permission: string) => permission === 'payments.read' }),
    } as unknown as PermissionContextBuilder;
    const controller = new FilesController(filesService, permissions);
    const user = { id: 'usuario' } as AuthUser;
    const req = { companyUserRole: 'USER' } as unknown as Request;

    await expect(controller.findByEntity('payment', paymentId, user, req)).resolves.toEqual([
      expect.objectContaining({ id: 'adjunto', can_delete: true }),
    ]);
    expect(findByEntity).toHaveBeenCalledWith('payment', paymentId);
  });

  it('permite quitar adjuntos de pago a quien los subió y bloquea a otros usuarios', async () => {
    const filesService = {
      findPhotoAssociation: jest.fn().mockResolvedValue({ entity_type: 'payment', entity_id: 'pago', created_by: 'autor', files: { uploaded_by: 'autor' } }),
      deletePhoto: jest.fn().mockResolvedValue({ success: true }),
    } as unknown as FilesService;
    const permissions = {
      build: jest.fn().mockResolvedValue({ can: () => false }),
    } as unknown as PermissionContextBuilder;
    const controller = new FilesController(filesService, permissions);
    const uploader = { id: 'autor' } as AuthUser;
    const otherUser = { id: 'otro' } as AuthUser;
    const uploaderRequest = { companyUserRole: 'USER' } as unknown as Request;
    const otherUserRequest = { companyUserRole: 'USER' } as unknown as Request;

    await expect(controller.deletePhoto('adjunto', uploader, uploaderRequest)).resolves.toEqual({ success: true });
    expect(filesService.deletePhoto).toHaveBeenCalledWith('adjunto', 'autor');
    await expect(controller.deletePhoto('adjunto', otherUser, otherUserRequest)).rejects.toMatchObject({ status: 403 });
  });
});
