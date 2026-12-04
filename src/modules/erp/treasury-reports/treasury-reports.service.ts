import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import type { ExtendedPrismaClient } from '@/prisma/prisma.service';
import { CurrencyConversionService } from '../currencies/currency-conversion.service';
import * as XLSX from 'xlsx';
import pdfMake from 'pdfmake';
import { join } from 'node:path';

type ExpenseFilters = {
  date_from?: string;
  date_to?: string;
  account_id?: string;
  type?: string;
  company_ids?: string[];
};

type ExpenseCompany = {
  id: string;
  name: string;
  subdomain: string | null;
  schema_name: string | null;
};

type ExpenseDocumentRef = {
  id: string;
  number: number;
  type: string;
  ref: string | null;
};

type ExpensePaymentItem = {
  id: string;
  company_id: string;
  company_name: string;
  number: number;
  date: Date;
  type: string;
  party_name: string | null;
  payment_method: string;
  amount: number;
  currency_code: string;
  converted_amount: number | null;
  base: number;
  net: number;
  description: string | null;
  reference: string | null;
  documents: ExpenseDocumentRef[];
};

type ExpenseAccountGroup = {
  rubro: string;
  code: string;
  name: string;
  account_type: string;
  count: number;
  total_por_cuenta: number;
  total_neto: number;
  by_currency: Record<string, number>;
  monthly: Record<string, number>;
  monthly_neto: Record<string, number>;
  by_company: Record<string, number>;
  payments: ExpensePaymentItem[];
};

type ExpenseMonthlyRow = {
  month: string;
  total_mensual: number;
  total_neto: number;
  by_company: Record<string, number>;
};

type ExpenseRubroRow = {
  rubro: string;
  count: number;
  total_por_cuenta: number;
  total_neto: number;
};

type ConsolidatedExpenseReport = {
  generated_at: string;
  period: { date_from: string | null; date_to: string | null };
  companies: Array<{ id: string; name: string; subdomain: string | null }>;
  accounts: ExpenseAccountGroup[];
  unassigned: { count: number; total_por_cuenta: number; total_neto: number; payments: ExpensePaymentItem[] };
  monthly: ExpenseMonthlyRow[];
  rubros: ExpenseRubroRow[];
  totals: {
    total_general: number;
    total_neto: number;
    total_por_cuenta: number;
    unassigned: number;
    count: number;
  };
  currency_note: string;
};

const EXPENSE_RUBROS = [
  'Pagos a empleados',
  'Facturas de alquiler',
  'Gastos Varios',
  'comisiones bancarias',
  'Cargas sociales',
  'Gastos publicidad',
  'Compras de materia prima',
] as const;

const EXPENSE_RUBRO_PATTERNS: Array<{ rubro: string; patterns: RegExp[] }> = [
  { rubro: 'Pagos a empleados', patterns: [/sueldo/i, /jornal/i, /empleado/i, /salario/i, /remunerac/i, /haberes/i, /personal/i] },
  { rubro: 'Cargas sociales', patterns: [/carga social/i, /cargas sociales/i, /seguridad social/i, /jubilac/i, /obra social/i, /\bss\b/i, /anses/i, /aporte/i] },
  { rubro: 'Facturas de alquiler', patterns: [/alquiler/i, /arrendamiento/i, /renta/i] },
  { rubro: 'comisiones bancarias', patterns: [/comision/i, /banco/i] },
  { rubro: 'Gastos publicidad', patterns: [/publicidad/i, /marketing/i, /propaganda/i] },
  { rubro: 'Compras de materia prima', patterns: [/materia prima/i, /materias primas/i, /insumo/i] },
  { rubro: 'Gastos Varios', patterns: [/gasto.*vario/i, /varios/i, /gastos varios/i] },
];

function classifyExpenseRubro(account: { code: string; name: string } | null | undefined): string {
  if (!account) return 'Sin cuenta contable';
  const hay = `${account.code ?? ''} ${account.name ?? ''}`;
  for (const entry of EXPENSE_RUBRO_PATTERNS) {
    if (entry.patterns.some((re) => re.test(hay))) return entry.rubro;
  }
  return 'Gastos Varios';
}

@Injectable()
export class TreasuryReportsService {
  constructor(
    private db: PrismaService,
    private readonly conversionService: CurrencyConversionService,
  ) {}

  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  private argentinaDateStart(value = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Argentina/Buenos_Aires',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(value);
    const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
    return new Date(Date.UTC(Number(part('year')), Number(part('month')) - 1, Number(part('day'))));
  }

  async dashboard(checksDays?: number, userId?: string, companyUserRole?: string) {
    const today = this.argentinaDateStart();
    const checksAhead = new Date(today);
    const safeChecksDays = Number.isFinite(checksDays)
      ? Math.min(365, Math.max(1, Math.trunc(checksDays!)))
      : 30;
    checksAhead.setUTCDate(checksAhead.getUTCDate() + safeChecksDays);

    const isOwnerOrAdmin = companyUserRole === 'OWNER' || companyUserRole === 'ADMIN';

    // Resolver cajas permitidas (solo si no es OWNER/ADMIN)
    let allowedCashBoxIds: string[] | null = null;
    if (!isOwnerOrAdmin && userId) {
      const userRoles = await this.prisma.cash_box_user_roles.findMany({
        where: { user_id: userId, deleted_at: null },
        select: { cash_box_id: true },
      });
      allowedCashBoxIds = userRoles.map(r => r.cash_box_id);
    }

    // Resolver cuentas bancarias permitidas (solo si no es OWNER/ADMIN)
    let allowedBankAccountIds: string[] | null = null;
    if (!isOwnerOrAdmin && userId) {
      const userRoles = await this.prisma.bank_account_user_roles.findMany({
        where: { user_id: userId, deleted_at: null },
        select: { bank_account_id: true },
      });
      allowedBankAccountIds = userRoles.map(r => r.bank_account_id);
    }

    const bankAccountWhere: Record<string, any> = { active: true, deleted_at: null };
    if (allowedBankAccountIds !== null) {
      bankAccountWhere.id = { in: allowedBankAccountIds };
    }

    const cashBoxWhere: Record<string, any> = { deleted_at: null };
    if (allowedCashBoxIds !== null) {
      cashBoxWhere.id = { in: allowedCashBoxIds };
    }

    const [
      bankBalances,
      cashBoxBalances,
      pendingOwnChecks,
      pendingThirdPartyChecks,
      upcomingChecks,
      totalPayments,
      totalCollections,
    ] = await Promise.all([
      this.prisma.bank_accounts.findMany({
        where: bankAccountWhere,
        select: { id: true, name: true, bank_name: true, currency_code: true, balance: true },
      }),
      this.prisma.cash_boxes.findMany({
        where: cashBoxWhere,
        include: {
          balances: {
            select: { currency_code: true, balance: true },
          },
        },
      }),
      this.prisma.checks.count({
        where: { is_own: true, status: { in: ['PENDING', 'CONFIRMED'] }, deleted_at: null },
      }),
      this.prisma.checks.count({
        where: { is_own: false, status: { in: ['PENDING', 'CONFIRMED'] }, deleted_at: null },
      }),
      this.prisma.checks.findMany({
        where: {
          is_own: true,
          status: { in: ['PENDING', 'CONFIRMED'] },
          due_date: { gte: today, lte: checksAhead },
          deleted_at: null,
        },
        select: {
          id: true,
          check_number: true,
          bank_name: true,
          amount: true,
          currency_code: true,
          due_date: true,
          payment_date: true,
        },
        orderBy: { due_date: 'asc' },
        take: 10,
      }),
      this.prisma.payments.aggregate({
        where: { type: 'PAYMENT', deleted_at: null },
        _sum: { amount: true },
        _count: true,
      }),
      this.prisma.payments.aggregate({
        where: { type: 'COLLECTION', deleted_at: null },
        _sum: { amount: true },
        _count: true,
      }),
    ]);

    const totalBankBalance = bankBalances.reduce((sum, b) => sum + Number(b.balance), 0);

    const cashBoxesFlat = cashBoxBalances.flatMap((cb) =>
      cb.balances.map((b) => ({
        id: cb.id,
        name: cb.name,
        currency_code: b.currency_code,
        balance: Number(b.balance),
      })),
    );

    const pendingChecksByCurrency: Record<string, { count: number; total_amount: number; currency_code: string }> = {};
    upcomingChecks.forEach((c) => {
      if (!pendingChecksByCurrency[c.currency_code]) {
        pendingChecksByCurrency[c.currency_code] = { count: 0, total_amount: 0, currency_code: c.currency_code };
      }
      pendingChecksByCurrency[c.currency_code].count++;
      pendingChecksByCurrency[c.currency_code].total_amount += Number(c.amount);
    });

    return {
      bank_accounts: bankBalances,
      cash_boxes: cashBoxesFlat,
      pending_checks: Object.values(pendingChecksByCurrency),
      payment_totals: [
        {
          total_payments: Number(totalPayments._sum.amount ?? 0),
          total_collections: Number(totalCollections._sum.amount ?? 0),
          currency_code: 'ARS',
        },
      ],
      summary: {
        total_bank_balance: totalBankBalance,
        pending_own_checks: pendingOwnChecks,
        pending_third_party_checks: pendingThirdPartyChecks,
        total_payments: Number(totalPayments._sum.amount ?? 0),
        total_payments_count: totalPayments._count,
        total_collections: Number(totalCollections._sum.amount ?? 0),
        total_collections_count: totalCollections._count,
      },
      upcoming_checks: upcomingChecks,
      checks_alert_days: safeChecksDays,
    };
  }

