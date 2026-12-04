-- ============================================================================
-- MÓDULO INDEPENDIENTE PALETS
-- Migración compatible e idempotente (NO altera modalidades tradicionales)
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;

-- Helper unificado para sanitizar nombres de pestañas de Google Sheets (máx 100 chars, sin \ / ? * [ ])
CREATE OR REPLACE FUNCTION public.sanitize_palet_tab_name(
  p_name TEXT,
  p_hour INTEGER,
  p_minute INTEGER
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT LEFT(
    REGEXP_REPLACE(
      TRIM(
        COALESCE(p_name, '') || ' ' ||
        CASE WHEN (COALESCE(p_hour, 0) % 12) = 0 THEN 12 ELSE (COALESCE(p_hour, 0) % 12) END::TEXT || ':' ||
        LPAD(COALESCE(p_minute, 0)::TEXT, 2, '0') || ' ' ||
        CASE WHEN COALESCE(p_hour, 0) >= 12 THEN 'PM' ELSE 'AM' END
      ),
      '[\\/?*\[\]]',
      '-',
      'g'
    ),
    100
  );
$$;

-- 1. Configuración centralizada de PALETS (Precio fijo $1.00 y 4 premios ordenados)
CREATE TABLE IF NOT EXISTS public.palet_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  unit_price NUMERIC(10,2) NOT NULL DEFAULT 1.00 CHECK (unit_price = 1.00),
  prize_first_second NUMERIC(12,2) NOT NULL DEFAULT 1000.00,
  prize_second_first NUMERIC(12,2) NOT NULL DEFAULT 1000.00,
  prize_second_third NUMERIC(12,2) NOT NULL DEFAULT 200.00,
  prize_third_second NUMERIC(12,2) NOT NULL DEFAULT 200.00,
  vendor_commission_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00 CHECK (vendor_commission_pct >= 0 AND vendor_commission_pct <= 100),
  min_app_version INTEGER NOT NULL DEFAULT 2,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_by TEXT
);

ALTER TABLE public.palet_settings
  ADD COLUMN IF NOT EXISTS vendor_commission_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00;

-- NO sobrescribir premios personalizados al reejecutar la migración
INSERT INTO public.palet_settings (
  id, unit_price, prize_first_second, prize_second_first, prize_second_third, prize_third_second, vendor_commission_pct, min_app_version
) VALUES (
  1, 1.00, 1000.00, 1000.00, 200.00, 200.00, 0.00, 2
)
ON CONFLICT (id) DO NOTHING;

-- Garantizar invariante de precio fijo $1.00 y versión mínima >= 2 sin alterar premios guardados
UPDATE public.palet_settings
SET
  unit_price = 1.00,
  min_app_version = GREATEST(min_app_version, 2)
WHERE id = 1;

-- 2. Gestión de sorteos habilitados exclusivamente para PALETS
CREATE TABLE IF NOT EXISTS public.palet_draws (
  draw_id TEXT PRIMARY KEY REFERENCES public.lotteries(id) ON UPDATE CASCADE ON DELETE CASCADE,
  is_enabled BOOLEAN NOT NULL DEFAULT false,
  sheet_tab_name TEXT NOT NULL,
  sheet_tab_id INTEGER,
  sync_locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_by TEXT
);

-- Asegurar ON DELETE CASCADE seguro en palet_draws y protección de historial en lotteries
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  SELECT tc.constraint_name INTO v_conname
  FROM information_schema.table_constraints tc
  JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
  WHERE tc.table_schema = 'public'
    AND tc.table_name = 'palet_draws'
    AND tc.constraint_type = 'FOREIGN KEY'
    AND ccu.table_name = 'lotteries'
  LIMIT 1;

  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.palet_draws DROP CONSTRAINT %I', v_conname);
  END IF;

  ALTER TABLE public.palet_draws
    ADD CONSTRAINT fk_palet_draws_lottery
    FOREIGN KEY (draw_id) REFERENCES public.lotteries(id) ON UPDATE CASCADE ON DELETE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END;
$$;

ALTER TABLE public.palet_draws
  ADD COLUMN IF NOT EXISTS sync_locked_until TIMESTAMPTZ;

INSERT INTO public.palet_draws (draw_id, is_enabled, sheet_tab_name)
SELECT
  l.id,
  false,
  public.sanitize_palet_tab_name(l.name, l.hour, l.minute)
FROM public.lotteries l
ON CONFLICT (draw_id) DO NOTHING;

-- Trigger 1: Crear configuración PALETS DESHABILITADA automáticamente al agregar nuevos sorteos
CREATE OR REPLACE FUNCTION public.auto_create_palet_draw_for_lottery()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.palet_draws (draw_id, is_enabled, sheet_tab_name)
  VALUES (
    NEW.id,
    false,
    public.sanitize_palet_tab_name(NEW.name, NEW.hour, NEW.minute)
  )
  ON CONFLICT (draw_id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_auto_create_palet_draw_for_lottery ON public.lotteries;
CREATE TRIGGER trg_auto_create_palet_draw_for_lottery
  AFTER INSERT ON public.lotteries
  FOR EACH ROW
  EXECUTE FUNCTION public.auto_create_palet_draw_for_lottery();

-- Trigger 2: Impedir eliminar sorteos tradicionales que tengan historial de ventas PALETS
CREATE OR REPLACE FUNCTION public.guard_lottery_delete_palet_history()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.palet_tickets WHERE draw_id = OLD.id LIMIT 1) THEN
    RAISE EXCEPTION 'PALETS_LOTTERY_HAS_SALES: No se puede eliminar el sorteo % porque tiene historial de ventas PALETS.', OLD.id;
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_lottery_delete_palet_history ON public.lotteries;
CREATE TRIGGER trg_guard_lottery_delete_palet_history
  BEFORE DELETE ON public.lotteries
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_lottery_delete_palet_history();

-- Normalizar nombres de pestañas existentes con caracteres prohibidos
UPDATE public.palet_draws pd
SET sheet_tab_name = LEFT(REGEXP_REPLACE(TRIM(pd.sheet_tab_name), '[\\/?*\[\]]', '-', 'g'), 100)
WHERE pd.sheet_tab_name ~ '[\\/?*\[\]]' OR LENGTH(pd.sheet_tab_name) > 100;

