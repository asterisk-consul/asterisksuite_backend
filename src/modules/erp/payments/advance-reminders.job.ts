import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { Prisma } from '@/generated/prisma/client';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { DocumentAccessService } from '@/access-control/services/document-access.service';
import { findAdvanceDocuments, isAdvanceReserved } from './advance-eligibility';

export class AdvanceRemindersJob {
  private readonly logger = new Logger('AdvanceRemindersScheduler');
  constructor(private readonly db: PrismaService, private readonly modules: PlatformModulesService) {}

  async run() {
    const started = Date.now();
    let processed = 0;
    let failed = 0;
    let pendingMigration = 0;
    this.logger.log(JSON.stringify({ event: 'advance_reminders_start', runtime: this.db.getRuntimeMemoryDiagnostics() }));
    try {
      const only = (process.env.SCHEDULER_TENANT_DATABASES ?? '').split(',').map(s => s.trim()).filter(Boolean);
      const publicClient = this.db.getDefaultClient();
      let afterId: string | undefined;
      while (true) {
        const companies = await publicClient.companies.findMany({ where: { deleted_at: null,
          schema_name: only.length ? { in: only } : { not: null }, ...(afterId ? { id: { gt: afterId } } : {}) },
          select: { id: true, schema_name: true }, take: 100, orderBy: { id: 'asc' } });
        if (!companies.length) break;
        for (const company of companies) {
          if (!company.schema_name) continue;
          try {
            if (!await this.modules.hasModuleOrLegacyAccess(company.id, 'TREASURY')) continue;
            const before = Number(process.env.MEMORY_DIAGNOSTICS_INTERVAL_MS) >= 10_000
              ? this.db.getRuntimeMemoryDiagnostics() : undefined;
            await this.db.withTemporaryTenantClient(company.schema_name, client => this.processTenant(client, company.id));
            processed++;
            if (before) this.logger.log(JSON.stringify({
              event: 'scheduler_tenant_complete', scheduler: 'advance_reminders', index: processed,
              before, runtime: this.db.getRuntimeMemoryDiagnostics(),
            }));
          } catch (e: any) {
            if (['P2021','P2022'].includes(e?.code) || ['42P01','42703'].includes(e?.meta?.driverAdapterError?.cause?.originalCode)) {
              pendingMigration++;
              this.logger.warn(`Anticipos: migración pendiente en empresa ${company.id}`);
            } else {
              failed++;
              this.logger.error(`Anticipos: error en empresa ${company.id}`, e);
            }
          }
        }
        afterId = companies.at(-1)!.id;
      }
    } catch (error) {
      failed++;
      throw error;
    } finally {
      this.logger.log(JSON.stringify({ event: 'advance_reminders_complete', processed, failed, pendingMigration, durationMs: Date.now() - started, runtime: this.db.getRuntimeMemoryDiagnostics() }));
    }
    if (failed) throw new Error(`No se pudieron revisar los anticipos en ${failed} empresa(s)`);
  }