  async movements(filters?: {
    type?: string;
    date_from?: string;
    date_to?: string;
    limit?: number;
  }) {
    const limit = filters?.limit ?? 50;
    const where: Record<string, any> = { deleted_at: null };

    if (filters?.date_from || filters?.date_to) {
      where.date = {};
      if (filters.date_from) where.date.gte = new Date(filters.date_from);
      if (filters.date_to) where.date.lte = new Date(filters.date_to);
    }

    const results: any[] = [];

    const includeTypes = !filters?.type || filters.type === 'all';

    if (includeTypes || filters?.type === 'bank_movement') {
      const bankMovements = await this.prisma.bank_account_movements.findMany({
        where,
        include: {
          bank_account: { select: { name: true, bank_name: true } },
        },
        orderBy: { date: 'desc' },
        take: limit,
      });

      const bankUserIds = [...new Set(bankMovements.map(m => m.created_by).filter(Boolean))] as string[];
      const bankUsers = bankUserIds.length > 0
        ? await this.db.getDefaultClient().users.findMany({
            where: { id: { in: bankUserIds } },
            select: { id: true, name: true }
          })
        : [];
      const bankUserMap = new Map(bankUsers.map(u => [u.id, u.name]));

      results.push(
        ...bankMovements.map((m) => ({
          source: 'bank',
          date: m.date,
          type: m.type,
          amount: Number(m.amount),
          currency_code: m.currency_code,
          description: m.description,
          source_name: `${m.bank_account.bank_name} - ${m.bank_account.name}`,
          user_name: m.created_by ? (bankUserMap.get(m.created_by) ?? null) : null,
          reference_type: m.reference_type,
          reference_id: m.reference_id,
        })),
      );
    }

    if (includeTypes || filters?.type === 'cash_movement') {
      const cashMovements = await this.prisma.cash_box_movements.findMany({
        where,
        include: {
          cash_box: { select: { name: true } },
        },
        orderBy: { date: 'desc' },
        take: limit,
      });

      const cashUserIds = [...new Set(cashMovements.map(m => m.created_by).filter(Boolean))] as string[];
      const cashUsers = cashUserIds.length > 0
        ? await this.db.getDefaultClient().users.findMany({
            where: { id: { in: cashUserIds } },
            select: { id: true, name: true }
          })
        : [];
      const cashUserMap = new Map(cashUsers.map(u => [u.id, u.name]));

      results.push(
        ...cashMovements.map((m) => ({
          source: 'cash_box',
          date: m.date,
          type: m.type,
          amount: Number(m.amount),
          currency_code: m.currency_code,
          description: m.description,
          source_name: m.cash_box.name,
          user_name: m.created_by ? (cashUserMap.get(m.created_by) ?? null) : null,
          reference_type: m.reference_type,
          reference_id: m.reference_id,
        })),
      );
    }

    if (includeTypes || filters?.type === 'payment') {
      const payments = await this.prisma.payments.findMany({
        where,
        orderBy: { date: 'desc' },
        take: limit,
      });

      const paymentUserIds = [...new Set(payments.map(p => p.created_by).filter(Boolean))] as string[];
      const paymentUsers = paymentUserIds.length > 0
        ? await this.db.getDefaultClient().users.findMany({
            where: { id: { in: paymentUserIds } },
            select: { id: true, name: true }
          })
        : [];
      const paymentUserMap = new Map(paymentUsers.map(u => [u.id, u.name]));

      results.push(
        ...payments.map((p) => ({
          source: 'payment',
          date: p.date,
          type: p.type,
          amount: Number(p.amount),
          currency_code: p.currency_code,
          description: p.description,
          source_name: p.payment_method,
          user_name: p.created_by ? (paymentUserMap.get(p.created_by) ?? null) : null,
          reference_type: 'payment',
          reference_id: p.id,
        })),
      );
    }

    results.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    return results.slice(0, limit);
  }