-- 3. Tickets y jugadas de PALETS (tablas independientes de public.tickets)
CREATE TABLE IF NOT EXISTS public.palet_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_number BIGSERIAL,
  client_request_id TEXT,
  vendor_id TEXT NOT NULL,
  client_name TEXT,
  client_identifier TEXT,
  draw_id TEXT NOT NULL,
  draw_name TEXT,
  date DATE NOT NULL DEFAULT ((timezone('America/Panama', now()))::DATE),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled', 'paid')),
  total_amount NUMERIC(12,2) NOT NULL,
  unit_price NUMERIC(10,2) NOT NULL DEFAULT 1.00,
  reprint_count INTEGER NOT NULL DEFAULT 0,
  is_simulation BOOLEAN NOT NULL DEFAULT false,
  source TEXT NOT NULL DEFAULT 'POS',
  cancelled_at TIMESTAMPTZ,
  cancelled_by TEXT,
  cancel_reason TEXT
);

ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS ticket_number BIGSERIAL;
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS client_identifier TEXT;
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS draw_name TEXT;
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10,2) NOT NULL DEFAULT 1.00;
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS reprint_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS is_simulation BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'POS';
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS cancelled_by TEXT;
ALTER TABLE public.palet_tickets ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_palet_tickets_client_request_id
  ON public.palet_tickets (client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_palet_tickets_draw_date_status
  ON public.palet_tickets (draw_id, date, status);

CREATE INDEX IF NOT EXISTS idx_palet_tickets_vendor_date
  ON public.palet_tickets (vendor_id, date, created_at DESC);

CREATE TABLE IF NOT EXISTS public.palet_plays (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES public.palet_tickets(id) ON DELETE CASCADE,
  numbers TEXT NOT NULL,
  num1 TEXT NOT NULL,
  num2 TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  unit_price NUMERIC(10,2) NOT NULL DEFAULT 1.00,
  amount NUMERIC(12,2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- Compatibilidad segura con datos históricos previos sin quantity
ALTER TABLE public.palet_plays ADD COLUMN IF NOT EXISTS quantity INTEGER;
ALTER TABLE public.palet_plays ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10,2) NOT NULL DEFAULT 1.00;
ALTER TABLE public.palet_plays ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now());

UPDATE public.palet_plays
SET
  quantity = CASE
    WHEN COALESCE(amount, 0) >= 1 THEN GREATEST(1, ROUND(amount)::INTEGER)
    ELSE 1
  END,
  unit_price = 1.00
WHERE quantity IS NULL;

ALTER TABLE public.palet_plays ALTER COLUMN quantity SET DEFAULT 1;
ALTER TABLE public.palet_plays ALTER COLUMN quantity SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_palet_plays_ticket_numbers
  ON public.palet_plays (ticket_id, numbers);

-- 3b. Pagos independientes de premios PALETS (auditoría completa y prevención de pagos duplicados)
CREATE TABLE IF NOT EXISTS public.palet_payouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES public.palet_tickets(id) ON DELETE RESTRICT,
  draw_id TEXT NOT NULL,
  draw_date DATE NOT NULL,
  winning_number TEXT NOT NULL,
  matched_rules TEXT NOT NULL,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  paid_by TEXT NOT NULL,
  paid_by_name TEXT,
  client_request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_palet_payouts_ticket_id
  ON public.palet_payouts (ticket_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_palet_payouts_client_request_id
  ON public.palet_payouts (client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_palet_payouts_paid_by_date
  ON public.palet_payouts (paid_by, created_at DESC);

-- 4. Configuración privada/administrativa e integración Google Sheets
CREATE TABLE IF NOT EXISTS public.palet_sheets_config (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  document_name TEXT NOT NULL DEFAULT 'CONTROL GENERAL DE PALETS',
  spreadsheet_id TEXT,
  spreadsheet_url TEXT,
  connected_account_email TEXT,
  connection_status TEXT NOT NULL DEFAULT 'not_configured'
    CHECK (connection_status IN ('not_configured', 'pending_credentials', 'connected', 'error')),
  auto_sync_enabled BOOLEAN NOT NULL DEFAULT true,
  last_sync_at TIMESTAMPTZ,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_by TEXT
);

INSERT INTO public.palet_sheets_config (id, document_name, connection_status)
VALUES (1, 'CONTROL GENERAL DE PALETS', 'not_configured')
ON CONFLICT (id) DO NOTHING;

-- Tabla privada SOLO para service_role / Edge Function (NUNCA expuesta al navegador/APK)
CREATE TABLE IF NOT EXISTS private.palet_sheets_secrets (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  auth_mode TEXT NOT NULL DEFAULT 'service_account' CHECK (auth_mode IN ('service_account', 'oauth2')),
  credentials_json JSONB,
  oauth_refresh_token TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_by TEXT
);

-- Cola de sincronización confiable (Outbox con dedupe_key único + lock atómico)
CREATE TABLE IF NOT EXISTS public.palet_sheets_sync_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL CHECK (event_type IN ('SALE_CREATED', 'SALE_CANCELLED', 'DRAW_ENABLED', 'FULL_RESYNC')),
  dedupe_key TEXT NOT NULL UNIQUE,
  ticket_id UUID REFERENCES public.palet_tickets(id) ON DELETE CASCADE,
  draw_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'synced', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 15,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  locked_at TIMESTAMPTZ,
  last_error TEXT,
  synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.palet_sheets_sync_queue
  ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_palet_sync_queue_status_retry
  ON public.palet_sheets_sync_queue (status, next_retry_at);

-- ============================================================================
-- 5. TRIGGERS DE SEGURIDAD EN BACKEND (Bloquea inserciones directas viejas/inválidas)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.validate_palet_ticket_write()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_price NUMERIC(10,2);
  v_draw_active BOOLEAN;
  v_palet_enabled BOOLEAN;
BEGIN
  SELECT unit_price INTO v_price FROM public.palet_settings WHERE id = 1;
  v_price := COALESCE(v_price, 1.00);

  IF TG_OP = 'INSERT' THEN
    SELECT l.is_active INTO v_draw_active FROM public.lotteries l WHERE l.id = NEW.draw_id;
    IF COALESCE(v_draw_active, false) = false THEN
      RAISE EXCEPTION 'PALETS_DRAW_NOT_ACTIVE: El sorteo % no está activo en el sistema.', NEW.draw_id;
    END IF;

    SELECT pd.is_enabled INTO v_palet_enabled FROM public.palet_draws pd WHERE pd.draw_id = NEW.draw_id;
    IF COALESCE(v_palet_enabled, false) = false THEN
      RAISE EXCEPTION 'PALETS_DRAW_DISABLED: El sorteo % está deshabilitado para la modalidad PALETS.', NEW.draw_id;
    END IF;

    IF COALESCE(NEW.unit_price, 0) <> v_price THEN
      RAISE EXCEPTION 'PALETS_INVALID_PRICE: El precio unitario de PALETS debe ser exactamente $%.', v_price;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.draw_id <> OLD.draw_id OR NEW.unit_price <> OLD.unit_price OR NEW.total_amount <> OLD.total_amount THEN
      RAISE EXCEPTION 'PALETS_IMMUTABLE_AMOUNTS: No se puede alterar sorteo, precio unitario o importe de un ticket emitido.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_palet_ticket_write ON public.palet_tickets;
CREATE TRIGGER trg_validate_palet_ticket_write
  BEFORE INSERT OR UPDATE ON public.palet_tickets
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_palet_ticket_write();

CREATE OR REPLACE FUNCTION public.validate_palet_play_write()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_price NUMERIC(10,2);
BEGIN
  SELECT unit_price INTO v_price FROM public.palet_settings WHERE id = 1;
  v_price := COALESCE(v_price, 1.00);

  IF NEW.num1 !~ '^\d{2}$' OR NEW.num2 !~ '^\d{2}$' THEN
    RAISE EXCEPTION 'PALETS_INVALID_COMBINATION: Cada combinación debe contener dos números de 2 dígitos.';
  END IF;

  IF COALESCE(NEW.quantity, 0) < 1 THEN
    RAISE EXCEPTION 'PALETS_INVALID_QUANTITY: La cantidad debe ser al menos 1.';
  END IF;

  IF COALESCE(NEW.unit_price, 0) <> v_price OR ABS(COALESCE(NEW.amount, 0) - (NEW.quantity * v_price)) > 0.001 THEN
    RAISE EXCEPTION 'PALETS_INVALID_PLAY_TOTAL: Precio/importe inválido. Cada unidad cuesta $%.', v_price;
  END IF;

  NEW.numbers := NEW.num1 || '-' || NEW.num2;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_palet_play_write ON public.palet_plays;
CREATE TRIGGER trg_validate_palet_play_write
  BEFORE INSERT ON public.palet_plays
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_palet_play_write();

-- ============================================================================
-- 6. LIMPIEZA DE FIRMAS LEGADAS Y HELPERS INTERNOS DE AUTORIZACIÓN (RBAC ESTRICTO)
-- ============================================================================

-- Limpiar posibles sobrecargas/firmas RPC y helpers anteriores de PALETS (no afecta otros módulos)
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS fn_sig
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        '_authenticate_palet_actor',
        '_is_palet_managed_vendor',
        '_assert_palet_admin',
        'admin_toggle_palet_draw',
        'admin_update_palet_settings',
        'create_palet_sale',
        'cancel_palet_sale',
        'increment_palet_reprint',
        'pay_palet_prize',
        'admin_revert_palet_payout',
        'admin_update_palet_sheets_config',
        'get_palet_tickets_paged',
        'get_palet_winners_for_date',
        'get_palet_payouts_scoped',
        'admin_get_palet_sheets_status',
        'claim_palet_sync_batch',
        'acquire_palet_draw_lock',
        'release_palet_draw_lock'
      )
  LOOP
    EXECUTE 'DROP FUNCTION IF EXISTS ' || r.fn_sig;
  END LOOP;
END;
$$;

-- Autentica operador activo (Admin Madre, Sub-Admin o Vendedor) verificando contraseña
CREATE OR REPLACE FUNCTION public._authenticate_palet_actor(
  p_username TEXT,
  p_password TEXT
)
RETURNS TABLE (
  profile_id UUID,
  username TEXT,
  role TEXT,
  raw_name TEXT,
  is_sub_admin BOOLEAN,
  is_super_admin BOOLEAN,
  allow_palet BOOLEAN,
  allow_palet_admin BOOLEAN,
  commission NUMERIC
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec RECORD;
  v_is_sub BOOLEAN;
  v_is_super BOOLEAN;
  v_allow_palet BOOLEAN;
  v_allow_palet_admin BOOLEAN;
BEGIN
  SELECT * INTO v_rec
  FROM public.profiles p
  WHERE LOWER(p.username) = LOWER(TRIM(COALESCE(p_username, '')))
    AND p.password = COALESCE(p_password, '');

  IF v_rec.id IS NULL OR LOWER(COALESCE(v_rec.status, '')) NOT IN ('active', 'activo') THEN
    RAISE EXCEPTION 'PALETS_UNAUTHORIZED: Credenciales inválidas o cuenta inactiva.';
  END IF;

  v_is_sub := (
    COALESCE(v_rec.name, '') LIKE '%||type_subadmin%'
    OR (
      LOWER(v_rec.role) = 'admin'
      AND COALESCE(v_rec.name, '') ~ '\|\|parent:[^|]+'
      AND COALESCE(v_rec.name, '') NOT LIKE '%||parent:none%'
    )
  );
  v_is_super := (LOWER(v_rec.role) = 'admin' AND NOT v_is_sub);
  v_allow_palet := (LOWER(v_rec.role) = 'admin') OR (COALESCE(v_rec.name, '') NOT LIKE '%||palet_off%');
  v_allow_palet_admin := v_is_super OR (LOWER(v_rec.role) = 'admin' AND COALESCE(v_rec.name, '') LIKE '%||palet_admin_on%');

  RETURN QUERY SELECT
    v_rec.id,
    v_rec.username,
    v_rec.role,
    v_rec.name,
    v_is_sub,
    v_is_super,
    v_allow_palet,
    v_allow_palet_admin,
    COALESCE(v_rec.commission, 0)::NUMERIC;
END;
$$;

-- Helper compartido para verificar si un vendedor pertenece a un Sub-Admin
CREATE OR REPLACE FUNCTION public._is_palet_managed_vendor(
  p_sub_admin_username TEXT,
  p_vendor_id TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles pr
    WHERE LOWER(pr.username) = LOWER(COALESCE(p_vendor_id, ''))
      AND (
        LOWER(pr.username) = LOWER(COALESCE(p_sub_admin_username, ''))
        OR LOWER(COALESCE(pr.name, '')) LIKE LOWER('%||parent:' || COALESCE(p_sub_admin_username, '') || '%')
      )
  );
$$;

-- Verifica Administrador autorizado (por defecto exige Administrador Principal para acciones globales)
CREATE OR REPLACE FUNCTION public._assert_palet_admin(
  p_username TEXT,
  p_password TEXT,
  p_require_super_admin BOOLEAN DEFAULT true
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor RECORD;
BEGIN
  SELECT * INTO v_actor
  FROM public._authenticate_palet_actor(p_username, p_password);

  IF LOWER(v_actor.role) <> 'admin' THEN
    RAISE EXCEPTION 'PALETS_UNAUTHORIZED: Permisos de administrador requeridos.';
  END IF;

  IF p_require_super_admin AND NOT v_actor.is_super_admin THEN
    RAISE EXCEPTION 'PALETS_SUPER_ADMIN_REQUIRED: Solo el Administrador Principal puede modificar configuraciones globales de PALETS.';
  END IF;

  IF NOT p_require_super_admin AND NOT v_actor.is_super_admin AND NOT v_actor.allow_palet_admin THEN
    RAISE EXCEPTION 'PALETS_GLOBAL_ADMIN_REQUIRED: Sub-Admin sin permiso autorizado en PALETS.';
  END IF;

  RETURN v_actor.username;
END;
$$;

-- ============================================================================
-- 7. FUNCIONES RPC AUTORITATIVAS DE ESCRITURA
-- ============================================================================

-- RPC 1: Habilitar / Deshabilitar sorteo para PALETS (conserva historial)
CREATE OR REPLACE FUNCTION public.admin_toggle_palet_draw(
  p_draw_id TEXT,
  p_enabled BOOLEAN,
  p_admin_username TEXT,
  p_admin_password TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin TEXT;
  v_lot RECORD;
  v_tab_name TEXT;
BEGIN
  v_admin := public._assert_palet_admin(p_admin_username, p_admin_password, true);

  SELECT id, name, hour, minute INTO v_lot
  FROM public.lotteries
  WHERE id = p_draw_id;

  IF v_lot.id IS NULL THEN
    RAISE EXCEPTION 'PALETS_DRAW_NOT_FOUND: El sorteo % no existe.', p_draw_id;
  END IF;

  v_tab_name := public.sanitize_palet_tab_name(v_lot.name, v_lot.hour, v_lot.minute);

  INSERT INTO public.palet_draws (draw_id, is_enabled, sheet_tab_name, updated_at, updated_by)
  VALUES (p_draw_id, p_enabled, v_tab_name, timezone('utc'::text, now()), v_admin)
  ON CONFLICT (draw_id) DO UPDATE SET
    is_enabled = EXCLUDED.is_enabled,
    sheet_tab_name = COALESCE(NULLIF(public.palet_draws.sheet_tab_name, ''), EXCLUDED.sheet_tab_name),
    updated_at = timezone('utc'::text, now()),
    updated_by = v_admin;

  IF p_enabled THEN
    INSERT INTO public.palet_sheets_sync_queue (event_type, dedupe_key, draw_id, payload)
    VALUES (
      'DRAW_ENABLED',
      'DRAW_ENABLED:' || p_draw_id || ':' || FLOOR(EXTRACT(EPOCH FROM now()))::TEXT,
      p_draw_id,
      jsonb_build_object('draw_id', p_draw_id, 'sheet_tab_name', v_tab_name, 'enabled_by', v_admin)
    )
    ON CONFLICT (dedupe_key) DO NOTHING;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'draw_id', p_draw_id,
    'is_enabled', p_enabled,
    'sheet_tab_name', v_tab_name
  );
END;
$$;

-- RPC 2: Actualizar configuración centralizada (Solo Admin Principal / autorizado expreso)
CREATE OR REPLACE FUNCTION public.admin_update_palet_settings(
  p_admin_username TEXT,
  p_admin_password TEXT,
  p_unit_price NUMERIC DEFAULT 1.00,
  p_prize_first_second NUMERIC DEFAULT 1000.00,
  p_prize_second_first NUMERIC DEFAULT 1000.00,
  p_prize_second_third NUMERIC DEFAULT 200.00,
  p_prize_third_second NUMERIC DEFAULT 200.00,
  p_min_app_version INTEGER DEFAULT 2,
  p_vendor_commission_pct NUMERIC DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin TEXT;
BEGIN
  v_admin := public._assert_palet_admin(p_admin_username, p_admin_password, true);

  IF p_unit_price <> 1.00 THEN
    RAISE EXCEPTION 'PALETS_LOCKED_PRICE: El precio por combinación de PALETS debe ser fijo en $1.00.';
  END IF;

  UPDATE public.palet_settings
  SET
    unit_price = 1.00,
    prize_first_second = p_prize_first_second,
    prize_second_first = p_prize_second_first,
    prize_second_third = p_prize_second_third,
    prize_third_second = p_prize_third_second,
    vendor_commission_pct = COALESCE(LEAST(GREATEST(p_vendor_commission_pct, 0), 100), vendor_commission_pct),
    min_app_version = GREATEST(COALESCE(p_min_app_version, 2), 2),
    updated_at = timezone('utc'::text, now()),
    updated_by = v_admin
  WHERE id = 1;

  RETURN jsonb_build_object('success', true, 'unit_price', 1.00);
END;
$$;

-- RPC 3: Registrar venta de PALETS (Autenticación real de operador + Idempotencia + Validación estricta)
CREATE OR REPLACE FUNCTION public.create_palet_sale(
  p_vendor_id TEXT,
  p_vendor_password TEXT,
  p_client_name TEXT,
  p_client_identifier TEXT,
  p_draw_id TEXT,
  p_sale_date DATE,
  p_plays JSONB,
  p_client_total NUMERIC DEFAULT NULL,
  p_source TEXT DEFAULT 'POS',
  p_app_version INTEGER DEFAULT 2,
  p_client_request_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_settings RECORD;
  v_actor RECORD;
  v_lottery RECORD;
  v_palet_draw RECORD;
  v_existing RECORD;
  v_total_qty INTEGER := 0;
  v_server_total NUMERIC(12,2) := 0;
  v_play JSONB;
  v_num1 TEXT;
  v_num2 TEXT;
  v_qty INTEGER;
  v_client_price NUMERIC;
  v_ticket_id UUID;
  v_ticket_number BIGINT;
  v_created_at TIMESTAMPTZ := timezone('utc'::text, now());
  v_draw_display TEXT;
  v_clean_client TEXT;
  v_clean_ident TEXT;
  v_req_id TEXT := NULLIF(TRIM(COALESCE(p_client_request_id, '')), '');
  v_panama_now TIMESTAMP := timezone('America/Panama', now());
  v_panama_today DATE := (timezone('America/Panama', now()))::DATE;
  v_day_names TEXT[] := ARRAY['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  v_target_day TEXT;
  v_close_mins INTEGER;
  v_lot_minutes INTEGER;
  v_now_minutes INTEGER;
BEGIN
  SELECT * INTO v_settings FROM public.palet_settings WHERE id = 1;
  IF v_settings.id IS NULL THEN
    RAISE EXCEPTION 'PALETS_CONFIG_MISSING: Falta la configuración de PALETS en el servidor.';
  END IF;

  -- Autenticar realmente al operador con contraseña y validar permiso allowPalet (no confiar solo en vendor_id)
  SELECT * INTO v_actor
  FROM public._authenticate_palet_actor(p_vendor_id, p_vendor_password);

  IF NOT v_actor.allow_palet THEN
    RAISE EXCEPTION 'PALETS_VENDOR_FORBIDDEN: Tu usuario no tiene permiso habilitado para vender PALETS.';
  END IF;

  -- Idempotencia previa: si esta solicitud ya fue confirmada antes por este operador, devolver su resultado
  IF v_req_id IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.palet_tickets
    WHERE client_request_id = v_req_id
      AND LOWER(vendor_id) = LOWER(v_actor.username)
      AND draw_id = p_draw_id;

    IF v_existing.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', true,
        'idempotent_replay', true,
        'ticket_id', v_existing.id,
        'ticket_number', v_existing.ticket_number,
        'draw_id', v_existing.draw_id,
        'draw_name', COALESCE(v_existing.draw_name, v_existing.draw_id),
        'sale_date', v_existing.date,
        'unit_price', v_existing.unit_price,
        'total_amount', v_existing.total_amount,
        'created_at', v_existing.created_at
      );
    END IF;
  END IF;

  -- Bloquear versiones obsoletas de APK/POS
  IF COALESCE(p_app_version, 0) < COALESCE(v_settings.min_app_version, 2) THEN
    RAISE EXCEPTION 'PALETS_OUTDATED_APP: Tu versión de la APK/POS está desactualizada. Actualiza para vender PALETS a $%.', v_settings.unit_price;
  END IF;

  -- Validar sorteo activo en lotteries Y habilitado en palet_draws
  SELECT * INTO v_lottery FROM public.lotteries WHERE id = p_draw_id;
  IF v_lottery.id IS NULL OR COALESCE(v_lottery.is_active, false) = false THEN
    RAISE EXCEPTION 'PALETS_DRAW_INACTIVE: El sorteo seleccionado no está activo.';
  END IF;

  SELECT * INTO v_palet_draw FROM public.palet_draws WHERE draw_id = p_draw_id;
  IF v_palet_draw.draw_id IS NULL OR COALESCE(v_palet_draw.is_enabled, false) = false THEN
    RAISE EXCEPTION 'PALETS_DRAW_DISABLED: Este sorteo está deshabilitado para PALETS.';
  END IF;

  -- Validar día de sorteo y hora de cierre (America/Panama)
  IF p_sale_date < v_panama_today THEN
    RAISE EXCEPTION 'PALETS_PAST_DATE: No se permiten ventas en fechas pasadas.';
  END IF;

  v_target_day := v_day_names[EXTRACT(DOW FROM p_sale_date)::INT + 1];
  IF v_lottery.days IS NOT NULL AND array_length(v_lottery.days, 1) > 0 THEN
    IF NOT (v_target_day = ANY(v_lottery.days)) THEN
      RAISE EXCEPTION 'PALETS_DAY_NOT_ALLOWED: El sorteo % no juega el día %.', v_lottery.name, v_target_day;
    END IF;
  END IF;

  IF p_sale_date = v_panama_today THEN
    v_close_mins := COALESCE(v_lottery.close_minutes, 10);
    v_lot_minutes := (v_lottery.hour * 60) + v_lottery.minute - v_close_mins;
    v_now_minutes := (EXTRACT(HOUR FROM v_panama_now)::INT * 60) + EXTRACT(MINUTE FROM v_panama_now)::INT;
    IF v_now_minutes >= v_lot_minutes THEN
      RAISE EXCEPTION 'PALETS_DRAW_CLOSED: El sorteo % ya cerró para ventas.', v_lottery.name;
    END IF;
  END IF;

  -- Validar combinaciones, cantidades y precios unitarios
  IF p_plays IS NULL OR jsonb_typeof(p_plays) <> 'array' OR jsonb_array_length(p_plays) = 0 THEN
    RAISE EXCEPTION 'PALETS_EMPTY_PLAYS: Debes incluir al menos una combinación válida.';
  END IF;

  FOR v_play IN SELECT * FROM jsonb_array_elements(p_plays)
  LOOP
    v_num1 := LPAD(TRIM(COALESCE(v_play->>'num1', '')), 2, '0');
    v_num2 := LPAD(TRIM(COALESCE(v_play->>'num2', '')), 2, '0');
    v_qty := COALESCE((v_play->>'quantity')::INT, 0);

    IF v_num1 !~ '^\d{2}$' OR v_num2 !~ '^\d{2}$' THEN
      RAISE EXCEPTION 'PALETS_INVALID_NUMBERS: Combinación inválida (%-%). Debe tener dos números de 2 dígitos.', v_num1, v_num2;
    END IF;

    IF v_qty < 1 OR v_qty > 1000 THEN
      RAISE EXCEPTION 'PALETS_INVALID_QUANTITY: Cantidad inválida (%).', v_qty;
    END IF;

    IF v_play ? 'client_unit_price' THEN
      v_client_price := (v_play->>'client_unit_price')::NUMERIC;
      IF ABS(v_client_price - v_settings.unit_price) > 0.001 THEN
        RAISE EXCEPTION 'PALETS_PRICE_MISMATCH: Precio desactualizado ($%). El precio oficial de PALETS es $%.', v_client_price, v_settings.unit_price;
      END IF;
    END IF;

    v_total_qty := v_total_qty + v_qty;
  END LOOP;

  v_server_total := ROUND(v_total_qty * v_settings.unit_price, 2);

  IF p_client_total IS NOT NULL AND ABS(p_client_total - v_server_total) > 0.001 THEN
    RAISE EXCEPTION 'PALETS_TOTAL_MISMATCH: Total calculado por cliente ($%) no coincide con el servidor ($%).', p_client_total, v_server_total;
  END IF;

  v_draw_display := COALESCE(NULLIF(v_palet_draw.sheet_tab_name, ''), public.sanitize_palet_tab_name(v_lottery.name, v_lottery.hour, v_lottery.minute));
  v_clean_client := NULLIF(TRIM(COALESCE(p_client_name, '')), '');
  v_clean_ident := NULLIF(TRIM(COALESCE(p_client_identifier, '')), '');

  -- Inserción protegida contra carreras por client_request_id
  BEGIN
    INSERT INTO public.palet_tickets (
      client_request_id, vendor_id, client_name, client_identifier, draw_id, draw_name, date,
      created_at, status, total_amount, unit_price, is_simulation, source
    )
    VALUES (
      v_req_id,
      v_actor.username,
      v_clean_client,
      v_clean_ident,
      p_draw_id,
      v_draw_display,
      p_sale_date,
      v_created_at,
      'active',
      v_server_total,
      v_settings.unit_price,
      false,
      COALESCE(NULLIF(TRIM(p_source), ''), 'POS')
    )
    RETURNING id, ticket_number INTO v_ticket_id, v_ticket_number;
  EXCEPTION
    WHEN unique_violation THEN
      IF v_req_id IS NOT NULL THEN
        SELECT * INTO v_existing
        FROM public.palet_tickets
        WHERE client_request_id = v_req_id
          AND LOWER(vendor_id) = LOWER(v_actor.username)
          AND draw_id = p_draw_id;

        IF v_existing.id IS NOT NULL THEN
          RETURN jsonb_build_object(
            'success', true,
            'idempotent_replay', true,
            'ticket_id', v_existing.id,
            'ticket_number', v_existing.ticket_number,
            'draw_id', v_existing.draw_id,
            'draw_name', COALESCE(v_existing.draw_name, v_existing.draw_id),
            'sale_date', v_existing.date,
            'unit_price', v_existing.unit_price,
            'total_amount', v_existing.total_amount,
            'created_at', v_existing.created_at
          );
        END IF;
      END IF;
      RAISE;
  END;

  -- Insertar detalle de combinaciones
  FOR v_play IN SELECT * FROM jsonb_array_elements(p_plays)
  LOOP
    v_num1 := LPAD(TRIM(v_play->>'num1'), 2, '0');
    v_num2 := LPAD(TRIM(v_play->>'num2'), 2, '0');
    v_qty := (v_play->>'quantity')::INT;

    INSERT INTO public.palet_plays (
      ticket_id, numbers, num1, num2, quantity, unit_price, amount, created_at
    )
    VALUES (
      v_ticket_id,
      v_num1 || '-' || v_num2,
      v_num1,
      v_num2,
      v_qty,
      v_settings.unit_price,
      ROUND(v_qty * v_settings.unit_price, 2),
      v_created_at
    );
  END LOOP;

  -- Encolar sincronización idempotente a Google Sheets
  INSERT INTO public.palet_sheets_sync_queue (
    event_type, dedupe_key, ticket_id, draw_id, payload
  )
  VALUES (
    'SALE_CREATED',
    'SALE_CREATED:' || v_ticket_id::TEXT,
    v_ticket_id,
    p_draw_id,
    jsonb_build_object(
      'ticket_id', v_ticket_id,
      'ticket_number', v_ticket_number,
      'draw_id', p_draw_id,
      'sheet_tab_name', v_draw_display,
      'sale_date', p_sale_date,
      'total_amount', v_server_total,
      'unit_price', v_settings.unit_price,
      'vendor_id', v_actor.username,
      'client_name', COALESCE(v_clean_client, 'No registrado')
    )
  )
  ON CONFLICT (dedupe_key) DO NOTHING;

  RETURN jsonb_build_object(
    'success', true,
    'idempotent_replay', false,
    'ticket_id', v_ticket_id,
    'ticket_number', v_ticket_number,
    'draw_id', p_draw_id,
    'draw_name', v_draw_display,
    'sale_date', p_sale_date,
    'unit_price', v_settings.unit_price,
    'total_amount', v_server_total,
    'created_at', v_created_at
  );
END;
$$;

-- RPC 4: Anular ticket PALETS (con permisos por rol/propiedad/gracia/cierre + auditoría + conservación histórica)
CREATE OR REPLACE FUNCTION public.cancel_palet_sale(
  p_ticket_id UUID,
  p_actor_username TEXT,
  p_actor_password TEXT,
  p_reason TEXT DEFAULT 'Anulación administrativa',
  p_grace_minutes INTEGER DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor RECORD;
  v_ticket RECORD;
  v_lottery RECORD;
  v_panama_now TIMESTAMP := timezone('America/Panama', now());
  v_panama_today DATE := (timezone('America/Panama', now()))::DATE;
  v_close_mins INTEGER;
  v_lot_minutes INTEGER;
  v_now_minutes INTEGER;
  v_is_managed_vendor BOOLEAN := false;
  v_clean_reason TEXT;
BEGIN
  SELECT * INTO v_actor
  FROM public._authenticate_palet_actor(p_actor_username, p_actor_password);

  SELECT * INTO v_ticket
  FROM public.palet_tickets
  WHERE id = p_ticket_id
  FOR UPDATE;

  IF v_ticket.id IS NULL THEN
    RAISE EXCEPTION 'PALETS_TICKET_NOT_FOUND: Ticket de PALETS no encontrado.';
  END IF;

  IF v_ticket.status = 'cancelled' THEN
    RETURN jsonb_build_object('success', true, 'already_cancelled', true, 'ticket_id', p_ticket_id);
  END IF;

  IF v_ticket.status = 'paid' THEN
    RAISE EXCEPTION 'PALETS_CANNOT_CANCEL_PAID: No se puede anular un ticket PALETS cuyo premio ya fue pagado.';
  END IF;

  -- Validación de permisos por rol (Admin Principal global; Sub-Admin con permiso solo sus vendedores)
  IF v_actor.is_super_admin THEN
    NULL;
  ELSIF v_actor.is_sub_admin THEN
    IF NOT v_actor.allow_palet_admin THEN
      RAISE EXCEPTION 'PALETS_FORBIDDEN: Sub-Admin sin permiso PALETS autorizado.';
    END IF;
    v_is_managed_vendor := public._is_palet_managed_vendor(v_actor.username, v_ticket.vendor_id);

    IF NOT v_is_managed_vendor THEN
      RAISE EXCEPTION 'PALETS_FORBIDDEN: Un Sub-Admin solo puede anular tickets de sus propios vendedores.';
    END IF;
  ELSE
    -- Vendedor: solo su propio ticket, antes del cierre del sorteo y dentro de la ventana de gracia
    IF LOWER(v_ticket.vendor_id) <> LOWER(v_actor.username) THEN
      RAISE EXCEPTION 'PALETS_FORBIDDEN: Solo puedes anular tus propios tickets PALETS.';
    END IF;

    IF COALESCE(p_grace_minutes, 10) > 0
       AND EXTRACT(EPOCH FROM (now() - v_ticket.created_at)) / 60.0 > p_grace_minutes THEN
      RAISE EXCEPTION 'PALETS_GRACE_EXPIRED: Superó el tiempo límite (% min) para anular. Contacta al Administrador.', p_grace_minutes;
    END IF;

    IF v_ticket.date <= v_panama_today THEN
      SELECT * INTO v_lottery FROM public.lotteries WHERE id = v_ticket.draw_id;
      IF v_lottery.id IS NOT NULL THEN
        IF v_ticket.date < v_panama_today THEN
          RAISE EXCEPTION 'PALETS_DRAW_CLOSED: El sorteo ya cerró. Contacta al Administrador.';
        END IF;
        v_close_mins := COALESCE(v_lottery.close_minutes, 10);
        v_lot_minutes := (v_lottery.hour * 60) + v_lottery.minute - v_close_mins;
        v_now_minutes := (EXTRACT(HOUR FROM v_panama_now)::INT * 60) + EXTRACT(MINUTE FROM v_panama_now)::INT;
        IF v_now_minutes >= v_lot_minutes THEN
          RAISE EXCEPTION 'PALETS_DRAW_CLOSED: El sorteo % ya cerró para anulaciones de vendedor. Contacta al Administrador.', v_lottery.name;
        END IF;
      END IF;
    END IF;
  END IF;

  v_clean_reason := COALESCE(
    NULLIF(TRIM(p_reason), ''),
    CASE WHEN LOWER(v_actor.role) = 'admin' THEN 'Anulación administrativa' ELSE 'Anulación en punto de venta' END
  );

  UPDATE public.palet_tickets
  SET
    status = 'cancelled',
    cancelled_at = timezone('utc'::text, now()),
    cancelled_by = v_actor.username,
    cancel_reason = v_clean_reason
  WHERE id = p_ticket_id;

  INSERT INTO public.palet_sheets_sync_queue (
    event_type, dedupe_key, ticket_id, draw_id, payload
  )
  VALUES (
    'SALE_CANCELLED',
    'SALE_CANCELLED:' || p_ticket_id::TEXT,
    p_ticket_id,
    v_ticket.draw_id,
    jsonb_build_object(
      'ticket_id', p_ticket_id,
      'draw_id', v_ticket.draw_id,
      'cancelled_by', v_actor.username,
      'reason', v_clean_reason
    )
  )
  ON CONFLICT (dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'ticket_id', p_ticket_id, 'status', 'cancelled', 'cancelled_by', v_actor.username);
END;
$$;

-- RPC 5: Registrar reimpresión de ticket PALETS con auditoría
CREATE OR REPLACE FUNCTION public.increment_palet_reprint(
  p_ticket_id UUID,
  p_actor_username TEXT,
  p_actor_password TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor RECORD;
  v_ticket RECORD;
  v_is_managed BOOLEAN := false;
  v_new_count INTEGER;
BEGIN
  SELECT * INTO v_actor FROM public._authenticate_palet_actor(p_actor_username, p_actor_password);
  SELECT * INTO v_ticket FROM public.palet_tickets WHERE id = p_ticket_id;
  IF v_ticket.id IS NULL THEN
    RAISE EXCEPTION 'PALETS_TICKET_NOT_FOUND: Ticket no encontrado.';
  END IF;

  IF NOT v_actor.is_super_admin THEN
    IF v_actor.is_sub_admin THEN
      IF NOT v_actor.allow_palet_admin OR NOT public._is_palet_managed_vendor(v_actor.username, v_ticket.vendor_id) THEN
        RAISE EXCEPTION 'PALETS_FORBIDDEN: No autorizado.';
      END IF;
    ELSIF LOWER(v_ticket.vendor_id) <> LOWER(v_actor.username) THEN
      RAISE EXCEPTION 'PALETS_FORBIDDEN: No autorizado.';
    END IF;
  END IF;

  UPDATE public.palet_tickets
  SET reprint_count = COALESCE(reprint_count, 0) + 1
  WHERE id = p_ticket_id
  RETURNING reprint_count INTO v_new_count;

  RETURN jsonb_build_object('success', true, 'reprint_count', v_new_count);
END;
$$;

-- RPC 6: Evaluar y pagar premio de un ticket PALETS (atómico, sin pagos duplicados, cálculo en servidor)
CREATE OR REPLACE FUNCTION public.pay_palet_prize(
  p_ticket_id UUID,
  p_actor_username TEXT,
  p_actor_password TEXT,
  p_client_request_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor RECORD;
  v_ticket RECORD;
  v_settings RECORD;
  v_result RECORD;
  v_existing_payout RECORD;
  v_req_id TEXT := NULLIF(TRIM(COALESCE(p_client_request_id, '')), '');
  v_parts TEXT[];
  v_first TEXT;
  v_second TEXT;
  v_third TEXT;
  v_play RECORD;
  v_p1 TEXT;
  v_p2 TEXT;
  v_qty INTEGER;
  v_unit_prize NUMERIC(12,2);
  v_total_prize NUMERIC(12,2) := 0;
  v_rules TEXT[] := ARRAY[]::TEXT[];
  v_rule_label TEXT;
  v_payout_id UUID;
  v_is_managed BOOLEAN := false;
  v_actor_display TEXT;
BEGIN
  SELECT * INTO v_actor FROM public._authenticate_palet_actor(p_actor_username, p_actor_password);
  SELECT * INTO v_settings FROM public.palet_settings WHERE id = 1;

  IF v_req_id IS NOT NULL THEN
    SELECT * INTO v_existing_payout FROM public.palet_payouts WHERE client_request_id = v_req_id;
    IF v_existing_payout.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', true,
        'idempotent_replay', true,
        'payout_id', v_existing_payout.id,
        'ticket_id', v_existing_payout.ticket_id,
        'amount', v_existing_payout.amount,
        'paid_by', v_existing_payout.paid_by,
        'created_at', v_existing_payout.created_at
      );
    END IF;
  END IF;

  SELECT * INTO v_ticket FROM public.palet_tickets WHERE id = p_ticket_id FOR UPDATE;
  IF v_ticket.id IS NULL THEN
    RAISE EXCEPTION 'PALETS_TICKET_NOT_FOUND: Ticket PALETS no encontrado.';
  END IF;

  IF v_ticket.is_simulation THEN
    RAISE EXCEPTION 'PALETS_SIMULATION_FORBIDDEN: Las simulaciones no generan pagos.';
  END IF;

  IF v_ticket.status = 'cancelled' THEN
    RAISE EXCEPTION 'PALETS_TICKET_CANCELLED: No se puede pagar un ticket anulado.';
  END IF;

  IF v_ticket.status = 'paid' THEN
    RAISE EXCEPTION 'PALETS_ALREADY_PAID: Este premio de PALETS ya fue cobrado/pagado anteriormente.';
  END IF;

  IF NOT v_actor.is_super_admin THEN
    IF v_actor.is_sub_admin THEN
      IF NOT v_actor.allow_palet_admin OR NOT public._is_palet_managed_vendor(v_actor.username, v_ticket.vendor_id) THEN
        RAISE EXCEPTION 'PALETS_FORBIDDEN: No autorizado para pagar tickets de otros vendedores.';
      END IF;
    ELSIF LOWER(v_ticket.vendor_id) <> LOWER(v_actor.username) THEN
      RAISE EXCEPTION 'PALETS_FORBIDDEN: Solo puedes pagar premios de tus propios tickets.';
    END IF;
  END IF;

  SELECT * INTO v_result
  FROM public.results r
  WHERE r.draw_id = v_ticket.draw_id
    AND r.date = v_ticket.date;

  IF v_result.id IS NULL OR NULLIF(TRIM(COALESCE(v_result.winning_number, '')), '') IS NULL THEN
    RAISE EXCEPTION 'PALETS_NO_RESULT: Aún no hay resultado oficial publicado para este sorteo y fecha.';
  END IF;

  v_parts := regexp_split_to_array(TRIM(v_result.winning_number), '-');
  v_first := CASE WHEN COALESCE(v_parts[1], '') <> '' THEN LPAD(TRIM(v_parts[1]), 2, '0') ELSE '' END;
  v_second := CASE WHEN COALESCE(v_parts[2], '') <> '' THEN LPAD(TRIM(v_parts[2]), 2, '0') ELSE '' END;
  v_third := CASE WHEN COALESCE(v_parts[3], '') <> '' THEN LPAD(TRIM(v_parts[3]), 2, '0') ELSE '' END;

  FOR v_play IN SELECT * FROM public.palet_plays WHERE ticket_id = p_ticket_id
  LOOP
    v_p1 := LPAD(TRIM(v_play.num1), 2, '0');
    v_p2 := LPAD(TRIM(v_play.num2), 2, '0');
    v_qty := GREATEST(1, COALESCE(v_play.quantity, 1));
    v_unit_prize := 0;
    v_rule_label := NULL;

    IF v_first <> '' AND v_second <> '' AND v_p1 = v_first AND v_p2 = v_second THEN
      v_unit_prize := COALESCE(v_settings.prize_first_second, 1000.00);
      v_rule_label := 'Primero + Segundo';
    ELSIF v_second <> '' AND v_first <> '' AND v_p1 = v_second AND v_p2 = v_first THEN
      v_unit_prize := COALESCE(v_settings.prize_second_first, 1000.00);
      v_rule_label := 'Segundo + Primero';
    ELSIF v_second <> '' AND v_third <> '' AND v_p1 = v_second AND v_p2 = v_third THEN
      v_unit_prize := COALESCE(v_settings.prize_second_third, 200.00);
      v_rule_label := 'Segundo + Tercero';
    ELSIF v_third <> '' AND v_second <> '' AND v_p1 = v_third AND v_p2 = v_second THEN
      v_unit_prize := COALESCE(v_settings.prize_third_second, 200.00);
      v_rule_label := 'Tercero + Segundo';
    END IF;

    IF v_unit_prize > 0 THEN
      v_total_prize := v_total_prize + (v_qty * v_unit_prize);
      v_rules := array_append(v_rules, v_p1 || '-' || v_p2 || ' (' || v_rule_label || ' x' || v_qty::TEXT || ')');
    END IF;
  END LOOP;

  IF v_total_prize <= 0 THEN
    RAISE EXCEPTION 'PALETS_NOT_WINNER: Este ticket no tiene combinaciones premiadas según el resultado oficial.';
  END IF;

  v_actor_display := SPLIT_PART(COALESCE(v_actor.raw_name, v_actor.username), '||', 1);

  INSERT INTO public.palet_payouts (
    ticket_id, draw_id, draw_date, winning_number, matched_rules, amount, paid_by, paid_by_name, client_request_id
  )
  VALUES (
    p_ticket_id,
    v_ticket.draw_id,
    v_ticket.date,
    v_result.winning_number,
    array_to_string(v_rules, ' | '),
    v_total_prize,
    v_actor.username,
    NULLIF(TRIM(v_actor_display), ''),
    v_req_id
  )
  RETURNING id INTO v_payout_id;

  UPDATE public.palet_tickets
  SET status = 'paid'
  WHERE id = p_ticket_id;

  RETURN jsonb_build_object(
    'success', true,
    'idempotent_replay', false,
    'payout_id', v_payout_id,
    'ticket_id', p_ticket_id,
    'amount', v_total_prize,
    'matched_rules', array_to_string(v_rules, ' | '),
    'paid_by', v_actor.username
  );
EXCEPTION
  WHEN unique_violation THEN
    RAISE EXCEPTION 'PALETS_ALREADY_PAID: Este premio de PALETS ya fue registrado como pagado.';
END;
$$;

-- RPC 7: Revertir pago de premio PALETS (Admin Principal global; Sub-Admin autorizado solo sus vendedores)
CREATE OR REPLACE FUNCTION public.admin_revert_palet_payout(
  p_ticket_id UUID,
  p_admin_username TEXT,
  p_admin_password TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor RECORD;
  v_ticket RECORD;
BEGIN
  SELECT * INTO v_actor FROM public._authenticate_palet_actor(p_admin_username, p_admin_password);
  IF LOWER(v_actor.role) <> 'admin' THEN
    RAISE EXCEPTION 'PALETS_UNAUTHORIZED: Permisos de administrador requeridos.';
  END IF;

  SELECT * INTO v_ticket FROM public.palet_tickets WHERE id = p_ticket_id FOR UPDATE;
  IF v_ticket.id IS NULL THEN
    RAISE EXCEPTION 'PALETS_TICKET_NOT_FOUND: Ticket no encontrado.';
  END IF;

  IF NOT v_actor.is_super_admin THEN
    IF NOT (v_actor.is_sub_admin AND v_actor.allow_palet_admin AND public._is_palet_managed_vendor(v_actor.username, v_ticket.vendor_id)) THEN
      RAISE EXCEPTION 'PALETS_FORBIDDEN: Solo puedes revertir pagos de tus propios vendedores.';
    END IF;
  END IF;

  DELETE FROM public.palet_payouts WHERE ticket_id = p_ticket_id;
  UPDATE public.palet_tickets SET status = 'active' WHERE id = p_ticket_id AND status = 'paid';

  RETURN jsonb_build_object('success', true, 'ticket_id', p_ticket_id, 'reverted_by', v_actor.username);
END;
$$;

-- RPC 8: Guardar configuración de Google Sheets (Solo Admin autorizado)
CREATE OR REPLACE FUNCTION public.admin_update_palet_sheets_config(
  p_admin_username TEXT,
  p_admin_password TEXT,
  p_document_name TEXT,
  p_spreadsheet_id TEXT,
  p_spreadsheet_url TEXT,
  p_auto_sync_enabled BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin TEXT;
BEGIN
  v_admin := public._assert_palet_admin(p_admin_username, p_admin_password, true);

  UPDATE public.palet_sheets_config
  SET
    document_name = COALESCE(NULLIF(TRIM(p_document_name), ''), 'CONTROL GENERAL DE PALETS'),
    spreadsheet_id = NULLIF(TRIM(COALESCE(p_spreadsheet_id, '')), ''),
    spreadsheet_url = NULLIF(TRIM(COALESCE(p_spreadsheet_url, '')), ''),
    auto_sync_enabled = COALESCE(p_auto_sync_enabled, true),
    updated_at = timezone('utc'::text, now()),
    updated_by = v_admin
  WHERE id = 1;

  RETURN jsonb_build_object('success', true);
END;
$$;

-- ============================================================================
-- 8. RPCs DE LECTURA AUTENTICADA Y PAGINADA (Sin exposición pública USING (true))
-- ============================================================================

-- RPC 9: Consultar tickets PALETS paginados y filtrados por rol/propiedad
CREATE OR REPLACE FUNCTION public.get_palet_tickets_paged(
  p_actor_username TEXT,
  p_actor_password TEXT,
  p_start_date DATE DEFAULT NULL,
  p_end_date DATE DEFAULT NULL,
  p_draw_id TEXT DEFAULT NULL,
  p_vendor_id TEXT DEFAULT NULL,
  p_status TEXT DEFAULT NULL,
  p_search TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 500,
  p_offset INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor RECORD;
  v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_off INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
  v_total_count BIGINT := 0;
  v_items JSONB := '[]'::jsonb;
  v_search TEXT := NULLIF(LOWER(TRIM(COALESCE(p_search, ''))), '');
  v_draw_filter TEXT := NULLIF(TRIM(COALESCE(p_draw_id, '')), '');
  v_vendor_filter TEXT := NULLIF(LOWER(TRIM(COALESCE(p_vendor_id, ''))), '');
  v_status_filter TEXT := NULLIF(LOWER(TRIM(COALESCE(p_status, ''))), '');
BEGIN
  SELECT * INTO v_actor FROM public._authenticate_palet_actor(p_actor_username, p_actor_password);

  IF v_draw_filter = 'all' THEN v_draw_filter := NULL; END IF;
  IF v_vendor_filter = 'all' THEN v_vendor_filter := NULL; END IF;
  IF v_status_filter = 'all' THEN v_status_filter := NULL; END IF;

  WITH scoped AS (
    SELECT t.*
    FROM public.palet_tickets t
    WHERE (p_start_date IS NULL OR t.date >= p_start_date)
      AND (p_end_date IS NULL OR t.date <= p_end_date)
      AND (v_draw_filter IS NULL OR t.draw_id = v_draw_filter)
      AND (v_status_filter IS NULL OR t.status = v_status_filter)
      AND (v_vendor_filter IS NULL OR LOWER(t.vendor_id) = v_vendor_filter)
      AND (
        v_actor.is_super_admin
        OR (
          v_actor.is_sub_admin
          AND v_actor.allow_palet_admin
          AND public._is_palet_managed_vendor(v_actor.username, t.vendor_id)
        )
        OR (NOT v_actor.is_sub_admin AND LOWER(v_actor.role) <> 'admin' AND LOWER(t.vendor_id) = LOWER(v_actor.username))
      )
      AND (
        v_search IS NULL
        OR LOWER(t.id::TEXT) LIKE ('%' || v_search || '%')
        OR COALESCE(t.ticket_number::TEXT, '') LIKE ('%' || v_search || '%')
        OR LOWER(COALESCE(t.client_name, '')) LIKE ('%' || v_search || '%')
        OR LOWER(COALESCE(t.vendor_id, '')) LIKE ('%' || v_search || '%')
        OR EXISTS (
          SELECT 1 FROM public.palet_plays pp
          WHERE pp.ticket_id = t.id AND LOWER(pp.numbers) LIKE ('%' || v_search || '%')
        )
      )
  ),
  counted AS (
    SELECT COUNT(*)::BIGINT AS total FROM scoped
  ),
  page_rows AS (
    SELECT s.*
    FROM scoped s
    ORDER BY s.created_at DESC
    LIMIT v_lim OFFSET v_off
  )
  SELECT
    (SELECT total FROM counted),
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', pr.id,
          'ticket_number', pr.ticket_number,
          'client_request_id', pr.client_request_id,
          'vendor_id', pr.vendor_id,
          'client_name', pr.client_name,
          'client_identifier', pr.client_identifier,
          'draw_id', pr.draw_id,
          'draw_name', pr.draw_name,
          'date', pr.date,
          'created_at', pr.created_at,
          'status', pr.status,
          'total_amount', pr.total_amount,
          'unit_price', pr.unit_price,
          'reprint_count', pr.reprint_count,
          'is_simulation', pr.is_simulation,
          'source', pr.source,
          'cancelled_at', pr.cancelled_at,
          'cancelled_by', pr.cancelled_by,
          'cancel_reason', pr.cancel_reason,
          'palet_plays', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'id', pl.id,
                'ticket_id', pl.ticket_id,
                'numbers', pl.numbers,
                'num1', pl.num1,
                'num2', pl.num2,
                'quantity', pl.quantity,
                'unit_price', pl.unit_price,
                'amount', pl.amount,
                'created_at', pl.created_at
              )
              ORDER BY pl.created_at ASC, pl.id ASC
            )
            FROM public.palet_plays pl
            WHERE pl.ticket_id = pr.id
          ), '[]'::jsonb),
          'palet_payout', (
            SELECT jsonb_build_object(
              'id', po.id,
              'amount', po.amount,
              'matched_rules', po.matched_rules,
              'winning_number', po.winning_number,
              'paid_by', po.paid_by,
              'paid_by_name', po.paid_by_name,
              'created_at', po.created_at
            )
            FROM public.palet_payouts po
            WHERE po.ticket_id = pr.id
            LIMIT 1
          )
        )
        ORDER BY pr.created_at DESC
      ),
      '[]'::jsonb
    )
  INTO v_total_count, v_items
  FROM page_rows pr;

  RETURN jsonb_build_object(
    'total_count', v_total_count,
    'limit', v_lim,
    'offset', v_off,
    'items', v_items
  );
END;
$$;

-- RPC 10: Consultar ganadores PALETS pendientes/pagados de una fecha según resultados oficiales
CREATE OR REPLACE FUNCTION public.get_palet_winners_for_date(
  p_actor_username TEXT,
  p_actor_password TEXT,
  p_target_date DATE,
  p_include_paid BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor RECORD;
  v_settings RECORD;
  v_rows JSONB := '[]'::jsonb;
BEGIN
  SELECT * INTO v_actor FROM public._authenticate_palet_actor(p_actor_username, p_actor_password);
  SELECT * INTO v_settings FROM public.palet_settings WHERE id = 1;

  WITH eval_plays AS (
    SELECT
      t.id AS ticket_id,
      t.ticket_number,
      t.vendor_id,
      t.client_name,
      t.client_identifier,
      t.draw_id,
      t.draw_name,
      t.date,
      t.status,
      t.total_amount,
      t.created_at,
      r.winning_number,
      pl.numbers,
      pl.num1,
      pl.num2,
      pl.quantity,
      CASE
        WHEN NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 1)), '') IS NOT NULL
         AND NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 2)), '') IS NOT NULL
         AND LPAD(TRIM(pl.num1), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 1)), 2, '0')
         AND LPAD(TRIM(pl.num2), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 2)), 2, '0')
          THEN COALESCE(v_settings.prize_first_second, 1000.00) * GREATEST(1, COALESCE(pl.quantity, 1))
        WHEN NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 2)), '') IS NOT NULL
         AND NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 1)), '') IS NOT NULL
         AND LPAD(TRIM(pl.num1), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 2)), 2, '0')
         AND LPAD(TRIM(pl.num2), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 1)), 2, '0')
          THEN COALESCE(v_settings.prize_second_first, 1000.00) * GREATEST(1, COALESCE(pl.quantity, 1))
        WHEN NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 2)), '') IS NOT NULL
         AND NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 3)), '') IS NOT NULL
         AND LPAD(TRIM(pl.num1), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 2)), 2, '0')
         AND LPAD(TRIM(pl.num2), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 3)), 2, '0')
          THEN COALESCE(v_settings.prize_second_third, 200.00) * GREATEST(1, COALESCE(pl.quantity, 1))
        WHEN NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 3)), '') IS NOT NULL
         AND NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 2)), '') IS NOT NULL
         AND LPAD(TRIM(pl.num1), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 3)), 2, '0')
         AND LPAD(TRIM(pl.num2), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 2)), 2, '0')
          THEN COALESCE(v_settings.prize_third_second, 200.00) * GREATEST(1, COALESCE(pl.quantity, 1))
        ELSE 0
      END AS play_prize,
      CASE
        WHEN NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 1)), '') IS NOT NULL
         AND NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 2)), '') IS NOT NULL
         AND LPAD(TRIM(pl.num1), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 1)), 2, '0')
         AND LPAD(TRIM(pl.num2), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 2)), 2, '0')
          THEN 'Primero + Segundo'
        WHEN NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 2)), '') IS NOT NULL
         AND NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 1)), '') IS NOT NULL
         AND LPAD(TRIM(pl.num1), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 2)), 2, '0')
         AND LPAD(TRIM(pl.num2), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 1)), 2, '0')
          THEN 'Segundo + Primero'
        WHEN NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 2)), '') IS NOT NULL
         AND NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 3)), '') IS NOT NULL
         AND LPAD(TRIM(pl.num1), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 2)), 2, '0')
         AND LPAD(TRIM(pl.num2), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 3)), 2, '0')
          THEN 'Segundo + Tercero'
        WHEN NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 3)), '') IS NOT NULL
         AND NULLIF(TRIM(SPLIT_PART(r.winning_number, '-', 2)), '') IS NOT NULL
         AND LPAD(TRIM(pl.num1), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 3)), 2, '0')
         AND LPAD(TRIM(pl.num2), 2, '0') = LPAD(TRIM(SPLIT_PART(r.winning_number, '-', 2)), 2, '0')
          THEN 'Tercero + Segundo'
        ELSE NULL
      END AS matched_rule
    FROM public.palet_tickets t
    JOIN public.palet_plays pl ON pl.ticket_id = t.id
    JOIN public.results r ON r.draw_id = t.draw_id AND r.date = t.date
    WHERE t.date = p_target_date
      AND t.is_simulation = false
      AND t.status IN ('active', 'paid')
      AND (
        v_actor.is_super_admin
        OR (
          v_actor.is_sub_admin
          AND v_actor.allow_palet_admin
          AND public._is_palet_managed_vendor(v_actor.username, t.vendor_id)
        )
        OR (NOT v_actor.is_sub_admin AND LOWER(v_actor.role) <> 'admin' AND LOWER(t.vendor_id) = LOWER(v_actor.username))
      )
  ),
  grouped AS (
    SELECT
      ep.ticket_id,
      MAX(ep.ticket_number) AS ticket_number,
      MAX(ep.vendor_id) AS vendor_id,
      MAX(ep.client_name) AS client_name,
      MAX(ep.client_identifier) AS client_identifier,
      MAX(ep.draw_id) AS draw_id,
      MAX(ep.draw_name) AS draw_name,
      MAX(ep.date) AS ticket_date,
      MAX(ep.status) AS status,
      MAX(ep.winning_number) AS winning_number,
      SUM(ep.play_prize)::NUMERIC(12,2) AS gross_prize,
      STRING_AGG(ep.numbers, ', ') AS winning_numbers,
      STRING_AGG(ep.numbers || ' (' || ep.matched_rule || ' x' || ep.quantity::TEXT || ')', ' | ') AS description,
      MAX(po.amount) AS paid_amount,
      MAX(po.paid_by) AS paid_by,
      MAX(po.created_at) AS paid_at
    FROM eval_plays ep
    LEFT JOIN public.palet_payouts po ON po.ticket_id = ep.ticket_id
    WHERE ep.play_prize > 0
    GROUP BY ep.ticket_id
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'ticket_id', g.ticket_id,
        'ticket_number', g.ticket_number,
        'vendor_id', g.vendor_id,
        'client_name', g.client_name,
        'client_identifier', g.client_identifier,
        'draw_id', g.draw_id,
        'draw_name', g.draw_name,
        'ticket_date', g.ticket_date,
        'status', g.status,
        'winning_number', g.winning_number,
        'winning_numbers', g.winning_numbers,
        'description', g.description,
        'gross_prize', g.gross_prize,
        'already_paid', COALESCE(g.paid_amount, 0),
        'remaining_prize', GREATEST(0, g.gross_prize - COALESCE(g.paid_amount, 0)),
        'paid_by', g.paid_by,
        'paid_at', g.paid_at
      )
      ORDER BY COALESCE(g.ticket_number, 0) DESC
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM grouped g
  WHERE p_include_paid OR (g.gross_prize - COALESCE(g.paid_amount, 0)) > 0.001;

  RETURN v_rows;
