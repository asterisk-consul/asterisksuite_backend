import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';

import { CurrenciesService } from './currencies.service';
import { CurrencyConversionService } from './currency-conversion.service';
import { CurrencyRateType } from '@/generated/prisma/enums';
import { parseLocalDateTime } from '@/common/utils/dates';
import { BadRequestException } from '@nestjs/common';

import { CreateCurrencyDto } from './dto/create-currency.dto';
import { UpdateCurrencyDto } from './dto/update-currency.dto';

import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { PermissionsGuard } from '@/access-control/guards/permissions.guard';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';

@UseGuards(JwtAuthGuard)
@Controller('currencies')
export class CurrenciesController {
  constructor(
    private readonly currenciesService: CurrenciesService,
    private readonly conversionService: CurrencyConversionService,
  ) {}

  @Post()
  @RequirePermissions('currencies.create')
  create(@Body() dto: CreateCurrencyDto) {
    return this.currenciesService.create(dto);
  }

  @Get()
  @RequirePermissions('currencies.read')
  findAll() {
    return this.currenciesService.findAll();
  }

  @Get('base')
  @RequirePermissions('currencies.read')
  getBaseCurrency() {
    return this.currenciesService.getBaseCurrency();
  }

  @Get('latest')
  @RequirePermissions('currencies.read')
  getLatestRate(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('rateType') rateType?: string,
  ) {
    return this.currenciesService.getLatestRate(from, to, rateType as any);
  }

  @Get('resolve-rate')
  @RequirePermissions('currencies.read')
  resolveRate(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('date') date?: string,
    @Query('rateType') rateType?: string,
  ) {
    if (!from || !to) throw new BadRequestException('Indicá las monedas de origen y destino');
    return this.conversionService.resolveRate(
      from,
      to,
      date ? parseLocalDateTime(date) : new Date(),
      rateType as CurrencyRateType | undefined,
    );
  }

  @Get(':id')
  @RequirePermissions('currencies.read')
  findOne(@Param('id') id: string) {
    return this.currenciesService.findOne(id);
  }

  @Patch(':id')
  @RequirePermissions('currencies.update')
  update(@Param('id') id: string, @Body() dto: UpdateCurrencyDto) {
    return this.currenciesService.update(id, dto);
  }

  @Delete(':id')
  @RequirePermissions('currencies.delete')
  remove(@Param('id') id: string) {
    return this.currenciesService.remove(id);
  }
}
