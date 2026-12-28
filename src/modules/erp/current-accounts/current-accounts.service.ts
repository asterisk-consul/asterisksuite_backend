import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { Prisma } from '@/generated/prisma/client';
import { CreateCurrentAccountEntryDto } from './dto/create-current-account-entry.dto';
import { CreateCurrentAccountWithholdingDto } from './dto/create-current-account-withholding.dto';
import { CloseSmallDocumentBalanceDto } from './dto/close-small-document-balance.dto';
import { CorrectBalanceWithDocumentsDto } from './dto/correct-balance-with-documents.dto';
import { UpsertSmallBalanceLimitDto } from './dto/upsert-small-balance-limit.dto';
import { ApplyExistingWithholdingsDto } from './dto/apply-existing-withholdings.dto';
import { CurrencyConversionService } from '../currencies/currency-conversion.service';
import { parseLocalDateTime } from '@/common/utils/dates';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { recalculateCurrentAccountLedger, removeDocumentAccountEffects } from './current-account-ledger';
import { documentAdjustmentAmounts, getDocumentBalanceAdjustmentTotals } from './document-balance-adjustments';
import { getPurchaseCreditNoteTotalsByInvoice, getSalesCreditNoteTotalsByInvoice } from '../documents/utils/credit-note-balance';
import { readUsdAccountStatement, usdAccountBalancesQuery, usdAccountStatementQuery, type UsdAccountBalance, type UsdAccountStatementRow } from './current-account-usd-view';
import { getCancelledDocumentStatus } from '../documents/types/document-statuses';

type SmallBalanceDocumentAccess = { sales?: string[]; purchases?: string[]; orderAmounts: boolean };

const currentAccountPaymentDetailsSelect = {
  id: true,
  number: true,
  type: true,
  status: true,
  deleted_at: true,
  date: true,
  payment_date: true,
  amount: true,
  currency_code: true,
  exchange_rate: true,
  payment_method: true,
  reference: true,
  description: true,
  cash_box: { select: { id: true, name: true } },
  bank_account: { select: { id: true, name: true, bank_name: true } },
  documents: {
    where: { deleted_at: null },
    select: {
      id: true,
      amount_applied: true,
      document: {
        select: {
          id: true,
          number: true,
          date: true,
          total: true,
          currency_code: true,
          document_types: { select: { code: true, description: true } },
        },
      },
    },
  },
  checks: {
    where: { deleted_at: null },
    select: {
      id: true,
      check_number: true,
      bank_name: true,
      issuer_name: true,
      amount: true,
      currency_code: true,
      issue_date: true,
      due_date: true,
      status: true,
      is_own: true,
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
          issue_date: true,
          due_date: true,
          status: true,
          is_own: true,
        },
      },
    },
  },
  tenders: {
    where: { deleted_at: null },
    select: {
      id: true,
      method: true,
      amount: true,
      cash_box: { select: { id: true, name: true } },
      bank_account: { select: { id: true, name: true, bank_name: true } },
    },
  },
} as const;

@Injectable()
export class CurrentAccountsService {
  constructor(
    private db: PrismaService,
    private conversionService: CurrencyConversionService,
  ) {}
  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  async addEntry(dto: CreateCurrentAccountEntryDto, userId: string, tx?: any) {
    // Los saldos iniciales cargados manualmente deben tener un documento
    // seleccionable en pagos/cobros. Los asientos generados al confirmar un
    // documento ya llegan vinculados y no deben crear otro documento.
    if (dto.type === 'OPENING_BALANCE' && !dto.reference_id) {
      return this.addOpeningBalance(dto, userId);
    }

    const baseCurrency = await this.conversionService.getBaseCurrency();

    // Always find/create account by party_id only (single account per party)
    const prisma = tx ?? this.prisma;
    let account = await prisma.current_accounts.findUnique({
      where: { party_id: dto.party_id },
    });

    if (!account) {
      account = await prisma.current_accounts.create({
        data: {
          party_id: dto.party_id,
          party_type: dto.party_type,
          balance: 0,
          created_by: userId,
        },
      });
    } else if (account.party_type !== dto.party_type) {
      // Mantener la clasificación sincronizada con la parte interesada.
      // También repara cuentas antiguas creadas genéricamente como SUPPLIER.
      account = await prisma.current_accounts.update({
        where: { id: account.id },
        data: { party_type: dto.party_type },
      });
    }

    const isBaseCurrency = dto.currency_code.toUpperCase() === baseCurrency.code.toUpperCase();

    // ─── Calculate exchange rate and converted amount ─────────
    let exchangeRate = dto.exchange_rate ?? null;
    let rateType = (dto.rate_type as any) ?? null;
    let convertedAmount: number | null = null;

    if (isBaseCurrency) {
      // Base currency: converted_amount = amount (same currency)
      convertedAmount = dto.amount;
    } else {
      // Non-base currency: resolve rate and convert
      if (!exchangeRate) {
        try {
          const resolved = await this.conversionService.resolveRate(
            dto.currency_code,
            baseCurrency.code,
            dto.date ? parseLocalDateTime(dto.date) : new Date(),
            rateType,
          );
          exchangeRate = resolved.rate;
          rateType = resolved.rateType;
        } catch {
          // If rate not found, leave as null
        }
      }
      if (exchangeRate) {
        convertedAmount = this.conversionService.convertAmount(dto.amount, exchangeRate);
      }
    }

    // ─── Calculate balance change in base currency ────────────
    // balanceAfter = balance + (isDebit ? -convertedAmount : +convertedAmount)
    const currentBalance = account.balance.toNumber();
    const isDebit = dto.balance_effect
      ? dto.balance_effect === 'DECREASE'
      : this.resolveIsDebit(dto.type, dto.party_type);
    const balanceChange = convertedAmount ?? dto.amount;
    const balanceAfter = isDebit ? currentBalance - balanceChange : currentBalance + balanceChange;

    // ─── Create entry ─────────────────────────────────────────
    const entry = await prisma.current_account_entries.create({
      data: {
        current_account_id: account.id,
        type: dto.type as any,
        amount: dto.amount,
        currency_code: dto.currency_code,
        exchange_rate: exchangeRate,
        rate_type: rateType,
        converted_amount: convertedAmount,
        balance_before: currentBalance,
        balance_after: balanceAfter,
        description: dto.description,
        reference_type: dto.reference_type,
        reference_id: dto.reference_id,
        payment_id: dto.payment_id,
        date: parseLocalDateTime(dto.date),
        created_by: userId,
      },
    });

    console.log('[CC] addEntry dto.date:', dto.date, '→ parsed:', entry.date?.toISOString?.() ?? entry.date)

    // ─── Update account balance + last entry date ────────────
    await prisma.current_accounts.update({
      where: { id: account.id },
      data: {
        balance: balanceAfter,
        last_entry_date: entry.date,
        updated_at: new Date(),
      },
    });
    await recalculateCurrentAccountLedger(prisma, account.id);

    return entry;
  }

