-- R6 — Contabilidad general (Nivel 1), migración 3/3: integridad en PostgreSQL.
-- Solo funciones y triggers (se revierte eliminándolos, sin pérdida de datos).
-- Aplican únicamente a filas NUEVAS: el histórico no se valida ni se modifica.
-- Sin bypass por GUC ni por rol: las pruebas deshabilitan triggers solo sobre
-- la base de pruebas protegida (test/helpers/accounting-history.ts).
--
-- Orden global de locks: ejercicio -> periodo -> numeración. Los triggers
-- toman FOR SHARE; el cierre mensual/anual toma FOR UPDATE, de modo que un
-- posteo y un cierre del mismo periodo/ejercicio se serializan siempre.

-- 1) Entrada: periodo y ejercicio OPEN, fecha dentro del periodo, line_count informado.
CREATE FUNCTION r6_guard_entry_insert() RETURNS trigger AS $$
DECLARE
  p_status text;
  p_year integer;
  p_month integer;
  p_fy uuid;
  fy_status text;
BEGIN
  IF NEW."line_count" IS NULL THEN
    RAISE EXCEPTION 'R6_LINE_COUNT_REQUIRED: todo asiento nuevo debe declarar su número de líneas'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT p."fiscal_year_id" INTO p_fy FROM "accounting_periods" p WHERE p."id" = NEW."period_id";
  IF p_fy IS NOT NULL THEN
    SELECT fy."status"::text INTO fy_status FROM "fiscal_years" fy WHERE fy."id" = p_fy FOR SHARE;
  END IF;
  SELECT p."status"::text, p."year", p."month" INTO p_status, p_year, p_month
    FROM "accounting_periods" p WHERE p."id" = NEW."period_id" FOR SHARE;

  IF fy_status = 'CLOSED' THEN
    RAISE EXCEPTION 'R6_FISCAL_YEAR_CLOSED: el ejercicio contable está cerrado'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_status IS DISTINCT FROM 'OPEN' THEN
    RAISE EXCEPTION 'R6_PERIOD_CLOSED: el periodo contable está cerrado'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXTRACT(YEAR FROM NEW."accounting_date")::int <> p_year
     OR EXTRACT(MONTH FROM NEW."accounting_date")::int <> p_month THEN
    RAISE EXCEPTION 'R6_DATE_OUT_OF_PERIOD: la fecha contable no pertenece al periodo del asiento'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "accounting_entries_guard_insert"
  BEFORE INSERT ON "accounting_entries"
  FOR EACH ROW EXECUTE FUNCTION r6_guard_entry_insert();

-- 2) Línea: solo se admite mientras el asiento se está construyendo (cantidad
--    de líneas existentes < line_count declarado). Un asiento histórico
--    (line_count NULL) o ya completo queda sellado.
CREATE FUNCTION r6_guard_line_insert() RETURNS trigger AS $$
DECLARE
  declared integer;
  existing integer;
BEGIN
  SELECT e."line_count" INTO declared FROM "accounting_entries" e WHERE e."id" = NEW."entry_id";
  IF declared IS NULL THEN
    RAISE EXCEPTION 'R6_ENTRY_SEALED: no se pueden agregar líneas a un asiento ya contabilizado'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO existing FROM "accounting_entry_lines" l WHERE l."entry_id" = NEW."entry_id";
  IF existing >= declared THEN
    RAISE EXCEPTION 'R6_ENTRY_SEALED: el asiento ya tiene todas sus líneas'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "accounting_entry_lines_guard_insert"
  BEFORE INSERT ON "accounting_entry_lines"
  FOR EACH ROW EXECUTE FUNCTION r6_guard_line_insert();

-- 3) Partida doble al COMMIT (diferido): >= 2 líneas, cantidad = declarada,
--    Debe = Haber. Se dispara al insertar el asiento y cada línea.
CREATE FUNCTION r6_assert_entry_balanced() RETURNS trigger AS $$
DECLARE
  target uuid;
  declared integer;
  n integer;
  d numeric;
  c numeric;
BEGIN
  IF TG_TABLE_NAME = 'accounting_entries' THEN
    target := NEW."id";
  ELSE
    target := NEW."entry_id";
  END IF;

  SELECT e."line_count" INTO declared FROM "accounting_entries" e WHERE e."id" = target;
  IF NOT FOUND THEN
    RETURN NULL; -- el asiento ya no existe (limpieza de pruebas con triggers habilitados no aplica)
  END IF;

  SELECT count(*), COALESCE(sum(l."debit_amount"), 0), COALESCE(sum(l."credit_amount"), 0)
    INTO n, d, c FROM "accounting_entry_lines" l WHERE l."entry_id" = target;

  IF declared IS NULL OR declared < 2 OR n <> declared THEN
    RAISE EXCEPTION 'R6_ENTRY_LINES_INCOMPLETE: el asiento % debe tener exactamente % líneas (>= 2); tiene %', target, declared, n
      USING ERRCODE = 'check_violation';
  END IF;
  IF d <> c THEN
    RAISE EXCEPTION 'R6_ENTRY_UNBALANCED: el asiento % no cuadra (debe % <> haber %)', target, d, c
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "accounting_entries_assert_balanced"
  AFTER INSERT ON "accounting_entries"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION r6_assert_entry_balanced();

CREATE CONSTRAINT TRIGGER "accounting_entry_lines_assert_balanced"
  AFTER INSERT ON "accounting_entry_lines"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION r6_assert_entry_balanced();

-- 4) Inmutabilidad: nunca UPDATE, DELETE ni TRUNCATE. Una corrección es
--    siempre un asiento REVERSAL nuevo.
CREATE FUNCTION r6_reject_accounting_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'R6_IMMUTABLE: los asientos contables son inmutables (% sobre %)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "accounting_entries_immutable_row"
  BEFORE UPDATE OR DELETE ON "accounting_entries"
  FOR EACH ROW EXECUTE FUNCTION r6_reject_accounting_mutation();
CREATE TRIGGER "accounting_entry_lines_immutable_row"
  BEFORE UPDATE OR DELETE ON "accounting_entry_lines"
  FOR EACH ROW EXECUTE FUNCTION r6_reject_accounting_mutation();
CREATE TRIGGER "accounting_entries_immutable_truncate"
  BEFORE TRUNCATE ON "accounting_entries"
  FOR EACH STATEMENT EXECUTE FUNCTION r6_reject_accounting_mutation();
CREATE TRIGGER "accounting_entry_lines_immutable_truncate"
  BEFORE TRUNCATE ON "accounting_entry_lines"
  FOR EACH STATEMENT EXECUTE FUNCTION r6_reject_accounting_mutation();
