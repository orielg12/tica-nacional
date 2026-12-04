import { supabase } from '../utils/supabase';
import { useStore } from '../store/useStore';
import {
  PALET_APP_VERSION,
  PALET_FIXED_UNIT_PRICE,
  DEFAULT_PALET_SETTINGS,
  type PaletDrawConfig,
  type PaletSettings,
  type PaletTicketRecord,
} from '../utils/paletRules';

export interface PaletSheetsStatus {
  documentName: string;
  spreadsheetId: string | null;
  spreadsheetUrl: string | null;
  connectedAccountEmail: string | null;
  connectionStatus: 'not_configured' | 'pending_credentials' | 'connected' | 'error';
  autoSyncEnabled: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
}

export interface PaletSyncQueueItem {
  id: string;
  event_type: string;
  dedupe_key: string;
  ticket_id: string | null;
  draw_id: string | null;
  status: 'pending' | 'processing' | 'synced' | 'failed';
  attempts: number;
  last_error: string | null;
  created_at: string;
  synced_at: string | null;
}

export interface PaletWinnerRecord {
  ticket_id: string;
  ticket_number?: number;
  vendor_id: string;
  client_name: string | null;
  client_identifier?: string | null;
  draw_id: string;
  draw_name: string | null;
  ticket_date: string;
  status: string;
  winning_number: string;
  winning_numbers: string;
  description: string;
  gross_prize: number;
  already_paid: number;
  remaining_prize: number;
  paid_by?: string | null;
  paid_at?: string | null;
}

export interface PaletPayoutRecord {
  id: string;
  ticket_id: string;
  ticket_number?: number;
  draw_id: string;
  draw_name?: string | null;
  draw_date: string;
  paid_date?: string;
  ticket_vendor_id: string;
  winning_number: string;
  matched_rules: string;
  amount: number;
  paid_by: string;
  paid_by_name?: string | null;
  created_at: string;
}

export interface PaletSaleResult {
  success: boolean;
  idempotent_replay?: boolean;
  ticket_id: string;
  ticket_number: number;
  draw_id: string;
  draw_name: string;
  sale_date: string;
  unit_price: number;
  total_amount: number;
  created_at: string;
}

interface ActorCredentials {
  username: string;
  password: string;
}

function getActorCredentials(override?: Partial<ActorCredentials>): ActorCredentials {
  const user = useStore.getState().currentUser;
  const username = (override?.username ?? user?.username ?? '').trim();
  const password = override?.password ?? user?.password ?? '';
  if (!username || !password) {
    throw new Error('Sesión de operador requerida para acceder al módulo PALETS.');
  }
  return { username, password };
}

