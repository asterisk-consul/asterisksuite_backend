import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { recalculateBankAccountLedger } from '../bank-accounts/bank-account-ledger';

type PrismaLike = any;

export type BankMovementTypeValue =
  | 'OPENING_BALANCE'
  | 'DEPOSIT'
  | 'WITHDRAWAL'
  | 'TRANSFER'
  | 'PAYMENT'
  | 'COLLECTION'
  | 'CHECK_ISSUED'
  | 'CHECK_RECEIVED'
  | 'FEE'
  | 'INTEREST'
  | 'TAX'
  | 'RETENTION'
  | 'ADJUSTMENT';

export type BankMovementNatureValue = 'DEBIT' | 'CREDIT';

export type BankOperationTypeValue =
  | 'MANUAL'
  | 'PAYMENT'
  | 'COLLECTION'
  | 'CARD_SETTLEMENT'
  | 'ACCOUNT_TRANSFER'
  | 'CHECK'
  | 'CASH_TRANSFER'
  | 'HR_VALE'
  | 'INVESTMENT';

export interface OpenOperationInput {
  bankAccountId: string;
  operationType: BankOperationTypeValue;
  sourceType?: string | null;
  sourceId?: string | null;
  date?: Date;
  currencyCode: string;
  description?: string | null;
  reference?: string | null;
  userId?: string | null;
}

export interface AddMovementInput {
  bankAccountId: string;
  conceptId?: string | null;
  type: BankMovementTypeValue;
  nature?: BankMovementNatureValue | null;
  amount: number;
  baseAmount?: number | null;
  taxAmount?: number | null;
  totalAmount?: number | null;
  currencyCode: string;
  exchangeRate?: number | null;
  rateType?: string | null;
  convertedAmount?: number | null;
  amountAccountCurrency?: number | null;
  description?: string | null;
  reference?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  attachmentFileId?: string | null;
  paymentId?: string | null;
  cardSettlementId?: string | null;
  documentDate?: Date | null;
  effectiveDate?: Date | null;
  date?: Date;
  operationId?: string | null;
  userId?: string | null;
  recalculate?: boolean;
}

export interface AddChargeInput {
  bankAccountId: string;
  paymentId?: string | null;
  operationId?: string | null;
  conceptId?: string | null;
  nature?: BankMovementNatureValue;
  baseAmount: number;
  percentage?: number | null;
  taxAmount?: number | null;
  totalAmount?: number | null;
  affectsBalance?: boolean;
  currencyCode: string;
  exchangeRate?: number | null;
  rateType?: string | null;
  convertedAmount?: number | null;
  description?: string | null;
  reference?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  date?: Date;
  retention?: {
    jurisdiction?: string | null;
    taxCode?: string | null;
    certificateNumber?: string | null;
    period?: string | null;
  } | null;
  userId?: string | null;
}

const money = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

@Injectable()
export class BankMovementsService {
  constructor(private db: PrismaService) {}

  private resolve(prisma?: PrismaLike): PrismaLike {
    return prisma ?? this.db.getClientForCurrentContext();
  }

  // ═══════════════════════════════════════════
  // OPERACIONES
  // ═══════════════════════════════════════════

  async openOperation(raw: OpenOperationInput, prisma?: PrismaLike) {
    const client = this.resolve(prisma);
    return client.bank_operations.create({
      data: {
        bank_account_id: raw.bankAccountId,
        operation_type: raw.operationType,
        source_type: raw.sourceType ?? null,
        source_id: raw.sourceId ?? null,
        date: raw.date ?? new Date(),
        currency_code: raw.currencyCode,
        description: raw.description ?? null,
        reference: raw.reference ?? null,
        created_by: raw.userId ?? null,
      },
    });
  }

  async closeOperation(operationId: string, prisma?: PrismaLike) {
    const client = this.resolve(prisma);
    const movements = await client.bank_account_movements.findMany({
      where: { bank_operation_id: operationId, deleted_at: null },
      include: { bank_concept: true },
    });

    let gross = 0;
    let charges = 0;
    let retentions = 0;
    let net = 0;
    for (const movement of movements) {
      const amount = Number(movement.amount);
      net = money(net + amount);
      const isRetention = movement.bank_concept?.concept_type === 'RETENTION' || movement.type === 'RETENTION';
      const isCharge = Boolean(movement.bank_concept_id) || movement.type === 'FEE'
        || movement.type === 'TAX' || movement.type === 'INTEREST' || movement.type === 'ADJUSTMENT'
        || movement.type === 'RETENTION';

      if (isRetention) {
        retentions = money(retentions + Math.abs(amount));
      } else if (isCharge) {
        charges = money(charges + Math.abs(amount));
      } else {
        // Movimiento principal de la operación (cobro, pago, transferencia, etc.)
        gross = money(gross + Math.abs(amount));
      }
    }

    return client.bank_operations.update({
      where: { id: operationId },
      data: {
        gross_amount: gross,
        charges_amount: charges,
        retentions_amount: retentions,
        net_amount: net,
        updated_at: new Date(),
      },
    });
  }

