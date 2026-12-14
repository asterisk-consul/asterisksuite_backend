import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';
import { PrismaService } from './prisma.service';
import type { Request, Response, NextFunction } from 'express';

type RouteStats = { count: number; totalMs: number; maxMs: number; errors: number };

type MemorySample = {
  pid: number;
  at: string;
  uptimeMinutes: number;
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  heapSpaces: Record<string, { usedMb: number; sizeMb: number; physicalMb: number }>;
  externalMb: number;
  arrayBuffersMb: number;
  nativeAndMappedMb: number;
  heapLimitMb: number;
  activeResources: Record<string, number>;
  prisma: ReturnType<PrismaService['getPoolDiagnostics']>;
};

const mb = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;

@Injectable()
export class MemoryDiagnosticsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MemoryDiagnosticsService.name);
  private timer?: NodeJS.Timeout;
  private samples: MemorySample[] = [];
  private lastRssWarningAt = 0;
  private readonly routes = new Map<string, RouteStats>();
  private activeRequests = 0;
  private peakRequests = 0;
  private windowStart = 0;
  private rssFloor = Infinity;
  private readonly floors: number[] = [];

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    const intervalMs = Number(process.env.MEMORY_DIAGNOSTICS_INTERVAL_MS ?? 0);
    if (!Number.isFinite(intervalMs) || intervalMs < 10_000) return;

    this.logger.warn(`Diagnóstico de memoria activo cada ${Math.round(intervalMs / 1000)}s`);
    this.capture();
    this.timer = setInterval(() => this.capture(), intervalMs);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // Solo plantillas de rutas Express. Nunca registrar URL, parámetros, cuerpos ni usuarios.
  readonly trackRequest = (req: Request, res: Response, next: NextFunction) => {
    const start = performance.now();
    this.activeRequests++;
    this.peakRequests = Math.max(this.peakRequests, this.activeRequests);
    const done = () => {
      res.off('close', done);
      res.off('finish', done);
      this.activeRequests--;
      const path = req.route?.path;
      let key = typeof path === 'string' ? `${req.method} ${path}` : 'other';
      if (this.routes.size >= 200 && !this.routes.has(key)) key = 'other';
      const row = this.routes.get(key) ?? { count: 0, totalMs: 0, maxMs: 0, errors: 0 };
      const ms = performance.now() - start;
      row.count++;
      row.totalMs += ms;
      row.maxMs = Math.max(row.maxMs, ms);
      if (!res.writableFinished || res.statusCode >= 400) row.errors++;
      this.routes.set(key, row);
    };
    res.once('finish', done);
    res.once('close', done);
    next();
  };

  private collectHttpStats() {
    const rows = [...this.routes].map(([route, row]) => ({
      route, count: row.count, avgMs: Math.round(row.totalMs / row.count), maxMs: Math.round(row.maxMs), errors: row.errors,
    }));
    const http = {
      active: this.activeRequests, peak: this.peakRequests,
      completed: rows.reduce((n, row) => n + row.count, 0),
      top: rows.sort((a, b) => b.count - a.count).slice(0, 5),
      slowest: rows.sort((a, b) => b.maxMs - a.maxMs)[0],
    };
    this.routes.clear();
    this.peakRequests = this.activeRequests;
    return http;
  }

  private capture() {
    const forceGc = process.env.MEMORY_DIAGNOSTICS_FORCE_GC === 'true';
    const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
    if (forceGc && gc) gc();

    const memory = process.memoryUsage();
    const heap = getHeapStatistics();
    const heapSpaces = Object.fromEntries(
      getHeapSpaceStatistics().map((space) => [space.space_name, {
        usedMb: mb(space.space_used_size),
        sizeMb: mb(space.space_size),
        physicalMb: mb(space.physical_space_size),
      }]),
    );
    const resources = process.getActiveResourcesInfo().reduce<Record<string, number>>(
      (counts, resource) => {
        counts[resource] = (counts[resource] ?? 0) + 1;
        return counts;
      },
      {},
    );

    const sample: MemorySample = {
      pid: process.pid,
      at: new Date().toISOString(),
      uptimeMinutes: Math.round((process.uptime() / 60) * 10) / 10,
      rssMb: mb(memory.rss),
      heapUsedMb: mb(memory.heapUsed),
      heapTotalMb: mb(memory.heapTotal),
      heapSpaces,
      externalMb: mb(memory.external),
      arrayBuffersMb: mb(memory.arrayBuffers),
      nativeAndMappedMb: Math.max(0, mb(memory.rss - memory.heapTotal - memory.external)),
      heapLimitMb: mb(heap.heap_size_limit),
      activeResources: resources,
      prisma: this.prisma.getPoolDiagnostics(),
    };

    this.samples.push(sample);
    if (this.samples.length > 10) this.samples.shift();

    this.logger.log(JSON.stringify({ ...sample, http: this.collectHttpStats() }));
    this.warnOnSustainedGrowth();
    this.warnOnRssGrowth(sample);
  }

  private warnOnSustainedGrowth() {
    if (this.samples.length < 6) return;

    const recent = this.samples.slice(-6);
    const alwaysGrowing = recent.every(
      (sample, index) => index === 0 || sample.heapUsedMb > recent[index - 1].heapUsedMb,
    );
    const growthMb = recent.at(-1)!.heapUsedMb - recent[0].heapUsedMb;

    if (alwaysGrowing && growthMb >= 25) {
      this.logger.warn(
        `Heap en crecimiento sostenido: +${Math.round(growthMb * 10) / 10} MB en ${recent.length} muestras`,
      );
    }
  }

  private warnOnRssGrowth(sample: MemorySample) {
    // Comparar mínimos de ventanas completas para ignorar picos de una corrida.
    const now = Date.now();
    if (!this.windowStart) this.windowStart = now;
    if (now - this.windowStart < 10 * 60_000) {
      this.rssFloor = Math.min(this.rssFloor, sample.rssMb);
      return;
    }
    this.floors.push(this.rssFloor);
    if (this.floors.length > 6) this.floors.shift();
    this.windowStart = now;
    this.rssFloor = sample.rssMb;
    if (this.floors.length < 3 || now - this.lastRssWarningAt < 60 * 60_000) return;
    const recentFloor = Math.min(...this.floors.slice(-2));
    const growthMb = recentFloor - Math.min(...this.floors.slice(0, -2));
    if (growthMb < 100) return;

    this.lastRssWarningAt = now;
    this.logger.warn(
      `RSS mínimo elevado durante dos ventanas de 10 min (+${Math.round(growthMb * 10) / 10} MB); ` +
      `heap=${sample.heapUsedMb} MB, memoria nativa/mapeada estimada=${sample.nativeAndMappedMb} MB`,
    );
  }
}
