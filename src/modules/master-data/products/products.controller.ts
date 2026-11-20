import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';

import { ProductsService } from './products.service';

import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';

import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { PermissionsGuard } from '@/access-control/guards/permissions.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';

@UseGuards(JwtAuthGuard)
@Controller('master-data/products')
export class ProductsController {
  constructor(private readonly service: ProductsService) {}

  @Post()
  @RequirePermissions('products.create')
  create(@Body() dto: CreateProductDto) {
    return this.service.create(dto);
  }

  @Get()
  @RequirePermissions('products.read')
  findAll(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('search') search?: string,
    @Query('sort') sort?: string,
    @Query('order') order?: 'asc' | 'desc',
    @Query('filters') filters?: string,
  ) {
    return this.service.findAll(
      page !== undefined ? Number(page) : undefined,
      pageSize !== undefined ? Number(pageSize) : undefined,
      search,
      sort,
      order,
      filters,
    );
  }

  @Get('search')
  @RequirePermissions('products.read')
  search(
    @Query('q') query = '',
    @Query('usage') usage?: string,
    @Query('limit') limit?: string,
    @Query('categories') categories?: string,
    @Query('tags') tags?: string,
  ) {
    return this.service.search(
      query,
      usage,
      Number(limit) || 30,
      categories?.split(',').filter(Boolean),
      tags?.split(',').filter(Boolean),
    );
  }

  @Get('summary/counts')
  @RequirePermissions('products.read')
  getCounts() {
    return this.service.getCounts();
  }

  @Get(':id/root-products')
  @RequirePermissions('products.read')
  getRootProducts(@Param('id') id: string) {
    return this.service.getRootProducts(id);
  }

  @Get(':id')
  @RequirePermissions('products.read')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Patch(':id')
  @RequirePermissions('products.update')
  update(@Param('id') id: string, @Body() dto: UpdateProductDto) {
    return this.service.update(id, dto);
  }

  @Delete(':id')
  @RequirePermissions('products.delete')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