  // ═══════════════════════════════════════════
  // MOVIMIENTOS
  // ═══════════════════════════════════════════

  async addMovement(raw: AddMovementInput, prisma?: PrismaLike) {
    const client = this.resolve(prisma);

    const account = await client.bank_accounts.findFirst({
      where: { id: raw.bankAccountId },
      select: { id: true, balance: true, currency_code: true, active: true },
    });
    if (!account) throw new NotFoundException('Cuenta bancaria no encontrada');
    if (!account.active) throw new BadRequestException('La cuenta bancaria está inactiva');

    const amount = money(Number(raw.amount));
    if (!Number.isFinite(amount) || amount === 0) {
      throw new BadRequestException('El importe del movimiento debe ser distinto de cero');
    }
    if (account.currency_code !== raw.currencyCode) {
      throw new BadRequestException(
        `La cuenta opera en ${account.currency_code} y el movimiento está expresado en ${raw.currencyCode}`,
      );
    }

    const concept = raw.conceptId ? await this.loadConcept(client, raw.conceptId) : null;

    let baseAmount = raw.baseAmount == null ? null : money(Number(raw.baseAmount));
    let taxAmount = raw.taxAmount == null ? null : money(Number(raw.taxAmount));
    if (concept?.calculates_iva && taxAmount == null && baseAmount != null) {
      taxAmount = money((baseAmount * Number(concept.iva_rate ?? 0)) / 100);
    }
    let totalAmount = raw.totalAmount == null ? null : money(Number(raw.totalAmount));
    if (totalAmount == null && baseAmount != null) {
      totalAmount = money(baseAmount + (taxAmount ?? 0));
    }

    const nature: BankMovementNatureValue =
      raw.nature ?? (amount < 0 ? 'DEBIT' : 'CREDIT');

    const balanceBefore = money(Number(account.balance));
    const balanceAfter = money(balanceBefore + amount);

    const movement = await client.bank_account_movements.create({
      data: {
        bank_account_id: raw.bankAccountId,
        bank_operation_id: raw.operationId ?? null,
        type: raw.type,
        nature,
        amount,
        base_amount: baseAmount,
        tax_amount: taxAmount,
        total_amount: totalAmount,
        currency_code: raw.currencyCode,
        exchange_rate: raw.exchangeRate ?? null,
        rate_type: raw.rateType ?? null,
        converted_amount: raw.convertedAmount ?? null,
        amount_account_currency: raw.amountAccountCurrency ?? null,
        balance_before: balanceBefore,
        balance_after: balanceAfter,
        description: raw.description ?? null,
        reference: raw.reference ?? null,
        reference_type: raw.referenceType ?? null,
        reference_id: raw.referenceId ?? null,
        attachment_file_id: raw.attachmentFileId ?? null,
        bank_concept_id: concept?.id ?? null,
        concept_code_snapshot: concept?.code ?? null,
        concept_name_snapshot: concept?.name ?? null,
        payment_id: raw.paymentId ?? null,
        card_settlement_id: raw.cardSettlementId ?? null,
        document_date: raw.documentDate ?? null,
        effective_date: raw.effectiveDate ?? null,
        date: raw.date ?? new Date(),
        created_by: raw.userId ?? null,
      },
    });

    await client.bank_accounts.update({
      where: { id: raw.bankAccountId },
      data: { balance: { increment: amount }, updated_at: new Date() },
    });

    if (raw.recalculate !== false) {
      await recalculateBankAccountLedger(client, raw.bankAccountId);
    }

    return movement;
  }

  // ═══════════════════════════════════════════
  // CARGOS Y RETENCIONES DE PAGO
  // ═══════════════════════════════════════════

