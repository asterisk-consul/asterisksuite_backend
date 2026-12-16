import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { SellerGroupsService } from './seller-groups.service';

class SaveSellerGroupDto {
  @IsString() @MinLength(1) @MaxLength(100) name!: string;
  @IsArray() @ArrayMaxSize(1000) @IsUUID('4', { each: true }) employee_ids!: string[];
  @IsArray() @ArrayMaxSize(1000) @IsUUID('4', { each: true }) partner_ids!: string[];
}

@UseGuards(JwtAuthGuard)
@Controller('erp/seller-groups')
export class SellerGroupsController {
  constructor(private readonly groups: SellerGroupsService) {}

  @Get()
  @RequirePermissions('employees.read')
  list() { return this.groups.list(); }

  @Get('sellers')
  @RequirePermissions('employees.read')
  sellers(@Query('search') search?: string) { return this.groups.sellers(search); }

  @Post()
  @RequirePermissions('employees.update')
  create(@Body() dto: SaveSellerGroupDto) { return this.groups.save(dto); }

  @Patch(':id')
  @RequirePermissions('employees.update')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveSellerGroupDto) { return this.groups.save(dto, id); }

  @Delete(':id')
  @RequirePermissions('employees.update')
  remove(@Param('id', ParseUUIDPipe) id: string) { return this.groups.remove(id); }
}