  async registerWithholdings(partyId: string, dto: CreateCurrentAccountWithholdingDto, userId: string) {
    if (partyId !== dto.party_id) {
      throw new BadRequestException('La parte interesada de la retención no coincide con la cuenta corriente');
    }
    if (!dto.withholdings?.length) {
      throw new BadRequestException('Agregá al menos una retención');
    }

    const companyId = getCurrentCompanyId();
    if (!companyId) throw new BadRequestException('No se pudo resolver la empresa del contexto');

    const entryDate = parseLocalDateTime(dto.date);
    const currencyCode = dto.currency_code.trim().toUpperCase();
    const totalWithheld = Number(dto.withholdings
      .reduce((sum, withholding) => sum + Number(withholding.withheld_amount), 0)
      .toFixed(2));
    if (!Number.isFinite(totalWithheld) || totalWithheld <= 0) {
      throw new BadRequestException('El total de las retenciones debe ser mayor a cero');
    }

    return this.prisma.$transaction(async (tx) => {
      const party = await tx.business_parties.findFirst({
        where: { id: partyId, deleted_at: null },
        select: { id: true, type: true, roles: { where: { active: true }, select: { role: true } } },
      });
      if (!party) throw new NotFoundException('Cliente o proveedor no encontrado');
      const allowedPartyTypes = ['CUSTOMER', 'SUPPLIER', 'SERVICE_PROVIDER', 'UTILITY', 'FINANCIAL', 'TAX_AUTHORITY'];
      const partyTypes = new Set<string>([party.type, ...party.roles.map((role) => role.role)]);
      if (!allowedPartyTypes.includes(dto.party_type) || !partyTypes.has(dto.party_type)) {
        throw new BadRequestException('La retención directa solo está disponible para clientes, proveedores y entidades habilitadas');
      }

      const currentAccount = await tx.current_accounts.findUnique({ where: { party_id: partyId }, select: { id: true } });
      if (currentAccount) {
        await tx.$queryRaw`SELECT id FROM tenant.current_accounts WHERE id = ${currentAccount.id}::uuid FOR UPDATE`;
      }

      let openingBalanceDocument: any = null;
      let appliedDocumentAmount = 0;
      let documentExchangeRate: number | null = null;
      if (dto.opening_balance_document_id) {
        await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id = ${dto.opening_balance_document_id}::uuid FOR UPDATE`;
        openingBalanceDocument = await tx.documents.findFirst({
          where: { id: dto.opening_balance_document_id, deleted_at: null, party_id: partyId },
          include: {
            document_types: { select: { category: true, direction: true, affects_payment: true } },
          },
        });
        if (!openingBalanceDocument) throw new NotFoundException('Saldo inicial no encontrado para este tercero');
        if (openingBalanceDocument.document_types?.category !== 'OPENING_BALANCE'
          || !openingBalanceDocument.document_types?.affects_payment
          || openingBalanceDocument.commercial_operation_id) {
          throw new BadRequestException('Solo se puede imputar una retención directa al documento de saldo inicial de la cuenta');
        }
        if (Number(openingBalanceDocument.status) !== 2) {
          throw new BadRequestException('El documento de saldo inicial no está confirmado');
        }
        if (Number(openingBalanceDocument.total) <= 0) {
          throw new BadRequestException('Este saldo inicial no representa un importe pendiente de cobro o pago');
        }

        const documentCurrency = String(openingBalanceDocument.currency_code ?? currencyCode).toUpperCase();
        documentExchangeRate = dto.exchange_rate && dto.exchange_rate > 0
          ? dto.exchange_rate
          : openingBalanceDocument.exchange_rate == null ? null : Number(openingBalanceDocument.exchange_rate);
        appliedDocumentAmount = this.convertWithholdingAmount(totalWithheld, currencyCode, documentCurrency, documentExchangeRate);
        const adjustments = await getDocumentBalanceAdjustmentTotals(tx, [openingBalanceDocument.id]);
        const pending = Math.max(0, Number(openingBalanceDocument.total) - Number(openingBalanceDocument.paid_amount)
          - (adjustments.get(openingBalanceDocument.id) ?? 0));
        if (appliedDocumentAmount > pending + 0.01) {
          throw new BadRequestException(`La retención convertida (${appliedDocumentAmount.toFixed(2)} ${documentCurrency}) supera el saldo inicial pendiente (${pending.toFixed(2)} ${documentCurrency})`);
        }
      }

      const created: any[] = [];
      for (const withholding of dto.withholdings) {
        const row = await tx.withholdings.create({
          data: {
            company_id: companyId,
            business_party_id: partyId,
            direction: dto.party_type === 'CUSTOMER' ? 'SUFRIDA' : 'PRACTICADA',
            payment_id: null,
            tax_type: withholding.tax_type,
            jurisdiction_id: withholding.jurisdiction_id ?? null,
            withholding_concept_id: withholding.withholding_concept_id ?? null,
            tax_rule_id: withholding.tax_rule_id ?? null,
            base_amount: withholding.base_amount,
            rate: withholding.rate ?? null,
            withheld_amount: withholding.withheld_amount,
            automatic_amount: withholding.automatic_amount ?? (withholding.manual_amount != null ? null : withholding.withheld_amount),
            manual_amount: withholding.manual_amount ?? null,
            currency_code: currencyCode,
            exchange_rate: dto.exchange_rate ?? null,
            certificate_number: withholding.certificate_number?.trim() || null,
            certificate_date: withholding.certificate_date ? parseLocalDateTime(withholding.certificate_date) : null,
            status: 'APPLIED',
            date: entryDate,
            observations: [dto.description?.trim(), withholding.observations?.trim()].filter(Boolean).join(' · ') || null,
            created_by: userId,
            ...(openingBalanceDocument ? {
              allocations: {
                create: [{
                  document_id: openingBalanceDocument.id,
                  allocated_amount: withholding.withheld_amount,
                  created_by: userId,
                }],
              },
            } : {}),
          },
        });

        const entry = await this.addEntry({
          party_id: partyId,
          party_type: dto.party_type,
          currency_code: currencyCode,
          type: 'WITHHOLDING',
          amount: Number(withholding.withheld_amount),
          exchange_rate: dto.exchange_rate,
          rate_type: dto.rate_type,
          description: `Retención ${withholding.tax_type}${withholding.certificate_number ? ` · Cert. ${withholding.certificate_number}` : ''}${openingBalanceDocument ? ` · Saldo inicial #${openingBalanceDocument.number}` : ''}`,
          reference_type: 'withholding',
          reference_id: row.id,
          date: dto.date,
        }, userId, tx);
        created.push({ withholding: row, entry });
      }

      if (openingBalanceDocument) {
        const convertedPaidIncrement = openingBalanceDocument.currency_code?.toUpperCase() === 'ARS'
          ? appliedDocumentAmount
          : openingBalanceDocument.exchange_rate != null
            ? Number((appliedDocumentAmount * Number(openingBalanceDocument.exchange_rate)).toFixed(2))
            : null;
        await tx.documents.update({
          where: { id: openingBalanceDocument.id },
          data: {
            paid_amount: { increment: appliedDocumentAmount },
            ...(openingBalanceDocument.converted_paid_amount != null && convertedPaidIncrement != null
              ? { converted_paid_amount: { increment: convertedPaidIncrement } }
              : {}),
            updated_at: new Date(),
            updated_by: userId,
          },
        });
      }

      return {
        withholdings: created.map(({ withholding }) => withholding),
        entries: created.map(({ entry }) => entry),
        total_withheld: totalWithheld,
        document_amount_applied: appliedDocumentAmount,
      };
    }, { timeout: 15_000 });
  }

  async getUnallocatedWithholdings(partyId: string) {
    return this.prisma.$queryRaw(Prisma.sql`
      SELECT w.id,w.tax_type,w.withheld_amount,w.currency_code,w.exchange_rate,w.date,w.certificate_number,
        w.payment_id,p.number AS payment_number
      FROM tenant.withholdings w
      LEFT JOIN tenant.payments p ON p.id=w.payment_id
      WHERE w.business_party_id=${partyId}::uuid AND w.deleted_at IS NULL AND w.status='APPLIED'
        AND NOT EXISTS (SELECT 1 FROM tenant.withholding_allocations wa WHERE wa.withholding_id=w.id)
        AND EXISTS (SELECT 1 FROM tenant.current_accounts ca
          JOIN tenant.current_account_entries cae ON cae.current_account_id=ca.id
          WHERE ca.party_id=w.business_party_id AND ca.deleted_at IS NULL
            AND cae.reference_type='withholding' AND cae.reference_id=w.id AND cae.deleted_at IS NULL)
        AND (
          w.payment_id IS NULL
          OR (p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
            AND NOT EXISTS (SELECT 1 FROM tenant.payment_documents pd WHERE pd.payment_id=p.id AND pd.deleted_at IS NULL))
        )
      ORDER BY w.date,w.created_at,w.id
      LIMIT 100
    `);
  }

  async applyExistingWithholdings(partyId: string, dto: ApplyExistingWithholdingsDto, userId: string) {
    const ids = [...new Set(dto.withholding_ids)];
    if (!ids.length) throw new BadRequestException('Seleccioná al menos una retención');

    return this.prisma.$transaction(async (tx) => {
      const account = await tx.current_accounts.findFirst({
        where: { party_id: partyId, deleted_at: null },
        select: { id: true, party_type: true },
      });
      if (!account || !['CUSTOMER', 'SUPPLIER'].includes(account.party_type)) {
        throw new NotFoundException('Cuenta corriente de cliente o proveedor no encontrada');
      }
      await tx.$queryRaw`SELECT id FROM tenant.current_accounts WHERE id=${account.id}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id=${dto.document_id}::uuid FOR UPDATE`;
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM tenant.withholdings
        WHERE id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
        FOR UPDATE
      `);

      const document = await tx.documents.findFirst({
        where: { id: dto.document_id, party_id: partyId, deleted_at: null, status: 2 },
        include: { document_types: { select: { category: true, direction: true, affects_payment: true } } },
      });
      if (!document) throw new NotFoundException('Documento pendiente no encontrado para este tercero');
      const category = document.document_types?.category;
      const expectedDirection = account.party_type === 'CUSTOMER' ? 1 : -1;
      if (!['INVOICE', 'OPENING_BALANCE'].includes(category ?? '')
        || !document.document_types?.affects_payment
        || Number(document.document_types.direction) !== expectedDirection
        || (category === 'OPENING_BALANCE' && document.commercial_operation_id)) {
        throw new BadRequestException('Solo se pueden imputar retenciones a facturas o saldos iniciales pendientes de este cliente o proveedor');
      }

      const withholdings = await tx.withholdings.findMany({
        where: { id: { in: ids }, business_party_id: partyId, deleted_at: null, status: 'APPLIED' },
        include: {
          allocations: { select: { id: true } },
          payment: {
            select: {
              id: true,
              status: true,
              deleted_at: true,
              documents: { where: { deleted_at: null }, select: { id: true } },
            },
          },
        },
      });
      if (withholdings.length !== ids.length) {
        throw new BadRequestException('Una o más retenciones ya no están activas o no pertenecen a este tercero');
      }

      const linkedLedgerRows = await tx.current_account_entries.findMany({
        where: {
          current_account_id: account.id,
          reference_type: 'withholding',
          reference_id: { in: ids },
          deleted_at: null,
        },
        select: { reference_id: true },
      });
      const ledgerWithholdingIds = new Set(linkedLedgerRows.map((entry) => entry.reference_id).filter(Boolean));
      if (ids.some((id) => !ledgerWithholdingIds.has(id))) {
        throw new BadRequestException('Una retención seleccionada no tiene un movimiento activo en esta cuenta corriente');
      }

      for (const withholding of withholdings) {
        if (withholding.allocations.length) {
          throw new BadRequestException('Una retención seleccionada ya fue imputada a otro documento');
        }
        if (withholding.direction !== (account.party_type === 'CUSTOMER' ? 'SUFRIDA' : 'PRACTICADA')) {
          throw new BadRequestException('La dirección de una retención no coincide con el tipo de cuenta corriente');
        }
        if (withholding.payment_id && (
          !withholding.payment
          || withholding.payment.deleted_at
          || !['CONFIRMED', 'PAID'].includes(withholding.payment.status)
          || withholding.payment.documents.length
        )) {
          throw new BadRequestException('Una retención pertenece a un pago que todavía no está confirmado o ya tiene documentos asociados');
        }
      }

      const documentIds = [document.id];
      const [creditTotals, adjustmentTotals] = await Promise.all([
        category === 'INVOICE'
          ? account.party_type === 'CUSTOMER'
            ? getSalesCreditNoteTotalsByInvoice(tx, documentIds)
            : getPurchaseCreditNoteTotalsByInvoice(tx, documentIds)
          : new Map<string, number>(),
        getDocumentBalanceAdjustmentTotals(tx, documentIds),
      ]);
      const pending = Math.max(0,
        Math.abs(Number(document.total))
          - Math.max(0, Number(document.paid_amount))
          - (creditTotals.get(document.id) ?? 0)
          - (adjustmentTotals.get(document.id) ?? 0),
      );
      if (pending <= 0.01) throw new BadRequestException('El documento ya está saldado');

      const documentCurrency = String(document.currency_code ?? 'ARS').toUpperCase();
      const allocationRows = withholdings.map((withholding) => {
        const withholdingCurrency = String(withholding.currency_code ?? documentCurrency).toUpperCase();
        const rate = withholding.exchange_rate == null
          ? (document.exchange_rate == null ? null : Number(document.exchange_rate))
          : Number(withholding.exchange_rate);
        const documentAmount = this.convertWithholdingAmount(
          Number(withholding.withheld_amount), withholdingCurrency, documentCurrency, rate,
        );
        return { withholding, documentAmount };
      });
      const totalApplied = Number(allocationRows.reduce((sum, row) => sum + row.documentAmount, 0).toFixed(2));
      if (totalApplied > pending + 0.01) {
        throw new BadRequestException(`Las retenciones (${totalApplied.toFixed(2)} ${documentCurrency}) superan el pendiente (${pending.toFixed(2)} ${documentCurrency})`);
      }

      const now = new Date();
      for (const { withholding } of allocationRows) {
        await tx.withholding_allocations.create({
          data: {
            withholding_id: withholding.id,
            document_id: document.id,
            allocated_amount: withholding.withheld_amount,
            created_by: userId,
          },
        });
      }
      const convertedPaidIncrement = document.currency_code?.toUpperCase() === 'ARS'
        ? totalApplied
        : document.exchange_rate != null
          ? Number((totalApplied * Number(document.exchange_rate)).toFixed(2))
          : null;
      await tx.documents.update({
        where: { id: document.id },
        data: {
          paid_amount: { increment: totalApplied },
          ...(document.converted_paid_amount != null && convertedPaidIncrement != null
            ? { converted_paid_amount: { increment: convertedPaidIncrement } }
            : {}),
          updated_at: now,
          updated_by: userId,
        },
      });

      return {
        document: { id: document.id, number: document.number, currency_code: documentCurrency },
        withholding_ids: ids,
        applied_amount: totalApplied,
        remaining_amount: Number(Math.max(0, pending - totalApplied).toFixed(2)),
      };
    }, { timeout: 15_000 });
  }

