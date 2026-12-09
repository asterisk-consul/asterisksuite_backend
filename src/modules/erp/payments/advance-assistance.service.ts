import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@/generated/prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { PaymentsService } from './payments.service';
import { DocumentsSalesService } from '../documents-sales/documents_sales.services';
import { DocumentsPurchasesService } from '../documents-purchases/documents_purchases.service';
import { advanceToday, findAdvanceDocuments, isAdvanceReserved } from './advance-eligibility';
import type { AdvanceFollowupDto, AdvanceSelectionDto, ConfirmAdvancePaymentDto } from './dto/advance-assistance.dto';

@Injectable()
export class AdvanceAssistanceService {
  constructor(private readonly db: PrismaService, private readonly payments: PaymentsService,
    private readonly sales: DocumentsSalesService, private readonly purchases: DocumentsPurchasesService) {}
  private get client(): any { return this.db.getClientForCurrentContext(); }

  async available(partyId: string, type: 'PAYMENT' | 'COLLECTION', client = this.client, includeUnassignedNormalPayments = false) {
    return client.$queryRaw(Prisma.sql`
      SELECT p.id,p.number,p.date,p.type,p.payment_mode,p.party_id,p.amount,p.currency_code,p.exchange_rate,p.source_document_id,
        round(p.amount-a.applied,2) AS available,
        coalesce(f.intent,'AVAILABLE') AS intent,f.note,f.review_date,f.eligible_since,
        CASE WHEN a.applied > 0 THEN true ELSE false END AS partially_applied
      FROM tenant.payments p
      LEFT JOIN tenant.payment_advance_followups f ON f.payment_id=p.id
      LEFT JOIN LATERAL(SELECT coalesce(sum(pd.amount_applied),0) AS applied
        FROM tenant.payment_documents pd WHERE pd.payment_id=p.id AND pd.deleted_at IS NULL) a ON true
      WHERE p.party_id=${partyId}::uuid AND p.type::text=${type} AND p.type IN ('PAYMENT','COLLECTION')
        AND p.payment_mode IN ('ADVANCE','NORMAL')
        AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID') AND round(p.amount-a.applied,2)>0.01
        AND (
          (p.payment_mode='ADVANCE' AND (p.source_document_id IS NULL OR EXISTS(SELECT 1 FROM tenant.documents d
          JOIN tenant.document_types dt ON dt.id=d.document_type_id
          WHERE d.id=p.source_document_id AND d.deleted_at IS NULL AND d.status=2
            AND d.party_id=p.party_id AND upper(d.currency_code)=upper(p.currency_code)
            AND dt.category='OPENING_BALANCE' AND dt.direction=-1 AND d.total<0)))
          OR (${includeUnassignedNormalPayments}::boolean AND p.payment_mode='NORMAL' AND p.source_document_id IS NULL
            AND NOT EXISTS(SELECT 1 FROM tenant.payment_documents pd WHERE pd.payment_id=p.id AND pd.deleted_at IS NULL)
            AND NOT EXISTS(SELECT 1 FROM tenant.withholdings w WHERE w.payment_id=p.id AND w.deleted_at IS NULL))
        )
      ORDER BY p.date,p.number,p.id LIMIT 51
    `) as Promise<any[]>;
  }

  async context(partyId: string, type: 'PAYMENT' | 'COLLECTION', documentId?: string, categories?: string[], includeUnassignedNormalPayments = false) {
    if (categories && !categories.length) return { advances: [], documents: [], document_eligible: false, has_more: false };
    const client = this.client;
    const [available, documents] = await Promise.all([
      this.available(partyId, type, client, includeUnassignedNormalPayments),
      findAdvanceDocuments(client, partyId, type, { limit: 100, documentId, includeDraft: Boolean(documentId), categories }),
    ]);
    const target = documentId ? documents.find(d => d.id === documentId) : null;
    return {
      advances: available.slice(0, 50).map(p => {
        const isAdvance = p.payment_mode === 'ADVANCE';
        const usable = !isAdvance || !isAdvanceReserved(p);
        const preview = target ? this.payments.previewAdvanceForDocument(p, target, Number(target.pending_amount)) : null;
        const hasDocuments = documents.some(d => this.payments.previewAdvanceForDocument(p, d, Number(d.pending_amount)).compatible);
        return { ...p, amount: Number(p.amount), available: Number(p.available), usable,
          state: !usable ? p.intent : p.partially_applied ? 'PARTIAL' : isAdvance ? hasDocuments ? 'READY' : 'WAITING' : 'UNASSIGNED',
          factor: preview?.factor ?? null,
          max_payment_amount: usable && preview?.compatible
            ? Math.min(Number(p.available), preview.max_payment_amount) : 0 };
      }),
      documents: documents.map(d => ({ ...d, total: Number(d.total), paid_amount: Number(d.paid_amount),
        credited_amount: Number(d.credited_amount), pending_amount: Number(d.pending_amount),
        exchange_rate: d.exchange_rate == null ? null : Number(d.exchange_rate) })),
      document_eligible: Boolean(target),
      has_more: available.length > 50 || documents.length === 100,
    };
  }