  async libroIva(dateFrom?: string, dateTo?: string) {
    const where: any = {
      deleted_at: null,
      status: 2,
      document_types: {
        affects_tax_book: true,
      },
    };

    // Si no hay documentos con affects_tax_book, traer todos los de venta/compra
    const documentsWithTaxBook = await this.prisma.documents.findMany({
      where,
      select: { id: true },
      take: 1,
    });

    if (documentsWithTaxBook.length === 0) {
      where.document_types = {
        direction: { in: [1, -1] },
      };
    }

    if (dateFrom || dateTo) {
      where.date = {};
      if (dateFrom) where.date.gte = new Date(dateFrom);
      if (dateTo) where.date.lte = new Date(dateTo);
    }

    const baseCurrency = await this.conversionService.getBaseCurrency();

    const documents = await this.prisma.documents.findMany({
      where,
      include: {
        document_types: {
          select: { code: true, description: true, direction: true }
        },
        business_parties: {
          select: { name: true, tax_id: true }
        },
        document_taxes: {
          include: {
            taxes: { select: { name: true, code: true } }
          }
        }
      },
      orderBy: { date: 'asc' },
    });

    return documents.map(doc => {
      const isForeign = doc.currency_code && doc.currency_code.toUpperCase() !== baseCurrency.code.toUpperCase();

      return {
        id: doc.id,
        date: doc.date,
        number: doc.number,
        type_code: doc.document_types?.code,
        type_description: doc.document_types?.description,
        direction: doc.document_types?.direction,
        party_name: doc.business_parties?.name || '—',
        party_tax_id: doc.business_parties?.tax_id || '—',
        currency_code: doc.currency_code,
        exchange_rate: Number(doc.exchange_rate ?? 1),
        subtotal: isForeign ? Number(doc.converted_subtotal ?? doc.subtotal) : Number(doc.subtotal),
        total_taxes: isForeign ? Number(doc.converted_total_taxes ?? doc.total_taxes) : Number(doc.total_taxes),
        total: isForeign ? Number(doc.converted_total ?? doc.total) : Number(doc.total),
        taxable_base: isForeign ? Number(doc.converted_taxable_base ?? doc.taxable_base ?? doc.subtotal) : Number(doc.taxable_base || doc.subtotal),
        taxes: doc.document_taxes.map(t => ({
          name: t.taxes?.name,
          code: t.taxes?.code,
          rate: Number(t.tax_rate),
          amount: isForeign ? Number(t.converted_tax_amount ?? t.tax_amount) : Number(t.tax_amount)
        }))
      };
    });
  }

  async regulatoryPayments(dateFrom?: string, dateTo?: string) {
    const where: any = {
      deleted_at: null,
      status: { in: ['CONFIRMED', 'PAID'] },
      party: {
        type: { in: ['TAX_AUTHORITY', 'UTILITY'] },
      },
    };

    if (dateFrom || dateTo) {
      where.date = {};
      if (dateFrom) where.date.gte = new Date(dateFrom);
      if (dateTo) where.date.lte = new Date(dateTo);
    }

    const payments = await this.prisma.payments.findMany({
      where,
      include: {
        party: { select: { id: true, name: true, type: true } },
      },
      orderBy: { date: 'asc' },
    });

    const byPartyAndMonth: Record<string, {
      party_id: string;
      party_name: string;
      party_type: string;
      months: Record<string, number>;
      total: number;
    }> = {};

    for (const p of payments) {
      const partyId = p.party_id ?? 'unknown';
      const partyName = p.party?.name ?? 'Sin ente';
      const partyType = p.party?.type ?? 'UNKNOWN';
      const monthKey = p.date.toISOString().slice(0, 7);
      const amount = Number(p.amount);

      if (!byPartyAndMonth[partyId]) {
        byPartyAndMonth[partyId] = {
          party_id: partyId,
          party_name: partyName,
          party_type: partyType,
          months: {},
          total: 0,
        };
      }

      byPartyAndMonth[partyId].months[monthKey] =
        (byPartyAndMonth[partyId].months[monthKey] ?? 0) + amount;
      byPartyAndMonth[partyId].total += amount;
    }

    const allMonths = [...new Set(payments.map(p => p.date.toISOString().slice(0, 7)))].sort();

    return {
      months: allMonths,
      parties: Object.values(byPartyAndMonth).sort((a, b) => b.total - a.total),
    };
  }

  async utilityPayments(dateFrom?: string, dateTo?: string) {
    const where: any = {
      deleted_at: null,
      status: { in: ['CONFIRMED', 'PAID'] },
      party: {
        type: 'UTILITY',
      },
    };

    if (dateFrom || dateTo) {
      where.date = {};
      if (dateFrom) where.date.gte = new Date(dateFrom);
      if (dateTo) where.date.lte = new Date(dateTo);
    }

    const payments = await this.prisma.payments.findMany({
      where,
      include: {
        party: { select: { id: true, name: true, type: true } },
      },
      orderBy: { date: 'asc' },
    });

    const byPartyAndMonth: Record<string, {
      party_id: string;
      party_name: string;
      months: Record<string, number>;
      total: number;
    }> = {};

    for (const p of payments) {
      const partyId = p.party_id ?? 'unknown';
      const partyName = p.party?.name ?? 'Sin servicio';
      const monthKey = p.date.toISOString().slice(0, 7);
      const amount = Number(p.amount);

      if (!byPartyAndMonth[partyId]) {
        byPartyAndMonth[partyId] = {
          party_id: partyId,
          party_name: partyName,
          months: {},
          total: 0,
        };
      }

      byPartyAndMonth[partyId].months[monthKey] =
        (byPartyAndMonth[partyId].months[monthKey] ?? 0) + amount;
      byPartyAndMonth[partyId].total += amount;
    }

    const allMonths = [...new Set(payments.map(p => p.date.toISOString().slice(0, 7)))].sort();

    return {
      months: allMonths,
      parties: Object.values(byPartyAndMonth).sort((a, b) => b.total - a.total),
    };
  }

  /**
   * Reporte de gastos por cuenta contable.
   * Agrupa pagos confirmados (CONFIRMED/PAID) por la cuenta contable asignada (account_id).
   * Los montos se expresan en moneda base usando converted_amount cuando existe.
   */
  async expensesByAccount(filters?: { date_from?: string; date_to?: string; account_id?: string; type?: string }) {
    const where: any = {
      deleted_at: null,
      status: { in: ['CONFIRMED', 'PAID'] },
    };

    if (filters?.date_from || filters?.date_to) {
      where.date = {};
      if (filters.date_from) where.date.gte = new Date(filters.date_from);
      if (filters.date_to) where.date.lte = new Date(filters.date_to);
    }

    if (filters?.account_id) {
      where.account_id = filters.account_id;
    }

    if (filters?.type) {
      where.type = filters.type;
    }

    const payments = await this.prisma.payments.findMany({
      where,
      include: {
        account: { select: { id: true, code: true, name: true, account_type: true } },
        party: { select: { id: true, name: true } },
      },
      orderBy: { date: 'desc' },
    });

    const byAccount: Record<string, {
      account_id: string;
      code: string;
      name: string;
      account_type: string;
      count: number;
      total_base: number;
      by_currency: Record<string, number>;
      payments: Array<{
        id: string;
        number: number;
        date: Date;
        party_name: string | null;
        payment_method: string;
        amount: number;
        currency_code: string;
        converted_amount: number | null;
      }>;
    }> = {};

    const unassigned: typeof byAccount[string]['payments'] = [];

    for (const p of payments) {
      const base = Number(p.converted_amount ?? p.amount) || 0;
      const item = {
        id: p.id,
        number: p.number,
        date: p.date,
        party_name: p.party?.name ?? null,
        payment_method: p.payment_method,
        amount: Number(p.amount),
        currency_code: p.currency_code,
        converted_amount: p.converted_amount ? Number(p.converted_amount) : null,
      };

      if (!p.account_id || !p.account) {
        unassigned.push(item);
        continue;
      }

      if (!byAccount[p.account_id]) {
        byAccount[p.account_id] = {
          account_id: p.account_id,
          code: p.account.code,
          name: p.account.name,
          account_type: p.account.account_type,
          count: 0,
          total_base: 0,
          by_currency: {},
          payments: [],
        };
      }

      byAccount[p.account_id].count += 1;
      byAccount[p.account_id].total_base += base;
      byAccount[p.account_id].by_currency[p.currency_code] =
        (byAccount[p.account_id].by_currency[p.currency_code] ?? 0) + Number(p.amount);
      byAccount[p.account_id].payments.push(item);
    }

    const accounts = Object.values(byAccount)
      .map(a => ({ ...a, payments: a.payments.sort((x, y) => y.date.getTime() - x.date.getTime()) }))
      .sort((a, b) => b.total_base - a.total_base);

    const totalBase = accounts.reduce((s, a) => s + a.total_base, 0);

    return {
      accounts,
      unassigned: {
        count: unassigned.length,
        total_base: unassigned.reduce((s, p) => s + (p.converted_amount ?? p.amount), 0),
        payments: unassigned,
      },
      total_base: totalBase,
      period: {
        date_from: filters?.date_from ?? null,
        date_to: filters?.date_to ?? null,
      },
    };
  }

