-- Ejecutar completo en asterisk_db para actualizar la tarea de la versión 0.197.0-alpha.
-- Conserva las tres subtareas originales de presupuestos, precios y adjuntos.
-- Agrega solo cinco subtareas nuevas de CRM, finalizadas, por 4 h 25 m adicionales.
-- Sumadas a las 1 h 05 m ya registradas en las tareas originales, totaliza 5 h 30 m.
-- No recrea ni elimina las subtareas originales. Solo archiva los dos duplicados
-- creados por una ejecución previa de esta reparación; es idempotente.

BEGIN;

DO $version_task$
DECLARE
    v_version CONSTANT text := '0.197.0-alpha';
    v_responsable CONSTANT uuid := '2b87a849-9364-4c12-a3b9-590669c26f62';
    v_clave CONSTANT text := 'asterisk-suite:version:' || v_version;
    v_padre_id CONSTANT uuid := md5(v_clave || ':principal')::uuid;
    v_ahora CONSTANT timestamp := transaction_timestamp() AT TIME ZONE 'UTC';
    v_tablero tenant.task_boards%ROWTYPE;
    v_tarea tenant.tasks%ROWTYPE;
    v_revision_id uuid;
    v_finalizada_id uuid;
    v_id uuid;
    v_parent_id uuid;
    v_columna_id uuid;
    v_numero integer;
    v_posicion integer;
    v_item record;
BEGIN
    IF current_database() <> 'asterisk_db' THEN
        RAISE EXCEPTION 'Se esperaba asterisk_db. Base actual: %', current_database();
    END IF;

    SELECT * INTO STRICT v_tablero
      FROM tenant.task_boards
     WHERE lower(btrim(name)) = 'asterisk'
       AND upper(task_key_prefix) = 'AST'
       AND active AND deleted_at IS NULL
       FOR UPDATE;

    SELECT id INTO STRICT v_revision_id
      FROM tenant.task_board_columns
     WHERE board_id = v_tablero.id AND deleted_at IS NULL AND NOT is_closed
       AND lower(btrim(name)) IN ('en revisión', 'en revision');

    SELECT id INTO STRICT v_finalizada_id
      FROM tenant.task_board_columns
     WHERE board_id = v_tablero.id AND deleted_at IS NULL AND is_closed
       AND lower(btrim(name)) IN ('finalizada', 'finalizado', 'finalizadas', 'finalizados');

    IF EXISTS (
        SELECT 1 FROM tenant.tasks
         WHERE board_id = v_tablero.id AND parent_task_id IS NULL AND deleted_at IS NULL
           AND id <> v_padre_id AND strpos(lower(title), v_version) > 0
    ) THEN
        RAISE EXCEPTION 'Ya existe otra tarea principal para la versión % en Asterisk.', v_version;
    END IF;

    SELECT greatest(coalesce(v_tablero.task_number_counter, 0), coalesce(max(task_number), 0)) INTO v_numero
      FROM tenant.tasks WHERE board_id = v_tablero.id;

    -- Actualiza la tarea padre existente y conserva el código estable de la consulta original.
    SELECT * INTO v_tarea FROM tenant.tasks WHERE id = v_padre_id;
    IF FOUND THEN
        IF v_tarea.board_id <> v_tablero.id OR v_tarea.deleted_at IS NOT NULL OR v_tarea.parent_task_id IS NOT NULL THEN
            RAISE EXCEPTION 'La tarea padre de la versión existe fuera de su ubicación esperada.';
        END IF;
        UPDATE tenant.tasks
           SET title = 'Versión 0.197.0-alpha · Seguimiento integrado del CRM y ERP',
               description = 'Integrar el seguimiento de tareas con documentos y operaciones del ERP; mejorar comentarios, historial, enlaces, archivos y relaciones entre tableros. Incluye ajustes de presupuestos internacionales y precios con centavos. Tiempo registrado en subtareas: 5 h 30 m.',
               column_id = v_revision_id,
               assigned_to = v_responsable,
               updated_at = v_ahora,
               updated_by = v_responsable
         WHERE id = v_padre_id;
    ELSE
        v_numero := v_numero + 1;
        SELECT coalesce(max(position), -1) + 1 INTO v_posicion
          FROM tenant.tasks WHERE column_id = v_revision_id AND deleted_at IS NULL;
        INSERT INTO tenant.tasks (
            id, board_id, column_id, party_id, parent_task_id, task_number, title, description,
            assigned_to, position, created_at, updated_at, created_by, updated_by
        ) VALUES (
            v_padre_id, v_tablero.id, v_revision_id, v_tablero.party_id, NULL, v_numero,
            'Versión 0.197.0-alpha · Seguimiento integrado del CRM y ERP',
            'Integrar el seguimiento de tareas con documentos y operaciones del ERP; mejorar comentarios, historial, enlaces, archivos y relaciones entre tableros. Incluye ajustes de presupuestos internacionales y precios con centavos. Tiempo registrado en subtareas: 5 h 30 m.',
            v_responsable, v_posicion, v_ahora, v_ahora, v_responsable, v_responsable
        );
    END IF;

    -- Aparta únicamente dos subtareas duplicadas creadas por la primera ejecución de esta reparación.
    -- No toca ni elimina las tres subtareas originales del SQL del usuario.
    UPDATE tenant.tasks
       SET deleted_at = v_ahora,
           updated_at = v_ahora,
           updated_by = v_responsable
     WHERE parent_task_id = v_padre_id
       AND deleted_at IS NULL
       AND id IN (
           md5(v_clave || ':erp-attachments')::uuid,
           md5(v_clave || ':quotes-products')::uuid
       );

    FOR v_item IN
        SELECT * FROM (VALUES
            (1, 'crm-agenda', 'CRM · Inicio, tableros y tarjetas de tareas',
                'Ordenar la selección de tableros en el inicio; mantener el sidebar principal compacto y expandible; mejorar la agenda con fecha y hora, tarjetas prioritarias, contadores filtrables, información de tareas relacionadas y adaptación móvil.', 80),
            (2, 'crm-comments', 'CRM · Comentarios, historial y descripción de tareas',
                'Mejorar comentarios, reacciones e historial; hacer clickeables los enlaces con texto visible; conservar la indentación y el lenguaje de los bloques de código; ajustar el registro de tiempo para permitir cargar tiempo empleado sin tiempo restante.', 60),
            (3, 'crm-erp-links', 'CRM–ERP · Vincular documentos a tareas y evitar duplicados',
                'Vincular órdenes de venta, facturas, pagos y cheques con tareas desde ambos módulos; mostrar las tareas que ya siguen cada registro; evitar duplicar un vínculo en la misma tarea y pedir confirmación para asociarlo a otra.', 80),
            (4, 'crm-relations', 'CRM · Relacionar tareas entre tableros',
                'Permitir asociaciones entre tareas de diferentes tableros de la empresa y corregir la validación de identificadores UUID almacenados por PostgreSQL; abrir las tareas desde sus vínculos.', 30),
            (5, 'release-docs', 'Documentación, versión y migración CRM–ERP',
                'Actualizar la guía de Tareas, presupuestos, productos y adjuntos; describir la migración de vínculos ERP por empresa y registrar la versión alpha.', 15)
        ) AS items(orden, clave, titulo, detalle, minutos)
        ORDER BY orden
    LOOP
        v_id := md5(v_clave || ':' || v_item.clave)::uuid;
        v_parent_id := v_padre_id;
        v_columna_id := v_finalizada_id;

        SELECT * INTO v_tarea FROM tenant.tasks WHERE id = v_id;
        IF FOUND THEN
            IF v_tarea.board_id <> v_tablero.id OR v_tarea.parent_task_id IS DISTINCT FROM v_padre_id THEN
                RAISE EXCEPTION 'La subtarea % ya existe fuera de su ubicación esperada.', v_item.titulo;
            END IF;
            UPDATE tenant.tasks
               SET column_id = v_columna_id,
                   parent_task_id = v_parent_id,
                   title = v_item.titulo,
                   description = v_item.detalle,
                   assigned_to = v_responsable,
                   remaining_minutes = 0,
                   completed_at = v_ahora,
                   deleted_at = NULL,
                   updated_at = v_ahora,
                   updated_by = v_responsable
             WHERE id = v_id;
        ELSE
            SELECT coalesce(max(position), -1) + 1 INTO v_posicion
              FROM tenant.tasks WHERE column_id = v_columna_id AND deleted_at IS NULL;
            v_numero := v_numero + 1;
            INSERT INTO tenant.tasks (
                id, board_id, column_id, party_id, parent_task_id, task_number, title, description,
                assigned_to, position, remaining_minutes, completed_at, created_at, updated_at, created_by, updated_by
            ) VALUES (
                v_id, v_tablero.id, v_columna_id, v_tablero.party_id, v_parent_id, v_numero,
                v_item.titulo, v_item.detalle, v_responsable, v_posicion, 0, v_ahora,
                v_ahora, v_ahora, v_responsable, v_responsable
            );
        END IF;

        INSERT INTO tenant.task_work_logs (id, task_id, user_id, minutes, description, created_at)
        VALUES (
            md5(v_clave || ':worklog:' || v_item.clave)::uuid,
            v_id,
            v_responsable,
            v_item.minutos,
            'Tiempo insumido en la versión ' || v_version,
            v_ahora
        )
        ON CONFLICT (id) DO UPDATE
           SET task_id = EXCLUDED.task_id,
               user_id = EXCLUDED.user_id,
               minutes = EXCLUDED.minutes,
               description = EXCLUDED.description,
               created_at = EXCLUDED.created_at;
    END LOOP;

    UPDATE tenant.task_boards
       SET task_number_counter = greatest(coalesce(task_number_counter, 0), v_numero),
           updated_at = v_ahora,
           updated_by = v_responsable
     WHERE id = v_tablero.id;
