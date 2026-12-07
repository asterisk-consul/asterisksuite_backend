import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CreateCurrentAccountEntryDto } from './dto/create-current-account-entry.dto';
import { CreateCurrentAccountWithholdingDto } from './dto/create-current-account-withholding.dto';
import { CurrencyConversionService } from '../currencies/currency-conversion.service';
import { parseLocalDateTime } from '@/common/utils/dates';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { recalculateCurrentAccountLedger, removeDocumentAccountEffects } from './current-account-ledger';
import { readUsdAccountStatement, usdAccountBalancesQuery, usdAccountStatementQuery, type UsdAccountBalance, type UsdAccountStatementRow } from './current-account-usd-view';

const STATUS_CANCELLED = 3;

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
        const pending = Math.max(0, Number(openingBalanceDocument.total) - Number(openingBalanceDocument.paid_amount));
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
        entry.reference_type !== 'manual_balance_correction' ||
        entry.payment_id !== null
      ) {
        throw new BadRequestException('Solo se pueden eliminar ajustes manuales de corrección de saldo. Las facturas y pagos deben anularse desde sus módulos.');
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

  async removeDocumentEffects(documentId: string, userId: string, tx?: any) {
    const prisma = tx ?? this.prisma;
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
      'order_invoice_replacement',
      'order_invoice_replacement_reversal',
    ]);
    const documentIds = [...new Set(entries
      .filter(entry => entry.reference_id && documentReferenceTypes.has(entry.reference_type ?? ''))
      .map(entry => entry.reference_id!))];
    if (documentIds.length === 0) return entries;

    const cancelledDocuments = await this.prisma.documents.findMany({
      where: { id: { in: documentIds }, status: STATUS_CANCELLED },
      select: { id: true },
    });
    const cancelledIds = new Set(cancelledDocuments.map(document => document.id));
    return entries.filter(entry => !entry.reference_id || !cancelledIds.has(entry.reference_id));
  }

  // ─── Document chain builder ────────────────────────────────
  // Builds an ordered array from root → leaf for a given document

  private async buildDocumentChain(documentId: string): Promise<Array<{
    id: string; number: number; type_code: string; description: string | null; role: 'parent' | 'current' | 'child'
  }>> {
    const doc = await this.prisma.documents.findUnique({
      where: { id: documentId },
      include: {
        document_types: { select: { code: true } },
      },
    });
    if (!doc) return [];

    // Walk UP to root via parent_document_id
    const ancestors: any[] = [];
    let current = doc;
    while (current.parent_document_id) {
      const parent = await this.prisma.documents.findUnique({
        where: { id: current.parent_document_id },
        include: { document_types: { select: { code: true } } },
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
        include: { document_types: { select: { code: true } } },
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
      description: d.descrip ?? null,
      role: d.id === doc.id ? 'current' as const
        : ancestors.some(a => a.id === d.id) ? 'parent' as const
        : 'child' as const,
    }));
  }

  private async enrichEntriesWithDocumentChain(entries: any[]) {
    const docEntries = entries.filter(
      (e) => (e.reference_type === 'document' || e.reference_type === 'document_reversal') && e.reference_id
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