  private convertWithholdingAmount(amount: number, fromCurrency: string, toCurrency: string, exchangeRate: number | null) {
    const from = fromCurrency.toUpperCase();
    const to = toCurrency.toUpperCase();
    if (from === to) return Number(amount.toFixed(2));
    if (!['ARS', 'USD'].includes(from) || !['ARS', 'USD'].includes(to) || !exchangeRate || exchangeRate <= 0) {
      throw new BadRequestException(`Falta un tipo de cambio válido para aplicar la retención de ${from} a ${to}`);
    }
    if (from === 'USD' && to === 'ARS') return Number((amount * exchangeRate).toFixed(2));
    return Number((amount / exchangeRate).toFixed(2));
  }

  private async addOpeningBalance(dto: CreateCurrentAccountEntryDto, userId: string) {
    if (!['CUSTOMER', 'SUPPLIER'].includes(dto.party_type)) {
      throw new BadRequestException('El saldo inicial requiere un cliente o proveedor');
    }

    const baseCurrency = await this.conversionService.getBaseCurrency();
    const entryDate = dto.date ? parseLocalDateTime(dto.date) : new Date();
    const isBaseCurrency = dto.currency_code.toUpperCase() === baseCurrency.code.toUpperCase();
    let exchangeRate = dto.exchange_rate ?? null;
    let rateType = (dto.rate_type as any) ?? null;
    let convertedAmount: number | null = isBaseCurrency ? dto.amount : null;

    if (!isBaseCurrency) {
      if (!exchangeRate) {
        try {
          const resolved = await this.conversionService.resolveRate(
            dto.currency_code,
            baseCurrency.code,
            entryDate,
            rateType,
          );
          exchangeRate = resolved.rate;
          rateType = resolved.rateType;
        } catch {
          // La validación siguiente devuelve un mensaje funcional más claro.
        }
      }
      if (!exchangeRate) {
        throw new BadRequestException('No se pudo determinar el tipo de cambio del saldo inicial');
      }
      convertedAmount = this.conversionService.convertAmount(dto.amount, exchangeRate);
    }

    return this.prisma.$transaction(async (tx) => {
      const party = await tx.business_parties.findFirst({
        where: { id: dto.party_id, deleted_at: null },
        select: { id: true, type: true },
      });
      if (!party) throw new NotFoundException('Cliente o proveedor no encontrado');
      if (party.type !== dto.party_type) {
        throw new BadRequestException('El tipo de la parte interesada no coincide con el saldo inicial');
      }

      let account = await tx.current_accounts.findUnique({
        where: { party_id: dto.party_id },
      });
      if (!account) {
        account = await tx.current_accounts.create({
          data: {
            party_id: dto.party_id,
            party_type: dto.party_type,
            balance: 0,
            created_by: userId,
          },
        });
      }

      const activeEntries = await tx.current_account_entries.count({
        where: { current_account_id: account.id, deleted_at: null },
      });
      if (activeEntries > 0) {
        throw new BadRequestException('El saldo inicial solo puede cargarse antes del primer movimiento de la cuenta corriente');
      }

      const documentTypeCode = dto.party_type === 'CUSTOMER' ? 'SI-C' : 'SI-P';
      const documentType = await tx.document_types.findFirst({
        where: {
          code: documentTypeCode,
          category: 'OPENING_BALANCE',
          active: true,
          deleted_at: null,
        },
      });
      if (!documentType) {
        throw new BadRequestException(`No existe el tipo documental ${documentTypeCode} activo`);
      }
      if (!documentType.affects_payment) {
        throw new BadRequestException(`El tipo documental ${documentTypeCode} debe tener activada la opción Afecta pagos`);
      }

      const lastDocument = await tx.documents.findFirst({
        where: { document_type_id: documentType.id },
        orderBy: { number: 'desc' },
        select: { number: true },
      });
      const isDecrease = dto.balance_effect === 'DECREASE';
      const signedAmount = isDecrease ? -dto.amount : dto.amount;
      const signedConvertedAmount = isDecrease
        ? -(convertedAmount ?? dto.amount)
        : (convertedAmount ?? dto.amount);
      const description = (dto.description || 'Saldo inicial').slice(0, 50);

      const document = await tx.documents.create({
        data: {
          document_type_id: documentType.id,
          party_id: dto.party_id,
          number: (lastDocument?.number ?? 0) + 1,
          date: entryDate,
          status: 2,
          subtotal: signedAmount,
          exempt_amount: 0,
          total_taxes: 0,
          total: signedAmount,
          taxable_base: signedAmount,
          paid_amount: 0,
          currency_code: dto.currency_code,
          exchange_rate: exchangeRate,
          rate_type: rateType,
          converted_subtotal: signedConvertedAmount,
          converted_total: signedConvertedAmount,
          converted_taxable_base: signedConvertedAmount,
          converted_paid_amount: 0,
          descrip: description,
          source: 'opening_balance',
          created_by: userId,
        },
      });

      const currentBalance = Number(account.balance);
      const balanceAfter = currentBalance + signedConvertedAmount;
      const entry = await tx.current_account_entries.create({
        data: {
          current_account_id: account.id,
          type: 'OPENING_BALANCE',
          amount: dto.amount,
          currency_code: dto.currency_code,
          exchange_rate: exchangeRate,
          rate_type: rateType,
          converted_amount: convertedAmount,
          balance_before: currentBalance,
          balance_after: balanceAfter,
          description: dto.description || 'Saldo inicial',
          reference_type: 'document',
          reference_id: document.id,
          date: entryDate,
          created_by: userId,
        },
      });

      await tx.current_accounts.update({
        where: { id: account.id },
        data: {
          party_type: dto.party_type,
          balance: balanceAfter,
          last_entry_date: entryDate,
          updated_at: new Date(),
          updated_by: userId,
        },
      });
      await recalculateCurrentAccountLedger(tx, account.id);

      return entry;
    });
  }

