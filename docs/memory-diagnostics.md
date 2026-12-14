# Diagnóstico de memoria del backend

El diagnóstico está desactivado por defecto. Para medir una ejecución local, configurar:

```env
MEMORY_DIAGNOSTICS_INTERVAL_MS=10000
MEMORY_DIAGNOSTICS_FORCE_GC=true
```

Compilar y ejecutar con:

```bash
pnpm run build
pnpm run start:memory
```

En Windows, los snapshots se toman desde `chrome://inspect` → **inspect** → pestaña **Memory**. El comando `start:memory` es compatible con Windows.

`MEMORY_DIAGNOSTICS_FORCE_GC` requiere `--expose-gc` y sirve únicamente para una prueba controlada. No debe dejarse activo en producción porque ejecutar GC en intervalos puede agregar pausas.

Cada muestra incluye:

- `rssMb`: memoria residente total vista por el sistema operativo.
- `heapUsedMb`: objetos JavaScript vivos.
- `externalMb` y `arrayBuffersMb`: buffers, archivos y memoria nativa referenciada por JavaScript.
- `pid`: identifica el proceso. Separar la API de los auxiliares de cotizaciones y anticipos al comparar memoria.
- `http`: solicitudes activas, máximo simultáneo y cantidad completada por intervalo. Incluye las cinco rutas más frecuentes y la más lenta por duración máxima, con tiempos en milisegundos y errores. Se agrupan por método y plantilla de ruta, hasta 200 claves y un grupo residual. El mapa se vacía por intervalo.
- `tenantClients`: clientes Prisma tenant retenidos en caché.
- `temporaryClients`: creados, activos, cerrados, errores de cierre y creaciones evitadas por la consulta previa. Los acumulados son por proceso desde su arranque. `temporaryPools` incluye también los pools de las consultas previas.
- `publicPool` y `tenantPools`: conexiones PostgreSQL totales, libres y esperando.
- `activeResources`: sockets, timers y otros recursos activos de Node.

## Prueba reproducible

1. Iniciar el backend y esperar tres muestras sin actividad.
2. Ejecutar repetidamente el flujo sospechoso durante 5 a 10 minutos.
3. Dejar el backend sin actividad durante al menos 7 minutos. El TTL predeterminado de clientes tenant es de 5 minutos y la limpieza se ejecuta una vez por minuto.
4. Comparar el mínimo estable de `heapUsedMb` antes y después, no una muestra tomada antes de un GC.
5. Si `heapUsedMb` sigue subiendo, abrir `chrome://inspect`, seleccionar el proceso Node y tomar snapshots de heap antes y después del flujo.

Interpretación rápida:

- Sube `heapUsedMb`: objetos JavaScript retenidos; comparar snapshots por *Retained Size*.
- Sube `externalMb`/`arrayBuffersMb`: revisar cargas de archivos, XLSX, imágenes y `Buffer`.
- Sube `tenantClients`: revisar rotación de empresas y liberación por TTL.
- Suben conexiones o `TCPSocketWrap`: revisar consultas/transacciones que no terminan.
- Sólo sube `rssMb`, pero el heap después de GC queda estable: normalmente es memoria reservada por V8 o librerías nativas, no una fuga de objetos.

## Límites de la caché multi-tenant

Los valores predeterminados pueden ajustarse mediante:

```env
TENANT_CLIENT_IDLE_TTL_MS=300000
TENANT_CLIENT_CACHE_MAX=8
```

Los clientes inactivos vencen a los cinco minutos. Si se supera el máximo, la limpieza expulsa primero los clientes menos utilizados que no tengan consultas ni conexiones ocupadas. Nunca se cierra un pool con trabajo activo.

Los schedulers multi-tenant usan clientes temporales y los desconectan después de procesar cada empresa. De este modo, las tareas de reservas, cheques, alertas fiscales y cotizaciones no llenan la caché utilizada por las solicitudes web. La sincronización de cotizaciones consulta DolarApi una sola vez por ejecución y reutiliza ese resultado para todos los tenants.

La sincronización de cotizaciones se ejecuta a las 15:00 de Argentina por defecto. Puede configurarse mediante `EXCHANGE_SYNC_CRON`. Los recordatorios de anticipos se ejecutan cada hora en el minuto 23 en un proceso auxiliar. Ambos procesos usan la memoria del mismo contenedor hasta que terminan. Comparar el RSS de la API antes y después en el mismo PID. En anticipos, revisar también `advance_reminders_complete`, `failed` y `pendingMigration`. No programar una segunda ejecución en Dokploy.

La revisión de temporizadores se ejecuta cada cinco minutos por defecto (`TASK_TIMER_RECONCILE_CRON="*/5 * * * *"`). Para cambiarla, ajustá la expresión cron y reiniciá el backend. Con `0 * * * *` la revisión es horaria y el registro podría demorar casi una hora si nadie consulta los temporizadores. La espera posterior al vencimiento queda fuera del tiempo registrado.

El proceso consulta el catálogo público, respeta `SCHEDULER_TENANT_DATABASES` y solo abre una conexión a la base de la empresa si el estado efectivo de CRM es `ENABLED`. Esto incluye planes históricos con CRM activo. Si el catálogo falta o falla la consulta, omite esa empresa y registra el error. PostgreSQL comprueba si algún temporizador en marcha venció antes de crear el cliente Prisma temporal. El cierre vuelve a validar la sesión dentro de la transacción.

Con diagnóstico habilitado, el evento `scheduler_complete` de `task_timers` distingue empresas habilitadas consultadas (`checked`), omitidas por el módulo (`skippedCrm`), errores del catálogo (`moduleErrors`) y de las bases de las empresas (`tenantErrors`). `withTimers` cuenta empresas con temporizadores en marcha y `withExpiredTimers` las que requirieron Prisma por vencimientos. `stopped` cuenta los temporizadores cerrados.

La entrega de WhatsApp solo registra el detalle si demora al menos un segundo o el RSS varía en al menos 10 MiB.

Horarios predeterminados en Argentina: reservas 03:00, purga de WhatsApp 03:10, saldos por WhatsApp 09:00, avisos de cheques 09:05 y autorizaciones fiscales 09:10. El aviso de RSS compara los mínimos de las dos últimas ventanas de diez minutos con los mínimos anteriores de la última hora. Se avisa a partir de 100 MiB de diferencia, como máximo una vez por hora. Un pico breve puede quedar entre muestras.

En Linux, iniciar con `pnpm run start:memory:linux` y pedir un snapshot con:

```bash
kill -USR2 <PID_NODE>
```

El archivo `.heapsnapshot` puede abrirse en Chrome DevTools, pestaña **Memory**.