END;
$$;

-- RPC 11: Consultar pagos de premios PALETS para cierres y liquidaciones
-- Por defecto filtra por fecha REAL de pago en Panamá (p_date_mode = 'paid_date');
-- opcionalmente permite filtrar por fecha del sorteo ('draw_date') y devuelve ambas fechas.
CREATE OR REPLACE FUNCTION public.get_palet_payouts_scoped(
  p_actor_username TEXT,
  p_actor_password TEXT,
  p_start_date DATE DEFAULT NULL,
  p_end_date DATE DEFAULT NULL,
  p_paid_by TEXT DEFAULT NULL,
  p_date_mode TEXT DEFAULT 'paid_date'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor RECORD;
  v_rows JSONB := '[]'::jsonb;
  v_paid_by_filter TEXT := NULLIF(LOWER(TRIM(COALESCE(p_paid_by, ''))), '');
  v_mode TEXT := CASE WHEN LOWER(COALESCE(p_date_mode, 'paid_date')) = 'draw_date' THEN 'draw_date' ELSE 'paid_date' END;
BEGIN
  SELECT * INTO v_actor FROM public._authenticate_palet_actor(p_actor_username, p_actor_password);

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', po.id,
        'ticket_id', po.ticket_id,
        'ticket_number', t.ticket_number,
        'draw_id', po.draw_id,
        'draw_name', t.draw_name,
        'draw_date', po.draw_date,
        'paid_date', ((timezone('America/Panama', po.created_at))::DATE),
        'ticket_vendor_id', t.vendor_id,
        'winning_number', po.winning_number,
        'matched_rules', po.matched_rules,
        'amount', po.amount,
        'paid_by', po.paid_by,
        'paid_by_name', po.paid_by_name,
        'created_at', po.created_at
      )
      ORDER BY po.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM public.palet_payouts po
  JOIN public.palet_tickets t ON t.id = po.ticket_id
  WHERE (
      p_start_date IS NULL
      OR (
        CASE WHEN v_mode = 'draw_date' THEN po.draw_date
        ELSE ((timezone('America/Panama', po.created_at))::DATE)
        END
      ) >= p_start_date
    )
    AND (
      p_end_date IS NULL
      OR (
        CASE WHEN v_mode = 'draw_date' THEN po.draw_date
        ELSE ((timezone('America/Panama', po.created_at))::DATE)
        END
      ) <= p_end_date
    )
    AND (v_paid_by_filter IS NULL OR LOWER(po.paid_by) = v_paid_by_filter)
    AND (
      v_actor.is_super_admin
      OR (
        v_actor.is_sub_admin
        AND v_actor.allow_palet_admin
        AND public._is_palet_managed_vendor(v_actor.username, po.paid_by)
      )
      OR (NOT v_actor.is_sub_admin AND LOWER(v_actor.role) <> 'admin' AND LOWER(po.paid_by) = LOWER(v_actor.username))
    );

  RETURN v_rows;
