ALTER TABLE tenant.partners
  ADD COLUMN IF NOT EXISTS share_percentage_effective_from DATE;

-- No imputar participación retroactiva a OVs históricas al desplegar.
-- Los socios con porcentaje activo empiezan a acumular desde la fecha de migración;
-- el usuario puede elegir una fecha anterior desde la ficha para incluir OVs previas.
UPDATE tenant.partners
SET share_percentage_effective_from = CURRENT_DATE
WHERE share_percentage_effective_from IS NULL
  AND partner_kind = 'PARTNER'
  AND is_active = TRUE
  AND deleted_at IS NULL
  AND share_percentage > 0;
