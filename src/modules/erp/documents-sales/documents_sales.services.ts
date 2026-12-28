// src/modules/erp/documents-sales/documents_sales.service.ts

import { Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';

import { PrismaService } from '@/prisma/prisma.service';
import { parseLocalDateTime, today } from '@/common/utils/dates';
import {
  dateFilter,
  numberFilter,
  parseServerTableFilters,
  stringFilter,
} from '@/common/utils/server-table-filters';

import { CreateDocumentDto } from '../documents/dto/create-document.dto';

import { UpdateDocumentDto } from '../documents/dto/update-document.dto';

import { DocumentsSalesTotalsService } from './documents-sales-totals.service';

import { CurrentAccountsService } from '../current-accounts/current-accounts.service';

import { TaxResolutionService } from '../tax-engine/services/tax-resolution.service';

import { TaxCalculationService } from '../tax-engine/services/tax-calculation.service';

import { CurrencyConversionService } from '../currencies/currency-conversion.service';

import { FiscalValidationService } from '@/common/services/fiscal-validation.service';
import { ProductPartyPricingService } from '../pricing/product-party-pricing/product-party-pricing.service';
import { SalesCommercialFlowService } from './sales-commercial-flow.service';
import { getOrderReplacement, lockInvoiceOrder, refreshInvoicedQuantities } from './sales-order-invoicing';
import { FiscalAuthorizationsService } from '../fiscal-authorizations/fiscal-authorizations.service';
import { StockReservationsService } from './stock-reservations.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { WhatsAppNotificationsService } from '@/modules/notifications/whatsapp-notifications.service';
import { getCancelledDocumentStatus, getStatusLabel, type DocumentStatusExclusion } from '../documents/types/document-statuses';
import { assertCanTrashCancelledNote } from '../documents/utils/orphan-note-trash';
import {
  getSalesCreditNoteTotalsByInvoice,
  getSalesCreditNoteTotalsByOperation,
} from '../documents/utils/credit-note-balance';
import { getDocumentBalanceAdjustmentTotals } from '../current-accounts/document-balance-adjustments';

import { getCurrentCompanyId } from '@/common/context/request-context.helpers';

import { ItemInput } from './interfaces/item-input.interface';

import type { TaxContext } from '../tax-engine/interfaces/tax-context.interface';

import { Prisma } from '@/generated/prisma/client';

const STATUS_DRAFT = 0;

const STATUS_PENDING = 1;

const STATUS_CONFIRMED = 2;

const STATUS_CANCELLED = 3;

function orderFlowStatusWhere(deliveryStatus: string) {
  const activeOrderStatuses = [1, 2, 3, 6];
  const statusesWithHigherDisplayPriority = [0, 4, 5, 7, 8];

  if (deliveryStatus === 'PENDING') {
    return {
      status: { in: activeOrderStatuses },
      OR: [
        { commercial_operation: { is: { delivery_status: 'PENDING' } } },
        { commercial_operation: { is: null } },
      ],
    };
  }

  return {
    status: { notIn: statusesWithHigherDisplayPriority },
    commercial_operation: { is: { delivery_status: deliveryStatus } },
  };
}

@Injectable()
export class DocumentsSalesService {
  private readonly logger = new Logger(DocumentsSalesService.name);

  constructor(
    private readonly db: PrismaService,

    private readonly totalsService: DocumentsSalesTotalsService,

    private readonly currentAccountsService: CurrentAccountsService,

    private readonly commercialFlow: SalesCommercialFlowService,

    private readonly taxResolution: TaxResolutionService,

    private readonly taxCalculation: TaxCalculationService,

    private readonly conversionService: CurrencyConversionService,

    private readonly fiscalValidation: FiscalValidationService,

    private readonly productPartyPricing: ProductPartyPricingService,

    private readonly fiscalAuthorizations: FiscalAuthorizationsService,

    private readonly stockReservations: StockReservationsService,

    private readonly notifications: NotificationsService,

    private readonly whatsAppNotifications: WhatsAppNotificationsService,
  ) {}

  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  async findInvoiceReferences(page = 1, pageSize = 50, search?: string, userId?: string) {
    const safePage = Math.max(1, Math.trunc(Number.isFinite(page) ? page : 1));
    const safePageSize = Math.min(100, Math.max(1, Math.trunc(Number.isFinite(pageSize) ? pageSize : 50)));
    const normalizedSearch = search?.trim();
    const and: any[] = [];
    if (normalizedSearch) {
      const searchConditions: any[] = [
          { descrip: { contains: normalizedSearch, mode: 'insensitive' } },
          { ref: { contains: normalizedSearch, mode: 'insensitive' } },
          { business_parties: { name: { contains: normalizedSearch, mode: 'insensitive' } } },
          ...(/^\d+$/.test(normalizedSearch) ? [{ number: Number(normalizedSearch) }] : []),
      ];
      and.push({ OR: searchConditions });
    }
    if (userId) and.push({ OR: [{ assigned_to: userId }, { assigned_to: null, created_by: userId }] });
    const where: any = {
      deleted_at: null,
      status: 2,
      document_types: { category: 'INVOICE', direction: 1 },
      ...(and.length ? { AND: and } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.documents.findMany({
        where,
        select: {
          id: true,
          number: true,
          date: true,
          total: true,
          paid_amount: true,
          party_id: true,
          currency_code: true,
          ref: true,
          descrip: true,
          document_types: { select: { code: true } },
          business_parties: {
            select: {
              id: true,
              name: true,
              type: true,
              business_names: true,
              email: true,
              tax_id: true,
              vat_condition: true,
              exemption_rate: true,
              active: true,
              roles: { select: { id: true, role: true, active: true } },
            },
          },
        },
        orderBy: [{ date: 'desc' }, { number: 'desc' }],
        skip: (safePage - 1) * safePageSize,
        take: safePageSize,
      }),
      this.prisma.documents.count({ where }),
    ]);
    return {
      items,
      pagination: { page: safePage, pageSize: safePageSize, total, pageCount: Math.ceil(total / safePageSize) },
    };
  }

  async findInvoiceReference(id: string, userId?: string) {
    const where: any = {
      id,
      deleted_at: null,
      status: STATUS_CONFIRMED,
      document_types: { category: 'INVOICE', direction: 1 },
      ...(userId ? { OR: [{ assigned_to: userId }, { assigned_to: null, created_by: userId }] } : {}),
    };
    const invoice = await this.prisma.documents.findFirst({
      where,
      select: {
        id: true,
        number: true,
        date: true,
        total: true,
        paid_amount: true,
        party_id: true,
        currency_code: true,
        ref: true,
        descrip: true,
        commercial_adjustments: true,
        document_types: { select: { code: true } },
        business_parties: {
          select: {
            id: true,
            name: true,
            type: true,
            business_names: true,
            email: true,
            tax_id: true,
            vat_condition: true,
            exemption_rate: true,
            active: true,
            roles: { select: { id: true, role: true, active: true } },
          },
        },
        document_items: {
          where: { deleted_at: null },
          select: {
            id: true,
            product_id: true,
            variant_id: true,
            quantity: true,
            quantity_invoiced: true,
            unit_price: true,
            original_unit_price: true,
            discount_percentage: true,
            products: { select: { name: true } },
            product_variants: { select: { name: true } },
          },
        },
        commercial_operation: {
          select: {
            payment_document_basis: true,
            ordered_total: true,
            paid_total: true,
            id: true,
          },
        },
      },
    });
    if (!invoice) throw new NotFoundException('Factura confirmada no encontrada');
    const directCredits = await getSalesCreditNoteTotalsByInvoice(this.prisma, [invoice.id]);
    const operationCredits = invoice.commercial_operation
      ? await getSalesCreditNoteTotalsByOperation(this.prisma, [invoice.commercial_operation.id])
      : new Map<string, number>();
    const creditedAmount = directCredits.get(invoice.id) ?? 0;
    const adjustmentTotals = await getDocumentBalanceAdjustmentTotals(this.prisma, [invoice.id]);
    const adjustedAmount = adjustmentTotals.get(invoice.id) ?? 0;
    const invoicePending = Math.max(0, Number(invoice.total) - Number(invoice.paid_amount) - creditedAmount - adjustedAmount);
    const operation = invoice.commercial_operation;
    const usesOperationBalance = operation && operation.payment_document_basis !== 'INVOICE';
    const operationPending = usesOperationBalance
      ? Math.max(
          0,
          Number(operation.ordered_total)
            - Number(operation.paid_total)
            - (operationCredits.get(operation.id) ?? 0),
        )
      : invoicePending;

    return {
      ...invoice,
      credited_amount: creditedAmount,
      adjusted_amount: adjustedAmount,
      pending_amount: usesOperationBalance ? Math.min(invoicePending, operationPending) : invoicePending,
    };
  }

  private carryCommercialAdjustments(source: any, targetType: any, targetItems: ItemInput[]) {
    const sourceAdjustments = Array.isArray(source?.commercial_adjustments) ? source.commercial_adjustments : [];
    if (!sourceAdjustments.length) return { adjustments: [], netDiscount: 0, taxReduction: 0, totalReduction: 0 };
    if (!targetType?.accepts_commercial_adjustments) {
      throw new BadRequestException('El documento de destino no acepta los conceptos comerciales del documento de origen. Activá la opción en su configuración.');
    }

    const itemBase = (item: any) => Number(item.quantity ?? 0)
      * Number(item.original_unit_price ?? item.unit_price ?? 0)
      * (1 - Number(item.discount_percentage ?? 0) / 100);
    const sourceBase = (source.document_items ?? []).reduce((sum: number, item: any) => sum + itemBase(item), 0);
    const targetBase = targetItems.reduce((sum, item) => sum + itemBase(item), 0);
    const ratio = sourceBase > 0 ? Math.min(1, targetBase / sourceBase) : 1;
    const scale = (value: unknown) => Number(value ?? 0) * ratio;
    const adjustments = sourceAdjustments.map((adjustment: any) => ({
      concept: adjustment.concept,
      value_type: adjustment.value_type,
      basis: adjustment.basis,
      value: adjustment.value_type === 'AMOUNT' ? scale(adjustment.value) : Number(adjustment.value),
      base_amount: scale(adjustment.base_amount),
      calculated_amount: scale(adjustment.calculated_amount),
      net_discount: scale(adjustment.net_discount),
      tax_reduction: scale(adjustment.tax_reduction),
      total_reduction: scale(adjustment.total_reduction),
    }));

    return {
      adjustments,
      netDiscount: adjustments.reduce((sum: number, item: any) => sum + item.net_discount, 0),
      taxReduction: adjustments.reduce((sum: number, item: any) => sum + item.tax_reduction, 0),
      totalReduction: adjustments.reduce((sum: number, item: any) => sum + item.total_reduction, 0),
    };
  }

  private applyCommercialReductions(totals: any, carried: ReturnType<DocumentsSalesService['carryCommercialAdjustments']>) {
    return {
      ...totals,
      subtotal: Math.max(0, Number(totals.subtotal) - carried.netDiscount),
      taxable_base: Math.max(0, Number(totals.taxable_base) - carried.netDiscount),
      total_taxes: Math.max(0, Number(totals.total_taxes) - carried.taxReduction),
      total: Math.max(0, Number(totals.total) - carried.totalReduction),
    };
  }

  getSalesOrderAvailability(id: string) {
    return this.stockReservations.getSalesOrderAvailability(id);
  }

  private deliveryBlockedMessage(operation: any) {
    const missing: string[] = [];
    const orderedTotal = Number(operation?.ordered_total ?? 0);
    const paidTotal = Number(operation?.paid_total ?? 0);
    const requiredPercentage = Number(operation?.delivery_payment_percentage ?? 0);
    const paidPercentage = orderedTotal > 0 ? (paidTotal / orderedTotal) * 100 : 100;

    if (operation?.require_payment_for_delivery && paidPercentage + 0.0001 < requiredPercentage) {
      const current = paidPercentage.toLocaleString('es-AR', { maximumFractionDigits: 2 });
      const required = requiredPercentage.toLocaleString('es-AR', { maximumFractionDigits: 2 });
      missing.push(`se cobró el ${current}% y se requiere el ${required}%`);
    }
    if (operation?.require_invoice_for_delivery && Number(operation?.invoiced_total ?? 0) <= 0) {
      missing.push('todavía no hay una factura asociada');
    }

    return missing.length
      ? `No se puede crear el remito: ${missing.join(' y ')}.`
      : 'No se puede crear el remito porque la operación todavía no está habilitada para entregar.';
  }

  // ─────────────────────────────────────────────
  // RESOLVE SEQUENCE (3-tier: user override > junction table > legacy FK)
  // ─────────────────────────────────────────────
  private async resolveSequence(
    documentTypeId: string,
    userOverrideId: string | null | undefined,
    legacyFallbackId: string | null,
    tx: any,
  ): Promise<string | null> {
    // 1. Override explícito del usuario
    if (userOverrideId) {
      const seq = await tx.document_sequences.findUnique({
        where: { id: userOverrideId, active: true, deleted_at: null },
      });
      if (seq) {
        const linked = await tx.document_type_sequences.findFirst({
          where: { document_type_id: documentTypeId, sequence_id: seq.id },
          select: { id: true },
        });
        if (linked || legacyFallbackId === seq.id) return seq.id;
      }

      // An explicit choice must never be silently replaced by the sequence on
      // document_types: that would number the document with a different PV.
      throw new BadRequestException('La secuencia seleccionada no está activa o no corresponde al tipo de documento');
    }

    // 2. Junction table: priorizar is_default, sino primera vinculada
    const linked = await tx.document_type_sequences.findMany({
      where: {
        document_type_id: documentTypeId,
        document_sequences: { active: true, deleted_at: null },
      },
      orderBy: { is_default: 'desc' },
    });
    if (linked.length > 0) return linked[0].sequence_id;

    // 3. Fallback: legacy FK en document_types
    return legacyFallbackId ?? null;
  }

  // ─────────────────────────────────────────────
  // CREATE
  // ─────────────────────────────────────────────
  private async validateRequiredOrderDeliveryAddress(address?: string | null) {
    const settings = await this.prisma.sales_flow_settings.findUnique({
      where: { settings_key: 'default' },
    });
    if ((settings as any)?.require_order_delivery_address && !address?.trim()) {
      throw new BadRequestException('Completá la dirección de entrega de la Orden de Venta según el Circuito de ventas');
    }
  }

  private normalizeDeliveryPhones(phones?: unknown, legacyPhone?: unknown): string[] {
    const source = Array.isArray(phones)
      ? phones
      : typeof legacyPhone === 'string' && legacyPhone.trim()
        ? [legacyPhone]
        : [];
    const normalized = source
      .map((phone) => typeof phone === 'string' ? phone.trim() : '')
      .filter(Boolean);

    if (normalized.length > 10) {
      throw new BadRequestException('Podés cargar hasta 10 teléfonos de entrega.');
    }
    if (normalized.some((phone) => phone.length > 30)) {
      throw new BadRequestException('Cada teléfono de entrega admite hasta 30 caracteres.');
    }

    return normalized;
  }

  private hasOrderDeliveryInformation(delivery: any): boolean {
    return [
      delivery?.delivery_address,
      delivery?.delivery_contact,
      delivery?.delivery_phone,
      ...(Array.isArray(delivery?.delivery_phones) ? delivery.delivery_phones : []),
      delivery?.delivery_time,
      delivery?.delivery_instructions,
      delivery?.transport_provider,
      delivery?.confirmed_delivery_date,
    ].some((value) => String(value ?? '').trim() !== '');
  }

  private documentTargetPath(documentId: string, category?: string, direction?: number) {
    return category === 'REMITO' && Number(direction) === 1
      ? `/erp/remitos/${documentId}`
      : `/erp/sales/${documentId}`;
  }

  private async recordDocumentActivity(
    tx: any,
    document: {
      id: string;
      number: number;
      status?: number;
      auditor_user_id?: string | null;
      document_types?: { category?: string | null; direction?: number | null; description?: string | null } | null;
    },
    input: {
      eventType: string;
      message: string;
      actorUserId?: string | null;
      notificationTitle?: string;
      fromStatus?: number | null;
      toStatus?: number | null;
    },
  ) {
    return this.notifications.createDocumentActivity({
      tx,
      documentId: document.id,
      auditorUserId: document.auditor_user_id,
      actorUserId: input.actorUserId,
      eventType: input.eventType,
      message: input.message,
      notificationTitle: input.notificationTitle,
      targetPath: this.documentTargetPath(
        document.id,
        document.document_types?.category ?? undefined,
        document.document_types?.direction ?? undefined,
      ),
      fromStatus: input.fromStatus,
      toStatus: input.toStatus,
    });
  }

  private async recordStatusChange(tx: any, document: any, newStatus: number, actorUserId?: string) {
    if (document.status === newStatus) return;
    const category = document.document_types?.category ?? '';
    const label = document.document_types?.description ?? 'Documento';
    const message = `${label} N.º ${document.number}: ${getStatusLabel(category, document.status)} → ${getStatusLabel(category, newStatus)}.`;
    await this.recordDocumentActivity(tx, document, {
      eventType: 'STATUS_CHANGED',
      message,
      actorUserId,
      notificationTitle: 'Cambió el estado de un documento bajo tu seguimiento',
      fromStatus: document.status,
      toStatus: newStatus,
    });
  }

  private async recordDocumentCreated(tx: any, document: any, actorUserId?: string) {
    const category = document.document_types?.category ?? '';
    const label = document.document_types?.description ?? 'Documento';
    const message = `${label} N.º ${document.number} creado en estado ${getStatusLabel(category, document.status)}.`;
    await this.recordDocumentActivity(tx, document, {
      eventType: 'DOCUMENT_CREATED',
      message,
      actorUserId,
      notificationTitle: 'Nuevo documento en seguimiento',
      toStatus: document.status,
    });
  }

  async listDocumentActivity(documentId: string, userId: string, companyRole?: string) {
    const document = await this.prisma.documents.findFirst({
      where: { id: documentId, deleted_at: null },
      select: { auditor_user_id: true },
    });
    if (!document) throw new NotFoundException('Documento no encontrado');
    if (companyRole !== 'OWNER' && document.auditor_user_id !== userId) {
      throw new ForbiddenException('El seguimiento solo está disponible para el auditor asignado y el propietario de la empresa');
    }

    const rows = await this.prisma.document_activity_events.findMany({
      where: { document_id: documentId },
      orderBy: { created_at: 'desc' },
      take: 50,
    });
    const actorIds = [...new Set(rows.map(row => row.actor_user_id).filter(Boolean))] as string[];
    const actors = actorIds.length
      ? await this.db.getDefaultClient().users.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, name: true },
        })
      : [];
    const actorNames = new Map(actors.map(actor => [actor.id, actor.name]));
    return rows.map(row => ({
      ...row,
      actor: row.actor_user_id
        ? { id: row.actor_user_id, name: actorNames.get(row.actor_user_id) ?? 'Usuario' }
        : null,
    }));
  }

  async listSalespeople() {
    const [employees, partners] = await Promise.all([
      this.prisma.employees.findMany({
        where: { is_salesperson: true, is_active: true, deleted_at: null },
        select: { id: true, first_name: true, last_name: true, default_commission_rate: true, commission_base: true },
        orderBy: [{ last_name: 'asc' }, { first_name: 'asc' }],
      }),
      this.prisma.partners.findMany({
        where: {
          deleted_at: null,
          is_active: true,
          partner_kind: 'PARTNER',
          is_salesperson: true,
          party_id: { not: null },
        },
        select: {
          id: true,
          first_name: true,
          last_name: true,
        },
        orderBy: [{ last_name: 'asc' }, { first_name: 'asc' }],
      }),
    ]);
    return [
      ...employees.map((seller: any) => ({
        id: seller.id,
        first_name: seller.first_name,
        last_name: seller.last_name,
        seller_type: 'EMPLOYEE' as const,
      })),
      ...partners.map((seller: any) => ({
        id: seller.id,
        first_name: seller.first_name,
        last_name: seller.last_name,
        seller_type: 'PARTNER' as const,
      })),
    ].sort((a, b) => `${a.last_name} ${a.first_name}`.localeCompare(`${b.last_name} ${b.first_name}`, 'es'));
  }

  async create(dto: CreateDocumentDto, userId?: string) {
    console.log('[SalesService] create() called with dto:', JSON.stringify(dto, null, 2));

    const dtoItems = dto.items ?? [];

    const docType = await this.prisma.document_types.findUnique({
      where: {
        id: dto.document_type_id,
      },

      include: {
        document_sequences: true,
      },
    });

    if (!docType) {
      throw new NotFoundException(
        `El tipo de documento seleccionado (${dto.document_type_id || 'sin ID'}) no existe en la empresa activa`,
      );
    }

    const orderDeliveryPhones = docType.category === 'ORDER'
      ? this.normalizeDeliveryPhones(dto.delivery_phones, dto.delivery_phone)
      : [];

    if (docType.category === 'ORDER' && Number(docType.direction) === 1) {
      await this.validateRequiredOrderDeliveryAddress(dto.delivery_address);
    }

    const isCreditOrDebitNote = ['CREDIT_NOTE', 'DEBIT_NOTE'].includes(docType.category);
    if (isCreditOrDebitNote && !dto.parent_document_id) {
      throw new BadRequestException('La nota de crédito/débito debe crearse desde una factura confirmada');
    }
    if (isCreditOrDebitNote && !dto.party_id) {
      throw new BadRequestException('El cliente se toma de la factura de referencia');
    }

    const resolvedSequenceId = await this.resolveSequence(
      dto.document_type_id,
      dto.document_sequence_id,
      docType.document_sequences?.id ?? null,
      this.prisma,
    );

    let commercialAdjustments = dto.commercial_adjustments ?? [];

    // ─── Validar parent_document_id ───────────
    let inheritedAssignments: { assigned_to: string | null; auditor_user_id: string | null } | null = null;
    let invoiceOrderId: string | undefined;
    if (dto.parent_document_id) {
      const parentDoc = await this.prisma.documents.findUnique({
        where: { id: dto.parent_document_id },
        include: {
          document_types: { select: { category: true, direction: true } },
        },
      });
      if (!parentDoc) {
        throw new BadRequestException('El documento referenciado no existe');
      }
      inheritedAssignments = {
        assigned_to: parentDoc.assigned_to,
        auditor_user_id: parentDoc.auditor_user_id,
      };
      if (parentDoc.status < 1) {
        throw new BadRequestException('El documento referenciado debe estar aprobado');
      }
      const parentCategory = parentDoc.document_types?.category;
      const newCategory = docType.category;
      const isNcNd = ['CREDIT_NOTE', 'DEBIT_NOTE'].includes(newCategory);
      const isInvoice = newCategory === 'INVOICE';
      if (isInvoice && parentCategory === 'ORDER') invoiceOrderId = parentDoc.id;

      if (isNcNd && parentCategory !== 'INVOICE') {
        throw new BadRequestException('Solo se puede referenciar una factura');
      }
      if (isNcNd && parentDoc.status !== STATUS_CONFIRMED) {
        throw new BadRequestException('La nota de crédito/débito debe crearse desde una factura confirmada y activa');
      }
      if (isInvoice && !['ORDER', 'INVOICE'].includes(parentCategory)) {
        throw new BadRequestException('Por configuración, un remito no puede originar una factura');
      }
      if (parentDoc.document_types?.direction !== docType.direction) {
        throw new BadRequestException('El documento referenciado no coincide con la dirección del comprobante');
      }
      if (dto.party_id && parentDoc.party_id && dto.party_id !== parentDoc.party_id) {
        throw new BadRequestException('El cliente/proveedor no coincide con el de la factura referenciada');
      }
      if (isNcNd && (!parentDoc.party_id || dto.party_id !== parentDoc.party_id)) {
        throw new BadRequestException('El cliente de la nota debe coincidir con el de la factura');
      }
      if (dto.commercial_adjustments === undefined && Array.isArray(parentDoc.commercial_adjustments)) {
        commercialAdjustments = (parentDoc.commercial_adjustments as any[]).map((adjustment) => ({
          concept: adjustment.concept,
          value_type: adjustment.value_type,
          basis: adjustment.basis,
          value: Number(adjustment.value),
        }));
      }
    }

    if (commercialAdjustments.length && !docType.accepts_commercial_adjustments) {
      throw new BadRequestException('Este tipo de documento no acepta conceptos comerciales. Activá la opción en su configuración para transferirlos.');
    }

    // ─── Validar contexto fiscal (emisor × receptor) ───────────
    const fiscalCtx = await this.fiscalValidation.resolveFiscalContext({
      direction: 'SALE',
      partyId: dto.party_id,
      documentLetterType: docType.letter_type ?? undefined,
    });

    // ─── Tax Engine: resolver impuestos ──────────────────────────
    console.log('[SalesService] Resolving taxes via Tax Engine...');

    const taxContext: TaxContext = {
      issuerCompanyId: getCurrentCompanyId() ?? '00000000-0000-0000-0000-000000000000',
      issuerVatCondition: fiscalCtx.issuerVatCondition || undefined,
      partnerId: dto.party_id ?? undefined,
      partnerVatCondition: fiscalCtx.partnerVatCondition || undefined,
      documentTypeId: dto.document_type_id,
      documentSequenceId: resolvedSequenceId ?? undefined,
      documentLetterType: docType.letter_type ?? undefined,
      currency: dto.currency_code ?? 'ARS',
      date: dto.date,
      jurisdictionId: dto.fiscal_jurisdiction_id,
      operationType: 'SALE',
      items: dtoItems.map((i) => ({
        productId: i.product_id,
        quantity: Number(i.quantity),
        unitPrice: Number(i.unit_price) * (1 - Math.min(100, Math.max(0, Number(i.discount_percentage ?? 0))) / 100),
      })),
    };

    const resolution = await this.taxResolution.resolve(taxContext);
    const adjustmentCalculation = this.taxCalculation.calculateWithCommercialAdjustments(
      resolution,
      taxContext.items,
      commercialAdjustments,
    );
    const calculation = adjustmentCalculation.calculation;
    const automaticDocumentTaxes = calculation.document.documentTaxes.map((t) => ({ ...t }));
    if (dto.taxes?.some((t) => t.manual && !t.modification_reason?.trim())) {
      throw new BadRequestException('Indicá el motivo de la modificación manual de IIBB');
    }
    for (const override of dto.taxes?.filter((t) => t.manual) ?? []) {
      const calculated = calculation.document.documentTaxes.find((t) => t.tax_id === override.tax_id);
      if (!calculated) continue;
      const delta = Number(override.tax_amount) - calculated.amount;
      calculated.amount = Number(override.tax_amount);
      calculated.rate = Number(override.tax_rate);
      calculated.taxableBase = Number(override.taxable_base);
      calculation.document.totalTaxes += delta;
      calculation.document.total += delta;
    }

    console.log('[SalesService] Tax Engine result:', JSON.stringify(calculation.document, null, 2));

    // ─── Resolver exchange rate ──────────────────────────────────
    const currencyCode = dto.currency_code ?? 'ARS';
    const baseCurrency = await this.conversionService.getBaseCurrency();
    const isBase = currencyCode.toUpperCase() === baseCurrency.code.toUpperCase();

    let exchangeRate = dto.exchange_rate ?? 1;
    let rateType = (dto.rate_type as any) ?? null;

    // For fiscal documents (A/B/C), force OFFICIAL
    if (docType.letter_type && ['A', 'B', 'C'].includes(docType.letter_type)) {
      rateType = 'OFFICIAL';
    }

    if (!isBase && !dto.exchange_rate) {
      const resolved = await this.conversionService.resolveRate(
        currencyCode,
        baseCurrency.code,
        parseLocalDateTime(dto.date),
        rateType,
      );
      exchangeRate = resolved.rate;
      rateType = resolved.rateType;
    }

    // ─── Mapear resultado del Tax Engine a ItemInput[] ──────────
    const items: ItemInput[] = calculation.document.items.map((item, idx) => {
      const convertedUnitPrice = isBase ? null : this.conversionService.convertAmount(item.unitPrice, exchangeRate);
      const convertedPrice = isBase ? null : this.conversionService.convertAmount(item.total, exchangeRate);

      return {
        product_id: item.productId ?? null,
        item_instructions: dtoItems[idx]?.item_instructions?.trim() || null,
        variant_id: dtoItems[idx]?.variant_id ?? null,
        warehouse_id: dtoItems[idx]?.warehouse_id ?? dto.warehouse_id ?? null,
        quantity: item.quantity,
        currency: currencyCode,
        exchange_rate: exchangeRate,
        rate_type: rateType,
        original_unit_price: Number(dtoItems[idx]?.unit_price ?? item.unitPrice),
        unit_price: item.unitPrice,
        discount_percentage: Number(dtoItems[idx]?.discount_percentage ?? 0),
        converted_unit_price: convertedUnitPrice,
        price: item.total,
        commission_base_amount: item.price,
        total: item.total,
        exempt_amount: item.exemptAmount,
        taxable_base: item.taxableBase,
        total_taxes: item.totalTaxes,
        taxes: item.taxes.map((t) => ({
          tax_id: t.tax_id,
          tax_rate: t.rate,
          tax_amount: t.amount,
          converted_tax_amount: isBase ? null : this.conversionService.convertAmount(t.amount, exchangeRate),
          calculation_level: 'line' as const,
          is_included_in_price: t.isIncludedInPrice,
        })),
      };
    });

    const totals = {
      commercial_adjustments: adjustmentCalculation.adjustments,
      subtotal: calculation.document.subtotal,
      exempt_amount: calculation.document.exemptAmount,
      taxable_base: calculation.document.taxableBase,
      total_taxes: calculation.document.totalTaxes,
      total: calculation.document.total,
      documentTaxes: calculation.document.documentTaxes.map((t) => ({
        tax_id: t.tax_id,
        tax_rate: t.rate,
        taxable_base: t.taxableBase,
        tax_amount: t.amount,
        automatic_tax_amount: automaticDocumentTaxes.find((a) => a.tax_id === t.tax_id)?.amount ?? t.amount,
        is_manual: dto.taxes?.some((o) => o.tax_id === t.tax_id && o.manual) ?? false,
        modification_reason: dto.taxes?.find((o) => o.tax_id === t.tax_id && o.manual)?.modification_reason ?? null,
      })),
    };

    // ─── OPENING_BALANCE: usar dto.total directamente ────────────
    if (docType.category === 'OPENING_BALANCE' && dto.total) {
      totals.subtotal = dto.subtotal ?? dto.total;
      totals.total = dto.total;
      totals.exempt_amount = dto.total;
      totals.taxable_base = 0;
      totals.total_taxes = 0;
      totals.documentTaxes = [];
    }

    let createdId = '';

    await this.prisma.$transaction(async (tx) => {
      if (invoiceOrderId) await lockInvoiceOrder(tx, invoiceOrderId, dto.party_id ?? null);
      const sequenceId = await this.resolveSequence(
        dto.document_type_id,
        resolvedSequenceId,
        docType.document_sequences?.id ?? null,
        tx,
      );
      if (sequenceId !== resolvedSequenceId) {
        throw new ConflictException('La secuencia del documento cambió mientras se guardaba. Revisá el punto de venta e intentá nuevamente.');
      }

      const number = await this.getNextNumber(dto.document_type_id, sequenceId, tx);

      const orderFlowSettings = docType.category === 'ORDER' && Number(docType.direction) === 1
        ? await tx.sales_flow_settings.upsert({
            where: { settings_key: 'default' },
            update: {},
            create: { settings_key: 'default' },
          })
        : null;
      const auditorUserId = inheritedAssignments?.auditor_user_id
        ?? orderFlowSettings?.default_order_auditor_id
        ?? null;

      const document = await tx.documents.create({
        data: {
          document_type_id: dto.document_type_id,
          document_sequence_id: sequenceId,
          party_id: dto.party_id ?? null,
          warehouse_id: dto.warehouse_id ?? null,
          fiscal_jurisdiction_id: dto.fiscal_jurisdiction_id ?? null,

          number,

          date: parseLocalDateTime(dto.date),

          status: STATUS_DRAFT,

          currency_code: dto.currency_code,

          exchange_rate: exchangeRate,

          rate_type: rateType,

          subtotal: totals.subtotal,

          exempt_amount: totals.exempt_amount,

          taxable_base: totals.taxable_base,

          total_taxes: totals.total_taxes,

          total: totals.total,

          commercial_adjustments: totals.commercial_adjustments as any,

          descrip: dto.descrip ?? null,

          ref: dto.ref ?? null,

          parent_document_id: dto.parent_document_id ?? null,

          assigned_to: inheritedAssignments?.assigned_to ?? null,

          auditor_user_id: auditorUserId,

          validity_date: dto.validity_date ? new Date(dto.validity_date) : null,

          created_by: userId ?? null,

          ...(!isBase
            ? await this.conversionService.convertDocumentFields(
                currencyCode,
                exchangeRate,
                rateType,
                {
                  subtotal: Number(totals.subtotal),
                  exempt_amount: Number(totals.exempt_amount),
                  total_taxes: Number(totals.total_taxes),
                  total: Number(totals.total),
                  taxable_base: Number(totals.taxable_base),
                },
                parseLocalDateTime(dto.date),
              )
            : {}),
        },
      });

      createdId = document.id;

      // ─── Crear extensión según categoría ────────────────────────
      if (docType.category === 'QUOTE') {
        await tx.presupuesto_documents.create({
          data: {
            document_id: document.id,
            validity_date: dto.validity_date ? new Date(dto.validity_date) : null,
            warranty_info: dto.warranty_info ?? null,
            exclusions: dto.exclusions ?? null,
            commercial_notes: dto.commercial_notes ?? null,
            product_specifications: dto.product_specifications ?? null,
            internal_notes: dto.internal_notes ?? null,
            terms_and_conditions: dto.terms_and_conditions ?? null,
          },
        });
      }

      if (docType.category === 'ORDER') {
        const sellerType = dto.seller_type === 'PARTNER' ? 'PARTNER' : 'EMPLOYEE';
        if (dto.seller_id) {
          const seller = sellerType === 'PARTNER'
            ? await tx.partners.findFirst({
                where: {
                  id: dto.seller_id,
                  partner_kind: 'PARTNER',
                  is_salesperson: true,
                  is_active: true,
                  deleted_at: null,
                  party_id: { not: null },
                },
                select: { id: true },
              })
            : await tx.employees.findFirst({
                where: {
                  id: dto.seller_id,
                  is_salesperson: true,
                  is_active: true,
                  deleted_at: null,
                },
                select: { id: true },
              });
          if (!seller) {
            throw new BadRequestException('El vendedor debe estar activo y habilitado como vendedor en esta empresa');
          }
        }

        await tx.orden_venta_documents.create({
          data: {
            document_id: document.id,
            priority: dto.priority ?? null,
            delivery_address: dto.delivery_address ?? null,
            delivery_contact: dto.delivery_contact ?? null,
            delivery_phone: orderDeliveryPhones[0] ?? null,
            delivery_phones: orderDeliveryPhones,
            delivery_time: dto.delivery_time ?? null,
            delivery_instructions: dto.delivery_instructions ?? null,
            transport_provider: dto.transport_provider ?? null,
            confirmed_delivery_date: dto.confirmed_delivery_date ? new Date(dto.confirmed_delivery_date) : null,
            seller_id: sellerType === 'EMPLOYEE' ? dto.seller_id ?? null : null,
            seller_partner_id: sellerType === 'PARTNER' ? dto.seller_id ?? null : null,
            seller_type: dto.seller_id ? sellerType : 'EMPLOYEE',
            commission_rate: dto.commission_rate ?? null,
            commission_base: dto.commission_base ?? null,
          },
        });
      }

      await this.persistItems(
        document.id,

        items,

        tx,
      );

      if (docType.direction === 1) {
        if (docType.category === 'ORDER') {
          await this.commercialFlow.createForOrder(tx, document, userId);
        } else {
          await this.commercialFlow.inheritFromParent(tx, document.id, dto.parent_document_id);
        }
      }

      if (totals.documentTaxes.length) {
        await tx.document_taxes.createMany({
          data: totals.documentTaxes.map((t) => ({
            document_id: document.id,

            tax_id: t.tax_id,

            tax_rate: t.tax_rate,

            taxable_base: t.taxable_base,

            tax_amount: t.tax_amount,

            automatic_tax_amount: t.automatic_tax_amount,

            is_manual: t.is_manual,

            modification_reason: t.modification_reason,

            manual_override_by: t.is_manual ? (userId ?? null) : null,

            converted_taxable_base: isBase ? null : this.conversionService.convertAmount(t.taxable_base, exchangeRate),

            converted_tax_amount: isBase ? null : this.conversionService.convertAmount(t.tax_amount, exchangeRate),
          })),
        });
      }

      if (invoiceOrderId) await refreshInvoicedQuantities(tx, invoiceOrderId);

      await this.recordDocumentCreated(tx, { ...document, document_types: docType }, userId);
    });

    if (!createdId) {
      throw new BadRequestException('No se pudo crear el documento');
    }

    return this.findOne(createdId);
  }

  // ─────────────────────────────────────────────
  // UPDATE
  // ─────────────────────────────────────────────
  async update(
    id: string,

    dto: UpdateDocumentDto,
    userId?: string,
  ) {
    const clearDeliveryFields = new Set<string>(dto.clear_delivery_fields ?? []);
    const doc = await this.findOne(id);
    if (['INVOICE', 'ORDER'].includes(doc.document_types.category) && dto.status != null && dto.status !== doc.status) {
      throw new BadRequestException('Usá las acciones de estado del comprobante para cambiar su estado.');
    }

    if (dto.expected_updated_at && new Date(dto.expected_updated_at).getTime() !== new Date(doc.updated_at).getTime()) {
      throw new ConflictException(
        'Este documento fue modificado por otra persona. Recargá la página antes de guardar para no sobrescribir sus cambios.',
      );
    }

    if (doc.status === STATUS_CONFIRMED) {
      throw new BadRequestException('No se puede modificar un documento confirmado');
    }

    if (doc.status === STATUS_CANCELLED) {
      throw new BadRequestException('No se puede modificar un documento anulado');
    }

    const effectiveDocumentTypeId = dto.document_type_id ?? doc.document_type_id;
    const documentTypeChanged = effectiveDocumentTypeId !== doc.document_type_id;
    let effectiveDocumentType: any = doc.document_types;
    if (documentTypeChanged) {
      if (doc.status !== STATUS_DRAFT) {
        throw new BadRequestException('Solo se puede cambiar el tipo de un comprobante que sigue en borrador.');
      }

      const requestedDocumentType = await this.prisma.document_types.findFirst({
        where: {
          id: effectiveDocumentTypeId,
          active: true,
          deleted_at: null,
        },
      });
      if (!requestedDocumentType) {
        throw new NotFoundException('El tipo de documento seleccionado no existe o está inactivo.');
      }

      if (!requestedDocumentType.category) {
        throw new BadRequestException(
          `El tipo "${requestedDocumentType.code}" no tiene una categoría configurada. Elegí Factura en su configuración para usarlo en una factura.`,
        );
      }

      if (
        Number(requestedDocumentType.direction) !== Number(doc.document_types?.direction)
        || requestedDocumentType.category !== doc.document_types?.category
      ) {
        throw new BadRequestException(
          'Solo podés cambiar el tipo por otro de la misma dirección y categoría. Revisá que F-SN esté configurado como Factura.',
        );
      }

      effectiveDocumentType = requestedDocumentType;
    }

    const hasNewAdjustments = Boolean(dto.commercial_adjustments?.length)
      && (!Array.isArray(doc.commercial_adjustments) || doc.commercial_adjustments.length === 0);
    if (hasNewAdjustments && !effectiveDocumentType?.accepts_commercial_adjustments) {
      throw new BadRequestException('Este tipo de documento no acepta conceptos comerciales. Activá la opción en su configuración.');
    }

    const sequenceChanged = dto.document_sequence_id !== undefined
      && dto.document_sequence_id !== doc.document_sequence_id;
    const numberingChanged = documentTypeChanged || sequenceChanged;
    const taxSequenceId = numberingChanged
      ? await this.resolveSequence(
          effectiveDocumentTypeId,
          dto.document_sequence_id,
          effectiveDocumentType?.document_sequence_id ?? null,
          this.prisma,
        )
      : doc.document_sequence_id;
    const isSalesOrder = effectiveDocumentType?.category === 'ORDER'
      && Number(effectiveDocumentType?.direction) === 1;
    if (isSalesOrder) {
      const effectiveDeliveryAddress = dto.delivery_address !== undefined
        ? dto.delivery_address
        : doc.orden_venta_doc?.delivery_address;
      await this.validateRequiredOrderDeliveryAddress(effectiveDeliveryAddress);
    }
    const storedItemsForRecalculation = (documentTypeChanged || (sequenceChanged && isSalesOrder))
      ? (doc.document_items ?? []).map((item: any) => ({
          product_id: item.product_id,
          quantity: Number(item.quantity),
          unit_price: Number(item.original_unit_price ?? (
            Number(item.discount_percentage ?? 0) < 100
              ? Number(item.unit_price ?? 0) / (1 - Number(item.discount_percentage ?? 0) / 100)
              : item.unit_price ?? 0
          )),
          discount_percentage: Number(item.discount_percentage ?? 0),
          variant_id: item.variant_id ?? null,
          warehouse_id: item.warehouse_id ?? null,
          item_instructions: item.item_instructions ?? null,
        }))
      : [];
    const calculationItems = dto.items?.length ? dto.items : storedItemsForRecalculation;

    let items: ItemInput[] | null = null;

    let totals: any = null;

    // ─── Resolver exchange rate for update ────────────────────
    const updateCurrencyCode = dto.currency_code ?? doc.currency_code ?? 'ARS';
    const updateBaseCurrency = await this.conversionService.getBaseCurrency();
    const updateIsBase = updateCurrencyCode.toUpperCase() === updateBaseCurrency.code.toUpperCase();

    let updateExchangeRate = dto.exchange_rate ?? Number(doc.exchange_rate) ?? 1;
    let updateRateType = (dto.rate_type as any) ?? doc.rate_type ?? null;

    if (calculationItems.length) {
      if (dto.items?.length && !dto.currency_code) {
        throw new BadRequestException('currency_code es requerido');
      }

      const docType = effectiveDocumentType;

      const partnerId = dto.party_id ?? doc.party_id;
      const fiscalCtx = await this.fiscalValidation.resolveFiscalContext({
        direction: 'SALE',
        partyId: partnerId,
        documentLetterType: docType?.letter_type ?? undefined,
      });

      const taxContext: TaxContext = {
        issuerCompanyId: getCurrentCompanyId() ?? '00000000-0000-0000-0000-000000000000',
        issuerVatCondition: fiscalCtx.issuerVatCondition || undefined,
        partnerId: partnerId ?? undefined,
        partnerVatCondition: fiscalCtx.partnerVatCondition || undefined,
        documentTypeId: effectiveDocumentTypeId,
        documentSequenceId: taxSequenceId ?? undefined,
        documentLetterType: docType?.letter_type ?? undefined,
        currency: updateCurrencyCode,
        date: dto.date ?? new Date(doc.date).toISOString(),
        jurisdictionId: dto.fiscal_jurisdiction_id ?? doc.fiscal_jurisdiction_id ?? undefined,
        operationType: 'SALE',
        items: calculationItems.map((i) => ({
          productId: i.product_id,
          quantity: Number(i.quantity),
          unitPrice: Number(i.unit_price) * (1 - Math.min(100, Math.max(0, Number(i.discount_percentage ?? 0))) / 100),
        })),
      };

      const resolution = await this.taxResolution.resolve(taxContext);
      const requestedAdjustments = dto.commercial_adjustments ??
        (Array.isArray(doc.commercial_adjustments) ? doc.commercial_adjustments : []);
      const adjustmentCalculation = this.taxCalculation.calculateWithCommercialAdjustments(
        resolution,
        taxContext.items,
        requestedAdjustments as any,
      );
      const calculation = adjustmentCalculation.calculation;
      const automaticDocumentTaxes = calculation.document.documentTaxes.map((t) => ({ ...t }));
      if (dto.taxes?.some((t) => t.manual && !t.modification_reason?.trim())) {
        throw new BadRequestException('Indicá el motivo de la modificación manual de IIBB');
      }
      for (const override of dto.taxes?.filter((t) => t.manual) ?? []) {
        const calculated = calculation.document.documentTaxes.find((t) => t.tax_id === override.tax_id);
        if (!calculated) continue;
        const delta = Number(override.tax_amount) - calculated.amount;
        calculated.amount = Number(override.tax_amount);
        calculated.rate = Number(override.tax_rate);
        calculated.taxableBase = Number(override.taxable_base);
        calculation.document.totalTaxes += delta;
        calculation.document.total += delta;
      }

      // For fiscal documents (A/B/C), force OFFICIAL
      if (docType?.letter_type && ['A', 'B', 'C'].includes(docType.letter_type)) {
        updateRateType = 'OFFICIAL';
      }

      if (!updateIsBase && !dto.exchange_rate) {
        const resolved = await this.conversionService.resolveRate(
          updateCurrencyCode,
          updateBaseCurrency.code,
          parseLocalDateTime(dto.date ?? doc.date),
          updateRateType,
        );
        updateExchangeRate = resolved.rate;
        updateRateType = resolved.rateType;
      }

      items = calculation.document.items.map((item, idx) => {
        const convertedUnitPrice = updateIsBase
          ? null
          : this.conversionService.convertAmount(item.unitPrice, updateExchangeRate);
        const convertedPrice = updateIsBase
          ? null
          : this.conversionService.convertAmount(item.total, updateExchangeRate);

        return {
          product_id: item.productId ?? null,
          item_instructions: calculationItems[idx]?.item_instructions
            ?? doc.document_items[idx]?.item_instructions
            ?? null,
          variant_id: calculationItems[idx]?.variant_id ?? null,
          warehouse_id: calculationItems[idx]?.warehouse_id ?? dto.warehouse_id ?? doc.warehouse_id ?? null,
          quantity: item.quantity,
          currency: updateCurrencyCode,
          exchange_rate: updateExchangeRate,
          rate_type: updateRateType,
          original_unit_price: Number(calculationItems[idx]?.unit_price ?? item.unitPrice),
          unit_price: item.unitPrice,
          discount_percentage: Number(calculationItems[idx]?.discount_percentage ?? 0),
          converted_unit_price: convertedUnitPrice,
          price: item.total,
          commission_base_amount: item.price,
          converted_price: convertedPrice,
          total: item.total,
          exempt_amount: item.exemptAmount,
          taxable_base: item.taxableBase,
          total_taxes: item.totalTaxes,
          taxes: item.taxes.map((t) => ({
            tax_id: t.tax_id,
            tax_rate: t.rate,
            tax_amount: t.amount,
            converted_tax_amount: updateIsBase
              ? null
              : this.conversionService.convertAmount(t.amount, updateExchangeRate),
            calculation_level: 'line' as const,
            is_included_in_price: t.isIncludedInPrice,
          })),
        };
      });

      if (docType?.category === 'REMITO') {
        const productIds = [...new Set(items.map((item) => item.product_id).filter((id): id is string => Boolean(id)))];
        const stockManagedProducts = productIds.length
          ? await this.prisma.products.findMany({
              where: { id: { in: productIds }, manages_stock: true },
              select: { id: true },
            })
          : [];
        const stockManagedProductIds = new Set(stockManagedProducts.map((product: any) => product.id));
        const missingWarehouse = items.filter((item) =>
          item.product_id && stockManagedProductIds.has(item.product_id) && !item.warehouse_id,
        );
        if (missingWarehouse.length > 0) {
          throw new BadRequestException('Todos los productos que manejan stock deben tener un depósito de salida');
        }
      }

      totals = {
        commercial_adjustments: adjustmentCalculation.adjustments,
        subtotal: calculation.document.subtotal,
        exempt_amount: calculation.document.exemptAmount,
        taxable_base: calculation.document.taxableBase,
        total_taxes: calculation.document.totalTaxes,
        total: calculation.document.total,
        documentTaxes: calculation.document.documentTaxes.map((t) => ({
          tax_id: t.tax_id,
          tax_rate: t.rate,
          taxable_base: t.taxableBase,
          tax_amount: t.amount,
          automatic_tax_amount: automaticDocumentTaxes.find((a) => a.tax_id === t.tax_id)?.amount ?? t.amount,
          is_manual: dto.taxes?.some((o) => o.tax_id === t.tax_id && o.manual) ?? false,
          modification_reason: dto.taxes?.find((o) => o.tax_id === t.tax_id && o.manual)?.modification_reason ?? null,
        })),
      };
    }

    await this.prisma.$transaction(async (tx) => {
      const invoiceOrderId = doc.document_types.category === 'INVOICE' && doc.parent_document?.document_types.category === 'ORDER'
        ? doc.parent_document_id : null;
      if (doc.document_types.category === 'INVOICE') {
        await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${id}::uuid FOR UPDATE`;
        const current = await tx.documents.findFirst({ where: { id, deleted_at: null }, select: { status: true } });
        if (!current || current.status !== doc.status) throw new ConflictException('La factura cambió de estado. Volvé a abrirla.');
        if (invoiceOrderId) await lockInvoiceOrder(tx, invoiceOrderId, dto.party_id ?? doc.party_id);
      }
      let updatedSequenceId = doc.document_sequence_id;
      let updatedNumber = doc.number;

      // Cambiar de PV implica liberar el último número de la secuencia anterior
      // (cuando todavía es seguro hacerlo) y reservar uno en la nueva.
      if (numberingChanged) {
        updatedSequenceId = await this.resolveSequence(
          effectiveDocumentTypeId,
          dto.document_sequence_id,
          effectiveDocumentType?.document_sequence_id ?? null,
          tx,
        );
        if (updatedSequenceId !== taxSequenceId) {
          throw new ConflictException('La secuencia del documento cambió mientras se guardaba. Revisá el punto de venta e intentá nuevamente.');
        }

        if (doc.document_sequence_id && doc.document_sequence_id !== updatedSequenceId) {
          // Solo retroceder si este documento consumió el último número. Si hay
          // documentos posteriores, se conserva el hueco para evitar duplicados.
          await tx.document_sequences.updateMany({
            where: {
              id: doc.document_sequence_id,
              current_number: doc.number,
            },
            data: { current_number: { decrement: 1 } },
          });
        }

        updatedNumber = await this.getNextNumber(effectiveDocumentTypeId, updatedSequenceId, tx);
      }

      if (items && totals) {
        await tx.document_item_taxes.deleteMany({
          where: {
            document_items: {
              document_id: id,
            },
          },
        });

        await tx.document_items.deleteMany({
          where: {
            document_id: id,
          },
        });

        await tx.document_taxes.deleteMany({
          where: {
            document_id: id,
          },
        });

        await this.persistItems(
          id,

          items,

          tx,
        );

        if (totals.documentTaxes.length) {
          await tx.document_taxes.createMany({
            data: totals.documentTaxes.map((t) => ({
              document_id: id,

              tax_id: t.tax_id,

              tax_rate: t.tax_rate,

              taxable_base: t.taxable_base,

              tax_amount: t.tax_amount,

              automatic_tax_amount: t.automatic_tax_amount,

              is_manual: t.is_manual,

              modification_reason: t.modification_reason,

              manual_override_by: null,

              converted_taxable_base: updateIsBase
                ? null
                : this.conversionService.convertAmount(t.taxable_base, updateExchangeRate),

              converted_tax_amount: updateIsBase
                ? null
                : this.conversionService.convertAmount(t.tax_amount, updateExchangeRate),
            })),
          });
        }
      }

      await tx.documents.update({
        where: {
          id,
        },

        data: {
          document_type_id: effectiveDocumentTypeId,

          document_sequence_id: updatedSequenceId,

          number: updatedNumber,

          party_id: dto.party_id ?? doc.party_id,
          warehouse_id: dto.warehouse_id ?? doc.warehouse_id,
          fiscal_jurisdiction_id: dto.fiscal_jurisdiction_id ?? doc.fiscal_jurisdiction_id,

          date: dto.date ? parseLocalDateTime(dto.date) : doc.date,

          status: dto.status ?? doc.status,

          currency_code: updateCurrencyCode,

          exchange_rate: updateExchangeRate,

          rate_type: updateRateType,

          subtotal: totals?.subtotal ?? Number(doc.subtotal),

          exempt_amount: totals?.exempt_amount ?? Number(doc.exempt_amount),

          taxable_base: totals?.taxable_base ?? Number(doc.taxable_base),

          total_taxes: totals?.total_taxes ?? Number(doc.total_taxes),

          total: totals?.total ?? Number(doc.total),

          commercial_adjustments: totals?.commercial_adjustments ?? doc.commercial_adjustments ?? undefined,

          descrip: dto.descrip ?? doc.descrip,

          ref: dto.ref ?? doc.ref,

          updated_at: new Date(),

          ...(!updateIsBase && totals
            ? await this.conversionService.convertDocumentFields(
                updateCurrencyCode,
                updateExchangeRate,
                updateRateType,
                {
                  subtotal: Number(totals.subtotal),
                  exempt_amount: Number(totals.exempt_amount),
                  total_taxes: Number(totals.total_taxes),
                  total: Number(totals.total),
                  taxable_base: Number(totals.taxable_base),
                },
                parseLocalDateTime(dto.date ?? doc.date),
              )
            : {}),
        },
      });
      await this.recordStatusChange(tx, doc, dto.status ?? doc.status, userId);
      if (invoiceOrderId && dto.items) await refreshInvoicedQuantities(tx, invoiceOrderId);

      // ─── Update OV extension if applicable ─────────────
      const existingExtension = await tx.orden_venta_documents.findUnique({
        where: { document_id: id },
      });

      if (existingExtension) {
        const phoneValuesWereSent = dto.delivery_phones !== undefined || dto.delivery_phone !== undefined;
        const incomingPhones = phoneValuesWereSent
          ? this.normalizeDeliveryPhones(dto.delivery_phones, dto.delivery_phone)
          : null;
        const storedPhones = Array.isArray(existingExtension.delivery_phones) && existingExtension.delivery_phones.length
          ? existingExtension.delivery_phones
          : existingExtension.delivery_phone?.trim()
            ? [existingExtension.delivery_phone]
            : [];
        const clearPhones = clearDeliveryFields.has('delivery_phone') && incomingPhones?.length === 0;
        const nextPhones = clearPhones
          ? []
          : incomingPhones?.length
            ? incomingPhones
            : storedPhones;

        const sellerWasSent = dto.seller_id !== undefined;
        const sellerType = dto.seller_type === 'PARTNER' ? 'PARTNER' : 'EMPLOYEE';
        const existingSellerId = existingExtension.seller_type === 'PARTNER'
          ? existingExtension.seller_partner_id
          : existingExtension.seller_id;
        if (sellerWasSent && dto.seller_id && (dto.seller_id !== existingSellerId || sellerType !== existingExtension.seller_type)) {
          const seller = sellerType === 'PARTNER'
            ? await tx.partners.findFirst({
                where: {
                  id: dto.seller_id,
                  partner_kind: 'PARTNER',
                  is_salesperson: true,
                  is_active: true,
                  deleted_at: null,
                  party_id: { not: null },
                },
                select: { id: true },
              })
            : await tx.employees.findFirst({
                where: {
                  id: dto.seller_id,
                  is_salesperson: true,
                  is_active: true,
                  deleted_at: null,
                },
                select: { id: true },
              });
          if (!seller) {
            throw new BadRequestException('El vendedor debe estar activo y habilitado como vendedor en esta empresa');
          }
        }

        const mergeDeliveryText = (
          field:
            | 'delivery_address'
            | 'delivery_contact'
            | 'delivery_phone'
            | 'delivery_time'
            | 'delivery_instructions'
            | 'transport_provider',
        ) => {
          const incoming = dto[field];
          if (clearDeliveryFields.has(field) && !incoming?.trim()) return null;
          // Un campo vacío no borra información persistida por accidente.
          // Para borrarlo, la UI debe enviar el campo en clear_delivery_fields.
          if (!incoming?.trim()) return existingExtension[field] ?? null;
          return incoming;
        };
        const clearConfirmedDeliveryDate = clearDeliveryFields.has('confirmed_delivery_date')
          && !dto.confirmed_delivery_date?.trim();

        await tx.orden_venta_documents.update({
          where: { document_id: id },
          data: {
            priority: dto.priority ?? existingExtension.priority,
            delivery_address: mergeDeliveryText('delivery_address'),
            delivery_contact: mergeDeliveryText('delivery_contact'),
            delivery_phone: nextPhones[0] ?? null,
            delivery_phones: nextPhones,
            delivery_time: mergeDeliveryText('delivery_time'),
            delivery_instructions: mergeDeliveryText('delivery_instructions'),
            transport_provider: mergeDeliveryText('transport_provider'),
            confirmed_delivery_date: dto.confirmed_delivery_date
              ? new Date(dto.confirmed_delivery_date)
              : clearConfirmedDeliveryDate
                ? null
                : existingExtension.confirmed_delivery_date,
            seller_id: sellerWasSent
              ? dto.seller_id && sellerType === 'EMPLOYEE' ? dto.seller_id : null
              : existingExtension.seller_id,
            seller_partner_id: sellerWasSent
              ? dto.seller_id && sellerType === 'PARTNER' ? dto.seller_id : null
              : existingExtension.seller_partner_id,
            seller_type: sellerWasSent
              ? dto.seller_id ? sellerType : 'EMPLOYEE'
              : existingExtension.seller_type,
            commission_rate: dto.commission_rate ?? existingExtension.commission_rate,
            commission_base: dto.commission_base ?? existingExtension.commission_base,
            updated_at: new Date(),
          },
        });
      }
    });

    return this.findOne(id);
  }

  // ─────────────────────────────────────────────
  // PERSIST ITEMS
  // ─────────────────────────────────────────────
  private async persistItems(
    documentId: string,

    items: ItemInput[],

    tx: any,
  ) {
    await this.validateItemVariants(items, tx);

    const productIds = [...new Set(items.map((item) => item.product_id).filter((id): id is string => Boolean(id)))];
    const products = productIds.length
      ? await tx.products.findMany({
        where: { id: { in: productIds } },
        select: { id: true, is_commissionable: true },
      })
      : [];
    const commissionableByProduct = new Map<string, boolean>(products.map((product: any) => [product.id, product.is_commissionable !== false]));

    for (const item of items) {
      const docItem = await tx.document_items.create({
        data: {
          document_id: documentId,

          item_instructions: item.item_instructions?.trim() || null,

          product_id: item.product_id ?? null,

          variant_id: item.variant_id ?? null,

          warehouse_id: item.warehouse_id ?? null,

          quantity: item.quantity,

          unit_price: item.unit_price,

          original_unit_price: item.original_unit_price,

          discount_percentage: item.discount_percentage ?? 0,

          commissionable_snapshot: item.commissionable_snapshot ?? (item.product_id ? commissionableByProduct.get(item.product_id) ?? true : true),

          commission_base_amount: item.commission_base_amount ?? null,

          currency_code: item.currency,

          exchange_rate: item.exchange_rate,

          rate_type: item.rate_type ?? null,

          converted_unit_price: item.converted_unit_price ?? null,

          converted_price: item.converted_price ?? null,

          price: item.price,
        },
      });

      const lineTaxes = item.taxes.filter((t) => t.calculation_level === 'line' && !t.is_included_in_price);

      if (lineTaxes.length) {
        await tx.document_item_taxes.createMany({
          data: lineTaxes.map((t) => ({
            document_item_id: docItem.id,

            tax_id: t.tax_id,

            tax_rate: t.tax_rate,

            tax_amount: t.tax_amount,

            converted_tax_amount: t.converted_tax_amount ?? null,
          })),
        });
      }
    }
  }

  private async validateItemVariants(items: ItemInput[], tx: any) {
    const productIds = [...new Set(items.map((item) => item.product_id).filter(Boolean))] as string[];
    if (!productIds.length) return;

    const variants = await tx.product_variants.findMany({
      where: { product_id: { in: productIds }, deleted_at: null, active: true },
      select: { id: true, product_id: true },
    });
    const variantsByProduct = new Map<string, Set<string>>();
    for (const variant of variants) {
      const ids = variantsByProduct.get(variant.product_id) ?? new Set<string>();
      ids.add(variant.id);
      variantsByProduct.set(variant.product_id, ids);
    }

    for (const item of items) {
      if (!item.product_id) continue;
      const allowed = variantsByProduct.get(item.product_id);
      if (allowed?.size && !item.variant_id) {
        throw new BadRequestException('Seleccioná una variante para todos los productos que tienen variantes.');
      }
      if (item.variant_id && !allowed?.has(item.variant_id)) {
        throw new BadRequestException('La variante seleccionada no pertenece al producto o está inactiva.');
      }
    }
  }

  /** Recalcula la entrega de una OV desde sus remitos confirmados. */
  private async refreshOrderDeliveredQuantities(orderId: string, tx: any, actorUserId?: string) {
    const order = await tx.documents.findFirst({
      where: { id: orderId, document_types: { category: 'ORDER' } },
      include: {
        document_items: { orderBy: { created_at: 'asc' } },
        document_types: true,
      },
    });
    if (!order) return;

    const confirmedRemitos = await tx.documents.findMany({
      where: {
        parent_document_id: orderId,
        status: STATUS_CONFIRMED,
        deleted_at: null,
        document_types: { category: 'REMITO' },
      },
      include: { document_items: true },
    });

    const deliveredByProduct = new Map<string, number>();
    for (const remito of confirmedRemitos) {
      for (const item of remito.document_items) {
        if (!item.product_id) continue;
        deliveredByProduct.set(item.product_id, (deliveredByProduct.get(item.product_id) ?? 0) + Number(item.quantity));
      }
    }

    for (const item of order.document_items) {
      const available = item.product_id ? (deliveredByProduct.get(item.product_id) ?? 0) : 0;
      const delivered = Math.min(Number(item.quantity), available);
      if (item.product_id) deliveredByProduct.set(item.product_id, Math.max(0, available - delivered));
      await tx.document_items.update({ where: { id: item.id }, data: { quantity_delivered: delivered } });
    }

    const refreshedItems = await tx.document_items.findMany({ where: { document_id: orderId } });
    const deliveredTotal = refreshedItems.reduce(
      (sum: number, item: any) => sum + Number(item.quantity_delivered ?? 0),
      0,
    );
    const orderedTotal = refreshedItems.reduce((sum: number, item: any) => sum + Number(item.quantity), 0);
    const status = deliveredTotal <= 0 ? 3 : deliveredTotal + 0.000001 >= orderedTotal ? 5 : 4;
    await tx.documents.update({ where: { id: orderId }, data: { status, updated_at: new Date() } });
    await this.recordStatusChange(tx, order, status, actorUserId);
  }

  // ─────────────────────────────────────────────
  // FIND ALL
  // ─────────────────────────────────────────────
  async findAll(
    documentTypeId?: string,

    status?: number,

    category?: string | string[],

    direction?: number,

    userId?: string,

    partyId?: string,

    includeCreator = false,

    page?: number,

    pageSize?: number,

    search?: string,

    sort?: string,

    order?: 'asc' | 'desc',

    excludeCancelled = false,

    rawFilters?: string,

    deliveryStatus?: string,

    excludeOpeningBalances = false,

    sellerId?: string,

    excludeStatuses: DocumentStatusExclusion[] = [],
  ) {
    const and: any[] = [];
    const categories = Array.isArray(category) ? category : category ? [category] : [];
    const isOrderList = categories.includes('ORDER');
    if (userId) and.push({ OR: [{ assigned_to: userId }, { assigned_to: null, created_by: userId }] });
    const normalizedSearch = search?.trim();
    if (normalizedSearch) {
      const searchConditions: any[] = [
        { descrip: { contains: normalizedSearch, mode: 'insensitive' } },
        { ref: { contains: normalizedSearch, mode: 'insensitive' } },
        { business_parties: { name: { contains: normalizedSearch, mode: 'insensitive' } } },
      ];
      if (/^\d+$/.test(normalizedSearch)) searchConditions.push({ number: Number(normalizedSearch) });
      and.push({ OR: searchConditions });
    }
    const tableFilters = parseServerTableFilters(rawFilters);
    for (const filter of tableFilters) {
      if (filter.column === 'seller' && isOrderList) {
        const value = String(filter.value ?? '');
        if (value === '__NO_SELLER__') {
          and.push({
            OR: [
              { orden_venta_doc: { is: null } },
              { orden_venta_doc: { is: { seller_id: null, seller_partner_id: null } } },
            ],
          });
        } else {
          const sellerMatch = /^(EMPLOYEE|PARTNER):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(value);
          if (!sellerMatch) throw new BadRequestException('El filtro de vendedor no es válido');
          const [, sellerType, sellerId] = sellerMatch;
          and.push({
            orden_venta_doc: {
              is: sellerType.toUpperCase() === 'PARTNER'
                ? { seller_partner_id: sellerId }
                : { seller_id: sellerId },
            },
          });
        }
        continue;
      }
      if (filter.column === 'client') {
        const condition = stringFilter(filter.value, filter.operator);
        if (condition) and.push({ business_parties: { name: condition } });
        continue;
      }
      if (filter.column === 'descrip' || filter.column === 'ref') {
        const condition = stringFilter(filter.value, filter.operator);
        if (condition) and.push({ [filter.column]: condition });
        continue;
      }
      if (filter.column === 'status') {
        const scopedStatus = /^document-status:([A-Z_]+):(.+)$/.exec(String(filter.value ?? ''));
        if (scopedStatus) {
          const [, statusCategory, categoryStatus] = scopedStatus;
          and.push({ document_types: { category: statusCategory } });
          const orderFlowMatch = /^order-flow:(PENDING|ELIGIBLE|DRAFT_CREATED)$/.exec(categoryStatus);
          if (statusCategory === 'ORDER' && orderFlowMatch) {
            and.push(orderFlowStatusWhere(orderFlowMatch[1]));
          } else {
            const condition = numberFilter(categoryStatus, filter.operator);
            if (condition !== undefined) and.push({ status: condition });
          }
          continue;
        }
        const flowFilterStatuses: Record<string, string> = {
          'order-flow:PENDING': 'PENDING',
          'order-flow:ELIGIBLE': 'ELIGIBLE',
          'order-flow:DRAFT_CREATED': 'DRAFT_CREATED',
        };
        const filterValue = String(filter.value ?? '');
        const flowStatus = flowFilterStatuses[filterValue]
          ?? (isOrderList ? ({ '2': 'PENDING', '3': 'ELIGIBLE' } as Record<string, string>)[filterValue] : undefined);
        if (flowStatus) {
          and.push(orderFlowStatusWhere(flowStatus));
        } else {
          const condition = numberFilter(filter.value, filter.operator);
          if (condition !== undefined) and.push({ status: condition });
        }
        continue;
      }
      if (['number', 'total'].includes(filter.column)) {
        const condition = numberFilter(filter.value, filter.operator);
        if (condition !== undefined) and.push({ [filter.column]: condition });
        continue;
      }
      if (filter.column === 'date' || filter.column === 'created_at') {
        const condition = dateFilter(filter.value, filter.operator);
        if (condition) and.push({ [filter.column]: condition });
        continue;
      }
      if (filter.column === 'point_of_sale') {
        const condition = numberFilter(filter.value, filter.operator);
        if (condition !== undefined) and.push({ document_sequences: { point_of_sale: condition } });
      }
    }
    if (deliveryStatus) and.push(orderFlowStatusWhere(deliveryStatus));
    const cancelledFilters = excludeCancelled
      ? categories.map((documentCategory) => ({
          NOT: {
            document_types: { category: documentCategory },
            status: getCancelledDocumentStatus(documentCategory, direction ?? 1),
          },
        }))
      : [];
    const excludedStatusesByCategory = new Map<string, number[]>();
    for (const { category: statusCategory, status: hiddenStatus } of excludeStatuses) {
      const statuses = excludedStatusesByCategory.get(statusCategory) ?? [];
      statuses.push(hiddenStatus);
      excludedStatusesByCategory.set(statusCategory, statuses);
    }
    const hiddenStatusFilters = [...excludedStatusesByCategory].map(([statusCategory, hiddenStatuses]) => ({
      NOT: { document_types: { category: statusCategory }, status: { in: [...new Set(hiddenStatuses)] } },
    }));
    const where: any = {
        deleted_at: null,

        document_types: {
          direction: direction ?? 1,

          ...(category ? { category: Array.isArray(category) ? { in: category } : category } : {}),
        },

        ...(documentTypeId
          ? {
              document_type_id: documentTypeId,
            }
          : {}),

        ...(status !== undefined
          ? { status }
          : excludeCancelled && categories.length === 0
            ? { status: { not: STATUS_CANCELLED } }
            : {}),

        ...(partyId ? { party_id: partyId } : {}),

        ...(sellerId && isOrderList
          ? sellerId.startsWith('PARTNER:')
            ? { orden_venta_doc: { is: { seller_partner_id: sellerId.slice('PARTNER:'.length) } } }
            : { orden_venta_doc: { is: { seller_id: sellerId.startsWith('EMPLOYEE:') ? sellerId.slice('EMPLOYEE:'.length) : sellerId } } }
          : {}),

        ...(excludeOpeningBalances ? { source: { not: 'opening_balance' } } : {}),

        ...(and.length || cancelledFilters.length || hiddenStatusFilters.length
          ? { AND: [...and, ...cancelledFilters, ...hiddenStatusFilters] }
          : {}),
    };
    const directionOrder = order === 'asc' ? 'asc' : 'desc';
    const sortableFields = new Set(['number', 'date', 'status', 'total', 'created_at']);
    const orderBy: any = sort === 'client'
      ? { business_parties: { name: directionOrder } }
      : { [sortableFields.has(sort ?? '') ? sort! : 'created_at']: directionOrder };
    const include = {
        document_types: true,

        document_sequences: true,

        business_parties: true,

        _count: { select: { child_documents: true, payment_documents: true } },

        warehouse: true,

        commercial_operation: true,

        ...(isOrderList ? {
          orden_venta_doc: {
            include: {
              seller: { select: { id: true, first_name: true, last_name: true } },
              seller_partner: { select: { id: true, first_name: true, last_name: true } },
            },
          },
        } : {}),

        document_items: {
          include: {
            products: true,

            warehouse: true,

            document_item_taxes: {
              include: {
                taxes: true,
              },
            },
          },
        },

        document_taxes: {
          include: {
            taxes: true,
          },
        },
    };
    const paginationEnabled = Number.isFinite(page) && Number.isFinite(pageSize);
    const safePage = Math.max(1, Math.trunc(page ?? 1));
    const safePageSize = Math.min(100, Math.max(1, Math.trunc(pageSize ?? 25)));
    const query: any = {
      where,

      include,
      orderBy,
      ...(paginationEnabled ? { skip: (safePage - 1) * safePageSize, take: safePageSize } : {}),
    };
    const [rawDocuments, total] = await Promise.all([
      this.prisma.documents.findMany(query),
      paginationEnabled ? this.prisma.documents.count({ where }) : Promise.resolve(0),
    ]);

    let documents: any[] = rawDocuments;

    if (includeCreator) {
      const creatorIds = [...new Set(documents.map((document) => document.created_by).filter(Boolean))] as string[];
      const creators = creatorIds.length
        ? await this.db.getDefaultClient().users.findMany({
            where: { id: { in: creatorIds } },
            select: { id: true, name: true, email: true },
          })
        : [];
      const creatorMap = new Map(creators.map((creator) => [creator.id, creator]));
      documents = documents.map((document) => ({
        ...document,
        creator: document.created_by ? (creatorMap.get(document.created_by) ?? null) : null,
      }));
    }

    const invoiceIds = documents
      .filter((document) => document.document_types?.category === 'INVOICE' && document.document_types?.direction === 1)
      .map((document) => document.id);
    const operationIds = documents
      .filter((document) => document.document_types?.category === 'ORDER' && document.document_types?.direction === 1)
      .map((document) => document.commercial_operation?.id)
      .filter(Boolean);
    const [invoiceCredits, operationCredits] = await Promise.all([
      getSalesCreditNoteTotalsByInvoice(this.prisma, invoiceIds),
      getSalesCreditNoteTotalsByOperation(this.prisma, operationIds),
    ]);
    const adjustmentTotals = await getDocumentBalanceAdjustmentTotals(this.prisma, documents
      .filter(document => ['INVOICE', 'OPENING_BALANCE', 'ORDER'].includes(document.document_types?.category ?? ''))
      .map(document => document.id));
    documents = documents.map((document) => ({
      ...document,
      ...(document.document_types?.category === 'INVOICE' && document.document_types?.direction === 1
        ? {
            credited_amount: invoiceCredits.get(document.id) ?? 0,
          }
        : {}),
      adjusted_amount: adjustmentTotals.get(document.id) ?? 0,
      ...(document.document_types?.category === 'ORDER' && document.commercial_operation
        ? {
            commercial_operation: {
              ...document.commercial_operation,
              credited_total: operationCredits.get(document.commercial_operation.id) ?? 0,
            },
          }
        : {}),
    }));

    if (!paginationEnabled) return documents;
    return {
      items: documents,
      pagination: {
        page: safePage,
        pageSize: safePageSize,
        total,
        pageCount: Math.ceil(total / safePageSize),
      },
    };
  }

  // ─────────────────────────────────────────────
  // FIND PENDING (saldo pendiente de pago/cobro)
  // ─────────────────────────────────────────────
  async findPending(partyId?: string) {
    const docs = await this.prisma.documents.findMany({
      where: {
        document_types: {
          direction: 1,
          category: { not: 'CREDIT_NOTE' },
        },
        OR: [
          { document_types: { direction: 1, affects_payment: true } },
          { document_types: { direction: 1, category: 'OPENING_BALANCE' } },
          { commercial_operation_id: { not: null } },
        ],
        status: { in: [2, 5] },
        deleted_at: null,
        ...(partyId ? { party_id: partyId } : {}),
      },
      include: {
        document_types: { select: { code: true, description: true, direction: true, category: true } },
        business_parties: { select: { id: true, name: true, type: true } },
        commercial_operation: {
          include: {
            documents: {
              where: { deleted_at: null, status: 2 },
              select: { id: true, document_types: { select: { category: true } } },
            },
          },
        },
      },
      orderBy: { date: 'asc' },
    });

    const invoiceCredits = await getSalesCreditNoteTotalsByInvoice(this.prisma, docs.map((doc: any) => doc.id));
    const adjustmentTotals = await getDocumentBalanceAdjustmentTotals(this.prisma, docs
      .filter(doc => ['INVOICE', 'OPENING_BALANCE', 'ORDER'].includes(doc.document_types?.category ?? ''))
      .map(doc => doc.id));
    const operationIds = docs
      .map((doc: any) => doc.commercial_operation?.id)
      .filter((id: string | undefined): id is string => Boolean(id));
    const operationCredits = await getSalesCreditNoteTotalsByOperation(this.prisma, operationIds);

    return docs
      .filter((d) => d.status === STATUS_CONFIRMED || (d.document_types?.category === 'ORDER' && d.status === 5))
      .filter((d) => {
        const operation = d.commercial_operation;
        const category = d.document_types?.category;
        if (!operation || category === 'OPENING_BALANCE') return true;
        if (operation.payment_document_basis === 'ORDER') return category === 'ORDER';
        if (operation.payment_document_basis === 'INVOICE') return category === 'INVOICE';
        // BOTH mantiene una única tarjeta representativa por operación. La OV
        // conserva el total vendido aunque existan varias facturas parciales.
        return category === 'ORDER';
      })
      .map((d) => {
        const operation = d.commercial_operation;
        const usesOperationBalance = operation && d.document_types?.category === 'ORDER';
        const total = usesOperationBalance ? Number(operation.ordered_total) : Number(d.total);
        const paid = usesOperationBalance ? Number(operation.paid_total) : Number(d.paid_amount);
        const credited = usesOperationBalance
          ? operationCredits.get(operation.id) ?? 0
          : invoiceCredits.get(d.id) ?? 0;
        const adjusted = adjustmentTotals.get(d.id) ?? 0;
        const pending = Math.max(0, total - paid - credited - adjusted);
        return {
          id: d.id,
          number: d.number,
          date: d.date,
          total,
          paid_amount: paid,
          credited_amount: credited,
          adjusted_amount: adjusted,
          pending_amount: pending,
          currency_code: d.currency_code,
          exchange_rate: d.exchange_rate ? Number(d.exchange_rate) : null,
          rate_type: d.rate_type ?? null,
          converted_total: d.converted_total ? Number(d.converted_total) : null,
          party_id: d.party_id,
          party_name: d.business_parties?.name ?? null,
          reference: d.ref ?? null,
          party_type: d.business_parties?.type ?? null,
          document_type_code: d.document_types?.code ?? null,
          document_type_description: d.document_types?.description ?? null,
          document_type_category: d.document_types?.category ?? null,
        };
      })
      .filter((d) => d.pending_amount > 0.01);
  }

  // ─────────────────────────────────────────────
  // FIND ONE
  // ─────────────────────────────────────────────
  async findOne(id: string, transactionClient?: any) {
    const client = transactionClient ?? this.prisma;
    if (!id || id === 'undefined') {
      throw new BadRequestException('ID inválido');
    }

    const doc: any = await client.documents.findFirst({
      where: { id, deleted_at: null },

      include: {
        document_types: true,

        document_sequences: true,

        business_parties: true,

        warehouse: true,

        commercial_operation: true,

        parent_document: {
          select: {
            id: true,
            number: true,
            date: true,
            total: true,
            currency_code: true,
            party_id: true,
            ref: true,
            descrip: true,
            status: true,
            document_sequences: { select: { point_of_sale: true } },
            document_types: { select: { code: true, description: true, category: true, direction: true } },
            business_parties: {
              select: {
                id: true,
                name: true,
                type: true,
                business_names: true,
                email: true,
                tax_id: true,
                vat_condition: true,
                exemption_rate: true,
                active: true,
                roles: { select: { id: true, role: true, active: true } },
              },
            },
          },
        },

        child_documents: {
          where: { deleted_at: null },
          select: {
            id: true,
            number: true,
            date: true,
            descrip: true,
            status: true,
            total: true,
            document_sequences: { select: { point_of_sale: true } },
            document_types: { select: { code: true, description: true, category: true, direction: true } },
          },
          orderBy: { created_at: 'asc' },
        },

        document_items: {
          include: {
            products: true,

            product_variants: true,

            warehouse: true,

            document_item_taxes: {
              include: {
                taxes: true,
              },
            },
          },
        },

        document_taxes: {
          include: {
            taxes: true,
          },
        },

        presupuesto_doc: true,

        payment_documents: {
          where: { deleted_at: null },
          select: { id: true, amount_applied: true },
        },

        _count: { select: { child_documents: true, payment_documents: true } },
      },
    });

    if (!doc) {
      throw new NotFoundException('Documento no encontrado');
    }

    if (doc.document_types?.category === 'INVOICE' && doc.document_types?.direction === 1) {
      const invoiceCredits = await getSalesCreditNoteTotalsByInvoice(client, [doc.id]);
      doc.credited_amount = invoiceCredits.get(doc.id) ?? 0;
    }
    if (['INVOICE', 'OPENING_BALANCE', 'ORDER'].includes(doc.document_types?.category ?? '')) {
      const adjustmentTotals = await getDocumentBalanceAdjustmentTotals(client, [doc.id]);
      doc.adjusted_amount = adjustmentTotals.get(doc.id) ?? 0;
    }
    if (doc.commercial_operation_id) {
      const operationCredits = await getSalesCreditNoteTotalsByOperation(client, [doc.commercial_operation_id]);
      doc.commercial_operation = {
        ...doc.commercial_operation,
        credited_total: operationCredits.get(doc.commercial_operation_id) ?? 0,
      };
    }

    // Las vistas de una OV necesitan su extensión. El remito de venta muestra
    // los datos de entrega de la OV de origen, que no se duplican en el remito.
    // Consultar condicionalmente evita acoplar documentos no relacionados con
    // OV a esta extensión.
    const sourceOrderId = doc.document_types.category === 'ORDER'
      ? id
      : doc.document_types.category === 'REMITO'
        && doc.document_types.direction === 1
        && doc.parent_document?.document_types?.category === 'ORDER'
        ? doc.parent_document.id
        : null;
    const ordenVentaDoc = sourceOrderId
      ? await client.orden_venta_documents.findUnique({
          where: { document_id: sourceOrderId },
          include: {
            seller: {
              select: {
                id: true,
                first_name: true,
                last_name: true,
                party_id: true,
                user_id: true,
              },
            },
            seller_partner: {
              select: {
                id: true,
                first_name: true,
                last_name: true,
                party_id: true,
              },
            },
          },
        })
      : null;

    if (!ordenVentaDoc) return { ...doc, orden_venta_doc: null };
    return { ...doc, orden_venta_doc: ordenVentaDoc };
  }

  applyOrderAmountVisibility(document: any, canViewRestrictedAmounts: boolean) {
    if (!document || document.document_types?.category !== 'ORDER') return document;

    const configuredStatuses = Array.isArray(document.document_types?.hidden_amount_statuses)
      ? document.document_types.hidden_amount_statuses.map(Number)
      : [];
    const restrictedByStatus = configuredStatuses.includes(Number(document.status));
    if (!restrictedByStatus || canViewRestrictedAmounts) {
      return { ...document, amounts_visible: true };
    }

    const operation = document.commercial_operation;
    const orderedTotal = Number(operation?.ordered_total ?? document.total ?? 0);
    const paidTotal = Number(operation?.paid_total ?? document.paid_amount ?? 0);
    const paidPercentage = orderedTotal > 0 ? Math.min((paidTotal / orderedTotal) * 100, 100) : 0;

    const hide = (source: any, fields: string[]) => {
      if (!source) return source;
      const result = { ...source };
      for (const field of fields) result[field] = null;
      return result;
    };

    return {
      ...hide(document, [
        'subtotal',
        'discount_amount',
        'tax_amount',
        'total',
        'paid_amount',
        'credited_amount',
        'adjusted_amount',
        'pending_amount',
        'converted_subtotal',
        'converted_tax_amount',
        'converted_total',
      ]),
      amounts_visible: false,
      monetary_visibility: {
        restricted_by_status: true,
        paid_percentage: paidPercentage,
        required_percentage: Number(operation?.delivery_payment_percentage ?? 0),
      },
      document_items: (document.document_items ?? []).map((item: any) =>
        hide(item, [
          'unit_price',
          'price',
          'subtotal',
          'discount_amount',
          'tax_amount',
          'total',
          'converted_unit_price',
          'converted_price',
          'converted_total',
        ]),
      ),
      document_taxes: (document.document_taxes ?? []).map((tax: any) =>
        hide(tax, [
          'taxable_base',
          'tax_amount',
          'converted_taxable_base',
          'converted_tax_amount',
          'automatic_tax_amount',
        ]),
      ),
      child_documents: (document.child_documents ?? []).map((child: any) => hide(child, ['total'])),
      commercial_operation: hide(operation, [
        'ordered_total',
        'invoiced_total',
        'paid_total',
        'pending_invoice_total',
        'pending_payment_total',
        'credited_total',
      ]),
      orden_venta_doc: hide(document.orden_venta_doc, [
        'commission_rate',
        'commission_base',
        'commission_settled_at',
        'commission_vale_id',
      ]),
    };
  }
  // ─────────────────────────────────────────────
  // GENERAR BORRADORES DESDE VIAJE
  // ─────────────────────────────────────────────
  async generateDraftsFromTrip(
    tripId: string,
    overrideDocumentTypeId?: string,
  ): Promise<{ created: number; skipped: number }> {
    const trip = await this.prisma.trips.findUnique({
      where: {
        id: tripId,
      },

      select: {
        id: true,

        reference_number: true,
      },
    });

    if (!trip) {
      throw new NotFoundException('Viaje no encontrado');
    }

    // ─────────────────────────────────────────────
    // QUERY OPTIMIZADA
    // ─────────────────────────────────────────────
    const tripOrders = await this.prisma.trip_stop_orders.findMany({
      where: {
        trip_stop: {
          trip_id: tripId,
        },
      },

      select: {
        dispatch_order: {
          select: {
            id: true,

            order_number: true,

            customer_id: true,

            customers: {
              select: {
                name: true,
              },
            },

            dispatch_rates: {
              select: {
                rate_id: true,

                value: true,

                transfer_rates: {
                  select: {
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    const byCustomer = new Map<
      string,
      {
        customerId: string;

        customerName: string;

        dispatches: {
          orderId: string;

          orderNumber: string;

          rates: {
            rateId: string;

            rateName: string;

            value: number;
          }[];
        }[];
      }
    >();

    // ─────────────────────────────────────────────
    // AGRUPAR
    // ─────────────────────────────────────────────
    for (const row of tripOrders) {
      const dispatch = row.dispatch_order;

      if (!dispatch?.customer_id || !dispatch.customers) {
        continue;
      }

      const customerId = dispatch.customer_id;

      if (!byCustomer.has(customerId)) {
        byCustomer.set(customerId, {
          customerId,

          customerName: dispatch.customers.name,

          dispatches: [],
        });
      }

      const group = byCustomer.get(customerId)!;

      const exists = group.dispatches.some((d) => d.orderId === dispatch.id);

      if (!exists) {
        group.dispatches.push({
          orderId: dispatch.id,

          orderNumber: dispatch.order_number,

          rates: dispatch.dispatch_rates.map((dr) => ({
            rateId: dr.rate_id,

            rateName: dr.transfer_rates?.name ?? 'Sin nombre',

            value: Number(dr.value),
          })),
        });
      }
    }

    // ─────────────────────────────────────────────
    // TIPO DOC
    // ─────────────────────────────────────────────
    const docType = overrideDocumentTypeId
      ? await this.prisma.document_types.findUnique({
          where: { id: overrideDocumentTypeId },
          include: { document_sequences: true },
        })
      : await this.prisma.document_types.findUnique({
          where: { code: 'VEN' },
          include: { document_sequences: true },
        });

    if (!docType) {
      throw new NotFoundException('Tipo de documento no encontrado');
    }
    if (docType.direction !== 1 || docType.category !== 'INVOICE') {
      throw new BadRequestException('Desde viajes solo se pueden generar facturas. Las notas deben crearse desde una factura confirmada.');
    }

    // ─────────────────────────────────────────────
    // IMPUESTOS DEL TIPO DE DOCUMENTO
    // ─────────────────────────────────────────────
    const docTypeTaxRows = await this.prisma.document_type_taxes.findMany({
      where: { document_type_id: docType.id },
      include: { taxes: true },
    });

    const docTypeTaxes = docTypeTaxRows.map((r) => ({
      tax_id: r.tax_id,
      tax_rate: Number(r.taxes.rate),
      calculation_level: r.taxes.calculation_level,
    }));

    // ─────────────────────────────────────────────
    // MONEDA BASE
    // ─────────────────────────────────────────────
    const baseCurrency = await this.prisma.currencies.findFirst({
      where: {
        is_base: true,
      },
    });

    if (!baseCurrency) {
      throw new NotFoundException('No hay moneda base configurada');
    }

    // ─────────────────────────────────────────────
    // EVITAR N+1
    // ─────────────────────────────────────────────
    const existingDocs = await this.prisma.documents.findMany({
      where: {
        ref: `TRIP-${tripId}`.substring(0, 50),

        status: {
          in: [STATUS_DRAFT, STATUS_PENDING],
        },
      },

      select: {
        party_id: true,
      },
    });

    const existingPartyIds = new Set(existingDocs.map((d) => d.party_id));

    let created = 0;

    let skipped = 0;

    // ─────────────────────────────────────────────
    // CREAR DOCUMENTOS
    // ─────────────────────────────────────────────
    for (const [, group] of byCustomer) {
      if (existingPartyIds.has(group.customerId)) {
        skipped++;

        continue;
      }

      const items: ItemInput[] = group.dispatches.flatMap((dispatch) =>
        dispatch.rates.map((rate) => {
          const taxes = docTypeTaxes.map((t) => ({
            tax_id: t.tax_id,
            tax_rate: t.tax_rate,
            tax_amount: Math.round(rate.value * (t.tax_rate / 100) * 100) / 100,
            calculation_level: t.calculation_level,
            is_included_in_price: false,
          }));

          const totalTaxes = taxes.reduce((acc, t) => acc + t.tax_amount, 0);

          return {
            product_id: null,
            commissionable_snapshot: false,
            commission_base_amount: 0,
            quantity: 1,
            currency: baseCurrency.code,
            exchange_rate: 1,
            original_unit_price: rate.value,
            unit_price: rate.value,
            price: rate.value,
            exempt_amount: 0,
            taxable_base: rate.value,
            total_taxes: totalTaxes,
            total: rate.value + totalTaxes,
            taxes,
          };
        }),
      );

      const totals = this.totalsService.calculate(items);

      await this.prisma.$transaction(async (tx) => {
        const sequenceId = await this.resolveSequence(docType.id, null, docType.document_sequences?.id ?? null, tx);

        const number = await this.getNextNumber(docType.id, sequenceId, tx);

        const document = await tx.documents.create({
          data: {
            document_type_id: docType.id,
            document_sequence_id: sequenceId,
            party_id: group.customerId,

            number,

            date: new Date(),

            status: STATUS_PENDING,

            currency_code: baseCurrency.code,

            subtotal: totals.subtotal,

            exempt_amount: totals.exempt_amount,

            taxable_base: totals.taxable_base,

            total_taxes: totals.total_taxes,

            total: totals.total,

            ref: `TRIP-${tripId}`.substring(0, 50),

            descrip: `V:${trip.reference_number ?? tripId.substring(0, 8)} ${group.customerName}`.substring(0, 50),
          },
        });

        // ─────────────────────────────────────────
        // CREAR ITEMS MASIVO
        // ─────────────────────────────────────────
        await tx.document_items.createMany({
          data: items.map((item) => ({
            document_id: document.id,

            product_id: item.product_id,

            quantity: item.quantity,

            unit_price: item.unit_price,

            original_unit_price: item.original_unit_price,

            currency_code: item.currency,

            exchange_rate: item.exchange_rate,

            price: item.price,

            commissionable_snapshot: item.commissionable_snapshot ?? false,

            commission_base_amount: item.commission_base_amount ?? 0,
          })),
        });
      });

      created++;
    }

    return {
      created,

      skipped,
    };
  }
  // ─────────────────────────────────────────────
  // CONFIRM
  // ─────────────────────────────────────────────
  private async updateGeneralSalePricesFromInvoice(tx: any, doc: any, userId: string): Promise<number> {
    if (doc.document_types?.category !== 'INVOICE' || Number(doc.document_types?.direction) !== 1) {
      return 0;
    }
    const currency = await tx.currencies.findFirst({
      where: { code: doc.currency_code, deleted_at: null },
      select: { id: true },
    });
    if (!currency) throw new BadRequestException('No se encontró la moneda de la factura para actualizar los precios');

    const updatedProducts = new Set<string>();
    for (const item of doc.document_items ?? []) {
      if (!item.product_id) continue;
      const price = Number(item.unit_price);
      if (!Number.isFinite(price) || price <= 0) continue;

      if (item.variant_id) {
        const existing = await tx.product_variant_prices.findFirst({
          where: {
            variant_id: item.variant_id,
            currency_id: currency.id,
            price_list: null,
            active: true,
            deleted_at: null,
          },
          orderBy: [{ updated_at: 'desc' }, { created_at: 'desc' }],
        });
        if (existing) {
          if (Math.abs(Number(existing.price) - price) > 0.000001) {
            await tx.product_variant_prices.update({ where: { id: existing.id }, data: { price, active: true } });
            updatedProducts.add(`variant:${item.variant_id}`);
          }
        } else {
          await tx.product_variant_prices.create({
            data: { variant_id: item.variant_id, currency_id: currency.id, price, active: true },
          });
          updatedProducts.add(`variant:${item.variant_id}`);
        }
        continue;
      }

      const existing = await tx.product_price.findUnique({
        where: { product_id_currency_id: { product_id: item.product_id, currency_id: currency.id } },
      });
      if (existing) {
        const currentSalePrice = Number(existing.sale_price ?? existing.price);
        if (Math.abs(Number(existing.price) - price) > 0.000001
          || Math.abs(currentSalePrice - price) > 0.000001
          || !existing.active
          || existing.deleted_at) {
          await tx.product_price.update({
            where: { id: existing.id },
            data: {
              price,
              ...(existing.sale_price !== null ? { sale_price: price } : {}),
              active: true,
              deleted_at: null,
              deleted_by: null,
              updated_by: userId,
            },
          });
          updatedProducts.add(`product:${item.product_id}`);
        }
      } else {
        await tx.product_price.create({
          data: {
            product_id: item.product_id,
            currency_id: currency.id,
            price,
            created_by: userId,
          },
        });
        updatedProducts.add(`product:${item.product_id}`);
      }
    }
    return updatedProducts.size;
  }

  async confirm(
    id: string,
    userId: string,
    assignedTo?: string | null,
    confirmEmptyDeliveryData = false,
    canUpdateGeneralPrices = false,
    hooks?: import('@/common/types/confirmation-hooks').ConfirmationHooks,
  ) {
    const companyId = getCurrentCompanyId();
    let previousOrderAssignee: string | null = null;
    let priceUpdateSummary: any = null;
    if (assignedTo) {
      const membership = companyId
        ? await this.db.getDefaultClient().company_users.findUnique({
            where: { company_id_user_id: { company_id: companyId, user_id: assignedTo } },
          })
        : null;
      if (!membership) throw new BadRequestException('El responsable seleccionado no pertenece a esta empresa');
    }

    const confirmed = await this.prisma.$transaction(async (tx) => {
      await hooks?.before?.(tx);
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.documents.findUnique({ where: { id }, select: { status: true } });
      if (!locked) throw new NotFoundException('Documento no encontrado');
      const doc = await this.findOne(id, tx);

      const category = doc.document_types?.category;
      const priceSettings = category === 'INVOICE'
        ? await tx.sales_flow_settings.upsert({
            where: { settings_key: 'default' },
            update: {},
            create: { settings_key: 'default' },
          })
        : null;
      if (category === 'ORDER') previousOrderAssignee = doc.assigned_to ?? null;

      if (category === 'ORDER') {
        const settings = await tx.sales_flow_settings.upsert({
          where: { settings_key: 'default' },
          update: {},
          create: { settings_key: 'default' },
        });
        const deliveryData = await tx.orden_venta_documents.findUnique({
          where: { document_id: id },
          select: {
            delivery_address: true,
            delivery_contact: true,
            delivery_phone: true,
            delivery_phones: true,
            delivery_time: true,
            delivery_instructions: true,
            transport_provider: true,
            confirmed_delivery_date: true,
          },
        });
        const deliveryAddress = deliveryData?.delivery_address;
        if (settings.require_order_delivery_address && !deliveryAddress?.trim()) {
          throw new BadRequestException('Completá la dirección de entrega de la Orden de Venta antes de confirmarla');
        }
        if (!settings.require_order_delivery_address
          && settings.warn_when_order_delivery_data_empty
          && !this.hasOrderDeliveryInformation(deliveryData)
          && !confirmEmptyDeliveryData) {
          throw new BadRequestException('La Orden de Venta no tiene datos de entrega. Confirmá explícitamente si querés continuar sin ellos');
        }
        const effectiveAssignee = assignedTo || doc.assigned_to || null;
        if (settings.require_order_assignee_on_confirmation && !effectiveAssignee) {
          throw new BadRequestException('Asigná un responsable antes de confirmar la Orden de Venta');
        }
      }

      const canConfirm = doc.status === STATUS_DRAFT || (['REMITO', 'INVOICE'].includes(category) && doc.status === STATUS_PENDING);
      if (!canConfirm) {
        throw new BadRequestException('El documento no se encuentra en un estado que permita confirmarlo');
      }
      const invoiceOrderId = category === 'INVOICE' && doc.parent_document?.document_types.category === 'ORDER'
        ? doc.parent_document_id : null;
      if (invoiceOrderId) await lockInvoiceOrder(tx, invoiceOrderId, doc.party_id);

      const fiscalAuthorizationSnapshot =
        category === 'REMITO' ? await this.fiscalAuthorizations.resolveForDocument(doc, tx) : null;

      if (!doc.document_items.length && category !== 'OPENING_BALANCE') {
        throw new BadRequestException('El documento no tiene ítems');
      }

      // La confirmación es la única puerta válida para activar una OV. Sincronizar
      // aquí evita que una operación creada mientras el total aún era cero deje
      // la orden sin saldo cobrable.
      if (category === 'ORDER' && doc.commercial_operation_id) {
        await tx.commercial_operations.update({
          where: { id: doc.commercial_operation_id },
          data: {
            ordered_total: doc.total,
            party_id: doc.party_id,
            currency_code: doc.currency_code,
            updated_at: new Date(),
            updated_by: userId,
          },
        });
      }

      await tx.documents.update({
        where: { id },
        data: {
          status: STATUS_CONFIRMED,
          ...(category === 'ORDER' && assignedTo ? { assigned_to: assignedTo } : {}),
          updated_at: new Date(),
          ...(fiscalAuthorizationSnapshot ?? {}),
        },
      });
      await this.recordStatusChange(tx, doc, STATUS_CONFIRMED, userId);

      if (category === 'ORDER' && assignedTo && assignedTo !== doc.assigned_to) {
        await this.notifications.createAssignment({
          tx,
          companyId,
          recipientUserId: assignedTo,
          actorUserId: userId,
          title: 'Te asignaron un pedido de venta',
          message: `Pedido N.º ${doc.number}`,
          targetPath: `/erp/sales/${doc.id}`,
          targetType: 'SALES_ORDER',
          targetId: doc.id,
        });
        if (doc.auditor_user_id) {
          await this.recordDocumentActivity(tx, doc, {
            eventType: 'RESPONSIBLE_ASSIGNED',
            message: `Orden de Venta N.º ${doc.number}: se asignó un responsable al confirmar.`,
            actorUserId: userId,
            notificationTitle: 'Cambió el responsable de un documento bajo tu seguimiento',
          });
        }
      }

      if (category === 'ORDER' && doc.document_types?.direction === 1) {
        await this.stockReservations.reserveSalesOrder(tx, doc.id, userId);
      }

      if (category === 'REMITO' && doc.document_types?.direction === 1) {
        await this.stockReservations.consumeForRemito(tx, doc, userId);
      }

      if (category === 'REMITO' && doc.parent_document_id) {
        await this.refreshOrderDeliveredQuantities(doc.parent_document_id, tx, userId);
      }

      // ─── Stock automático si affects_stock ──────────────────────
      if (category === 'REMITO' && doc.document_types?.affects_stock) {
        const direction = doc.document_types.direction === 1 ? 'OUT' : 'IN';

        for (const item of doc.document_items) {
          if (!item.product_id || item.products?.manages_stock === false) continue;

          const warehouseId = item.warehouse_id ?? doc.warehouse_id;
          if (!warehouseId) {
            throw new BadRequestException('Seleccioná el depósito de salida antes de confirmar el remito');
          }

          const warehouse = await tx.warehouses.findFirst({ where: { id: warehouseId, active: true } });
          if (!warehouse) throw new BadRequestException('El depósito seleccionado no existe o está inactivo');
          if (direction === 'OUT' && warehouse.is_virtual) {
            throw new BadRequestException(
              'La mercadería reservada continúa en tránsito. Recibí el contenedor en un depósito real antes de confirmar el remito',
            );
          }

          const qty = new Prisma.Decimal(item.quantity);
          const signedQty = direction === 'IN' ? qty : qty.neg();

          // Crear movimiento de stock
          await tx.warehouse_stock_movements.create({
            data: {
              warehouse_id: warehouse.id,
              product_id: item.product_id,
              movement_type: 'DOCUMENT',
              direction,
              quantity: qty,
              reference_type: 'document',
              reference_id: doc.id,
              created_by: userId,
            },
          });

          // Actualizar stock
          const stock = await tx.warehouse_stock.findUnique({
            where: {
              warehouse_id_product_id: {
                warehouse_id: warehouse.id,
                product_id: item.product_id,
              },
            },
          });

          if (!stock) {
            if (direction === 'OUT') {
              throw new BadRequestException(`No hay stock para el producto ${item.product_id}`);
            }
            await tx.warehouse_stock.create({
              data: {
                warehouse_id: warehouse.id,
                product_id: item.product_id,
                quantity: qty,
              },
            });
          } else {
            const availableQty = stock.quantity.minus(stock.reserved_quantity);
            if (direction === 'OUT' && availableQty.lessThan(qty)) {
              throw new BadRequestException(`Stock disponible insuficiente para el producto ${item.product_id}`);
            }
            const newQty = stock.quantity.plus(signedQty);
            if (newQty.isNegative()) {
              throw new BadRequestException(`Stock negativo no permitido para producto ${item.product_id}`);
            }
            await tx.warehouse_stock.update({
              where: { id: stock.id },
              data: { quantity: newQty, updated_at: new Date() },
            });
          }
        }
      }

      const defaultFlowSettings = ['ORDER', 'INVOICE'].includes(category)
        ? await tx.sales_flow_settings.upsert({
            where: { settings_key: 'default' },
            update: {},
            create: { settings_key: 'default' },
          })
        : null;
      const operationBasis = doc.commercial_operation?.accounting_basis ?? defaultFlowSettings?.accounting_basis;
      const operationControlsAccounting = Boolean(operationBasis && ['ORDER', 'INVOICE'].includes(category));
      const affectsAccounting = operationControlsAccounting
        ? category === 'ORDER'
          ? ['ORDER', 'ORDER_THEN_INVOICE'].includes(operationBasis)
          : ['INVOICE', 'ORDER_THEN_INVOICE'].includes(operationBasis)
        : doc.document_types?.affects_accounting;

      // ─── Cuenta corriente según política copiada en la operación ─────────
      if (doc.party_id && affectsAccounting) {
        let currencyCode = doc.currency_code;

        if (!currencyCode) {
          const baseCurrency = await tx.currencies.findFirst({ where: { is_base: true } });
          currencyCode = baseCurrency?.code ?? 'ARS';
        }

        const partyType = doc.document_types?.direction === 1 ? 'CUSTOMER' : 'SUPPLIER';
        const docTotal = doc.total.toNumber();

        const entryType =
          category === 'CREDIT_NOTE'
            ? 'CREDIT_NOTE'
            : category === 'DEBIT_NOTE'
              ? 'DEBIT_NOTE'
              : category === 'OPENING_BALANCE'
                ? 'OPENING_BALANCE'
                : 'INVOICE';

        const docTypeName = doc.document_types?.description ?? 'Documento';
        const docRef = doc.descrip;
        const description = docRef ? `${docTypeName} #${doc.number} - ${docRef}` : `${docTypeName} #${doc.number}`;

        const replacement = invoiceOrderId && operationBasis === 'ORDER_THEN_INVOICE'
          ? await getOrderReplacement(tx, invoiceOrderId, doc.party_id, currencyCode, docTotal)
          : null;
        if (replacement) {
          await this.currentAccountsService.addEntry(
            {
              party_id: doc.party_id,
              party_type: partyType,
              currency_code: currencyCode,
              type: 'CREDIT_NOTE',
              ...replacement,
              description: `Reemplazo de deuda provisoria por ${description}`,
              reference_type: 'order_invoice_replacement',
              reference_id: doc.id,
            },
            userId,
            tx,
          );
        }

        await this.currentAccountsService.addEntry(
          {
            party_id: doc.party_id,
            party_type: partyType,
            currency_code: currencyCode,
            type: entryType,
            amount: docTotal,
            exchange_rate: doc.exchange_rate ? Number(doc.exchange_rate) : undefined,
            rate_type: doc.rate_type ?? undefined,
            description,
            reference_type: 'document',
            reference_id: doc.id,
          },
          userId,
          tx,
        );
      }

      if (category === 'INVOICE' && priceSettings) {
        const globalPriceEnabled = priceSettings.update_sales_global_prices;
        const globalUpdatedProducts = globalPriceEnabled && canUpdateGeneralPrices
          ? await this.updateGeneralSalePricesFromInvoice(tx, doc, userId)
          : 0;
        priceUpdateSummary = {
          party: {
            enabled: priceSettings.update_sales_party_prices,
            name: doc.business_parties?.name ?? null,
            updated_products: 0,
          },
          global: {
            enabled: globalPriceEnabled,
            updated_products: globalUpdatedProducts,
            ...(globalPriceEnabled && !canUpdateGeneralPrices ? { skipped_reason: 'PERMISSION' } : {}),
          },
        };
      }

      await hooks?.after?.(tx);
      return tx.documents.findUnique({
        where: { id },
        include: {
          document_types: true,
          document_sequences: true,
          business_parties: true,
          document_items: {
            include: {
              products: true,
              document_item_taxes: { include: { taxes: true } },
            },
          },
          document_taxes: { include: { taxes: true } },
        },
      });
    }, { timeout: hooks ? 15_000 : 5_000 });

    if (
      confirmed?.document_types?.category === 'ORDER' &&
      assignedTo &&
      assignedTo !== previousOrderAssignee &&
      assignedTo !== userId &&
      companyId
    ) {
      try {
        await this.whatsAppNotifications.enqueueOrderAssignment({
          companyId,
          recipientUserId: assignedTo,
          documentId: confirmed.id,
          documentNumber: confirmed.number,
          documentReference: confirmed.ref?.trim() || confirmed.descrip?.trim(),
          partyName: confirmed.business_parties?.name,
          assignedAt: new Date(),
        });
      } catch (error) {
        this.logger.warn(`No se pudo encolar el aviso WhatsApp de la OV ${id}: ${String(error)}`);
      }
    }

    // La actualización de precios acordados es complementaria: un problema en
    // su historial no debe revertir una factura que ya pasó todas las validaciones.
    if (confirmed?.document_types?.category === 'INVOICE'
      && priceUpdateSummary?.party.enabled
      && confirmed.party_id) {
      try {
        const updatedProductIds = await this.prisma.$transaction((tx) =>
          this.productPartyPricing.captureDocumentPrices(tx, confirmed, 'SALE', userId),
        );
        priceUpdateSummary.party.updated_products = updatedProductIds.length;
      } catch (error) {
        priceUpdateSummary.party.failed = true;
        this.logger.warn(`No se pudo actualizar el precio por cliente al confirmar ${id}: ${String(error)}`);
      }
    }

    if (confirmed?.commercial_operation_id) {
      try {
        if (confirmed.document_types?.category === 'REMITO') {
          const operation = await this.prisma.commercial_operations.update({
            where: { id: confirmed.commercial_operation_id },
            data: { delivery_status: 'DELIVERED', updated_by: userId },
          });
          await this.prisma.documents.update({
            where: { id: operation.root_document_id },
            data: { status: 5, updated_at: new Date(), updated_by: userId },
          });
          return confirmed;
        }
        const operation = await this.commercialFlow.refresh(confirmed.commercial_operation_id);
        if (
          operation?.delivery_status === 'ELIGIBLE' &&
          operation.auto_create_delivery_note &&
          !operation.delivery_note_id
        ) {
          const remito = await this.deliver(operation.root_document_id, userId);
          await this.prisma.commercial_operations.update({
            where: { id: operation.id },
            data: { delivery_note_id: remito.id, delivery_status: 'DRAFT_CREATED', updated_by: userId },
          });
        }
      } catch (error) {
        this.logger.warn(
          `El documento ${id} se confirmó, pero no se pudo sincronizar su circuito comercial: ${String(error)}`,
        );
      }
    }

    return priceUpdateSummary ? { ...confirmed, price_update_summary: priceUpdateSummary } : confirmed;
  }

  // ─────────────────────────────────────────────
  // CANCEL
  // ─────────────────────────────────────────────
  async cancel(id: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${id}::uuid FOR UPDATE`;
      const doc = await this.findOne(id, tx);
      const category = doc.document_types?.category;
      const cancelledStatus = getCancelledDocumentStatus(category ?? '', doc.document_types?.direction ?? 1);
      const invoiceOrderId = category === 'INVOICE' && doc.parent_document?.document_types.category === 'ORDER'
        ? doc.parent_document_id : null;
      if (invoiceOrderId) {
        await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${invoiceOrderId}::uuid FOR UPDATE`;
      }

      // La cancelación debe ser idempotente. Esto también repara documentos que
      // llegaron al estado terminal por una transición histórica sin ejecutar
      // la reversión contable.
      if (doc.status === cancelledStatus) {
        await this.currentAccountsService.removeDocumentEffects(doc.id, userId, tx);
        if (invoiceOrderId) await refreshInvoicedQuantities(tx, invoiceOrderId);
        return tx.documents.findUnique({ where: { id } });
      }

      if (category === 'ORDER' && doc.child_documents.some((child: any) =>
        child.document_types.category === 'INVOICE' && child.status === STATUS_CONFIRMED)) {
        throw new BadRequestException('Antes de anular la orden de venta, anulá las facturas confirmadas vinculadas.');
      }

      // Validar que no existan pagos activos asociados al documento
      const associatedPayments = await tx.payment_documents.findMany({
        where: { document_id: id, payment: { deleted_at: null } },
        include: { payment: true },
      });

      const activePayments = associatedPayments.filter((ap) => !['CANCELLED', 'REVERSED'].includes(ap.payment.status));

      if (activePayments.length > 0) {
        const paymentList = activePayments.map(({ payment }) => `#${payment.number} (${payment.status})`).join(', ');
        const target = ['CREDIT_NOTE', 'DEBIT_NOTE'].includes(category ?? '') ? 'la nota' : 'el documento';
        throw new BadRequestException(
          `No se puede anular ${target} porque tiene ${activePayments.length} cobro${activePayments.length === 1 ? '' : 's'} activo${activePayments.length === 1 ? '' : 's'} asociado${activePayments.length === 1 ? '' : 's'}: ${paymentList}. Primero anulá esos cobros.`,
        );
      }

      if (
        doc.status === STATUS_CONFIRMED &&
        doc.document_types?.category === 'REMITO' &&
        doc.document_types?.affects_stock
      ) {
        const movements = await tx.warehouse_stock_movements.findMany({
          where: { reference_type: 'document', reference_id: doc.id, movement_type: 'DOCUMENT' },
        });
        for (const movement of movements) {
          const reverseDirection = movement.direction === 'OUT' ? 'IN' : 'OUT';
          const stock = await tx.warehouse_stock.findUnique({
            where: {
              warehouse_id_product_id: { warehouse_id: movement.warehouse_id, product_id: movement.product_id },
            },
          });
          if (reverseDirection === 'OUT' && (!stock || stock.quantity.lessThan(movement.quantity))) {
            throw new BadRequestException('No se puede anular: el stock recibido ya no está disponible');
          }
          await tx.warehouse_stock.upsert({
            where: {
              warehouse_id_product_id: { warehouse_id: movement.warehouse_id, product_id: movement.product_id },
            },
            create: {
              warehouse_id: movement.warehouse_id,
              product_id: movement.product_id,
              quantity: movement.quantity,
            },
            update: {
              quantity: reverseDirection === 'IN' ? { increment: movement.quantity } : { decrement: movement.quantity },
            },
          });
          await tx.warehouse_stock_movements.create({
            data: {
              warehouse_id: movement.warehouse_id,
              product_id: movement.product_id,
              movement_type: 'DOCUMENT_REVERSAL',
              direction: reverseDirection,
              quantity: movement.quantity,
              reference_type: 'document_reversal',
              reference_id: doc.id,
              created_by: userId,
            },
          });
        }
      }

      await tx.documents.update({
        where: { id },
        data: {
          status: cancelledStatus,
          updated_at: new Date(),
        },
      });
      await this.recordStatusChange(tx, doc, cancelledStatus, userId);

      if (doc.document_types?.category === 'REMITO' && doc.parent_document_id) {
        await this.refreshOrderDeliveredQuantities(doc.parent_document_id, tx, userId);
        await this.stockReservations.restoreRemitoConsumption(tx, doc.id, userId);
      }

      if (category === 'ORDER' && doc.document_types?.direction === 1) {
        await this.stockReservations.releaseOrder(tx, doc.id, userId);
      }
      // Retirar los movimientos que efectivamente se registraron aunque haya
      // cambiado la configuración desde que se confirmó la factura.
      if (doc.party_id && (doc.document_types?.affects_accounting || category === 'INVOICE' || category === 'ORDER')) {
        await this.currentAccountsService.removeDocumentEffects(doc.id, userId, tx);
      }
      if (invoiceOrderId) {
        await refreshInvoicedQuantities(tx, invoiceOrderId);
        if (doc.commercial_operation_id) await this.commercialFlow.refresh(doc.commercial_operation_id, tx);
      }

      return tx.documents.findUnique({ where: { id } });
    });
  }

  // ─────────────────────────────────────────────
  // REMOVE
  // ─────────────────────────────────────────────
  async getRemovalContext(id: string) {
    if (!id || id === 'undefined') throw new BadRequestException('ID inválido');
    const document = await this.prisma.documents.findFirst({
      where: { id, deleted_at: null },
      select: { status: true, document_types: { select: { category: true } } },
    });
    if (!document) throw new NotFoundException('Documento no encontrado');
    return document;
  }

  async remove(id: string, userId: string) {
    if (!id || id === 'undefined') throw new BadRequestException('ID inválido');

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${id}::uuid FOR UPDATE`;
      const doc = await tx.documents.findFirst({
        where: { id, deleted_at: null },
        include: { document_types: true },
      });
      if (!doc) throw new NotFoundException('Documento no encontrado');

      const category = doc.document_types?.category;
      if (category === 'INVOICE') {
        const childDocument = await tx.documents.findFirst({
          where: { parent_document_id: id },
          select: { id: true, number: true, document_types: { select: { category: true } } },
        });
        if (childDocument) {
          throw new BadRequestException(
            'No se puede enviar la factura a la papelera mientras conserve comprobantes relacionados, incluso si ya están en la papelera. Eliminá cada comprobante hijo por separado si las validaciones lo permiten; la cadena no se borra en cascada.',
          );
        }
      }
      const isNote = ['CREDIT_NOTE', 'DEBIT_NOTE'].includes(category ?? '');
      const canTrashCancelledNote = isNote && doc.status === STATUS_CANCELLED;

      if (canTrashCancelledNote) {
        await assertCanTrashCancelledNote(tx, doc);
        await this.currentAccountsService.removeDocumentEffects(id, userId, tx);
      } else if (isNote && doc.status !== STATUS_DRAFT) {
        throw new BadRequestException('Primero anulá la NC/ND desde su detalle. Después podrás enviarla a la papelera si cumple las condiciones de seguridad.');
      } else if (![STATUS_DRAFT, getCancelledDocumentStatus(category ?? '', doc.document_types?.direction ?? 1)].includes(doc.status)) {
        throw new BadRequestException('Solo se pueden enviar a la papelera documentos en borrador o anulados.');
      }

      const removed = await tx.documents.update({
        where: { id },
        data: { deleted_at: new Date(), deleted_by: userId, updated_at: new Date(), updated_by: userId },
      });
      if (category === 'INVOICE' && doc.parent_document_id) {
        const [order] = await tx.$queryRaw<{ id: string }[]>`
          SELECT d.id FROM tenant.documents d JOIN tenant.document_types t ON t.id = d.document_type_id
          WHERE d.id = ${doc.parent_document_id}::uuid AND t.category = 'ORDER' AND t.direction = 1
          FOR UPDATE OF d
        `;
        if (order) await refreshInvoicedQuantities(tx, order.id);
      }
      return removed;
    });
  }

  // ─────────────────────────────────────────────
  // ACCEPT (QUOTE → ORDER)
  // ─────────────────────────────────────────────
  async accept(id: string, userId: string) {
    const doc = await this.findOne(id);

    if (doc.status !== STATUS_CONFIRMED) {
      throw new BadRequestException('El presupuesto debe estar confirmado para aceptarlo');
    }

    // Buscar tipo de documento ORDER con la misma dirección
    const orderType = await this.prisma.document_types.findFirst({
      where: {
        category: 'ORDER',
        direction: doc.document_types.direction,
        active: true,
      },
      include: { document_sequences: true },
    });

    if (!orderType) {
      throw new NotFoundException('No hay tipo de documento "Orden" configurado. Creelo en Settings → Document Types.');
    }

    // Copiar items del presupuesto
    const hasCommercialAdjustments = Array.isArray(doc.commercial_adjustments) && doc.commercial_adjustments.length > 0;
    const items: ItemInput[] = doc.document_items.map((item) => {
      const unitPrice = hasCommercialAdjustments ? Number(item.original_unit_price ?? item.unit_price) : Number(item.unit_price);
      const discountPercentage = hasCommercialAdjustments ? Number(item.discount_percentage ?? 0) : 0;
      const price = Number(item.quantity) * unitPrice * (1 - discountPercentage / 100);
      return {
        product_id: item.product_id,
        commission_base_amount: price,
        item_instructions: item.item_instructions ?? null,
        variant_id: item.variant_id,
        quantity: Number(item.quantity),
        currency: item.currency_code ?? doc.currency_code ?? 'ARS',
        exchange_rate: Number(item.exchange_rate ?? 1),
        original_unit_price: unitPrice,
        unit_price: unitPrice,
        discount_percentage: discountPercentage,
        converted_unit_price: unitPrice,
        price,
        total: price,
        exempt_amount: 0,
        taxable_base: price,
        total_taxes: 0,
        taxes: [],
      };
    });

    const carriedAdjustments = this.carryCommercialAdjustments(doc, orderType, items);
    const totals = this.applyCommercialReductions(this.totalsService.calculate(items), carriedAdjustments);
    let createdId = '';

    await this.prisma.$transaction(async (tx) => {
      const sequenceId = await this.resolveSequence(orderType.id, null, orderType.document_sequences?.id ?? null, tx);
      const number = await this.getNextNumber(orderType.id, sequenceId, tx);
      const flowSettings = await tx.sales_flow_settings.upsert({
        where: { settings_key: 'default' },
        update: {},
        create: { settings_key: 'default' },
      });
      const auditorUserId = doc.auditor_user_id ?? flowSettings.default_order_auditor_id ?? null;

      const newDoc = await tx.documents.create({
        data: {
          document_type_id: orderType.id,
          document_sequence_id: sequenceId,
          party_id: doc.party_id,
          parent_document_id: doc.id,
          assigned_to: doc.assigned_to,
          auditor_user_id: auditorUserId,
          created_by: userId,
          number,
          date: new Date(),
          status: STATUS_DRAFT,
          currency_code: doc.currency_code,
          subtotal: totals.subtotal,
          exempt_amount: totals.exempt_amount,
          taxable_base: totals.taxable_base,
          total_taxes: totals.total_taxes,
          total: totals.total,
          commercial_adjustments: carriedAdjustments.adjustments as any,
          descrip: doc.descrip,
          ref: `PRES-${doc.number}`,
        },
      });

      createdId = newDoc.id;

      await this.persistItems(newDoc.id, items, tx);
      await this.commercialFlow.createForOrder(tx, newDoc, userId);
      await this.recordDocumentCreated(tx, { ...newDoc, auditor_user_id: auditorUserId, document_types: orderType }, userId);

      // Actualizar presupuesto a "Convertido" (status 5)
      await tx.documents.update({
        where: { id: doc.id },
        data: { status: 5, updated_at: new Date() },
      });
      await this.recordStatusChange(tx, doc, 5, userId);
    });

    return this.findOne(createdId);
  }

  // ─────────────────────────────────────────────
  // DELIVER (ORDER → REMITO)
  // ─────────────────────────────────────────────
  async deliver(id: string, userId: string) {
    const doc = await this.findOne(id);

    if (doc.commercial_operation_id) {
      const operation = await this.commercialFlow.refresh(doc.commercial_operation_id);
      if (operation?.delivery_status === 'PENDING') {
        throw new BadRequestException(this.deliveryBlockedMessage(operation));
      }
      if (operation?.delivery_note_id) return this.findOne(operation.delivery_note_id);
    }

    if (doc.status !== STATUS_CONFIRMED && doc.status !== STATUS_PENDING) {
      throw new BadRequestException('La orden debe estar aprobada o confirmada para crear un remito');
    }

    // Buscar tipo de documento REMITO con la misma dirección
    const remitoType = await this.prisma.document_types.findFirst({
      where: {
        category: 'REMITO',
        direction: doc.document_types.direction,
        active: true,
      },
      include: { document_sequences: true },
    });

    if (!remitoType) {
      throw new NotFoundException(
        'No hay tipo de documento "Remito" configurado. Creelo en Settings → Document Types.',
      );
    }

    // Copiar items de la orden
    const hasCommercialAdjustments = Array.isArray(doc.commercial_adjustments) && doc.commercial_adjustments.length > 0;
    const items: ItemInput[] = doc.document_items.map((item) => {
      const unitPrice = hasCommercialAdjustments ? Number(item.original_unit_price ?? item.unit_price) : Number(item.unit_price);
      const discountPercentage = hasCommercialAdjustments ? Number(item.discount_percentage ?? 0) : 0;
      const price = Number(item.quantity) * unitPrice * (1 - discountPercentage / 100);
      return {
        product_id: item.product_id,
        commission_base_amount: price,
        variant_id: item.variant_id,
        quantity: Number(item.quantity),
        currency: item.currency_code ?? doc.currency_code ?? 'ARS',
        exchange_rate: Number(item.exchange_rate ?? 1),
        original_unit_price: unitPrice,
        unit_price: unitPrice,
        discount_percentage: discountPercentage,
        converted_unit_price: unitPrice,
        price,
        total: price,
        exempt_amount: 0,
        taxable_base: price,
        total_taxes: 0,
        taxes: [],
      };
    });

    const carriedAdjustments = this.carryCommercialAdjustments(doc, remitoType, items);
    const totals = this.applyCommercialReductions(this.totalsService.calculate(items), carriedAdjustments);
    let createdId = '';

    await this.prisma.$transaction(async (tx) => {
      const sequenceId = await this.resolveSequence(remitoType.id, null, remitoType.document_sequences?.id ?? null, tx);
      const number = await this.getNextNumber(remitoType.id, sequenceId, tx);

      const newDoc = await tx.documents.create({
        data: {
          document_type_id: remitoType.id,
          document_sequence_id: sequenceId,
          party_id: doc.party_id,
          parent_document_id: doc.id,
          assigned_to: doc.assigned_to,
          auditor_user_id: doc.auditor_user_id,
          created_by: userId,
          number,
          date: new Date(),
          status: STATUS_DRAFT,
          currency_code: doc.currency_code,
          subtotal: totals.subtotal,
          exempt_amount: totals.exempt_amount,
          taxable_base: totals.taxable_base,
          total_taxes: totals.total_taxes,
          total: totals.total,
          commercial_adjustments: carriedAdjustments.adjustments as any,
          descrip: doc.descrip,
          ref: `OV-${doc.number}`,
          delivery_date: new Date(),
        },
      });

      createdId = newDoc.id;

      await this.persistItems(newDoc.id, items, tx);
      await this.recordDocumentCreated(tx, { ...newDoc, auditor_user_id: doc.auditor_user_id, document_types: remitoType }, userId);
      await this.commercialFlow.inheritFromParent(tx, newDoc.id, doc.id);

      if (doc.commercial_operation_id) {
        await tx.commercial_operations.update({
          where: { id: doc.commercial_operation_id },
          data: { delivery_note_id: newDoc.id, delivery_status: 'DRAFT_CREATED', updated_by: userId },
        });
      }

      // La OV se marca entregada al confirmar la salida, no al crear el borrador.
    });

    return this.findOne(createdId);
  }

  // ─────────────────────────────────────────────
  // PARTIAL DELIVER (OV → Remito parcial)
  // ─────────────────────────────────────────────
  async partialDeliver(id: string, items: { document_item_id: string; quantity: number }[], userId: string) {
    const doc = await this.findOne(id);

    if (doc.commercial_operation_id) {
      const operation = await this.commercialFlow.refresh(doc.commercial_operation_id);
      if (operation?.delivery_status === 'PENDING') {
        throw new BadRequestException(this.deliveryBlockedMessage(operation));
      }
      if (operation && !operation.allow_partial_delivery) {
        throw new BadRequestException('La política de esta operación no permite entregas parciales');
      }
    }

    if (doc.status !== STATUS_CONFIRMED && doc.status !== 1) {
      throw new BadRequestException('La orden debe estar confirmada o aprobada para despachar');
    }

    // Buscar tipo REMITO
    const remitoType = await this.prisma.document_types.findFirst({
      where: { category: 'REMITO', direction: doc.document_types.direction, active: true },
      include: { document_sequences: true },
    });

    if (!remitoType) {
      throw new NotFoundException('No hay tipo de documento "Remito" configurado');
    }

    // Validar cantidades
    const sourceItems = doc.document_items;
    for (const req of items) {
      const sourceItem = sourceItems.find((i) => i.id === req.document_item_id);
      if (!sourceItem) throw new BadRequestException(`Item ${req.document_item_id} no encontrado en la OV`);
      const alreadyDelivered = Number(sourceItem.quantity_delivered ?? 0);
      const pending = Number(sourceItem.quantity) - alreadyDelivered;
      if (req.quantity > pending) {
        throw new BadRequestException(
          `Cantidad ${req.quantity} excede el pendiente (${pending}) para item ${sourceItem.product_id}`,
        );
      }
    }

    // Crear remito con solo los items indicados
    const hasCommercialAdjustments = Array.isArray(doc.commercial_adjustments) && doc.commercial_adjustments.length > 0;
    const remitoItems: ItemInput[] = items.map((req) => {
      const sourceItem = sourceItems.find((i) => i.id === req.document_item_id)!;
      const unitPrice = hasCommercialAdjustments ? Number(sourceItem.original_unit_price ?? sourceItem.unit_price) : Number(sourceItem.unit_price);
      const discountPercentage = hasCommercialAdjustments ? Number(sourceItem.discount_percentage ?? 0) : 0;
      const price = unitPrice * req.quantity * (1 - discountPercentage / 100);
      return {
        product_id: sourceItem.product_id,
        item_instructions: sourceItem.item_instructions ?? null,
        variant_id: sourceItem.variant_id,
        warehouse_id: sourceItem.warehouse_id ?? doc.warehouse_id ?? null,
        quantity: req.quantity,
        currency: sourceItem.currency_code ?? doc.currency_code ?? 'ARS',
        exchange_rate: Number(sourceItem.exchange_rate ?? 1),
        original_unit_price: unitPrice,
        unit_price: unitPrice,
        discount_percentage: discountPercentage,
        converted_unit_price: unitPrice,
        price,
        total: price,
        exempt_amount: 0,
        taxable_base: price,
        total_taxes: 0,
        taxes: [],
      };
    });

    const carriedAdjustments = this.carryCommercialAdjustments(doc, remitoType, remitoItems);
    const totals = this.applyCommercialReductions(this.totalsService.calculate(remitoItems), carriedAdjustments);
    let createdId = '';

    await this.prisma.$transaction(async (tx) => {
      const sequenceId = await this.resolveSequence(remitoType.id, null, remitoType.document_sequences?.id ?? null, tx);
      const number = await this.getNextNumber(remitoType.id, sequenceId, tx);

      const newDoc = await tx.documents.create({
        data: {
          document_type_id: remitoType.id,
          document_sequence_id: sequenceId,
          party_id: doc.party_id,
          parent_document_id: doc.id,
          assigned_to: doc.assigned_to,
          auditor_user_id: doc.auditor_user_id,
          created_by: userId,
          number,
          date: new Date(),
          status: STATUS_DRAFT,
          currency_code: doc.currency_code,
          subtotal: totals.subtotal,
          exempt_amount: totals.exempt_amount,
          taxable_base: totals.taxable_base,
          total_taxes: totals.total_taxes,
          total: totals.total,
          commercial_adjustments: carriedAdjustments.adjustments as any,
          descrip: doc.descrip,
          ref: `OV-${doc.number}`,
          delivery_date: new Date(),
        },
      });

      createdId = newDoc.id;

      await this.persistItems(newDoc.id, remitoItems, tx);
      await this.recordDocumentCreated(tx, { ...newDoc, auditor_user_id: doc.auditor_user_id, document_types: remitoType }, userId);
      await this.commercialFlow.inheritFromParent(tx, newDoc.id, doc.id);

      // Actualizar tracking en items de la OV
      // La OV se actualiza cuando el remito queda efectivamente confirmado.
    });

    return this.findOne(createdId);
  }

  // ─────────────────────────────────────────────
  // PARTIAL INVOICE (OV → Factura parcial)
  // ─────────────────────────────────────────────
  async partialInvoice(id: string, items: { document_item_id: string; quantity: number }[], userId: string) {
    const doc = await this.findOne(id);

    if (doc.document_types.category !== 'ORDER' || doc.status < 1 || doc.status >= 7) {
      throw new BadRequestException('Solo se puede facturar una orden de venta aprobada y activa.');
    }
    if (!items?.length || items.some(item => !Number.isFinite(item.quantity) || item.quantity <= 0)
      || new Set(items.map(item => item.document_item_id)).size !== items.length) {
      throw new BadRequestException('Seleccioná renglones sin repetir y cantidades positivas.');
    }

    // Buscar tipo INVOICE
    const invoiceType = await this.prisma.document_types.findFirst({
      where: { category: 'INVOICE', direction: doc.document_types.direction, active: true },
      include: { document_sequences: true },
    });

    if (!invoiceType) {
      throw new NotFoundException('No hay tipo de documento "Factura" configurado');
    }

    // Validar cantidades
    const sourceItems = doc.document_items;
    for (const req of items) {
      const sourceItem = sourceItems.find((i) => i.id === req.document_item_id);
      if (!sourceItem) throw new BadRequestException(`Item ${req.document_item_id} no encontrado`);
      const alreadyInvoiced = Number(sourceItem.quantity_invoiced ?? 0);
      const pending = Number(sourceItem.quantity) - alreadyInvoiced;
      if (req.quantity > pending) {
        throw new BadRequestException(`Cantidad ${req.quantity} excede el pendiente (${pending})`);
      }
    }

    // La factura es el comprobante fiscal: recalcular con su tipo y fecha en
    // lugar de heredar el total de impuestos de la OV.
    const hasCommercialAdjustments = Array.isArray(doc.commercial_adjustments) && doc.commercial_adjustments.length > 0;
    const invoiceSourceItems = items.map((req) => {
      const sourceItem = sourceItems.find((i) => i.id === req.document_item_id)!;
      const unitPrice = hasCommercialAdjustments ? Number(sourceItem.original_unit_price ?? sourceItem.unit_price) : Number(sourceItem.unit_price);
      const discountPercentage = hasCommercialAdjustments ? Number(sourceItem.discount_percentage ?? 0) : 0;
      return {
        sourceItem,
        unitPrice,
        discountPercentage,
        discountedUnitPrice: unitPrice * (1 - discountPercentage / 100),
        quantity: req.quantity,
      };
    });

    const carriedAdjustments = this.carryCommercialAdjustments(doc, invoiceType, invoiceSourceItems.map((item) => ({
      product_id: item.sourceItem.product_id,
      quantity: item.quantity,
      original_unit_price: item.unitPrice,
      unit_price: item.discountedUnitPrice,
      discount_percentage: item.discountPercentage,
      price: item.quantity * item.discountedUnitPrice,
      total: item.quantity * item.discountedUnitPrice,
      exempt_amount: 0,
      taxable_base: item.quantity * item.discountedUnitPrice,
      total_taxes: 0,
      taxes: [],
      currency: item.sourceItem.currency_code ?? doc.currency_code ?? 'ARS',
      exchange_rate: Number(item.sourceItem.exchange_rate ?? doc.exchange_rate ?? 1),
    })));
    const invoiceDate = today();
    const fiscalCtx = await this.fiscalValidation.resolveFiscalContext({
      direction: 'SALE',
      partyId: doc.party_id,
      documentLetterType: invoiceType.letter_type ?? undefined,
    });
    const taxContext: TaxContext = {
      issuerCompanyId: getCurrentCompanyId() ?? '00000000-0000-0000-0000-000000000000',
      issuerVatCondition: fiscalCtx.issuerVatCondition || undefined,
      partnerId: doc.party_id ?? undefined,
      partnerVatCondition: fiscalCtx.partnerVatCondition || undefined,
      documentTypeId: invoiceType.id,
      documentLetterType: invoiceType.letter_type ?? undefined,
      currency: doc.currency_code ?? 'ARS',
      date: invoiceDate,
      jurisdictionId: doc.fiscal_jurisdiction_id ?? undefined,
      operationType: 'SALE',
      items: invoiceSourceItems.map((item) => ({
        productId: item.sourceItem.product_id,
        quantity: item.quantity,
        unitPrice: item.discountedUnitPrice,
      })),
    };
    const resolution = await this.taxResolution.resolve(taxContext);
    const adjustmentCalculation = this.taxCalculation.calculateWithCommercialAdjustments(
      resolution,
      taxContext.items,
      carriedAdjustments.adjustments,
    );
    const calculation = adjustmentCalculation.calculation;
    const currencyCode = doc.currency_code ?? 'ARS';
    const baseCurrency = await this.conversionService.getBaseCurrency();
    const isBase = currencyCode.toUpperCase() === baseCurrency.code.toUpperCase();
    const exchangeRate = Number(doc.exchange_rate ?? 1);
    const invoiceItems: ItemInput[] = calculation.document.items.map((item, index) => {
      const baseItem = invoiceSourceItems[index];
      return {
        product_id: item.productId ?? null,
        variant_id: baseItem.sourceItem.variant_id ?? null,
        warehouse_id: baseItem.sourceItem.warehouse_id ?? doc.warehouse_id ?? null,
        quantity: item.quantity,
        currency: currencyCode,
        exchange_rate: Number(baseItem.sourceItem.exchange_rate ?? exchangeRate),
        rate_type: baseItem.sourceItem.rate_type ?? doc.rate_type ?? null,
        original_unit_price: baseItem.unitPrice,
        unit_price: item.unitPrice,
        discount_percentage: baseItem.discountPercentage,
        converted_unit_price: isBase ? null : this.conversionService.convertAmount(item.unitPrice, exchangeRate),
        converted_price: isBase ? null : this.conversionService.convertAmount(item.total, exchangeRate),
        price: item.total,
        commission_base_amount: item.price,
        total: item.total,
        exempt_amount: item.exemptAmount,
        taxable_base: item.taxableBase,
        total_taxes: item.totalTaxes,
        taxes: item.taxes.map((tax) => ({
          tax_id: tax.tax_id,
          tax_rate: tax.rate,
          tax_amount: tax.amount,
          converted_tax_amount: isBase ? null : this.conversionService.convertAmount(tax.amount, exchangeRate),
          calculation_level: 'line',
          is_included_in_price: tax.isIncludedInPrice,
        })),
      };
    });
    const totals = {
      subtotal: calculation.document.subtotal,
      exempt_amount: calculation.document.exemptAmount,
      taxable_base: calculation.document.taxableBase,
      total_taxes: calculation.document.totalTaxes,
      total: calculation.document.total,
      documentTaxes: calculation.document.documentTaxes,
      commercial_adjustments: adjustmentCalculation.adjustments,
    };
    let createdId = '';

    await this.prisma.$transaction(async (tx) => {
      await lockInvoiceOrder(tx, id, doc.party_id);
      const sequenceId = await this.resolveSequence(
        invoiceType.id,
        null,
        invoiceType.document_sequences?.id ?? null,
        tx,
      );
      const number = await this.getNextNumber(invoiceType.id, sequenceId, tx);

      const newDoc = await tx.documents.create({
        data: {
          document_type_id: invoiceType.id,
          document_sequence_id: sequenceId,
          party_id: doc.party_id,
          parent_document_id: doc.id,
          assigned_to: doc.assigned_to,
          auditor_user_id: doc.auditor_user_id,
          fiscal_jurisdiction_id: doc.fiscal_jurisdiction_id ?? null,
          created_by: userId,
          number,
          date: parseLocalDateTime(invoiceDate),
          status: STATUS_DRAFT,
          currency_code: currencyCode,
          exchange_rate: exchangeRate,
          rate_type: doc.rate_type ?? null,
          subtotal: totals.subtotal,
          exempt_amount: totals.exempt_amount,
          taxable_base: totals.taxable_base,
          total_taxes: totals.total_taxes,
          total: totals.total,
          commercial_adjustments: totals.commercial_adjustments as any,
          descrip: doc.descrip,
          ref: `OV-${doc.number}`,
          ...(!isBase
            ? await this.conversionService.convertDocumentFields(
                currencyCode,
                exchangeRate,
                doc.rate_type ?? null,
                {
                  subtotal: Number(totals.subtotal),
                  exempt_amount: Number(totals.exempt_amount),
                  total_taxes: Number(totals.total_taxes),
                  total: Number(totals.total),
                  taxable_base: Number(totals.taxable_base),
                },
                parseLocalDateTime(invoiceDate),
              )
            : {}),
        },
      });

      createdId = newDoc.id;

      await this.persistItems(newDoc.id, invoiceItems, tx);
      await this.recordDocumentCreated(tx, { ...newDoc, auditor_user_id: doc.auditor_user_id, document_types: invoiceType }, userId);
      if (totals.documentTaxes.length) {
        await tx.document_taxes.createMany({
          data: totals.documentTaxes.map((tax) => ({
            document_id: newDoc.id,
            tax_id: tax.tax_id,
            tax_rate: tax.rate,
            taxable_base: tax.taxableBase,
            tax_amount: tax.amount,
            automatic_tax_amount: tax.amount,
            is_manual: false,
            converted_taxable_base: isBase ? null : this.conversionService.convertAmount(tax.taxableBase, exchangeRate),
            converted_tax_amount: isBase ? null : this.conversionService.convertAmount(tax.amount, exchangeRate),
          })),
        });
      }
      await this.commercialFlow.inheritFromParent(tx, newDoc.id, doc.id);

      // Revalidar el pendiente bajo el bloqueo de la orden.
      const currentItems = await tx.document_items.findMany({
        where: { document_id: id, deleted_at: null },
        select: { id: true, quantity: true, quantity_invoiced: true },
      });
      for (const req of items) {
        const sourceItem = currentItems.find(i => i.id === req.document_item_id);
        if (!sourceItem || Number(sourceItem.quantity_invoiced ?? 0) + req.quantity > Number(sourceItem.quantity) + 0.000001) {
          throw new ConflictException('Cambió la cantidad pendiente de la OV. Volvé a cargar la orden.');
        }
        const newInvoiced = Number(sourceItem.quantity_invoiced ?? 0) + req.quantity;
        await tx.document_items.update({
          where: { id: req.document_item_id },
          data: { quantity_invoiced: newInvoiced },
        });
      }
    });

    return this.findOne(createdId);
  }

  // ─────────────────────────────────────────────
  // DISPATCH FLOW (OV → Dispatch → Remito)
  // ─────────────────────────────────────────────
  async createDispatchFromDocument(id: string, userId: string) {
    const doc = await this.findOne(id);
    if (doc.document_types?.category !== 'ORDER') {
      throw new BadRequestException('La Orden de Despacho solo puede generarse desde una Orden de Venta');
    }
    const existing = await this.prisma.dispatch_orders.findFirst({
      where: { source_document_id: id, deleted_at: null },
    });
    if (existing)
      return this.prisma.dispatch_orders.findUnique({
        where: { id: existing.id },
        include: { customers: true, dispatch_items: { include: { product: true } }, dispatch_rates: true },
      });

    return this.prisma.dispatch_orders.create({
      data: {
        order_number: `OD-${doc.number}-${Date.now().toString().slice(-6)}`,
        status: 'PENDING',
        customer_id: doc.party_id,
        source_document_id: doc.id,
        created_by: userId,
        dispatch_items: {
          create: doc.document_items.map((item) => ({
            product_id: item.product_id,
            source_document_item_id: item.id,
            quantity: item.quantity,
            unit_price: item.unit_price,
            currency_code: item.currency_code ?? doc.currency_code,
          })),
        },
      },
      include: { customers: true, dispatch_items: { include: { product: true } }, dispatch_rates: true },
    });
  }

  async createRemitoFromDispatch(dispatchId: string, userId: string) {
    const dispatch = await this.prisma.dispatch_orders.findUnique({
      where: { id: dispatchId },
      include: { dispatch_items: true, source_document: true },
    });
    if (!dispatch) throw new NotFoundException('Orden de Despacho no encontrada');

    const existing = await this.prisma.documents.findFirst({
      where: { dispatch_order_id: dispatchId, document_types: { category: 'REMITO' }, deleted_at: null },
    });
    if (existing) return this.findOne(existing.id);

    const remitoType = await this.prisma.document_types.findFirst({
      where: { category: 'REMITO', direction: 1, active: true },
      include: { document_sequences: true },
    });
    if (!remitoType) throw new NotFoundException('No hay un tipo de Remito de venta configurado');
    if (!dispatch.dispatch_items.length) throw new BadRequestException('La Orden de Despacho no tiene productos');

    const sourceDocument = dispatch.source_document_id ? await this.findOne(dispatch.source_document_id) : null;
    const sourceHasCommercialAdjustments = Array.isArray(sourceDocument?.commercial_adjustments)
      && sourceDocument.commercial_adjustments.length > 0;
    const remitoItems: ItemInput[] = dispatch.dispatch_items.map((item) => {
      const sourceItem = sourceDocument?.document_items.find((source: any) => source.id === item.source_document_item_id);
      const unitPrice = sourceHasCommercialAdjustments
        ? Number(sourceItem?.original_unit_price ?? item.unit_price)
        : Number(item.unit_price);
      const discountPercentage = sourceHasCommercialAdjustments ? Number(sourceItem?.discount_percentage ?? 0) : 0;
      const price = Number(item.quantity) * unitPrice * (1 - discountPercentage / 100);
      return {
        product_id: item.product_id,
        item_instructions: sourceItem?.item_instructions ?? null,
        variant_id: sourceItem?.variant_id ?? null,
        warehouse_id: sourceItem?.warehouse_id ?? null,
        quantity: Number(item.quantity),
        currency: item.currency_code ?? sourceDocument?.currency_code ?? 'ARS',
        exchange_rate: Number(sourceItem?.exchange_rate ?? 1),
        original_unit_price: unitPrice,
        unit_price: unitPrice,
        discount_percentage: discountPercentage,
        converted_unit_price: unitPrice,
        price,
        total: price,
        exempt_amount: 0,
        taxable_base: price,
        total_taxes: 0,
        taxes: [],
      };
    });
    const carriedAdjustments = sourceDocument
      ? this.carryCommercialAdjustments(sourceDocument, remitoType, remitoItems)
      : { adjustments: [], netDiscount: 0, taxReduction: 0, totalReduction: 0 };
    const totals = this.applyCommercialReductions(this.totalsService.calculate(remitoItems), carriedAdjustments);

    let createdId = '';
    await this.prisma.$transaction(async (tx) => {
      const sequenceId = await this.resolveSequence(remitoType.id, null, remitoType.document_sequences?.id ?? null, tx);
      const number = await this.getNextNumber(remitoType.id, sequenceId, tx);
      const created = await tx.documents.create({
        data: {
          document_type_id: remitoType.id,
          document_sequence_id: sequenceId,
          party_id: dispatch.customer_id,
          parent_document_id: dispatch.source_document_id,
          assigned_to: dispatch.source_document?.assigned_to ?? null,
          auditor_user_id: dispatch.source_document?.auditor_user_id ?? null,
          dispatch_order_id: dispatch.id,
          number,
          date: new Date(),
          status: STATUS_DRAFT,
          currency_code: dispatch.dispatch_items[0]?.currency_code ?? 'ARS',
          subtotal: totals.subtotal,
          exempt_amount: totals.exempt_amount,
          taxable_base: totals.taxable_base,
          total_taxes: totals.total_taxes,
          total: totals.total,
          commercial_adjustments: carriedAdjustments.adjustments as any,
          ref: dispatch.order_number.substring(0, 50),
          descrip: 'Remito generado desde Orden de Despacho',
          created_by: userId,
        },
      });
      createdId = created.id;
      await this.recordDocumentCreated(tx, {
        ...created,
        auditor_user_id: dispatch.source_document?.auditor_user_id ?? null,
        document_types: remitoType,
      }, userId);
      await this.commercialFlow.inheritFromParent(tx, created.id, dispatch.source_document_id);
      await this.persistItems(created.id, remitoItems, tx);
    });
    return this.findOne(createdId);
  }

  // ─────────────────────────────────────────────
  // CHANGE STATUS (con validación de transiciones)
  // ─────────────────────────────────────────────
  async changeStatus(id: string, newStatus: number, userId: string) {
    const guardedDocument = await this.findOne(id);
    if (guardedDocument.document_types?.category === 'ORDER' && newStatus !== guardedDocument.status) {
      throw new BadRequestException(
        'Las órdenes de venta no permiten cambios manuales de estado. Usá Confirmar, Crear remito o Anular.',
      );
    }
    const doc = await this.findOne(id);
    const category = doc.document_types?.category;

    // Importar dinámicamente para evitar circular deps
    const { getValidTransitions } = await import('../documents/types/document-statuses.js');
    const valid = getValidTransitions(category, doc.status);

    if (!valid.includes(newStatus)) {
      throw new BadRequestException(`Transición inválida: ${doc.status} → ${newStatus} para categoría ${category}`);
    }
    if (category === 'INVOICE' && newStatus === STATUS_CANCELLED) return this.cancel(id, userId);
    if (category === 'INVOICE' && newStatus === STATUS_CONFIRMED) return this.confirm(id, userId);

    // Entregar un remito debe atravesar el mismo cierre que la confirmación:
    // asigna el CAI histórico, valida depósitos y registra la salida de stock.
    const closesRemito = category === 'REMITO' && newStatus === STATUS_CONFIRMED;
    if (closesRemito) {
      await this.confirm(id, userId);
    } else {
      await this.prisma.$transaction(async (tx) => {
        const changed = await tx.documents.updateMany({
          where: { id, status: doc.status, deleted_at: null },
          data: { status: newStatus, updated_at: new Date() },
        });
        if (!changed.count) throw new ConflictException('El comprobante cambió de estado. Volvé a abrirlo.');
        await this.recordStatusChange(tx, doc, newStatus, userId);
      });
    }

    // El remito entregado es el evento operativo que cierra despacho/viaje
    // y deja preparada la factura comercial.
    if (category === 'REMITO' && newStatus === 2) {
      if (doc.dispatch_order_id) {
        await this.prisma.$transaction(async (tx) => {
          await tx.dispatch_orders.update({
            where: { id: doc.dispatch_order_id! },
            data: { status: 'COMPLETED', confirmed_at: new Date(), updated_at: new Date() },
          });
          const tripIds = await tx.trip_stop_orders.findMany({
            where: { dispatch_order_id: doc.dispatch_order_id! },
            select: { trip_stop: { select: { trip_id: true } } },
          });
          for (const row of tripIds) {
            const remaining = await tx.trip_stop_orders.count({
              where: {
                trip_stop: { trip_id: row.trip_stop.trip_id },
                dispatch_order: { status: { notIn: ['COMPLETED', 'CANCELLED'] } },
              },
            });
            if (remaining === 0) {
              await tx.trips.update({
                where: { id: row.trip_stop.trip_id },
                data: { status: 'COMPLETED', updated_at: new Date() },
              });
            }
          }
        });
      }

      // La entrega no genera una factura. La facturación se inicia desde la OV.
    }

    return this.findOne(id);
  }

  // ─────────────────────────────────────────────
  // NEXT NUMBER
  // ─────────────────────────────────────────────
  private async getNextNumber(documentTypeId: string, sequenceId: string | null, tx?: any): Promise<number> {
    const db = tx ?? this.prisma;

    if (!sequenceId) {
      const last = await db.documents.findFirst({
        where: { document_type_id: documentTypeId },
        orderBy: { number: 'desc' },
      });
      return (last?.number ?? 0) + 1;
    }

    // Con secuencia: incrementar contador (cada PV tiene su propio rango)
    const seq = await db.document_sequences.update({
      where: { id: sequenceId },
      data: { current_number: { increment: 1 } },
    });
    return seq.current_number;
  }

  // ─────────────────────────────────────────────
  // COMPLETED TRIPS
  // ─────────────────────────────────────────────
  async getAllCompletedTripIds(): Promise<string[]> {
    const trips = await this.prisma.trips.findMany({
      where: {
        status: 'COMPLETED',
      },

      select: {
        id: true,
      },
    });

    return trips.map((t) => t.id);
  }

  // ─────────────────────────────────────────────
  // GET COMPLETED TRIPS PENDING INVOICING
  // ─────────────────────────────────────────────
  async getCompletedTripsPending() {
    const completedTrips = await this.prisma.trips.findMany({
      where: { status: 'COMPLETED' },
      select: {
        id: true,
        reference_number: true,
        status: true,
      },
    });

    const results: {
      id: string;
      reference_number: string | null;
      total_orders: number;
      total_amount: number;
    }[] = [];

    for (const trip of completedTrips) {
      const existingDocs = await this.prisma.documents.findMany({
        where: {
          ref: `TRIP-${trip.id}`.substring(0, 50),
          status: { in: [STATUS_DRAFT, STATUS_PENDING, STATUS_CONFIRMED] },
        },
        select: { id: true },
      });

      if (existingDocs.length > 0) continue;

      const tripOrders = await this.prisma.trip_stop_orders.findMany({
        where: { trip_stop: { trip_id: trip.id } },
        select: {
          dispatch_order: {
            select: {
              dispatch_rates: {
                select: { value: true },
              },
            },
          },
        },
      });

      const totalAmount = tripOrders.reduce((acc, row) => {
        const rates = row.dispatch_order?.dispatch_rates ?? [];
        return acc + rates.reduce((sum, r) => sum + Number(r.value), 0);
      }, 0);

      results.push({
        id: trip.id,
        reference_number: trip.reference_number,
        total_orders: tripOrders.length,
        total_amount: totalAmount,
      });
    }

    return results;
  }

  // ─────────────────────────────────────────────
  // GENERATE FROM SELECTED TRIPS
  // ─────────────────────────────────────────────
  async generateFromSelectedTrips(
    tripIds: string[],
    documentTypeId: string,
  ): Promise<{ results: { tripId: string; created: number; skipped: number }[] }> {
    const docType = await this.prisma.document_types.findUnique({
      where: { id: documentTypeId },
      select: { id: true, code: true, direction: true, category: true },
    });

    if (!docType) {
      throw new NotFoundException('Tipo de documento no encontrado');
    }
    if (docType.direction !== 1 || docType.category !== 'INVOICE') {
      throw new BadRequestException('Desde viajes solo se pueden generar facturas. Las notas deben crearse desde una factura confirmada.');
    }

    const results: { tripId: string; created: number; skipped: number }[] = [];

    for (const tripId of tripIds) {
      const result = await this.generateDraftsFromTrip(tripId, documentTypeId);
      results.push({ tripId, created: result.created, skipped: result.skipped });
    }

    return { results };
  }
}
