-- Permitir a service_role (Edge Function palet-sheets-sync) leer y escribir credenciales en private.palet_sheets_secrets
-- Mantiene anon, authenticated y PUBLIC completamente bloqueados.
GRANT USAGE ON SCHEMA private TO service_role;
GRANT ALL ON private.palet_sheets_secrets TO service_role;
