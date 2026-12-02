-- Ejecutar una sola vez en la base central `asterisksuite`, schema public.
-- Registra Flujo de caja en el catálogo; no lo habilita automáticamente para empresas.
INSERT INTO public.platform_modules
  (code, name, description, icon, sort_order, is_core, dependencies, active)
VALUES
  (
    'CASH_FLOW',
    'Flujo de caja',
    'Agenda de ingresos y egresos previstos y proyección de saldos por moneda',
    'i-lucide-calendar-range',
    67,
    false,
    '["CORE", "TREASURY"]'::jsonb,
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