export function generatePaletRequestId(prefix = 'palet'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function fetchPaletSettings(): Promise<PaletSettings> {
  try {
    const { data, error } = await supabase
      .from('palet_settings')
      .select('*')
      .eq('id', 1)
      .maybeSingle();

    if (error || !data) return { ...DEFAULT_PALET_SETTINGS };

    return {
      unitPrice: Number(data.unit_price ?? PALET_FIXED_UNIT_PRICE),
      prizeFirstSecond: Number(data.prize_first_second ?? 1000),
      prizeSecondFirst: Number(data.prize_second_first ?? 1000),
      prizeSecondThird: Number(data.prize_second_third ?? 200),
      prizeThirdSecond: Number(data.prize_third_second ?? 200),
      vendorCommissionPct: Number(data.vendor_commission_pct ?? 0),
      minAppVersion: Number(data.min_app_version ?? PALET_APP_VERSION),
      updatedAt: data.updated_at,
    };
  } catch {
    return { ...DEFAULT_PALET_SETTINGS };
  }
}

interface RawPaletDrawRow {
  draw_id: string;
  is_enabled: boolean;
  sheet_tab_name: string | null;
  sheet_tab_id: number | null;
  updated_at: string;
  updated_by: string | null;
}

export async function fetchPaletDraws(): Promise<PaletDrawConfig[]> {
  const { data, error } = await supabase
    .from('palet_draws')
    .select('draw_id, is_enabled, sheet_tab_name, sheet_tab_id, updated_at, updated_by');

  if (error || !data) return [];

  return (data as RawPaletDrawRow[]).map((row) => ({
    drawId: row.draw_id,
    isEnabled: Boolean(row.is_enabled),
    sheetTabName: row.sheet_tab_name || row.draw_id,
    sheetTabId: row.sheet_tab_id ?? null,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by ?? null,
  }));
}

export async function togglePaletDrawAdmin(
  drawId: string,
  enabled: boolean,
  adminUsername: string,
  adminPassword: string
) {
  const { data, error } = await supabase.rpc('admin_toggle_palet_draw', {
    p_draw_id: drawId,
    p_enabled: enabled,
    p_admin_username: adminUsername,
    p_admin_password: adminPassword,
  });

  if (error) throw new Error(error.message);

  if (enabled) {
    triggerSheetsQueueSync({
      actorUsername: adminUsername,
      actorPassword: adminPassword,
    }).catch(() => {});
  }
  return data;
}

export async function updatePaletSettingsAdmin(
  adminUsername: string,
  adminPassword: string,
  settings: PaletSettings
) {
  const { data, error } = await supabase.rpc('admin_update_palet_settings', {
    p_admin_username: adminUsername,
    p_admin_password: adminPassword,
    p_unit_price: PALET_FIXED_UNIT_PRICE,
    p_prize_first_second: settings.prizeFirstSecond,
    p_prize_second_first: settings.prizeSecondFirst,
    p_prize_second_third: settings.prizeSecondThird,
    p_prize_third_second: settings.prizeThirdSecond,
    p_min_app_version: settings.minAppVersion || PALET_APP_VERSION,
    p_vendor_commission_pct: settings.vendorCommissionPct ?? 0,
  });

  if (error) throw new Error(error.message);
  return data;
}

export interface CreatePaletPlayInput {
  num1: string;
  num2: string;
  quantity: number;
  clientUnitPrice?: number;
}

export async function createPaletSale(params: {
  vendorId?: string;
  vendorPassword?: string;
  clientName: string;
  clientIdentifier?: string;
  drawId: string;
  saleDate: string;
  plays: CreatePaletPlayInput[];
  source: 'POS' | 'APK' | 'ADMIN';
  appVersion?: number;
  clientRequestId?: string;
}): Promise<PaletSaleResult> {
  const creds = getActorCredentials({
    username: params.vendorId,
    password: params.vendorPassword,
  });
  const appVersion = params.appVersion ?? PALET_APP_VERSION;
  const requestId = params.clientRequestId || generatePaletRequestId('sale');

  const playsPayload = params.plays.map((p) => ({
    num1: String(p.num1).padStart(2, '0'),
    num2: String(p.num2).padStart(2, '0'),
    quantity: Math.max(1, Math.floor(Number(p.quantity) || 1)),
    client_unit_price: p.clientUnitPrice ?? PALET_FIXED_UNIT_PRICE,
  }));

  const clientTotal = playsPayload.reduce(
    (sum, p) => sum + p.quantity * PALET_FIXED_UNIT_PRICE,
    0
  );

  const { data, error } = await supabase.rpc('create_palet_sale', {
    p_vendor_id: creds.username,
    p_vendor_password: creds.password,
    p_client_name: params.clientName?.trim() || null,
    p_client_identifier: params.clientIdentifier?.trim() || null,
    p_draw_id: params.drawId,
    p_sale_date: params.saleDate,
    p_plays: playsPayload,
    p_client_total: Number(clientTotal.toFixed(2)),
    p_source: params.source,
    p_app_version: appVersion,
    p_client_request_id: requestId,
  });

  if (error) {
    throw new Error(error.message);
  }

  triggerSheetsQueueSync({
    actorUsername: creds.username,
    actorPassword: creds.password,
  }).catch(() => {});

  return data as PaletSaleResult;
}

export async function cancelPaletSaleAdmin(
  ticketId: string,
  adminUsername: string,
  adminPassword: string,
  reason: string,
  graceMinutes = 10
) {
  const { data, error } = await supabase.rpc('cancel_palet_sale', {
    p_ticket_id: ticketId,
    p_actor_username: adminUsername,
    p_actor_password: adminPassword,
    p_reason: reason,
    p_grace_minutes: graceMinutes,
  });

  if (error) throw new Error(error.message);

  triggerSheetsQueueSync({
    actorUsername: adminUsername,
    actorPassword: adminPassword,
  }).catch(() => {});
  return data;
}

export async function cancelPaletSaleOperator(
  ticketId: string,
  reason = 'Anulación en punto de venta',
  graceMinutes = 10
) {
  const creds = getActorCredentials();
  return cancelPaletSaleAdmin(ticketId, creds.username, creds.password, reason, graceMinutes);
}

export async function incrementPaletReprint(ticketId: string): Promise<number> {
  const creds = getActorCredentials();
  const { data, error } = await supabase.rpc('increment_palet_reprint', {
    p_ticket_id: ticketId,
    p_actor_username: creds.username,
    p_actor_password: creds.password,
  });
  if (error) throw new Error(error.message);
  return Number((data as { reprint_count?: number })?.reprint_count ?? 1);
}

export interface FetchPaletTicketsFilters {
  startDate?: string;
  endDate?: string;
  drawId?: string;
  vendorId?: string;
  status?: string;
  search?: string;
  actorUsername?: string;
  actorPassword?: string;
  limit?: number;
  offset?: number;
}

export async function fetchPaletTicketsPaged(filters?: FetchPaletTicketsFilters): Promise<{
  totalCount: number;
  items: PaletTicketRecord[];
}> {
  const creds = getActorCredentials({
    username: filters?.actorUsername,
    password: filters?.actorPassword,
  });

  const { data, error } = await supabase.rpc('get_palet_tickets_paged', {
    p_actor_username: creds.username,
    p_actor_password: creds.password,
    p_start_date: filters?.startDate || null,
    p_end_date: filters?.endDate || null,
    p_draw_id: filters?.drawId && filters.drawId !== 'all' ? filters.drawId : null,
    p_vendor_id: filters?.vendorId && filters.vendorId !== 'all' ? filters.vendorId : null,
    p_status: filters?.status && filters.status !== 'all' ? filters.status : null,
    p_search: filters?.search?.trim() || null,
    p_limit: filters?.limit ?? 500,
    p_offset: filters?.offset ?? 0,
  });

  if (error) throw new Error(error.message);

  const payload = (data || {}) as { total_count?: number; items?: PaletTicketRecord[] };
  return {
    totalCount: Number(payload.total_count ?? 0),
    items: (payload.items || []) as PaletTicketRecord[],
  };
}

/**
 * Descarga TODAS las páginas reales que coincidan con el filtro sin truncar a 1,000 filas.
 */
export async function fetchPaletTickets(filters?: Omit<FetchPaletTicketsFilters, 'limit' | 'offset'>): Promise<PaletTicketRecord[]> {
  const allItems: PaletTicketRecord[] = [];
  const pageSize = 500;
  let offset = 0;

  while (true) {
    const page = await fetchPaletTicketsPaged({
      ...filters,
      limit: pageSize,
      offset,
    });
    allItems.push(...page.items);
    if (allItems.length >= page.totalCount || page.items.length < pageSize) {
      break;
    }
    offset += pageSize;
  }

  return allItems;
}

export async function fetchPendingPaletWinners(
  targetDate: string,
  includePaid = false
): Promise<PaletWinnerRecord[]> {
  const creds = getActorCredentials();
  const { data, error } = await supabase.rpc('get_palet_winners_for_date', {
    p_actor_username: creds.username,
    p_actor_password: creds.password,
    p_target_date: targetDate,
    p_include_paid: includePaid,
  });
  if (error) throw new Error(error.message);
  return (data || []) as PaletWinnerRecord[];
}

export async function payPaletPrize(
  ticketId: string,
  clientRequestId?: string
): Promise<{
  success: boolean;
  idempotent_replay?: boolean;
  payout_id: string;
  ticket_id: string;
  amount: number;
  matched_rules?: string;
  paid_by: string;
}> {
  const creds = getActorCredentials();
  const { data, error } = await supabase.rpc('pay_palet_prize', {
    p_ticket_id: ticketId,
    p_actor_username: creds.username,
    p_actor_password: creds.password,
    p_client_request_id: clientRequestId || generatePaletRequestId('payout'),
  });
  if (error) throw new Error(error.message);
  void triggerSheetsQueueSync({ monthKey: undefined }).catch(() => {});
  return data as {
    success: boolean;
    idempotent_replay?: boolean;
    payout_id: string;
    ticket_id: string;
    amount: number;
    matched_rules?: string;
    paid_by: string;
  };
}

export async function revertPaletPayoutAdmin(
  ticketId: string,
  adminUsername?: string,
  adminPassword?: string
) {
  const creds = getActorCredentials({ username: adminUsername, password: adminPassword });
  const { data, error } = await supabase.rpc('admin_revert_palet_payout', {
    p_ticket_id: ticketId,
    p_admin_username: creds.username,
    p_admin_password: creds.password,
  });
  if (error) throw new Error(error.message);
  void triggerSheetsQueueSync({
    monthKey: undefined,
    actorUsername: creds.username,
    actorPassword: creds.password,
  }).catch(() => {});
  return data;
}

export async function fetchPaletPayoutsScoped(filters?: {
  startDate?: string;
  endDate?: string;
  paidBy?: string;
  dateMode?: 'paid_date' | 'draw_date';
}): Promise<PaletPayoutRecord[]> {
  const creds = getActorCredentials();
  const { data, error } = await supabase.rpc('get_palet_payouts_scoped', {
    p_actor_username: creds.username,
    p_actor_password: creds.password,
    p_start_date: filters?.startDate || null,
    p_end_date: filters?.endDate || null,
    p_paid_by: filters?.paidBy || null,
    p_date_mode: filters?.dateMode || 'paid_date',
  });
  if (error) throw new Error(error.message);
  return (data || []) as PaletPayoutRecord[];
}

export async function fetchPaletSheetsStatus(
  adminUsername?: string,
  adminPassword?: string
): Promise<{
  config: PaletSheetsStatus;
  queue: PaletSyncQueueItem[];
}> {
  const creds = getActorCredentials({ username: adminUsername, password: adminPassword });
  const { data, error } = await supabase.rpc('admin_get_palet_sheets_status', {
    p_admin_username: creds.username,
    p_admin_password: creds.password,
  });
  if (error) throw new Error(error.message);

  const payload = (data || {}) as {
    config?: {
      document_name?: string;
      spreadsheet_id?: string | null;
      spreadsheet_url?: string | null;
      connected_account_email?: string | null;
      connection_status?: PaletSheetsStatus['connectionStatus'];
      auto_sync_enabled?: boolean;
      last_sync_at?: string | null;
      last_error?: string | null;
    } | null;
    queue?: PaletSyncQueueItem[];
  };
  const cfg = payload.config;

  const config: PaletSheetsStatus = cfg
    ? {
        documentName: cfg.document_name || 'CONTROL GENERAL DE PALETS',
        spreadsheetId: cfg.spreadsheet_id || null,
        spreadsheetUrl: cfg.spreadsheet_url || null,
        connectedAccountEmail: cfg.connected_account_email || null,
        connectionStatus: cfg.connection_status || 'not_configured',
        autoSyncEnabled: Boolean(cfg.auto_sync_enabled ?? true),
        lastSyncAt: cfg.last_sync_at || null,
        lastError: cfg.last_error || null,
      }
    : {
        documentName: 'CONTROL GENERAL DE PALETS',
        spreadsheetId: null,
        spreadsheetUrl: null,
        connectedAccountEmail: null,
        connectionStatus: 'not_configured',
        autoSyncEnabled: true,
        lastSyncAt: null,
        lastError: null,
      };

  return {
    config,
    queue: (payload.queue || []) as PaletSyncQueueItem[],
  };
}

export async function updatePaletSheetsConfigAdmin(
  adminUsername: string,
  adminPassword: string,
  payload: {
    documentName: string;
    spreadsheetId: string;
    spreadsheetUrl: string;
    autoSyncEnabled: boolean;
  }
) {
  const { data, error } = await supabase.rpc('admin_update_palet_sheets_config', {
    p_admin_username: adminUsername,
    p_admin_password: adminPassword,
    p_document_name: payload.documentName,
    p_spreadsheet_id: payload.spreadsheetId,
    p_spreadsheet_url: payload.spreadsheetUrl,
    p_auto_sync_enabled: payload.autoSyncEnabled,
  });
  if (error) throw new Error(error.message);
  return data;
}

async function extractEdgeFunctionError(error: unknown, fallback: string): Promise<string> {
  const errObj = error as { message?: string; context?: Response } | null;
  if (errObj?.context) {
    try {
      const text = await errObj.context.clone().text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as { error?: string; message?: string };
          if (parsed?.error) return parsed.error;
          if (parsed?.message) return parsed.message;
        } catch {
          return text;
        }
      }
    } catch {
      // ignore body read error and fall back to errObj.message
    }
  }
  return errObj?.message || fallback;
}