  private buildExpensesWhere(filters?: { date_from?: string; date_to?: string; account_id?: string; type?: string }) {
    // Reporte de gastos: solo salidas (PAYMENT/EXPENSE), nunca cobros.
    const where: Record<string, any> = {
      deleted_at: null,
      status: { in: ['CONFIRMED', 'PAID'] },
      type: { in: ['PAYMENT', 'EXPENSE'] },
    };

    if (filters?.date_from || filters?.date_to) {
      where.date = {};
      if (filters.date_from) where.date.gte = new Date(filters.date_from);
      if (filters.date_to) where.date.lte = new Date(filters.date_to);
    }

    if (filters?.account_id) {
      where.account_id = filters.account_id;
    }

    if (filters?.type && filters.type !== 'ALL') {
      where.type = filters.type;
    }

    return where;
  }

  private async resolveExpenseCompanies(companyIds: string[] | undefined, userId: string): Promise<ExpenseCompany[]> {
    const uniqueIds = [...new Set((companyIds ?? []).filter(Boolean))];
    const memberships = await this.db.getDefaultClient().company_users.findMany({
      where: {
        user_id: userId,
        ...(uniqueIds.length ? { company_id: { in: uniqueIds } } : {}),
        company: { deleted_at: null, subdomain: { not: null } },
      },
      select: { company: { select: { id: true, name: true, subdomain: true, schema_name: true } } },
      orderBy: { company: { name: 'asc' } },
    });

    if (uniqueIds.length && memberships.length !== uniqueIds.length) {
      throw new ForbiddenException('Una o más empresas no están disponibles para este usuario');
    }
    if (!memberships.length) {
      throw new BadRequestException('No hay empresas disponibles para consolidar');
    }

    return memberships.map((membership) => membership.company);
  }

/**
   * Gastos por cuenta contable consolidados entre varias empresas.
   * Solo salidas (gastos), neto sin impuestos, mes del pago.
   * Etiquetas literales: Total general, Total por cuenta, Total Neto, Total mensual.
   */
  async consolidatedExpensesByAccount(filters: ExpenseFilters, userId: string): Promise<ConsolidatedExpenseReport> {
    const companies = await this.resolveExpenseCompanies(filters.company_ids, userId);
    const where = this.buildExpensesWhere(filters);
    // Account identifiers are tenant-local; consolidate the selected account by code.
    if (filters.account_id) {
      const account = await this.prisma.accounts.findFirst({
        where: { id: filters.account_id, deleted_at: null },
        select: { code: true },
      });
      if (!account) throw new BadRequestException('Cuenta contable no disponible');
      delete where.account_id;
      where.account = { code: account.code, deleted_at: null };
    }

    const accounts: Record<string, ExpenseAccountGroup> = {};
    const unassigned: ExpensePaymentItem[] = [];
    const monthlyMap: Record<string, ExpenseMonthlyRow> = {};
    const rubroMap: Record<string, { count: number; total_por_cuenta: number; total_neto: number }> = {};
    for (const rubro of EXPENSE_RUBROS) {
      rubroMap[rubro] = { count: 0, total_por_cuenta: 0, total_neto: 0 };
    }
    const totals = {
      total_general: 0,
      total_neto: 0,
      total_por_cuenta: 0,
      unassigned: 0,
      count: 0,
    };

    for (const company of companies) {
      const tenantDb = company.schema_name || (company.subdomain ? `${company.subdomain}_db` : null);
      if (!tenantDb) throw new BadRequestException(`La empresa ${company.name} no tiene un tenant configurado`);

      await this.db.withTemporaryTenantClient(tenantDb, async (client) => {
        // Pagos de tesorería, excluyendo los vinculados a vales de RRHH
        // (esos se toman directamente desde hr_vales para no duplicar).
        const payments = await client.payments.findMany({
          where: {
            ...where,
            NOT: {
              documents: {
                some: { document: { document_types: { category: 'VALE' } } },
              },
            },
          },
          include: {
            account: { select: { id: true, code: true, name: true, account_type: true } },
            party: { select: { name: true } },
            documents: {
              select: {
                amount_applied: true,
                document: {
                  select: {
                    id: true,
                    number: true,
                    ref: true,
                    subtotal: true,
                    total: true,
                    total_taxes: true,
                    document_types: { select: { code: true, description: true } },
                  },
                },
              },
            },
          },
        });

        // Vales de RRHH: todos los pagos a personas excepto retiros de socios
        // (RETIRO) y aportes de capital (APORTE, ingreso). Mes del pago.
        const valeDateWhere: Record<string, any> = { deleted_at: null, status: { in: ['CONFIRMED', 'PAID'] }, type: { notIn: ['RETIRO', 'APORTE'] } };
        if (filters?.date_from || filters?.date_to) {
          valeDateWhere.date = {};
          if (filters.date_from) valeDateWhere.date.gte = new Date(filters.date_from);
          if (filters.date_to) valeDateWhere.date.lte = new Date(filters.date_to);
        }
        const hrVales = await client.hr_vales.findMany({
          where: valeDateWhere,
          include: { party: { select: { name: true } } },
          orderBy: [{ date: 'asc' }, { number: 'asc' }],
        });

        const processExpense = (item: ExpensePaymentItem, account: { id?: string; code: string; name: string; account_type?: string } | null) => {
          const base = item.base;
          const net = item.net;
          const month = item.date.toISOString().slice(0, 7);

          const monthly = monthlyMap[month] ?? (monthlyMap[month] = {
            month,
            total_mensual: 0,
            total_neto: 0,
            by_company: {},
          });
          monthly.total_mensual += base;
          monthly.total_neto += net;
          monthly.by_company[company.id] = (monthly.by_company[company.id] ?? 0) + base;

          totals.total_general += base;
          totals.total_neto += net;
          totals.count += 1;

          const rubro = classifyExpenseRubro(account);
          const rubroRow = rubroMap[rubro] ?? (rubroMap[rubro] = { count: 0, total_por_cuenta: 0, total_neto: 0 });
          rubroRow.count += 1;
          rubroRow.total_por_cuenta += base;
          rubroRow.total_neto += net;

          if (!account?.id && !account?.code) {
            unassigned.push(item);
            totals.unassigned += base;
            return;
          }

          // Consolidación entre planes contables: la clave es el código de cuenta.
          const key = account.code || account.name || account.id || 'sin-codigo';
          const group = accounts[key] ?? (accounts[key] = {
            rubro,
            code: account.code,
            name: account.name,
            account_type: account.account_type ?? 'EXPENSE',
            count: 0,
            total_por_cuenta: 0,
            total_neto: 0,
            by_currency: {},
            monthly: {},
            monthly_neto: {},
            by_company: {},
            payments: [],
          });

          group.count += 1;
          group.total_por_cuenta += base;
          group.total_neto += net;
          group.by_currency[item.currency_code] = (group.by_currency[item.currency_code] ?? 0) + item.amount;
          group.monthly[month] = (group.monthly[month] ?? 0) + base;
          group.monthly_neto[month] = (group.monthly_neto[month] ?? 0) + net;
          group.by_company[company.id] = (group.by_company[company.id] ?? 0) + base;
          group.payments.push(item);
          totals.total_por_cuenta += base;
        };

        for (const p of payments) {
          let base = Number(p.converted_amount ?? p.amount) || 0;
          // Neto sin impuestos: proporción de subtotal sobre total de los comprobantes vinculados.
          let net = base;
          const links = p.documents ?? [];
          if (links.length > 0) {
            let applied = 0;
            let netApplied = 0;
            for (const link of links) {
              const amountApplied = Number(link.amount_applied) || 0;
              const docTotal = Number(link.document.total) || 0;
              const docSubtotal = Number(link.document.subtotal) || 0;
              applied += amountApplied;
              if (docTotal > 0) {
                netApplied += amountApplied * (docSubtotal / docTotal);
              } else {
                netApplied += amountApplied;
              }
            }
            if (applied > 0) {
              // Escalar al importe base del pago si difiere del aplicado.
              const ratio = applied > 0 ? netApplied / applied : 1;
              net = base * ratio;
            }
          }
          // Sin vínculo documental (p. ej. EXPENSE directo): el importe ya es el gasto neto registrado.
          net = Math.round(net * 100) / 100;
          base = Math.round(base * 100) / 100;

          const item: ExpensePaymentItem = {
            id: p.id,
            company_id: company.id,
            company_name: company.name,
            number: p.number,
            date: p.date,
            type: p.type,
            party_name: p.party?.name ?? null,
            payment_method: p.payment_method,
            amount: Number(p.amount),
            currency_code: p.currency_code,
            converted_amount: p.converted_amount ? Number(p.converted_amount) : null,
            base,
            net,
            description: p.description ?? null,
            reference: p.reference ?? null,
            documents: links.map((link) => ({
              id: link.document.id,
              number: link.document.number,
              type: link.document.document_types?.description
                || link.document.document_types?.code
                || 'Documento',
              ref: link.document.ref ?? null,
            })),
          };

          processExpense(item, p.account);
        }

        for (const v of hrVales) {
          // Ojo: en hr_vales, converted_amount es el equivalente en la OTRA moneda
          // (USD↔ARS), no en moneda base. Calcular base igual que hr.service:
          // ARS → amount; foreign → amount * exchange_rate.
          const rate = Number(v.exchange_rate) || 0;
          const rawAmount = Number(v.amount) || 0;
          const base = Math.round(
            (v.currency_code === 'ARS' ? rawAmount : rate > 0 ? rawAmount * rate : rawAmount) * 100,
          ) / 100;
          // Los vales no tienen comprobantes fiscales vinculados: neto = importe.
          const net = base;
          const item: ExpensePaymentItem = {
            id: v.id,
            company_id: company.id,
            company_name: company.name,
            number: v.number,
            date: v.paid_at ?? v.date,
            type: `VALE_${v.type}`,
            party_name: v.party?.name ?? null,
            payment_method: 'VALE',
            amount: rawAmount,
            currency_code: v.currency_code,
            converted_amount: v.currency_code === 'ARS' ? null : base,
            base,
            net,
            description: v.description ?? null,
            reference: null,
            documents: [],
          };
          // Cuenta sintética: los vales no traen account_id en tesorería.
          processExpense(item, {
            id: undefined,
            code: 'RRHH',
            name: 'Vales de personal (RRHH)',
            account_type: 'EXPENSE',
          });
        }
      });
    }

    const accountList = Object.values(accounts)
      .map((group) => ({
        ...group,
        payments: group.payments.sort((x, y) => y.date.getTime() - x.date.getTime()),
      }))
      .sort((a, b) => b.total_por_cuenta - a.total_por_cuenta);

    const rubroList: ExpenseRubroRow[] = EXPENSE_RUBROS.map((rubro) => ({
      rubro,
      count: rubroMap[rubro]?.count ?? 0,
      total_por_cuenta: rubroMap[rubro]?.total_por_cuenta ?? 0,
      total_neto: rubroMap[rubro]?.total_neto ?? 0,
    })).filter((row) => row.count > 0);

    return {
      generated_at: new Date().toISOString(),
      period: { date_from: filters.date_from ?? null, date_to: filters.date_to ?? null },
      companies: companies.map(({ id, name, subdomain }) => ({ id, name, subdomain })),
      accounts: accountList,
      unassigned: {
        count: unassigned.length,
        total_por_cuenta: totals.unassigned,
        total_neto: unassigned.reduce((sum, item) => sum + item.net, 0),
        payments: unassigned.sort((x, y) => y.date.getTime() - x.date.getTime()),
      },
      monthly: Object.values(monthlyMap).sort((a, b) => a.month.localeCompare(b.month)),
      rubros: rubroList,
      totals,
      currency_note: 'Importes netos sin IVA u otros impuestos, según comprobantes vinculados. Mes del pago. Incluye vales de RRHH (excepto retiros de socios y aportes).',
    };
  }

