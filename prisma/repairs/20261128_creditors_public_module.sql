-- Ejecutar en la base CENTRAL, schema public. No activa el módulo por sí solo.
INSERT INTO public.platform_modules(code,name,description,icon,sort_order,is_core,dependencies,active)
VALUES ('CREDITORS','Acreedores y préstamos','Simulaciones, capital, intereses, cuotas y pagos de financiación','i-lucide-hand-coins',65,false,'["CORE","MASTER_DATA","TREASURY"]'::jsonb,true)
ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name, description=EXCLUDED.description,
 icon=EXCLUDED.icon, sort_order=EXCLUDED.sort_order, is_core=false, dependencies=EXCLUDED.dependencies, active=true;
