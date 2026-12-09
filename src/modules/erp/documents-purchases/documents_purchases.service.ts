// src/modules/erp/documents-purchases/documents_purchases.service.ts

import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';

import { Prisma } from '@/generated/prisma/client';

import { PrismaService } from '@/prisma/prisma.service';
import { parseLocalDateTime } from '@/common/utils/dates';
import {
  dateFilter,
  numberFilter,
  parseServerTableFilters,
  stringFilter,
} from '@/common/utils/server-table-filters';

import { CreateDocumentDto } from '../documents/dto/create-document.dto';

import { UpdateDocumentDto } from '../documents/dto/update-document.dto';

import { DocumentsPurchasesTotalsService } from './documents-purchases-totals';

import { CurrentAccountsService } from '../current-accounts/current-accounts.service';

import { TaxResolutionService } from '../tax-engine/services/tax-resolution.service';

import { TaxCalculationService } from '../tax-engine/services/tax-calculation.service';

import { CurrencyConversionService } from '../currencies/currency-conversion.service';

import { FiscalValidationService } from '@/common/services/fiscal-validation.service';
import { ProductPartyPricingService } from '../pricing/product-party-pricing/product-party-pricing.service';
import { FiscalAuthorizationsService } from '../fiscal-authorizations/fiscal-authorizations.service';
import { getCancelledDocumentStatus, type DocumentStatusExclusion } from '../documents/types/document-statuses';
import { assertCanTrashCancelledNote } from '../documents/utils/orphan-note-trash';
import { getPurchaseCreditNoteTotalsByInvoice } from '../documents/utils/credit-note-balance';
import { getDocumentBalanceAdjustmentTotals } from '../current-accounts/document-balance-adjustments';
import {
  receiveInternationalRemitoFromTransit,
  registerInternationalPurchaseInTransit,
  hasInternationalTransitMovements,
} from '@/modules/international-operations/international-stock';

import { getCurrentCompanyId } from '@/common/context/request-context.helpers';

import { ItemInput } from '../documents-sales/interfaces/item-input.interface';

import type { TaxContext } from '../tax-engine/interfaces/tax-context.interface';

const STATUS_DRAFT = 0;

const STATUS_PENDING = 1;

const STATUS_CONFIRMED = 2;

const STATUS_CANCELLED = 3;

