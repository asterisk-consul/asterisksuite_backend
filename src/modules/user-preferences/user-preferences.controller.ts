import { IsIn } from 'class-validator';
import { Body, Controller, Get, Header, Put, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { GetTablePreferencesDto } from './dto/get-table-preferences.dto';
import { SaveTablePreferencesDto } from './dto/save-table-preferences.dto';
import { UserPreferencesService } from './user-preferences.service';

class SaveInterfaceGuideDto {
  @IsIn(['completed', 'dismissed'])
  resolution!: 'completed' | 'dismissed';
}

@Controller('user-preferences')
@UseGuards(JwtAuthGuard)
export class UserPreferencesController {
  constructor(private readonly preferences: UserPreferencesService) {}

  @Get('new-year-2027')
  @Header('Cache-Control', 'private, no-store')
  getGreeting(@CurrentUser() user: AuthUser) {
    return this.preferences.getGreeting(user.id);
  }

  @Put('new-year-2027')
  dismissGreeting(@CurrentUser() user: AuthUser) {
    return this.preferences.dismissGreeting(user.id);
  }

  @Get('interface-guide')
  getInterfaceGuide(@CurrentUser() user: AuthUser) {
    return this.preferences.getInterfaceGuide(user.id);
  }

  @Put('interface-guide')
  saveInterfaceGuide(@CurrentUser() user: AuthUser, @Body() dto: SaveInterfaceGuideDto) {
    return this.preferences.saveInterfaceGuide(user.id, dto.resolution);
  }

  @Get('table')
  getTablePreferences(
    @CurrentUser() user: AuthUser,
    @Query() query: GetTablePreferencesDto,
  ) {
    return this.preferences.getTablePreferences(user.id, query.tableKey);
  }

  @Put('table')
  saveTablePreferences(
    @CurrentUser() user: AuthUser,
    @Body() dto: SaveTablePreferencesDto,
  ) {
    return this.preferences.saveTablePreferences(user.id, dto);
  }
}
