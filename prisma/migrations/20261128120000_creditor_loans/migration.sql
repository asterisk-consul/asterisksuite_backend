-- Base de cada empresa (tenant). Conserva las fichas y movimientos existentes.
ALTER TYPE tenant."PartyType" ADD VALUE IF NOT EXISTS 'CREDITOR';

CREATE TABLE tenant.creditor_loans (
 id uuid PRIMARY KEY, party_id uuid NOT NULL REFERENCES tenant.business_parties(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 name varchar(150) NOT NULL, currency_code varchar(10) NOT NULL,
 capital_amount decimal(15,2) NOT NULL CHECK (capital_amount > 0),
 start_date date NOT NULL, first_due_date date NOT NULL, interval_months integer NOT NULL DEFAULT 1,
 status varchar(25) NOT NULL DEFAULT 'SIMULATION', origin varchar(25) NOT NULL DEFAULT 'EXISTING_DEBT',
 simulation_settings jsonb NOT NULL, notes varchar(2000),
 created_at timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP, created_by uuid,
 updated_at timestamp(6), updated_by uuid
);
CREATE INDEX creditor_loans_party_id_status_start_date_idx ON tenant.creditor_loans(party_id,status,start_date);
CREATE TABLE tenant.creditor_installments (
 id uuid PRIMARY KEY, loan_id uuid NOT NULL REFERENCES tenant.creditor_loans(id) ON DELETE RESTRICT ON UPDATE CASCADE, number integer NOT NULL,
 due_date date NOT NULL, capital_amount decimal(15,2) NOT NULL CHECK (capital_amount >= 0),
 interest_amount decimal(15,2) NOT NULL DEFAULT 0 CHECK (interest_amount >= 0),
 CONSTRAINT creditor_installments_loan_id_number_key UNIQUE(loan_id,number)
);
CREATE INDEX creditor_installments_due_date_idx ON tenant.creditor_installments(due_date);
CREATE TABLE tenant.creditor_interest_events (
 id uuid PRIMARY KEY, loan_id uuid NOT NULL REFERENCES tenant.creditor_loans(id) ON DELETE RESTRICT ON UPDATE CASCADE, effective_date date NOT NULL,
 amount decimal(15,2) NOT NULL, description varchar(500) NOT NULL, calculation jsonb NOT NULL, distribution jsonb NOT NULL,
 request_key uuid NOT NULL UNIQUE, created_at timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP, created_by uuid
);
CREATE INDEX creditor_interest_events_loan_id_effective_date_idx ON tenant.creditor_interest_events(loan_id,effective_date);
CREATE TABLE tenant.creditor_loan_payments (
 id uuid PRIMARY KEY, loan_id uuid NOT NULL REFERENCES tenant.creditor_loans(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 payment_id uuid NOT NULL UNIQUE REFERENCES tenant.payments(id) ON DELETE RESTRICT ON UPDATE CASCADE, purpose varchar(20) NOT NULL,
 allocations jsonb NOT NULL, request_key uuid NOT NULL UNIQUE, created_at timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX creditor_loan_payments_loan_id_idx ON tenant.creditor_loan_payments(loan_id);

INSERT INTO tenant.permissions(id,code,description,active,created_at,updated_at)
SELECT gen_random_uuid(),code,description,true,now(),now() FROM (VALUES
 ('creditors.read','Ver acreedores, préstamos y simulaciones'),
 ('creditors.create','Asociar acreedores y crear simulaciones'),
 ('creditors.confirm','Registrar deudas y activar préstamos'),
 ('creditors.interest','Registrar y ajustar intereses de acreedores'),
 ('creditors.pay','Registrar ingresos y devoluciones de préstamos'),
 ('creditors.cancel','Anular préstamos de acreedores')
) AS p(code,description) ON CONFLICT(code) DO NOTHING;
INSERT INTO tenant.business_role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM tenant.business_roles r CROSS JOIN tenant.permissions p
WHERE lower(r.code) = 'admin' AND p.code LIKE 'creditors.%'
ON CONFLICT DO NOTHING;