END;
$version_task$;

COMMIT;

SELECT b.task_key_prefix || t.task_number AS codigo,
       t.title AS tarea,
       c.name AS lista,
       coalesce(sum(w.minutes), 0) AS minutos_registrados
  FROM tenant.tasks t
  JOIN tenant.task_boards b ON b.id = t.board_id
  JOIN tenant.task_board_columns c ON c.id = t.column_id
  LEFT JOIN tenant.task_work_logs w ON w.task_id = t.id
 WHERE t.deleted_at IS NULL
   AND (t.id = md5('asterisk-suite:version:0.197.0-alpha:principal')::uuid
        OR t.parent_task_id = md5('asterisk-suite:version:0.197.0-alpha:principal')::uuid)
 GROUP BY t.id, b.task_key_prefix, c.name
 ORDER BY t.parent_task_id NULLS FIRST, t.task_number;

SELECT b.task_key_prefix || parent.task_number AS tarea_padre,
       count(child.id) AS subtareas_finalizadas,
       coalesce(sum(w.minutes), 0) AS total_minutos_insumidos
  FROM tenant.tasks parent
  JOIN tenant.task_boards b ON b.id = parent.board_id
  LEFT JOIN tenant.tasks child ON child.parent_task_id = parent.id AND child.deleted_at IS NULL
  LEFT JOIN tenant.task_work_logs w ON w.task_id = child.id
 WHERE parent.id = md5('asterisk-suite:version:0.197.0-alpha:principal')::uuid
 GROUP BY parent.id, b.task_key_prefix;
