import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService, type PrismaTransactionClient } from '@/prisma/prisma.service';
import { assertCreditorPaymentConfirmation, type Allocation } from '../creditors/creditor-calculation';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { UpdatePaymentDto } from './dto/update-payment.dto';
import { parseLocalDateTime } from '@/common/utils/dates';
import { CurrencyConversionService } from '../currencies/currency-conversion.service';
import { CurrentAccountsService } from '../current-accounts/current-accounts.service';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { SalesCommercialFlowService } from '../documents-sales/sales-commercial-flow.service';
import { DocumentsSalesService } from '../documents-sales/documents_sales.services';
import type { ConfirmationHooks } from '@/common/types/confirmation-hooks';
import { isAdvanceReserved } from './advance-eligibility';
import { recalculateBankAccountLedger } from '../bank-accounts/bank-account-ledger';
import { recalculateCurrentAccountLedger } from '../current-accounts/current-account-ledger';
import { getDocumentBalanceAdjustmentTotals } from '../current-accounts/document-balance-adjustments';
import { BankMovementsService } from '../bank-movements/bank-movements.service';
import { CashBoxesService } from '@/modules/logistica/cash-boxes/cash-boxes.service';
import { CreditCardsService } from '../credit-cards/credit-cards.service';
import { IntercompanyTreasuryService } from '../intercompany-treasury/intercompany-treasury.service';
import {
  getPurchaseCreditNoteTotalsByInvoice,
  getSalesCreditNoteTotalsByInvoice,
  getSalesCreditNoteTotalsByOperation,
} from '../documents/utils/credit-note-balance';

@Injectable()
export class PaymentsService {
  constructor(
    private db: PrismaService,
    private conversionService: CurrencyConversionService,
    private currentAccountsService: CurrentAccountsService,
    private commercialFlow: SalesCommercialFlowService,
    private documentsSales: DocumentsSalesService,
    private bankMovements: BankMovementsService,
    private cashBoxes: CashBoxesService,
    private creditCardsService: CreditCardsService,
    private intercompanyTreasury: IntercompanyTreasuryService,
  ) {}
  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  private getCompanyId(): string | undefined {
    return getCurrentCompanyId();
  }

  private validatePaymentInstrument(
    method: string,
    options: {
      cashBoxId?: string | null;
      bankAccountId?: string | null;
      hasChecks?: boolean;
      creditCardId?: string | null;
    },
  ) {
    if (method === 'CASH' && !options.cashBoxId) {
      throw new BadRequestException('Seleccioná una caja para registrar el pago o cobro');
    }
    if (method === 'BANK_TRANSFER' && !options.bankAccountId) {
      throw new BadRequestException('Seleccioná una cuenta bancaria para registrar el pago o cobro');
    }
    if (method === 'CHECK' && !options.hasChecks) {
      throw new BadRequestException('Seleccioná al menos un cheque para registrar el pago o cobro');
    }
    if (method === 'CREDIT_CARD' && !options.creditCardId) {
      throw new BadRequestException('Seleccioná una tarjeta corporativa o canal de cobro');
    }
  }

  private validateFundInstrumentSelection(
    method: string,
    selection: {
      cashBoxId?: string | null;
      cashBoxCompanyId?: string | null;
      cashBoxExternalId?: string | null;
      bankAccountId?: string | null;
      bankAccountCompanyId?: string | null;
      bankAccountExternalId?: string | null;
    },
  ) {
    const hasCash = Boolean(selection.cashBoxCompanyId || selection.cashBoxExternalId);
    const hasBank = Boolean(selection.bankAccountCompanyId || selection.bankAccountExternalId);
    if (Boolean(selection.cashBoxCompanyId) !== Boolean(selection.cashBoxExternalId)
      || Boolean(selection.bankAccountCompanyId) !== Boolean(selection.bankAccountExternalId)) {
      throw new BadRequestException('El fondo compartido requiere empresa titular e identificador del fondo');
    }
    if (method === 'CASH' && hasBank) throw new BadRequestException('El efectivo solo puede asociarse a una caja');
    if (method === 'BANK_TRANSFER' && hasCash) throw new BadRequestException('La transferencia solo puede asociarse a una cuenta bancaria');
    if (!['CASH', 'BANK_TRANSFER'].includes(method) && (hasCash || hasBank)) {
      throw new BadRequestException('Este medio de pago no admite una caja o cuenta bancaria');
    }
    if (selection.cashBoxId && hasCash) throw new BadRequestException('Elegí una caja local o compartida, no ambas');
    if (selection.bankAccountId && hasBank) throw new BadRequestException('Elegí una cuenta local o compartida, no ambas');
  }

  private validateMixedTenders(
    tenders: Array<{ method: string; amount: any; cash_box_id?: string | null; bank_account_id?: string | null; cash_box_company_id?: string | null; cash_box_external_id?: string | null; bank_account_company_id?: string | null; bank_account_external_id?: string | null }> | undefined,
    amount: number,
    hasChecks: boolean,
  ) {
    if (!tenders || tenders.length < 2 || tenders.length > 3) {
      throw new BadRequestException('Un pago mixto debe combinar entre dos y tres medios');
    }
    const methods = new Set(tenders.map((tender) => tender.method));
    if ([...methods].some((method) => !['CASH', 'BANK_TRANSFER', 'CHECK'].includes(method))) {
      throw new BadRequestException('Los pagos mixtos solo admiten efectivo, transferencias y cheques');
    }
    if (methods.size !== tenders.length) {
      throw new BadRequestException('Cada medio puede agregarse una sola vez al pago mixto');
    }
    const hasCheckTender = methods.has('CHECK');
    if (hasCheckTender !== hasChecks) {
      throw new BadRequestException('La selección de cheques debe coincidir con los medios del pago mixto');
    }

    const total = tenders.reduce((sum, tender) => sum + Number(tender.amount), 0);
    if (Math.abs(Math.round(total * 100) / 100 - Math.round(amount * 100) / 100) > 0.01) {
      throw new BadRequestException('La suma de los medios debe coincidir con el importe del pago');
    }

    for (const tender of tenders) {
      this.validateFundInstrumentSelection(tender.method, {
        cashBoxId: tender.cash_box_id,
        cashBoxCompanyId: tender.cash_box_company_id,
        cashBoxExternalId: tender.cash_box_external_id,
        bankAccountId: tender.bank_account_id,
        bankAccountCompanyId: tender.bank_account_company_id,
        bankAccountExternalId: tender.bank_account_external_id,
      });
      this.validatePaymentInstrument(tender.method, {
        cashBoxId: tender.cash_box_company_id && tender.cash_box_external_id ? 'INTERCOMPANY' : tender.cash_box_id,
        bankAccountId: tender.bank_account_company_id && tender.bank_account_external_id ? 'INTERCOMPANY' : tender.bank_account_id,
        hasChecks: hasCheckTender,
      });
      if (tender.method === 'CASH' && tender.bank_account_id) {
        throw new BadRequestException('El efectivo solo puede asociarse a una caja');
      }
      if (tender.method === 'BANK_TRANSFER' && tender.cash_box_id) {
        throw new BadRequestException('La transferencia solo puede asociarse a una cuenta bancaria');
      }
      if (tender.method === 'CHECK' && (tender.cash_box_id || tender.bank_account_id)) {
        throw new BadRequestException('Los cheques no pueden asociarse a una caja o cuenta bancaria');
      }
    }
  }

  /** Resolve the payment-date quote used for application and base-currency valuation. */
  private async resolvePaymentExchangeRate(
    currencyCode: string,
    documentIds: string[],
    date: string | Date,
    proposedRate?: number | null,
    proposedRateType?: string | null,
    prisma: any = this.prisma,
    baseCurrencyCode?: string,
  ): Promise<{ required: boolean; exchangeRate: number | null; rateType: string | null }> {
    const rate = proposedRate == null ? null : Number(proposedRate);
    if (rate != null && (!Number.isFinite(rate) || rate <= 0)) {
      throw new BadRequestException('La cotización debe ser un número mayor a cero');
    }

    const baseCurrency = baseCurrencyCode ?? (await this.conversionService.getBaseCurrency()).code;
    const paymentCurrency = currencyCode.toUpperCase();
    const needsBaseValuation = paymentCurrency !== baseCurrency.toUpperCase();
    let needsUsdApplicationRate = false;

    if (paymentCurrency === 'ARS' && documentIds.length) {
      const uniqueIds = [...new Set(documentIds)];
      const documents = await prisma.documents.findMany({
        where: { id: { in: uniqueIds }, deleted_at: null },
        select: { id: true, currency_code: true },
      });
      if (documents.length !== uniqueIds.length) {
        throw new BadRequestException('Uno de los comprobantes asociados ya no existe o no está disponible');
      }
      needsUsdApplicationRate = documents.some((document: any) => document.currency_code?.toUpperCase() === 'USD');
    }

    if (!needsBaseValuation && !needsUsdApplicationRate) {
      return { required: false, exchangeRate: rate, rateType: proposedRateType ?? null };
    }

    if (rate != null) {
      return { required: true, exchangeRate: rate, rateType: proposedRateType ?? 'OFFICIAL' };
    }

    try {
      const resolved = await this.conversionService.resolveRate(
        needsUsdApplicationRate ? 'USD' : currencyCode,
        needsUsdApplicationRate ? 'ARS' : baseCurrency,
        typeof date === 'string' ? parseLocalDateTime(date) : date,
        (proposedRateType ?? undefined) as any,
      );
      if (resolved.rate > 0) {
        return { required: true, exchangeRate: Number(resolved.rate), rateType: resolved.rateType ?? proposedRateType ?? 'OFFICIAL' };
      }
    } catch {
      // Return the functional validation below instead of a provider error.
    }
    throw new BadRequestException(needsUsdApplicationRate
      ? 'Ingresá la cotización ARS por USD correspondiente a la fecha del pago'
      : `No hay cotización de ${currencyCode} para la fecha del pago`);
  }

  private async recalculateDocumentApplicationsForPayment(
    tx: any,
    payment: any,
    nextPayment: any,
    applications: Array<{ document_id: string; amount_applied: any }>,
    userId: string,
    now: Date,
  ) {
    if (!applications.length || payment.source_document_id) return;
    const documentIds = [...new Set(applications.map((row) => row.document_id))];
    for (const documentId of [...documentIds].sort()) {
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${documentId}::uuid FOR UPDATE`;
    }

    const linkedDocuments = await tx.documents.findMany({
      where: { id: { in: documentIds }, deleted_at: null },
      select: {
        id: true,
        number: true,
        total: true,
        paid_amount: true,
        converted_paid_amount: true,
        currency_code: true,
        exchange_rate: true,
        commercial_operation_id: true,
        document_types: { select: { category: true, direction: true } },
      },
    });
    const documentsById = new Map(linkedDocuments.map((document: any) => [document.id, document]));
    if (documentsById.size !== documentIds.length) {
      throw new BadRequestException('Uno de los comprobantes asociados ya no está disponible para recalcular la cotización');
    }

    const orderOperationIds = [...new Set<string>(linkedDocuments
      .filter(doc => doc.document_types?.category === 'ORDER' && doc.commercial_operation_id)
      .map(doc => doc.commercial_operation_id!))].sort();
    for (const operationId of orderOperationIds) {
      await tx.$queryRaw`SELECT id FROM tenant.commercial_operations WHERE id = ${operationId}::uuid FOR UPDATE`;
    }
    const orderOperations: Array<{ id: string; root_document_id: string; currency_code: string | null }> = orderOperationIds.length
      ? await tx.commercial_operations.findMany({
          where: { id: { in: orderOperationIds }, payment_document_basis: { in: ['ORDER', 'BOTH'] } },
          select: { id: true, root_document_id: true, currency_code: true },
        })
      : [];
    const orderOperationsById = new Map(orderOperations.map(operation => [operation.id, operation]));
    const operationDeltas = new Map<string, number>();

    // Retirar compensaciones automáticas históricas al corregir la cotización.
    const previousEntries = await tx.current_account_entries.findMany({
      where: { payment_id: payment.id, reference_type: 'exchange_difference', deleted_at: null },
      select: { id: true, current_account_id: true, balance_before: true, balance_after: true },
    });
    if (previousEntries.length) {
      const removedByAccount = new Map<string, number>();
      for (const entry of previousEntries) {
        const delta = Number(entry.balance_after) - Number(entry.balance_before);
        removedByAccount.set(entry.current_account_id, (removedByAccount.get(entry.current_account_id) ?? 0) + delta);
      }
      await tx.current_account_entries.updateMany({
        where: { id: { in: previousEntries.map((entry: any) => entry.id) } },
        data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
      });
      for (const [accountId, removedDelta] of removedByAccount) {
        await tx.current_accounts.update({
          where: { id: accountId },
          data: { balance: { decrement: removedDelta }, updated_at: now, updated_by: userId },
        });
        await recalculateCurrentAccountLedger(tx, accountId);
      }
    }

    const invoiceIds = linkedDocuments
      .filter((document: any) => document.document_types?.category === 'INVOICE')
      .map((document: any) => document.id);
    const salesInvoiceIds = linkedDocuments
      .filter((document: any) => document.document_types?.category === 'INVOICE' && Number(document.document_types?.direction) > 0)
      .map((document: any) => document.id);
    const purchaseInvoiceIds = invoiceIds.filter((documentId: string) => !salesInvoiceIds.includes(documentId));
    const [salesCredits, purchaseCredits, orderCredits] = await Promise.all([
      getSalesCreditNoteTotalsByInvoice(tx, salesInvoiceIds),
      getPurchaseCreditNoteTotalsByInvoice(tx, purchaseInvoiceIds),
      getSalesCreditNoteTotalsByOperation(tx, orderOperations.map(operation => operation.id)),
    ]);
    const documentAdjustments = await getDocumentBalanceAdjustmentTotals(tx, [
      ...documentIds, ...orderOperations.map(operation => operation.root_document_id),
    ]);

    for (const application of applications) {
      const document: any = documentsById.get(application.document_id);
      const appliedInPaymentCurrency = Number(application.amount_applied);
      const oldApplied = this.paymentAmountInDocumentCurrency(appliedInPaymentCurrency, payment, document);
      const nextApplied = this.paymentAmountInDocumentCurrency(appliedInPaymentCurrency, nextPayment, document);
      const appliedDelta = Number((nextApplied - oldApplied).toFixed(2));
      const operation = orderOperationsById.get(document.commercial_operation_id);
      if (operation) {
        const operationCurrency = operation.currency_code ?? document.currency_code;
        const before = this.convertCurrencyAmount(appliedInPaymentCurrency, payment.currency_code, operationCurrency, this.paymentExchangeRate(payment, document));
        const after = this.convertCurrencyAmount(appliedInPaymentCurrency, nextPayment.currency_code, operationCurrency, this.paymentExchangeRate(nextPayment, document));
        operationDeltas.set(operation.id, (operationDeltas.get(operation.id) ?? 0) + after - before);
      }
      const nextPaid = Number((Number(document.paid_amount) + appliedDelta).toFixed(2));
      const creditTotal = salesCredits.get(document.id) ?? purchaseCredits.get(document.id) ?? 0;
      const maximumPaid = Math.max(0, Number((Number(document.total) - creditTotal
        - (documentAdjustments.get(document.id) ?? 0)).toFixed(2)));
      if (nextPaid > maximumPaid + 0.01 && nextPaid > Number(document.paid_amount) + 0.01) {
        throw new BadRequestException(`La nueva cotización haría que el importe aplicado al comprobante #${document.number} supere su total pendiente`);
      }

      await tx.documents.update({
        where: { id: document.id },
        data: {
          paid_amount: nextPaid,
          ...(document.converted_paid_amount != null && Math.abs(appliedDelta) > 0
            && (document.currency_code?.toUpperCase() === 'ARS' || document.exchange_rate != null)
            ? { converted_paid_amount: Number((Number(document.converted_paid_amount) + appliedDelta
              * (document.currency_code?.toUpperCase() === 'ARS' ? 1 : Number(document.exchange_rate))).toFixed(2)) }
            : {}),
          updated_at: now,
          updated_by: userId,
        },
      });
    }

