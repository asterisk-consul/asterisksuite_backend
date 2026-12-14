import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { withAudit } from './audit.extension';
import { requestContext } from '../common/context/request-context';
import 'dotenv/config';

// ✅ DB fija para public
const DATABASE_URL_PUBLIC = process.env.DATABASE_URL_PUBLIC;
// ✅ Base para construir URLs de tenant dinámicamente
const DATABASE_URL_BASE = process.env.DATABASE_URL_BASE;

if (!DATABASE_URL_PUBLIC) {
  throw new Error('DATABASE_URL_PUBLIC environment variable is not defined');
}

if (!DATABASE_URL_BASE) {
  throw new Error('DATABASE_URL_BASE environment variable is not defined');
}

// ✅ Cliente para tablas PUBLIC (users, companies, refresh_tokens...)
// Audit → escribe en public.audit_logs via audit_logs_public
function createPublicClient() {
  const pool = new Pool({
    connectionString: DATABASE_URL_PUBLIC,
    options: `-c search_path="public"`,
    max: Number(process.env.PUBLIC_DB_POOL_MAX ?? 2),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  const adapter = new PrismaPg(pool, { schema: 'public' });
  const raw = new PrismaClient({ adapter });

  // ✅ Public: audit logs → public.audit_logs (via audit_logs_public model)
  const writeAuditLog = (data: any) => raw.audit_logs_public.create({ data });
  return { client: withAudit(writeAuditLog)(raw), pool };
}

// ✅ Cliente para tablas TENANT (products, taxes, transfer_rates...)
// Cada tenant tiene su propia DB con schema "tenant" fijo
// Audit → escribe en tenant.audit_logs via audit_logs
function createTenantPool(tenantDb: string) {
  // ✅ URL dinámica — cambia la base de datos por tenant
  const connectionString = `${DATABASE_URL_BASE}${tenantDb}`;
  // resultado: "postgresql://user:pass@host:5432/empresaa_db"

  return new Pool({
    connectionString,
    options: `-c search_path="tenant",public`,
    max: Number(process.env.TENANT_DB_POOL_MAX ?? 2),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

function createTenantClient(tenantDb: string, pool = createTenantPool(tenantDb)) {
  // ✅ "tenant" coincide con @@schema("tenant") en tenant.prisma
  const adapter = new PrismaPg(pool, { schema: 'tenant' });
  const raw = new PrismaClient({ adapter });

  // ✅ Tenant: audit logs → tenant.audit_logs (via audit_logs model)
  const writeAuditLog = (data: any) => raw.audit_logs.create({ data });
  return { client: withAudit(writeAuditLog)(raw), pool };
}

// ✅ Tipos inferidos
type ExtendedClient = ReturnType<typeof createPublicClient>['client'];

export type ExtendedPrismaClient = ExtendedClient;

export type PrismaTransactionClient = Omit<
  ExtendedPrismaClient,
  '$extends' | '$transaction' | '$disconnect' | '$connect' | '$on' | '$use'
>;

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  // Cache de clientes tenant — key es el nombre de la DB (ej: "empresaa_db")
  private readonly tenantClientCache = new Map<string, ExtendedClient>();
  private readonly tenantPoolCache = new Map<string, Pool>();
  private readonly tenantLastUsed = new Map<string, number>();
  private readonly tenantIdleTtlMs = Number(process.env.TENANT_CLIENT_IDLE_TTL_MS ?? 5 * 60 * 1000);
  private readonly tenantClientCacheMax = Math.max(1, Number(process.env.TENANT_CLIENT_CACHE_MAX ?? 8));
  private cleanupTimer?: NodeJS.Timeout;
  private readonly temporaryPools = new Set<Pool>();
  private readonly temporary = { created: 0, active: 0, closed: 0, closeFailures: 0, skipped: 0 };

  // Cliente fijo para public
  private readonly defaultClient: ExtendedClient;
  private readonly defaultPool: Pool;

  constructor() {
    const { client, pool } = createPublicClient();
    this.defaultClient = client;
    this.defaultPool = pool;
  }

  /**
   * Siempre retorna el cliente de la DB pública.
   * Usar para: users, companies, refresh_tokens, company_users
   */
  public getDefaultClient(): ExtendedClient {
    return this.defaultClient;
  }

  /**
   * Retorna el cliente del tenant basado en el contexto actual.
   * Usar para: products, taxes, product_taxes, transfer_rates
   * Clave del cache: nombre de la DB del tenant (ej: "empresaa_db")
   */
  public getClientForCurrentContext(): ExtendedClient {
    const store = requestContext.getStore();
    const tenantDb = store?.schema; // ej: "empresaa_db"

    // console.log('TENANT DB RESUELTO EN PRISMA SERVICE:', tenantDb);

    if (!tenantDb || tenantDb === 'public') {
      return this.defaultClient;
    }

    return this.getTenantClient(tenantDb);
  }

  /**
   * Retorna el cliente del tenant para un DB name específico.
   * Usar en schedulers que corren fuera de contexto HTTP.
   */
  public getTenantClient(tenantDb: string): ExtendedClient {
    if (!this.tenantClientCache.has(tenantDb)) {
      const { client, pool } = createTenantClient(tenantDb);
      this.tenantClientCache.set(tenantDb, client);
      this.tenantPoolCache.set(tenantDb, pool);
    }

    this.tenantLastUsed.set(tenantDb, Date.now());

    return this.tenantClientCache.get(tenantDb)!;
  }

  /**
   * Cierra y retira de la caché el cliente de un tenant que va a eliminarse.
   * Así el pool local deja de conservar conexiones a una base que ya no existe.
   */
  public async closeTenantClient(tenantDb: string): Promise<void> {
    const client = this.tenantClientCache.get(tenantDb);
    const pool = this.tenantPoolCache.get(tenantDb);
    this.tenantClientCache.delete(tenantDb);
    this.tenantPoolCache.delete(tenantDb);
    this.tenantLastUsed.delete(tenantDb);

    if (!client && !pool) return;

    let disconnectError: unknown;
    try {
      if (client) await (client as unknown as PrismaClient).$disconnect();
    } catch (error) {
      disconnectError = error;
    }

    try {
      if (pool) await pool.end();
    } catch (error) {
      if (!disconnectError) disconnectError = error;
    }

    if (disconnectError) {
      throw disconnectError;
    }
  }

  /**
   * Ejecuta trabajo de background con un cliente que no queda en la caché web.
   * Evita que un scheduler que recorre todas las empresas mantenga un cliente
   * Prisma pesado por cada tenant hasta que venza el TTL.
   */
  public async withTemporaryTenantClient<T>(
    tenantDb: string,
    work: (client: ExtendedClient) => Promise<T>,
    preflight?: { needed: (pool: Pool) => Promise<boolean>; empty: T },
  ): Promise<T> {
    const pool = createTenantPool(tenantDb);
    this.temporaryPools.add(pool);
    let client: ExtendedClient | undefined;
    try {
      if (preflight && !(await preflight.needed(pool))) {
        this.temporary.skipped++;
        return preflight.empty;
      }
      client = createTenantClient(tenantDb, pool).client;
      this.temporary.created++;
      this.temporary.active++;
      return await work(client);
    } finally {
      try {
        try {
          if (client) await (client as unknown as PrismaClient).$disconnect();
        } finally {
          await pool.end();
        }
        if (client) this.temporary.closed++;
      } catch (error) {
        this.temporary.closeFailures++;
        throw error;
      } finally {
        if (client) this.temporary.active--;
        this.temporaryPools.delete(pool);
      }
    }
  }

  /**
   * Métricas agregadas para diagnosticar consumo de memoria y conexiones.
   * No expone nombres de bases ni credenciales, por lo que también puede
   * registrarse temporalmente en producción.
   */
  public getPoolDiagnostics() {
    const tenantPools = [...this.tenantPoolCache.values()];
    const temporaryPools = [...this.temporaryPools];
    const now = Date.now();
    const idleSeconds = [...this.tenantLastUsed.values()].map((lastUsed) =>
      Math.max(0, Math.round((now - lastUsed) / 1000)),
    );
    const sum = (selector: (pool: Pool) => number) => tenantPools.reduce((total, pool) => total + selector(pool), 0);

    return {
      tenantClients: this.tenantClientCache.size,
      temporaryClients: { ...this.temporary },
      temporaryPools: {
        active: temporaryPools.length,
        total: temporaryPools.reduce((n, pool) => n + pool.totalCount, 0),
        idle: temporaryPools.reduce((n, pool) => n + pool.idleCount, 0),
        waiting: temporaryPools.reduce((n, pool) => n + pool.waitingCount, 0),
      },
      tenantClientCacheMax: this.tenantClientCacheMax,
      tenantClientTtlSeconds: Math.round(this.tenantIdleTtlMs / 1000),
      oldestTenantIdleSeconds: idleSeconds.length ? Math.max(...idleSeconds) : null,
      newestTenantIdleSeconds: idleSeconds.length ? Math.min(...idleSeconds) : null,
      publicPool: {
        total: this.defaultPool.totalCount,
        idle: this.defaultPool.idleCount,
        waiting: this.defaultPool.waitingCount,
      },
      tenantPools: {
        total: sum((pool) => pool.totalCount),
        idle: sum((pool) => pool.idleCount),
        waiting: sum((pool) => pool.waitingCount),
      },
    };
  }

  public getRuntimeMemoryDiagnostics() {
    const memory = process.memoryUsage();
    const mb = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;
    return {
      pid: process.pid,
      at: new Date().toISOString(),
      rssMb: mb(memory.rss),
      heapUsedMb: mb(memory.heapUsed),
      heapTotalMb: mb(memory.heapTotal),
      externalMb: mb(memory.external),
      arrayBuffersMb: mb(memory.arrayBuffers),
      prisma: this.getPoolDiagnostics(),
    };
  }

  async onModuleInit() {
    await (this.defaultClient as unknown as PrismaClient).$connect();
    this.cleanupTimer = setInterval(() => {
      void this.releaseIdleTenantClients();
    }, 60_000);
    this.cleanupTimer.unref();
  }

  private async releaseIdleTenantClients() {
    const expiration = Date.now() - this.tenantIdleTtlMs;
    const tenantsByLastUse = [...this.tenantLastUsed.entries()].sort(([, left], [, right]) => left - right);
    let overflow = Math.max(0, tenantsByLastUse.length - this.tenantClientCacheMax);
    let released = 0;
    for (const [tenantDb, lastUsed] of tenantsByLastUse) {
      const pool = this.tenantPoolCache.get(tenantDb);
      const expired = lastUsed <= expiration;
      if ((!expired && overflow === 0) || !pool || pool.waitingCount > 0 || pool.idleCount !== pool.totalCount) {
        continue;
      }

      const client = this.tenantClientCache.get(tenantDb);
      this.tenantClientCache.delete(tenantDb);
      this.tenantPoolCache.delete(tenantDb);
      this.tenantLastUsed.delete(tenantDb);

      try {
        try {
          if (client) await (client as unknown as PrismaClient).$disconnect();
        } finally {
          await pool.end();
        }
        released += 1;
        if (overflow > 0) overflow -= 1;
      } catch (error) {
        this.logger.warn(`No se pudo liberar completamente el cliente inactivo ${tenantDb}: ${String(error)}`);
      }
    }

    if (released > 0) {
      this.logger.log(`Clientes Prisma tenant liberados por inactividad: ${released}`);
    }
  }

  async onModuleDestroy() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    // ✅ Desconectar cliente public
    await (this.defaultClient as unknown as PrismaClient).$disconnect();
    await this.defaultPool.end();

    // ✅ Desconectar todos los clientes tenant
    for (const client of this.tenantClientCache.values()) {
      await (client as unknown as PrismaClient).$disconnect();
    }
    this.tenantClientCache.clear();

    // ✅ Cerrar todos los pools tenant
    for (const pool of this.tenantPoolCache.values()) {
      await pool.end();
    }
    this.tenantPoolCache.clear();
    this.tenantLastUsed.clear();
  }
}