  async deleteOpeningBalance(partyId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const account = await tx.current_accounts.findFirst({
        where: { party_id: partyId, deleted_at: null },
      });
      if (!account) throw new NotFoundException('Cuenta corriente no encontrada');

      const entries = await tx.current_account_entries.findMany({
        where: { current_account_id: account.id, deleted_at: null },
        select: { id: true, type: true, reference_type: true, reference_id: true },
      });
      if (entries.length !== 1 || entries[0].type !== 'OPENING_BALANCE') {
        throw new BadRequestException(
          'El saldo inicial solo puede eliminarse cuando es el único movimiento de la cuenta corriente',
        );
      }

      const now = new Date();
      await tx.current_account_entries.update({
        where: { id: entries[0].id },
        data: { deleted_at: now, deleted_by: userId },
      });
      if (entries[0].reference_type === 'document' && entries[0].reference_id) {
        await tx.documents.updateMany({
          where: {
            id: entries[0].reference_id,
            document_types: { category: 'OPENING_BALANCE' },
            deleted_at: null,
          },
          data: { deleted_at: now, deleted_by: userId, status: 3, updated_at: now, updated_by: userId },
        });
      }
      await tx.current_accounts.update({
        where: { id: account.id },
        data: { balance: 0, last_entry_date: null, updated_by: userId },
      });
      await recalculateCurrentAccountLedger(tx, account.id);
      return { success: true, balance: 0 };
    });
  }

  async deleteManualAdjustment(partyId: string, entryId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const account = await tx.current_accounts.findFirst({
        where: { party_id: partyId, deleted_at: null },
        select: { id: true },
      });
      if (!account) throw new NotFoundException('Cuenta corriente no encontrada');

      await tx.$queryRaw`SELECT id FROM tenant.current_accounts WHERE id = ${account.id}::uuid FOR UPDATE`;

      const entry = await tx.current_account_entries.findFirst({
        where: {
          id: entryId,
          current_account_id: account.id,
          deleted_at: null,
        },
      });
      if (!entry) throw new NotFoundException('Movimiento no encontrado');
      if (
        entry.type !== 'ADJUSTMENT' ||
        !['manual_balance_correction', 'document_balance_adjustment'].includes(entry.reference_type ?? '') ||
        entry.payment_id !== null
      ) {
        throw new BadRequestException('Solo se pueden eliminar ajustes manuales de saldo. Las facturas y pagos deben anularse desde sus módulos.');
      }

      const delta = Number(entry.balance_after) - Number(entry.balance_before);
      const now = new Date();
      await tx.current_account_entries.update({
        where: { id: entry.id },
        data: { deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
      });
      await tx.current_accounts.update({
        where: { id: account.id },
        data: { balance: { decrement: delta }, updated_at: now, updated_by: userId },
      });
      const balance = await recalculateCurrentAccountLedger(tx, account.id);

      return { success: true, balance };
    });
  }

  async getSmallBalanceLimits() {
    return this.prisma.$queryRaw<Array<{ currency_code: string; max_remaining_percent: any; max_amount: any; active: boolean }>>`
      SELECT currency_code,max_remaining_percent,max_amount,active
      FROM tenant.current_account_small_balance_limits
      ORDER BY currency_code
    `.then(rows => rows.map(row => ({
      currency_code: row.currency_code,
      max_remaining_percent: Number(row.max_remaining_percent),
      max_amount: Number(row.max_amount),
      active: row.active,
    })));
  }

  async upsertSmallBalanceLimit(currencyCode: string, dto: UpsertSmallBalanceLimitDto, userId: string) {
    const currency = currencyCode.trim().toUpperCase();
    if (!/^[A-Z0-9]{3,10}$/.test(currency)) throw new BadRequestException('Ingresá un código de moneda válido');
    if (dto.max_remaining_percent <= 0 || dto.max_remaining_percent > 100 || dto.max_amount <= 0) {
      throw new BadRequestException('El porcentaje debe estar entre 0 y 100 y el tope debe ser mayor a cero');
    }
    const [row] = await this.prisma.$queryRaw<Array<{ currency_code: string; max_remaining_percent: any; max_amount: any; active: boolean }>>`
      INSERT INTO tenant.current_account_small_balance_limits
        (currency_code,max_remaining_percent,max_amount,active,created_by,updated_by)
      VALUES (${currency},${dto.max_remaining_percent},${dto.max_amount},${dto.active},${userId}::uuid,${userId}::uuid)
      ON CONFLICT (currency_code) DO UPDATE SET
        max_remaining_percent=EXCLUDED.max_remaining_percent,max_amount=EXCLUDED.max_amount,
        active=EXCLUDED.active,updated_by=EXCLUDED.updated_by,updated_at=CURRENT_TIMESTAMP
      RETURNING currency_code,max_remaining_percent,max_amount,active
    `;
    return { ...row, max_remaining_percent: Number(row.max_remaining_percent), max_amount: Number(row.max_amount) };
  }

  private async querySmallBalanceCandidates(prisma: any, partyId: string, access: SmallBalanceDocumentAccess, documentIds?: string[]): Promise<any[]> {
    const categoryAccess = (allowed?: string[]) => {
      if (allowed === undefined) return Prisma.sql`TRUE`;
      if (!allowed.length) return Prisma.sql`FALSE`;
      return Prisma.sql`dt.category IN (${Prisma.join(allowed)})`;
    };
    const documentFilter = documentIds?.length
      ? Prisma.sql`AND d.id IN (${Prisma.join(documentIds.map(id => Prisma.sql`${id}::uuid`))})`
      : Prisma.empty;
    const visibleOrderAmounts = access.orderAmounts ? Prisma.sql`TRUE` : Prisma.sql`
      NOT (COALESCE(dt.hidden_amount_statuses @> jsonb_build_array(d.status), FALSE)
        OR COALESCE(dt.hidden_amount_statuses @> jsonb_build_array(d.status::text), FALSE))
    `;
    const operationOrder = Prisma.sql`(dt.category='ORDER' AND co.id IS NOT NULL)`;
    const rows = await prisma.$queryRaw(Prisma.sql`
      SELECT d.id,d.number,d.date,d.currency_code,d.exchange_rate,d.rate_type,dt.code AS document_type_code,
        dt.description AS document_type_description,dt.category AS document_type_category,
        d.descrip AS description,amounts.total,amounts.paid_amount,
        COALESCE(credit.amount,0)::numeric AS credited_amount,
        COALESCE(adjustment.amount,0)::numeric AS adjusted_amount,
        balance.pending_amount,
        limits.max_remaining_percent,limits.max_amount
      FROM tenant.documents d
      JOIN tenant.document_types dt ON dt.id=d.document_type_id
      JOIN tenant.current_accounts ca ON ca.party_id=d.party_id AND ca.deleted_at IS NULL
      JOIN tenant.current_account_small_balance_limits limits
        ON upper(limits.currency_code)=upper(d.currency_code) AND limits.active=TRUE
      LEFT JOIN tenant.documents parent ON dt.direction=1 AND dt.category='INVOICE'
        AND parent.id=d.parent_document_id AND parent.deleted_at IS NULL
      LEFT JOIN tenant.commercial_operations co ON co.id=COALESCE(d.commercial_operation_id,parent.commercial_operation_id)
      CROSS JOIN LATERAL (
        SELECT CASE WHEN ${operationOrder} THEN co.ordered_total ELSE d.total END AS total,
          greatest(0,CASE WHEN ${operationOrder} THEN co.paid_total ELSE d.paid_amount END) AS paid_amount
      ) amounts
      LEFT JOIN LATERAL (
        SELECT COALESCE(sum(abs(note.total)),0) AS amount
        FROM tenant.documents note
        JOIN tenant.document_types nt ON nt.id=note.document_type_id
        WHERE note.deleted_at IS NULL AND note.status=2
          AND nt.category='CREDIT_NOTE' AND nt.direction=dt.direction
          AND ((${operationOrder} AND note.commercial_operation_id=co.id)
            OR (NOT ${operationOrder} AND dt.category IN ('INVOICE','ORDER') AND note.parent_document_id=d.id))
      ) credit ON TRUE
      LEFT JOIN LATERAL (
        SELECT COALESCE(sum(entry.amount),0) AS amount
        FROM (${documentAdjustmentAmounts(Prisma.sql`d.id`)}) entry
      ) adjustment ON TRUE
      CROSS JOIN LATERAL (
        SELECT round(amounts.total-amounts.paid_amount-COALESCE(credit.amount,0)-COALESCE(adjustment.amount,0),2) AS pending_amount
      ) balance
      WHERE d.party_id=${partyId}::uuid AND d.deleted_at IS NULL
        AND (d.status=2 OR (dt.category='ORDER' AND d.status=5))
        AND amounts.total>0
        AND ((ca.party_type='CUSTOMER' AND dt.direction=1 AND (${categoryAccess(access.sales)})
              AND (dt.category='OPENING_BALANCE'
                OR (dt.category='INVOICE' AND ((co.id IS NULL AND dt.affects_payment) OR co.payment_document_basis='INVOICE'))
                OR (dt.category='ORDER' AND (${visibleOrderAmounts})
                  AND ((co.id IS NULL AND dt.affects_payment)
                    OR (co.root_document_id=d.id AND co.payment_document_basis IN ('ORDER','BOTH'))))))
          OR (ca.party_type='SUPPLIER' AND dt.direction=-1 AND (${categoryAccess(access.purchases)})
              AND (dt.category='OPENING_BALANCE' OR (dt.category='INVOICE' AND dt.affects_payment))))
        AND amounts.paid_amount>0
        AND balance.pending_amount>0.01
        AND balance.pending_amount <= limits.max_amount
        AND balance.pending_amount*100 <= amounts.total*limits.max_remaining_percent
        ${documentFilter}
      ORDER BY d.date,d.number,d.id
      LIMIT 100
    `) as Array<Record<string, any>>;
    return rows.map(row => ({
      ...row,
      total: Number(row.total),
      paid_amount: Number(row.paid_amount),
      credited_amount: Number(row.credited_amount),
      adjusted_amount: Number(row.adjusted_amount),
      pending_amount: Number(row.pending_amount),
      max_remaining_percent: Number(row.max_remaining_percent),
      max_amount: Number(row.max_amount),
    }));
  }

  async getSmallBalanceCandidates(partyId: string, access: SmallBalanceDocumentAccess) {
    const [documents, baseCurrency] = await Promise.all([
      this.querySmallBalanceCandidates(this.prisma, partyId, access),
      this.conversionService.getBaseCurrency(),
    ]);
    return documents.map(document => ({
      ...document,
      pending_base_amount: this.adjustmentBaseAmount(document, baseCurrency.code)?.toNumber() ?? null,
    }));
  }

  private adjustmentBaseAmount(document: { currency_code: string; exchange_rate: Prisma.Decimal | null; pending_amount: number }, baseCurrency: string) {
    const amount = new Prisma.Decimal(document.pending_amount);
    if (document.currency_code.toUpperCase() === baseCurrency.toUpperCase()) return amount;
    const rate = Number(document.exchange_rate);
    return rate > 0 ? amount.times(rate).toDecimalPlaces(2) : null;
  }

  private async lockAdjustmentDocuments(tx: Prisma.TransactionClient, partyId: string, ids: string[]) {
    const [account] = await tx.$queryRaw<Array<{ id: string; party_type: string; balance: Prisma.Decimal }>>`
      SELECT id,party_type,balance FROM tenant.current_accounts
      WHERE party_id=${partyId}::uuid AND deleted_at IS NULL FOR UPDATE
    `;
    if (!account) throw new NotFoundException('Cuenta corriente no encontrada');
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM tenant.documents WHERE party_id=${partyId}::uuid
        AND id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE
    `);
    return account;
  }

  private async saveDocumentAdjustments(
    tx: Prisma.TransactionClient,
    documents: Array<{ id: string; pending_amount: number; currency_code: string }>,
    details: { date: string; reason: string },
    userId: string,
    entryId: string | null,
  ) {
    const date = parseLocalDateTime(details.date);
    const values = documents.map(document => Prisma.sql`(
      ${randomUUID()}::uuid,${document.id}::uuid,${entryId}::uuid,${document.pending_amount},${document.currency_code},
      ${date},${details.reason.trim()},${userId}::uuid
    )`);
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO tenant.document_balance_adjustments (id,document_id,current_account_entry_id,amount,currency_code,date,reason,created_by)
      VALUES ${Prisma.join(values)}
    `);
  }

  async closeSmallDocumentBalance(partyId: string, dto: CloseSmallDocumentBalanceDto, access: SmallBalanceDocumentAccess, userId: string) {
    if (!dto.reason.trim()) throw new BadRequestException('Indicá el motivo del ajuste');
    return this.prisma.$transaction(async (tx) => {
      const ids = [dto.document_id];
      await this.lockAdjustmentDocuments(tx, partyId, ids);
      const [document] = await this.querySmallBalanceCandidates(tx, partyId, access, ids);
      if (!document) {
        throw new BadRequestException('El comprobante ya no tiene un remanente elegible para ajustar. Revisá los pagos y los límites de su moneda.');
      }
      if (dto.expected_amount !== undefined && dto.expected_amount !== document.pending_amount) {
        throw new BadRequestException('Cambió el pendiente del comprobante. Volvé a consultarlo antes de confirmar.');
      }

      await this.saveDocumentAdjustments(tx, [document], dto, userId, null);
      return {
        document: { id: document.id, number: document.number, currency_code: document.currency_code },
        adjusted_amount: document.pending_amount,
      };
    }, { timeout: 15_000 });
  }

  async correctBalanceWithDocuments(partyId: string, dto: CorrectBalanceWithDocumentsDto, access: SmallBalanceDocumentAccess, userId: string) {
    if (!dto.reason.trim()) throw new BadRequestException('Indicá el motivo del ajuste');
    const baseCurrency = await this.conversionService.getBaseCurrency();
    const expected = new Map(dto.documents.map(item => [item.document_id.toLowerCase(), item]));
    const ids = [...expected.keys()];
    return this.prisma.$transaction(async (tx) => {
      const account = await this.lockAdjustmentDocuments(tx, partyId, ids);
      if (!account.balance.equals(dto.expected_balance)) {
        throw new BadRequestException('Cambió el saldo de la cuenta. Actualizá la página y volvé a revisar el ajuste.');
      }
      const reduction = account.balance.minus(dto.target_balance);
      if (!reduction.greaterThan(0)) throw new BadRequestException('Cerrar comprobantes requiere disminuir el saldo de la cuenta.');

      const documents = await this.querySmallBalanceCandidates(tx, partyId, access, ids);
      if (documents.length !== ids.length) throw new BadRequestException('Algún comprobante ya no está disponible para el ajuste.');
      let applied = new Prisma.Decimal(0);
      for (const document of documents) {
        const amount = this.adjustmentBaseAmount(document, baseCurrency.code);
        const snapshot = expected.get(document.id);
        if (!amount || !snapshot || document.pending_amount !== snapshot.expected_amount || !amount.equals(snapshot.expected_base_amount)) {
          throw new BadRequestException('Cambió el pendiente o la cotización de un comprobante. Volvé a seleccionar los comprobantes.');
        }
        applied = applied.plus(amount);
      }
      if (applied.greaterThan(reduction)) {
        throw new BadRequestException('El total de los remanentes supera el importe del ajuste de cuenta.');
      }

      const entry = await this.addEntry({
        party_id: partyId,
        party_type: account.party_type,
        currency_code: baseCurrency.code,
        type: 'ADJUSTMENT',
        amount: reduction.toNumber(),
        balance_effect: 'DECREASE',
        reference_type: 'manual_balance_correction',
        description: `${dto.reason.trim()} · ${documents.length} comprobante(s) asociado(s)`.slice(0, 255),
        date: dto.date,
      }, userId, tx);
      await this.saveDocumentAdjustments(tx, documents, dto, userId, entry.id);
      return { balance: dto.target_balance, document_count: documents.length };
    }, { timeout: 15_000 });
  }

  async listDocumentAdjustments(documentId: string, orderAmounts: boolean) {
    return this.prisma.$queryRaw`
      SELECT adjustment.id,adjustment.amount,adjustment.currency_code,adjustment.date,adjustment.reason,
        adjustment.current_account_entry_id IS NOT NULL AS linked_to_account
      FROM tenant.document_balance_adjustments adjustment
      JOIN tenant.documents d ON d.id=adjustment.document_id AND d.deleted_at IS NULL
      JOIN tenant.document_types dt ON dt.id=d.document_type_id
      LEFT JOIN tenant.current_account_entries entry ON entry.id=adjustment.current_account_entry_id
      WHERE adjustment.document_id=${documentId}::uuid AND adjustment.deleted_at IS NULL
        AND (adjustment.current_account_entry_id IS NULL OR entry.deleted_at IS NULL)
        AND (${orderAmounts} OR dt.category <> 'ORDER' OR NOT (
          COALESCE(dt.hidden_amount_statuses @> jsonb_build_array(d.status), FALSE)
          OR COALESCE(dt.hidden_amount_statuses @> jsonb_build_array(d.status::text), FALSE)
        ))
      ORDER BY adjustment.date DESC,adjustment.created_at DESC,adjustment.id DESC LIMIT 100
    `;
  }

  async reverseDocumentOnlyAdjustment(documentId: string, adjustmentId: string, userId: string) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenant.documents WHERE id=${documentId}::uuid FOR UPDATE`;
      const count = await tx.$executeRaw`
        UPDATE tenant.document_balance_adjustments SET deleted_at=CURRENT_TIMESTAMP,deleted_by=${userId}::uuid
        WHERE id=${adjustmentId}::uuid AND document_id=${documentId}::uuid AND current_account_entry_id IS NULL AND deleted_at IS NULL
      `;
      if (!count) throw new NotFoundException('Ajuste de comprobante no encontrado');
      return { success: true };
    });
  }

  async removeDocumentEffects(documentId: string, userId: string, tx?: any) {
    const prisma = tx ?? this.prisma;
    await prisma.$executeRaw`
      UPDATE tenant.document_balance_adjustments SET deleted_at=CURRENT_TIMESTAMP,deleted_by=${userId}::uuid
      WHERE document_id=${documentId}::uuid AND deleted_at IS NULL
    `;
    return removeDocumentAccountEffects(prisma, documentId, userId);
  }

  async findByParty(partyId: string) {
    // Return single account per party (always base currency)
    return this.prisma.current_accounts.findMany({
      where: { party_id: partyId, deleted_at: null },
      include: {
        party: { select: { id: true, name: true } },
      },
    });
  }

  async getEntries(partyId: string, userId?: string) {
    const account = await this.prisma.current_accounts.findFirst({
      where: { party_id: partyId, deleted_at: null },
    });

    if (!account) return [];

    const entries = await this.prisma.current_account_entries.findMany({
      where: {
        current_account_id: account.id,
        deleted_at: null,
        ...(userId ? { created_by: userId } : {}),
      },
      orderBy: [{ date: 'desc' }, { created_at: 'desc' }, { id: 'desc' }],
    });

    const visibleEntries = await this.excludeCancelledDocumentEntries(entries);
    const userIds = [...new Set(visibleEntries.map((e) => e.created_by).filter(Boolean))] as string[];
    const users =
      userIds.length > 0
        ? await this.db.getDefaultClient().users.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true },
          })
        : [];
    const userMap = new Map(users.map((u) => [u.id, u.name]));

    const entriesWithUser = visibleEntries.map((e) => ({
      ...e,
      user_name: e.created_by ? (userMap.get(e.created_by) ?? null) : null,
    }));

    const entriesWithPayments = await this.enrichEntriesWithPayments(entriesWithUser);
    return this.enrichEntriesWithDocumentChain(entriesWithPayments);
  }

  async getStatement(partyId: string, userId?: string) {
    const account = await this.prisma.current_accounts.findUnique({
      where: { party_id: partyId },
      include: {
        party: { select: { id: true, name: true } },
        entries: {
          where: {
            deleted_at: null,
            ...(userId ? { created_by: userId } : {}),
          },
          orderBy: [{ date: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
        },
      },
    });

    if (!account) throw new NotFoundException('Cuenta corriente no encontrada');

    const visibleEntries = await this.excludeCancelledDocumentEntries(account.entries);
    const userIds = [...new Set(visibleEntries.map((e) => e.created_by).filter(Boolean))] as string[];
    const users =
      userIds.length > 0
        ? await this.db.getDefaultClient().users.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true },
          })
        : [];
    const userMap = new Map(users.map((u) => [u.id, u.name]));

    const entriesWithUser = visibleEntries.map((e) => ({
      ...e,
      user_name: e.created_by ? (userMap.get(e.created_by) ?? null) : null,
    }));

    const entriesWithPayments = await this.enrichEntriesWithPayments(entriesWithUser);
    const [enrichedEntries, currencyCode] = await Promise.all([
      this.enrichEntriesWithDocumentChain(entriesWithPayments),
      this.getDisplayBaseCurrency(),
    ]);

    return {
      account: { ...account, currency_code: currencyCode },
      balance: account.balance,
      entries: enrichedEntries,
    };
  }

  async getBalance(partyId: string) {
    const account = await this.prisma.current_accounts.findUnique({
      where: { party_id: partyId },
    });

    const baseCurrency = await this.conversionService.getBaseCurrency();

    return {
      party_id: partyId,
      currency_code: baseCurrency.code,
      balance: account?.balance ?? 0,
    };
  }

  async getUsdStatement(partyId: string) {
    const rows: UsdAccountStatementRow[] = await this.prisma.$queryRaw(usdAccountStatementQuery(partyId));
    const statement = readUsdAccountStatement(rows);
    if (!statement) throw new NotFoundException('Cuenta corriente no encontrada');
    return statement;
  }

  getUsdBalances(): Promise<UsdAccountBalance[]> {
    return this.prisma.$queryRaw(usdAccountBalancesQuery());
  }

  private async getDisplayBaseCurrency() {
    const currency = await this.prisma.currencies.findFirst({
      where: { is_base: true, active: true, deleted_at: null },
      select: { code: true },
    });
    return currency?.code ?? 'ARS';
  }

  async findActive() {
    const accounts = await this.prisma.current_accounts.findMany({
      where: {
        deleted_at: null,
        balance: { not: 0 },
      },
      include: {
        party: { select: { id: true, name: true, type: true, tax_id: true } },
        entries: {
          where: { deleted_at: null },
          orderBy: { date: 'desc' },
          take: 1,
          select: { type: true, description: true, reference_type: true, date: true },
        },
      },
      orderBy: { balance: 'asc' },
    });

    const currencyCode = await this.getDisplayBaseCurrency();
    return accounts.map((a) => ({
      ...a,
      currency_code: currencyCode,
      last_entry: a.entries[0] ?? null,
      entries: undefined,
    }));
  }

  async findAll(filters?: { party_type?: string; balance_filter?: string }) {
    const where: any = { deleted_at: null };

    if (filters?.party_type) {
      const types = filters.party_type.split(',').map(t => t.trim()).filter(Boolean);
      where.party_type = types.length === 1 ? types[0] : { in: types };
    }

    if (filters?.balance_filter === 'positive') where.balance = { gt: 0 };
    else if (filters?.balance_filter === 'negative') where.balance = { lt: 0 };
    else if (filters?.balance_filter === 'zero') where.balance = 0;

    const accounts = await this.prisma.current_accounts.findMany({
      where,
      include: {
        party: { select: { id: true, name: true, type: true, tax_id: true } },
        entries: {
          where: { deleted_at: null },
          orderBy: { date: 'desc' },
          take: 1,
          select: { type: true, description: true, reference_type: true, date: true },
        },
      },
      orderBy: { balance: 'desc' },
    });

    const currencyCode = await this.getDisplayBaseCurrency();
    return accounts.map((a) => ({
      ...a,
      currency_code: currencyCode,
      last_entry: a.entries[0] ?? null,
      entries: undefined,
    }));
  }

  private resolveIsDebit(type: string, partyType: string): boolean {
    if (type === 'OPENING_BALANCE') return false
    if (partyType === 'CUSTOMER') {
      return ['CREDIT_NOTE', 'PAYMENT', 'COLLECTION', 'ADVANCE', 'WITHHOLDING'].includes(type);
    }
    return ['CREDIT_NOTE', 'PAYMENT', 'ADVANCE', 'WITHHOLDING'].includes(type);
  }

  private async excludeCancelledDocumentEntries<T extends {
    reference_type: string | null;
    reference_id: string | null;
    created_by: string | null;
  }>(entries: T[]): Promise<T[]> {
    const documentReferenceTypes = new Set([
      'document',
      'document_reversal',
      'document_balance_adjustment',
      'order_invoice_replacement',
      'order_invoice_replacement_reversal',
    ]);
    const documentIds = [...new Set(entries
      .filter(entry => entry.reference_id && documentReferenceTypes.has(entry.reference_type ?? ''))
      .map(entry => entry.reference_id!))];
    if (documentIds.length === 0) return entries;

    const documents = await this.prisma.documents.findMany({
      where: { id: { in: documentIds }, status: { in: [3, 6, 8] } },
      select: { id: true, status: true, document_types: { select: { category: true, direction: true } } },
    });
    const cancelledIds = new Set(documents.filter(d =>
      d.status === getCancelledDocumentStatus(d.document_types.category ?? '', d.document_types.direction)
    ).map(d => d.id));
    return entries.filter(entry => !entry.reference_id || !cancelledIds.has(entry.reference_id));
  }

  // ─── Document chain builder ────────────────────────────────
  // Builds an ordered array from root → leaf for a given document

  private async buildDocumentChain(documentId: string): Promise<Array<{
    id: string; number: number; type_code: string; category: string | null; description: string | null; role: 'parent' | 'current' | 'child'
  }>> {
    const doc = await this.prisma.documents.findUnique({
      where: { id: documentId },
      include: {
        document_types: { select: { code: true, category: true } },
      },
    });
    if (!doc) return [];

    // Walk UP to root via parent_document_id
    const ancestors: any[] = [];
    let current = doc;
    while (current.parent_document_id) {
      const parent = await this.prisma.documents.findUnique({
        where: { id: current.parent_document_id },
        include: { document_types: { select: { code: true, category: true } } },
      });
      if (!parent) break;
      ancestors.unshift(parent);
      current = parent;
    }

    // Walk DOWN via child_documents
    const descendants: any[] = [];
    const collectChildren = async (parentId: string) => {
      const children = await this.prisma.documents.findMany({
        where: { parent_document_id: parentId, deleted_at: null },
        include: { document_types: { select: { code: true, category: true } } },
        orderBy: { created_at: 'asc' },
      });
      for (const child of children) {
        descendants.push(child);
        await collectChildren(child.id);
      }
    };
    await collectChildren(doc.id);

    // Build flat chain: root → ... → current doc → ... → leaf
    const chain = [...ancestors, doc, ...descendants];
    return chain.map((d) => ({
      id: d.id,
      number: d.number,
      type_code: d.document_types?.code ?? d.type_code ?? '—',
      category: d.document_types?.category ?? null,
      description: d.descrip ?? null,
      role: d.id === doc.id ? 'current' as const
        : ancestors.some(a => a.id === d.id) ? 'parent' as const
        : 'child' as const,
    }));
  }

  private async enrichEntriesWithDocumentChain(entries: any[]) {
    const docEntries = entries.filter(
      (e) => ['document', 'document_reversal', 'document_balance_adjustment'].includes(e.reference_type ?? '') && e.reference_id
    );

    const chainMap = new Map<string, any[]>();
    for (const e of docEntries) {
      if (!chainMap.has(e.reference_id)) {
        chainMap.set(e.reference_id, await this.buildDocumentChain(e.reference_id));
      }
    }

    return entries.map((e) => ({
      ...e,
      document_chain: chainMap.get(e.reference_id) ?? null,
    }));
  }

  private async enrichEntriesWithPayments(entries: any[]) {
    const getPaymentId = (entry: any) => entry.payment_id
      ?? (entry.reference_type === 'payment' ? entry.reference_id : null);
    const paymentIds = [...new Set(entries.map(getPaymentId).filter(Boolean))] as string[];
    if (!paymentIds.length) return entries;

    const paymentsById = new Map<string, any>();
    const batchSize = 200;
    for (let offset = 0; offset < paymentIds.length; offset += batchSize) {
      const batchIds = paymentIds.slice(offset, offset + batchSize);
      const payments = await this.prisma.payments.findMany({
        where: { id: { in: batchIds } },
        select: currentAccountPaymentDetailsSelect,
      });
      for (const payment of payments) paymentsById.set(payment.id, payment);
    }

    return entries.map((entry) => ({
      ...entry,
      payment: paymentsById.get(getPaymentId(entry)) ?? null,
    }));
  }
}