  async processTenant(client: any, companyId: string, now = new Date()) {
    const settings = await client.treasury_advance_settings.findUnique({ where: { settings_key: 'default' } });
    // No crear avisos en instalaciones todavía sin configurar/migrar.
    if (!settings?.reminders_enabled) {
      await client.user_notifications.deleteMany({ where: { type: 'ADVANCE_REMINDER' } });
      return;
    }
    const publicClient = this.db.getDefaultClient();
    // Los helpers de permisos usan exclusivamente este cliente temporal; no abren otro pool.
    const scopedDb = { getClientForCurrentContext: () => client } as PrismaService;
    const permissions = new PermissionContextBuilder(scopedDb);
    const access = new DocumentAccessService(scopedDb, permissions);
    let cursor: string | undefined;
    while (true) {
      const page = await client.payments.findMany({ where: { payment_mode: 'ADVANCE', deleted_at: null,
        status: { in: ['CONFIRMED','PAID'] }, party_id: { not: null }, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: { id: true }, orderBy: { id: 'asc' }, take: 50 });
      if (!page.length) break;
      for (const { id } of page) {
        await client.$transaction(async (tx: any) => {
          await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id=${id}::uuid FOR UPDATE`;
          const p = await tx.payments.findUnique({ where: { id }, include: { advance_followup: true } });
          if (!p || p.deleted_at || !['CONFIRMED','PAID'].includes(p.status)) return;
          const applied = await tx.payment_documents.aggregate({ where: { payment_id: id, deleted_at: null }, _sum: { amount_applied: true } });
          if (p.source_document_id) {
            const source = await tx.documents.findFirst({ where: { id: p.source_document_id, deleted_at: null, status: 2, party_id: p.party_id, currency_code: p.currency_code, total: { lt: 0 },
              document_types: { category: 'OPENING_BALANCE', direction: -1 } }, select: { id: true } });
            if (!source) {
              await tx.payment_advance_followups.updateMany({ where: { payment_id: id }, data: { eligible_since: null } });
              await tx.user_notifications.deleteMany({ where: { type: 'ADVANCE_REMINDER', target_id: id } });
              return;
            }
          }
          const available = Math.round((Number(p.amount) - Number(applied._sum.amount_applied ?? 0)) * 100) / 100;
          const documents = available > 0.01 && !isAdvanceReserved(p.advance_followup)
            ? await findAdvanceDocuments(tx, p.party_id, p.type, { limit: 1, payment: p }) : [];
          if (!documents.length) {
            await tx.payment_advance_followups.updateMany({ where: { payment_id: id }, data: { eligible_since: null } });
            await tx.user_notifications.deleteMany({ where: { type: 'ADVANCE_REMINDER', target_id: id } });
            return;
          }
          const since = p.advance_followup?.eligible_since ?? now;
          await tx.payment_advance_followups.upsert({ where: { payment_id: id }, create: { payment_id: id, eligible_since: since }, update: { eligible_since: since } });
          if (now.getTime() - new Date(since).getTime() < settings.reminder_days * 86_400_000) return;
          const creator = p.created_by ? await publicClient.company_users.findFirst({ where: { company_id: companyId, user_id: p.created_by,
            user: { active: true, deleted_at: null } }, select: { user_id: true, role: true } }) : null;
          const fallback = await publicClient.company_users.findMany({ where: { company_id: companyId,
            role: { in: ['OWNER','ADMIN'] }, user: { active: true, deleted_at: null } }, select: { user_id: true, role: true }, orderBy: { user_id: 'asc' }, take: 2 });
          const audience = [...(creator ? [creator] : []), ...fallback.filter(m => m.user_id !== creator?.user_id)];
          const recipients: string[] = [];
          for (const member of audience) {
            const ctx = member.role === 'OWNER' ? null : await permissions.build(member.user_id);
            if (ctx && (!ctx.can('payments.read') || !ctx.can('payments.update'))) continue;
            const categories = await access.allowedCategories(member.user_id, member.role, p.type === 'COLLECTION' ? 'sales' : 'purchases', 'read');
            if (categories && !categories.length) continue;
            if (categories && !(await findAdvanceDocuments(tx, p.party_id, p.type, { limit: 1, categories, payment: p })).length) continue;
            recipients.push(member.user_id);
            const days = Math.floor((now.getTime() - new Date(since).getTime()) / 86_400_000);
            const amount = Number(available).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            await tx.$executeRaw(Prisma.sql`INSERT INTO tenant.user_notifications
              (id,recipient_user_id,type,title,message,target_path,target_type,target_id,created_at)
              VALUES (${randomUUID()}::uuid,${member.user_id}::uuid,'ADVANCE_REMINDER',${`Anticipo #${p.number} listo para asociar`},
                ${`Lleva ${days} días con comprobantes compatibles. Disponible: ${p.currency_code} ${amount}.`},
                ${`/erp/treasury/payments/${id}?apply=1`},'PAYMENT',${id}::uuid,${now})
              ON CONFLICT (recipient_user_id,type,target_id) WHERE type='ADVANCE_REMINDER'
              DO UPDATE SET title=excluded.title,message=excluded.message,target_path=excluded.target_path`);
            if (member.user_id === creator?.user_id) break;
          }
          await tx.user_notifications.deleteMany({ where: { type: 'ADVANCE_REMINDER', target_id: id, recipient_user_id: { notIn: recipients } } });
        }, { timeout: 15_000 });
      }
      cursor = page.at(-1)!.id;
    }
    await client.$executeRaw`DELETE FROM tenant.user_notifications n WHERE n.type='ADVANCE_REMINDER' AND NOT EXISTS
      (SELECT 1 FROM tenant.payments p WHERE p.id=n.target_id AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID'))`;
  }
}
