ALTER TABLE public.company_arca_settings ADD COLUMN IF NOT EXISTS invoice_tests_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.arca_invoice_tests (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  document_id uuid NOT NULL,
  issuer_cuit varchar(11) NOT NULL,
  point_of_sale integer NOT NULL,
  voucher_type integer NOT NULL CHECK (voucher_type IN (1,6,11)),
  number integer NOT NULL CHECK (number BETWEEN 1 AND 99999999),
  reservation varchar(60) UNIQUE,
  request_hash varchar(64) NOT NULL,
  status varchar(12) NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  cae varchar(14),
  expires_at date,
  message text,
  created_by uuid NOT NULL,
  created_at timestamp(6) NOT NULL DEFAULT now(),
  updated_at timestamp(6) NOT NULL,
  PRIMARY KEY (company_id, document_id),
  CHECK ((status = 'REJECTED') = (reservation IS NULL)),
  CHECK ((status = 'APPROVED') = (cae IS NOT NULL AND expires_at IS NOT NULL))
);
