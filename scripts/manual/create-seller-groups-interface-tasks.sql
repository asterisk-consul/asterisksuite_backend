-- Ejecutar en la base de la empresa donde está el tablero.
-- Reemplazar NULL por el UUID del tablero. created_by es opcional.
-- Consultar antes los tableros
-- SELECT id, name, task_key_prefix FROM tenant.task_boards
-- WHERE deleted_at IS NULL AND active = true ORDER BY name;

BEGIN;
DO $$
DECLARE
  v_board_id uuid := NULL; -- Ejemplo 'uuid-del-tablero'::uuid
  v_user_id uuid := NULL;  -- UUID de usuario creador, opcional
  v_column_id uuid;
  v_number integer;
  v_title text;
  v_description text;
BEGIN
  IF v_board_id IS NULL THEN
    RAISE EXCEPTION 'Completá v_board_id antes de ejecutar';
  END IF;

  PERFORM 1 FROM tenant.task_boards
  WHERE id = v_board_id AND deleted_at IS NULL AND active = true
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Tablero inexistente o inactivo';
  END IF;

  SELECT id INTO v_column_id FROM tenant.task_board_columns
  WHERE board_id = v_board_id AND deleted_at IS NULL AND is_closed = false
  ORDER BY position, id LIMIT 1;
  IF v_column_id IS NULL THEN
    RAISE EXCEPTION 'El tablero no tiene una columna abierta';
  END IF;

  FOR v_title, v_description IN
    SELECT * FROM (VALUES
      ('Configurar grupos de vendedores y reportes',
       'Permitir crear, editar y eliminar grupos de vendedores por empresa, con empleados y socios. Mostrar el grupo en Comisiones de venta y filtrar por grupo. Migrar las asignaciones históricas de Sillas hoteleras, Dismo y Mercado Libre.'),
      ('Recordar el recorrido y abrir el menú lateral en modo Normal',
       'Guardar por usuario la decisión de descartar o abrir el recorrido de interfaz para evitar invitaciones repetidas. Usar Normal como modo inicial del menú lateral y conservar las preferencias nuevas elegidas por el usuario.')
    ) AS t(title, description)
  LOOP
    IF EXISTS (SELECT 1 FROM tenant.tasks WHERE board_id = v_board_id AND title = v_title AND deleted_at IS NULL) THEN
      RAISE NOTICE 'Ya existe: %', v_title;
      CONTINUE;
    END IF;

    UPDATE tenant.task_boards
    SET task_number_counter = GREATEST(task_number_counter,
          COALESCE((SELECT MAX(task_number) FROM tenant.tasks WHERE board_id = v_board_id), 0)) + 1,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = v_board_id
    RETURNING task_number_counter INTO v_number;

    INSERT INTO tenant.tasks
      (id, board_id, column_id, task_number, title, description, priority, position, created_by, created_at, updated_at)
    VALUES
      (gen_random_uuid(), v_board_id, v_column_id, v_number, v_title, v_description, 'NORMAL',
       COALESCE((SELECT MAX(position) + 1 FROM tenant.tasks WHERE column_id = v_column_id AND deleted_at IS NULL), 0),
       v_user_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    RAISE NOTICE 'Creada tarea %: %', v_number, v_title;
  END LOOP;
END $$;
COMMIT;