END;
$$;

-- RPC 12: Estado de Google Sheets y cola de sincronización (SOLO Admin autorizado)
CREATE OR REPLACE FUNCTION public.admin_get_palet_sheets_status(
  p_admin_username TEXT,
  p_admin_password TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin TEXT;
  v_cfg JSONB;
  v_queue JSONB;
BEGIN
  v_admin := public._assert_palet_admin(p_admin_username, p_admin_password, true);

  SELECT to_jsonb(c) INTO v_cfg FROM public.palet_sheets_config c WHERE c.id = 1;

  SELECT COALESCE(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC), '[]'::jsonb)
  INTO v_queue
  FROM (
    SELECT id, event_type, dedupe_key, ticket_id, draw_id, status, attempts, max_attempts, next_retry_at, locked_at, last_error, created_at, synced_at
    FROM public.palet_sheets_sync_queue
    ORDER BY created_at DESC
    LIMIT 100
  ) q;

  RETURN jsonb_build_object(
    'config', v_cfg,
    'queue', v_queue,
    'requested_by', v_admin
  );
END;
$$;

-- ============================================================================
-- 9. ADQUISICIÓN ATÓMICA Y BLOQUEO DE TAREAS PARA EL WORKER SERVER-SIDE
-- ============================================================================

-- Solo ejecutable por service_role (Edge Function palet-sheets-sync)
CREATE OR REPLACE FUNCTION public.claim_palet_sync_batch(
  p_limit INTEGER DEFAULT 25
)
RETURNS SETOF public.palet_sheets_sync_queue
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_row public.palet_sheets_sync_queue;
  v_claimed_draws TEXT[] := ARRAY[]::TEXT[];