  async followup(paymentId: string, dto: AdvanceFollowupDto, userId: string, transactionClient?: any) {
    const write = async (tx: any) => {
      await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id=${paymentId}::uuid FOR UPDATE`;
      const p = await tx.payments.findFirst({ where: { id: paymentId, deleted_at: null } });
      if (!p || p.payment_mode !== 'ADVANCE' || !['DRAFT','CONFIRMED','PAID'].includes(p.status)) {
        throw new BadRequestException('El movimiento no es un anticipo activo');
      }
      const sum = await tx.payment_documents.aggregate({ where: { payment_id: paymentId, deleted_at: null }, _sum: { amount_applied: true } });
      if (Number(p.amount) - Number(sum._sum.amount_applied ?? 0) <= 0.01) throw new BadRequestException('El anticipo ya esta completamente aplicado');
      const note = dto.note?.trim() || null;
      if (dto.intent !== 'AVAILABLE' && !note) throw new BadRequestException('Indica el motivo de la reserva o revision');
      if (dto.intent === 'RESERVED' && (!dto.review_date || !/^\d{4}-\d{2}-\d{2}$/.test(dto.review_date) || dto.review_date <= advanceToday())) {
        throw new BadRequestException('La reserva necesita una fecha de revision posterior a hoy');
      }
      const data = { intent: dto.intent, note, review_date: dto.intent === 'RESERVED' ? new Date(`${dto.review_date}T00:00:00.000Z`) : null,
        eligible_since: null, updated_by: userId };
      const result = await tx.payment_advance_followups.upsert({ where: { payment_id: paymentId },
        create: { payment_id: paymentId, ...data }, update: data });
      await tx.user_notifications.deleteMany({ where: { type: 'ADVANCE_REMINDER', target_id: paymentId } });
      return result;
    };
    return transactionClient ? write(transactionClient) : this.client.$transaction(write);
  }

  async confirmPayment(paymentId: string, dto: ConfirmAdvancePaymentDto, userId: string) {
    const p = await this.client.payments.findFirst({ where: { id: paymentId, deleted_at: null }, select: { payment_mode: true } });
    if (!p) throw new NotFoundException('Pago no encontrado');
    if (p.payment_mode !== 'ADVANCE') {
      if (dto.applications?.length || dto.followup) throw new BadRequestException('Las sugerencias solo corresponden a anticipos');
      return this.payments.confirm(paymentId, userId);
    }
    if (dto.applications?.length && dto.followup?.intent && dto.followup.intent !== 'AVAILABLE') {
      throw new BadRequestException('Elegí aplicar o reservar el anticipo, no ambas acciones');
    }
    await this.payments.confirm(paymentId, userId, { after: async tx => {
      if (dto.followup) await this.followup(paymentId, dto.followup, userId, tx);
      if (dto.applications?.length) await this.payments.applyAdvance(paymentId, { applications: dto.applications }, userId, tx);
    } });
    return this.payments.findOne(paymentId);
  }

  async applyToDocument(documentId: string, selections: AdvanceSelectionDto[], userId: string, tx: any) {
    for (const row of [...selections].sort((a,b) => a.payment_id.localeCompare(b.payment_id))) {
      await this.payments.applyAdvance(row.payment_id, { document_id: documentId, amount: row.amount }, userId, tx);
    }
  }

  async lockSelections(selections: AdvanceSelectionDto[], tx: any) {
    if (!selections.length || selections.length > 20 || new Set(selections.map(s => s.payment_id.toLowerCase())).size !== selections.length) {
      throw new BadRequestException('Selecciona entre 1 y 20 anticipos sin repetir');
    }
    for (const row of [...selections].sort((a,b) => a.payment_id.localeCompare(b.payment_id))) {
      await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id=${row.payment_id}::uuid FOR UPDATE`;
    }
  }

  async documentAction(documentId: string, selections: AdvanceSelectionDto[], userId: string, confirm: boolean, canUpdatePrices = false) {
    const d = await this.client.documents.findFirst({ where: { id: documentId, deleted_at: null },
      select: { status: true, document_types: { select: { category: true, direction: true } } } });
    if (!d || d.document_types?.category !== 'INVOICE') throw new BadRequestException('Selecciona una factura activa');
    if (confirm) {
      const hooks = { before: (tx: any) => this.lockSelections(selections, tx),
        after: (tx: any) => this.applyToDocument(documentId, selections, userId, tx) };
      return d.document_types.direction === 1
        ? this.sales.confirm(documentId, userId, undefined, false, canUpdatePrices, hooks)
        : this.purchases.confirm(documentId, userId, undefined, hooks);
    }
    await this.client.$transaction(async (tx: any) => {
      await this.lockSelections(selections, tx);
      await this.applyToDocument(documentId, selections, userId, tx);
    }, { timeout: 15_000 });
    return { applied: true };
  }

  async settings() {
    return await this.client.treasury_advance_settings.findUnique({ where: { settings_key: 'default' } })
      ?? { reminders_enabled: true, reminder_days: 7 };
  }
  async updateSettings(dto: { reminders_enabled: boolean; reminder_days: number }, userId: string) {
    const result = await this.client.treasury_advance_settings.upsert({ where: { settings_key: 'default' },
      create: { settings_key: 'default', ...dto, updated_by: userId }, update: { ...dto, updated_by: userId } });
    if (!dto.reminders_enabled) await this.client.user_notifications.deleteMany({ where: { type: 'ADVANCE_REMINDER' } });
    return result;
  }
}