  async listExpenseCompanies(userId: string) {
    const memberships = await this.db.getDefaultClient().company_users.findMany({
      where: { user_id: userId, company: { deleted_at: null, subdomain: { not: null } } },
      select: { company: { select: { id: true, name: true, subdomain: true } } },
      orderBy: { company: { name: 'asc' } },
    });
    return memberships.map((membership) => membership.company);
  }

  /**
   * Catálogo de cuentas contables por empresa para asignar movimientos
   * sin cuenta del reporte de gastos consolidado.
   */
  async listAssignmentAccounts(companyIds: string[] | undefined, userId: string) {
    const companies = await this.resolveExpenseCompanies(companyIds, userId);
    const result: Array<{
      company_id: string;
      company_name: string;
      accounts: Array<{ id: string; code: string; name: string; account_type: string }>;
    }> = [];

    for (const company of companies) {
      const tenantDb = this.resolveTenantDbName(company);
      const accounts = await this.db.withTemporaryTenantClient(tenantDb, async (client) =>
        await client.accounts.findMany({
          where: { deleted_at: null, active: true },
          select: { id: true, code: true, name: true, account_type: true },
          orderBy: { code: 'asc' },
        }),
      );
      result.push({
        company_id: company.id,
        company_name: company.name,
        accounts: accounts.map((account) => ({
          id: account.id,
          code: account.code,
          name: account.name,
          account_type: account.account_type,
        })),
      });
    }

    return result;
  }

