import { Prisma } from '@/generated/prisma/client';

export interface UsdAccountBalance {
  account_id: string;
  balance: number | null;
  missing_rates: number;
  unrepresented_balance: boolean;
}

export interface UsdAccountEntry {
  id: string;
  amount: number | null;
  balance_before: number | null;
  balance_after: number | null;
}

export type UsdAccountStatementRow = UsdAccountBalance & {
  entry_id: string | null;
  entry_amount: number | null;
  entry_balance_before: number | null;
  entry_balance_after: number | null;
};

function usdLedger(partyId?: string) {
  return Prisma.sql`
    WITH base AS (
      SELECT id, code FROM tenant.currencies
      WHERE active AND deleted_at IS NULL AND (is_base OR code = 'ARS')
      ORDER BY is_base DESC, code LIMIT 1
    ), usd AS (
      SELECT id FROM tenant.currencies WHERE code = 'USD' AND deleted_at IS NULL
    ), accounts AS (
      SELECT a.id, a.balance, base.id AS base_id, COALESCE(base.code, 'ARS') AS base_code, usd.id AS usd_id
      FROM tenant.current_accounts a LEFT JOIN base ON true LEFT JOIN usd ON true
      WHERE a.deleted_at IS NULL ${partyId ? Prisma.sql`AND a.party_id = ${partyId}::uuid` : Prisma.empty}
    ), movements AS (
      SELECT e.id, a.id AS account_id, e.date, e.created_at, e.balance_before, e.balance_after,
             e.amount, e.currency_code, e.rate_type, e.reference_type,
             e.balance_after - e.balance_before AS native_delta, a.base_code, a.base_id, a.usd_id,
             CASE WHEN a.base_code = 'ARS' AND e.currency_code = 'ARS' THEN
               COALESCE(CASE WHEN e.exchange_rate > 0 AND e.exchange_rate <> 1 THEN e.exchange_rate END,
                        CASE WHEN p.currency_code IN ('ARS', 'USD') AND p.exchange_rate > 0 AND p.exchange_rate <> 1 THEN p.exchange_rate END)
             END AS recorded_rate
      FROM accounts a
      JOIN tenant.current_account_entries e ON e.current_account_id = a.id AND e.deleted_at IS NULL
      LEFT JOIN tenant.payments p ON p.id = e.payment_id
      WHERE NOT EXISTS (
        SELECT 1 FROM tenant.documents d JOIN tenant.document_types dt ON dt.id = d.document_type_id
        WHERE d.id = e.reference_id AND d.status = CASE
          WHEN dt.category = 'ORDER' AND dt.direction = 1 THEN 8
          WHEN dt.category = 'QUOTE' THEN 6 ELSE 3 END
          AND e.reference_type IN ('document', 'document_reversal', 'order_invoice_replacement', 'order_invoice_replacement_reversal')
      )
    ), valued AS (
      SELECT m.*,
        CASE WHEN m.base_code = 'USD' THEN m.native_delta
             WHEN m.native_delta = 0 OR m.reference_type = 'exchange_difference' THEN 0
             WHEN m.currency_code = 'USD' THEN sign(m.native_delta) * abs(m.amount)
             ELSE round(m.native_delta / COALESCE(m.recorded_rate, history.base_per_usd), 2)
        END AS usd_delta
      FROM movements m
      LEFT JOIN LATERAL (
        SELECT CASE WHEN r.from_currency_id = m.usd_id THEN r.rate ELSE 1 / r.rate END AS base_per_usd
        FROM tenant.currency_rates r
        WHERE m.base_code <> 'USD' AND m.currency_code <> 'USD' AND m.recorded_rate IS NULL
          AND m.native_delta <> 0 AND m.reference_type IS DISTINCT FROM 'exchange_difference'
          AND ((r.from_currency_id = m.usd_id AND r.to_currency_id = m.base_id)
            OR (r.from_currency_id = m.base_id AND r.to_currency_id = m.usd_id))
          AND r.effective_date <= m.date AND r.rate > 0 AND r.active AND r.deleted_at IS NULL
          AND (r.rate_type = m.rate_type OR r.rate_type = 'OFFICIAL')
        ORDER BY (r.from_currency_id = m.usd_id) DESC, (r.rate_type = COALESCE(m.rate_type, 'OFFICIAL')) DESC,
                 r.effective_date DESC, r.created_at DESC
        LIMIT 1
      ) history ON true
    ), totals AS (
      SELECT a.id AS account_id,
             CASE WHEN a.base_code = 'USD' THEN a.balance
                  WHEN count(v.id) FILTER (WHERE v.usd_delta IS NULL) = 0
                    AND a.balance = COALESCE(sum(v.native_delta), 0) THEN COALESCE(sum(v.usd_delta), 0)
             END::double precision AS balance,
             count(v.id) FILTER (WHERE v.usd_delta IS NULL)::int AS missing_rates,
             (a.base_code <> 'USD' AND a.balance <> COALESCE(sum(v.native_delta), 0)) AS unrepresented_balance
      FROM accounts a LEFT JOIN valued v ON v.account_id = a.id
      GROUP BY a.id, a.base_code, a.balance
    )
  `;
}

export function usdAccountBalancesQuery() {
  return Prisma.sql`${usdLedger()} SELECT * FROM totals`;
}

export function usdAccountStatementQuery(partyId: string) {
  return Prisma.sql`${usdLedger(partyId)}, running AS (
    SELECT v.*,
           sum(v.usd_delta) OVER chronological AS known_balance,
           count(*) FILTER (WHERE v.usd_delta IS NULL) OVER chronological AS missing_through_entry
    FROM valued v
    WINDOW chronological AS (ORDER BY v.date, v.created_at, v.id ROWS UNBOUNDED PRECEDING)
  )
  SELECT t.*, r.id AS entry_id, abs(r.usd_delta)::double precision AS entry_amount,
         CASE WHEN r.base_code = 'USD' THEN r.balance_before
              WHEN NOT t.unrepresented_balance AND r.missing_through_entry = (r.usd_delta IS NULL)::int
                THEN COALESCE(r.known_balance, 0) - COALESCE(r.usd_delta, 0)
         END::double precision AS entry_balance_before,
         CASE WHEN r.base_code = 'USD' THEN r.balance_after
              WHEN NOT t.unrepresented_balance AND r.missing_through_entry = 0 THEN r.known_balance
         END::double precision AS entry_balance_after
  FROM totals t LEFT JOIN running r ON r.account_id = t.account_id`;
}

export function readUsdAccountStatement(rows: UsdAccountStatementRow[]) {
  const first = rows[0];
  if (!first) return null;

  return {
    account_id: first.account_id,
    balance: first.balance,
    missing_rates: first.missing_rates,
    unrepresented_balance: first.unrepresented_balance,
    entries: rows.flatMap((row): UsdAccountEntry[] => row.entry_id ? [{
      id: row.entry_id,
      amount: row.entry_amount,
      balance_before: row.entry_balance_before,
      balance_after: row.entry_balance_after,
    }] : []),
  };
}