BEGIN
  -- Recuperar tareas huérfanas cuyo worker murió tras > 5 minutos en processing
  UPDATE public.palet_sheets_sync_queue
  SET status = 'failed',
      locked_at = NULL,
      last_error = COALESCE(last_error, 'Tiempo de procesamiento expirado; reintentando.')
  WHERE status = 'processing'
    AND locked_at IS NOT NULL
    AND locked_at < (v_now - INTERVAL '5 minutes');

  -- Seleccionar y bloquear por sorteo evitando que dos ejecuciones escriban simultáneamente la misma pestaña
  FOR v_row IN
    SELECT q.*
    FROM public.palet_sheets_sync_queue q
    LEFT JOIN public.palet_draws pd ON pd.draw_id = q.draw_id
    WHERE q.status IN ('pending', 'failed')
      AND q.attempts < q.max_attempts
      AND q.next_retry_at <= v_now
      AND (pd.draw_id IS NULL OR pd.sync_locked_until IS NULL OR pd.sync_locked_until < v_now)
    ORDER BY q.created_at ASC
    LIMIT v_lim
    FOR UPDATE OF q SKIP LOCKED
  LOOP
    IF v_row.draw_id IS NOT NULL AND NOT (v_row.draw_id = ANY(v_claimed_draws)) THEN
      UPDATE public.palet_draws
      SET sync_locked_until = v_now + INTERVAL '2 minutes'
      WHERE draw_id = v_row.draw_id
        AND (sync_locked_until IS NULL OR sync_locked_until < v_now);

      IF NOT FOUND THEN
        -- Otro worker acaba de tomar el lock de este sorteo
        CONTINUE;
      END IF;
      v_claimed_draws := array_append(v_claimed_draws, v_row.draw_id);
    END IF;

    UPDATE public.palet_sheets_sync_queue
    SET status = 'processing',
        locked_at = v_now
    WHERE id = v_row.id;

    v_row.status := 'processing';
    v_row.locked_at := v_now;
    RETURN NEXT v_row;
  END LOOP;

  RETURN;