  /**
   * Calcula los importes de un cargo/retención a partir de su concepto.
   * Puede usarse en la etapa de borrador (sin crear movimientos) para
   * persistir el detalle y reutilizarlo al confirmar.
   */
  prepareCharge(concept: any, input: {
    baseAmount: number;
    percentage?: number | null;
    taxAmount?: number | null;
    totalAmount?: number | null;
    nature?: BankMovementNatureValue | null;
  }) {
    const baseAmount = money(Number(input.baseAmount ?? 0));
    const percentage = input.percentage == null
      ? (concept?.default_percentage != null ? Number(concept.default_percentage) : null)
      : Number(input.percentage);

    let taxAmount = input.taxAmount == null ? null : money(Number(input.taxAmount));
    if (taxAmount == null && concept?.calculates_iva && baseAmount) {
      taxAmount = money((baseAmount * Number(concept.iva_rate ?? 0)) / 100);
    }
    const totalAmount = input.totalAmount == null
      ? money(baseAmount + (taxAmount ?? 0))
      : money(Number(input.totalAmount));

    const nature: BankMovementNatureValue =
      (input.nature as BankMovementNatureValue) ?? (concept?.nature as BankMovementNatureValue) ?? 'DEBIT';

    return { baseAmount, percentage, taxAmount: taxAmount ?? 0, totalAmount, nature };
  }

  async addCharge(raw: AddChargeInput, prisma?: PrismaLike) {
    const client = this.resolve(prisma);

    const concept = raw.conceptId ? await this.loadConcept(client, raw.conceptId) : null;

    const computed = this.prepareCharge(concept, {
      baseAmount: raw.baseAmount,
      percentage: raw.percentage,
      taxAmount: raw.taxAmount,
      totalAmount: raw.totalAmount,
      nature: raw.nature,
    });

    const nature = computed.nature;
    const signedAmount = nature === 'DEBIT'
      ? -Math.abs(computed.totalAmount)
      : Math.abs(computed.totalAmount);
    const affectsBalance = raw.affectsBalance ?? concept?.affects_balance ?? true;

    const type = this.resolveChargeType(concept?.concept_type ?? null, nature);

    const movement = affectsBalance
      ? await this.addMovement(
          {
            bankAccountId: raw.bankAccountId,
            conceptId: concept?.id ?? null,
            type,
            nature,
            amount: signedAmount,
            baseAmount: computed.baseAmount,
            taxAmount: computed.taxAmount,
            totalAmount: computed.totalAmount,
            currencyCode: raw.currencyCode,
            exchangeRate: raw.exchangeRate,
            rateType: raw.rateType,
            convertedAmount: raw.convertedAmount,
            description: raw.description ?? concept?.name ?? null,
            reference: raw.reference ?? null,
            referenceType: raw.referenceType ?? null,
            referenceId: raw.referenceId ?? null,
            paymentId: raw.paymentId ?? null,
            date: raw.date,
            operationId: raw.operationId ?? null,
            userId: raw.userId,
          },
          client,
        )
      : null;

    return client.payment_bank_charges.create({
      data: {
        payment_id: raw.paymentId ?? null,
        bank_operation_id: raw.operationId ?? null,
        bank_account_movement_id: movement?.id ?? null,
        bank_concept_id: concept?.id ?? null,
        concept_code_snapshot: concept?.code ?? null,
        concept_name_snapshot: concept?.name ?? null,
        nature,
        base_amount: computed.baseAmount,
        percentage_applied: computed.percentage,
        tax_amount: computed.taxAmount,
        total_amount: computed.totalAmount,
        affects_balance: affectsBalance,
        jurisdiction: raw.retention?.jurisdiction ?? null,
        tax_code: raw.retention?.taxCode ?? null,
        certificate_number: raw.retention?.certificateNumber ?? null,
        period: raw.retention?.period ?? null,
        reference: raw.reference ?? null,
        created_by: raw.userId ?? null,
      },
    });
  }