export async function saveGoogleCredentialsServerOnly(payload: {
  adminUsername: string;
  adminPassword: string;
  authMode: 'service_account' | 'oauth2';
  serviceAccountJson?: string;
  oauthCodeOrRefreshToken?: string;
  documentName?: string;
  spreadsheetId?: string;
}) {
  const { data, error } = await supabase.functions.invoke('palet-sheets-sync', {
    body: { action: 'configure_credentials', ...payload },
  });
  if (error) {
    throw new Error(await extractEdgeFunctionError(error, 'Error conectando con el servidor de Google Sheets.'));
  }
  if (data && typeof data === 'object' && 'error' in data && (data as { error?: string }).error) {
    throw new Error((data as { error: string }).error);
  }
  return data;
}

export async function triggerSheetsQueueSync(options?: {
  forceFullResync?: boolean;
  monthKey?: string | null;
  drawId?: string;
  manual?: boolean;
  actorUsername?: string;
  actorPassword?: string;
}) {
  const creds = getActorCredentials({
    username: options?.actorUsername,
    password: options?.actorPassword,
  });
  const useMonthSync = !options?.forceFullResync && ('monthKey' in (options || {}));
  const { data, error } = await supabase.functions.invoke('palet-sheets-sync', {
    body: {
      action: options?.forceFullResync ? 'full_resync' : useMonthSync ? 'sync_month' : 'process_queue',
      monthKey: options?.monthKey || undefined,
      drawId: options?.drawId,
      manual: options?.manual,
      actorUsername: creds.username,
      actorPassword: creds.password,
      adminUsername: creds.username,
      adminPassword: creds.password,
    },
  });
  if (error) {
    throw new Error(await extractEdgeFunctionError(error, 'No se pudo contactar la sincronización con Google Sheets.'));
  }
  if (data && typeof data === 'object' && 'error' in data && (data as { error?: string }).error) {
    throw new Error((data as { error: string }).error);
  }
  return data;
}