  /**
   * Asigna cuentas contables a movimientos sin cuenta del reporte.
   * Acepta uno o varios movimientos; cada uno lleva su empresa y su cuenta.
   * Fallas parciales no detienen el resto: se informan una por una.
   */
  async assignExpenseAccounts(
    items: Array<{ payment_id: string; company_id: string; account_id: string }>,
    userId: string,
  ) {
    if (!items?.length) {
      throw new BadRequestException('No hay movimientos para asignar');
    }

    const companyIds = [...new Set(items.map((item) => item.company_id))];
    const companies = await this.resolveExpenseCompanies(companyIds, userId);

    const assigned: string[] = [];
    const failed: Array<{ payment_id: string; message: string }> = [];

    for (const company of companies) {
      const companyItems = items.filter((item) => item.company_id === company.id);
      if (!companyItems.length) continue;

      const tenantDb = this.resolveTenantDbName(company);
      await this.db.withTemporaryTenantClient(tenantDb, async (client) => {
        const accountCache = new Map<string, boolean>();

        const isAccountAvailable = async (accountId: string) => {
          const cached = accountCache.get(accountId);
          if (cached !== undefined) return cached;
          const account = await client.accounts.findFirst({
            where: { id: accountId, deleted_at: null, active: true },
            select: { id: true },
          });
          const available = Boolean(account);
          accountCache.set(accountId, available);
          return available;
        };

        for (const item of companyItems) {
          try {
            const payment = await client.payments.findFirst({
              where: { id: item.payment_id, deleted_at: null },
              select: { id: true, account_id: true },
            });
            if (!payment) {
              failed.push({ payment_id: item.payment_id, message: 'El movimiento ya no existe' });
              continue;
            }
            if (payment.account_id) {
              failed.push({
                payment_id: item.payment_id,
                message: 'El movimiento ya tiene cuenta contable asignada',
              });
              continue;
            }
            if (!(await isAccountAvailable(item.account_id))) {
              failed.push({
                payment_id: item.payment_id,
                message: 'La cuenta contable no está disponible en esta empresa',
              });
              continue;
            }

            await client.payments.update({
              where: { id: payment.id },
              data: { account_id: item.account_id, updated_by: userId },
            });
            assigned.push(item.payment_id);
          } catch (error: any) {
            failed.push({
              payment_id: item.payment_id,
              message: error?.message || 'No se pudo asignar la cuenta',
            });
          }
        }
      });
    }

    return { assigned_count: assigned.length, failed };
  }

  private resolveTenantDbName(company: ExpenseCompany): string {
    const tenantDb = company.schema_name || (company.subdomain ? `${company.subdomain}_db` : null);
    if (!tenantDb) {
      throw new BadRequestException(`La empresa ${company.name} no tiene un tenant configurado`);
    }
    return tenantDb;
  }

  async exportConsolidatedExpensesByAccount(
    filters: ExpenseFilters,
    userId: string,
    format: 'xlsx' | 'pdf',
  ): Promise<{ filename: string; contentType: string; buffer: Buffer }> {
    const report = await this.consolidatedExpensesByAccount(filters, userId);
    const baseName = `gastos-por-cuenta-consolidado-${filters.date_from ?? 'inicio'}-${filters.date_to ?? 'hoy'}`;
    if (format === 'xlsx') {
      return {
        filename: `${baseName}.xlsx`,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: this.expensesReportToExcel(report),
      };
    }
    return {
      filename: `${baseName}.pdf`,
      contentType: 'application/pdf',
      buffer: await this.expensesReportToPdf(report),
    };
  }

  private money(value: number) {
    return new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
  }