    for (const operation of orderOperations) {
      if ((operationDeltas.get(operation.id) ?? 0) <= 0.005) continue;
      const refreshed = await this.commercialFlow.refresh(operation.id, tx);
      if (refreshed && Number(refreshed.paid_total) + (orderCredits.get(operation.id) ?? 0)
        + (documentAdjustments.get(operation.root_document_id) ?? 0) > Number(refreshed.ordered_total) + 0.01) {
        throw new BadRequestException('La nueva cotización haría que el importe aplicado supere el saldo pendiente de la operación comercial');
      }
    }
  }

  private async revaluePaymentCurrentAccountEntries(
    tx: any,
    payment: any,
    exchangeRate: number | null,
    rateType: string | null,
    userId: string,
    now: Date,
    baseCurrencyCode?: string,
  ) {
    if (!exchangeRate || !Number.isFinite(Number(exchangeRate))) return;
    const baseCurrency = baseCurrencyCode ?? (await this.conversionService.getBaseCurrency()).code;
    if (payment.currency_code?.toUpperCase() === baseCurrency.toUpperCase()) return;

    const entries = await tx.current_account_entries.findMany({
      where: { payment_id: payment.id, deleted_at: null, reference_type: { not: 'exchange_difference' } },
      select: {
        id: true,
        current_account_id: true,
        amount: true,
        currency_code: true,
        balance_before: true,
        balance_after: true,
      },
    });
    const deltaByAccount = new Map<string, number>();
    for (const entry of entries) {
      if (entry.currency_code?.toUpperCase() !== payment.currency_code?.toUpperCase()) continue;
      const oldDelta = Number(entry.balance_after) - Number(entry.balance_before);
      const nextConvertedAmount = Number((Number(entry.amount) * Number(exchangeRate)).toFixed(2));
      const nextDelta = Math.sign(oldDelta) * nextConvertedAmount;
      deltaByAccount.set(entry.current_account_id, (deltaByAccount.get(entry.current_account_id) ?? 0) + nextDelta - oldDelta);
      await tx.current_account_entries.update({
        where: { id: entry.id },
        data: {
          exchange_rate: exchangeRate,
          rate_type: rateType as any,
          converted_amount: nextConvertedAmount,
          balance_after: Number((Number(entry.balance_before) + nextDelta).toFixed(2)),
          updated_at: now,
          updated_by: userId,
        },
      });
    }

    for (const [accountId, delta] of deltaByAccount) {
      await tx.current_accounts.update({
        where: { id: accountId },
        data: { balance: { increment: delta }, updated_at: now, updated_by: userId },
      });
      await recalculateCurrentAccountLedger(tx, accountId);
    }
  }

  private convertCurrencyAmount(amount: number, fromCurrency: string, toCurrency: string, exchangeRate?: number | null) {
    const from = fromCurrency?.toUpperCase();
    const to = toCurrency?.toUpperCase();
    const value = Number(amount);
    if (from === to) return Number(value.toFixed(2));

    const rate = Number(exchangeRate);
    if (!Number.isFinite(rate) || rate <= 0) return Number(value.toFixed(2));
    if (from === 'USD' && to === 'ARS') return Number((value * rate).toFixed(2));
    if (from === 'ARS' && to === 'USD') return Number((value / rate).toFixed(2));
    return Number(value.toFixed(2));
  }

  private paymentExchangeRate(payment: any, document?: any) {
    const candidates = [payment?.exchange_rate, document?.exchange_rate]
      .map((value) => value == null ? null : Number(value));
    return candidates.find((rate) => rate != null && Number.isFinite(rate) && rate > 0) ?? null;
  }

  /** Previsualizacion con la misma cotizacion historica que usa applyAdvance. */
  previewAdvanceForDocument(payment: any, document: any, pending: number) {
    const paymentCurrency = String(payment.currency_code ?? '').toUpperCase();
    const documentCurrency = String(document.currency_code ?? '').toUpperCase();
    const rate = this.paymentExchangeRate(payment, document);
    const factor = paymentCurrency === documentCurrency ? 1
      : paymentCurrency === 'ARS' && documentCurrency === 'USD' && rate ? 1 / rate
        : paymentCurrency === 'USD' && documentCurrency === 'ARS' && rate ? rate : null;
    if (factor == null) return { compatible: false, factor: null, max_payment_amount: 0 };
    let max = this.documentAmountInPaymentCurrency(pending, document, payment);
    // Un centavo de USD puede representar varios pesos. Redondear hacia arriba
    // no debe sugerir una aplicación que exceda el saldo al volver a convertir.
    if (this.paymentAmountInDocumentCurrency(max, payment, document) > pending + 0.001) max = Number((max - 0.01).toFixed(2));
    return { compatible: true, factor, max_payment_amount: Math.max(0, max) };
  }

  private paymentAmountInDocumentCurrency(amount: number, payment: any, document: any) {
    return this.convertCurrencyAmount(
      amount,
      payment.currency_code,
      document.currency_code ?? payment.currency_code,
      this.paymentExchangeRate(payment, document),
    );
  }

  private documentAmountInPaymentCurrency(amount: number, document: any, payment: any) {
    return this.convertCurrencyAmount(
      amount,
      document.currency_code ?? payment.currency_code,
      payment.currency_code,
      this.paymentExchangeRate(payment, document),
    );
  }

  private tenderMovementPayment(payment: any, tender: any, convertedAmount: number | null) {
    return {
      ...payment,
      amount: tender.amount,
      converted_amount: convertedAmount,
      cash_box_id: tender.method === 'CASH' ? tender.cash_box_id : null,
      bank_account_id: tender.method === 'BANK_TRANSFER' ? tender.bank_account_id : null,
    };
  }

  private mixedTenderConvertedAmounts(payment: any, tenders: any[]) {
    const convertedTotal = payment.converted_amount == null ? null : Number(payment.converted_amount);
    const amountTotal = Number(payment.amount);
    if (convertedTotal == null || amountTotal <= 0 || !tenders.length) return tenders.map(() => null);

    const amounts = tenders.map((tender) => Math.round((convertedTotal * Number(tender.amount) / amountTotal) * 100) / 100);
    const allocated = amounts.slice(0, -1).reduce((sum, amount) => sum + amount, 0);
    amounts[amounts.length - 1] = Math.round((convertedTotal - allocated) * 100) / 100;
    return amounts;
  }

  // ═══════════════════════════════════════════
  // CREATE (DRAFT — no side effects)
  // ═══════════════════════════════════════════

  async create(dto: CreatePaymentDto, userId: string, creditorLink?: { loan_id: string; purpose: string; allocations: Allocation[]; request_key: string }) {
    if (dto.payment_method === 'ACCOUNT_CREDIT') {
      throw new BadRequestException('El crédito de cuenta corriente se genera desde un saldo inicial a favor');
    }
    if (dto.installments_total != null && (!Number.isInteger(dto.installments_total) || dto.installments_total < 1 || dto.installments_total > 48)) {
      throw new BadRequestException('La cantidad de cuotas debe ser un número entero entre 1 y 48');
    }
    if (dto.withholding_remittance_id) {
      if (dto.type !== 'PAYMENT' || dto.payment_method !== 'BANK_TRANSFER' || dto.party_id || dto.documents?.length || dto.obligations?.length || dto.withholdings?.length) {
        throw new BadRequestException('Un VEP se registra como pago bancario independiente, sin tercero, facturas ni retenciones nuevas')
      }
      const remittance = await this.prisma.withholding_remittances.findFirst({ where: { id: dto.withholding_remittance_id, deleted_at: null } })
      if (!remittance || remittance.status !== 'REGISTERED') throw new BadRequestException('El VEP no existe o ya fue pagado')
      if (Math.abs(Number(remittance.vep_amount) - dto.amount) > 0.01 || remittance.currency_code.toUpperCase() !== dto.currency_code.toUpperCase()) {
        throw new BadRequestException('El importe y la moneda del pago deben coincidir con el VEP')
      }
      const activePayment = await this.prisma.payments.findFirst({ where: { withholding_remittance_id: remittance.id, deleted_at: null, status: { in: ['DRAFT', 'CONFIRMED', 'PAID'] } }, select: { id: true } })
      if (activePayment) throw new BadRequestException('Este VEP ya tiene un pago en curso')
    }
    if (dto.obligations?.length && dto.type !== 'PAYMENT') {
      throw new BadRequestException('Los servicios e impuestos pendientes solo pueden asociarse a un pago');
    }
    console.log('[payments] create DTO:', JSON.stringify(dto, null, 2));
    console.log('[payments] create userId:', userId);

    if (dto.documents && dto.documents.length > 0 && !dto.party_id) {
      throw new BadRequestException('party_id es requerido cuando se aplican documentos');
    }

    if (dto.payment_mode === 'ADVANCE' && !dto.party_id) {
      throw new BadRequestException('party_id es requerido para anticipos');
    }

    const isMixedPayment = dto.payment_method === 'MIXED';
    const hasRequestedChecks = Boolean(dto.checks?.length || dto.check_ids?.length);
    if (isMixedPayment) {
      if (dto.bank_charges?.length) {
        throw new BadRequestException('Los gastos bancarios detallados no se pueden incluir en pagos mixtos todavía');
      }
      if (dto.withholding_remittance_id) {
        throw new BadRequestException('Un VEP debe registrarse como un pago bancario independiente');
      }
      this.validateMixedTenders(dto.tenders, dto.amount, hasRequestedChecks);
      for (const tender of dto.tenders ?? []) {
        if ((tender.cash_box_company_id && !tender.cash_box_external_id) || (tender.bank_account_company_id && !tender.bank_account_external_id)
          || (tender.cash_box_external_id && !tender.cash_box_company_id) || (tender.bank_account_external_id && !tender.bank_account_company_id)) {
          throw new BadRequestException('El fondo compartido requiere empresa titular e identificador del fondo');
        }
        if ((tender.cash_box_company_id || tender.cash_box_external_id) && tender.cash_box_id) throw new BadRequestException('El efectivo no puede asociarse a una caja local y una compartida al mismo tiempo');
        if ((tender.bank_account_company_id || tender.bank_account_external_id) && tender.bank_account_id) throw new BadRequestException('La transferencia no puede asociarse a una cuenta local y una compartida al mismo tiempo');
        if (tender.method === 'CASH' && tender.cash_box_company_id && tender.cash_box_external_id) {
          await this.intercompanyTreasury.validateUse(tender.cash_box_company_id, 'CASH_BOX', tender.cash_box_external_id, dto.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT');
        }
        if (tender.method === 'BANK_TRANSFER' && tender.bank_account_company_id && tender.bank_account_external_id) {
          await this.intercompanyTreasury.validateUse(tender.bank_account_company_id, 'BANK_ACCOUNT', tender.bank_account_external_id, dto.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT');
        }
      }
    } else {
      if (dto.tenders?.length) throw new BadRequestException('Los medios detallados solo se usan en pagos mixtos');
      this.validateFundInstrumentSelection(dto.payment_method, {
        cashBoxId: dto.cash_box_id,
        cashBoxCompanyId: dto.cash_box_company_id,
        cashBoxExternalId: dto.cash_box_external_id,
        bankAccountId: dto.bank_account_id,
        bankAccountCompanyId: dto.bank_account_company_id,
        bankAccountExternalId: dto.bank_account_external_id,
      });
      const externalCash = Boolean(dto.cash_box_company_id && dto.cash_box_external_id);
      const externalBank = Boolean(dto.bank_account_company_id && dto.bank_account_external_id);
      if (dto.cash_box_company_id && !dto.cash_box_external_id || dto.bank_account_company_id && !dto.bank_account_external_id) {
        throw new BadRequestException('El fondo compartido requiere empresa titular e identificador del fondo');
      }
      if (externalCash) await this.intercompanyTreasury.validateUse(dto.cash_box_company_id!, 'CASH_BOX', dto.cash_box_external_id!, dto.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT');
      if (externalBank) await this.intercompanyTreasury.validateUse(dto.bank_account_company_id!, 'BANK_ACCOUNT', dto.bank_account_external_id!, dto.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT');
      this.validatePaymentInstrument(dto.payment_method, {
        cashBoxId: externalCash ? 'INTERCOMPANY' : dto.cash_box_id,
        bankAccountId: externalBank ? 'INTERCOMPANY' : dto.bank_account_id,
        hasChecks: hasRequestedChecks,
        creditCardId: dto.credit_card_id,
      });
    }

    const party = dto.party_id
      ? await this.prisma.business_parties.findFirst({
          where: { id: dto.party_id, deleted_at: null },
          select: {
            type: true,
            roles: { where: { active: true }, select: { role: true } },
            employees: { where: { is_active: true, deleted_at: null }, select: { id: true } },
          },
        })
      : null;

    if (dto.party_id && !party) {
      throw new BadRequestException('La parte interesada seleccionada no existe');
    }

    if (dto.payment_method === 'PAYROLL_DEDUCTION') {
      const customerEnabled = party?.type === 'CUSTOMER' || party?.roles.some((role) => role.role === 'CUSTOMER');
      if (dto.type !== 'COLLECTION') {
        throw new BadRequestException('El descuento de haberes solo puede utilizarse para cobrar una venta');
      }
      if (!party?.employees.length || !customerEnabled) {
        throw new BadRequestException('Seleccioná un empleado habilitado como cliente interno');
      }
      if (!dto.documents?.length) {
        throw new BadRequestException('El descuento de haberes debe aplicarse a un documento de venta');
      }
    }

    const paymentPartyType = creditorLink
      ? 'CREDITOR'
      : dto.type === 'COLLECTION'
        ? 'CUSTOMER'
        : (party?.type ?? dto.party_type);

    // Resolver los cheques antes de crear el pago o cobro. El instrumento
    // físico se recibe o entrega por su valor completo: no es fraccionable.
    const checkAllocations: { check_id: string; amount_applied: number; preservePaymentLink?: boolean }[] = [];
    const requestedCheckIds = dto.checks?.map((check) => check.check_id) ?? dto.check_ids ?? [];
    if (new Set(requestedCheckIds).size !== requestedCheckIds.length) {
      throw new BadRequestException('No se puede seleccionar el mismo cheque más de una vez');
    }
    const resolveCheckAllocation = async (checkId: string, requestedAmount = 0) => {
      const check = await this.prisma.checks.findFirst({
        where: { id: checkId, deleted_at: null },
        include: { payment: { select: { id: true, type: true, status: true, deleted_at: true } } },
      });
      if (!check) throw new NotFoundException(`Cheque ${checkId} no encontrado`);
      if (dto.type === 'COLLECTION' && check.is_own) {
        throw new BadRequestException(`El cheque propio #${check.check_number} no puede asociarse a un cobro`);
      }
      if (!['PENDING', 'CONFIRMED', 'CLEARED'].includes(check.status)
        || (check.is_own && check.status === 'CLEARED')) {
        throw new BadRequestException(`El estado del cheque #${check.check_number} no permite asociarlo a un movimiento`);
      }

      const activeSameType = await this.prisma.payment_checks.findFirst({
        where: {
          check_id: check.id,
          payment: {
            type: dto.type,
            deleted_at: null,
            status: { notIn: ['CANCELLED', 'REVERSED'] },
          },
        },
        select: { payment_id: true },
      });
      const directPaymentIsActive = Boolean(check.payment && !check.payment.deleted_at
        && !['CANCELLED', 'REVERSED'].includes(check.payment.status));
      if (activeSameType || (directPaymentIsActive && check.payment?.type === dto.type)) {
        const label = dto.type === 'COLLECTION' ? 'cobro' : 'pago';
        throw new BadRequestException(`El cheque #${check.check_number} ya está asociado a un ${label} activo`);
      }

      const available = check.available_amount != null ? Number(check.available_amount) : Number(check.amount);
      const isClearedThirdPartyCheck = !check.is_own && check.status === 'CLEARED';
      if (!isClearedThirdPartyCheck && requestedAmount > available + 0.01) {
        throw new BadRequestException(
          `El cheque #${check.check_number} tiene saldo disponible ${available} y se intenta aplicar ${requestedAmount}`,
        );
      }
      const amountApplied = isClearedThirdPartyCheck ? Number(check.amount) : available;
      if (check.is_own && Math.abs(amountApplied - Number(check.amount)) > 0.01) {
        throw new BadRequestException(
          `El cheque propio #${check.check_number} se aplica por su monto total (${check.amount}).`,
        );
      }

      const paymentIsActive = Boolean(check.payment && !check.payment.deleted_at
        && !['CANCELLED', 'REVERSED'].includes(check.payment.status));
      return {
        check_id: check.id,
        amount_applied: amountApplied,
        // El vínculo singular de cartera no debe pisar una asociación vigente
        // del tipo opuesto. payment_checks conserva ambos movimientos.
        preservePaymentLink: paymentIsActive && check.payment?.type !== dto.type,
      };
    };
    if (dto.checks?.length) {
      for (const requested of dto.checks) {
        checkAllocations.push(await resolveCheckAllocation(requested.check_id, requested.amount_applied));
      }
    } else if (dto.check_ids?.length) {
      for (const checkId of dto.check_ids) {
        checkAllocations.push(await resolveCheckAllocation(checkId));
      }
    }
    if (isMixedPayment) {
      const checkTender = dto.tenders!.find((tender) => tender.method === 'CHECK');
      const checksAmount = checkAllocations.reduce((sum, allocation) => sum + allocation.amount_applied, 0);
      if (checkTender && Math.abs(Math.round(checksAmount * 100) / 100 - Math.round(checkTender.amount * 100) / 100) > 0.01) {
        throw new BadRequestException('El importe del medio cheque debe coincidir con el valor de los cheques seleccionados');
      }
    }
    const effectiveAmount =
      !isMixedPayment && dto.payment_method === 'CHECK' && checkAllocations.length > 0
        ? Number(checkAllocations.reduce((sum, allocation) => sum + allocation.amount_applied, 0).toFixed(2))
        : dto.amount;

    const paymentNumber = await this.prisma.payments.aggregate({
      _max: {
        number: true,
      },
    });

    const nextNumber = (paymentNumber._max.number ?? 0) + 1;

    // ─── Auto-calculate converted_amount if not provided ─────────
    let convertedAmount = effectiveAmount === dto.amount ? (dto.converted_amount ?? null) : null;
    const paymentRate = await this.resolvePaymentExchangeRate(
      dto.currency_code,
      (dto.documents ?? []).map((document) => document.document_id),
      dto.date,
      dto.exchange_rate,
      dto.rate_type,
    );
    let exchangeRate = paymentRate.exchangeRate;
    let rateType = (paymentRate.rateType as any) ?? null;

    if (dto.currency_code && !convertedAmount) {
      try {
        const baseCurrency = await this.conversionService.getBaseCurrency();
        if (dto.currency_code.toUpperCase() !== baseCurrency.code.toUpperCase()) {
          if (!exchangeRate) {
            const resolved = await this.conversionService.resolveRate(
              dto.currency_code,
              baseCurrency.code,
              parseLocalDateTime(dto.date),
              rateType,
            );
            exchangeRate = resolved.rate;
            rateType = resolved.rateType;
          }
          convertedAmount = this.conversionService.convertAmount(effectiveAmount, exchangeRate);
        }
      } catch {
        // If rate not found, leave as null
      }
    }

    try {
      console.log('[payments] create dto.date:', dto.date, '→ parsed:', parseLocalDateTime(dto.date).toISOString());
      const payment = await this.prisma.$transaction(async (tx) => {
        for (const allocation of [...checkAllocations].sort((a, b) => a.check_id.localeCompare(b.check_id))) {
          await tx.$queryRaw`SELECT id FROM tenant.checks WHERE id = ${allocation.check_id}::uuid FOR UPDATE`;
          const check = await tx.checks.findFirst({
            where: { id: allocation.check_id, deleted_at: null },
            include: { payment: { select: { id: true, type: true, status: true, deleted_at: true } } },
          });
          if (!check) throw new NotFoundException(`Cheque ${allocation.check_id} no encontrado`);
          if (!['PENDING', 'CONFIRMED', 'CLEARED'].includes(check.status)
            || (check.is_own && (dto.type === 'COLLECTION' || check.status === 'CLEARED'))) {
            throw new BadRequestException(`El estado del cheque #${check.check_number} no permite asociarlo a este movimiento`);
          }
          const activeSameType = await tx.payment_checks.findFirst({
            where: {
              check_id: check.id,
              payment: {
                type: dto.type,
                deleted_at: null,
                status: { notIn: ['CANCELLED', 'REVERSED'] },
              },
            },
            select: { payment_id: true },
          });
          const directPaymentIsActive = Boolean(check.payment && !check.payment.deleted_at
            && !['CANCELLED', 'REVERSED'].includes(check.payment.status));
          if (activeSameType || (directPaymentIsActive && check.payment?.type === dto.type)) {
            const label = dto.type === 'COLLECTION' ? 'cobro' : 'pago';
            throw new BadRequestException(`El cheque #${check.check_number} ya está asociado a un ${label} activo`);
          }
          const isClearedThirdPartyCheck = !check.is_own && check.status === 'CLEARED';
          const currentAmount = isClearedThirdPartyCheck
            ? Number(check.amount)
            : Number(check.available_amount ?? check.amount);
          if (Math.abs(currentAmount - allocation.amount_applied) > 0.01) {
            throw new BadRequestException(`Cambió el saldo del cheque #${check.check_number}; actualizá la selección e intentá de nuevo`);
          }
          allocation.preservePaymentLink = directPaymentIsActive && check.payment?.type !== dto.type;
        }

      const payment = await tx.payments.create({
        data: {
          number: nextNumber,
          ...(creditorLink ? { creditor_loan_payment: { create: { ...creditorLink, allocations: creditorLink.allocations } } } : {}),
          type: dto.type as any,
          payment_mode: (dto.payment_mode as any) ?? 'NORMAL',
          date: parseLocalDateTime(dto.date),
          party_id: dto.party_id,
          party_type: paymentPartyType,
          payment_method: dto.payment_method as any,
          amount: effectiveAmount,
          currency_code: dto.currency_code,
          exchange_rate: exchangeRate,
          rate_type: rateType,
          converted_amount: convertedAmount,
          exchange_note: dto.exchange_note,
          description: dto.description,
          reference: dto.reference,
          bank_account_id: isMixedPayment || dto.bank_account_company_id ? null : dto.bank_account_id,
          cash_box_id: isMixedPayment || dto.cash_box_company_id ? null : dto.cash_box_id,
          bank_account_company_id: isMixedPayment ? null : dto.bank_account_company_id ?? null,
          bank_account_external_id: isMixedPayment ? null : dto.bank_account_external_id ?? null,
          cash_box_company_id: isMixedPayment ? null : dto.cash_box_company_id ?? null,
          cash_box_external_id: isMixedPayment ? null : dto.cash_box_external_id ?? null,
          account_id: dto.account_id,
          withholding_remittance_id: dto.withholding_remittance_id,
          status: 'DRAFT',
          created_by: userId,
        },
      });

      if (isMixedPayment) {
        await tx.payment_tenders.createMany({
          data: dto.tenders!.map((tender) => ({
            payment_id: payment.id,
            method: tender.method as any,
            amount: tender.amount,
            cash_box_id: tender.cash_box_company_id ? null : tender.cash_box_id ?? null,
            bank_account_id: tender.bank_account_company_id ? null : tender.bank_account_id ?? null,
            cash_box_company_id: tender.cash_box_company_id ?? null,
            cash_box_external_id: tender.cash_box_external_id ?? null,
            bank_account_company_id: tender.bank_account_company_id ?? null,
            bank_account_external_id: tender.bank_account_external_id ?? null,
            created_by: userId,
          })),
        });
      }

      // Store documents for later confirmation
      if (dto.documents && dto.documents.length > 0) {
        for (const doc of dto.documents) {
          await tx.payment_documents.create({
            data: {
              payment_id: payment.id,
              document_id: doc.document_id,
              amount_applied: doc.amount_applied,
              created_by: userId,
            },
          });
        }
      }

      await this.syncTreasuryObligations(payment.id, dto.obligations, dto.party_id, dto.currency_code, userId, tx);

      if (dto.payment_method === 'CREDIT_CARD' && dto.credit_card_id) {
        const card = await tx.credit_cards.findFirst({
          where: { id: dto.credit_card_id, active: true, deleted_at: null },
        });
        if (!card) throw new BadRequestException('La tarjeta o canal de cobro seleccionado no existe o está inactivo');
        const expectedType = dto.type === 'COLLECTION' ? 'CUSTOMER' : 'COMPANY';
        if (card.type !== expectedType) {
          throw new BadRequestException(
            dto.type === 'COLLECTION'
              ? 'Seleccioná un canal de cobro para registrar una venta con tarjeta'
              : 'Seleccioná una tarjeta corporativa para pagar una compra',
          );
        }
        const installments = Math.max(1, dto.installments_total ?? 1);
        const commissionRate = dto.type === 'COLLECTION' ? Number(card.commission_rate ?? 0) : 0;
        const commissionAmount = Number(((effectiveAmount * commissionRate) / 100).toFixed(2));
        const transaction = await tx.credit_card_transactions.create({
          data: {
            credit_card_id: card.id,
            payment_id: payment.id,
            type: dto.type === 'COLLECTION' ? 'COLLECTION' : 'PURCHASE',
            date: parseLocalDateTime(dto.date),
            amount: effectiveAmount,
            currency_code: dto.currency_code,
            exchange_rate: exchangeRate,
            rate_type: rateType,
            converted_amount: convertedAmount,
            commission_rate: commissionRate || null,
            commission_amount: commissionAmount || null,
            net_amount: dto.type === 'COLLECTION' ? effectiveAmount - commissionAmount : effectiveAmount,
            net_currency_code: dto.currency_code,
            expected_clearing_date: dto.expected_clearing_date
              ? parseLocalDateTime(dto.expected_clearing_date)
              : dto.type === 'COLLECTION' && card.clearing_days
                ? new Date(parseLocalDateTime(dto.date).getTime() + card.clearing_days * 86400000)
                : null,
            installments_total: installments,
            installment_amount: Number((effectiveAmount / installments).toFixed(2)),
            description: dto.description,
            authorization: dto.card_authorization,
            created_by: userId,
          },
        });
        if (dto.type !== 'COLLECTION') {
          const baseDate = parseLocalDateTime(dto.date);
          for (let installment = 1; installment <= installments; installment += 1) {
            const dueDate = new Date(baseDate);
            dueDate.setMonth(dueDate.getMonth() + installment);
            await tx.credit_card_installments.create({
              data: {
                transaction_id: transaction.id,
                installment_number: installment,
                total_installments: installments,
                amount: Number((effectiveAmount / installments).toFixed(2)),
                currency_code: dto.currency_code,
                exchange_rate: exchangeRate,
                due_date: dueDate,
                created_by: userId,
              },
            });
          }
        }
      }

      // Store withholdings (retenciones) — status CALCULATED until confirm
      if (dto.withholdings && dto.withholdings.length > 0) {
        if (!dto.party_id) {
          throw new BadRequestException('party_id es requerido cuando se registran retenciones');
        }
        for (const wh of dto.withholdings) {
          await tx.withholdings.create({
            data: {
              company_id: this.getCompanyId() ?? payment.id,
              business_party_id: payment.party_id!,
              direction: payment.type === 'PAYMENT' || payment.type === 'EXPENSE' ? 'PRACTICADA' : 'SUFRIDA',
              payment_id: payment.id,
              tax_type: wh.tax_type,
              jurisdiction_id: wh.jurisdiction_id ?? null,
              withholding_concept_id: wh.withholding_concept_id ?? null,
              tax_rule_id: wh.tax_rule_id ?? null,
              base_amount: wh.base_amount,
              rate: wh.rate ?? null,
              withheld_amount: wh.withheld_amount,
              automatic_amount: wh.withheld_amount,
              currency_code: payment.currency_code,
              exchange_rate: payment.exchange_rate,
              certificate_number: wh.certificate_number ?? null,
              certificate_date: wh.certificate_date ? new Date(wh.certificate_date) : null,
              status: 'CALCULATED',
              date: payment.date,
              observations: wh.observations ?? null,
              created_by: userId,
              ...(wh.allocations?.length
                ? {
                    allocations: {
                      create: wh.allocations.map((al) => ({
                        document_id: al.document_id,
                        allocated_amount: al.allocated_amount,
                        created_by: userId,
                      })),
                    },
                  }
                : {}),
            },
          });
        }
      }

      // Store bank charges (gastos y retenciones bancarias) — detail until confirm
      if (dto.bank_charges && dto.bank_charges.length > 0) {
        const hasBankTransfer = isMixedPayment
          ? dto.tenders!.some((tender) => tender.method === 'BANK_TRANSFER')
          : dto.payment_method === 'BANK_TRANSFER';
        if (!hasBankTransfer) {
          throw new BadRequestException(
            'Los gastos bancarios solo aplican a pagos o cobros por transferencia bancaria',
          );
        }
        for (const charge of dto.bank_charges) {
          const concept = await tx.bank_concepts.findFirst({
            where: { id: charge.bank_concept_id, deleted_at: null },
          });
          if (!concept) throw new NotFoundException('Concepto bancario no encontrado');
          if (!concept.is_active) throw new BadRequestException('El concepto bancario está inactivo');
          if (!concept.available_payments) {
            throw new BadRequestException(`El concepto "${concept.name}" no está disponible para pagos`);
          }
          const computed = this.bankMovements.prepareCharge(concept, {
            baseAmount: charge.base_amount,
            percentage: charge.percentage,
            taxAmount: charge.tax_amount,
            totalAmount: charge.total_amount,
            nature: (charge.nature as any) ?? null,
          });
          await tx.payment_bank_charges.create({
            data: {
              payment_id: payment.id,
              bank_concept_id: concept.id,
              concept_code_snapshot: concept.code,
              concept_name_snapshot: concept.name,
              nature: computed.nature,
              base_amount: computed.baseAmount,
              percentage_applied: computed.percentage,
              tax_amount: computed.taxAmount,
              total_amount: computed.totalAmount,
              affects_balance: concept.affects_balance,
              jurisdiction: charge.retention?.jurisdiction ?? null,
              tax_code: charge.retention?.tax_code ?? null,
              certificate_number: charge.retention?.certificate_number ?? null,
              period: charge.retention?.period ?? null,
              reference: charge.reference ?? null,
              created_by: userId,
            },
          });
        }
      }

      for (const alloc of checkAllocations) {
        if (!alloc.preservePaymentLink) {
          await tx.checks.update({
            where: { id: alloc.check_id },
            data: { payment_id: payment.id, updated_at: new Date(), updated_by: userId },
          });
        }
        await tx.payment_checks.upsert({
          where: { payment_id_check_id: { payment_id: payment.id, check_id: alloc.check_id } },
          update: { amount_applied: alloc.amount_applied },
          create: {
            payment_id: payment.id,
            check_id: alloc.check_id,
            amount_applied: alloc.amount_applied,
            created_by: userId,
          },
        });
      }

      return payment;
      }, { timeout: 30_000, maxWait: 10_000 });
      return payment;
    } catch (error) {
      console.error('[payments] create ERROR:', error);
      throw error;
    }
  }

  // ═══════════════════════════════════════════
  // CONFIRM (apply side effects)
  // ═══════════════════════════════════════════

  async confirm(id: string, userId: string, hooks?: ConfirmationHooks) {
    const payment = await this.findOne(id);
    if (payment.status !== 'DRAFT') {
      throw new BadRequestException('Solo se pueden confirmar pagos en borrador');
    }
    if (payment.withholding_remittance_id) {
      const remittance = await this.prisma.withholding_remittances.findFirst({ where: { id: payment.withholding_remittance_id, deleted_at: null } })
      if (!remittance || remittance.status !== 'REGISTERED' || Math.abs(Number(remittance.vep_amount) - Number(payment.amount)) > 0.01 || remittance.currency_code.toUpperCase() !== payment.currency_code.toUpperCase()) {
        throw new BadRequestException('El VEP ya no está disponible o los datos del pago no coinciden')
      }
    }

    const mixedTenders = payment.payment_method === 'MIXED' ? (payment.tenders ?? []) : [];
    const hasCheckTender = payment.payment_method === 'CHECK' || mixedTenders.some((tender: any) => tender.method === 'CHECK');
    const checkCount = hasCheckTender ? await this.prisma.payment_checks.count({ where: { payment_id: id } }) : 0;
    if (payment.payment_method === 'MIXED') {
      const validationTenders = mixedTenders.map((tender: any) => ({
        ...tender,
        cash_box_id: tender.cash_box_company_id && tender.cash_box_external_id ? 'INTERCOMPANY' : tender.cash_box_id,
        bank_account_id: tender.bank_account_company_id && tender.bank_account_external_id ? 'INTERCOMPANY' : tender.bank_account_id,
      }));
      this.validateMixedTenders(validationTenders, Number(payment.amount), checkCount > 0);
      for (const tender of mixedTenders as any[]) {
        if ((tender.cash_box_company_id && !tender.cash_box_external_id) || (tender.bank_account_company_id && !tender.bank_account_external_id)
          || (tender.cash_box_external_id && !tender.cash_box_company_id) || (tender.bank_account_external_id && !tender.bank_account_company_id)) {
          throw new BadRequestException('El fondo compartido requiere empresa titular e identificador del fondo');
        }
        const use = payment.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT';
        if (tender.method === 'CASH' && tender.cash_box_company_id && tender.cash_box_external_id) await this.intercompanyTreasury.validateUse(tender.cash_box_company_id, 'CASH_BOX', tender.cash_box_external_id, use);
        if (tender.method === 'BANK_TRANSFER' && tender.bank_account_company_id && tender.bank_account_external_id) await this.intercompanyTreasury.validateUse(tender.bank_account_company_id, 'BANK_ACCOUNT', tender.bank_account_external_id, use);
      }
    } else {
      const externalCash = Boolean(payment.cash_box_company_id && payment.cash_box_external_id);
      const externalBank = Boolean(payment.bank_account_company_id && payment.bank_account_external_id);
      this.validateFundInstrumentSelection(payment.payment_method, {
        cashBoxId: payment.cash_box_id,
        cashBoxCompanyId: payment.cash_box_company_id,
        cashBoxExternalId: payment.cash_box_external_id,
        bankAccountId: payment.bank_account_id,
        bankAccountCompanyId: payment.bank_account_company_id,
        bankAccountExternalId: payment.bank_account_external_id,
      });
      this.validatePaymentInstrument(payment.payment_method, {
        cashBoxId: externalCash ? 'INTERCOMPANY' : payment.cash_box_id,
        bankAccountId: externalBank ? 'INTERCOMPANY' : payment.bank_account_id,
        hasChecks: checkCount > 0,
        creditCardId: payment.credit_card_transactions?.[0]?.credit_card_id,
      });
      const use = payment.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT';
      if (externalCash) await this.intercompanyTreasury.validateUse(payment.cash_box_company_id!, 'CASH_BOX', payment.cash_box_external_id!, use);
      if (externalBank) await this.intercompanyTreasury.validateUse(payment.bank_account_company_id!, 'BANK_ACCOUNT', payment.bank_account_external_id!, use);
    }

    // Validate documents if present
    const paymentDocs = await this.prisma.payment_documents.findMany({
      where: { payment_id: id, deleted_at: null },
    });
    const documentIds = paymentDocs.map((document: any) => document.document_id);
    const documentCredits = payment.type === 'COLLECTION'
      ? await getSalesCreditNoteTotalsByInvoice(this.prisma, documentIds)
      : await getPurchaseCreditNoteTotalsByInvoice(this.prisma, documentIds);
    const documentAdjustments = await getDocumentBalanceAdjustmentTotals(this.prisma, documentIds);
    const applicationsByOperation = new Map<string, number>();
    let operationCredits = new Map<string, number>();
    const confirmationRate = await this.resolvePaymentExchangeRate(
      payment.currency_code,
      paymentDocs.map((document: any) => document.document_id),
      payment.date,
      payment.exchange_rate == null ? null : Number(payment.exchange_rate),
      payment.rate_type,
    );
    if (confirmationRate.required && payment.exchange_rate == null) {
      payment.exchange_rate = confirmationRate.exchangeRate;
      payment.rate_type = confirmationRate.rateType;
    }
    const paymentObligations = await this.prisma.treasury_obligations.findMany({
      where: { payment_id: id, deleted_at: null },
    });

    // Load withholdings for validation + confirmation
    const withholdings = await this.prisma.withholdings.findMany({
      where: { payment_id: id, deleted_at: null },
    });
    const withheldTotal = withholdings.reduce((s, w) => s + w.withheld_amount.toNumber(), 0);

    if (withholdings.length > 0 && !payment.party_id) {
      throw new BadRequestException('party_id es requerido cuando se registran retenciones');
    }

    if (paymentDocs.length > 0 && withheldTotal > 0) {
      const appliedTotal = paymentDocs.reduce((sum, document) => sum + document.amount_applied.toNumber(), 0);
      if (withheldTotal > appliedTotal + 0.01) {
        throw new BadRequestException(
          `Las retenciones (${withheldTotal.toFixed(2)}) no pueden superar el importe bruto aplicado (${appliedTotal.toFixed(2)})`,
        );
      }
    }

    if (paymentDocs.length > 0) {
      if (!payment.party_id) {
        throw new BadRequestException('party_id es requerido cuando se aplican documentos');
      }

      for (const pd of paymentDocs) {
        const document = await this.prisma.documents.findUnique({
          where: { id: pd.document_id },
          include: { document_types: { select: { category: true, direction: true } } },
        });
        if (!document) {
          throw new NotFoundException(`Documento ${pd.document_id} no encontrado`);
        }
        if (document.document_types?.category === 'CREDIT_NOTE' && document.document_types?.direction === 1) {
          throw new BadRequestException(`La nota de crédito ${document.number} ya reduce el saldo de la factura y no puede recibir un cobro`);
        }
        const pending = document.total.toNumber()
          - document.paid_amount.toNumber()
          - (documentCredits.get(document.id) ?? 0)
          - (documentAdjustments.get(document.id) ?? 0);
        if (pending <= 0) {
          throw new BadRequestException(`El documento ${document.number} ya está saldado`);
        }
        // Convertir pending a la moneda de pago si es cross-currency
        const docCurrency = document.currency_code?.toUpperCase();
        const payCurrency = payment.currency_code?.toUpperCase();
        if (document.document_types?.category === 'VALE' && docCurrency !== payCurrency) {
          throw new BadRequestException(`El pago del Vale #${document.descrip?.match(/Vale #(\d+)/)?.[1] ?? document.number} debe registrarse en ${docCurrency}`);
        }
        const pendingInPayCurrency = this.documentAmountInPaymentCurrency(pending, document, payment);
        if (pd.amount_applied.toNumber() > pendingInPayCurrency + 0.01) {
          throw new BadRequestException(
            `El monto aplicado (${pd.amount_applied}) excede el saldo pendiente (${pendingInPayCurrency} ${payCurrency}) del documento ${document.number}`,
          );
        }
      }

      const linkedDocs = await this.prisma.documents.findMany({
        where: { id: { in: paymentDocs.map((pd) => pd.document_id) } },
        select: { id: true, commercial_operation_id: true },
      });
      const operationIds = [...new Set(linkedDocs.map((doc) => doc.commercial_operation_id).filter(Boolean))] as string[];
      const operations = operationIds.length
        ? await this.prisma.commercial_operations.findMany({
            where: { id: { in: operationIds } },
            select: { id: true, currency_code: true, root_document: { select: { currency_code: true } } },
          })
        : [];
      const operationById = new Map<string, (typeof operations)[number]>(operations.map((operation) => [operation.id, operation]));
      const linkedDocById = new Map<string, (typeof linkedDocs)[number]>(linkedDocs.map((doc) => [doc.id, doc]));
      for (const pd of paymentDocs) {
        const operationId = linkedDocById.get(pd.document_id)?.commercial_operation_id;
        if (!operationId) continue;
        const operation = operationById.get(operationId);
        const operationCurrency = operation?.currency_code ?? operation?.root_document?.currency_code ?? payment.currency_code;
        const amountInOperationCurrency = this.convertCurrencyAmount(
          pd.amount_applied.toNumber(),
          payment.currency_code,
          operationCurrency,
          this.paymentExchangeRate(payment),
        );
        applicationsByOperation.set(
          operationId,
          (applicationsByOperation.get(operationId) ?? 0) + amountInOperationCurrency,
        );
      }
      operationCredits = await getSalesCreditNoteTotalsByOperation(this.prisma, operationIds);
      for (const [operationId, newAmount] of applicationsByOperation) {
        const operation = await this.commercialFlow.refresh(operationId);
        if (operation
          && Number(operation.paid_total)
            + (operationCredits.get(operationId) ?? 0)
            + newAmount
            > Number(operation.ordered_total) + 0.01) {
          throw new BadRequestException('El monto aplicado excede el saldo pendiente de la operación comercial');
        }
      }
    }

    // Validación: dinero efectivo + retenciones >= importe aplicado a documentos
    if (paymentDocs.length > 0 && (withholdings.length > 0 || payment.payment_method === 'MIXED')) {
      const appliedTotal = paymentDocs.reduce((s, pd) => s + pd.amount_applied.toNumber(), 0);
      const cashTotal = payment.amount.toNumber();
      if (appliedTotal > cashTotal + withheldTotal + 0.01) {
        throw new BadRequestException(
          `El importe aplicado (${appliedTotal.toFixed(2)}) excede el dinero efectivo (${cashTotal.toFixed(2)}) más retenciones (${withheldTotal.toFixed(2)})`,
        );
      }
    }

    // Validación: los cheques vinculados deben cubrir lo aplicado a documentos
    if (hasCheckTender) {
      const allocations = await this.prisma.payment_checks.findMany({
        where: { payment_id: payment.id },
      });
      if (allocations.length > 0) {
        const checksTotal = allocations.reduce((s, a) => s + a.amount_applied.toNumber(), 0);
        const checkTender = mixedTenders.find((tender: any) => tender.method === 'CHECK');
        if (checkTender && Math.abs(Math.round(checksTotal * 100) / 100 - Math.round(Number(checkTender.amount) * 100) / 100) > 0.01) {
          throw new BadRequestException('El importe del medio cheque no coincide con los cheques vinculados');
        }
        const appliedDocsTotal = paymentDocs.reduce((s, pd) => s + pd.amount_applied.toNumber(), 0);
        if (!checkTender && appliedDocsTotal > checksTotal + withheldTotal + 0.01) {
          throw new BadRequestException(
            `Los cheques vinculados (${checksTotal.toFixed(2)}) no cubren el importe aplicado a documentos (${appliedDocsTotal.toFixed(2)})`,
          );
        }
      }
    }

    // Un anticipo se registra en la cuenta corriente al confirmarse, aunque
    // todavía no tenga documentos asociados. Al aplicarlo, esa disponibilidad
    // se reclasifica para evitar duplicar el efecto sobre el saldo.
    const isCreditorLoanMovement = Boolean(payment.creditor_loan_payment);
    const isAdvanceNoDocs = payment.payment_mode === 'ADVANCE' && paymentDocs.length === 0;
    const isDirectObligationPayment = paymentObligations.length > 0 && paymentDocs.length === 0;

    const sourceCompanyId = this.getCompanyId();
    if (!sourceCompanyId) throw new BadRequestException('No se pudo resolver la empresa actual del pago');
    const externalUses = payment.payment_method === 'MIXED'
      ? mixedTenders.flatMap((tender: any) => {
          if (tender.method === 'CASH' && tender.cash_box_company_id && tender.cash_box_external_id) return [{ companyId: tender.cash_box_company_id, fundType: 'CASH_BOX' as const, fundId: tender.cash_box_external_id, amount: Number(tender.amount) }];
          if (tender.method === 'BANK_TRANSFER' && tender.bank_account_company_id && tender.bank_account_external_id) return [{ companyId: tender.bank_account_company_id, fundType: 'BANK_ACCOUNT' as const, fundId: tender.bank_account_external_id, amount: Number(tender.amount) }];
          return [];
        })
      : payment.cash_box_company_id && payment.cash_box_external_id
        ? [{ companyId: payment.cash_box_company_id, fundType: 'CASH_BOX' as const, fundId: payment.cash_box_external_id, amount: Number(payment.amount) }]
        : payment.bank_account_company_id && payment.bank_account_external_id
          ? [{ companyId: payment.bank_account_company_id, fundType: 'BANK_ACCOUNT' as const, fundId: payment.bank_account_external_id, amount: Number(payment.amount) }]
          : [];
    let intercompanyDescription = payment.description?.trim() || `${payment.type === 'COLLECTION' ? 'Cobro' : 'Pago'} #${payment.number}`;
    if (externalUses.length && payment.type === 'COLLECTION' && paymentDocs.length) {
      const linkedDocuments = await this.prisma.documents.findMany({
        where: { id: { in: paymentDocs.map((item) => item.document_id) } },
        select: { number: true, document_types: { select: { category: true } }, commercial_operation: { select: { root_document: { select: { number: true, document_types: { select: { category: true } } } } } } },
      });
      const orderNumbers = [...new Set(linkedDocuments.map((doc) =>
        doc.document_types?.category === 'ORDER' ? doc.number :
          doc.commercial_operation?.root_document?.document_types?.category === 'ORDER' ? doc.commercial_operation.root_document.number : null,
      ).filter((number): number is number => number !== null))].slice(0, 3);
      if (orderNumbers.length) intercompanyDescription = `Cobro de OV ${orderNumbers.map((number) => `#${number}`).join(', ')}`;
    }
    try {
      for (const target of externalUses) {
        await this.intercompanyTreasury.applyUsage({
          ownerCompanyId: target.companyId,
          fundType: target.fundType,
          fundId: target.fundId,
          sourceType: 'payment',
          sourceId: payment.id,
          operationType: payment.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT',
          amount: target.amount,
          currencyCode: payment.currency_code,
          date: payment.date,
          description: intercompanyDescription,
          userId,
        });
      }
    } catch (error) {
      await this.intercompanyTreasury.reverseUsage(sourceCompanyId, 'payment', payment.id, userId);
      throw error;
    }

    let confirmed: any;
    try {
      confirmed = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.payments.findUnique({ where: { id }, select: { status: true, updated_at: true } });
      if (locked?.status !== 'DRAFT') throw new BadRequestException('El pago ya fue confirmado o dejo de estar en borrador');
      if (locked.updated_at && payment.updated_at && new Date(locked.updated_at).getTime() !== new Date(payment.updated_at).getTime()) {
        throw new BadRequestException('El borrador cambio mientras se confirmaba. Actualiza y revisa los datos');
      }
      await hooks?.before?.(tx);
      await assertCreditorPaymentConfirmation(tx, payment);
      if (documentIds.length && payment.party_id) {
        await tx.$queryRaw`SELECT id FROM tenant.current_accounts WHERE party_id = ${payment.party_id}::uuid AND deleted_at IS NULL FOR UPDATE`;
      }
      for (const documentId of [...new Set(documentIds)].sort()) {
        await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${documentId}::uuid FOR UPDATE`;
      }
      const activeAdjustments = await getDocumentBalanceAdjustmentTotals(tx, documentIds);
      const activeCredits = payment.type === 'COLLECTION'
        ? await getSalesCreditNoteTotalsByInvoice(tx, documentIds)
        : await getPurchaseCreditNoteTotalsByInvoice(tx, documentIds);
      if (applicationsByOperation.size) {
        const operations = await tx.commercial_operations.findMany({
          where: { id: { in: [...applicationsByOperation.keys()] }, payment_document_basis: { in: ['ORDER', 'BOTH'] } },
          select: { id: true, root_document_id: true, ordered_total: true, paid_total: true },
        });
        const orderAdjustments = await getDocumentBalanceAdjustmentTotals(tx, operations.map(operation => operation.root_document_id));
        for (const operation of operations) {
          const adjustment = orderAdjustments.get(operation.root_document_id) ?? 0;
          if (adjustment > 0 && Number(operation.paid_total) + (operationCredits.get(operation.id) ?? 0)
            + adjustment + (applicationsByOperation.get(operation.id) ?? 0) > Number(operation.ordered_total) + 0.01) {
            throw new BadRequestException('El ajuste de la OV cambió el saldo de la operación. Revisá el importe aplicado.');
          }
        }
      }
      // Apply to documents
      for (const pd of paymentDocs) {
        const doc = await tx.documents.findUnique({
          where: { id: pd.document_id },
          select: {
            id: true,
            number: true,
            total: true,
            paid_amount: true,
            descrip: true,
            currency_code: true,
            exchange_rate: true,
            rate_type: true,
            converted_total: true,
            converted_paid_amount: true,
            document_types: { select: { category: true } },
          },
        });
        if (!doc) throw new NotFoundException(`Documento ${pd.document_id} no encontrado`);
        const amountInDocumentCurrency = this.paymentAmountInDocumentCurrency(pd.amount_applied.toNumber(), payment, doc);
        // Dos borradores distintos pueden haber validado el mismo pendiente antes del bloqueo.
        const pending = Number((Number(doc.total) - Number(doc.paid_amount)
          - (activeCredits.get(doc.id) ?? 0) - (activeAdjustments.get(doc.id) ?? 0)).toFixed(2));
        if (pending <= 0 || amountInDocumentCurrency > pending) {
          throw new BadRequestException(`Cambió el pendiente del comprobante #${doc.number}. Revisá el importe aplicado.`);
        }
        const documentExchangeRate = doc.exchange_rate == null ? null : Number(doc.exchange_rate);
        const convertedPaidIncrement = doc.currency_code?.toUpperCase() === 'ARS'
          ? amountInDocumentCurrency
          : documentExchangeRate && documentExchangeRate > 0
            ? Number((amountInDocumentCurrency * documentExchangeRate).toFixed(2))
            : null;
        await tx.documents.update({
          where: { id: pd.document_id },
          data: {
            paid_amount: { increment: amountInDocumentCurrency },
            ...(doc.converted_paid_amount != null && convertedPaidIncrement != null
              ? { converted_paid_amount: { increment: convertedPaidIncrement } }
              : {}),
            updated_at: new Date(),
            updated_by: userId,
          },
        });

        // If document is a VALE, mark the hr_vale as PAID
        if (doc?.document_types?.category === 'VALE' && payment.party_id) {
          // Extract vale number from description "Vale #N"
          const match = doc.descrip?.match(/Vale #(\d+)/);
          if (match) {
            const valeNumber = parseInt(match[1], 10);
            const vale = await tx.hr_vales.findFirst({
              where: { party_id: payment.party_id, number: valeNumber, deleted_at: null, OR: [{ party_type: 'EMPLOYEE' }, { party_type: 'PARTNER', type: { in: ['SUELDO', 'ADELANTO', 'EXTRAS', 'COMISION'] } }] },
            });
            if (vale) {
              await this.applyHrValePayment(tx, vale, doc, amountInDocumentCurrency, payment, userId);
              const fullyPaid = Number(doc.paid_amount) + amountInDocumentCurrency >= Number(doc.total) - 0.01;
              await tx.hr_vales.update({
                where: { id: vale.id },
                data: {
                  status: fullyPaid ? 'PAID' : 'CONFIRMED',
                  paid_at: fullyPaid ? new Date() : null,
                  updated_at: new Date(),
                  updated_by: userId,
                },
              });
            }
          }
        }
      }

      if (payment.payment_method === 'MIXED') {
        const convertedAmounts = this.mixedTenderConvertedAmounts(payment, mixedTenders);
        for (let index = 0; index < mixedTenders.length; index += 1) {
          const tender = mixedTenders[index];
          const tenderPayment = this.tenderMovementPayment(payment, tender, convertedAmounts[index]);
          if (tender.method === 'CASH') {
            await this.createCashBoxMovement(tenderPayment, userId, tx);
          } else if (tender.method === 'BANK_TRANSFER') {
            const bankOperation = await this.createBankMovement(tenderPayment, userId, tx);
            if (bankOperation) await this.createBankCharges(tenderPayment, bankOperation, userId, tx);
          }
        }
      } else {
        // Create cash box movement
        if (payment.cash_box_id) {
          await this.createCashBoxMovement(payment, userId, tx);
        }

        // Create bank account movement (for non-check payments)
        if (payment.bank_account_id && payment.payment_method !== 'CHECK') {
          const bankOperation = await this.createBankMovement(payment, userId, tx);
          if (bankOperation) {
            await this.createBankCharges(payment, bankOperation, userId, tx);
          }
        }
      }

      // Process linked checks once, whether they are the only method or one
      // component of a mixed payment.
      if (hasCheckTender) {
        await this.processLinkedChecks(payment, userId, tx);
      }

      // Los anticipos sin comprobantes generan crédito disponible en cuenta
      // corriente desde la confirmación. Los pagos normales conservan el flujo
      // de siempre y los pagos directos de obligaciones no crean CC.
      if (payment.party_id && !isDirectObligationPayment && !isCreditorLoanMovement) {
        if (isAdvanceNoDocs) {
          await this.syncAdvanceCurrentAccountEntry(tx, payment, userId, payment.amount.toNumber());
        } else {
          await this.createCurrentAccountEntry(payment, userId, tx, payment.type);
        }
      }

      if (payment.payment_method === 'PAYROLL_DEDUCTION') {
        await this.createPayrollDeductionEntry(payment, userId, tx);
      }

      // Retenciones: entrada de cuenta corriente + marcar APPLIED
      if (withholdings.length > 0 && payment.party_id && !isAdvanceNoDocs && !isCreditorLoanMovement) {
        for (const wh of withholdings) {
          await this.currentAccountsService.addEntry(
            {
              party_id: payment.party_id,
              party_type: payment.party_type ?? 'SUPPLIER',
              currency_code: wh.currency_code,
              type: 'WITHHOLDING',
              amount: wh.withheld_amount.toNumber(),
              exchange_rate: wh.exchange_rate ? Number(wh.exchange_rate) : undefined,
              rate_type: payment.rate_type ?? undefined,
              description: `Retención ${wh.tax_type}${wh.certificate_number ? ` (cert. ${wh.certificate_number})` : ''} - Pago #${payment.number}`,
              reference_type: 'withholding',
              reference_id: wh.id,
              payment_id: payment.id,
              date: payment.date instanceof Date ? payment.date.toISOString().split('T')[0] : payment.date,
            },
            userId,
            tx,
          );
        }
        await tx.withholdings.updateMany({
          where: { payment_id: id, deleted_at: null },
          data: { status: 'APPLIED', updated_at: new Date(), updated_by: userId },
        });
      }

      // Update status
      if (payment.withholding_remittance_id) {
        const updated = await tx.withholding_remittances.updateMany({
          where: { id: payment.withholding_remittance_id, status: 'REGISTERED', deleted_at: null },
          data: { status: 'PAID', paid_at: payment.date, updated_by: userId },
        })
        if (updated.count !== 1) throw new BadRequestException('El VEP fue pagado por otro movimiento o dejó de estar disponible')
      }
      if (payment.payment_method === 'CREDIT_CARD') {
        await this.creditCardsService.registerConfirmedPurchaseStatements(id, userId, tx);
      }
      const confirmedPayment = await tx.payments.update({
        where: { id },
        data: {
          status: 'CONFIRMED',
          ...(confirmationRate.required ? {
            exchange_rate: confirmationRate.exchangeRate,
            rate_type: confirmationRate.rateType as any,
          } : {}),
          confirmed_at: new Date(),
          confirmed_by: userId,
          updated_at: new Date(),
          updated_by: userId,
        },
      });
      await hooks?.after?.(tx);
      return confirmedPayment;
      }, { timeout: 15_000 });
    } catch (error) {
      if (externalUses.length) {
        const current = await this.prisma.payments.findFirst({ where: { id: payment.id, deleted_at: null }, select: { status: true } });
        if (current?.status === 'DRAFT') await this.intercompanyTreasury.reverseUsage(sourceCompanyId, 'payment', payment.id, userId);
      }
      throw error;
    }

    const operationIds = [
      ...new Set(
        (
          await this.prisma.documents.findMany({
            where: { id: { in: paymentDocs.map((pd) => pd.document_id) }, commercial_operation_id: { not: null } },
            select: { commercial_operation_id: true },
          })
        )
          .map((doc) => doc.commercial_operation_id)
          .filter(Boolean),
      ),
    ] as string[];

    for (const operationId of operationIds) {
      const operation = await this.commercialFlow.refresh(operationId);
      if (
        operation?.delivery_status === 'ELIGIBLE' &&
        operation.auto_create_delivery_note &&
        !operation.delivery_note_id
      ) {
        const remito = await this.documentsSales.deliver(operation.root_document_id, userId);
        await this.prisma.commercial_operations.update({
          where: { id: operation.id },
          data: { delivery_note_id: remito.id, delivery_status: 'DRAFT_CREATED', updated_by: userId },
        });
      }
    }

    await this.prisma.treasury_obligations.updateMany({
      where: { payment_id: id, deleted_at: null },
      data: { status: 'PAID', paid_at: payment.date, updated_at: new Date(), updated_by: userId },
    });
    if (paymentDocs.length) {
      await this.prisma.treasury_obligations.updateMany({
        where: { document_id: { in: paymentDocs.map((item) => item.document_id) }, deleted_at: null },
        data: { payment_id: id, status: 'PAID', paid_at: payment.date, updated_at: new Date(), updated_by: userId },
      });
    }

    return confirmed;
  }

  // ═══════════════════════════════════════════
  // MARK AS PAID (check received/cashed)
  // ═══════════════════════════════════════════

  async markAsPaid(id: string, userId: string) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${id}::uuid FOR UPDATE`;
      const payment = await tx.payments.findFirst({
        where: { id, deleted_at: null }, select: { status: true, source_document_id: true },
      });
      if (!payment) throw new NotFoundException('Pago no encontrado');
      if (payment.source_document_id) {
        throw new BadRequestException('El crédito de saldo inicial no es un pago con dinero y no se marca como pagado');
      }
      if (payment.status !== 'CONFIRMED') {
        throw new BadRequestException('Solo se pueden marcar como pagados pagos confirmados');
      }
      const now = new Date();
      const paid = await tx.payments.update({
        where: { id },
        data: { status: 'PAID', payment_date: now, updated_at: now, updated_by: userId },
      });
      await tx.treasury_obligations.updateMany({
        where: { payment_id: id, deleted_at: null },
        data: { status: 'PAID', paid_at: now, updated_at: now, updated_by: userId },
      });
      return paid;
    });
  }

  // ═══════════════════════════════════════════
  // REJECT (reverse side effects)
  // ═══════════════════════════════════════════

  async reject(id: string, userId: string) {
    return this.reversePayment(id, userId, 'REVERSED', 'RETURN_TO_PORTFOLIO');
  }

  async reverse(id: string, userId: string, checkAction: 'RETURN_TO_PORTFOLIO' | 'CANCEL' = 'RETURN_TO_PORTFOLIO') {
    return this.reversePayment(id, userId, 'CANCELLED', checkAction);
  }

  private async reversePayment(
    id: string, userId: string, status: 'CANCELLED' | 'REVERSED', checkAction: 'RETURN_TO_PORTFOLIO' | 'CANCEL',
  ) {
    const sourceCompanyId = this.getCompanyId();
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${id}::uuid FOR UPDATE`;
      const payment = await tx.payments.findFirst({
        where: { id, deleted_at: null },
        include: {
          creditor_loan_payment: { select: { loan_id: true, purpose: true } },
          tenders: { where: { deleted_at: null }, select: { method: true } },
          credit_card_transactions: { where: { deleted_at: null }, select: { id: true, clearing_status: true } },
        },
      });
      if (!payment) throw new NotFoundException('Pago no encontrado');
      if (payment.source_document_id) {
        throw new BadRequestException('Este crédito se anula desde el saldo inicial de origen, después de desasociar sus aplicaciones');
      }
      if (status === 'REVERSED' && payment.status !== 'CONFIRMED') {
        throw new BadRequestException('Solo se pueden rechazar pagos confirmados');
      }
      if (payment.status !== 'CONFIRMED' && payment.status !== 'PAID') {
        throw new BadRequestException('Solo se pueden anular pagos confirmados o pagados');
      }
      const link = payment.creditor_loan_payment;
      if (link) {
        await tx.$queryRaw`SELECT id FROM tenant.creditor_loans WHERE id = ${link.loan_id}::uuid FOR UPDATE`;
        if (link.purpose === 'DISBURSEMENT') {
          const active = await tx.creditor_loan_payments.count({
            where: { loan_id: link.loan_id, purpose: 'REPAYMENT', payment: { deleted_at: null, status: { in: ['CONFIRMED', 'PAID'] } } },
          });
          if (active) throw new BadRequestException('Primero anulá las devoluciones del préstamo antes de revertir su ingreso');
        }
      }

      const cardTransactions = status === 'CANCELLED' ? payment.credit_card_transactions : [];
      for (const transaction of cardTransactions) {
        if (transaction.clearing_status === 'CLEARED') {
          throw new BadRequestException('La operación de tarjeta ya impactó en banco y debe revertirse primero desde su liquidación');
        }
        await this.creditCardsService.assertPurchaseCanBeReversed(transaction.id, tx);
      }
      if (sourceCompanyId) await this.intercompanyTreasury.validateCanReverseUsage(sourceCompanyId, 'payment', id, undefined, true);
      if (payment.party_id) {
        await tx.$queryRaw`SELECT id FROM tenant.current_accounts WHERE party_id = ${payment.party_id}::uuid FOR UPDATE`;
      }
      const reversed = await tx.payments.update({
        where: { id }, data: { status, updated_at: new Date(), updated_by: userId },
      });
      await this.reverseSideEffects(tx, payment, userId, checkAction);
      await tx.treasury_obligations.updateMany({
        where: { payment_id: id, deleted_at: null },
        data: { payment_id: null, status: 'READY', paid_at: null, updated_at: new Date(), updated_by: userId },
      });
      for (const transaction of cardTransactions) {
        await tx.credit_card_installments.updateMany({
          where: { transaction_id: transaction.id, deleted_at: null },
          data: { deleted_at: new Date(), deleted_by: userId, updated_at: new Date(), updated_by: userId },
        });
        await this.creditCardsService.removePurchaseFromStatements(transaction.id, userId, tx);
        await tx.credit_card_transactions.update({
          where: { id: transaction.id },
          data: { clearing_status: 'FAILED', updated_by: userId },
        });
      }
      await tx.checks.updateMany({
        where: { payment_id: id, deleted_at: null },
        data: { payment_id: null, updated_at: new Date(), updated_by: userId },
      });
      if (payment.withholding_remittance_id) {
        await tx.withholding_remittances.updateMany({
          where: { id: payment.withholding_remittance_id, status: 'PAID' },
          data: { status: 'REGISTERED', paid_at: null, updated_by: userId },
        });
      }
      await this.refreshPaymentOperations(id, tx);
      if (sourceCompanyId) await this.intercompanyTreasury.reverseUsage(sourceCompanyId, 'payment', id, userId, undefined, true);
      return reversed;
    }, { timeout: 30_000, maxWait: 10_000 });
  }

  async reopenAsDraft(id: string, userId: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${id}::uuid FOR UPDATE`;
      const payment = await tx.payments.findFirst({
        where: { id, deleted_at: null },
        include: {
          documents: {
            where: { deleted_at: null },
            select: { document_id: true },
          },
          withholdings: {
            where: { deleted_at: null },
            select: { id: true, status: true, certificate_number: true, remittance_id: true },
          },
          tenders: {
            where: { deleted_at: null },
            select: { method: true },
          },
        },
      });
      if (!payment) throw new NotFoundException('Pago o cobro no encontrado');
      if (payment.source_document_id) {
        throw new BadRequestException('Este crédito se administra desde el saldo inicial de origen');
      }
      if (payment.status !== 'CANCELLED') {
        throw new BadRequestException('Solo se pueden recuperar como borrador pagos o cobros anulados');
      }
      if (!['PAYMENT', 'COLLECTION'].includes(payment.type)) {
        throw new BadRequestException('Esta acción solo está disponible para pagos y cobros');
      }
      const hasCheckInMixedPayment = payment.payment_method === 'MIXED'
        && (payment.tenders ?? []).some((tender: any) => tender.method === 'CHECK');
      if (!['CASH', 'BANK_TRANSFER', 'CHECK'].includes(payment.payment_method) && !hasCheckInMixedPayment) {
        throw new BadRequestException('Solo se pueden recuperar pagos o cobros en efectivo, transferencia o con cheques');
      }

      const withholdingIds = payment.withholdings.map((withholding) => withholding.id);
      const protectedWithholding = payment.withholdings.some((withholding) =>
        withholding.certificate_number
        || withholding.remittance_id
        || !['CALCULATED', 'CANCELLED'].includes(withholding.status),
      );
      const activeTaxApplications = withholdingIds.length
        ? await tx.withholding_tax_applications.count({
            where: { withholding_id: { in: withholdingIds }, status: 'APPLIED', reversed_at: null },
          })
        : 0;
      if (protectedWithholding || activeTaxApplications > 0) {
        throw new BadRequestException(
          'No se puede recuperar el pago porque tiene retenciones con certificado, remesa o imputación fiscal activa. Regularizá esa trazabilidad antes.',
        );
      }

      const documentIds = [...new Set<string>(payment.documents.map((document) => document.document_id))].sort();
      for (const documentId of documentIds) {
        await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${documentId}::uuid FOR UPDATE`;
      }

      // Al anular, los cheques se devuelven a cartera (o quedan cancelados si
      // el usuario eligió esa opción). Al recuperar el pago como borrador,
      // soltamos la reserva para que el cheque pueda volver a seleccionarse y
      // no quede bloqueado por el pago que todavía no se confirmó.
      const [paymentCheckLinks, checksReservedByPayment] = await Promise.all([
        tx.payment_checks.findMany({ where: { payment_id: id }, select: { check_id: true } }),
        tx.checks.findMany({ where: { payment_id: id, deleted_at: null }, select: { id: true } }),
      ]);
      const checkIds = [...new Set([
        ...paymentCheckLinks.map((link) => link.check_id),
        ...checksReservedByPayment.map((check) => check.id),
      ])].sort();
      for (const checkId of checkIds) {
        await tx.$queryRaw`SELECT id FROM tenant.checks WHERE id = ${checkId}::uuid FOR UPDATE`;
      }
      if (checkIds.length) {
        const checks = await tx.checks.findMany({
          where: { id: { in: checkIds }, deleted_at: null },
          select: {
            id: true,
            payment_id: true,
            status: true,
            check_number: true,
            is_own: true,
            payment: { select: { type: true, status: true, deleted_at: true } },
          },
        });
        if (checks.length !== checkIds.length) {
          throw new BadRequestException('No se puede recuperar el pago porque uno de sus cheques fue eliminado');
        }
        const unavailableCheck = checks.find((check) => {
          const checkMovementAllowsReopen = ['PENDING', 'CANCELLED'].includes(check.status)
            || (!check.is_own && check.status === 'CLEARED');
          const linkedPaymentIsActive = Boolean(check.payment && !check.payment.deleted_at
            && !['CANCELLED', 'REVERSED'].includes(check.payment.status));
          const conflictingSameTypeLink = check.payment_id != null
            && check.payment_id !== id
            && linkedPaymentIsActive
            && check.payment?.type === payment.type;
          return !checkMovementAllowsReopen || conflictingSameTypeLink;
        });
        if (unavailableCheck) {
          throw new BadRequestException(
            `No se puede recuperar el pago porque el cheque #${unavailableCheck.check_number} ya tuvo otro movimiento o está asociado a otro pago`,
          );
        }

        await tx.payment_checks.deleteMany({ where: { payment_id: id } });
        await tx.checks.updateMany({
          where: { id: { in: checkIds }, payment_id: id },
          data: { payment_id: null, updated_at: new Date(), updated_by: userId },
        });
      }

      const now = new Date();
      await tx.payments.update({
        where: { id },
        data: {
          status: 'DRAFT',
          confirmed_at: null,
          confirmed_by: null,
          payment_date: null,
          updated_at: now,
          updated_by: userId,
        },
      });
      await tx.withholdings.updateMany({
        where: { payment_id: id, deleted_at: null, status: 'CANCELLED' },
        data: { status: 'CALCULATED', updated_at: now, updated_by: userId },
      });

      for (const documentId of documentIds) {
        await this.rebuildDocumentPaidAmount(tx, documentId, userId);
      }
      await this.refreshPaymentOperations(id, tx);
    }, { timeout: 30_000 });
    return this.findOne(id);
  }

  // ═══════════════════════════════════════════
  // FIND ALL / ONE
  // ═══════════════════════════════════════════

  async findAll(filters?: {
    party_id?: string;
    type?: string;
    payment_method?: string;
    status?: string;
    account_id?: string;
    user_id?: string;
  }) {
    const where: Record<string, any> = { deleted_at: null };
    if (filters?.party_id) where.party_id = filters.party_id;
    if (filters?.type) where.type = filters.type;
    if (filters?.payment_method) where.payment_method = filters.payment_method;
    if (filters?.status) where.status = filters.status;
    if (filters?.account_id) where.account_id = filters.account_id;
    if (filters?.user_id) where.created_by = filters.user_id;

    const payments = await this.prisma.payments.findMany({
      where,
      orderBy: { number: 'desc' },
      include: {
        party: { select: { id: true, name: true } },
        source_document: {
          select: {
            id: true,
            number: true,
            date: true,
            total: true,
            currency_code: true,
            document_types: { select: { description: true, code: true } },
          },
        },
        account: { select: { id: true, code: true, name: true, account_type: true } },
        tenders: {
          where: { deleted_at: null },
          select: { bank_account_company_id: true, cash_box_company_id: true },
        },
        checks: {
          select: {
            id: true,
            check_number: true,
            bank_name: true,
            issuer_name: true,
            amount: true,
            currency_code: true,
            due_date: true,
            is_own: true,
            status: true,
          },
        },
        payment_allocations: {
          select: {
            amount_applied: true,
            check: {
              select: {
                id: true,
                check_number: true,
                bank_name: true,
                issuer_name: true,
                amount: true,
                currency_code: true,
                due_date: true,
                is_own: true,
                status: true,
              },
            },
          },
        },
        documents: {
          where: { deleted_at: null },
          select: {
            id: true,
            payment_id: true,
            document_id: true,
            amount_applied: true,
            document: {
              select: {
                id: true,
                number: true,
                date: true,
                total: true,
                currency_code: true,
                document_types: {
                  select: {
                    code: true,
                    description: true,
                    system_modules: { select: { code: true } },
                  },
                },
              },
            },
          },
        },
        withholdings: {
          where: { deleted_at: null },
          include: { jurisdiction: { select: { id: true, name: true } } },
        },
      },
    });

    const paymentIds = payments.map((payment) => payment.id);
    const partnerValeTypeFilter = filters?.type === 'PAYMENT'
      ? { in: ['RETIRO', 'REEMBOLSO', 'PRESTAMO'] }
      : filters?.type === 'COLLECTION'
        ? { in: ['APORTE'] }
        : { in: ['APORTE', 'RETIRO', 'REEMBOLSO', 'PRESTAMO'] };
    const includePartnerVales = (!filters?.type || ['PAYMENT', 'COLLECTION'].includes(filters.type))
      && (!filters?.status || ['PAID', 'CANCELLED'].includes(filters.status))
      && (!filters?.payment_method || ['CASH', 'BANK_TRANSFER'].includes(filters.payment_method));
    const partnerVales = !includePartnerVales
      ? []
      : await this.prisma.hr_vales.findMany({
          where: {
            party_type: 'PARTNER',
            ...(partnerValeTypeFilter ? { type: partnerValeTypeFilter } : {}),
            ...(filters?.party_id ? { party_id: filters.party_id } : {}),
            ...(filters?.user_id ? { created_by: filters.user_id } : {}),
            ...(filters?.status ? { status: filters.status } : { status: { in: ['PAID', 'CANCELLED'] } }),
            OR: [
              { status: 'PAID', deleted_at: null },
              { status: 'CANCELLED' },
            ],
          },
          orderBy: [{ date: 'desc' }, { created_at: 'desc' }],
          select: {
            id: true,
            number: true,
            party_id: true,
            type: true,
            amount: true,
            currency_code: true,
            exchange_rate: true,
            rate_type: true,
            converted_amount: true,
            status: true,
            description: true,
            date: true,
            created_by: true,
            party: { select: { id: true, name: true } },
          },
        });
    const valeIds = partnerVales.map((vale) => vale.id);
    let valeCashMovements: any[] = [];
    let valeBankMovements: any[] = [];
    if (valeIds.length) {
      [valeCashMovements, valeBankMovements] = await Promise.all([
          this.prisma.cash_box_movements.findMany({
            where: { reference_type: 'hr_vale', reference_id: { in: valeIds }, deleted_at: null },
            select: {
              reference_id: true,
              type: true,
              date: true,
              created_at: true,
              created_by: true,
              description: true,
              cash_box_id: true,
              cash_box: { select: { id: true, name: true, type: true, currency_code: true } },
            },
          }),
          this.prisma.bank_account_movements.findMany({
            where: { reference_type: 'hr_vale', reference_id: { in: valeIds }, deleted_at: null },
            select: {
              reference_id: true,
              type: true,
              date: true,
              created_at: true,
              created_by: true,
              description: true,
              bank_account_id: true,
              bank_account: { select: { id: true, name: true, bank_name: true, account_number: true, cbu: true, alias: true, currency_code: true } },
            },
          }),
      ]);
    }
    const cashMovementByVale = new Map(valeCashMovements.map((movement) => [movement.reference_id, movement]));
    const bankMovementByVale = new Map(valeBankMovements.map((movement) => [movement.reference_id, movement]));
    const partnerValePayments = partnerVales.flatMap((vale) => {
      const cashMovement = cashMovementByVale.get(vale.id);
      const bankMovement = bankMovementByVale.get(vale.id);
      const movement = cashMovement ?? bankMovement;
      if (!movement) return [];
      if (filters?.payment_method === 'CASH' && !cashMovement) return [];
      if (filters?.payment_method && filters.payment_method !== 'CASH' && filters.payment_method !== 'BANK_TRANSFER') return [];
      if (filters?.payment_method === 'BANK_TRANSFER' && !bankMovement) return [];
      return [{
        id: vale.id,
        number: vale.number,
        type: movement.type,
        date: movement.date,
        party_id: vale.party_id,
        party_type: 'PARTNER',
        party: vale.party,
        payment_method: cashMovement ? 'CASH' : 'BANK_TRANSFER',
        amount: vale.amount,
        currency_code: vale.currency_code,
        exchange_rate: vale.exchange_rate,
        rate_type: vale.rate_type,
        converted_amount: vale.converted_amount,
        description: movement.description ?? `Vale #${vale.number} · ${vale.type}`,
        reference: `Vale #${vale.number}`,
        cash_box_id: cashMovement?.cash_box_id ?? null,
        cash_box: cashMovement?.cash_box ?? null,
        bank_account_id: bankMovement?.bank_account_id ?? null,
        bank_account: bankMovement?.bank_account ?? null,
        status: vale.status === 'CANCELLED' ? 'CANCELLED' : 'PAID',
        payment_mode: 'NORMAL',
        created_at: movement.created_at,
        created_by: movement.created_by ?? vale.created_by,
        source_kind: 'PARTNER_VALE' as const,
        source_id: vale.id,
        source_description: vale.description,
        documents: [],
        obligations: [],
      }];
    });
    const creatorIds = [...new Set(payments.map((p) => p.created_by).filter(Boolean))] as string[];
    const intercompanyCompanyIds = [...new Set(payments.flatMap((payment) => [
      payment.bank_account_company_id,
      payment.cash_box_company_id,
      ...payment.tenders.flatMap((tender) => [tender.bank_account_company_id, tender.cash_box_company_id]),
    ]).filter((id): id is string => Boolean(id)))];
    const [users, obligations, intercompanyCompanies] = await Promise.all([
      creatorIds.length
        ? this.db.getDefaultClient().users.findMany({
            where: { id: { in: creatorIds } },
            select: { id: true, name: true, email: true },
          })
        : Promise.resolve([]),
      paymentIds.length
        ? this.prisma.treasury_obligations.findMany({
            where: { payment_id: { in: paymentIds }, deleted_at: null },
            orderBy: [{ due_date: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              payment_id: true,
              period_key: true,
              description: true,
              amount: true,
              estimated_amount: true,
              currency_code: true,
              due_date: true,
              reference: true,
            },
          })
        : Promise.resolve([]),
      intercompanyCompanyIds.length
        ? this.db.getDefaultClient().companies.findMany({
            where: { id: { in: intercompanyCompanyIds } },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
    ]);
    const userMap = Object.fromEntries(users.map((user) => [user.id, { name: user.name, email: user.email }]));
    const intercompanyCompanyMap = new Map(intercompanyCompanies.map((company) => [company.id, company]));
    const obligationsByPayment = new Map<string, typeof obligations>();
    for (const obligation of obligations) {
      if (!obligation.payment_id) continue;
      const existing = obligationsByPayment.get(obligation.payment_id) ?? [];
      existing.push(obligation);
      obligationsByPayment.set(obligation.payment_id, existing);
    }

    const paymentRows = payments.map((p) => ({
      ...p,
      creator: p.created_by ? (userMap[p.created_by] ?? null) : null,
      intercompany_companies: [...new Set([
        p.bank_account_company_id,
        p.cash_box_company_id,
        ...p.tenders.flatMap((tender) => [tender.bank_account_company_id, tender.cash_box_company_id]),
      ].filter((id): id is string => Boolean(id)))].flatMap((id) => {
        const company = intercompanyCompanyMap.get(id);
        return company ? [company] : [];
      }),
      obligations: obligationsByPayment.get(p.id) ?? [],
    }));
    return [...paymentRows, ...partnerValePayments]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  async findByDocument(documentId: string, userId?: string) {
    const payments = await this.prisma.payments.findMany({
      where: {
        deleted_at: null,
        status: { not: 'DRAFT' },
        ...(userId ? { created_by: userId } : {}),
        documents: { some: { document_id: documentId, deleted_at: null } },
      },
      orderBy: [{ date: 'desc' }, { number: 'desc' }],
      take: 50,
      select: {
        id: true,
        number: true,
        type: true,
        date: true,
        payment_method: true,
        amount: true,
        currency_code: true,
        status: true,
        description: true,
        reference: true,
        documents: {
          where: { document_id: documentId, deleted_at: null },
          select: { amount_applied: true },
        },
      },
    });

    return payments.map(({ documents, ...payment }) => ({
      ...payment,
      amount_applied: documents[0]?.amount_applied ?? 0,
    }));
  }

  async findOne(id: string) {
    const payment = await this.prisma.payments.findFirst({
      where: { id, deleted_at: null },
      include: {
        creditor_loan_payment: { include: { loan: { select: { id: true, name: true, party: { select: { id: true, name: true } } } } } },
        party: { select: { id: true, name: true } },
        source_document: {
          select: {
            id: true,
            number: true,
            date: true,
            total: true,
            currency_code: true,
            document_types: { select: { description: true, code: true } },
          },
        },
        bank_account: {
          select: {
            id: true,
            name: true,
            bank_name: true,
            account_number: true,
            cbu: true,
            alias: true,
            currency_code: true,
          },
        },
        cash_box: { select: { id: true, name: true, type: true, currency_code: true } },
        account: { select: { id: true, code: true, name: true, account_type: true } },
        payment_allocations: {
          include: {
            check: {
              select: {
                id: true,
                check_number: true,
                bank_name: true,
                issuer_name: true,
                amount: true,
                currency_code: true,
                due_date: true,
                is_own: true,
                status: true,
                deleted_at: true,
              },
            },
          },
        },
        checks: {
          select: {
            id: true,
            check_number: true,
            bank_name: true,
            issuer_name: true,
            amount: true,
            currency_code: true,
            due_date: true,
            is_own: true,
            status: true,
            deleted_at: true,
          },
        },
        tenders: {
          where: { deleted_at: null },
          orderBy: { created_at: 'asc' },
          include: {
            cash_box: { select: { id: true, name: true, type: true, currency_code: true } },
            bank_account: {
              select: { id: true, name: true, bank_name: true, account_number: true, currency_code: true },
            },
          },
        },
        bank_charges: { where: { deleted_at: null }, orderBy: { created_at: 'asc' } },
        documents: {
          where: { deleted_at: null },
          include: {
            document: {
              select: {
                id: true,
                number: true,
                total: true,
                paid_amount: true,
                party_id: true,
                date: true,
                currency_code: true,
                exchange_rate: true,
                rate_type: true,
                ref: true,
                business_parties: { select: { id: true, name: true } },
                document_types: {
                  select: {
                    id: true,
                    code: true,
                    description: true,
                    category: true,
                    system_modules: { select: { code: true } },
                  },
                },
              },
            },
          },
        },
        withholdings: {
          where: { deleted_at: null },
          include: {
            jurisdiction: { select: { id: true, name: true } },
            allocations: {
              include: { document: { select: { id: true, number: true } } },
            },
          },
        },
        credit_card_transactions: {
          where: { deleted_at: null },
          include: {
            credit_card: true,
            installments: { where: { deleted_at: null }, orderBy: { installment_number: 'asc' } },
          },
        },
      },
    });
    if (!payment) throw new NotFoundException('Pago no encontrado');
    const obligations = await this.prisma.treasury_obligations.findMany({
      where: { payment_id: id, deleted_at: null },
      orderBy: { due_date: 'asc' },
    });
    const creditorParty = payment.creditor_loan_payment?.loan?.party;
    return {
      ...payment,
      ...(payment.party || !creditorParty ? {} : { party: creditorParty }),
      obligations,
    };
  }

  // ═══════════════════════════════════════════
  // UPDATE (only DRAFT)
  // ═══════════════════════════════════════════

  async update(id: string, dto: UpdatePaymentDto, userId: string) {
    const payment = await this.findOne(id);
    if (payment.creditor_loan_payment) throw new BadRequestException('Este movimiento se generó desde Acreedores. Eliminá el borrador y creá otro desde el préstamo para cambiar su aplicación');
    if (payment.status !== 'DRAFT') {
      throw new BadRequestException('Solo se pueden editar pagos en borrador');
    }
    if (dto.installments_total != null && (!Number.isInteger(dto.installments_total) || dto.installments_total < 1 || dto.installments_total > 48)) {
      throw new BadRequestException('La cantidad de cuotas debe ser un número entero entre 1 y 48');
    }
    if (dto.withholdings?.length && !(dto.party_id ?? payment.party_id)) {
      throw new BadRequestException('party_id es requerido cuando se registran retenciones');
    }
    if (dto.obligations?.length && payment.type !== 'PAYMENT') {
      throw new BadRequestException('Los servicios e impuestos pendientes solo pueden asociarse a un pago');
    }

    const effectiveCurrency = dto.currency_code ?? payment.currency_code;
    const effectiveDocumentIds = dto.documents !== undefined
      ? dto.documents.map((document) => document.document_id)
      : (payment.documents ?? []).map((document: any) => document.document_id);
    const paymentRate = await this.resolvePaymentExchangeRate(
      effectiveCurrency,
      effectiveDocumentIds,
      dto.date ?? payment.date,
      dto.exchange_rate === null && payment.payment_mode === 'ADVANCE'
        ? null
        : dto.exchange_rate ?? (payment.exchange_rate == null ? null : Number(payment.exchange_rate)),
      dto.rate_type ?? payment.rate_type,
    );

    const effectiveMethod = dto.payment_method ?? payment.payment_method;
    const effectiveTenders = dto.tenders ?? payment.tenders ?? [];
    const effectiveBankCompanyId = dto.bank_account_company_id !== undefined
      ? dto.bank_account_company_id
      : payment.bank_account_company_id;
    if (dto.bank_charges?.length && (effectiveMethod !== 'BANK_TRANSFER' || effectiveBankCompanyId)) {
      throw new BadRequestException('Los gastos bancarios detallados solo aplican a pagos o cobros por transferencia bancaria');
    }
    if (effectiveMethod === 'MIXED') {
      if (payment.withholding_remittance_id) {
        throw new BadRequestException('Un VEP debe registrarse como un pago bancario independiente');
      }
    }
    const currentCheckIds = (payment.payment_allocations ?? []).map((allocation: any) => allocation.check_id);
    const effectiveCheckIds = dto.checks
      ? dto.checks.map((check) => check.check_id)
      : dto.check_ids ?? currentCheckIds;
    if (effectiveMethod === 'MIXED') {
      this.validateMixedTenders(effectiveTenders, Number(dto.amount ?? payment.amount), effectiveCheckIds.length > 0);
      for (const tender of effectiveTenders as any[]) {
        if ((tender.cash_box_company_id && !tender.cash_box_external_id) || (tender.bank_account_company_id && !tender.bank_account_external_id)
          || (tender.cash_box_external_id && !tender.cash_box_company_id) || (tender.bank_account_external_id && !tender.bank_account_company_id)) {
          throw new BadRequestException('El fondo compartido requiere empresa titular e identificador del fondo');
        }
        if ((tender.cash_box_company_id || tender.cash_box_external_id) && tender.cash_box_id) throw new BadRequestException('El efectivo no puede asociarse a una caja local y una compartida al mismo tiempo');
        if ((tender.bank_account_company_id || tender.bank_account_external_id) && tender.bank_account_id) throw new BadRequestException('La transferencia no puede asociarse a una cuenta local y una compartida al mismo tiempo');
        const use = payment.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT';
        if (tender.method === 'CASH' && tender.cash_box_company_id && tender.cash_box_external_id) await this.intercompanyTreasury.validateUse(tender.cash_box_company_id, 'CASH_BOX', tender.cash_box_external_id, use);
        if (tender.method === 'BANK_TRANSFER' && tender.bank_account_company_id && tender.bank_account_external_id) await this.intercompanyTreasury.validateUse(tender.bank_account_company_id, 'BANK_ACCOUNT', tender.bank_account_external_id, use);
      }
      for (const tender of effectiveTenders as any[]) {
        if (tender.method === 'CASH' && tender.cash_box_company_id && tender.cash_box_external_id) {
          await this.intercompanyTreasury.validateUse(tender.cash_box_company_id, 'CASH_BOX', tender.cash_box_external_id, payment.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT');
        }
        if (tender.method === 'BANK_TRANSFER' && tender.bank_account_company_id && tender.bank_account_external_id) {
          await this.intercompanyTreasury.validateUse(tender.bank_account_company_id, 'BANK_ACCOUNT', tender.bank_account_external_id, payment.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT');
        }
      }
      const checkTender = effectiveTenders.find((tender: any) => tender.method === 'CHECK');
      if (checkTender && dto.checks) {
        const requestedCheckAmount = dto.checks.reduce((sum, check) => sum + Number(check.amount_applied), 0);
        if (Math.abs(Math.round(requestedCheckAmount * 100) / 100 - Math.round(Number(checkTender.amount) * 100) / 100) > 0.01) {
          throw new BadRequestException('El importe del medio cheque debe coincidir con los cheques seleccionados');
        }
      }
    } else {
      if (dto.tenders?.length) throw new BadRequestException('Los medios detallados solo se usan en pagos mixtos');
      const checkCount = effectiveMethod === 'CHECK' ? effectiveCheckIds.length : 0;
      const cashCompanyId = dto.cash_box_company_id !== undefined ? dto.cash_box_company_id : payment.cash_box_company_id;
      const cashExternalId = dto.cash_box_external_id !== undefined ? dto.cash_box_external_id : payment.cash_box_external_id;
      const bankCompanyId = dto.bank_account_company_id !== undefined ? dto.bank_account_company_id : payment.bank_account_company_id;
      const bankExternalId = dto.bank_account_external_id !== undefined ? dto.bank_account_external_id : payment.bank_account_external_id;
      this.validateFundInstrumentSelection(effectiveMethod, {
        cashBoxId: dto.cash_box_id !== undefined ? dto.cash_box_id : payment.cash_box_id,
        cashBoxCompanyId: cashCompanyId,
        cashBoxExternalId: cashExternalId,
        bankAccountId: dto.bank_account_id !== undefined ? dto.bank_account_id : payment.bank_account_id,
        bankAccountCompanyId: bankCompanyId,
        bankAccountExternalId: bankExternalId,
      });
      if ((cashCompanyId && !cashExternalId) || (bankCompanyId && !bankExternalId) || (cashExternalId && !cashCompanyId) || (bankExternalId && !bankCompanyId)) {
        throw new BadRequestException('El fondo compartido requiere empresa titular e identificador del fondo');
      }
      if ((cashCompanyId || cashExternalId) && (dto.cash_box_id ?? payment.cash_box_id)) throw new BadRequestException('El pago no puede asociarse a una caja local y una compartida al mismo tiempo');
      if ((bankCompanyId || bankExternalId) && (dto.bank_account_id ?? payment.bank_account_id)) throw new BadRequestException('El pago no puede asociarse a una cuenta local y una compartida al mismo tiempo');
      if (cashCompanyId && cashExternalId) await this.intercompanyTreasury.validateUse(cashCompanyId, 'CASH_BOX', cashExternalId, payment.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT');
      if (bankCompanyId && bankExternalId) await this.intercompanyTreasury.validateUse(bankCompanyId, 'BANK_ACCOUNT', bankExternalId, payment.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT');
      this.validatePaymentInstrument(effectiveMethod, {
        cashBoxId: cashCompanyId && cashExternalId ? 'INTERCOMPANY' : dto.cash_box_id ?? payment.cash_box_id,
        bankAccountId: bankCompanyId && bankExternalId ? 'INTERCOMPANY' : dto.bank_account_id ?? payment.bank_account_id,
        hasChecks: checkCount > 0,
        creditCardId: dto.credit_card_id ?? payment.credit_card_transactions?.[0]?.credit_card_id,
      });
    }

    const data: Record<string, any> = {
      updated_at: new Date(),
      updated_by: userId,
    };

    if (dto.date) data.date = parseLocalDateTime(dto.date);
    if (dto.party_id) data.party_id = dto.party_id;
    if (dto.party_type) data.party_type = dto.party_type;
    if (dto.payment_method) data.payment_method = dto.payment_method;
    if (dto.amount !== undefined) data.amount = dto.amount;
    if (dto.currency_code) data.currency_code = dto.currency_code;
    if (dto.exchange_rate !== undefined || paymentRate.required) data.exchange_rate = paymentRate.exchangeRate;
    if (dto.rate_type !== undefined || paymentRate.required) data.rate_type = paymentRate.rateType;
    if (dto.converted_amount !== undefined) data.converted_amount = dto.converted_amount;
    if (dto.exchange_note) data.exchange_note = dto.exchange_note;
    if (dto.description) data.description = dto.description;
    if (dto.reference) data.reference = dto.reference;
    if (effectiveMethod === 'MIXED') {
      data.bank_account_id = null;
      data.cash_box_id = null;
      data.bank_account_company_id = null;
      data.bank_account_external_id = null;
      data.cash_box_company_id = null;
      data.cash_box_external_id = null;
      data.amount = dto.amount ?? payment.amount;
    } else {
      if (dto.bank_account_id !== undefined || dto.bank_account_company_id !== undefined) {
        data.bank_account_id = dto.bank_account_company_id ? null : dto.bank_account_id || null;
      }
      if (dto.bank_account_company_id !== undefined) data.bank_account_company_id = dto.bank_account_company_id || null;
      if (dto.bank_account_external_id !== undefined) data.bank_account_external_id = dto.bank_account_external_id || null;
      if (dto.cash_box_id !== undefined || dto.cash_box_company_id !== undefined) {
        data.cash_box_id = dto.cash_box_company_id ? null : dto.cash_box_id || null;
      }
      if (dto.cash_box_company_id !== undefined) data.cash_box_company_id = dto.cash_box_company_id || null;
      if (dto.cash_box_external_id !== undefined) data.cash_box_external_id = dto.cash_box_external_id || null;
    }
    if (dto.account_id !== undefined) data.account_id = dto.account_id || null;
    if (dto.payment_mode) data.payment_mode = dto.payment_mode;

    const updated = await this.prisma.$transaction(async (tx) => {
      const paymentUpdate = await tx.payments.update({
        where: { id },
        data,
      });

      if (dto.tenders !== undefined) {
        await tx.payment_tenders.deleteMany({ where: { payment_id: id } });
        if (dto.tenders.length) {
          await tx.payment_tenders.createMany({
            data: dto.tenders.map((tender) => ({
              payment_id: id,
              method: tender.method as any,
              amount: tender.amount,
              cash_box_id: tender.cash_box_company_id ? null : tender.cash_box_id ?? null,
              bank_account_id: tender.bank_account_company_id ? null : tender.bank_account_id ?? null,
              cash_box_company_id: tender.cash_box_company_id ?? null,
              cash_box_external_id: tender.cash_box_external_id ?? null,
              bank_account_company_id: tender.bank_account_company_id ?? null,
              bank_account_external_id: tender.bank_account_external_id ?? null,
              created_by: userId,
            })),
          });
        }
      }

      if (dto.checks !== undefined || dto.check_ids !== undefined) {
        const requestedChecks = dto.checks ?? (dto.check_ids ?? []).map((check_id) => ({ check_id, amount_applied: 0 }));
        const requestedIds = new Set(requestedChecks.map((check) => check.check_id));
        if (requestedIds.size !== requestedChecks.length) {
          throw new BadRequestException('No se puede seleccionar el mismo cheque más de una vez');
        }
        const existingAllocations = await tx.payment_checks.findMany({
          where: { payment_id: id },
          include: { check: { select: { amount: true, available_amount: true, status: true } } },
        });

        for (const allocation of existingAllocations) {
          if (requestedIds.has(allocation.check_id)) continue;
          await tx.checks.updateMany({
            where: { id: allocation.check_id, payment_id: id },
            data: {
              payment_id: null,
              ...(allocation.check.status === 'CLEARED'
                ? {}
                : { status: 'PENDING', available_amount: allocation.amount_applied }),
              updated_at: new Date(),
              updated_by: userId,
            },
          });
          await tx.payment_checks.delete({
            where: { payment_id_check_id: { payment_id: id, check_id: allocation.check_id } },
          });
        }

        for (const requested of requestedChecks) {
          await tx.$queryRaw`SELECT id FROM tenant.checks WHERE id = ${requested.check_id}::uuid FOR UPDATE`;
          const check = await tx.checks.findFirst({
            where: { id: requested.check_id, deleted_at: null },
          });
          if (!check) throw new NotFoundException(`Cheque ${requested.check_id} no encontrado`);
          if (payment.type === 'COLLECTION' && check.is_own) {
            throw new BadRequestException(`El cheque propio #${check.check_number} no puede asociarse a un cobro`);
          }
          if (!['PENDING', 'CONFIRMED', 'CLEARED'].includes(check.status)
            || (check.is_own && check.status === 'CLEARED')) {
            throw new BadRequestException(`El estado del cheque #${check.check_number} no permite asociarlo a un movimiento`);
          }
          const activeSameType = await tx.payment_checks.findFirst({
            where: {
              check_id: check.id,
              payment_id: { not: id },
              payment: {
                type: payment.type,
                deleted_at: null,
                status: { notIn: ['CANCELLED', 'REVERSED'] },
              },
            },
            select: { payment_id: true },
          });
          if (activeSameType) {
            const label = payment.type === 'COLLECTION' ? 'cobro' : 'pago';
            throw new BadRequestException(`El cheque #${check.check_number} ya está asociado a otro ${label} activo`);
          }
          let previousLinkWasInactive = false;
          let preservePaymentLink = false;
          if (check.payment_id && check.payment_id !== id) {
            await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${check.payment_id}::uuid FOR UPDATE`;
            const previousPayment = await tx.payments.findUnique({
              where: { id: check.payment_id },
              select: { id: true, status: true, deleted_at: true },
            });
            const previousPaymentIsInactive = !previousPayment
              || Boolean(previousPayment.deleted_at)
              || ['CANCELLED', 'REVERSED'].includes(previousPayment.status);
            if (!previousPaymentIsInactive && previousPayment?.type === payment.type) {
              const label = payment.type === 'COLLECTION' ? 'cobro' : 'pago';
              throw new BadRequestException(`El cheque #${check.check_number} ya está asociado a otro ${label} activo`);
            }
            previousLinkWasInactive = previousPaymentIsInactive;
            preservePaymentLink = !previousPaymentIsInactive && previousPayment?.type !== payment.type;
          }
          const available = check.available_amount != null ? Number(check.available_amount) : Number(check.amount);
          const isClearedThirdPartyCheck = !check.is_own && check.status === 'CLEARED';
          if (!isClearedThirdPartyCheck && requested.amount_applied > 0 && requested.amount_applied > available + 0.01) {
            throw new BadRequestException(`El cheque #${check.check_number} no tiene saldo suficiente`);
          }
          const amountApplied = isClearedThirdPartyCheck ? Number(check.amount) : available;
          if (!preservePaymentLink) {
            await tx.checks.update({
              where: { id: check.id },
              data: {
                payment_id: id,
                ...(previousLinkWasInactive && check.status === 'CONFIRMED'
                  ? { status: 'PENDING', confirmed_by: null, confirmed_at: null }
                  : {}),
                updated_at: new Date(),
                updated_by: userId,
              },
            });
          }
          await tx.payment_checks.upsert({
            where: { payment_id_check_id: { payment_id: id, check_id: check.id } },
            update: { amount_applied: amountApplied },
            create: { payment_id: id, check_id: check.id, amount_applied: amountApplied, created_by: userId },
          });
        }
      }

      if (dto.documents !== undefined) {
        const requestedByDocument = new Map(
          dto.documents.map((document) => [document.document_id, document.amount_applied] as [string, number]),
        );
        const requestedIds = [...requestedByDocument.keys()];
        const now = new Date();

        await tx.payment_documents.updateMany({
          where: {
            payment_id: id,
            deleted_at: null,
            ...(requestedIds.length ? { document_id: { notIn: requestedIds } } : {}),
          },
          data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
        });

        for (const [documentId, amountApplied] of requestedByDocument) {
          await tx.payment_documents.upsert({
            where: { payment_id_document_id: { payment_id: id, document_id: documentId } },
            update: {
              amount_applied: amountApplied,
              deleted_at: null,
              deleted_by: null,
              updated_at: now,
              updated_by: userId,
            },
            create: {
              payment_id: id,
              document_id: documentId,
              amount_applied: amountApplied,
              created_by: userId,
            },
          });
        }
      }

      if (dto.withholdings !== undefined) {
        const now = new Date();
        await tx.withholdings.updateMany({
          where: { payment_id: id, deleted_at: null },
          data: { status: 'CANCELLED', deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
        });

        const partyId = dto.party_id ?? payment.party_id;
        for (const withholding of dto.withholdings) {
          await tx.withholdings.create({
            data: {
              company_id: this.getCompanyId() ?? payment.id,
              business_party_id: partyId!,
              direction: payment.type === 'PAYMENT' || payment.type === 'EXPENSE' ? 'PRACTICADA' : 'SUFRIDA',
              payment_id: payment.id,
              tax_type: withholding.tax_type,
              jurisdiction_id: withholding.jurisdiction_id ?? null,
              withholding_concept_id: withholding.withholding_concept_id ?? null,
              tax_rule_id: withholding.tax_rule_id ?? null,
              base_amount: withholding.base_amount,
              rate: withholding.rate ?? null,
              withheld_amount: withholding.withheld_amount,
              automatic_amount: withholding.withheld_amount,
              currency_code: dto.currency_code ?? payment.currency_code,
              exchange_rate: dto.exchange_rate ?? payment.exchange_rate,
              certificate_number: withholding.certificate_number ?? null,
              certificate_date: withholding.certificate_date ? new Date(withholding.certificate_date) : null,
              status: 'CALCULATED',
              date: dto.date ? parseLocalDateTime(dto.date) : payment.date,
              observations: withholding.observations ?? null,
              created_by: userId,
              ...(withholding.allocations?.length
                ? {
                    allocations: {
                      create: withholding.allocations.map((allocation) => ({
                        document_id: allocation.document_id,
                        allocated_amount: allocation.allocated_amount,
                        created_by: userId,
                      })),
                    },
                  }
                : {}),
            },
          });
        }
      }

      const shouldSyncBankCharges = dto.bank_charges !== undefined
        || (payment.payment_method === 'BANK_TRANSFER' && effectiveMethod !== 'BANK_TRANSFER')
        || (effectiveMethod === 'BANK_TRANSFER' && Boolean(effectiveBankCompanyId));
      if (shouldSyncBankCharges) {
        const existingCharges = await tx.payment_bank_charges.findMany({
          where: { payment_id: id, deleted_at: null },
          select: { id: true, bank_account_movement_id: true },
        });
        if (existingCharges.some((charge: any) => charge.bank_account_movement_id)) {
          throw new BadRequestException('No se pueden editar gastos bancarios que ya generaron movimientos');
        }

        const now = new Date();
        await tx.payment_bank_charges.updateMany({
          where: { payment_id: id, deleted_at: null },
          data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
        });

        for (const charge of dto.bank_charges ?? []) {
          const concept = await tx.bank_concepts.findFirst({
            where: { id: charge.bank_concept_id, deleted_at: null },
          });
          if (!concept) throw new NotFoundException('Concepto bancario no encontrado');
          if (!concept.is_active) throw new BadRequestException('El concepto bancario está inactivo');
          if (!concept.available_payments) {
            throw new BadRequestException(`El concepto "${concept.name}" no está disponible para pagos`);
          }
          const computed = this.bankMovements.prepareCharge(concept, {
            baseAmount: charge.base_amount,
            percentage: charge.percentage,
            taxAmount: charge.tax_amount,
            totalAmount: charge.total_amount,
            nature: (charge.nature as any) ?? null,
          });
          await tx.payment_bank_charges.create({
            data: {
              payment_id: id,
              bank_concept_id: concept.id,
              concept_code_snapshot: concept.code,
              concept_name_snapshot: concept.name,
              nature: computed.nature,
              base_amount: computed.baseAmount,
              percentage_applied: computed.percentage,
              tax_amount: computed.taxAmount,
              total_amount: computed.totalAmount,
              affects_balance: concept.affects_balance,
              jurisdiction: charge.retention?.jurisdiction ?? null,
              tax_code: charge.retention?.tax_code ?? null,
              certificate_number: charge.retention?.certificate_number ?? null,
              period: charge.retention?.period ?? null,
              reference: charge.reference ?? null,
              created_by: userId,
            },
          });
        }
      }

      return paymentUpdate;
    });
    if (dto.obligations !== undefined) {
      await this.syncTreasuryObligations(
        id,
        dto.obligations,
        dto.party_id ?? payment.party_id ?? undefined,
        dto.currency_code ?? payment.currency_code,
        userId,
      );
    }
    const existingCardTransaction = payment.credit_card_transactions?.[0];
    if (effectiveMethod === 'CREDIT_CARD') {
      const transaction = existingCardTransaction;
      const cardId = dto.credit_card_id ?? transaction?.credit_card_id;
      if (!cardId) throw new BadRequestException('Seleccioná una tarjeta corporativa o canal de cobro');
      const card = await this.prisma.credit_cards.findFirst({ where: { id: cardId, active: true, deleted_at: null } });
      if (!card) throw new BadRequestException('La tarjeta o canal de cobro no está disponible');
      const expectedType = payment.type === 'COLLECTION' ? 'CUSTOMER' : 'COMPANY';
      if (card.type !== expectedType)
        throw new BadRequestException('La tarjeta seleccionada no corresponde al tipo de operación');
      const amount = Number(dto.amount ?? payment.amount);
      const installments = Math.max(1, dto.installments_total ?? transaction?.installments_total ?? 1);
      const commissionRate = payment.type === 'COLLECTION' ? Number(card.commission_rate ?? 0) : 0;
      const txData: any = {
        credit_card_id: cardId,
        date: dto.date ? parseLocalDateTime(dto.date) : payment.date,
        amount,
        currency_code: dto.currency_code ?? payment.currency_code,
        installments_total: installments,
        installment_amount: Number((amount / installments).toFixed(2)),
        authorization: dto.card_authorization ?? transaction?.authorization,
        description: dto.description ?? payment.description ?? transaction?.description,
        commission_rate: commissionRate || null,
        commission_amount: commissionRate ? Number(((amount * commissionRate) / 100).toFixed(2)) : null,
        net_amount: payment.type === 'COLLECTION' ? Number((amount * (1 - commissionRate / 100)).toFixed(2)) : amount,
        net_currency_code: dto.currency_code ?? payment.currency_code,
        expected_clearing_date: dto.expected_clearing_date
          ? parseLocalDateTime(dto.expected_clearing_date)
          : transaction?.expected_clearing_date,
        clearing_status: 'PENDING',
        actual_clearing_date: null,
        updated_at: new Date(),
        updated_by: userId,
      };
      if (transaction) {
        await this.prisma.credit_card_transactions.update({ where: { id: transaction.id }, data: txData });
      } else {
        await this.prisma.credit_card_transactions.create({
          data: {
            ...txData,
            payment_id: id,
            type: payment.type === 'COLLECTION' ? 'COLLECTION' : 'PURCHASE',
            exchange_rate: dto.exchange_rate ?? payment.exchange_rate,
            rate_type: dto.rate_type ?? payment.rate_type,
            converted_amount: dto.converted_amount ?? payment.converted_amount,
            net_currency_code: dto.currency_code ?? payment.currency_code,
            created_by: userId,
          },
        });
      }
    } else if (existingCardTransaction) {
      const now = new Date();
      await this.prisma.credit_card_installments.updateMany({
        where: { transaction_id: existingCardTransaction.id, deleted_at: null, status: 'PENDING' },
        data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
      });
      await this.prisma.credit_card_transactions.update({
        where: { id: existingCardTransaction.id },
        data: { clearing_status: 'FAILED', updated_at: now, updated_by: userId },
      });
    }
    return this.findOne(updated.id);
  }

  async updateFinalizedFinancialDetails(
    id: string,
    dto: import('./dto/update-payment-financial-details.dto').UpdatePaymentFinancialDetailsDto,
    userId: string,
  ) {
    const payment = await this.findOne(id);
    if (payment.creditor_loan_payment) throw new BadRequestException('Los importes de un préstamo se corrigen anulando el movimiento y registrándolo nuevamente desde Acreedores');
    if (!['CONFIRMED', 'PAID'].includes(payment.status)) {
      throw new BadRequestException('Las retenciones y la cuenta contable solo se pueden ajustar en pagos confirmados o pagados');
    }
    if (dto.rate_only) {
      if (dto.account_id !== undefined || dto.party_id !== undefined || dto.withholdings !== undefined) {
        throw new BadRequestException('La corrección de cotización no permite modificar cuenta, tercero ni retenciones');
      }

      const now = new Date();
      const { code: baseCurrencyCode } = await this.conversionService.getBaseCurrency();
      const baseCurrency = baseCurrencyCode.toUpperCase();
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${id}::uuid FOR UPDATE`;
        const payment = await tx.payments.findUnique({ where: { id } });
        if (!payment || payment.deleted_at || !['CONFIRMED', 'PAID'].includes(payment.status)) {
          throw new BadRequestException('Solo se puede corregir la cotización de un movimiento confirmado o pagado');
        }
        const isAdvance = payment.payment_mode === 'ADVANCE';
        if (!['ARS', 'USD'].includes(payment.currency_code.toUpperCase()) || (isAdvance && payment.source_document_id)) {
          throw new BadRequestException('La corrección de cotización está disponible para pagos y anticipos en ARS o USD con fondos registrados');
        }
        if (isAdvance && dto.exchange_rate == null) {
          throw new BadRequestException('Ingresá la cotización que corresponde al anticipo');
        }
        if (isAdvance && payment.party_id) {
          await tx.$queryRaw`SELECT id FROM tenant.current_accounts WHERE party_id = ${payment.party_id}::uuid AND deleted_at IS NULL FOR UPDATE`;
        }
        const documents = await tx.payment_documents.findMany({
          where: { payment_id: id, deleted_at: null },
          select: { document_id: true, amount_applied: true, document: { select: { currency_code: true } } },
        });
        if (!isAdvance && !documents.some(link => link.document?.currency_code?.toUpperCase() === 'USD')) {
          throw new BadRequestException('La corrección de cotización solo aplica a pagos asociados a comprobantes en USD');
        }
        const paymentRate = await this.resolvePaymentExchangeRate(
          payment.currency_code,
          documents.map(document => document.document_id),
          payment.date,
          dto.exchange_rate !== undefined ? dto.exchange_rate : payment.exchange_rate == null ? null : Number(payment.exchange_rate),
          dto.rate_type !== undefined ? dto.rate_type : payment.rate_type,
          tx,
          baseCurrencyCode,
        );
        if (!isAdvance && !paymentRate.required) {
          throw new BadRequestException('El pago no requiere una cotización para convertir los importes');
        }

        const nextConvertedPaymentAmount = payment.currency_code?.toUpperCase() === baseCurrency
          ? payment.converted_amount
          : Number((Number(payment.amount) * Number(paymentRate.exchangeRate)).toFixed(2));
        const rateData = {
          exchange_rate: paymentRate.exchangeRate,
          rate_type: paymentRate.rateType as any,
          updated_at: now,
          updated_by: userId,
        };
        await tx.payments.update({ where: { id }, data: { ...rateData, converted_amount: nextConvertedPaymentAmount } });
        await tx.current_account_entries.updateMany({ where: { payment_id: id, deleted_at: null }, data: rateData });
        const cashMovements = await tx.cash_box_movements.findMany({ where: { payment_id: id, deleted_at: null }, select: { id: true, amount: true, currency_code: true } });
        for (const movement of cashMovements) {
          await tx.cash_box_movements.update({ where: { id: movement.id }, data: {
            ...rateData,
            ...(movement.currency_code?.toUpperCase() === baseCurrency
              ? {}
              : { converted_amount: Number((Number(movement.amount) * Number(paymentRate.exchangeRate)).toFixed(2)) }),
          } });
        }
        const bankMovements = await tx.bank_account_movements.findMany({ where: { payment_id: id, deleted_at: null }, select: { id: true, amount: true, currency_code: true } });
        for (const movement of bankMovements) {
          await tx.bank_account_movements.update({ where: { id: movement.id }, data: {
            ...rateData,
            ...(movement.currency_code?.toUpperCase() === baseCurrency
              ? {}
              : { converted_amount: Number((Number(movement.amount) * Number(paymentRate.exchangeRate)).toFixed(2)) }),
          } });
        }
        const cardTransaction = await tx.credit_card_transactions.findFirst({
          where: { payment_id: id, deleted_at: null },
          select: { id: true, amount: true, currency_code: true },
        });
        if (cardTransaction) {
          await tx.credit_card_transactions.update({
            where: { id: cardTransaction.id },
            data: {
              ...rateData,
              converted_amount: cardTransaction.currency_code?.toUpperCase() === baseCurrency
                ? undefined
                : Number((Number(cardTransaction.amount) * Number(paymentRate.exchangeRate)).toFixed(2)),
            },
          });
          await tx.credit_card_installments.updateMany({
            where: { transaction_id: cardTransaction.id, deleted_at: null },
            data: { exchange_rate: paymentRate.exchangeRate, updated_at: now },
          });
        }
        await tx.withholdings.updateMany({ where: { payment_id: id, deleted_at: null }, data: {
          exchange_rate: paymentRate.exchangeRate,
          updated_at: now,
          updated_by: userId,
        } });

        const financialPayment = {
          ...payment,
          exchange_rate: paymentRate.exchangeRate,
          rate_type: paymentRate.rateType,
          converted_amount: nextConvertedPaymentAmount,
        };
        await this.revaluePaymentCurrentAccountEntries(tx, payment, paymentRate.exchangeRate, paymentRate.rateType, userId, now, baseCurrencyCode);
        await this.recalculateDocumentApplicationsForPayment(tx, payment, financialPayment, documents, userId, now);
      }, { timeout: 15_000 });
      await this.refreshPaymentOperations(id);
      return this.findOne(id);
    }

    const documents = await this.prisma.payment_documents.findMany({
      where: { payment_id: id, deleted_at: null },
      select: { document_id: true, amount_applied: true },
    });
    const paymentRate = await this.resolvePaymentExchangeRate(
      payment.currency_code,
      documents.map((document: any) => document.document_id),
      payment.date,
      dto.exchange_rate !== undefined
        ? dto.exchange_rate
        : payment.exchange_rate == null ? null : Number(payment.exchange_rate),
      dto.rate_type !== undefined ? dto.rate_type : payment.rate_type,
    );
    const paymentRateChanged = payment.exchange_rate == null
      ? paymentRate.exchangeRate != null
      : paymentRate.exchangeRate != null && Math.abs(Number(payment.exchange_rate) - Number(paymentRate.exchangeRate)) > 0.000001;

    if (!['CASH', 'BANK_TRANSFER'].includes(payment.payment_method)) {
      throw new BadRequestException('Este ajuste está disponible para pagos en efectivo o transferencia bancaria');
    }
    if (payment.payment_mode === 'ADVANCE') {
      throw new BadRequestException('Los anticipos no admiten ajustes posteriores de retenciones');
    }

    if (dto.party_id && payment.type !== 'EXPENSE') {
      throw new BadRequestException('Solo se puede asociar un proveedor o entidad desde el ajuste de un gasto varios');
    }
    if (dto.party_id && payment.party_id && dto.party_id !== payment.party_id) {
      throw new BadRequestException('El proveedor o entidad de un gasto confirmado no se puede reemplazar');
    }
    const assignedParty = dto.party_id && !payment.party_id
      ? await this.prisma.business_parties.findFirst({
          where: { id: dto.party_id, deleted_at: null },
          select: { id: true, type: true, roles: { where: { active: true }, select: { role: true } } },
        })
      : null;
    if (dto.party_id && !payment.party_id && !assignedParty) {
      throw new BadRequestException('El proveedor o entidad seleccionada no existe o está inactiva');
    }
    if (assignedParty && !(['SUPPLIER', 'SERVICE_PROVIDER', 'UTILITY', 'FINANCIAL', 'TAX_AUTHORITY'].includes(assignedParty.type)
      || assignedParty.roles.some((role) => ['SUPPLIER', 'SERVICE_PROVIDER', 'UTILITY', 'FINANCIAL', 'TAX_AUTHORITY'].includes(role.role)))) {
      throw new BadRequestException('Seleccioná un proveedor o una entidad habilitada para registrar retenciones');
    }
    const effectivePartyId = payment.party_id ?? assignedParty?.id ?? null;
    const effectivePartyType = payment.party_type ?? assignedParty?.type ?? null;

    const financialPayment = {
      ...payment,
      exchange_rate: paymentRate.exchangeRate,
      rate_type: paymentRate.rateType,
    };
    if (!documents.length && payment.type !== 'EXPENSE') {
      throw new BadRequestException('El pago debe estar aplicado a documentos; los gastos varios se ajustan sobre su importe original');
    }
    const existing = await this.prisma.withholdings.findMany({
      where: { payment_id: id, deleted_at: null },
      select: { id: true, tax_type: true, jurisdiction_id: true, withholding_concept_id: true, tax_rule_id: true, base_amount: true, rate: true, withheld_amount: true, certificate_number: true, remittance_id: true },
    });
    const requested = dto.withholdings ?? existing.map((row) => ({
      tax_type: row.tax_type, jurisdiction_id: row.jurisdiction_id,
      withholding_concept_id: row.withholding_concept_id, tax_rule_id: row.tax_rule_id,
      base_amount: Number(row.base_amount), rate: row.rate == null ? undefined : Number(row.rate),
      withheld_amount: Number(row.withheld_amount),
    }));
    if (requested.length && !effectivePartyId) {
      throw new BadRequestException('Asigná un proveedor o entidad al gasto para registrar retenciones');
    }
    const signature = (items: any[]) => items.map((row) => [
      row.tax_type, row.jurisdiction_id ?? '', row.withholding_concept_id ?? '', row.tax_rule_id ?? '',
      Number(row.base_amount ?? 0), Number(row.rate ?? 0), Number(row.withheld_amount ?? 0),
    ].join('|')).sort().join('::');
    const changed = signature(requested) !== signature(existing);

    if (changed && existing.length) {
      const ids = existing.map((row) => row.id);
      const [applications, protectedRows] = await Promise.all([
        this.prisma.withholding_tax_applications.count({ where: { withholding_id: { in: ids }, status: 'APPLIED', reversed_at: null } }),
        this.prisma.withholdings.count({ where: { id: { in: ids }, OR: [{ remittance_id: { not: null } }, { certificate_number: { not: null } }] } }),
      ]);
      if (applications || protectedRows) {
        throw new BadRequestException('No se pueden modificar retenciones con certificado, remesa o imputación fiscal activa. Anulá primero esa trazabilidad.');
      }
    }
    if (requested.some((row) => !Number.isFinite(Number(row.withheld_amount)) || Number(row.withheld_amount) < 0)) {
      throw new BadRequestException('Cada retención debe tener un importe válido igual o mayor a cero');
    }
    const retainedTotal = requested.reduce((sum, row) => sum + Number(row.withheld_amount || 0), 0);
    const grossApplied = documents.length
      ? documents.reduce((sum, row) => sum + Number(row.amount_applied), 0)
      : Number(payment.amount) + existing.reduce((sum, row) => sum + Number(row.withheld_amount), 0);
    if (retainedTotal > grossApplied + 0.01) throw new BadRequestException('El total de retenciones no puede superar el importe bruto del pago o gasto');
    const nextNet = Math.round((grossApplied - retainedTotal + Number.EPSILON) * 100) / 100;
    const oldNet = Number(payment.amount);
    const netDifference = Math.round((nextNet - oldNet + Number.EPSILON) * 100) / 100;
    const baseCurrency = await this.conversionService.getBaseCurrency();
    const paymentIsBaseCurrency = payment.currency_code?.toUpperCase() === baseCurrency.code.toUpperCase();
    const conversionFactor = paymentIsBaseCurrency
      ? 1
      : paymentRate.exchangeRate
        ? Number(paymentRate.exchangeRate)
        : oldNet > 0 && payment.converted_amount != null
          ? Number(payment.converted_amount) / oldNet
          : 1;
    const nextConvertedAmount = paymentIsBaseCurrency && payment.converted_amount == null
      ? null
      : Math.round((nextNet * conversionFactor + Number.EPSILON) * 100) / 100;
    financialPayment.converted_amount = nextConvertedAmount;
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      if (dto.account_id) {
        const account = await tx.accounts.findFirst({ where: { id: dto.account_id, active: true, deleted_at: null }, select: { id: true } });
        if (!account) throw new BadRequestException('La cuenta contable seleccionada no existe o está inactiva');
      }

      const oldIds = existing.map((row) => row.id);
      const oldLedgerEntries = await tx.current_account_entries.findMany({
        where: {
          payment_id: id,
          deleted_at: null,
          OR: [
            { reference_type: 'payment_financial_adjustment' },
            ...(changed && oldIds.length ? [{ reference_type: 'withholding', reference_id: { in: oldIds } }] : []),
          ],
        },
        select: { id: true, current_account_id: true, balance_before: true, balance_after: true },
      });
      const removedDeltaByAccount = new Map<string, number>();
      for (const entry of oldLedgerEntries) {
        const delta = Number(entry.balance_after) - Number(entry.balance_before);
        removedDeltaByAccount.set(entry.current_account_id, (removedDeltaByAccount.get(entry.current_account_id) ?? 0) + delta);
      }
      if (oldLedgerEntries.length) {
        await tx.current_account_entries.updateMany({
          where: { id: { in: oldLedgerEntries.map((entry) => entry.id) } },
          data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
        });
        for (const [accountId, removedDelta] of removedDeltaByAccount) {
          await tx.current_accounts.update({ where: { id: accountId }, data: { balance: { decrement: removedDelta }, updated_at: now } });
        }
      }

      const baseEntry = payment.party_id
        ? await tx.current_account_entries.findFirst({
            where: { payment_id: id, reference_type: 'payment', deleted_at: null },
            orderBy: { created_at: 'asc' },
            select: { id: true, current_account_id: true, amount: true, converted_amount: true, balance_before: true, balance_after: true },
          })
        : null;
      if (baseEntry) {
        const entryData: Record<string, any> = {
          exchange_rate: financialPayment.exchange_rate,
          rate_type: financialPayment.rate_type,
          updated_at: now,
          updated_by: userId,
        };
        if (Math.abs(netDifference) > 0.001) {
          const oldDelta = Number(baseEntry.balance_after) - Number(baseEntry.balance_before);
          const nextBalanceAmount = nextConvertedAmount
            ?? Math.round((nextNet * conversionFactor + Number.EPSILON) * 100) / 100;
          const nextDelta = Math.sign(oldDelta || 1) * nextBalanceAmount;
          Object.assign(entryData, {
            amount: nextNet,
            converted_amount: nextBalanceAmount,
            balance_after: Number(baseEntry.balance_before) + nextDelta,
          });
          await tx.current_accounts.update({ where: { id: baseEntry.current_account_id }, data: {
            balance: { increment: nextDelta - oldDelta }, updated_at: now,
          } });
        }
        await tx.current_account_entries.update({ where: { id: baseEntry.id }, data: entryData });
      }

      if (!baseEntry && assignedParty) {
        await this.createCurrentAccountEntry({
          ...financialPayment,
          party_id: assignedParty.id,
          party_type: assignedParty.type,
          amount: { toNumber: () => nextNet },
        }, userId, tx, payment.type);
      }

      // Updating the rate changes the USD equivalent of an ARS payment, not
      // its posted peso balance. Keep the conversion metadata in sync across
      // the active current-account entries without posting a new movement.
      await tx.current_account_entries.updateMany({
        where: { payment_id: id, deleted_at: null },
        data: { exchange_rate: financialPayment.exchange_rate, rate_type: financialPayment.rate_type, updated_at: now, updated_by: userId },
      });

      if (changed) {
        if (oldIds.length) {
          await tx.withholdings.updateMany({
            where: { id: { in: oldIds }, deleted_at: null },
            data: { status: 'CANCELLED', deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
          });
        }
        for (const withholding of requested) {
          const created = await tx.withholdings.create({
            data: {
              company_id: this.getCompanyId() ?? payment.id,
              business_party_id: effectivePartyId!,
              direction: payment.type === 'PAYMENT' || payment.type === 'EXPENSE' ? 'PRACTICADA' : 'SUFRIDA',
              payment_id: id, tax_type: withholding.tax_type,
              jurisdiction_id: withholding.jurisdiction_id ?? null,
              withholding_concept_id: withholding.withholding_concept_id ?? null,
              tax_rule_id: withholding.tax_rule_id ?? null,
              base_amount: withholding.base_amount, rate: withholding.rate ?? null,
              withheld_amount: withholding.withheld_amount, automatic_amount: withholding.withheld_amount,
              currency_code: payment.currency_code, exchange_rate: financialPayment.exchange_rate,
              certificate_number: withholding.certificate_number ?? null,
              certificate_date: withholding.certificate_date ? new Date(withholding.certificate_date) : null,
              status: 'APPLIED', date: payment.date, observations: withholding.observations ?? null,
              created_by: userId,
              ...(withholding.allocations?.length ? { allocations: { create: withholding.allocations.map((a) => ({
                document_id: a.document_id, allocated_amount: a.allocated_amount, created_by: userId,
              })) } } : {}),
            },
          });
          if (effectivePartyId) await this.currentAccountsService.addEntry({
            party_id: effectivePartyId, party_type: effectivePartyType ?? 'SUPPLIER',
            currency_code: payment.currency_code, type: 'WITHHOLDING',
            amount: Number(withholding.withheld_amount),
            exchange_rate: financialPayment.exchange_rate ? Number(financialPayment.exchange_rate) : undefined,
            rate_type: financialPayment.rate_type ?? undefined,
            description: `Retención ${withholding.tax_type} - Pago #${payment.number}`,
            reference_type: 'withholding', reference_id: created.id, payment_id: id,
            date: payment.date instanceof Date ? payment.date.toISOString().slice(0, 10) : payment.date,
          }, userId, tx);
        }
      }

      await tx.withholdings.updateMany({
        where: { payment_id: id, deleted_at: null },
        data: { exchange_rate: financialPayment.exchange_rate, updated_at: now, updated_by: userId },
      });

      if (payment.cash_box_id) await this.updateFinalizedCashMovement(tx, financialPayment, nextNet, nextConvertedAmount, userId, now);
      if (payment.bank_account_id) await this.updateFinalizedBankMovement(tx, financialPayment, nextNet, nextConvertedAmount, grossApplied, retainedTotal, userId, now);

      await tx.payments.update({ where: { id }, data: {
        amount: nextNet,
        converted_amount: nextConvertedAmount,
        exchange_rate: financialPayment.exchange_rate,
        rate_type: financialPayment.rate_type as any,
        ...(assignedParty ? { party_id: assignedParty.id, party_type: assignedParty.type } : {}),
        ...(dto.account_id !== undefined ? { account_id: dto.account_id || null } : {}),
        updated_at: now, updated_by: userId,
      } });
      if (paymentRateChanged) {
        await this.revaluePaymentCurrentAccountEntries(tx, payment, paymentRate.exchangeRate, paymentRate.rateType, userId, now);
        await this.recalculateDocumentApplicationsForPayment(tx, payment, financialPayment, documents, userId, now);
      }
      if (effectivePartyId) {
        const currentAccount = await tx.current_accounts.findUnique({ where: { party_id: effectivePartyId }, select: { id: true } });
        if (currentAccount) await recalculateCurrentAccountLedger(tx, currentAccount.id);
      }
    }, { timeout: 15_000 });
    if (paymentRateChanged) await this.refreshPaymentOperations(id);
    return this.findOne(id);
  }

  private async updateFinalizedCashMovement(
    tx: any,
    payment: any,
    nextNet: number,
    nextConvertedAmount: number | null,
    userId: string,
    now: Date,
  ) {
    const movement = await tx.cash_box_movements.findFirst({
      where: { payment_id: payment.id, reference_type: 'payment', deleted_at: null },
      orderBy: { created_at: 'asc' },
    });
    if (!movement) throw new BadRequestException('No se encontró el movimiento original de caja para actualizar el pago');

    const adjustments = await tx.cash_box_movements.findMany({
      where: { payment_id: payment.id, reference_type: 'payment_financial_adjustment', deleted_at: null },
      select: { id: true, session_id: true, amount: true, balance_before: true, balance_after: true },
    });
    const isOutflow = payment.type === 'PAYMENT' || payment.type === 'EXPENSE';
    const targetDelta = isOutflow ? -Math.abs(nextNet) : Math.abs(nextNet);
    const oldPrimaryDelta = Number(movement.balance_after) - Number(movement.balance_before);
    const oldAdjustmentsDelta = adjustments.reduce((sum: number, row: any) => sum + Number(row.balance_after) - Number(row.balance_before), 0);
    const balance = await tx.cash_box_balances.findUnique({
      where: { cash_box_id_currency_code: { cash_box_id: movement.cash_box_id, currency_code: movement.currency_code } },
    });
    if (!balance) throw new BadRequestException('No se encontró el saldo de caja para recalcular el pago');
    const balanceDelta = targetDelta - oldPrimaryDelta - oldAdjustmentsDelta;
    const nextBalance = Number(balance.balance) + balanceDelta;
    if (nextBalance < -0.001) throw new BadRequestException('El cambio dejaría el saldo de la caja en negativo');

    await tx.cash_box_movements.update({ where: { id: movement.id }, data: {
      amount: Math.abs(nextNet),
      converted_amount: nextConvertedAmount == null ? null : Math.abs(nextConvertedAmount),
      exchange_rate: payment.exchange_rate,
      rate_type: payment.rate_type,
      balance_after: Number(movement.balance_before) + targetDelta,
      updated_at: now,
      updated_by: userId,
    } });
    if (adjustments.length) {
      await tx.cash_box_movements.updateMany({
        where: { id: { in: adjustments.map((row: any) => row.id) } },
        data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
      });
    }
    await tx.cash_box_balances.update({
      where: { id: balance.id },
      data: { balance: nextBalance, updated_at: now, updated_by: userId },
    });

    const sessionDeltas = new Map<string, { income: number; expenses: number; count: number }>();
    const registerSessionDelta = (sessionId: string | null, kind: 'income' | 'expenses', amount: number, count = 0) => {
      if (!sessionId) return;
      const value = sessionDeltas.get(sessionId) ?? { income: 0, expenses: 0, count: 0 };
      value[kind] += amount;
      value.count += count;
      sessionDeltas.set(sessionId, value);
    };
    const sourceAmountChange = nextNet - Number(movement.amount);
    registerSessionDelta(movement.session_id, isOutflow ? 'expenses' : 'income', sourceAmountChange);
    for (const adjustment of adjustments) {
      const delta = Number(adjustment.balance_after) - Number(adjustment.balance_before);
      registerSessionDelta(adjustment.session_id, delta < 0 ? 'expenses' : 'income', -Math.abs(delta), -1);
    }
    for (const [sessionId, delta] of sessionDeltas) {
      await tx.cash_box_sessions.update({ where: { id: sessionId }, data: {
        ...(delta.income ? { total_income: { increment: delta.income } } : {}),
        ...(delta.expenses ? { total_expenses: { increment: delta.expenses } } : {}),
        ...(delta.count ? { movement_count: { increment: delta.count } } : {}),
        updated_at: now,
        updated_by: userId,
      } });
    }

    const activeMovements = await tx.cash_box_movements.findMany({
      where: { cash_box_id: movement.cash_box_id, currency_code: movement.currency_code, deleted_at: null },
      orderBy: [{ date: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
      select: { id: true, balance_before: true, balance_after: true },
    });
    const totalDelta = activeMovements.reduce((sum: number, row: any) => sum + Number(row.balance_after) - Number(row.balance_before), 0);
    let runningBalance = Math.round((nextBalance - totalDelta + Number.EPSILON) * 100) / 100;
    for (const row of activeMovements) {
      const delta = Number(row.balance_after) - Number(row.balance_before);
      const before = runningBalance;
      const after = Math.round((before + delta + Number.EPSILON) * 100) / 100;
      if (Number(row.balance_before) !== before || Number(row.balance_after) !== after) {
        await tx.cash_box_movements.update({ where: { id: row.id }, data: { balance_before: before, balance_after: after } });
      }
      runningBalance = after;
    }
    await tx.cash_box_balances.update({ where: { id: balance.id }, data: { balance: runningBalance, updated_at: now, updated_by: userId } });
  }

  private async updateFinalizedBankMovement(
    tx: any,
    payment: any,
    nextNet: number,
    nextConvertedAmount: number | null,
    grossApplied: number,
    retainedTotal: number,
    userId: string,
    now: Date,
  ) {
    const movement = await tx.bank_account_movements.findFirst({
      where: { payment_id: payment.id, reference_type: 'payment', deleted_at: null },
      orderBy: { created_at: 'asc' },
    });
    if (!movement) throw new BadRequestException('No se encontró el movimiento original del banco para actualizar el pago');

    const adjustments = await tx.bank_account_movements.findMany({
      where: { payment_id: payment.id, reference_type: 'payment_financial_adjustment', deleted_at: null },
      select: { id: true, amount: true },
    });
    const isOutflow = payment.type === 'PAYMENT' || payment.type === 'EXPENSE';
    const targetAmount = isOutflow ? -Math.abs(nextNet) : Math.abs(nextNet);
    const oldAdjustmentsAmount = adjustments.reduce((sum: number, row: any) => sum + Number(row.amount), 0);
    const balanceDelta = targetAmount - Number(movement.amount) - oldAdjustmentsAmount;
    const account = await tx.bank_accounts.findUnique({ where: { id: movement.bank_account_id }, select: { balance: true } });
    if (!account) throw new BadRequestException('No se encontró la cuenta bancaria para recalcular el pago');
    if (isOutflow && Number(account.balance) + balanceDelta < -0.001) {
      throw new BadRequestException('El cambio dejaría el saldo de la cuenta bancaria en negativo');
    }

    await tx.bank_account_movements.update({ where: { id: movement.id }, data: {
      amount: targetAmount,
      nature: isOutflow ? 'DEBIT' : 'CREDIT',
      converted_amount: nextConvertedAmount == null ? null : Math.abs(nextConvertedAmount),
      exchange_rate: payment.exchange_rate,
      rate_type: payment.rate_type,
      updated_at: now,
      updated_by: userId,
    } });
    if (adjustments.length) {
      await tx.bank_account_movements.updateMany({
        where: { id: { in: adjustments.map((row: any) => row.id) } },
        data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
      });
    }
    if (Math.abs(balanceDelta) > 0.001) {
      await tx.bank_accounts.update({ where: { id: movement.bank_account_id }, data: {
        balance: { increment: balanceDelta }, updated_at: now, updated_by: userId,
      } });
    }
    await recalculateBankAccountLedger(tx, movement.bank_account_id);
    const operation = await tx.bank_operations.findFirst({
      where: { source_type: 'payment', source_id: payment.id, deleted_at: null },
      orderBy: { created_at: 'desc' },
      select: { id: true },
    });
    if (operation) {
      await this.bankMovements.closeOperation(operation.id, tx);
      await tx.bank_operations.update({ where: { id: operation.id }, data: {
        gross_amount: grossApplied,
        retentions_amount: retainedTotal,
        updated_at: now,
        updated_by: userId,
      } });
    }
  }

  // ═══════════════════════════════════════════
  // REMOVE (soft delete, only DRAFT or CANCELLED)
  // ═══════════════════════════════════════════

  async remove(id: string, userId: string) {
    const payment = await this.findOne(id);
    if (payment.status === 'CONFIRMED' || payment.status === 'PAID') {
      throw new BadRequestException('No se puede eliminar un pago confirmado o pagado. Anúlelo primero.');
    }

    await this.prisma.treasury_obligations.updateMany({
      where: { payment_id: id, deleted_at: null },
      data: { payment_id: null, status: 'READY', paid_at: null, updated_at: new Date(), updated_by: userId },
    });
    const cardTransactions = payment.credit_card_transactions ?? [];
    for (const transaction of cardTransactions) {
      if (transaction.clearing_status === 'CLEARED')
        throw new BadRequestException(
          'La operación de tarjeta ya impactó en banco y debe revertirse desde su liquidación',
        );
      await this.prisma.credit_card_installments.updateMany({
        where: { transaction_id: transaction.id, deleted_at: null },
        data: { deleted_at: new Date(), deleted_by: userId },
      });
      await this.prisma.credit_card_transactions.update({
        where: { id: transaction.id },
        data: { clearing_status: 'FAILED', updated_by: userId },
      });
    }
    const now = new Date();
    const deleted = await this.prisma.payments.update({
      where: { id },
      data: {
        deleted_at: now,
        deleted_by: userId,
        updated_at: now,
        updated_by: userId,
      },
    });
    await this.prisma.checks.updateMany({
      where: { payment_id: id, deleted_at: null },
      data: { payment_id: null, updated_at: now, updated_by: userId },
    });
    if (payment.status === 'DRAFT') {
      // Una reserva de borrador no es una imputación histórica.
      await this.prisma.payment_checks.deleteMany({ where: { payment_id: id } });
    }
    return deleted;
  }

  // ═══════════════════════════════════════════
  // PRIVATE HELPERS
  // ═══════════════════════════════════════════

  private async syncTreasuryObligations(
    paymentId: string,
    obligations: Array<{ obligation_id: string; amount_applied: number }> | undefined,
    partyId: string | undefined,
    currencyCode: string,
    userId: string,
    tx?: PrismaTransactionClient,
  ) {
    if (obligations === undefined) return;
    const db = tx ?? this.prisma;
    const ids = [...new Set(obligations.map((item) => item.obligation_id))];
    const rows = ids.length
      ? await db.treasury_obligations.findMany({
          where: { id: { in: ids }, deleted_at: null },
        })
      : [];
    if (rows.length !== ids.length) throw new BadRequestException('Una de las obligaciones seleccionadas ya no existe');
    for (const row of rows) {
      if (!['READY', 'PLANNED', 'REVIEW'].includes(row.status)) {
        throw new BadRequestException(`La obligación ${row.description} ya no está disponible para pagar`);
      }
      if (row.payment_id && row.payment_id !== paymentId) {
        throw new BadRequestException(`La obligación ${row.description} ya está asociada a otro pago`);
      }
      if (partyId && row.party_id !== partyId) {
        throw new BadRequestException('Todas las obligaciones deben pertenecer al tercero seleccionado');
      }
      if (row.currency_code !== currencyCode) {
        throw new BadRequestException('La moneda de la obligación debe coincidir con la moneda del pago');
      }
      if (row.treatment !== 'DIRECT_EXPENSE' || !row.expense_account_id) {
        throw new BadRequestException(
          `La obligación ${row.description} debe pagarse mediante su factura fiscal o tener una cuenta de gasto configurada`,
        );
      }
    }
    await db.treasury_obligations.updateMany({
      where: { payment_id: paymentId, id: { notIn: ids }, deleted_at: null },
      data: { payment_id: null, status: 'READY', paid_at: null, updated_by: userId },
    });
    if (ids.length) {
      await db.treasury_obligations.updateMany({
        where: { id: { in: ids } },
        data: { payment_id: paymentId, status: 'READY', paid_at: null, updated_by: userId },
      });
    }
  }

  private async refreshPaymentOperations(paymentId: string, tx?: PrismaTransactionClient) {
    const links = await (tx ?? this.prisma).payment_documents.findMany({
      where: { payment_id: paymentId, deleted_at: null },
      select: { document: { select: { commercial_operation_id: true } } },
    });
    const operationIds = [
      ...new Set(links.map((link) => link.document.commercial_operation_id).filter(Boolean)),
    ] as string[];
    for (const operationId of operationIds) {
      if (tx) await this.commercialFlow.refresh(operationId, tx);
      else await this.commercialFlow.refresh(operationId);
    }
  }

  private async processLinkedChecks(payment: any, userId: string, tx?: any) {
    const prisma = tx || this.prisma;

    const [directChecks, paymentCheckLinks] = await Promise.all([
      prisma.checks.findMany({
        where: { payment_id: payment.id, deleted_at: null },
        select: { id: true },
      }),
      prisma.payment_checks.findMany({ where: { payment_id: payment.id }, select: { check_id: true } }),
    ]);
    const checkIds = [...new Set([
      ...directChecks.map((check: any) => check.id),
      ...paymentCheckLinks.map((link: any) => link.check_id),
    ])];
    const checks = checkIds.length
      ? await prisma.checks.findMany({ where: { id: { in: checkIds }, deleted_at: null } })
      : [];
    for (const check of checks) {
      if (check.is_own) {
        // Cheque propio: queda confirmado y pendiente de conciliación.
        // Tesorería registra el débito cuando aparece en el extracto bancario.
        if (check.bank_account_company_id && check.bank_account_external_id) {
          const share = await this.intercompanyTreasury.validateUse(check.bank_account_company_id, 'BANK_ACCOUNT', check.bank_account_external_id, 'PAYMENT');
          const owner = this.db.getTenantClient(share.owner_company.schema_name!);
          const account = await owner.bank_accounts.findFirst({
            where: { id: check.bank_account_external_id, active: true, deleted_at: null },
            select: { currency_code: true },
          });
          if (!account || account.currency_code !== check.currency_code) {
            throw new BadRequestException(`La cuenta compartida del cheque propio #${check.check_number} no está activa o su moneda no coincide`);
          }
        } else if (check.bank_account_id) {
          const bankAccount = await prisma.bank_accounts.findUnique({
            where: { id: check.bank_account_id },
          });
          if (!bankAccount?.active) {
            throw new BadRequestException(`La cuenta del cheque propio #${check.check_number} no está activa`);
          }
          if (bankAccount.currency_code !== check.currency_code) {
            throw new BadRequestException(
              `La moneda del cheque propio #${check.check_number} no coincide con su cuenta bancaria`,
            );
          }
        } else {
          throw new BadRequestException(`El cheque propio #${check.check_number} no tiene cuenta bancaria a debitar`);
        }

        await prisma.checks.update({
          where: { id: check.id },
          data: {
            status: 'CONFIRMED',
            confirmed_by: userId,
            confirmed_at: new Date(),
            updated_at: new Date(),
            updated_by: userId,
          },
        });
      } else {
        // La asociación de una operación no repite ni revierte un movimiento
        // bancario que ya dejó el cheque acreditado.
        if (check.status === 'CLEARED') continue;
        if (payment.type === 'COLLECTION') {
          // Un cheque recibido cancela la deuda del cliente, pero permanece en
          // cartera hasta ser depositado o entregado en otro pago. Si ya está
          // acreditado porque se depositó o se usó en un pago, el cobro solo
          // documenta la recepción y no debe devolverlo a cartera.
          await prisma.checks.update({
            where: { id: check.id },
            data: { status: 'PENDING', updated_at: new Date(), updated_by: userId },
          });
          continue;
        }

        // Al entregarlo a un proveedor, el cheque físico sale completo de
        // cartera aunque una parte quede como saldo a favor.
        await prisma.checks.update({
          where: { id: check.id },
          data: {
            available_amount: 0,
            status: 'CLEARED',
            clearing_date: new Date(),
            updated_at: new Date(),
            updated_by: userId,
          },
        });
      }
    }
  }

  private async createCashBoxMovement(payment: any, userId: string, tx?: any) {
    const prisma = tx || this.prisma;
    const cashBox = await prisma.cash_boxes.findFirst({
      where: { id: payment.cash_box_id, deleted_at: null },
      select: { currency_code: true, current_session_id: true },
    });
    if (!cashBox) throw new BadRequestException('Caja no encontrada');
    if (cashBox.currency_code !== payment.currency_code) {
      throw new BadRequestException(
        `La caja opera en ${cashBox.currency_code} y el pago está expresado en ${payment.currency_code}`,
      );
    }

    const balance = await prisma.cash_box_balances.findUnique({
      where: {
        cash_box_id_currency_code: {
          cash_box_id: payment.cash_box_id,
          currency_code: payment.currency_code,
        },
      },
    });

    const currentBalance = balance?.balance.toNumber() ?? 0;
    const isOutflow = payment.type === 'PAYMENT' || payment.type === 'EXPENSE';
    const amount = payment.amount.toNumber();
    const balanceAfter = isOutflow ? currentBalance - amount : currentBalance + amount;

    if (isOutflow && balanceAfter < 0) {
      throw new BadRequestException('Saldo insuficiente en la caja');
    }

    await prisma.cash_box_movements.create({
      data: {
        cash_box_id: payment.cash_box_id,
        session_id: cashBox.current_session_id,
        type: payment.type === 'EXPENSE' ? 'PAYMENT' : (payment.type as any),
        amount: payment.amount,
        currency_code: payment.currency_code,
        exchange_rate: payment.exchange_rate,
        rate_type: payment.rate_type,
        converted_amount: payment.converted_amount,
        balance_before: currentBalance,
        balance_after: balanceAfter,
        description: payment.description ?? `Pago #${payment.number}`,
        payment_id: payment.id,
        reference_type: 'payment',
        reference_id: payment.id,
        date: payment.date,
        created_by: userId,
      },
    });

    if (cashBox.current_session_id) {
      await prisma.cash_box_sessions.update({
        where: { id: cashBox.current_session_id },
        data: {
          movement_count: { increment: 1 },
          ...(isOutflow ? { total_expenses: { increment: amount } } : { total_income: { increment: amount } }),
        },
      });
    }

    if (balance) {
      await prisma.cash_box_balances.update({
        where: { id: balance.id },
        data: { balance: balanceAfter, updated_at: new Date() },
      });
    } else {
      await prisma.cash_box_balances.create({
        data: {
          cash_box_id: payment.cash_box_id,
          currency_code: payment.currency_code,
          balance: balanceAfter,
          created_by: userId,
        },
      });
    }
  }

  private async createBankMovement(payment: any, userId: string, tx?: any) {
    const prisma = tx || this.prisma;
    const bankAccount = await prisma.bank_accounts.findUnique({
      where: { id: payment.bank_account_id },
    });

    if (!bankAccount) return null;

    const currentBankBalance = Number(bankAccount.balance);
    const isOutflow = payment.type === 'PAYMENT' || payment.type === 'EXPENSE';
    const amount = payment.amount.toNumber();

    if (isOutflow && currentBankBalance - amount < 0) {
      throw new BadRequestException('Saldo insuficiente en la cuenta bancaria');
    }

    const operation = await this.bankMovements.openOperation(
      {
        bankAccountId: payment.bank_account_id,
        operationType: payment.type === 'COLLECTION' ? 'COLLECTION' : 'PAYMENT',
        sourceType: 'payment',
        sourceId: payment.id,
        date: payment.date,
        currencyCode: payment.currency_code,
        description: payment.description ?? `Pago #${payment.number}`,
        reference: payment.reference ?? null,
        userId,
      },
      prisma,
    );

    await this.bankMovements.addMovement(
      {
        bankAccountId: payment.bank_account_id,
        type: payment.type === 'EXPENSE' ? 'PAYMENT' : payment.type,
        nature: isOutflow ? 'DEBIT' : 'CREDIT',
        amount: isOutflow ? -Math.abs(amount) : Math.abs(amount),
        currencyCode: payment.currency_code,
        exchangeRate: payment.exchange_rate ? Number(payment.exchange_rate) : null,
        rateType: payment.rate_type ?? null,
        convertedAmount: payment.converted_amount ? Number(payment.converted_amount) : null,
        operationId: operation.id,
        description: payment.description ?? `Pago #${payment.number}`,
        reference: payment.reference ?? null,
        referenceType: 'payment',
        referenceId: payment.id,
        paymentId: payment.id,
        date: payment.date,
        userId,
      },
      prisma,
    );

    await this.bankMovements.addAutomaticBankTax({
      sourceNature: isOutflow ? 'DEBIT' : 'CREDIT',
      sourceDescription: `${payment.type === 'COLLECTION' ? 'Cobro' : payment.type === 'EXPENSE' ? 'Gasto' : 'Pago'} #${payment.number}`,
      bankAccountId: payment.bank_account_id,
      baseAmount: amount,
      currencyCode: payment.currency_code,
      exchangeRate: payment.exchange_rate ? Number(payment.exchange_rate) : null,
      rateType: payment.rate_type ?? null,
      convertedAmount: payment.converted_amount ? Number(payment.converted_amount) : null,
      paymentId: payment.id,
      operationId: operation.id,
      referenceType: 'payment',
      referenceId: payment.id,
      date: payment.date,
      userId,
    }, prisma);

    return operation;
  }

  private async createBankCharges(payment: any, operation: any, userId: string, tx?: any) {
    const prisma = tx || this.prisma;
    const charges = await prisma.payment_bank_charges.findMany({
      where: { payment_id: payment.id, deleted_at: null, bank_account_movement_id: null },
      include: { bank_concept: true },
      orderBy: { created_at: 'asc' },
    });

    for (const charge of charges) {
      if (!Number(charge.total_amount)) continue;
      const movement = await this.bankMovements.addMovement(
        {
          bankAccountId: payment.bank_account_id,
          conceptId: charge.bank_concept_id,
          type: this.resolveChargeMovementType(charge.bank_concept?.concept_type ?? null, charge.nature),
          nature: charge.nature,
          amount:
            charge.nature === 'DEBIT' ? -Math.abs(Number(charge.total_amount)) : Math.abs(Number(charge.total_amount)),
          baseAmount: Number(charge.base_amount),
          taxAmount: Number(charge.tax_amount),
          totalAmount: Number(charge.total_amount),
          currencyCode: payment.currency_code,
          exchangeRate: payment.exchange_rate ? Number(payment.exchange_rate) : null,
          rateType: payment.rate_type ?? null,
          description: charge.concept_name_snapshot ?? payment.description ?? `Gasto pago #${payment.number}`,
          reference: charge.reference ?? null,
          referenceType: 'payment_bank_charge',
          referenceId: charge.id,
          paymentId: payment.id,
          operationId: operation.id,
          date: payment.date,
          userId,
          recalculate: false,
        },
        prisma,
      );

      await prisma.payment_bank_charges.update({
        where: { id: charge.id },
        data: { bank_operation_id: operation.id, bank_account_movement_id: movement.id },
      });
    }

    await this.bankMovements.closeOperation(operation.id, prisma);
  }

  private resolveChargeMovementType(conceptType: string | null, nature: string): any {
    if (nature === 'DEBIT') {
      if (conceptType === 'RETENTION') return 'RETENTION';
      if (conceptType === 'TAX') return 'TAX';
      if (conceptType === 'INTEREST') return 'INTEREST';
      if (conceptType === 'COMMISSION' || conceptType === 'EXPENSE') return 'FEE';
      if (conceptType === 'ADJUSTMENT') return 'ADJUSTMENT';
      return 'FEE';
    }
    return 'DEPOSIT';
  }

  private async createCurrentAccountEntry(payment: any, userId: string, tx?: any, entryType?: string) {
    // EXPENSE is a payment workflow type, but it is not part of the
    // AccountEntryType enum used by current_account_entries. In a party's
    // current account it must be recorded as the corresponding outgoing PAYMENT.
    const sourceType = entryType ?? payment.type;
    const type = sourceType === 'EXPENSE' ? 'PAYMENT' : sourceType;

    await this.currentAccountsService.addEntry(
      {
        party_id: payment.party_id,
        party_type: payment.payment_method === 'PAYROLL_DEDUCTION' ? 'CUSTOMER' : (payment.party_type ?? 'CUSTOMER'),
        currency_code: payment.currency_code,
        type,
        amount: payment.amount.toNumber(),
        exchange_rate: payment.exchange_rate ? Number(payment.exchange_rate) : undefined,
        rate_type: payment.rate_type ?? undefined,
        description: payment.description ?? `Pago #${payment.number}`,
        reference_type: 'payment',
        reference_id: payment.id,
        payment_id: payment.id,
        date: payment.date instanceof Date ? payment.date.toISOString().split('T')[0] : payment.date,
      },
      userId,
      tx,
    );
  }

  /**
   * Mantiene en cuenta corriente el saldo todavía disponible de un anticipo.
   * Las aplicaciones se publican como pago/cobro asociado al comprobante; por
   * eso el movimiento ADVANCE se reduce en el mismo importe y no duplica saldo.
   */
  private async syncAdvanceCurrentAccountEntry(
    tx: any,
    payment: any,
    userId: string,
    targetAvailableAmount: number,
  ) {
    // El saldo inicial ya produjo el único impacto en cuenta corriente. El
    // anticipo derivado solo administra disponibilidad y aplicaciones.
    if (!payment.party_id || payment.source_document_id) return;

    const targetAmount = Math.max(0, Math.round((Number(targetAvailableAmount) + Number.EPSILON) * 100) / 100);
    const existing = await tx.current_account_entries.findFirst({
      where: { payment_id: payment.id, reference_type: 'payment_advance', deleted_at: null },
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        current_account_id: true,
        amount: true,
        converted_amount: true,
        balance_before: true,
        balance_after: true,
      },
    });

    if (!existing) {
      if (targetAmount <= 0.01) return;
      await this.currentAccountsService.addEntry(
        {
          party_id: payment.party_id,
          party_type: payment.party_type ?? (payment.type === 'COLLECTION' ? 'CUSTOMER' : 'SUPPLIER'),
          currency_code: payment.currency_code,
          type: 'ADVANCE',
          amount: targetAmount,
          exchange_rate: payment.exchange_rate == null ? undefined : Number(payment.exchange_rate),
          rate_type: payment.rate_type ?? undefined,
          description: `Anticipo #${payment.number} · saldo disponible`,
          reference_type: 'payment_advance',
          reference_id: payment.id,
          payment_id: payment.id,
          date: payment.date instanceof Date ? payment.date.toISOString().split('T')[0] : payment.date,
        },
        userId,
        tx,
      );
      return;
    }

    const currentAmount = Number(existing.amount);
    if (Math.abs(currentAmount - targetAmount) <= 0.005) return;

    await tx.$queryRaw`SELECT id FROM tenant.current_accounts WHERE id = ${existing.current_account_id}::uuid FOR UPDATE`;

    const oldDelta = Number(existing.balance_after) - Number(existing.balance_before);
    const convertedAmount = existing.converted_amount == null || currentAmount <= 0
      ? null
      : Math.round((targetAmount * Number(existing.converted_amount) / currentAmount + Number.EPSILON) * 100) / 100;
    const nextDelta = targetAmount <= 0.01
      ? 0
      : -Math.abs(convertedAmount ?? targetAmount);
    const now = new Date();

    await tx.current_account_entries.update({
      where: { id: existing.id },
      data: {
        amount: targetAmount,
        converted_amount: convertedAmount,
        balance_after: Number(existing.balance_before) + nextDelta,
        ...(targetAmount <= 0.01 ? { deleted_at: now, deleted_by: userId } : {}),
        updated_at: now,
        updated_by: userId,
      },
    });
    await tx.current_accounts.update({
      where: { id: existing.current_account_id },
      data: { balance: { increment: nextDelta - oldDelta }, updated_at: now, updated_by: userId },
    });
    await recalculateCurrentAccountLedger(tx, existing.current_account_id);
  }

  private async createPayrollDeductionEntry(payment: any, userId: string, tx: any) {
    if (!payment.party_id || payment.type !== 'COLLECTION') {
      throw new BadRequestException('El descuento de haberes requiere un empleado y un cobro');
    }

    const [employee, customerRole, appliedDocuments] = await Promise.all([
      tx.employees.findFirst({
        where: { party_id: payment.party_id, is_active: true, deleted_at: null },
        select: { id: true },
      }),
      tx.business_party_roles.findFirst({
        where: { party_id: payment.party_id, role: 'CUSTOMER', active: true },
        select: { id: true },
      }),
      tx.payment_documents.count({
        where: { payment_id: payment.id, deleted_at: null },
      }),
    ]);
    if (!employee || !customerRole) {
      throw new BadRequestException('El tercero debe ser un empleado habilitado como cliente interno');
    }
    if (appliedDocuments === 0) {
      throw new BadRequestException('El descuento de haberes debe aplicarse a un documento de venta');
    }

    let account = await tx.hr_accounts.findUnique({
      where: {
        party_id_currency_code: {
          party_id: payment.party_id,
          currency_code: payment.currency_code,
        },
      },
    });
    if (!account) {
      account = await tx.hr_accounts.create({
        data: {
          party_id: payment.party_id,
          party_type: 'EMPLOYEE',
          currency_code: payment.currency_code,
          balance: 0,
          created_by: userId,
        },
      });
    }

    const currentBalance = Number(account.balance);
    const amount = Number(payment.amount);
    const balanceAfter = currentBalance - amount;
    await tx.hr_account_entries.create({
      data: {
        hr_account_id: account.id,
        type: 'PAYROLL_DEDUCTION',
        amount,
        currency_code: payment.currency_code,
        exchange_rate: payment.exchange_rate,
        rate_type: payment.rate_type,
        converted_amount: payment.converted_amount,
        balance_before: currentBalance,
        balance_after: balanceAfter,
        description: `Compra a descontar de haberes - Cobro #${payment.number}`,
        reference_type: 'payment',
        reference_id: payment.id,
        date: payment.date,
        created_by: userId,
      },
    });
    await tx.hr_accounts.update({
      where: { id: account.id },
      data: { balance: balanceAfter, updated_at: new Date(), updated_by: userId },
    });
  }

  private async applyHrValePayment(tx: any, vale: any, document: any, amount: number, payment: any, userId: string) {
    const account = await tx.hr_accounts.findUnique({
      where: { party_id_currency_code: { party_id: vale.party_id, currency_code: document.currency_code } },
    });
    if (!account) throw new BadRequestException(`No existe cuenta corriente RRHH para el vale #${vale.number}`);
    const before = Number(account.balance);
    const after = before - amount;
    await tx.hr_account_entries.create({
      data: {
        hr_account_id: account.id,
        type: 'PAYMENT',
        amount,
        currency_code: document.currency_code,
        exchange_rate: document.exchange_rate,
        rate_type: document.rate_type,
        converted_amount: document.converted_total,
        balance_before: before,
        balance_after: after,
        description: `Pago de Vale #${vale.number} · Pago #${payment.number}`,
        reference_type: 'payment',
        reference_id: payment.id,
        date: payment.date,
        created_by: userId,
      },
    });
    await tx.hr_accounts.update({
      where: { id: account.id },
      data: { balance: after, updated_at: new Date(), updated_by: userId },
    });
  }

  private async removePaymentBankCashMovements(tx: PrismaTransactionClient, payment: any, userId: string) {
    const cashMovements = await tx.cash_box_movements.findMany({
      where: {
        OR: [
          { payment_id: payment.id, reference_type: { in: ['payment', 'payment_financial_adjustment'] } },
          { reference_type: { in: ['payment', 'payment_financial_adjustment'] }, reference_id: payment.id },
        ],
        deleted_at: null,
      },
      orderBy: [{ cash_box_id: 'asc' }, { currency_code: 'asc' }, { created_at: 'asc' }],
    });
    const bankOperations = await tx.bank_operations.findMany({
      where: { source_type: 'payment', source_id: payment.id, deleted_at: null },
      select: { id: true },
    });
    const operationIds = bankOperations.map((operation: any) => operation.id);
    const operationMovements = operationIds.length
      ? await tx.bank_account_movements.findMany({
          where: { bank_operation_id: { in: operationIds }, deleted_at: null },
          select: { id: true, bank_account_id: true, amount: true },
        })
      : [];
    const operationMovementIds = new Set(operationMovements.map((movement: any) => movement.id));
    const linkedBankMovements = await tx.bank_account_movements.findMany({
      where: {
        OR: [
          { payment_id: payment.id, reference_type: { in: ['payment', 'payment_financial_adjustment', 'payment_bank_charge'] } },
          { reference_type: { in: ['payment', 'payment_financial_adjustment'] }, reference_id: payment.id },
        ],
        deleted_at: null,
      },
      select: { id: true, bank_account_id: true, bank_operation_id: true, amount: true },
    });
    const standaloneBankMovements = linkedBankMovements.filter((movement: any) => !operationMovementIds.has(movement.id));

    const cashBoxIds = [...new Set<string>(cashMovements.map((movement: any) => movement.cash_box_id))].sort();
    const bankAccountIds = [...new Set<string>([...operationMovements, ...standaloneBankMovements].map((movement: any) => movement.bank_account_id))].sort();
    for (const id of cashBoxIds) await tx.$queryRaw`SELECT id FROM tenant.cash_boxes WHERE id = ${id}::uuid FOR UPDATE`;
    for (const id of bankAccountIds) await tx.$queryRaw`SELECT id FROM tenant.bank_accounts WHERE id = ${id}::uuid FOR UPDATE`;
    for (const movement of cashMovements) {
      await tx.$queryRaw`SELECT id FROM tenant.cash_box_balances WHERE cash_box_id = ${movement.cash_box_id}::uuid AND currency_code = ${movement.currency_code} FOR UPDATE`;
    }

    const bankDeltaByAccount = new Map<string, number>();
    for (const movement of [...operationMovements, ...standaloneBankMovements]) {
      bankDeltaByAccount.set(movement.bank_account_id, (bankDeltaByAccount.get(movement.bank_account_id) ?? 0) + Number(movement.amount));
    }
    for (const [accountId, delta] of bankDeltaByAccount) {
      if (delta <= 0) continue;
      const account = await tx.bank_accounts.findUnique({ where: { id: accountId }, select: { balance: true } });
      if (!account || Number(account.balance) - delta < -0.01) {
        throw new BadRequestException('No se puede anular el pago: el saldo bancario ya no alcanza para retirar el cobro registrado.');
      }
    }
    const cashDeltaByBalance = new Map<string, { cashBoxId: string; currencyCode: string; delta: number }>();
    for (const movement of cashMovements) {
      const key = `${movement.cash_box_id}:${movement.currency_code}`;
      const current = cashDeltaByBalance.get(key) ?? { cashBoxId: movement.cash_box_id, currencyCode: movement.currency_code, delta: 0 };
      current.delta += Number(movement.balance_after) - Number(movement.balance_before);
      cashDeltaByBalance.set(key, current);
    }
    for (const item of cashDeltaByBalance.values()) {
      if (item.delta <= 0) continue;
      const balance = await tx.cash_box_balances.findUnique({
        where: { cash_box_id_currency_code: { cash_box_id: item.cashBoxId, currency_code: item.currencyCode } },
        select: { balance: true },
      });
      if (Number(balance?.balance ?? 0) - item.delta < -0.01) {
        throw new BadRequestException('No se puede anular el cobro: el saldo de caja ya no alcanza para retirar el importe registrado.');
      }
    }

    for (const operation of bankOperations) await this.bankMovements.cancelOperation(operation.id, userId, tx);
    for (const movement of standaloneBankMovements) await this.bankMovements.cancelMovement(movement.id, userId, tx);

    if (cashMovements.length) {
      const now = new Date();
      await tx.cash_box_movements.updateMany({
        where: { id: { in: cashMovements.map((movement: any) => movement.id) }, deleted_at: null },
        data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
      });
      for (const cashBoxId of cashBoxIds) await this.cashBoxes.recalculate(cashBoxId, tx);
      const sessionIds = [...new Set<string>(cashMovements.map((movement: any) => movement.session_id).filter(Boolean))];
      for (const sessionId of sessionIds) {
        const sessionMovements = await tx.cash_box_movements.findMany({
          where: { session_id: sessionId, deleted_at: null },
          select: { balance_before: true, balance_after: true },
        });
        const totals = sessionMovements.reduce((result: { income: number; expenses: number }, movement: any) => {
          const delta = Number(movement.balance_after) - Number(movement.balance_before);
          if (delta >= 0) result.income += delta;
          else result.expenses += Math.abs(delta);
          return result;
        }, { income: 0, expenses: 0 });
        await tx.cash_box_sessions.update({
          where: { id: sessionId },
          data: {
            total_income: totals.income,
            total_expenses: totals.expenses,
            movement_count: sessionMovements.length,
            updated_at: now,
            updated_by: userId,
          },
        });
      }
    }
  }

  // El llamador bloquea el documento y cambia primero el estado o elimina el vínculo
  // en la misma transacción. El importe acumulado anterior puede estar desactualizado.
  private async inspectHistoricalPayment(tx: PrismaTransactionClient, id: string, userId: string) {
    const doc = await tx.documents.findFirst({
      where: { id, deleted_at: null },
      select: { id: true, number: true, status: true, total: true, currency_code: true, exchange_rate: true, party_id: true,
        document_types: { select: { code: true, category: true } }, business_parties: { select: { name: true } } },
    });
    if (!doc) throw new BadRequestException('Comprobante no disponible para regularización');
    const cancelled = await tx.payment_documents.findMany({
      where: { document_id: id, deleted_at: null, payment: { deleted_at: null, status: { in: ['CANCELLED', 'REVERSED'] } } },
      select: { amount_applied: true, payment: { select: { number: true, currency_code: true, exchange_rate: true, party_id: true } } },
    });
    const result = await this.rebuildDocumentPaidAmount(tx, id, userId, true);
    if (!result) throw new BadRequestException('No se pudo calcular el comprobante');
    let cancelledAmount = 0;
    for (const link of cancelled) {
      const currency = doc.currency_code ?? link.payment.currency_code;
      if (link.payment.party_id !== doc.party_id ||
        (currency !== link.payment.currency_code && !this.paymentExchangeRate(link.payment, doc))) {
        throw new BadRequestException('Revisar tercero o cotización del pago anulado');
      }
      cancelledAmount += this.paymentAmountInDocumentCurrency(Number(link.amount_applied), link.payment, doc);
    }
    const difference = Number((result.actual - result.calculated).toFixed(2));
    return {
      id, number: doc.number, type: doc.document_types.code, party: doc.business_parties?.name ?? '',
      currency: doc.currency_code, total: Number(doc.total), actual: result.actual, calculated: result.calculated,
      difference, cancelledPayments: cancelled.map(link => link.payment.number),
      error: doc.status !== 2 || !['INVOICE', 'OPENING_BALANCE'].includes(doc.document_types.category ?? '')
        ? `Estado ${doc.status} o categoría ${doc.document_types.category ?? 'sin definir'} requiere revisión`
        : difference === 0 ? 'El importe pagado ya coincide con las aplicaciones vigentes' : undefined,
      eligible: doc.status === 2 && ['INVOICE', 'OPENING_BALANCE'].includes(doc.document_types.category ?? '') &&
        cancelled.length > 0 && difference > 0 && Math.abs(difference - cancelledAmount) < 0.005,
    };
  }

  async previewHistoricalPayments(cursor?: string) {
    const tx = this.prisma;
    const docs = await tx.documents.findMany({
      where: { deleted_at: null, ...(cursor ? { id: { gt: cursor } } : {}),
        payment_documents: { some: { deleted_at: null, payment: { deleted_at: null, status: { in: ['CANCELLED', 'REVERSED'] } } } } },
      select: { id: true }, orderBy: { id: 'asc' }, take: 51,
    });
    const items: Array<Awaited<ReturnType<PaymentsService['inspectHistoricalPayment']>> | { id: string; eligible: false; error: string }> = [];
    let manualReview = 0;
    for (const doc of docs.slice(0, 50)) {
      try {
        const row = await this.inspectHistoricalPayment(tx, doc.id, '');
        if (row.eligible && row.difference !== 0) items.push(row);
        else if (row.difference !== 0) manualReview++;
      } catch (error) {
        if (!(error instanceof BadRequestException)) throw error;
        manualReview++;
      }
    }
    const diagnostics = !docs.length && !cursor ? {
      cancelledPayments: await tx.payments.count({ where: { deleted_at: null, status: { in: ['CANCELLED', 'REVERSED'] } } }),
      activeLinks: await tx.payment_documents.count({ where: {
        deleted_at: null, payment: { deleted_at: null, status: { in: ['CANCELLED', 'REVERSED'] } },
      } }),
    } : null;
    return { items, manualReview, nextCursor: docs.length > 50 ? docs[49].id : null, diagnostics };
  }

  async repairHistoricalPayments(ids: string[], userId: string) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 ||
      ids.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
      throw new BadRequestException('Seleccioná entre 1 y 50 comprobantes válidos');
    }
    return this.prisma.$transaction(async tx => {
      let corrected = 0;
      for (const id of [...new Set(ids)].sort()) {
        await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${id}::uuid FOR UPDATE`;
        const row = await this.inspectHistoricalPayment(tx, id, userId);
        if (row.difference === 0) continue;
        if (!row.eligible) throw new BadRequestException(`El comprobante #${row.number} requiere revisión manual`);
        await this.rebuildDocumentPaidAmount(tx, id, userId);
        await tx.audit_logs.create({ data: {
          table_name: 'documents', record_id: id, action: 'UPDATE', changed_by: userId,
          request_id: 'historical-payment-repair',
          old_data: { paid_amount: row.actual },
          new_data: { paid_amount: row.calculated, reason: 'Regularización de pagos anulados', payments: row.cancelledPayments },
        } });
        corrected++;
      }
      return { corrected };
    }, { timeout: 30_000, maxWait: 10_000 });
  }

  private async rebuildDocumentPaidAmount(tx: PrismaTransactionClient, documentId: string, userId: string, preview = false) {
    const doc = await tx.documents.findFirst({
      where: { id: documentId, deleted_at: null },
      select: { currency_code: true, exchange_rate: true, converted_paid_amount: true, paid_amount: true },
    });
    if (!doc) throw new BadRequestException('No se puede recalcular un comprobante eliminado');

    let paid = 0;
    const add = (amount: number, source: { currency_code: string; exchange_rate: unknown }) => {
      const from = source.currency_code.toUpperCase();
      const to = doc.currency_code?.toUpperCase() ?? from;
      if (from !== to && (!['ARS', 'USD'].includes(from) || !['ARS', 'USD'].includes(to)
        || !this.paymentExchangeRate(source, doc))) {
        throw new BadRequestException('Falta una cotización válida para reconstruir las imputaciones del comprobante');
      }
      paid += this.paymentAmountInDocumentCurrency(amount, source, doc);
    };

    const take = 250;
    let after: string | undefined;
    while (true) {
      const links = await tx.payment_documents.findMany({
        where: {
          document_id: documentId, deleted_at: null, ...(after && { id: { gt: after } }),
          payment: { deleted_at: null, status: { in: ['CONFIRMED', 'PAID'] } },
        },
        orderBy: { id: 'asc' }, take,
        select: { id: true, amount_applied: true, payment: { select: { currency_code: true, exchange_rate: true } } },
      });
      for (const link of links) add(Number(link.amount_applied), link.payment);
      if (links.length < take) break;
      after = links[links.length - 1].id;
    }

    // Las retenciones de pagos con documentos ya forman parte del importe bruto.
    // Sólo sumar las independientes y las imputadas desde pagos sin documentos.
    after = undefined;
    while (true) {
      const allocations = await tx.withholding_allocations.findMany({
        where: {
          document_id: documentId, ...(after && { id: { gt: after } }),
          withholding: {
            deleted_at: null, status: { in: ['APPLIED', 'CERTIFIED'] },
            OR: [
              { payment_id: null },
              { payment: { deleted_at: null, status: { in: ['CONFIRMED', 'PAID'] }, documents: { none: { deleted_at: null } } } },
            ],
          },
        },
        orderBy: { id: 'asc' }, take,
        select: { id: true, allocated_amount: true, withholding: { select: { currency_code: true, exchange_rate: true } } },
      });
      for (const row of allocations) add(Number(row.allocated_amount), row.withholding);
      if (allocations.length < take) break;
      after = allocations[allocations.length - 1].id;
    }

    const paidAmount = Number(paid.toFixed(2));
    if (preview) return { actual: Number(doc.paid_amount), calculated: paidAmount };
    const rate = doc.currency_code?.toUpperCase() === 'ARS' ? 1 : Number(doc.exchange_rate);
    await tx.documents.update({
      where: { id: documentId },
      data: {
        paid_amount: paidAmount,
        converted_paid_amount: doc.converted_paid_amount == null || rate <= 0
          ? null : Number((paidAmount * rate).toFixed(2)),
        updated_at: new Date(), updated_by: userId,
      },
    });
  }

  private async reverseSideEffects(
    tx: PrismaTransactionClient,
    payment: any,
    userId: string,
    checkAction: 'RETURN_TO_PORTFOLIO' | 'CANCEL' = 'RETURN_TO_PORTFOLIO',
  ) {
    // Retirar los movimientos originales de caja/banco y reconstruir sus saldos.
    // Los cheques conservan su flujo propio y se procesan más abajo.
    await this.removePaymentBankCashMovements(tx, payment, userId);

    // Anular retenciones asociadas
    await tx.withholdings.updateMany({
      where: { payment_id: payment.id, deleted_at: null },
      data: { status: 'CANCELLED', updated_at: new Date(), updated_by: userId },
    });

    const paymentDocs = await tx.payment_documents.findMany({
      where: { payment_id: payment.id, deleted_at: null },
      select: { document_id: true },
    });
    // Una retención de un pago sin documentos puede haberse imputado después desde la cuenta.
    const retained = await tx.withholding_allocations.findMany({
      where: { withholding: { payment_id: payment.id, deleted_at: null } },
      select: { document_id: true },
    });
    const documentIds = [...new Set([...paymentDocs, ...retained].map(row => row.document_id))].sort();
    for (const documentId of documentIds) {
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${documentId}::uuid FOR UPDATE`;
      await this.rebuildDocumentPaidAmount(tx, documentId, userId);
    }

    // Revert linked checks
    if (payment.payment_method === 'CHECK' || (payment.payment_method === 'MIXED' && payment.tenders?.some((tender: any) => tender.method === 'CHECK'))) {
      await this.reverseLinkedChecks(tx, payment, userId, checkAction);
    }

    // Quitar de la cuenta corriente todas las entradas vinculadas al pago.
    // El pago anulado conserva la trazabilidad; la cuenta muestra sólo deuda real.
    if (payment.party_id) {
      const entries = await tx.current_account_entries.findMany({
        where: { payment_id: payment.id, deleted_at: null },
        orderBy: { created_at: 'asc' },
      });

      const entriesByAccount = new Map<string, typeof entries>();
      for (const entry of entries) {
        const accountEntries = entriesByAccount.get(entry.current_account_id) ?? [];
        accountEntries.push(entry);
        entriesByAccount.set(entry.current_account_id, accountEntries);
      }

      for (const [accountId, accountEntries] of entriesByAccount) {
        const removedDelta = accountEntries.reduce(
          (sum, entry) => sum + Number(entry.balance_after) - Number(entry.balance_before),
          0,
        );
        const account = await tx.current_accounts.findUnique({
          where: { id: accountId },
          select: { balance: true },
        });
        if (!account) continue;

        await tx.current_account_entries.updateMany({
          where: { id: { in: accountEntries.map((entry) => entry.id) } },
          data: { deleted_at: new Date(), deleted_by: userId, updated_at: new Date(), updated_by: userId },
        });
        await tx.current_accounts.update({
          where: { id: accountId },
          data: { balance: Number(account.balance) - removedDelta, updated_at: new Date() },
        });
        await recalculateCurrentAccountLedger(tx, accountId);
      }
    }

    const hrEntries = await tx.hr_account_entries.findMany({
      where: { reference_type: 'payment', reference_id: payment.id, deleted_at: null },
    });
    for (const entry of hrEntries) {
      if (payment.payment_method === 'PAYROLL_DEDUCTION' && entry.type === 'PAYROLL_DEDUCTION') {
        const account = await tx.hr_accounts.findUnique({ where: { id: entry.hr_account_id } });
        if (!account) continue;
        const removedDelta = Number(entry.balance_after) - Number(entry.balance_before);
        const now = new Date();
        await tx.hr_account_entries.update({
          where: { id: entry.id },
          data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
        });
        await tx.hr_accounts.update({
          where: { id: account.id },
          data: { balance: Number(account.balance) - removedDelta, updated_at: now, updated_by: userId },
        });
        continue;
      }

      if (entry.type !== 'PAYMENT') continue;
      const alreadyReversed = await tx.hr_account_entries.findFirst({
        where: { reference_type: 'payment_reversal', reference_id: entry.id, deleted_at: null },
        select: { id: true },
      });
      if (alreadyReversed) continue;
      const account = await tx.hr_accounts.findUnique({ where: { id: entry.hr_account_id } });
      if (!account) continue;
      const before = Number(account.balance);
      const after = before + Number(entry.amount);
      await tx.hr_account_entries.create({
        data: {
          hr_account_id: account.id,
          type: 'PAYMENT',
          amount: entry.amount,
          currency_code: entry.currency_code,
          exchange_rate: entry.exchange_rate,
          rate_type: entry.rate_type,
          converted_amount: entry.converted_amount,
          balance_before: before,
          balance_after: after,
          description: `Reversión de pago #${payment.number} · Vale`,
          reference_type: 'payment_reversal',
          reference_id: entry.id,
          date: new Date(),
          created_by: userId,
        },
      });
      await tx.hr_accounts.update({
        where: { id: account.id },
        data: { balance: after, updated_at: new Date(), updated_by: userId },
      });
    }

    for (const pd of paymentDocs) {
      const document = await tx.documents.findUnique({
        where: { id: pd.document_id },
        include: { document_types: { select: { category: true } } },
      });
      if (document?.document_types?.category !== 'VALE' || !payment.party_id) continue;
      const match = document.descrip?.match(/Vale #(\d+)/);
      if (!match) continue;
      const vale = await tx.hr_vales.findFirst({
        where: { party_id: payment.party_id, number: Number(match[1]), deleted_at: null, OR: [{ party_type: 'EMPLOYEE' }, { party_type: 'PARTNER', type: { in: ['SUELDO', 'ADELANTO', 'EXTRAS', 'COMISION'] } }] },
      });
      if (!vale || vale.status === 'CANCELLED') continue;
      const fullyPaid = Number(document.paid_amount) >= Number(document.total) - 0.01;
      await tx.hr_vales.update({
        where: { id: vale.id },
        data: { status: fullyPaid ? 'PAID' : 'CONFIRMED', paid_at: fullyPaid ? vale.paid_at : null, updated_at: new Date(), updated_by: userId },
      });
    }
  }

  private async reverseLinkedChecks(
    tx: PrismaTransactionClient,
    payment: any,
    userId: string,
    checkAction: 'RETURN_TO_PORTFOLIO' | 'CANCEL' = 'RETURN_TO_PORTFOLIO',
  ) {
    const [directChecks, paymentCheckLinks] = await Promise.all([
      tx.checks.findMany({
        where: { payment_id: payment.id, deleted_at: null },
        select: { id: true },
      }),
      tx.payment_checks.findMany({ where: { payment_id: payment.id }, select: { check_id: true } }),
    ]);
    const checkIds = [...new Set([
      ...directChecks.map((check: any) => check.id),
      ...paymentCheckLinks.map((link: any) => link.check_id),
    ])];
    const checks = checkIds.length
      ? await tx.checks.findMany({ where: { id: { in: checkIds }, deleted_at: null } })
      : [];

    for (const check of checks) {
      if (check.is_own) {
        // Revertir únicamente si el cheque llegó a generar un débito real. Un
        // cheque confirmado pero todavía no vencido no afectó el banco.
        if (check.bank_account_company_id && check.bank_account_external_id && check.status === 'CLEARED') {
          const sourceCompanyId = this.getCompanyId();
          if (!sourceCompanyId) throw new BadRequestException('No se pudo resolver la empresa del cheque');
          await this.intercompanyTreasury.validateCanReverseUsage(sourceCompanyId, 'check', check.id);
          await this.intercompanyTreasury.reverseUsage(sourceCompanyId, 'check', check.id, userId);
        } else if (check.bank_account_id) {
          const issuedMovement = await tx.bank_account_movements.findFirst({
            where: {
              reference_type: 'check',
              reference_id: check.id,
              type: 'CHECK_ISSUED',
              deleted_at: null,
            },
            orderBy: { created_at: 'desc' },
          });
          const bankAccount = await tx.bank_accounts.findUnique({
            where: { id: check.bank_account_id },
          });

          if (bankAccount && issuedMovement) {
            const currentBalance = Number(bankAccount.balance);
            const originalDelta = Number(issuedMovement.balance_after) - Number(issuedMovement.balance_before);
            const reversalAmount = -originalDelta;
            const balanceAfter = currentBalance + reversalAmount;

            await tx.bank_account_movements.create({
              data: {
                bank_account_id: check.bank_account_id,
                type: 'ADJUSTMENT',
                amount: reversalAmount,
                currency_code: check.currency_code,
                exchange_rate: check.exchange_rate,
                rate_type: check.rate_type,
                converted_amount: check.converted_amount,
                balance_before: currentBalance,
                balance_after: balanceAfter,
                description: `Reversión de cheque propio #${check.check_number} en pago #${payment.number}`,
                reference_type: 'check_reversal',
                reference_id: check.id,
                payment_id: payment.id,
                date: new Date(),
                created_by: userId,
              },
            });

            await tx.bank_accounts.update({
              where: { id: check.bank_account_id },
              data: { balance: balanceAfter, updated_at: new Date() },
            });
            await recalculateBankAccountLedger(tx, check.bank_account_id);
          }
        }

        // El usuario decide si el cheque vuelve a estar disponible o queda
        // cancelado junto con el pago ingresado por error.
        await tx.checks.update({
          where: { id: check.id },
          data: {
            status: checkAction === 'CANCEL' ? 'CANCELLED' : 'PENDING',
            confirmed_by: null,
            confirmed_at: null,
            updated_at: new Date(),
            updated_by: userId,
          },
        });
      } else {
        // Anular un cobro no cambia el estado físico/bancario del cheque.
        if (payment.type === 'COLLECTION') continue;
        // Si el cheque ya se acreditó en banco, su movimiento es independiente
        // del pago asociado y no se devuelve a cartera al anular ese vínculo.
        if (check.deposit_date || check.bank_account_id || check.bank_account_external_id) continue;
        // Revertir estado del cheque de tercero según la decisión tomada al
        // anular. Al devolverlo a cartera recupera el valor físico completo.
        await tx.checks.update({
          where: { id: check.id },
          data: {
            status: checkAction === 'CANCEL' ? 'CANCELLED' : 'PENDING',
            clearing_date: null,
            available_amount: checkAction === 'CANCEL' ? 0 : Number(check.amount),
            updated_at: new Date(),
            updated_by: userId,
          },
        });

        // La relación payment_checks conserva el historial de qué cheque se
        // usó en este pago; checks.payment_id es la reserva vigente y se libera.
      }
    }
  }

  // ═══════════════════════════════════════════
  // APPLY ADVANCE — vincula anticipo a factura
  // ═══════════════════════════════════════════

  async applyAdvance(
    paymentId: string,
    dto: {
      document_id?: string;
      amount?: number;
      applications?: Array<{ document_id: string; amount: number }>;
    },
    userId: string,
    transactionClient?: any,
  ) {
    if (dto.applications?.length && (dto.document_id || dto.amount != null)) {
      throw new BadRequestException('Enviá aplicaciones múltiples o una aplicación individual, no ambas formas');
    }
    const requestedApplications = dto.applications?.length
      ? dto.applications
      : dto.document_id && dto.amount != null
        ? [{ document_id: dto.document_id, amount: dto.amount }]
        : [];
    if (requestedApplications.length === 0 || requestedApplications.length > 20) {
      throw new BadRequestException('Indicá entre 1 y 20 documentos para aplicar el anticipo');
    }
    const normalizedApplications = requestedApplications.map((application) => ({
      document_id: application.document_id.toLowerCase(),
      amount: Number(application.amount),
    }));
    if (new Set(normalizedApplications.map((application) => application.document_id)).size !== normalizedApplications.length) {
      throw new BadRequestException('No repitas un documento en la misma aplicación');
    }

    const apply = async (tx: any) => {
      await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${paymentId}::uuid FOR UPDATE`;
      const payment = await tx.payments.findUnique({ where: { id: paymentId } });
      if (!payment || payment.deleted_at) throw new NotFoundException('Pago no encontrado');
      if (payment.status !== 'CONFIRMED' && payment.status !== 'PAID') {
        throw new BadRequestException('Solo se pueden asociar documentos a pagos confirmados o pagados');
      }
      const isAdvance = payment.payment_mode === 'ADVANCE';
      const isUnassignedNormalPayment = payment.payment_mode === 'NORMAL' && !payment.source_document_id;
      if (!isAdvance && !isUnassignedNormalPayment) {
        throw new BadRequestException('Este movimiento no tiene un saldo disponible para asociar');
      }
      if (isUnassignedNormalPayment) {
        const existingApplications = await tx.payment_documents.count({ where: { payment_id: paymentId, deleted_at: null } });
        if (existingApplications > 0) {
          throw new BadRequestException('Este pago ya tiene documentos asociados; la asociación asistida solo está disponible cuando no tiene ninguno');
        }
        const activeWithholdings = await tx.withholdings.count({ where: { payment_id: paymentId, deleted_at: null } });
        if (activeWithholdings > 0) {
          throw new BadRequestException('Este pago tiene retenciones y no se puede calcular automáticamente el saldo disponible para asociar');
        }
      }
      const followup = isAdvance ? await tx.payment_advance_followups?.findUnique({ where: { payment_id: paymentId } }) : null;
      if (isAdvance && isAdvanceReserved(followup)) {
        throw new BadRequestException('El anticipo esta reservado o en revision. Habilitalo como disponible antes de aplicarlo');
      }
      if (payment.party_id) {
        await tx.$queryRaw`SELECT id FROM tenant.current_accounts WHERE party_id = ${payment.party_id}::uuid AND deleted_at IS NULL FOR UPDATE`;
      }
      if (payment.source_document_id) {
        await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${payment.source_document_id}::uuid FOR UPDATE`;
        const sourceBalance = await tx.documents.findFirst({
          where: { id: payment.source_document_id, deleted_at: null },
          include: { document_types: { select: { category: true, direction: true } } },
        });
        if (!sourceBalance || sourceBalance.status !== 2
          || sourceBalance.document_types?.category !== 'OPENING_BALANCE'
          || Number(sourceBalance.document_types?.direction) !== -1
          || Number(sourceBalance.total) >= 0
          || sourceBalance.party_id !== payment.party_id
          || sourceBalance.currency_code?.toUpperCase() !== payment.currency_code?.toUpperCase()) {
          throw new BadRequestException('El saldo inicial a favor ya no está disponible para aplicar');
        }
      }

      // Bloquea en orden estable para evitar carreras y deadlocks cuando dos
      // aplicaciones incluyen varios comprobantes.
      for (const documentId of normalizedApplications.map((application) => application.document_id).sort()) {
        await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${documentId}::uuid FOR UPDATE`;
      }
      const documents: any[] = await tx.documents.findMany({
        where: { id: { in: normalizedApplications.map((application) => application.document_id) } },
        include: {
          document_types: { select: { category: true, direction: true, affects_payment: true } },
          commercial_operation: {
            select: {
              id: true,
              payment_document_basis: true,
              ordered_total: true,
              paid_total: true,
            },
          },
        },
      });
      const documentsById = new Map<string, any>(documents.map((document) => [document.id, document]));
      if (documentsById.size !== normalizedApplications.length) throw new NotFoundException('Documento no encontrado');
      for (const document of documents) {
        if (document.deleted_at) throw new NotFoundException('Documento no encontrado');
        if (document.party_id !== payment.party_id) {
          throw new BadRequestException('Todos los documentos deben pertenecer al mismo tercero del anticipo');
        }
      }

      const operationIds: string[] = [...new Set<string>(documents
        .filter((document) => payment.type === 'COLLECTION'
          && ['ORDER', 'INVOICE'].includes(document.document_types?.category ?? '')
          && document.commercial_operation?.id)
        .map((document) => document.commercial_operation!.id))].sort();
      for (const operationId of operationIds) {
        await tx.$queryRaw`SELECT id FROM tenant.commercial_operations WHERE id = ${operationId}::uuid FOR UPDATE`;
      }

      const refreshedOperations = new Map<string, any>();
      for (const operationId of operationIds) {
        refreshedOperations.set(operationId, await this.commercialFlow.refresh(operationId, tx));
      }

      const operationCredits: Map<string, number> = payment.type === 'COLLECTION' && operationIds.length
        ? await getSalesCreditNoteTotalsByOperation(tx, operationIds)
        : new Map<string, number>();
      const invoiceIds: string[] = normalizedApplications
        .map((application) => documentsById.get(application.document_id)!)
        .filter((document) => document.document_types?.category === 'INVOICE')
        .map((document) => document.id);
      const invoiceCredits: Map<string, number> = invoiceIds.length
        ? payment.type === 'COLLECTION'
          ? await getSalesCreditNoteTotalsByInvoice(tx, invoiceIds)
          : await getPurchaseCreditNoteTotalsByInvoice(tx, invoiceIds)
        : new Map<string, number>();
      const documentAdjustments = await getDocumentBalanceAdjustmentTotals(tx, documents.map(document => document.id));

      const paymentCurrency = payment.currency_code?.toUpperCase();
      const plans: Array<{
        document: any;
        category: string | undefined;
        operation: any;
        requestedAmount: number;
        amountInDocumentCurrency: number;
      }> = normalizedApplications.map((application) => {
        const document = documentsById.get(application.document_id)!;
        const category = document.document_types?.category;
        const direction = Number(document.document_types?.direction);
        const operation = ['ORDER', 'INVOICE'].includes(category ?? '') && document.commercial_operation?.id
          ? refreshedOperations.get(document.commercial_operation.id) ?? document.commercial_operation
          : null;
        const isEligibleStatus = category === 'ORDER'
          ? [2, 5].includes(Number(document.status))
          : Number(document.status) === 2;
        if (!isEligibleStatus) {
          throw new BadRequestException('Solo se pueden aplicar anticipos a documentos confirmados');
        }

        if (category === 'OPENING_BALANCE') {
          const expectedDirection = payment.type === 'COLLECTION' ? 1 : -1;
          if (direction !== expectedDirection) {
            throw new BadRequestException('El saldo inicial no corresponde al tipo de cobro o pago');
          }
        } else if (payment.type === 'COLLECTION') {
          if (direction !== 1 || !['ORDER', 'INVOICE'].includes(category ?? '')) {
            throw new BadRequestException('El anticipo de cobro debe aplicarse a una OV, factura o saldo inicial de venta');
          }
          const basis = operation?.payment_document_basis;
          if (basis && ((category === 'ORDER' && !['ORDER', 'BOTH'].includes(basis))
            || (category === 'INVOICE' && basis !== 'INVOICE'))) {
            throw new BadRequestException('El documento no corresponde a la base de pagos configurada para el circuito de ventas');
          }
          if (!operation && !document.document_types?.affects_payment) {
            throw new BadRequestException('El documento no está configurado para afectar pagos');
          }
        } else if (payment.type === 'PAYMENT') {
          if (direction !== -1 || category !== 'INVOICE' || !document.document_types?.affects_payment) {
            throw new BadRequestException('El anticipo de pago debe aplicarse a una factura de compra o saldo inicial que afecte pagos');
          }
        } else {
          throw new BadRequestException('El tipo de anticipo no permite aplicar estos documentos');
        }

        const isOrder = category === 'ORDER' && Boolean(operation);
        const total = isOrder ? Number(operation!.ordered_total) : Number(document.total);
        const paid = isOrder ? Number(operation!.paid_total) : Number(document.paid_amount);
        const credited = isOrder
          ? operationCredits.get(operation!.id) ?? 0
          : category === 'INVOICE' ? invoiceCredits.get(document.id) ?? 0 : 0;
        const adjusted = documentAdjustments.get(document.id) ?? 0;
        const documentPending = Math.max(0, total - paid - credited - adjusted);
        if (documentPending <= 0.01) throw new BadRequestException('Uno de los documentos seleccionados ya está saldado');

        const documentCurrency = (document.currency_code ?? payment.currency_code)?.toUpperCase();
        if (paymentCurrency !== documentCurrency) {
          const isSupportedCurrencyPair = ['ARS', 'USD'].includes(paymentCurrency ?? '')
            && ['ARS', 'USD'].includes(documentCurrency ?? '');
          if (!isSupportedCurrencyPair) {
            throw new BadRequestException(`No hay una conversión configurada entre ${documentCurrency} y ${paymentCurrency}`);
          }
          if (!this.paymentExchangeRate(payment, document)) {
            throw new BadRequestException('Falta una cotización válida en el anticipo o en uno de los documentos para aplicar entre monedas');
          }
        }

        const rawRequestedAmount = Number(application.amount);
        if (!Number.isFinite(rawRequestedAmount) || rawRequestedAmount <= 0) {
          throw new BadRequestException('Cada importe a aplicar debe ser mayor a cero');
        }
        const requestedAmount = Number(rawRequestedAmount.toFixed(2));
        const pendingInPaymentCurrency = this.documentAmountInPaymentCurrency(documentPending, document, payment);
        if (requestedAmount > pendingInPaymentCurrency + 0.001) {
          throw new BadRequestException(`El importe aplicado a ${category === 'OPENING_BALANCE' ? 'un saldo inicial' : 'un documento'} excede su saldo pendiente (${pendingInPaymentCurrency} ${payment.currency_code})`);
        }
        const amountInDocumentCurrency = this.paymentAmountInDocumentCurrency(requestedAmount, payment, document);
        if (amountInDocumentCurrency > documentPending + 0.001) {
          throw new BadRequestException('Un importe convertido supera el saldo pendiente del documento');
        }

        return { document, category, operation, requestedAmount, amountInDocumentCurrency };
      });

      const requestedTotal = Number(plans.reduce((sum, plan) => sum + plan.requestedAmount, 0).toFixed(2));
      const applied = await tx.payment_documents.aggregate({
        _sum: { amount_applied: true },
        where: { payment_id: paymentId, deleted_at: null },
      });
      const totalApplied = applied._sum.amount_applied?.toNumber() ?? 0;
      const available = payment.amount.toNumber() - totalApplied;
      if (requestedTotal > available + 0.001) {
        throw new BadRequestException(
          `El total solicitado (${requestedTotal}) excede el saldo disponible (${available}) del anticipo`,
        );
      }

      // Los anticipos mantienen un movimiento por su saldo disponible. Un pago
      // normal ya impactó la cuenta corriente y los fondos al confirmarse.
      if (isAdvance) await this.syncAdvanceCurrentAccountEntry(tx, payment, userId, available);

      for (const plan of plans) {
        const { document, category, requestedAmount, amountInDocumentCurrency } = plan;
        const existingLink = await tx.payment_documents.findUnique({
          where: { payment_id_document_id: { payment_id: paymentId, document_id: document.id } },
        });
        if (existingLink) {
          await tx.payment_documents.update({
            where: { id: existingLink.id },
            data: {
              amount_applied: existingLink.deleted_at ? requestedAmount : { increment: requestedAmount },
              deleted_at: null,
              deleted_by: null,
              updated_at: new Date(),
              updated_by: userId,
            },
          });
        } else {
          await tx.payment_documents.create({
            data: {
              payment_id: paymentId,
              document_id: document.id,
              amount_applied: requestedAmount,
              created_by: userId,
            },
          });
        }

        await tx.documents.update({
          where: { id: document.id },
          data: {
            paid_amount: { increment: amountInDocumentCurrency },
            ...(document.converted_paid_amount != null && document.currency_code?.toUpperCase() === 'ARS'
              ? { converted_paid_amount: { increment: amountInDocumentCurrency } }
              : document.converted_paid_amount != null && document.exchange_rate != null
                ? { converted_paid_amount: { increment: Number((amountInDocumentCurrency * Number(document.exchange_rate)).toFixed(2)) } }
                : {}),
            updated_at: new Date(),
            updated_by: userId,
          },
        });

        if (isAdvance && payment.party_id && !payment.source_document_id) {
          const documentLabel = category === 'OPENING_BALANCE'
            ? 'saldo inicial'
            : category === 'ORDER' ? 'orden de venta' : 'factura';
          await this.currentAccountsService.addEntry(
            {
              party_id: payment.party_id,
              party_type: payment.party_type ?? (payment.type === 'COLLECTION' ? 'CUSTOMER' : 'SUPPLIER'),
              currency_code: payment.currency_code,
              type: payment.type,
              amount: requestedAmount,
              exchange_rate: this.paymentExchangeRate(payment, document) ?? undefined,
              rate_type: payment.rate_type ?? document.rate_type ?? undefined,
              description: `A cuenta #${payment.number} aplicado a ${documentLabel}`,
              reference_type: 'payment_advance_application',
              reference_id: document.id,
              payment_id: paymentId,
              // Asociar el anticipo no cambia cuándo se realizó el pago. La
              // imputación conserva la fecha original y created_at deja la
              // fecha técnica en la que se hizo la asociación.
              date: payment.date instanceof Date ? payment.date.toISOString().split('T')[0] : payment.date,
            },
            userId,
            tx,
          );
        }
      }

      // La imputación ya genera su movimiento de cobro/pago. Reducimos en la
      // misma proporción el crédito disponible del anticipo para no duplicar
      // el efecto sobre la cuenta corriente.
      if (isAdvance) await this.syncAdvanceCurrentAccountEntry(tx, payment, userId, available - requestedTotal);
      if (isAdvance && available - requestedTotal <= 0.01) {
        await tx.user_notifications?.deleteMany({ where: { type: 'ADVANCE_REMINDER', target_id: paymentId } });
        await tx.payment_advance_followups?.updateMany({ where: { payment_id: paymentId }, data: { eligible_since: null } });
      }

      for (const operationId of operationIds) {
        await this.commercialFlow.refresh(operationId, tx);
      }

      // Retornar pago actualizado
      return tx.payments.findUnique({
        where: { id: paymentId },
        include: {
          party: { select: { id: true, name: true } },
          documents: {
            where: { deleted_at: null },
            include: {
              document: { select: { id: true, number: true, total: true, paid_amount: true } },
            },
          },
        },
      });
    };
    return transactionClient ? apply(transactionClient) : this.prisma.$transaction(apply);
  }

  // ═══════════════════════════════════════════
  // REMOVE ADVANCE APPLICATION — desvincula anticipo de factura
  // ═══════════════════════════════════════════

  async removeAdvanceApplication(paymentId: string, documentId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${paymentId}::uuid FOR UPDATE`;
      const payment = await tx.payments.findUnique({ where: { id: paymentId } });
      if (!payment || payment.deleted_at) throw new NotFoundException('Pago no encontrado');
      if (payment.status !== 'CONFIRMED' && payment.status !== 'PAID') {
        throw new BadRequestException('Solo se pueden modificar aplicaciones de pagos confirmados o pagados');
      }
      const isAdvance = payment.payment_mode === 'ADVANCE';
      if (!isAdvance && (payment.payment_mode !== 'NORMAL' || payment.source_document_id)) {
        throw new BadRequestException('Este movimiento no tiene aplicaciones modificables');
      }
      if (!isAdvance) {
        const activeWithholdings = await tx.withholdings.count({ where: { payment_id: paymentId, deleted_at: null } });
        if (activeWithholdings > 0) {
          throw new BadRequestException('No se pueden modificar las asociaciones de un pago con retenciones');
        }
      }
      if (payment.party_id) {
        await tx.$queryRaw`SELECT id FROM tenant.current_accounts WHERE party_id = ${payment.party_id}::uuid FOR UPDATE`;
      }
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${documentId}::uuid FOR UPDATE`;
      const link = await tx.payment_documents.findFirst({
        where: { payment_id: paymentId, document_id: documentId, deleted_at: null },
      });
      if (!link) throw new NotFoundException('No existe aplicación de este anticipo a este documento');
      const linkedDocumentsCount = await tx.payment_documents.count({
        where: { payment_id: paymentId, deleted_at: null },
      });
      const document = await tx.documents.findUnique({
        where: { id: documentId },
        select: {
          id: true,
          commercial_operation_id: true,
        },
      });
      if (!document) throw new NotFoundException('Documento no encontrado');
      if (payment.type === 'COLLECTION' && document.commercial_operation_id) {
        await tx.$queryRaw`SELECT id FROM tenant.commercial_operations WHERE id = ${document.commercial_operation_id}::uuid FOR UPDATE`;
      }
      await tx.payment_documents.delete({ where: { id: link.id } });
      await this.rebuildDocumentPaidAmount(tx, documentId, userId);

      let applicationEntries = !isAdvance || payment.source_document_id ? [] : await tx.current_account_entries.findMany({
        where: {
          payment_id: paymentId,
          reference_type: { in: ['payment_advance_application', 'exchange_difference'] },
          reference_id: documentId,
          deleted_at: null,
        },
      });
      if (isAdvance && !payment.source_document_id && !applicationEntries.length && linkedDocumentsCount === 1) {
        // Compatibilidad con anticipos aplicados antes de registrar cada
        // imputación en una entrada de cuenta corriente identificable.
        applicationEntries = await tx.current_account_entries.findMany({
          where: { payment_id: paymentId, reference_type: 'payment', deleted_at: null },
        });
      } else if (isAdvance && !payment.source_document_id && !applicationEntries.length && linkedDocumentsCount > 1) {
        const legacyEntries = await tx.current_account_entries.count({
          where: { payment_id: paymentId, reference_type: 'payment', deleted_at: null },
        });
        if (legacyEntries > 0) {
          throw new BadRequestException('No se puede identificar con seguridad el movimiento de cuenta corriente de esta aplicación antigua');
        }
      }

      const entriesByAccount = new Map<string, typeof applicationEntries>();
      for (const entry of applicationEntries) {
        const rows = entriesByAccount.get(entry.current_account_id) ?? [];
        rows.push(entry);
        entriesByAccount.set(entry.current_account_id, rows);
      }
      for (const [accountId, entries] of entriesByAccount) {
        const removedDelta = entries.reduce(
          (sum, entry) => sum + Number(entry.balance_after) - Number(entry.balance_before),
          0,
        );
        const now = new Date();
        await tx.current_account_entries.updateMany({
          where: { id: { in: entries.map(entry => entry.id) } },
          data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
        });
        await tx.current_accounts.update({
          where: { id: accountId },
          data: { balance: { decrement: removedDelta }, updated_at: now, updated_by: userId },
        });
        await recalculateCurrentAccountLedger(tx, accountId);
      }

      if (payment.party_id) {
        const appliedAfterRemoval = await tx.payment_documents.aggregate({
          _sum: { amount_applied: true },
          where: { payment_id: paymentId, deleted_at: null },
        });
        const availableAfterRemoval = Math.max(
          0,
          payment.amount.toNumber() - (appliedAfterRemoval._sum.amount_applied?.toNumber() ?? 0),
        );
        if (isAdvance) await this.syncAdvanceCurrentAccountEntry(tx, payment, userId, availableAfterRemoval);
      }

      if (payment.type === 'COLLECTION' && document.commercial_operation_id) {
        await this.commercialFlow.refresh(document.commercial_operation_id, tx);
      }

      // Retornar pago actualizado
      return tx.payments.findUnique({
        where: { id: paymentId },
        include: {
          party: { select: { id: true, name: true } },
          documents: {
            include: {
              document: { select: { id: true, number: true, total: true, paid_amount: true } },
            },
          },
        },
      });
    });
  }

  // ═══════════════════════════════════════════
  // FIND ADVANCE AVAILABLE — anticipos con saldo disponible
  // ═══════════════════════════════════════════

  async findAdvanceAvailable(partyId?: string) {
    const where: Record<string, any> = {
      payment_mode: 'ADVANCE',
      status: { in: ['CONFIRMED', 'PAID'] },
      deleted_at: null,
    };
    if (partyId) where.party_id = partyId;

    const payments = await this.prisma.payments.findMany({
      where,
      orderBy: { date: 'asc' },
      include: {
        party: { select: { id: true, name: true } },
        advance_followup: true,
      },
    });

    const results: Array<{
      id: string;
      number: number;
      date: Date;
      amount: number;
      available: number;
      currency_code: string;
      party_id: string | null;
      party_name: string | null;
    }> = [];

    // Batch aggregate to avoid N+1 queries
    const paymentIds = payments.map((p) => p.id);
    const aggregates =
      paymentIds.length > 0
        ? await this.prisma.payment_documents.groupBy({
            by: ['payment_id'],
            _sum: { amount_applied: true },
            where: { payment_id: { in: paymentIds }, deleted_at: null },
          })
        : [];
    const appliedMap = new Map<string, number>(
      aggregates.map((a) => [a.payment_id, a._sum.amount_applied?.toNumber() ?? 0]),
    );

    for (const p of payments) {
      if (isAdvanceReserved((p as any).advance_followup)) continue;
      const totalApplied = appliedMap.get(p.id) ?? 0;
      const available = p.amount.toNumber() - totalApplied;

      if (available > 0) {
        results.push({
          id: p.id,
          number: p.number,
          date: p.date,
          amount: p.amount.toNumber(),
          available,
          currency_code: p.currency_code,
          party_id: p.party_id,
          party_name: p.party?.name ?? null,
        });
      }
    }

    return results;
  }

  /** Genera un anticipo no monetario desde un saldo inicial acreedor de proveedor. */
  async createOpeningBalanceAdvance(documentId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${documentId}::uuid FOR UPDATE`;
      const document = await tx.documents.findFirst({
        where: { id: documentId, deleted_at: null },
        include: {
          document_types: { select: { category: true, direction: true } },
          business_parties: {
            select: {
              id: true,
              type: true,
              name: true,
              roles: { where: { active: true }, select: { role: true } },
            },
          },
        },
      });
      if (!document) throw new NotFoundException('Saldo inicial no encontrado');
      if (document.status !== 2
        || document.document_types?.category !== 'OPENING_BALANCE'
        || Number(document.document_types?.direction) !== -1
        || Number(document.total) >= 0) {
        throw new BadRequestException('Solo se puede usar como crédito un saldo inicial confirmado a favor del proveedor');
      }
      if (!document.party_id || !document.business_parties) {
        throw new BadRequestException('El saldo inicial debe estar asociado a un proveedor');
      }
      const payablePartyTypes = new Set(['SUPPLIER', 'SERVICE_PROVIDER', 'UTILITY', 'FINANCIAL', 'TAX_AUTHORITY']);
      if (!payablePartyTypes.has(document.business_parties.type)
        && !document.business_parties.roles.some((role) => payablePartyTypes.has(role.role))) {
        throw new BadRequestException('El tercero del saldo inicial no está habilitado como proveedor o entidad pagable');
      }

      const existing = await tx.payments.findUnique({ where: { source_document_id: document.id } });
      if (existing) {
        if (existing.deleted_at || ['CANCELLED', 'REVERSED'].includes(existing.status)) {
          throw new BadRequestException('Este saldo inicial ya tuvo un crédito a cuenta anulado; revisá su historial antes de volver a habilitarlo');
        }
        return existing;
      }

      const amount = Math.max(0, Math.abs(Number(document.total)) - Math.max(0, Number(document.paid_amount ?? 0)));
      if (!Number.isFinite(amount) || amount <= 0.01) {
        throw new BadRequestException('El saldo inicial no tiene crédito disponible para aplicar');
      }
      const currencyCode = document.currency_code?.trim().toUpperCase();
      if (!currencyCode) throw new BadRequestException('El saldo inicial no tiene moneda');

      const lastPayment = await tx.payments.aggregate({ _max: { number: true } });
      const now = new Date();
      return tx.payments.create({
        data: {
          number: (lastPayment._max.number ?? 0) + 1,
          type: 'PAYMENT',
          payment_mode: 'ADVANCE',
          payment_method: 'ACCOUNT_CREDIT',
          date: document.date,
          party_id: document.party_id,
          party_type: document.business_parties.type ?? 'SUPPLIER',
          source_document_id: document.id,
          amount,
          currency_code: currencyCode,
          exchange_rate: document.exchange_rate,
          rate_type: document.rate_type,
          converted_amount: document.converted_total == null
            ? null
            : Math.max(0, Math.abs(Number(document.converted_total)) - Math.max(0, Math.abs(Number(document.converted_paid_amount ?? 0)))),
          description: `Saldo inicial a favor · ${document.business_parties.name} · #${document.number}`,
          status: 'CONFIRMED',
          confirmed_at: now,
          confirmed_by: userId,
          created_by: userId,
        },
      });
    }, { timeout: 15_000 });
  }

  // ═══════════════════════════════════════════
  // FIND PARTY BY NAME OR TAX ID
  // ═══════════════════════════════════════════

  async findPartyByNameOrTaxId(name: string, taxId: string) {
    if (taxId) {
      const byTaxId = await this.prisma.business_parties.findFirst({
        where: { tax_id: taxId, deleted_at: null },
      });
      if (byTaxId) return byTaxId;
    }

    if (name) {
      const byName = await this.prisma.business_parties.findFirst({
        where: { name: { contains: name, mode: 'insensitive' }, deleted_at: null },
      });
      if (byName) return byName;
    }

    return null;
  }
}