@Injectable()
export class DocumentsPurchasesService {
  constructor(
    private readonly db: PrismaService,

    private readonly totalsService: DocumentsPurchasesTotalsService,

    private readonly currentAccountsService: CurrentAccountsService,

    private readonly taxResolution: TaxResolutionService,

    private readonly taxCalculation: TaxCalculationService,

    private readonly conversionService: CurrencyConversionService,

    private readonly fiscalValidation: FiscalValidationService,

    private readonly productPartyPricing: ProductPartyPricingService,

    private readonly fiscalAuthorizations: FiscalAuthorizationsService,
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
      status: STATUS_CONFIRMED,
      document_types: { category: 'INVOICE', direction: -1 },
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
      document_types: { category: 'INVOICE', direction: -1 },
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
      },
    });
    if (!invoice) throw new NotFoundException('Factura confirmada no encontrada');
    const creditsByInvoice = await getPurchaseCreditNoteTotalsByInvoice(this.prisma, [invoice.id]);
    const creditedAmount = creditsByInvoice.get(invoice.id) ?? 0;
    const adjustments = await getDocumentBalanceAdjustmentTotals(this.prisma, [invoice.id]);
    const adjustedAmount = adjustments.get(invoice.id) ?? 0;
    const pendingAmount = Math.max(0, Number(invoice.total) - Number(invoice.paid_amount) - creditedAmount - adjustedAmount);

    return {
      ...invoice,
      paid_amount: Number(invoice.paid_amount),
      credited_amount: creditedAmount,
      adjusted_amount: adjustedAmount,
      pending_amount: pendingAmount,
    };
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
      if (seq) return seq.id;
    }

    // 2. Junction table: priorizar is_default, sino primera vinculada
    const linked = await tx.document_type_sequences.findMany({
      where: { document_type_id: documentTypeId },
      orderBy: { is_default: 'desc' },
    });
    if (linked.length > 0) return linked[0].sequence_id;

    // 3. Fallback: legacy FK en document_types
    return legacyFallbackId ?? null;
  }

  // ─────────────────────────────────────────────
  // CREATE
  // ─────────────────────────────────────────────
  async create(dto: CreateDocumentDto, userId?: string, transactionClient?: any) {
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

    const isNcNd = ['CREDIT_NOTE', 'DEBIT_NOTE'].includes(docType.category);
    if (isNcNd && !dto.parent_document_id) {
      throw new BadRequestException('Seleccioná la factura de referencia para la nota de crédito/débito');
    }
    if (isNcNd && !dto.party_id) {
      throw new BadRequestException('Seleccioná el proveedor de la factura de referencia');
    }

    let commercialAdjustments = dto.commercial_adjustments ?? [];

    // ─── Validar parent_document_id ───────────
    if (dto.parent_document_id) {
      const parentDoc = await this.prisma.documents.findFirst({
        where: { id: dto.parent_document_id, deleted_at: null },
        include: {
          document_types: { select: { category: true, direction: true } },
        },
      });
      if (!parentDoc) {
        throw new BadRequestException('El documento referenciado no existe');
      }
      if (parentDoc.status < 1) {
        throw new BadRequestException('El documento referenciado debe estar aprobado');
      }
      const parentCategory = parentDoc.document_types?.category;
      const newCategory = docType.category;
      const isInvoice = newCategory === 'INVOICE';
      const isRemito = newCategory === 'REMITO';

      if (isNcNd && parentCategory !== 'INVOICE') {
        throw new BadRequestException('Solo se puede referenciar una factura');
      }
      if (isInvoice && parentCategory !== 'ORDER') {
        throw new BadRequestException('La factura de compra debe originarse en una orden de compra');
      }
      if (isRemito && parentCategory !== 'INVOICE') {
        throw new BadRequestException('El remito de compra debe originarse en una factura de compra');
      }
      if (isInvoice && (parentDoc.status < 2 || parentDoc.status >= 7)) {
        throw new BadRequestException('La orden de compra debe estar confirmada y activa');
      }
      if (isRemito && parentDoc.status !== 2) {
        throw new BadRequestException('La factura de compra debe estar confirmada');
      }
      if (parentDoc.document_types?.direction !== docType.direction) {
        throw new BadRequestException('El documento referenciado no coincide con la dirección del comprobante');
      }
      if (isNcNd && parentDoc.status !== STATUS_CONFIRMED) {
        throw new BadRequestException('La factura de referencia debe estar confirmada y activa');
      }
      if (isNcNd && (!parentDoc.party_id || dto.party_id !== parentDoc.party_id)) {
        throw new BadRequestException('El proveedor seleccionado debe coincidir con el de la factura de referencia.');
      }
      if (dto.party_id && parentDoc.party_id && dto.party_id !== parentDoc.party_id) {
        throw new BadRequestException('El cliente/proveedor no coincide con el de la factura referenciada');
      }

      if (dto.commercial_adjustments === undefined && Array.isArray(parentDoc.commercial_adjustments)) {
        commercialAdjustments = (parentDoc.commercial_adjustments as any[]).map((adjustment) => ({
          concept: adjustment.concept,
          value_type: adjustment.value_type,
          basis: adjustment.basis,
          value: Number(adjustment.value),
        }));
      }

      if (isInvoice || isRemito) {
        const existingChild = await this.prisma.documents.findFirst({
          where: {
            parent_document_id: dto.parent_document_id,
            deleted_at: null,
            status: { not: 3 },
            document_types: { category: newCategory },
          },
          select: { id: true },
        });
        if (existingChild) {
          throw new BadRequestException(
            isInvoice
              ? 'La orden de compra ya tiene una factura activa asociada'
              : 'La factura de compra ya tiene un remito activo asociado',
          );
        }
      }
    }

    if (commercialAdjustments.length && !docType.accepts_commercial_adjustments) {
      throw new BadRequestException('Este tipo de documento no acepta conceptos comerciales. Activá la opción en su configuración para transferirlos.');
    }

    // ─── Validar contexto fiscal (proveedor emisor × empresa receptor) ──
    const fiscalCtx = await this.fiscalValidation.resolveFiscalContext({
      direction: 'PURCHASE',
      partyId: dto.party_id,
      documentLetterType: docType.letter_type ?? undefined,
    });

    // ─── Tax Engine: resolver impuestos ──────────────────────────

    const taxContext: TaxContext = {
      issuerCompanyId: getCurrentCompanyId() ?? '00000000-0000-0000-0000-000000000000',
      issuerVatCondition: fiscalCtx.issuerVatCondition || undefined,
      partnerId: dto.party_id ?? undefined,
      partnerVatCondition: fiscalCtx.partnerVatCondition || undefined,
      documentTypeId: dto.document_type_id,
      documentLetterType: docType.letter_type ?? undefined,
      currency: dto.currency_code ?? 'ARS',
      date: dto.date,
      jurisdictionId: dto.fiscal_jurisdiction_id,
      operationType: 'PURCHASE',
      items: dtoItems.map((i) => ({
        productId: i.product_id,
        quantity: Number(i.quantity),
        unitPrice: i.net_subtotal_override != null
          ? Number(i.net_subtotal_override) / Number(i.quantity)
          : Number(i.unit_price) * (1 - Math.min(100, Math.max(0, Number(i.discount_percentage ?? 0))) / 100),
      })),
    };

    const resolution = await this.taxResolution.resolve(taxContext);
    const adjustmentCalculation = this.taxCalculation.calculateWithCommercialAdjustments(
      resolution,
      taxContext.items,
      commercialAdjustments,
    );
    const calculation = adjustmentCalculation.calculation;
    if (dto.taxes?.some((t) => t.manual && !t.modification_reason?.trim())) {
      throw new BadRequestException('Indicá el motivo de la modificación manual de IIBB');
    }
    const automaticDocumentTaxes = calculation.document.documentTaxes.map((t) => ({ ...t }));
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

    console.log('[PurchasesService] Tax Engine result:', JSON.stringify(calculation.document, null, 2));

    // ─── Resolver exchange rate ──────────────────────────────────
    const currencyCode = dto.currency_code ?? 'ARS';
    const baseCurrency = await this.conversionService.getBaseCurrency();
    const isBase = currencyCode.toUpperCase() === baseCurrency.code.toUpperCase();

    let exchangeRate = dto.exchange_rate ?? 1;
    let rateType = (dto.rate_type as any) ?? null;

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

    // Congelar la conversión usada por cada renglón. La cantidad y el precio
    // del comprobante permanecen en unidad de compra; stock y costo se
    // normalizan a la unidad base del producto.
    const productIds = [...new Set((dto.items ?? []).map((item) => item.product_id).filter(Boolean))] as string[];
    const purchaseProducts = productIds.length
      ? await this.prisma.products.findMany({
          where: { id: { in: productIds } },
          select: { id: true, purchase_unit_id: true, purchase_to_stock_factor: true },
        })
      : [];
    const purchaseProductMap = new Map<
      string,
      {
        id: string;
        purchase_unit_id: string | null;
        purchase_to_stock_factor: Prisma.Decimal;
      }
    >(purchaseProducts.map((product) => [product.id, product]));

    // ─── Mapear resultado del Tax Engine a ItemInput[] ──────────
    const items: ItemInput[] = calculation.document.items.map((item, idx) => ({
      product_id: item.productId ?? null,
      variant_id: dto.items?.[idx]?.variant_id ?? null,
      warehouse_id: dto.items?.[idx]?.warehouse_id ?? dto.warehouse_id ?? null,
      quantity: item.quantity,
      purchase_unit_id:
        dto.items?.[idx]?.purchase_unit_id ??
        (item.productId ? purchaseProductMap.get(item.productId)?.purchase_unit_id : null),
      unit_conversion_factor: Number(
        dto.items?.[idx]?.unit_conversion_factor ??
          (item.productId ? purchaseProductMap.get(item.productId)?.purchase_to_stock_factor : 1) ??
          1,
      ),
      stock_quantity:
        item.quantity *
        Number(
          dto.items?.[idx]?.unit_conversion_factor ??
            (item.productId ? purchaseProductMap.get(item.productId)?.purchase_to_stock_factor : 1) ??
            1,
        ),
      currency: currencyCode,
      exchange_rate: exchangeRate,
      original_unit_price: Number(dtoItems[idx]?.unit_price ?? item.unitPrice),
      unit_price: item.unitPrice,
      discount_percentage: Number(dtoItems[idx]?.discount_percentage ?? 0),
      converted_unit_price: isBase ? null : this.conversionService.convertAmount(item.unitPrice, exchangeRate),
      // `price` is the line subtotal before taxes; `total` includes line taxes.
      // Persisting the latter as price made the detail add VAT a second time.
      price: item.price,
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
    }));

    // Usar totals del Tax Engine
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

    if (docType.category === 'INVOICE' && dto.supplier_total != null) {
      // Keep the tax engine's subtotal and taxes; only reconcile the payable
      // total with the supplier's source document. The difference is visible
      // as a document-level rounding/source adjustment in the UI.
      totals.total = Number(dto.supplier_total);
    }

    let createdId = '';

    const persistDocument = async (tx: any) => {
      const sequenceId = await this.resolveSequence(
        dto.document_type_id,
        dto.document_sequence_id,
        docType.document_sequences?.id ?? null,
        tx,
      );

      const number = await this.getNextNumber(dto.document_type_id, sequenceId, tx);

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

          currency_code: currencyCode,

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

          created_by: userId ?? null,

          ...(!isBase
            ? await this.conversionService.convertDocumentFields(
                currencyCode,
                exchangeRate,
                rateType,
                {
                  subtotal: totals.subtotal,
                  exempt_amount: totals.exempt_amount,
                  taxable_base: totals.taxable_base,
                  total_taxes: totals.total_taxes,
                  total: totals.total,
                },
                parseLocalDateTime(dto.date),
              )
            : {}),
        },
      });

      createdId = document.id;

      // ─── Crear extensión según categoría ────────────────────────
      if (docType.category === 'ORDER') {
        await tx.orden_compra_documents.create({
          data: {
            document_id: document.id,
            priority: dto.priority ?? null,
            delivery_address: dto.delivery_address ?? null,
            delivery_contact: dto.delivery_contact ?? null,
            delivery_phone: dto.delivery_phone ?? null,
            delivery_time: dto.delivery_time ?? null,
            delivery_instructions: dto.delivery_instructions ?? null,
            transport_provider: dto.transport_provider ?? null,
            confirmed_delivery_date: dto.confirmed_delivery_date ? new Date(dto.confirmed_delivery_date) : null,
            buyer_id: dto.buyer_id ?? null,
          },
        });
      }

      await this.persistItems(
        document.id,

        items,

        tx,
      );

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
      if (docType.category === 'INVOICE' && dto.parent_document_id) {
        const assignments = await tx.international_operation_documents.findMany({
          where: { document_id: dto.parent_document_id, container_id: { not: null }, container: { deleted_at: null }, operation: { deleted_at: null } },
          select: { operation_id: true, container_id: true, expense_type: true, custom_expense_description: true, exchange_rate: true, document: { select: { currency_code: true } } },
          take: 2,
        });
        if (assignments.length > 1) throw new BadRequestException('La OC tiene varias asociaciones internacionales. Revisá su contenedor antes de facturar.');
        const assignment = assignments[0];
        if (assignment) {
          if (assignment.document.currency_code !== currencyCode) throw new BadRequestException('La factura debe conservar la moneda de la OC internacional para heredar su contenedor y cotización');
          await tx.international_operation_documents.create({ data: {
            operation_id: assignment.operation_id, document_id: document.id, container_id: assignment.container_id,
            expense_type: assignment.expense_type, custom_expense_description: assignment.custom_expense_description,
            exchange_rate: assignment.exchange_rate,
          } });
        }
      }
    };
    if (transactionClient) await persistDocument(transactionClient);
    else await this.prisma.$transaction(persistDocument);

    if (!createdId) {
      throw new BadRequestException('No se pudo crear el documento');
    }

    return this.findOne(createdId, transactionClient);
  }

  // ─────────────────────────────────────────────
  // UPDATE
  // ─────────────────────────────────────────────
  async update(
    id: string,

    dto: UpdateDocumentDto,
  ) {
    const doc = await this.findOne(id);

    if (dto.expected_updated_at && new Date(dto.expected_updated_at).getTime() !== new Date(doc.updated_at).getTime()) {
      throw new ConflictException(
        'Este documento fue modificado por otra persona. Recargá la página antes de guardar para no sobrescribir sus cambios.',
      );
    }

    if (doc.status === STATUS_CONFIRMED) {
      throw new BadRequestException('No se puede modificar un documento confirmado');
    }

    if (doc.status === getCancelledDocumentStatus(
      doc.document_types?.category ?? '',
      doc.document_types?.direction ?? -1,
    )) {
      throw new BadRequestException('No se puede modificar un documento anulado');
    }

    const docCategory = doc.document_types?.category;
    const isNcNd = ['CREDIT_NOTE', 'DEBIT_NOTE'].includes(docCategory);
    const referenceParentId = dto.parent_document_id !== undefined
      ? dto.parent_document_id
      : doc.parent_document_id;
    if (isNcNd) {
      const referencePartyId = dto.party_id ?? doc.party_id;
      if (!referenceParentId) {
        throw new BadRequestException('Seleccioná la factura de referencia para la nota de crédito/débito');
      }
      if (!referencePartyId) {
        throw new BadRequestException('Seleccioná el proveedor de la factura de referencia');
      }

      const parentDoc = await this.prisma.documents.findFirst({
        where: { id: referenceParentId, deleted_at: null },
        include: { document_types: { select: { category: true, direction: true } } },
      });
      if (!parentDoc || parentDoc.document_types?.category !== 'INVOICE') {
        throw new BadRequestException('Solo se puede referenciar una factura activa');
      }
      if (parentDoc.status !== STATUS_CONFIRMED) {
        throw new BadRequestException('La factura de referencia debe estar confirmada y activa');
      }
      if (parentDoc.document_types?.direction !== doc.document_types?.direction) {
        throw new BadRequestException('El documento referenciado no coincide con la dirección del comprobante');
      }
      if (!parentDoc.party_id || referencePartyId !== parentDoc.party_id) {
        throw new BadRequestException('El proveedor seleccionado debe coincidir con el de la factura de referencia.');
      }
    }

    const hasNewAdjustments = Boolean(dto.commercial_adjustments?.length)
      && (!Array.isArray(doc.commercial_adjustments) || doc.commercial_adjustments.length === 0);
    if (hasNewAdjustments && !doc.document_types?.accepts_commercial_adjustments) {
      throw new BadRequestException('Este tipo de documento no acepta conceptos comerciales. Activá la opción en su configuración.');
    }

    let items: ItemInput[] | null = null;

    let totals: any = null;

    // ─── Resolver exchange rate for update ────────────────────
    const updateCurrencyCode = dto.currency_code ?? doc.currency_code ?? 'ARS';
    const updateBaseCurrency = await this.conversionService.getBaseCurrency();
    const updateIsBase = updateCurrencyCode.toUpperCase() === updateBaseCurrency.code.toUpperCase();

    let updateExchangeRate = dto.exchange_rate ?? Number(doc.exchange_rate) ?? 1;
    let updateRateType = (dto.rate_type as any) ?? doc.rate_type ?? null;

    if (dto.items?.length) {
      if (!dto.currency_code) {
        throw new BadRequestException('currency_code es requerido');
      }

      const docType = await this.prisma.document_types.findUnique({
        where: { id: doc.document_type_id },
      });

      const partnerId = dto.party_id ?? doc.party_id;
      const fiscalCtx = await this.fiscalValidation.resolveFiscalContext({
        direction: 'PURCHASE',
        partyId: partnerId,
        documentLetterType: docType?.letter_type ?? undefined,
      });

      const taxContext: TaxContext = {
        issuerCompanyId: getCurrentCompanyId() ?? '00000000-0000-0000-0000-000000000000',
        issuerVatCondition: fiscalCtx.issuerVatCondition || undefined,
        partnerId: partnerId ?? undefined,
        partnerVatCondition: fiscalCtx.partnerVatCondition || undefined,
        documentTypeId: doc.document_type_id,
        documentLetterType: docType?.letter_type ?? undefined,
        currency: dto.currency_code,
        date: dto.date ?? new Date(doc.date).toISOString(),
        operationType: 'PURCHASE',
        items: dto.items.map((i) => ({
          productId: i.product_id,
          quantity: Number(i.quantity),
          unitPrice: i.net_subtotal_override != null
            ? Number(i.net_subtotal_override) / Number(i.quantity)
            : Number(i.unit_price) * (1 - Math.min(100, Math.max(0, Number(i.discount_percentage ?? 0))) / 100),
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
      const updateProductIds = [...new Set(dto.items.map((item) => item.product_id).filter(Boolean))] as string[];
      const updateProducts = updateProductIds.length
        ? await this.prisma.products.findMany({
            where: { id: { in: updateProductIds } },
            select: { id: true, purchase_unit_id: true, purchase_to_stock_factor: true },
          })
        : [];
      const updateProductMap = new Map<
        string,
        {
          id: string;
          purchase_unit_id: string | null;
          purchase_to_stock_factor: Prisma.Decimal;
        }
      >(updateProducts.map((product) => [product.id, product]));

      items = calculation.document.items.map((item, idx) => ({
        product_id: item.productId ?? null,
        variant_id: dto.items?.[idx]?.variant_id ?? null,
        warehouse_id: dto.items?.[idx]?.warehouse_id ?? dto.warehouse_id ?? doc.warehouse_id ?? null,
        quantity: item.quantity,
        purchase_unit_id:
          dto.items?.[idx]?.purchase_unit_id ??
          (item.productId ? updateProductMap.get(item.productId)?.purchase_unit_id : null),
        unit_conversion_factor: Number(
          dto.items?.[idx]?.unit_conversion_factor ??
            (item.productId ? updateProductMap.get(item.productId)?.purchase_to_stock_factor : 1) ??
            1,
        ),
        stock_quantity:
          item.quantity *
          Number(
            dto.items?.[idx]?.unit_conversion_factor ??
              (item.productId ? updateProductMap.get(item.productId)?.purchase_to_stock_factor : 1) ??
              1,
          ),
        currency: updateCurrencyCode,
        exchange_rate: updateExchangeRate,
        original_unit_price: Number(dto.items?.[idx]?.unit_price ?? item.unitPrice),
        unit_price: item.unitPrice,
        discount_percentage: Number(dto.items?.[idx]?.discount_percentage ?? 0),
        converted_unit_price: updateIsBase
          ? null
          : this.conversionService.convertAmount(item.unitPrice, updateExchangeRate),
        price: item.price,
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
      }));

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
        })),
      };

      if (docType?.category === 'INVOICE' && dto.supplier_total != null) {
        totals.total = Number(dto.supplier_total);
      }
    }

    await this.prisma.$transaction(async (tx) => {
      if (
        docCategory === 'QUOTE'
        && Number(doc.document_types?.direction) === -1
        && dto.status === getCancelledDocumentStatus(docCategory, -1)
      ) {
        await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${id}::uuid FOR UPDATE`;
        await this.assertPurchaseQuoteCanBeCancelled(tx, id);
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
          party_id: dto.party_id ?? doc.party_id,
          ...(isNcNd ? { parent_document_id: referenceParentId! } : {}),
          warehouse_id: dto.warehouse_id ?? doc.warehouse_id,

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
                  subtotal: totals.subtotal,
                  exempt_amount: totals.exempt_amount,
                  taxable_base: totals.taxable_base,
                  total_taxes: totals.total_taxes,
                  total: totals.total,
                },
                parseLocalDateTime(dto.date ?? doc.date),
              )
            : {}),
        },
      });
    });

    // ─── Upsert extensión ORDER ──────────────────────────────────
    if (doc.document_types?.category === 'ORDER') {
      await this.prisma.orden_compra_documents.upsert({
        where: { document_id: id },
        create: {
          document_id: id,
          priority: dto.priority ?? null,
          delivery_address: dto.delivery_address ?? null,
          delivery_contact: dto.delivery_contact ?? null,
          delivery_phone: dto.delivery_phone ?? null,
          delivery_time: dto.delivery_time ?? null,
          delivery_instructions: dto.delivery_instructions ?? null,
          transport_provider: dto.transport_provider ?? null,
          confirmed_delivery_date: dto.confirmed_delivery_date ? new Date(dto.confirmed_delivery_date) : null,
          buyer_id: dto.buyer_id ?? null,
        },
        update: {
          ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
          ...(dto.delivery_address !== undefined ? { delivery_address: dto.delivery_address } : {}),
          ...(dto.delivery_contact !== undefined ? { delivery_contact: dto.delivery_contact } : {}),
          ...(dto.delivery_phone !== undefined ? { delivery_phone: dto.delivery_phone } : {}),
          ...(dto.delivery_time !== undefined ? { delivery_time: dto.delivery_time } : {}),
          ...(dto.delivery_instructions !== undefined ? { delivery_instructions: dto.delivery_instructions } : {}),
          ...(dto.transport_provider !== undefined ? { transport_provider: dto.transport_provider } : {}),
          ...(dto.confirmed_delivery_date !== undefined
            ? { confirmed_delivery_date: dto.confirmed_delivery_date ? new Date(dto.confirmed_delivery_date) : null }
            : {}),
          ...(dto.buyer_id !== undefined ? { buyer_id: dto.buyer_id } : {}),
        },
      });
    }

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

    for (const item of items) {
      const docItem = await tx.document_items.create({
        data: {
          document_id: documentId,

          product_id: item.product_id ?? null,

          warehouse_id: item.warehouse_id ?? null,

          variant_id: item.variant_id ?? null,

          quantity: item.quantity,

          purchase_unit_id: item.purchase_unit_id ?? null,

          unit_conversion_factor: item.unit_conversion_factor ?? 1,

          stock_quantity: item.stock_quantity ?? item.quantity,

          unit_price: item.unit_price,

          original_unit_price: item.original_unit_price,

          discount_percentage: item.discount_percentage ?? 0,

          currency_code: item.currency,

          exchange_rate: item.exchange_rate,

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

  // ─────────────────────────────────────────────
  // FIND ALL
  // ─────────────────────────────────────────────
  async findAll(
    documentTypeId?: string,

    status?: number,

    category?: string | string[],

    direction?: number,

    userId?: string,

    includeCreator = false,

    page?: number,

    pageSize?: number,

    search?: string,

    sort?: string,

    order?: 'asc' | 'desc',

    excludeCancelled = false,

    rawFilters?: string,

    excludeOpeningBalances = false,

    excludeStatuses: DocumentStatusExclusion[] = [],
  ) {
    const and: any[] = [];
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
      if (filter.column === 'supplier' || filter.column === 'client') {
        const condition = stringFilter(filter.value, filter.operator);
        if (condition) and.push({ business_parties: { name: condition } });
        continue;
      }
      if (filter.column === 'descrip' || filter.column === 'ref') {
        const condition = stringFilter(filter.value, filter.operator);
        if (condition) and.push({ [filter.column]: condition });
        continue;
      }
      if (['number', 'status', 'total'].includes(filter.column)) {
        const condition = numberFilter(filter.value, filter.operator);
        if (condition !== undefined) and.push({ [filter.column]: condition });
        continue;
      }
      if (filter.column === 'date' || filter.column === 'created_at') {
        const condition = dateFilter(filter.value, filter.operator);
        if (condition) and.push({ [filter.column]: condition });
      }
    }
    const categories = Array.isArray(category) ? category : category ? [category] : [];
    const cancelledFilters = excludeCancelled
      ? categories.map((documentCategory) => ({
          NOT: {
            document_types: { category: documentCategory },
            status: getCancelledDocumentStatus(documentCategory, direction ?? -1),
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
          direction: direction ?? -1,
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

        ...(excludeOpeningBalances ? { source: { not: 'opening_balance' } } : {}),

        ...(and.length || cancelledFilters.length || hiddenStatusFilters.length
          ? { AND: [...and, ...cancelledFilters, ...hiddenStatusFilters] }
          : {}),
    };
    const directionOrder = order === 'asc' ? 'asc' : 'desc';
    const sortableFields = new Set(['number', 'date', 'status', 'total', 'created_at']);
    const orderBy: any = sort === 'client' || sort === 'supplier'
      ? { business_parties: { name: directionOrder } }
      : { [sortableFields.has(sort ?? '') ? sort! : 'created_at']: directionOrder };
    const include = {
        document_types: true,

        business_parties: true,

        _count: { select: { child_documents: true, payment_documents: true } },

        document_items: {
          include: {
            products: true,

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

    const invoiceIds = rawDocuments
      .filter((document: any) => document.document_types?.category === 'INVOICE' && Number(document.document_types?.direction) === -1)
      .map((document: any) => document.id);
    const creditTotals = await getPurchaseCreditNoteTotalsByInvoice(this.prisma, invoiceIds);
    const adjustmentTotals = await getDocumentBalanceAdjustmentTotals(this.prisma, rawDocuments
      .filter(document => ['INVOICE', 'OPENING_BALANCE'].includes(document.document_types?.category ?? ''))
      .map(document => document.id));
    let documents: any[] = rawDocuments.map((document: any) => {
      if (!['INVOICE', 'OPENING_BALANCE'].includes(document.document_types?.category ?? '')
        || Number(document.document_types?.direction) !== -1) return document;
      const creditedAmount = creditTotals.get(document.id) ?? 0;
      const adjustedAmount = adjustmentTotals.get(document.id) ?? 0;
      return {
        ...document,
        credited_amount: creditedAmount,
        adjusted_amount: adjustedAmount,
        pending_amount: Math.max(0, Number(document.total) - Number(document.paid_amount) - creditedAmount - adjustedAmount),
      };
    });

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
  // FIND ONE
  // ─────────────────────────────────────────────
  async findOne(id: string, client = this.prisma) {
    if (!id || id === 'undefined') {
      throw new BadRequestException('ID inválido');
    }

    const doc = await client.documents.findFirst({
      where: { id, deleted_at: null },

      include: {
        document_types: true,
        document_sequences: true,
        business_parties: true,
        warehouse: true,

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

        international_operation_quotes: {
          where: { deleted_at: null },
          select: {
            id: true,
            operation_id: true,
            container_id: true,
            operation: { select: { id: true, number: true, name: true } },
          },
        },

        orden_compra_doc: true,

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

    if (doc.document_types?.category === 'INVOICE' && Number(doc.document_types?.direction) === -1) {
      const creditTotals = await getPurchaseCreditNoteTotalsByInvoice(this.prisma, [doc.id]);
      doc.credited_amount = creditTotals.get(doc.id) ?? 0;
    }
    if (['INVOICE', 'OPENING_BALANCE'].includes(doc.document_types?.category ?? '') && Number(doc.document_types?.direction) === -1) {
      const adjustments = await getDocumentBalanceAdjustmentTotals(this.prisma, [doc.id]);
      doc.adjusted_amount = adjustments.get(doc.id) ?? 0;
      doc.pending_amount = Math.max(0, Number(doc.total) - Number(doc.paid_amount) - (doc.credited_amount ?? 0) - doc.adjusted_amount);
    }

    return doc;
  }

  // ─────────────────────────────────────────────
  // FIND PENDING (saldo pendiente de pago)
  // ─────────────────────────────────────────────
  async findPending(partyId?: string) {
    const docs = await this.prisma.documents.findMany({
      where: {
        document_types: {
          OR: [
            { direction: -1, affects_payment: true },
            { direction: -1, category: 'OPENING_BALANCE' },
            // Los vales de RRHH son obligaciones pagables aunque el tipo
            // documental del tenant no tenga actualizado affects_payment.
            { category: 'VALE' },
          ],
        },
        status: 2,
        deleted_at: null,
        ...(partyId ? { party_id: partyId } : {}),
      },
      include: {
        document_types: { select: { code: true, description: true, direction: true, category: true } },
        business_parties: { select: { id: true, name: true, type: true } },
      },
      orderBy: { date: 'asc' },
    });

    const invoiceIds = docs
      .filter((document: any) => document.document_types?.category === 'INVOICE' && Number(document.document_types?.direction) === -1)
      .map((document: any) => document.id);
    const creditTotals = await getPurchaseCreditNoteTotalsByInvoice(this.prisma, invoiceIds);
    const adjustmentTotals = await getDocumentBalanceAdjustmentTotals(this.prisma, docs
      .filter(document => ['INVOICE', 'OPENING_BALANCE'].includes(document.document_types?.category ?? ''))
      .map(document => document.id));

    return docs
      .map((d) => {
        const total = Number(d.total);
        const paid = Number(d.paid_amount);
        const credited = d.document_types?.category === 'INVOICE'
          ? creditTotals.get(d.id) ?? 0
          : 0;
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
  // GENERAR BORRADORES DESDE VIAJE
  // ─────────────────────────────────────────────
  async generateDraftsFromTrip(tripId: string): Promise<{ created: number; skipped: number }> {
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
    const docType = await this.prisma.document_types.findUnique({
      where: {
        code: 'COM',
      },

      include: {
        document_sequences: true,
      },
    });

    if (!docType) {
      throw new NotFoundException('Tipo de documento COM no configurado');
    }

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
        dispatch.rates.map((rate) => ({
          product_id: null,

          quantity: 1,

          currency: baseCurrency.code,

          exchange_rate: 1,

          original_unit_price: rate.value,

          unit_price: rate.value,

          price: rate.value,

          exempt_amount: 0,

          taxable_base: rate.value,

          total_taxes: 0,

          total: rate.value,

          taxes: [],
        })),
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
  async confirm(id: string, userId: string, transactionClient?: any, hooks?: import('@/common/types/confirmation-hooks').ConfirmationHooks) {
    let priceUpdateSummary: any = null;
    const confirmDocument = async (tx: any) => {
      await hooks?.before?.(tx);
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${id}::uuid FOR UPDATE`;
      const doc = await this.findOne(id, tx);

      if (doc.status !== STATUS_DRAFT) {
        throw new BadRequestException('Solo se puede confirmar un documento en borrador');
      }

      const category = doc.document_types?.category;
      const priceSettings = category === 'INVOICE'
        ? await tx.sales_flow_settings.upsert({
            where: { settings_key: 'default' },
            update: {},
            create: { settings_key: 'default' },
          })
        : null;

      const fiscalAuthorizationSnapshot =
        category === 'REMITO' ? await this.fiscalAuthorizations.resolveForDocument(doc, tx) : null;

      if (!doc.document_items.length && category !== 'OPENING_BALANCE') {
        throw new BadRequestException('El documento no tiene ítems');
      }

      await tx.documents.update({
        where: { id },
        data: {
          status: STATUS_CONFIRMED,
          updated_at: new Date(),
          ...(fiscalAuthorizationSnapshot ?? {}),
        },
      });

      const internationalMerchandiseLink = await tx.international_operation_documents.findFirst({
        where: {
          document_id: doc.id,
          container_id: { not: null },
          expense_type: 'MERCHANDISE',
        },
        select: { container_id: true },
      });

      // OC y factura internacionales comparten la cobertura de cantidades en
      // tránsito. No depende de affects_stock ni duplica lo ingresado por la OC.
      if (['ORDER', 'INVOICE'].includes(category ?? '') && internationalMerchandiseLink?.container_id) {
        await registerInternationalPurchaseInTransit(tx, doc.id, internationalMerchandiseLink.container_id, userId);
      } else if (category === 'REMITO' && internationalMerchandiseLink?.container_id) {
        // El remito acredita la recepción física y transfiere únicamente sus
        // cantidades desde el depósito virtual al depósito real seleccionado.
        await receiveInternationalRemitoFromTransit(tx, doc, internationalMerchandiseLink.container_id, userId);
      } else if (category === 'REMITO' && doc.document_types?.affects_stock) {
        // Circuito local habitual: sólo los tipos configurados para afectar
        // stock ingresan directamente al depósito elegido.

        for (const item of doc.document_items) {
          if (!item.product_id || item.products?.manages_stock === false) continue;

          const warehouseId = item.warehouse_id ?? doc.warehouse_id;
          if (!warehouseId) {
            throw new BadRequestException('Seleccioná el depósito receptor antes de confirmar el remito');
          }

          const warehouse = await tx.warehouses.findFirst({ where: { id: warehouseId, active: true } });
          if (!warehouse) throw new BadRequestException('El depósito seleccionado no existe o está inactivo');

          const qty = new Prisma.Decimal(item.stock_quantity ?? item.quantity);
          await tx.warehouse_stock_movements.create({
            data: {
              warehouse_id: warehouseId,
              product_id: item.product_id,
              movement_type: 'DOCUMENT',
              direction: 'IN',
              quantity: qty,
              reference_type: 'document',
              reference_id: doc.id,
              created_by: userId,
            },
          });

          await tx.warehouse_stock.upsert({
            where: { warehouse_id_product_id: { warehouse_id: warehouseId, product_id: item.product_id } },
            create: { warehouse_id: warehouseId, product_id: item.product_id, quantity: qty },
            update: { quantity: { increment: qty }, updated_at: new Date() },
          });
        }
      }

      // Crear entrada de cuenta corriente solo si el tipo afecta contabilidad
      if (doc.party_id && doc.document_types?.affects_accounting) {
        const partyType =
          doc.business_parties?.type ?? (doc.document_types?.direction === -1 ? 'SUPPLIER' : 'CUSTOMER');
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

        await this.currentAccountsService.addEntry(
          {
            party_id: doc.party_id,
            party_type: partyType,
            currency_code: doc.currency_code,
            type: entryType,
            amount: docTotal,
            exchange_rate: doc.exchange_rate ? Number(doc.exchange_rate) : undefined,
            rate_type: doc.rate_type ?? undefined,
            description,
            reference_type: 'document',
            reference_id: doc.id,
          },
          userId,
        );
      }

      // Las opciones de la empresa controlan por separado el precio del proveedor
      // y el costo global; una compra nunca sobrescribe el precio de venta.
      if (category === 'INVOICE' && priceSettings) {
        const costUpdates = priceSettings.update_purchases_party_prices || priceSettings.update_purchases_global_costs
          ? await this.syncProductCostsFromPurchase(
              tx,
              doc,
              userId,
              priceSettings.update_purchases_party_prices,
              priceSettings.update_purchases_global_costs,
            )
          : { supplier_product_ids: [], global_product_ids: [] };
        const partyProductIds = priceSettings.update_purchases_party_prices
          ? await this.productPartyPricing.captureDocumentPrices(tx, doc, 'PURCHASE', userId)
          : [];
        priceUpdateSummary = {
          party: {
            enabled: priceSettings.update_purchases_party_prices,
            name: doc.business_parties?.name ?? null,
            updated_products: [...new Set([...costUpdates.supplier_product_ids, ...partyProductIds])].length,
          },
          global: {
            enabled: priceSettings.update_purchases_global_costs,
            updated_products: costUpdates.global_product_ids.length,
          },
        };
      }

      await hooks?.after?.(tx);
      return tx.documents.findUnique({ where: { id } });
    };
    const confirmed = transactionClient
      ? await confirmDocument(transactionClient)
      : await this.prisma.$transaction(confirmDocument, { timeout: hooks ? 15_000 : 5_000 });
    return priceUpdateSummary ? { ...confirmed, price_update_summary: priceUpdateSummary } : confirmed;
  }

  /**
   * Sincroniza el costo unitario desde los items de una compra confirmada.
   * Con variantes actualiza product_variant_costs; sin variantes, current_cost.
   * El factor convierte el precio de la unidad de compra a la unidad de stock.
   */
  private async syncProductCostsFromPurchase(
    tx: any,
    doc: any,
    userId: string | undefined,
    updateSupplierPrices: boolean,
    updateGlobalCosts: boolean,
  ) {
    const supplierProductIds = new Set<string>();
    const globalProductIds = new Set<string>();
    if (doc.document_types?.category !== 'INVOICE' || Number(doc.document_types?.direction) !== -1) {
      return { supplier_product_ids: [], global_product_ids: [] };
    }
    const currencies = await tx.currencies.findMany({
      where: { deleted_at: null },
      select: { id: true, code: true },
    });
    const currencyMap = Object.fromEntries(currencies.map((c: any) => [c.code, c.id]));

    for (const item of doc.document_items) {
      if (!item.product_id) {
        continue;
      }

      const product = await tx.products.findUnique({
        where: { id: item.product_id },
        select: { id: true, product_type: true, price_enabled: true, current_cost: true, current_cost_currency_id: true },
      });

      if (!product) {
        continue;
      }

      const currencyId = currencyMap[item.currency_code ?? doc.currency_code];
      if (!currencyId) {
        continue;
      }

      const conversionFactor = Math.max(Number(item.unit_conversion_factor ?? 1), 0.000001);
      const itemPrice = Number(item.unit_price) / conversionFactor;

      // Mantiene sincronizada la ficha comercial del proveedor con la última
      // compra confirmada cuando la actualización por proveedor está habilitada.
      if (updateSupplierPrices && doc.party_id) {
        const supplierLink = await tx.product_suppliers.findUnique({
          where: {
            product_id_supplier_id: {
              product_id: item.product_id,
              supplier_id: doc.party_id,
            },
          },
        });

        const supplierPrice = Number(item.unit_price);
        const supplierChanged = !supplierLink
          || Number(supplierLink.purchase_price) !== supplierPrice
          || supplierLink.currency_id !== currencyId
          || !supplierLink.active
          || Boolean(supplierLink.deleted_at);
        if (supplierLink && supplierChanged) {
          await tx.product_suppliers.update({
            where: { id: supplierLink.id },
            data: {
              purchase_price: supplierPrice,
              currency_id: currencyId,
              active: true,
              deleted_at: null,
              updated_by: userId ?? null,
            },
          });
          supplierProductIds.add(item.product_id);
        } else if (!supplierLink) {
          const supplierCount = await tx.product_suppliers.count({
            where: { product_id: item.product_id, deleted_at: null, active: true },
          });
          await tx.product_suppliers.create({
            data: {
              product_id: item.product_id,
              supplier_id: doc.party_id,
              purchase_price: supplierPrice,
              currency_id: currencyId,
              is_primary: supplierCount === 0,
              active: true,
              created_by: userId ?? null,
            },
          });
          supplierProductIds.add(item.product_id);
        }
      }

      if (!updateGlobalCosts) continue;

      let variantId = item.variant_id;

      if (!variantId) {
        const variants = await tx.product_variants.findMany({
          where: { product_id: item.product_id, deleted_at: null },
          select: { id: true },
        });

        if (variants.length === 1) {
          variantId = variants[0].id;
        }
      }

      if (variantId) {
        const existingCost = await tx.product_variant_costs.findFirst({
          where: { variant_id: variantId, currency_id: currencyId, deleted_at: null },
        });

        if (!existingCost) {
          await tx.product_variant_costs.create({
            data: {
              variant_id: variantId,
              currency_id: currencyId,
              cost: itemPrice,
              source: 'PURCHASE',
            },
          });
          globalProductIds.add(item.product_id);
        } else if (Number(existingCost.cost) !== itemPrice) {
          await tx.product_variant_costs.update({
            where: { id: existingCost.id },
            data: { cost: itemPrice, source: 'PURCHASE', updated_at: new Date() },
          });
          globalProductIds.add(item.product_id);
        }
      } else {
        const currentCost = product.current_cost ? Number(product.current_cost) : null;
        const sameCurrency = product.current_cost_currency_id === currencyId;
        if (currentCost === null || currentCost !== itemPrice || !sameCurrency) {
          await tx.products.update({
            where: { id: item.product_id },
            data: {
              current_cost: itemPrice,
              current_cost_currency_id: currencyId,
              cost_source: 'PURCHASE',
              last_cost_calculated_at: new Date(),
              updated_at: new Date(),
            },
          });

          const version = await tx.product_costs.count({
            where: { product_id: item.product_id },
          });
          await tx.product_costs.create({
            data: {
              product_id: item.product_id,
              currency_id: currencyId,
              cost_source: 'PURCHASE',
              material_cost: itemPrice,
              total_cost: itemPrice,
              version: version + 1,
              notes: `Compra confirmada${doc.number ? ` #${doc.number}` : ''}`,
              created_by: userId ?? null,
            },
          });
          globalProductIds.add(item.product_id);
        }
      }
    }
    return {
      supplier_product_ids: [...supplierProductIds],
      global_product_ids: [...globalProductIds],
    };
  }

  // ─────────────────────────────────────────────
  // CANCEL
  // ─────────────────────────────────────────────
  private async assertPurchaseQuoteCanBeCancelled(client: any, documentId: string) {
    const association = await client.international_operation_quotes.findFirst({
      where: { document_id: documentId, deleted_at: null },
      select: { operation_id: true, container_id: true },
    });
    if (association) {
      throw new BadRequestException(
        'No se puede anular el presupuesto mientras siga asociado a una operación internacional. Desasocialo desde la operación; si generó una OC o factura, primero anulá y desasociá ese comprobante.',
      );
    }
  }

  async cancel(id: string, userId: string, transactionClient?: any) {
    const cancelDocument = async (tx: any) => {
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${id}::uuid FOR UPDATE`;
      const doc = await this.findOne(id, tx);
      const cancelledStatus = getCancelledDocumentStatus(
        doc.document_types?.category ?? '',
        doc.document_types?.direction ?? -1,
      );
      if (doc.document_types?.category === 'QUOTE' && Number(doc.document_types?.direction) === -1) {
        await this.assertPurchaseQuoteCanBeCancelled(tx, id);
      }

      const sourceCredit = await tx.payments.findFirst({
        where: {
          source_document_id: doc.id,
          deleted_at: null,
          status: { notIn: ['CANCELLED', 'REVERSED'] },
        },
        select: { id: true, number: true },
      });
      if (sourceCredit) {
        const applications = await tx.payment_documents.count({
          where: { payment_id: sourceCredit.id, deleted_at: null },
        });
        if (applications > 0) {
          throw new BadRequestException(
            `No se puede anular el saldo inicial porque su crédito está aplicado en ${applications} documento(s). Desasociá primero las aplicaciones del pago a cuenta #${sourceCredit.number}.`,
          );
        }
        await tx.payments.update({
          where: { id: sourceCredit.id },
          data: { status: 'CANCELLED', updated_at: new Date(), updated_by: userId },
        });
      }
      const internationalLink = await tx.international_operation_documents.findFirst({ where: { document_id: id, container_id: { not: null } }, select: { container_id: true } });
      if (internationalLink?.container_id) await tx.$queryRaw`SELECT id FROM tenant.international_containers WHERE id = ${internationalLink.container_id}::uuid FOR UPDATE`;

      if (doc.status === cancelledStatus) {
        await this.currentAccountsService.removeDocumentEffects(doc.id, userId, tx);
        return tx.documents.findUnique({ where: { id } });
      }

      // Validar que no existan pagos activos asociados al documento
      const associatedPayments = await tx.payment_documents.findMany({
        where: { document_id: id, payment: { deleted_at: null } },
        include: { payment: true },
      });

      const activePayments = associatedPayments.filter((ap) => !['CANCELLED', 'REVERSED'].includes(ap.payment.status));

      if (activePayments.length > 0) {
        const paymentList = activePayments.map(({ payment }) => `#${payment.number} (${payment.status})`).join(', ');
        const target = ['CREDIT_NOTE', 'DEBIT_NOTE'].includes(doc.document_types?.category ?? '') ? 'la nota' : 'el documento';
        throw new BadRequestException(
          `No se puede anular ${target} porque tiene ${activePayments.length} pago${activePayments.length === 1 ? '' : 's'} activo${activePayments.length === 1 ? '' : 's'} asociado${activePayments.length === 1 ? '' : 's'}: ${paymentList}. Primero anulá esos pagos.`,
        );
      }

      if (await hasInternationalTransitMovements(tx, doc.id)) {
        throw new BadRequestException('No se puede anular el comprobante porque respalda stock en tránsito o recibido. Regularizá primero los movimientos del contenedor.');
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

      // Revertir entrada de cuenta corriente solo si el tipo afecta contabilidad
      console.log('[cancel-purchases] doc.party_id:', doc.party_id);
      console.log('[cancel-purchases] affects_accounting:', doc.document_types?.affects_accounting);

      if (doc.party_id && doc.document_types?.affects_accounting) {
        await this.currentAccountsService.removeDocumentEffects(doc.id, userId, tx);
      }

      return tx.documents.findUnique({ where: { id } });
    };

    return transactionClient
      ? cancelDocument(transactionClient)
      : this.prisma.$transaction(cancelDocument);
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
      } else if (![STATUS_DRAFT, getCancelledDocumentStatus(category ?? '', doc.document_types?.direction ?? -1)].includes(doc.status)) {
        throw new BadRequestException('Solo se pueden enviar a la papelera documentos en borrador o anulados.');
      }

      return tx.documents.update({
        where: { id },
        data: { deleted_at: new Date(), deleted_by: userId, updated_at: new Date(), updated_by: userId },
      });
    });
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
}