END;
$$;

CREATE OR REPLACE FUNCTION public.acquire_palet_draw_lock(
  p_draw_id TEXT,
  p_lock_seconds INTEGER DEFAULT 120
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
BEGIN
  UPDATE public.palet_draws
  SET sync_locked_until = v_now + (GREATEST(p_lock_seconds, 10) || ' seconds')::INTERVAL
  WHERE draw_id = p_draw_id
    AND (sync_locked_until IS NULL OR sync_locked_until < v_now);

  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_palet_draw_lock(
  p_draw_id TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.palet_draws
  SET sync_locked_until = NULL
  WHERE draw_id = p_draw_id;
END;
$$;

-- ============================================================================
-- 10. POLÍTICAS RLS ESTRICTAS (Cero exposición pública de tablas privadas)
-- ============================================================================

-- Reglas públicas de lectura operativa (sin PII, sin secretos, sin colas ni ventas)
ALTER TABLE public.palet_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Read palet_settings" ON public.palet_settings;
CREATE POLICY "Read palet_settings" ON public.palet_settings FOR SELECT USING (true);

ALTER TABLE public.palet_draws ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Read palet_draws" ON public.palet_draws;
CREATE POLICY "Read palet_draws" ON public.palet_draws FOR SELECT USING (true);

-- Tablas privadas con datos de tickets, clientes, pagos, URLs y cola de sincronización:
-- BLOQUEADAS contra lectura directa por anon/authenticated (solo accesibles vía RPCs autenticados o service_role)
ALTER TABLE public.palet_tickets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public palet_tickets" ON public.palet_tickets;
DROP POLICY IF EXISTS "Read palet_tickets" ON public.palet_tickets;
DROP POLICY IF EXISTS "Deny direct palet_tickets" ON public.palet_tickets;
CREATE POLICY "Deny direct palet_tickets" ON public.palet_tickets FOR ALL USING (false) WITH CHECK (false);

ALTER TABLE public.palet_plays ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public palet_plays" ON public.palet_plays;
DROP POLICY IF EXISTS "Read palet_plays" ON public.palet_plays;
DROP POLICY IF EXISTS "Deny direct palet_plays" ON public.palet_plays;
CREATE POLICY "Deny direct palet_plays" ON public.palet_plays FOR ALL USING (false) WITH CHECK (false);

ALTER TABLE public.palet_payouts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Deny direct palet_payouts" ON public.palet_payouts;
CREATE POLICY "Deny direct palet_payouts" ON public.palet_payouts FOR ALL USING (false) WITH CHECK (false);

ALTER TABLE public.palet_sheets_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Read palet_sheets_config" ON public.palet_sheets_config;
DROP POLICY IF EXISTS "Deny direct palet_sheets_config" ON public.palet_sheets_config;
CREATE POLICY "Deny direct palet_sheets_config" ON public.palet_sheets_config FOR ALL USING (false) WITH CHECK (false);

ALTER TABLE public.palet_sheets_sync_queue ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Read palet_sheets_sync_queue" ON public.palet_sheets_sync_queue;
DROP POLICY IF EXISTS "Deny direct palet_sheets_sync_queue" ON public.palet_sheets_sync_queue;
CREATE POLICY "Deny direct palet_sheets_sync_queue" ON public.palet_sheets_sync_queue FOR ALL USING (false) WITH CHECK (false);

ALTER TABLE private.palet_sheets_secrets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Deny direct palet_sheets_secrets" ON private.palet_sheets_secrets;
CREATE POLICY "Deny direct palet_sheets_secrets" ON private.palet_sheets_secrets FOR ALL USING (false) WITH CHECK (false);

-- Permisos de tablas y esquemas
REVOKE ALL ON SCHEMA private FROM anon, authenticated, PUBLIC;
REVOKE ALL ON private.palet_sheets_secrets FROM anon, authenticated, PUBLIC;
GRANT USAGE ON SCHEMA private TO service_role;
GRANT ALL ON private.palet_sheets_secrets TO service_role;
REVOKE ALL ON public.palet_settings FROM anon, authenticated;
GRANT SELECT ON public.palet_settings TO anon, authenticated;
REVOKE ALL ON public.palet_draws FROM anon, authenticated;
GRANT SELECT ON public.palet_draws TO anon, authenticated;

REVOKE ALL ON public.palet_tickets FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.palet_plays FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.palet_payouts FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.palet_sheets_config FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.palet_sheets_sync_queue FROM anon, authenticated, PUBLIC;

-- Permisos de RPCs
REVOKE ALL ON FUNCTION public._authenticate_palet_actor FROM anon, authenticated, PUBLIC;
REVOKE ALL ON FUNCTION public._is_palet_managed_vendor FROM anon, authenticated, PUBLIC;
REVOKE ALL ON FUNCTION public._assert_palet_admin FROM anon, authenticated, PUBLIC;

GRANT EXECUTE ON FUNCTION public.create_palet_sale TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_palet_sale TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_palet_reprint TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pay_palet_prize TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_revert_palet_payout TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_toggle_palet_draw TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_palet_settings TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_palet_sheets_config TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_palet_tickets_paged TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_palet_winners_for_date TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_palet_payouts_scoped TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_palet_sheets_status TO anon, authenticated;

REVOKE ALL ON FUNCTION public.claim_palet_sync_batch FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_palet_sync_batch TO service_role;
REVOKE ALL ON FUNCTION public.acquire_palet_draw_lock FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.acquire_palet_draw_lock TO service_role;
REVOKE ALL ON FUNCTION public.release_palet_draw_lock FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_palet_draw_lock TO service_role;

-- ============================================================================
-- 11. PROGRAMACIÓN SEGURA DE REINTENTOS AUTOMÁTICOS EN SERVIDOR (OPCIONAL)
-- Si pg_cron y pg_net están habilitados y se configura vault.decrypted_secrets
-- con 'palet_sync_url' y 'palet_sync_internal_secret', reintenta cada minuto.
-- ============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net')
     AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'vault' AND table_name = 'decrypted_secrets') THEN
    PERFORM cron.unschedule('palet-sheets-sync-retry')
    WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'palet-sheets-sync-retry');

    PERFORM cron.schedule(
      'palet-sheets-sync-retry',
      '* * * * *',
      $cron$
      SELECT net.http_post(
        url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'palet_sync_url' LIMIT 1),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'x-palet-sync-secret', COALESCE((SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'palet_sync_internal_secret' LIMIT 1), '')
        ),
        body := '{"action":"process_queue","serverScheduled":true}'::jsonb
      )
      WHERE EXISTS (
        SELECT 1 FROM public.palet_sheets_sync_queue
        WHERE status IN ('pending', 'failed')
          AND attempts < max_attempts
          AND next_retry_at <= timezone('utc'::text, now())
      );
      $cron$
    );
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    -- Mantener compatibilidad si pg_cron/vault no están disponibles en el proyecto destino
    NULL;
END;
$$;