  private expensesReportToExcel(report: ConsolidatedExpenseReport) {
    const companyNames = report.companies.map((company) => company.name);
    const companyTotal = (companyId: string) =>
      report.monthly.reduce((sum, row) => sum + (row.by_company[companyId] ?? 0), 0);

    // Hoja: rubros con etiquetas literales del pedido
    const rubroRows = report.rubros.map((row) => ({
      Rubro: row.rubro,
      Movimientos: row.count,
      'Total por cuenta': row.total_por_cuenta,
      'Total Neto': row.total_neto,
    }));
    rubroRows.push({
      Rubro: 'TOTAL GENERAL',
      Movimientos: report.totals.count,
      'Total por cuenta': report.totals.total_general,
      'Total Neto': report.totals.total_neto,
    });
    const rubros = XLSX.utils.json_to_sheet(rubroRows);
    rubros['!cols'] = [{ wch: 32 }, { wch: 12 }, { wch: 20 }, { wch: 20 }];

    // Hoja: total por cuenta contable
    const summaryRows = report.accounts.map((account) => ({
      Rubro: account.rubro,
      Cuenta: account.code,
      Nombre: account.name,
      Movimientos: account.count,
      ...Object.fromEntries(report.companies.map((company) => [company.name, account.by_company[company.id] ?? 0])),
      'Total por cuenta': account.total_por_cuenta,
      'Total Neto': account.total_neto,
    }));
    summaryRows.push({
      Rubro: '',
      Cuenta: '',
      Nombre: 'TOTAL GENERAL',
      Movimientos: report.totals.count,
      ...Object.fromEntries(report.companies.map((company) => [company.name, companyTotal(company.id)])),
      'Total por cuenta': report.totals.total_general,
      'Total Neto': report.totals.total_neto,
    });
    const summary = XLSX.utils.json_to_sheet(summaryRows);
    summary['!cols'] = [
      { wch: 28 }, { wch: 10 }, { wch: 40 }, { wch: 12 },
      ...companyNames.map(() => ({ wch: 18 })),
      { wch: 20 }, { wch: 20 },
    ];

    // Hoja: total mensual
    const monthlyRows = report.monthly.flatMap((row) => [
      {
        Mes: row.month,
        Empresa: 'Consolidado',
        'Total mensual': row.total_mensual,
        'Total Neto': row.total_neto,
      },
      ...report.companies.map((company) => ({
        Mes: row.month,
        Empresa: company.name,
        'Total mensual': row.by_company[company.id] ?? 0,
        'Total Neto': '',
      })),
    ]);
    monthlyRows.push({
      Mes: 'TOTAL',
      Empresa: 'Consolidado',
      'Total mensual': report.totals.total_general,
      'Total Neto': report.totals.total_neto,
    });
    const monthly = XLSX.utils.json_to_sheet(monthlyRows);
    monthly['!cols'] = [{ wch: 14 }, { wch: 24 }, { wch: 20 }, { wch: 20 }];

    const detail = XLSX.utils.json_to_sheet(
      report.accounts.flatMap((account) =>
        account.payments.map((payment) => ({
          Rubro: account.rubro,
          Empresa: payment.company_name,
          Cuenta: account.code,
          Nombre: account.name,
          Fecha: payment.date.toISOString().slice(0, 10),
          Numero: payment.number,
          Tercero: payment.party_name ?? '',
          Importe: payment.amount,
          'Total por cuenta': payment.base,
          'Total Neto': payment.net,
          Moneda: payment.currency_code,
        })),
      ),
    );
    detail['!cols'] = [
      { wch: 28 }, { wch: 18 }, { wch: 10 }, { wch: 36 }, { wch: 12 }, { wch: 10 },
      { wch: 28 }, { wch: 14 }, { wch: 18 }, { wch: 18 }, { wch: 10 },
    ];

    const info = XLSX.utils.aoa_to_sheet([
      ['Gastos por cuenta contable · Consolidado'],
      ['Empresas', report.companies.map((company) => company.name).join(', ')],
      ['Desde', report.period.date_from ?? ''],
      ['Hasta', report.period.date_to ?? ''],
      ['Generado', report.generated_at],
      ['Total general', report.totals.total_general],
      ['Total por cuenta', report.totals.total_por_cuenta],
      ['Total Neto', report.totals.total_neto],
      ['Movimientos sin cuenta', report.unassigned.count],
      ['Nota', report.currency_note],
    ]);
    info['!cols'] = [{ wch: 30 }, { wch: 80 }];

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, rubros, 'Rubros');
    XLSX.utils.book_append_sheet(workbook, summary, 'Total por cuenta');
    XLSX.utils.book_append_sheet(workbook, monthly, 'Total mensual');
    XLSX.utils.book_append_sheet(workbook, detail, 'Detalle');
    XLSX.utils.book_append_sheet(workbook, info, 'Información');
    return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  private async expensesReportToPdf(report: ConsolidatedExpenseReport): Promise<Buffer> {
    const fontPath = join(process.cwd(), 'node_modules', 'pdfmake', 'build', 'fonts', 'Roboto');
    pdfMake.setFonts({
      Roboto: {
        normal: join(fontPath, 'Roboto-Regular.ttf'),
        bold: join(fontPath, 'Roboto-Medium.ttf'),
        italics: join(fontPath, 'Roboto-Italic.ttf'),
        bolditalics: join(fontPath, 'Roboto-MediumItalic.ttf'),
      },
    });
    pdfMake.setUrlAccessPolicy(() => false);

    const companyNames = report.companies.map((company) => company.name);

    // Tabla de rubros (etiquetas literales)
    const rubroBody: unknown[][] = [
      [
        { text: 'Rubro', style: 'tableHeader' },
        { text: 'Total por cuenta', style: 'tableHeader', alignment: 'right' as const },
        { text: 'Total Neto', style: 'tableHeader', alignment: 'right' as const },
      ],
      ...report.rubros.map((row) => [
        { text: row.rubro, fontSize: 8 },
        { text: this.money(row.total_por_cuenta), alignment: 'right', fontSize: 8 },
        { text: this.money(row.total_neto), alignment: 'right', fontSize: 8 },
      ]),
      [
        { text: 'TOTAL GENERAL', bold: true, fillColor: '#e2e8f0' },
        { text: this.money(report.totals.total_general), alignment: 'right', bold: true, fillColor: '#e2e8f0' },
        { text: this.money(report.totals.total_neto), alignment: 'right', bold: true, fillColor: '#e2e8f0' },
      ],
    ];

    // Tabla por cuenta contable
    const header = [
      { text: 'Cód.', style: 'tableHeader' },
      { text: 'Cuenta', style: 'tableHeader' },
      { text: 'Cant.', style: 'tableHeader', alignment: 'right' as const },
      ...companyNames.map((name) => ({ text: name, style: 'tableHeader', alignment: 'right' as const })),
      { text: 'Total por cuenta', style: 'tableHeader', alignment: 'right' as const },
      { text: 'Total Neto', style: 'tableHeader', alignment: 'right' as const },
    ];
    const body: unknown[][] = [header];
    for (const account of report.accounts) {
      body.push([
        { text: account.code, fontSize: 7 },
        { text: account.name, fontSize: 7 },
        { text: String(account.count), alignment: 'right', fontSize: 7 },
        ...report.companies.map((company) => ({
          text: this.money(account.by_company[company.id] ?? 0),
          alignment: 'right' as const,
          fontSize: 7,
        })),
        { text: this.money(account.total_por_cuenta), alignment: 'right', bold: true, fontSize: 7 },
        { text: this.money(account.total_neto), alignment: 'right', fontSize: 7 },
      ]);
    }
    body.push([
      { text: '', fillColor: '#e2e8f0' },
      { text: 'TOTAL GENERAL', bold: true, fillColor: '#e2e8f0' },
      { text: String(report.totals.count), alignment: 'right', bold: true, fillColor: '#e2e8f0' },
      ...report.companies.map((company) => ({
        text: this.money(report.monthly.reduce((sum, row) => sum + (row.by_company[company.id] ?? 0), 0)),
        alignment: 'right' as const,
        bold: true,
        fillColor: '#e2e8f0',
      })),
      { text: this.money(report.totals.total_general), alignment: 'right', bold: true, fillColor: '#e2e8f0' },
      { text: this.money(report.totals.total_neto), alignment: 'right', bold: true, fillColor: '#e2e8f0' },
    ]);

    // Tabla total mensual
    const monthlyBody: unknown[][] = [
      [
        { text: 'Mes', style: 'tableHeader' },
        { text: 'Total mensual', style: 'tableHeader', alignment: 'right' as const },
        { text: 'Total Neto', style: 'tableHeader', alignment: 'right' as const },
      ],
      ...report.monthly.map((row) => [
        { text: row.month, fontSize: 8 },
        { text: this.money(row.total_mensual), alignment: 'right', fontSize: 8 },
        { text: this.money(row.total_neto), alignment: 'right', fontSize: 8 },
      ]),
      [
        { text: 'TOTAL GENERAL', bold: true, fillColor: '#e2e8f0' },
        { text: this.money(report.totals.total_general), alignment: 'right', bold: true, fillColor: '#e2e8f0' },
        { text: this.money(report.totals.total_neto), alignment: 'right', bold: true, fillColor: '#e2e8f0' },
      ],
    ];

    const widths = [
      '7%',
      '24%',
      '6%',
      ...companyNames.map(() => `${Math.max(Math.floor(38 / Math.max(companyNames.length, 1)), 8)}%`),
      '13%',
      '12%',
    ];

    const docDefinition: any = {
      pageSize: 'A4',
      pageOrientation: 'landscape',
      pageMargins: [24, 36, 24, 36],
      defaultStyle: { font: 'Roboto', fontSize: 9 },
      content: [
        { text: 'Gastos por cuenta contable · Consolidado', style: 'header' },
        {
          columns: [
            { text: `Período: ${report.period.date_from ?? 'inicio'} a ${report.period.date_to ?? 'hoy'}`, fontSize: 8 },
            { text: `Empresas: ${report.companies.map((c => c.name)).join(', ')}`, fontSize: 8, alignment: 'right' },
          ],
          margin: [0, 4, 0, 8],
        },
        { text: 'Rubros', style: 'subheader', margin: [0, 6, 0, 4] },
        { table: { headerRows: 1, widths: ['40%', '30%', '30%'], body: rubroBody }, layout: 'lightHorizontalLines' },
        { text: 'Total por cuenta', style: 'subheader', margin: [0, 12, 0, 4] },
        { table: { headerRows: 1, widths, body }, layout: 'lightHorizontalLines' },
        { text: 'Total mensual', style: 'subheader', margin: [0, 12, 0, 4] },
        { table: { headerRows: 1, widths: ['34%', '33%', '33%'], body: monthlyBody }, layout: 'lightHorizontalLines' },
        {
          columns: [
            { text: `Total general: ${this.money(report.totals.total_general)}`, bold: true },
            { text: `Total por cuenta: ${this.money(report.totals.total_por_cuenta)}`, bold: true, alignment: 'center' },
            { text: `Total Neto: ${this.money(report.totals.total_neto)}`, bold: true, alignment: 'right' },
          ],
          margin: [0, 12, 0, 4],
        },
        {
          text: report.unassigned.count > 0
            ? `Movimientos sin cuenta contable: ${report.unassigned.count} · ${this.money(report.unassigned.total_por_cuenta)}`
            : 'Todos los movimientos tienen cuenta contable asignada.',
          fontSize: 8,
          color: report.unassigned.count > 0 ? '#b45309' : '#15803d',
        },
        { text: report.currency_note, fontSize: 7, color: '#64748b', margin: [0, 6, 0, 0] },
        { text: `Generado: ${report.generated_at}`, fontSize: 7, color: '#64748b' },
      ],
      styles: {
        header: { fontSize: 14, bold: true, margin: [0, 0, 0, 4] },
        subheader: { fontSize: 11, bold: true },
        tableHeader: { bold: true, fontSize: 8, color: '#1e293b' },
      },
    };

    return await (pdfMake as any).createPdf(docDefinition).getBuffer() as Buffer;
  }

