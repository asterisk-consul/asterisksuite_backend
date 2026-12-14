import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { PhotosService } from './photos.service';
import { CreatePhotoDto } from './dto/create-photo.dto';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';

@Controller('media/photos')
@UseGuards(JwtAuthGuard)
export class PhotosController {
  constructor(private readonly service: PhotosService) {}

  @RequirePermissions('media.upload')
  @Post()
  create(@Body() dto: CreatePhotoDto) {
    return this.service.create(dto);
  }
}
