-- Ejecutar una sola vez en la base central `asterisksuite`, no en una base tenant.
-- Registra Inversiones como módulo independiente. La disponibilidad de cada empresa
-- se controla desde Configuración de planes; no habilita el módulo automáticamente.

INSERT INTO public.platform_modules
  (code, name, description, icon, sort_order, is_core, dependencies, active)
VALUES
  (
    'FINANCIAL_INVESTMENTS',
    'Inversiones',
    'Plazos fijos, fondos, valuaciones, liquidaciones y rescates',
    'i-lucide-chart-no-axes-combined',
    66,
    false,
    '["CORE", "MASTER_DATA", "TREASURY"]'::jsonb,
    true
  )
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  icon = EXCLUDED.icon,
  sort_order = EXCLUDED.sort_order,
  is_core = false,
  dependencies = EXCLUDED.dependencies,
  active = true;