  async bankExpenses(filters?: {
    date_from?: string;
    date_to?: string;
    account_id?: string;
    currency_code?: string;
    concept_id?: string;
    concept_type?: string;
    nature?: string;
    source?: string;
  }) {
    const where: Record<string, any> = { deleted_at: null, bank_concept_id: { not: null } };
    if (filters?.date_from || filters?.date_to) {
      where.date = {};
      if (filters.date_from) where.date.gte = new Date(filters.date_from);
      if (filters.date_to) where.date.lte = new Date(filters.date_to);
    }
    if (filters?.account_id) where.bank_account_id = filters.account_id;
    if (filters?.currency_code) where.currency_code = filters.currency_code;
    if (filters?.concept_id) where.bank_concept_id = filters.concept_id;
    if (filters?.nature) where.nature = filters.nature;
    if (filters?.concept_type) where.bank_concept = { concept_type: filters.concept_type };
    if (filters?.source) where.operation = { source_type: filters.source };

    const movements = await this.prisma.bank_account_movements.findMany({
      where,
      include: {
        bank_concept: { select: { id: true, code: true, name: true, concept_type: true, nature: true } },
        bank_account: { select: { id: true, name: true, bank_name: true, currency_code: true } },
        operation: { select: { id: true, operation_type: true, source_type: true, source_id: true } },
      },
      orderBy: { date: 'desc' },
    });

    const collectionsWhere: Record<string, any> = { deleted_at: null, date: {} };
    if (filters?.date_from) collectionsWhere.date.gte = new Date(filters.date_from);
    if (filters?.date_to) collectionsWhere.date.lte = new Date(filters.date_to);
    const collectionsAgg = await this.prisma.bank_account_movements.aggregate({
      _sum: { amount: true },
      where: { ...collectionsWhere, amount: { gt: 0 } },
    });

    let totalExpenses = 0;
    let commissions = 0;
    let taxes = 0;
    let iva = 0;
    let retentions = 0;
    const byConcept: Record<string, { concept: string; code: string; category: string; count: number; total: number }> = {};
    const byCategory: Record<string, { category: string; count: number; total: number }> = {};
    const byBank: Record<string, { bank_account_id: string; name: string; count: number; total: number }> = {};
    const byMonth: Record<string, number> = {};

    for (const m of movements) {
      const amount = Number(m.amount);
      const abs = Math.abs(amount);
      const category = m.bank_concept?.concept_type ?? 'OTHER';
      const isRetention = category === 'RETENTION';

      iva += Number(m.tax_amount ?? 0);
      if (isRetention) {
        retentions += abs;
      } else if (amount < 0) {
        totalExpenses += abs;
        if (['FEE', 'COMMISSION', 'EXPENSE'].includes(category) || m.type === 'FEE') commissions += abs;
        if (category === 'TAX' || m.type === 'TAX') taxes += abs;
      }

      const conceptKey = m.bank_concept?.id ?? 'unknown';
      const c = (byConcept[conceptKey] ??= {
        concept: m.bank_concept?.name ?? 'Sin concepto',
        code: m.bank_concept?.code ?? '-',
        category,
        count: 0,
        total: 0,
      });
      c.count += 1;
      c.total += isRetention ? 0 : abs;

      const cat = (byCategory[category] ??= { category, count: 0, total: 0 });
      cat.count += 1;
      cat.total += isRetention ? 0 : abs;

      const bankKey = m.bank_account?.id ?? 'unknown';
      const b = (byBank[bankKey] ??= {
        bank_account_id: bankKey,
        name: m.bank_account ? `${m.bank_account.bank_name} - ${m.bank_account.name}` : 'Sin cuenta',
        count: 0,
        total: 0,
      });
      b.count += 1;
      b.total += isRetention ? 0 : abs;

      const month = `${m.date.getFullYear()}-${String(m.date.getMonth() + 1).padStart(2, '0')}`;
      byMonth[month] = (byMonth[month] ?? 0) + (isRetention ? 0 : abs);
    }

    const totalCollections = Number(collectionsAgg._sum.amount ?? 0);
    const expenseRatio = totalCollections > 0 ? (totalExpenses / totalCollections) * 100 : 0;

    const round = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

    return {
      summary: {
        total_expenses: round(totalExpenses),
        commissions: round(commissions),
        taxes: round(taxes),
        iva: round(iva),
        retentions: round(retentions),
        total_collections: round(totalCollections),
        expense_ratio: round(expenseRatio),
        count: movements.length,
      },
      by_concept: Object.values(byConcept)
        .map((c) => ({ ...c, total: round(c.total) }))
        .sort((a, b) => b.total - a.total),
      by_category: Object.values(byCategory)
        .map((c) => ({ ...c, total: round(c.total) }))
        .sort((a, b) => b.total - a.total),
      by_bank: Object.values(byBank)
        .map((b) => ({ ...b, total: round(b.total) }))
        .sort((a, b) => b.total - a.total),
      monthly: Object.entries(byMonth)
        .map(([month, total]) => ({ month, total: round(total) }))
        .sort((a, b) => a.month.localeCompare(b.month)),
      movements: movements.map((m) => ({
        id: m.id,
        date: m.date,
        type: m.type,
        nature: m.nature,
        movement_nature: m.nature,
        amount: Number(m.amount),
        base_amount: m.base_amount == null ? null : Number(m.base_amount),
        tax_amount: m.tax_amount == null ? null : Number(m.tax_amount),
        total_amount: m.total_amount == null ? null : Number(m.total_amount),
        currency_code: m.currency_code,
        description: m.description,
        concept_id: m.bank_concept?.id ?? null,
        concept_code: m.bank_concept?.code ?? null,
        concept_name: m.bank_concept?.name ?? null,
        concept_type: m.bank_concept?.concept_type ?? null,
        bank_account_id: m.bank_account_id,
        bank_account_name: m.bank_account ? `${m.bank_account.bank_name} - ${m.bank_account.name}` : null,
        source_type: m.operation?.source_type ?? m.reference_type ?? null,
        source_id: m.operation?.source_id ?? m.reference_id ?? null,
        reference: m.reference,
      })),
      period: {
        date_from: filters?.date_from ?? null,
        date_to: filters?.date_to ?? null,
      },
    };
  }
}
