import {
  Controller,
  Post,
  Get,
  Header,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  Res,
  Req,
  ForbiddenException,
  ParseUUIDPipe,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response, Request } from 'express';
import * as fs from 'fs';
import { FilesService } from './files.service';
import { CreateFileDto } from './dto/create-file.dto';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];

@Controller('media')
@UseGuards(JwtAuthGuard)
export class FilesController {
  constructor(
    private readonly filesService: FilesService,
    private readonly permissionContextBuilder: PermissionContextBuilder,
  ) {}

  // ─── Upload ──────────────────────────────────────────
  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_FILE_SIZE },
      fileFilter: (req, file, cb) => {
        if (ALLOWED_TYPES.includes(file.mimetype)) {
          cb(null, true);
        } else {
          cb(new Error(`Tipo de archivo no permitido: ${file.mimetype}`), false);
        }
      },
    }),
  )
  async upload(
    @UploadedFile() file: Express.Multer.File,
    @Body('entity_type') entityType: string,
    @Body('entity_id') entityId: string,
    @Body('photo_type') photoType?: string,
    @CurrentUser() user?: AuthUser,
    @Req() req?: Request,
  ) {
    if (entityType === 'task') {
      if (!user?.id) throw new ForbiddenException('No tienes permisos para adjuntar archivos a tareas');
      if ((req as any)?.companyUserRole !== 'OWNER') {
        const permissionContext = await this.permissionContextBuilder.build(user.id);
        if (!permissionContext.can('tasks.update')) throw new ForbiddenException('No tienes permisos para adjuntar archivos a tareas');
      }
      await this.filesService.assertTaskAttachmentTarget(entityId);
    }
    if (entityType === 'payment') {
      if (!user?.id) throw new ForbiddenException('No tienes permisos para adjuntar archivos al pago o cobro');
      const payment = await this.filesService.assertPaymentAttachmentTarget(entityId);
      if ((req as any)?.companyUserRole !== 'OWNER') {
        const permissionContext = await this.permissionContextBuilder.build(user.id);
        const canManagePayment = permissionContext.can('payments.update')
          || payment.status === 'DRAFT' && permissionContext.can('payments.create');
        if (!canManagePayment) {
          throw new ForbiddenException('Necesitas permiso para crear o actualizar pagos y cobros para adjuntar archivos');
        }
      }
    }
    if (entityType === 'intake' && (req as any)?.companyUserRole !== 'OWNER') {
      if (!user?.id) throw new ForbiddenException('No tienes permisos para adjuntar archivos');
      const permissionContext = await this.permissionContextBuilder.build(user.id);
      if (!permissionContext.can('intake.upload')) {
        throw new ForbiddenException('No tienes permisos para adjuntar archivos a capturas');
      }
    }
    if (entityType === 'cash_box_transfer') {
      if (!user?.id) throw new ForbiddenException('No tienes permisos para adjuntar archivos');
      if ((req as any)?.companyUserRole !== 'OWNER') {
        const permissionContext = await this.permissionContextBuilder.build(user.id);
        if (!permissionContext.can('media.read')) {
          throw new ForbiddenException('Necesitas el permiso para ver archivos antes de adjuntar comprobantes');
        }
        if (!permissionContext.can('media.upload')) {
          throw new ForbiddenException('No tienes el permiso para subir archivos');
        }
        if (!permissionContext.can('cash_box_transfers.create')) {
          throw new ForbiddenException('No tienes permisos para adjuntar archivos a transferencias');
        }
      }
      await this.filesService.assertTransferAttachmentTarget(entityId, user.id);
    }
    if (entityType === 'document') {
      await this.assertPermission(user, req, 'media.upload');
    }
    return this.filesService.upload(file, entityType, entityId, photoType, user?.id);
  }

  // ─── Download (full) ─────────────────────────────────
  @Get('files/:fileUuid/download')
  async download(
    @Param('fileUuid') fileUuid: string,
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    await this.assertFileReadPermission(user, req, fileUuid);
    const stored = await this.filesService.getStoredFile(fileUuid, 'original');
    if (!stored?.filePath || !fs.existsSync(stored.filePath)) {
      return res.status(404).json({ message: 'Archivo no encontrado' });
    }
    res.set({
      'Content-Type': stored.record.mime_type || 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(stored.record.file_name || 'archivo')}`,
      'Content-Length': fs.statSync(stored.filePath).size.toString(),
      'Cache-Control': 'private, no-store',
    });
    fs.createReadStream(stored.filePath).pipe(res);
  }

  @Get('files/:fileUuid/view')
  async view(@Param('fileUuid') fileUuid: string, @Res() res: Response, @CurrentUser() user: AuthUser, @Req() req: Request) {
    await this.assertFileReadPermission(user, req, fileUuid);
    const stored = await this.filesService.getStoredFile(fileUuid, 'original');
    if (!stored?.filePath || !fs.existsSync(stored.filePath)) return res.status(404).json({ message: 'Archivo no encontrado' });
    res.set({
      'Content-Type': stored.record.mime_type || 'application/octet-stream',
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(stored.record.file_name || 'archivo')}`,
      'Content-Length': fs.statSync(stored.filePath).size.toString(),
      'Cache-Control': 'private, max-age=3600',
    });
    fs.createReadStream(stored.filePath).pipe(res);
  }

  // ─── Download (medium) ───────────────────────────────
  @Get('files/:fileUuid/medium')
  async downloadMedium(
    @Param('fileUuid') fileUuid: string,
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    await this.assertFileReadPermission(user, req, fileUuid);
    const stored = await this.filesService.getStoredFile(fileUuid, 'medium');
    if (!stored?.filePath || !fs.existsSync(stored.filePath)) {
      return res.status(404).json({ message: 'Archivo no encontrado' });
    }
    res.set({
      'Content-Type': stored.record.mime_type,
      'Content-Length': fs.statSync(stored.filePath).size.toString(),
      'Cache-Control': 'private, max-age=3600',
    });
    fs.createReadStream(stored.filePath).pipe(res);
  }

  // ─── Download (thumb) ────────────────────────────────
  @Get('files/:fileUuid/thumb')
  async downloadThumb(
    @Param('fileUuid') fileUuid: string,
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    await this.assertFileReadPermission(user, req, fileUuid);
    const stored = await this.filesService.getStoredFile(fileUuid, 'thumb');
    if (!stored?.filePath || !fs.existsSync(stored.filePath)) {
      return res.status(404).json({ message: 'Archivo no encontrado' });
    }
    res.set({
      'Content-Type': stored.record.mime_type,
      'Content-Length': fs.statSync(stored.filePath).size.toString(),
      'Cache-Control': 'private, max-age=3600',
    });
    fs.createReadStream(stored.filePath).pipe(res);
  }

  // ─── Get photos by entity ────────────────────────────
  @Get('photos/:entityType/:entityId')
  @Header('Cache-Control', 'private, no-store')
  async findByEntity(
    @Param('entityType') entityType: string,
    @Param('entityId') entityId: string,
    @CurrentUser() user?: AuthUser,
    @Req() req?: Request,
  ) {
    if (entityType === 'payment') await this.assertAnyPermission(user, req, ['payments.read', 'payments.update', 'media.read']);
    else await this.assertPermission(user, req, entityType === 'task' ? 'tasks.read' : 'media.read');
    if (entityType === 'task') await this.filesService.assertTaskAttachmentTarget(entityId);
    if (entityType === 'payment') await this.filesService.assertPaymentAttachmentTarget(entityId);
    const files = await this.filesService.findByEntity(entityType, entityId);
    if (entityType !== 'payment') return files;
    const isOwner = (req as any)?.companyUserRole === 'OWNER';
    const canUpdatePayments = isOwner || Boolean(user?.id && (await this.permissionContextBuilder.build(user.id)).can('payments.update'));
    return files.map(file => ({ ...file, can_delete: canUpdatePayments || Boolean(user?.id && file.created_by === user.id) }));
  }

  private async assertPermission(user: AuthUser | undefined, req: Request | undefined, permission: string) {
    if (!user?.id) throw new ForbiddenException('No tienes permisos para acceder a archivos');
    if ((req as any)?.companyUserRole !== 'OWNER') {
      const permissionContext = await this.permissionContextBuilder.build(user.id);
      if (!permissionContext.can(permission)) throw new ForbiddenException('No tienes permisos para acceder a este archivo');
    }
  }

  private async assertFileReadPermission(user: AuthUser | undefined, req: Request | undefined, fileId: string) {
    if (await this.filesService.isTaskAttachmentFile(fileId)) return this.assertPermission(user, req, 'tasks.read');
    if (await this.filesService.isPaymentAttachmentFile(fileId)) return this.assertAnyPermission(user, req, ['payments.read', 'payments.update', 'media.read']);
    return this.assertPermission(user, req, 'media.read');
  }

  private async assertAnyPermission(user: AuthUser | undefined, req: Request | undefined, permissions: string[]) {
    if (!user?.id) throw new ForbiddenException('No tienes permisos para acceder a este archivo');
    if ((req as any)?.companyUserRole === 'OWNER') return;
    const permissionContext = await this.permissionContextBuilder.build(user.id);
    if (!permissions.some(permission => permissionContext.can(permission))) {
      throw new ForbiddenException('No tienes permisos para acceder a este archivo');
    }
  }

  // ─── Library and storage ─────────────────────────────
  @Get('storage/usage')
  @RequirePermissions('media.upload')
  getStorageUsage() { return this.filesService.getStorageUsage(); }

  @Get('task-boards/:boardId/attachments')
  @RequirePermissions('tasks.read')
  findTaskBoardAttachments(@Param('boardId', ParseUUIDPipe) boardId: string) {
    return this.filesService.findTaskBoardAttachments(boardId);
  }

  @Get('library')
  @RequirePermissions('media.read')
  findLibrary(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('search') search?: string,
    @Query('sort') sort?: string,
    @Query('order') order?: string,
  ) { return this.filesService.findLibrary({ page, pageSize, search, sort, order }); }

  // ─── Delete photo ────────────────────────────────────
  @Delete('photos/:photoId')
  async deletePhoto(
    @Param('photoId') photoId: string,
    @CurrentUser() user?: AuthUser,
    @Req() req?: Request,
  ) {
    const photo = await this.filesService.findPhotoAssociation(photoId);
    if (photo?.entity_type === 'task') {
      await this.assertPermission(user, req, 'tasks.update');
      await this.filesService.assertTaskAttachment(photoId);
    }
    if (photo?.entity_type === 'cash_box_transfer') {
      if (!user?.id) throw new ForbiddenException('No tienes permisos para quitar comprobantes de transferencias');
      if ((req as any)?.companyUserRole !== 'OWNER') {
        const permissionContext = await this.permissionContextBuilder.build(user.id);
        if (!permissionContext.can('media.read')) throw new ForbiddenException('Necesitas el permiso para ver archivos antes de quitar comprobantes');
        if (!permissionContext.can('media.upload')) throw new ForbiddenException('No tienes el permiso para quitar archivos');
        if (!permissionContext.can('cash_box_transfers.create')) throw new ForbiddenException('No tienes permisos para quitar comprobantes de transferencias');
      }
      await this.filesService.assertTransferAttachmentTarget(photo.entity_id, user.id);
    }
    if (photo?.entity_type === 'intake') {
      await this.assertPermission(user, req, 'intake.upload');
    }
    if (photo?.entity_type === 'payment') {
      const uploadedBy = photo.created_by || photo.files?.uploaded_by;
      const isUploader = Boolean(user?.id && uploadedBy === user.id);
      if (!isUploader) await this.assertPermission(user, req, 'payments.update');
    }
    if (photo?.entity_type === 'document') {
      await this.assertPermission(user, req, 'media.upload');
    }
    return this.filesService.deletePhoto(photoId, user?.id);
  }

  // ─── Legacy CRUD ─────────────────────────────────────
  @Post('files')
  create(@Body() dto: CreateFileDto) {
    return this.filesService.create(dto);
  }

  @Get('files')
  findAll() {
    return this.filesService.findAll();
  }

  @Get('files/:id')
  findOne(@Param('id') id: string) {
    return this.filesService.findById(id);
  }
}
