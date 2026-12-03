import { Body, Controller, Delete, Get, Header, Param, ParseUUIDPipe, Patch, Post, Req, StreamableFile, UploadedFile, UseGuards, UseInterceptors, ValidationPipe } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt/jwt-auth.guard';
import type { RequestWithUser } from './types/request-with-user.interface';
import { RegisterDto } from './dto/register.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { MAX_PROFILE_AVATAR_BYTES, ProfileAvatarService } from './profile-avatar.service';

@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService, private readonly avatars: ProfileAvatarService) {}

  @Post('register')
  register(@Body() body: RegisterDto) {
    return this.authService.register(body);
  }

  @Post('login')
  login(@Body() body: { email: string; password: string }) {
    return this.authService.login(body.email, body.password);
  }

  @Post('refresh')
  refresh(@Body('refreshToken') refreshToken: string) {
    return this.authService.refresh(refreshToken);
  }

  @Post('logout')
  logout(@Body('refreshToken') refreshToken: string) {
    return this.authService.logout(refreshToken);
  }

  @Post('logout-all')
  @UseGuards(JwtAuthGuard)
  logoutAll(@Req() req: RequestWithUser) {
    return this.authService.logoutAll(req.user.id);
  }

  @Post('change-password')
  @UseGuards(JwtAuthGuard)
  changePassword(@Req() req: RequestWithUser, @Body() body: ChangePasswordDto) {
    return this.authService.changePassword(req.user.id, body.currentPassword, body.newPassword);
  }
  @Get('my-companies')
  @UseGuards(JwtAuthGuard)
  myCompanies(@Req() req: RequestWithUser) {
    return this.authService.getMyCompanies(req.user.id);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@Req() req: RequestWithUser) {
    return this.authService.getCurrentUser(req.user.id);
  }

  @Patch('me')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: MAX_PROFILE_AVATAR_BYTES + 1, files: 1, fields: 3, fieldSize: 4096, parts: 5 },
  }))
  updateMe(
    @Req() req: RequestWithUser,
    // Keep the confirmation password out of the global validation logs.
    @Body(new ValidationPipe({
      expectedType: UpdateProfileDto,
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      validationError: { target: false, value: false },
    })) body: unknown,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.authService.updateProfile(req.user.id, body as UpdateProfileDto, file);
  }

  @Post('me/avatar')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: MAX_PROFILE_AVATAR_BYTES + 1, files: 1, fields: 0, parts: 2 },
  }))
  uploadAvatar(@Req() req: RequestWithUser, @UploadedFile() file?: Express.Multer.File) {
    return this.avatars.upload(req.user.id, file);
  }

  @Delete('me/avatar')
  @UseGuards(JwtAuthGuard)
  removeAvatar(@Req() req: RequestWithUser) {
    return this.avatars.remove(req.user.id);
  }

  @Get('avatars/:revision')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'private, max-age=300')
  @Header('X-Content-Type-Options', 'nosniff')
  async avatar(@Param('revision', new ParseUUIDPipe({ version: '4' })) revision: string) {
    return new StreamableFile(await this.avatars.read(revision), { type: 'image/webp' });
  }
}