  /**
   * Creates every enabled automatic bank charge over the original movement base.
   * Each automatic charge is always a debit from the bank account, including collections.
   */
  async addAutomaticBankTax(input: {
    sourceNature: 'DEBIT' | 'CREDIT';
    sourceDescription: string;
    bankAccountId: string;
    baseAmount: number;
    currencyCode: string;
    paymentId?: string | null;
    operationId?: string | null;
    referenceType: string;
    referenceId: string;
    exchangeRate?: number | null;
    rateType?: string | null;
    convertedAmount?: number | null;
    date?: Date;
    userId?: string | null;
  }, prisma?: PrismaLike) {
    const client = this.resolve(prisma);
    const concepts = await client.bank_concepts.findMany({
      where: { deleted_at: null, is_active: true, automatic_calculation: true },
      include: { automatic_accounts: { where: { deleted_at: null }, select: { id: true } } },
      orderBy: { name: 'asc' },
    });
    const baseAmount = money(Math.abs(Number(input.baseAmount)));
    if (!Number.isFinite(baseAmount) || baseAmount === 0 || concepts.length === 0) return [];

    const charges: Array<{ concept: any; percentage: number; taxAmount: number }> = [];
    for (const concept of concepts) {
      const movementNature = concept.automatic_movement_nature ?? 'BOTH';
      if (movementNature !== 'BOTH' && movementNature !== input.sourceNature) continue;
      if (concept.automatic_all_accounts === false &&
          !concept.automatic_accounts.some((account: { id: string }) => account.id === input.bankAccountId)) continue;
      const percentage = concept.default_percentage == null ? 0 : Number(concept.default_percentage);
      if (!Number.isFinite(percentage) || percentage <= 0) continue;

      const existing = await client.bank_account_movements.findFirst({
        where: {
          bank_concept_id: concept.id,
          reference_type: 'automatic_bank_tax',
          reference_id: input.referenceId,
          deleted_at: null,
        },
        select: { id: true },
      });
      if (existing) continue;

      const taxAmount = money((baseAmount * percentage) / 100);
      if (taxAmount > 0) charges.push({ concept, percentage, taxAmount });
    }
    if (charges.length === 0) return [];

    const account = await client.bank_accounts.findFirst({
      where: { id: input.bankAccountId, deleted_at: null },
      select: { balance: true },
    });
    const totalTax = charges.reduce((total, charge) => total + charge.taxAmount, 0);
    if (account && Number(account.balance) - totalTax < -0.001) {
      throw new BadRequestException('Saldo insuficiente para registrar el impuesto bancario');
    }

    const result: any[] = [];
    for (const charge of charges) {
      const common = {
        bankAccountId: input.bankAccountId,
        conceptId: charge.concept.id,
        nature: 'DEBIT' as BankMovementNatureValue,
        baseAmount,
        percentage: charge.percentage,
        taxAmount: charge.taxAmount,
        totalAmount: charge.taxAmount,
        currencyCode: input.currencyCode,
        exchangeRate: input.exchangeRate,
        rateType: input.rateType,
        convertedAmount: input.convertedAmount,
        operationId: input.operationId,
        paymentId: input.paymentId,
        date: input.date,
        reference: `${input.referenceType}:${input.referenceId}`,
        referenceType: 'automatic_bank_tax',
        referenceId: input.referenceId,
        description: `${charge.concept.name} (${charge.percentage}%) sobre ${input.sourceNature === 'DEBIT' ? 'débito' : 'crédito'} bancario — ${input.sourceDescription}`,
        userId: input.userId,
      };

      result.push(input.paymentId
        ? await this.addCharge(common, client)
        : await this.addMovement({
            bankAccountId: input.bankAccountId,
            conceptId: charge.concept.id,
            type: 'TAX',
            nature: 'DEBIT',
            amount: -charge.taxAmount,
            baseAmount,
            taxAmount: charge.taxAmount,
            totalAmount: charge.taxAmount,
            currencyCode: input.currencyCode,
            exchangeRate: input.exchangeRate,
            rateType: input.rateType,
            convertedAmount: input.convertedAmount,
            operationId: input.operationId,
            paymentId: input.paymentId,
            description: common.description,
            reference: common.reference,
            referenceType: common.referenceType,
            referenceId: input.referenceId,
            date: input.date,
            userId: input.userId,
          }, client));
    }
    return result;
  }

  // ═══════════════════════════════════════════
  // ANULACIONES
  // ═══════════════════════════════════════════

  async reverseImportedAccountingEntry(movementId: string, userId: string | null | undefined, client?: PrismaLike) {
    const transaction = this.resolve(client);
    const entry = await transaction.bank_movement_accounting_entries.findUnique({
      where: { bank_account_movement_id: movementId },
      include: { lines: true, reversal: true },
    });
    if (!entry || entry.reversal) return;

    const now = new Date();
    const reversalId = randomUUID();
    await transaction.bank_movement_accounting_entries.create({
      data: {
        id: reversalId,
        reversal_of_entry_id: entry.id,
        entry_date: now,
        description: `Reversión: ${entry.description}`.slice(0, 255),
        currency_code: entry.currency_code,
        exchange_rate: entry.exchange_rate,
        base_amount: entry.base_amount,
        created_by: userId ?? null,
        lines: {
          create: entry.lines.map((line: any, index: number) => ({
            line_number: index + 1,
            account_id: line.account_id,
            description: `Reversión: ${line.description}`.slice(0, 255),
            debit: line.credit,
            credit: line.debit,
            currency_code: line.currency_code,
            foreign_amount: line.foreign_amount,
          })),
        },
      },
    });
    await transaction.bank_movement_accounting_entries.update({
      where: { id: entry.id },
      data: { reversed_at: now, reversed_by: userId ?? null },
    });
  }

