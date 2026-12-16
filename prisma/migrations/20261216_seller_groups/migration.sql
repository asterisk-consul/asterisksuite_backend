BEGIN;
CREATE TABLE tenant.seller_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(80) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(6)
);
CREATE TABLE tenant.seller_group_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES tenant.seller_groups(id) ON DELETE CASCADE,
  employee_id UUID UNIQUE REFERENCES tenant.employees(id) ON DELETE CASCADE,
  partner_id UUID UNIQUE REFERENCES tenant.partners(id) ON DELETE CASCADE,
  CONSTRAINT seller_group_members_one_person CHECK ((employee_id IS NOT NULL)::int + (partner_id IS NOT NULL)::int = 1)
);
CREATE INDEX seller_group_members_group_id_idx ON tenant.seller_group_members(group_id);
INSERT INTO tenant.seller_groups (code, name) VALUES
  ('SILLAS_HOTELERAS', 'Sillas hoteleras'), ('DISMO', 'Dismo'), ('MERCADO_LIBRE', 'Mercado Libre');
-- Preserve the previous report rules for sellers already referenced by orders.
WITH people AS (
  SELECT e.id, 'EMPLOYEE' AS kind, e.first_name, e.last_name
  FROM tenant.employees e WHERE e.deleted_at IS NULL AND EXISTS
    (SELECT 1 FROM tenant.orden_venta_documents ov WHERE ov.seller_id = e.id)
  UNION ALL
  SELECT p.id, 'PARTNER', p.first_name, p.last_name
  FROM tenant.partners p WHERE p.deleted_at IS NULL AND EXISTS
    (SELECT 1 FROM tenant.orden_venta_documents ov WHERE ov.seller_partner_id = p.id)
), classified AS (
  SELECT id, kind, CASE
    WHEN lower(regexp_replace(trim(first_name || ' ' || last_name), '[[:space:]]+', ' ', 'g')) LIKE '%mercado libre%' THEN 'MERCADO_LIBRE'
    WHEN lower(split_part(trim(first_name), ' ', 1)) IN ('sofia', 'sofía') THEN 'SILLAS_HOTELERAS'
    WHEN lower(split_part(trim(first_name), ' ', 1)) IN ('valentin', 'valentín', 'juan') THEN 'DISMO'
  END AS code FROM people
)
INSERT INTO tenant.seller_group_members (group_id, employee_id, partner_id)
SELECT g.id, CASE WHEN c.kind = 'EMPLOYEE' THEN c.id END,
             CASE WHEN c.kind = 'PARTNER' THEN c.id END
FROM classified c JOIN tenant.seller_groups g ON g.code = c.code;
COMMIT;