  async cancelMovement(movementId: string, userId?: string | null, prisma?: PrismaLike) {
    const client = this.resolve(prisma);
    const movement = await client.bank_account_movements.findFirst({
      where: { id: movementId, deleted_at: null },
    });
    if (!movement) throw new NotFoundException('Movimiento bancario no encontrado');

    const cancelled = await client.bank_account_movements.updateMany({
      where: { id: movementId, deleted_at: null },
      data: { deleted_at: new Date(), deleted_by: userId ?? null, updated_by: userId ?? null },
    });
    if (!cancelled.count) throw new NotFoundException('Movimiento bancario no encontrado');
    await this.reverseImportedAccountingEntry(movementId, userId, client);

    // El saldo corrido se construye a partir de estos deltas, incluso para importes históricos sin signo.
    const delta = money(Number(movement.balance_after) - Number(movement.balance_before));
    await client.bank_accounts.update({
      where: { id: movement.bank_account_id },
      data: { balance: { increment: -delta }, updated_at: new Date() },
    });

    await recalculateBankAccountLedger(client, movement.bank_account_id);
    return { ok: true };
  }

  async cancelOperation(operationId: string, userId?: string | null, prisma?: PrismaLike) {
    const client = this.resolve(prisma);
    const operation = await client.bank_operations.findFirst({
      where: { id: operationId, deleted_at: null },
    });
    if (!operation) throw new NotFoundException('Operación bancaria no encontrada');

    const now = new Date();
    const movements = await client.bank_account_movements.findMany({
      where: { bank_operation_id: operationId, deleted_at: null },
      select: { id: true, amount: true },
    });
    const removedDelta = movements.reduce((sum: number, m: any) => sum + Number(m.amount), 0);

    for (const movement of movements) {
      await this.reverseImportedAccountingEntry(movement.id, userId, client);
    }

    await client.payment_bank_charges.updateMany({
      where: { bank_operation_id: operationId, deleted_at: null },
      data: { deleted_at: now, deleted_by: userId ?? null, updated_by: userId ?? null },
    });
    await client.bank_account_movements.updateMany({
      where: { bank_operation_id: operationId, deleted_at: null },
      data: { deleted_at: now, deleted_by: userId ?? null, updated_by: userId ?? null },
    });
    await client.bank_operations.update({
      where: { id: operationId },
      data: { deleted_at: now, deleted_by: userId ?? null, updated_by: userId ?? null },
    });

    // Revertir el efecto neto de los movimientos anulados en el saldo.
    if (removedDelta !== 0) {
      await client.bank_accounts.update({
        where: { id: operation.bank_account_id },
        data: { balance: { increment: -removedDelta }, updated_at: new Date() },
      });
    }

    await recalculateBankAccountLedger(client, operation.bank_account_id);
    return { ok: true };
  }

  // ═══════════════════════════════════════════
  // HELPERS
  // ═══════════════════════════════════════════

  private async loadConcept(client: PrismaLike, conceptId: string) {
    const concept = await client.bank_concepts.findFirst({
      where: { id: conceptId, deleted_at: null },
    });
    if (!concept) throw new NotFoundException('Concepto bancario no encontrado');
    if (!concept.is_active) throw new BadRequestException('El concepto bancario está inactivo');
    return concept;
  }

  private resolveChargeType(conceptType: string | null, nature: BankMovementNatureValue): BankMovementTypeValue {
    if (conceptType === 'RETENTION') return 'RETENTION';
    if (conceptType === 'TAX') return 'TAX';
    if (conceptType === 'INTEREST') return 'INTEREST';
    if (conceptType === 'COMMISSION') return 'FEE';
    if (conceptType === 'EXPENSE') return 'FEE';
    if (conceptType === 'ADJUSTMENT') return 'ADJUSTMENT';
    return nature === 'DEBIT' ? 'WITHDRAWAL' : 'DEPOSIT';
  }
}
