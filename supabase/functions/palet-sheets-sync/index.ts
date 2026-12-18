// Supabase Edge Function: palet-sheets-sync
// Sincroniza de forma segura (credenciales solo en servidor) las ventas, anulaciones y sorteos PALETS
// hacia el documento único "CONTROL GENERAL DE PALETS" en Google Sheets API v4.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-palet-sync-secret',
};

const YELLOW_BG = { red: 0.996, green: 0.941, blue: 0.541 };
const RED_BG = { red: 0.996, green: 0.886, blue: 0.886 };
const GREEN_BG = { red: 0.863, green: 0.988, blue: 0.906 };
const WHITE_BG = { red: 1, green: 1, blue: 1 };
const HEADER_BG = { red: 0.09, green: 0.137, blue: 0.239 };

const MONTH_ABBR = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];

function getPanamaCurrentMonthKey(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Panama',
      year: 'numeric',
      month: '2-digit',
    }).format(new Date()).slice(0, 7);
  } catch {
    const panama = new Date(Date.now() - 5 * 60 * 60 * 1000);
    return panama.toISOString().slice(0, 7);
  }
}

function formatMonthTabSuffix(monthKey: string): string {
  const [yr, mo] = String(monthKey || '').split('-');
  const idx = Number(mo) - 1;
  const abbr = MONTH_ABBR[idx] || mo || 'MES';
  return `${abbr} ${yr || ''}`.trim();
}

function getNextMonthStartDate(monthKey: string): string {
  const [yrStr, moStr] = monthKey.split('-');
  const yr = Number(yrStr);
  const mo = Number(moStr);
  if (!Number.isFinite(yr) || !Number.isFinite(mo)) return '2099-01-01';
  if (mo >= 12) return `${yr + 1}-01-01`;
  return `${yr}-${String(mo + 1).padStart(2, '0')}-01`;
}

const VENTAS_HEADERS = [
  'ID Registro',
  'Fecha',
  'Hora',
  'Sorteo',
  'Cliente',
  'Combinación',
  'Acumulado (Día+Sorteo)',
  'Cantidad',
  'Precio Unitario',
  'Importe Total',
  'Operador',
  'Estado',
  'Premio ($)',
  'Estado Premio',
];

const RESUMEN_HEADERS = [
  'Fecha',
  'Sorteo',
  'Combinación',
  'Cantidad Vendida ($1)',
  'Total Recaudado',
  'Premio ($)',
  'Balance Neto',
  'N° Tickets',
  'Clientes',
  'Resaltado',
];

interface SheetMetaItem {
  sheetId: number;
  title: string;
  rowCount: number;
  columnCount?: number;
  conditionalFormatsCount?: number;
}

interface PaletPlayRow {
  id: string;
  numbers: string;
  num1: string;
  num2: string;
  quantity?: number;
  amount?: number;
}

interface PaletTicketRow {
  id: string;
  ticket_number?: number | null;
  draw_id: string;
  draw_name?: string | null;
  vendor_id?: string | null;
  client_name?: string | null;
  client_identifier?: string | null;
  date: string;
  created_at: string;
  status: string;
  is_simulation?: boolean;
  palet_plays?: PaletPlayRow[];
}

interface SecretsRecord {
  auth_mode?: string;
  credentials_json?: {
    client_email?: string;
    private_key?: string;
    client_id?: string;
    client_secret?: string;
    email?: string;
  } | null;
  oauth_refresh_token?: string | null;
}

interface AuthenticatedActor {
  username: string;
  role: string;
  isSubAdmin: boolean;
  isSuperAdmin: boolean;
  allowPaletAdmin: boolean;
}

function sanitizeTabName(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[\\/?*[\]]/g, '-')
    .slice(0, 100);
}

function formatPanamaTime(isoOrDate: string | Date): string {
  const dt = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(dt.getTime())) return '00:00:00';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Panama',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(dt);
  } catch {
    const panama = new Date(dt.getTime() - 5 * 60 * 60 * 1000);
    return panama.toISOString().slice(11, 19);
  }
}

function formatPanamaDateTime(isoOrDate: string | Date): string {
  const dt = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(dt.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'America/Panama',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(dt);
  } catch {
    return dt.toISOString();
  }
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signJwtRs256(privateKeyPem: string, payloadObj: Record<string, unknown>): Promise<string> {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify(payloadObj));
  const signingInput = `${header}.${payload}`;

  const pemBody = privateKeyPem
    .replace(/\\n/g, '')
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const binaryDer = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    binaryDer.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );

  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function authenticateActor(
  supabaseAdmin: SupabaseClient,
  username?: string,
  password?: string
): Promise<AuthenticatedActor | null> {
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');
  if (!cleanUser || !cleanPass) return null;

  const { data: profile, error } = await supabaseAdmin
    .from('profiles')
    .select('username, role, status, name, password')
    .ilike('username', cleanUser)
    .maybeSingle();

  if (error || !profile || profile.password !== cleanPass) return null;

  const statusLower = String(profile.status || '').toLowerCase();
  if (statusLower !== 'active' && statusLower !== 'activo') return null;

  const rawName = String(profile.name || '');
  const parts = rawName.split('||');
  const parentPart = parts.find((p) => p.startsWith('parent:'));
  const rawParent = parentPart ? parentPart.replace('parent:', '') : '';
  const hasParent = Boolean(rawParent && rawParent !== 'none');
  const roleLower = String(profile.role || '').toLowerCase();
  const isSubAdmin = parts.includes('type_subadmin') || (roleLower === 'admin' && hasParent);
  const isSuperAdmin = roleLower === 'admin' && !isSubAdmin;
  const allowPaletAdmin = isSuperAdmin || (roleLower === 'admin' && parts.includes('palet_admin_on'));

  return {
    username: profile.username,
    role: profile.role,
    isSubAdmin,
    isSuperAdmin,
    allowPaletAdmin,
  };
}

async function getGoogleAccessToken(secrets: SecretsRecord | null): Promise<{ accessToken: string; accountEmail?: string }> {
  const saJsonRaw = Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON');
  const saObj = secrets?.credentials_json || (saJsonRaw ? JSON.parse(saJsonRaw) : null);

  if (secrets?.auth_mode === 'oauth2' && (secrets?.oauth_refresh_token || Deno.env.get('GOOGLE_OAUTH_REFRESH_TOKEN'))) {
    const clientId = Deno.env.get('GOOGLE_OAUTH_CLIENT_ID') || secrets?.credentials_json?.client_id;
    const clientSecret = Deno.env.get('GOOGLE_OAUTH_CLIENT_SECRET') || secrets?.credentials_json?.client_secret;
    const refreshToken = secrets?.oauth_refresh_token || Deno.env.get('GOOGLE_OAUTH_REFRESH_TOKEN');
    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error('Credenciales OAuth2 incompletas en el servidor.');
    }

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      throw new Error(`Error OAuth2 Google: ${data.error_description || data.error || res.statusText}`);
    }
    return { accessToken: data.access_token, accountEmail: secrets?.credentials_json?.email };
  }

  if (!saObj?.client_email || !saObj?.private_key) {
    throw new Error('No hay credenciales de Google configuradas en el servidor.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = await signJwtRs256(saObj.private_key, {
    iss: saObj.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file',
    aud: 'https://oauth2.googleapis.com/token',
    exp: nowSec + 3600,
    iat: nowSec,
  });

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const tokenData = await tokenRes.json();
  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(`Error token Service Account: ${tokenData.error_description || tokenData.error || tokenRes.statusText}`);
  }
  return { accessToken: tokenData.access_token, accountEmail: saObj.client_email };
}

async function fetchGoogleWithRetry(
  url: string,
  init: RequestInit,
  maxRetries = 4
): Promise<Response> {
  let attempt = 0;
  while (true) {
    try {
      const res = await fetch(url, init);
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        const retryAfterRaw = res.headers.get('retry-after');
        const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN;
        const baseDelay = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : res.status === 429
            ? Math.min(15000, 3000 * Math.pow(2, attempt))
            : Math.min(8000, 400 * Math.pow(2, attempt));
        const jitter = Math.floor(Math.random() * 250);
        await new Promise((r) => setTimeout(r, baseDelay + jitter));
        attempt += 1;
        continue;
      }
      return res;
    } catch (err) {
      if (attempt >= maxRetries) throw err;
      const delay = Math.min(8000, 400 * Math.pow(2, attempt)) + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, delay));
      attempt += 1;
    }
  }
}

function createGoogleSheetsAdapter(accessToken: string) {
  const baseUrl = 'https://sheets.googleapis.com/v4/spreadsheets';
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };

  return {
    async getSpreadsheetMeta(spreadsheetId: string): Promise<{ title: string; timeZone?: string; sheets: SheetMetaItem[] }> {
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}?fields=properties(title,timeZone),sheets(properties,conditionalFormats)`, { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Error leyendo documento Google Sheets.');
      return {
        title: data.properties?.title || 'CONTROL GENERAL DE PALETS',
        timeZone: data.properties?.timeZone,
        sheets: (data.sheets || []).map((s: { properties: { sheetId: number; title: string; gridProperties?: { rowCount?: number; columnCount?: number } }; conditionalFormats?: unknown[] }) => ({
          sheetId: s.properties.sheetId,
          title: s.properties.title,
          rowCount: Number(s.properties.gridProperties?.rowCount || 1000),
          columnCount: Number(s.properties.gridProperties?.columnCount || 26),
          conditionalFormatsCount: Array.isArray(s.conditionalFormats) ? s.conditionalFormats.length : 0,
        })),
      };
    },
    async createSpreadsheet(title: string) {
      const res = await fetchGoogleWithRetry(baseUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ properties: { title } }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Error creando documento Google Sheets.');
      return {
        spreadsheetId: data.spreadsheetId as string,
        spreadsheetUrl: data.spreadsheetUrl as string,
      };
    },
    async addTab(spreadsheetId: string, rawTitle: string, index?: number): Promise<SheetMetaItem> {
      const title = sanitizeTabName(rawTitle);
      const sheetProps: Record<string, unknown> = {
        title,
        gridProperties: { rowCount: 2000, columnCount: 30 },
      };
      if (typeof index === 'number') {
        sheetProps.index = index;
      }
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}:batchUpdate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          requests: [{
            addSheet: {
              properties: sheetProps,
            },
          }],
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || `Error creando pestaña ${title}.`);
      const added = data.replies?.[0]?.addSheet?.properties;
      return {
        sheetId: added.sheetId,
        title: added.title,
        rowCount: Number(added.gridProperties?.rowCount || 2000),
        columnCount: Number(added.gridProperties?.columnCount || 30),
        conditionalFormatsCount: 0,
      };
    },
    async ensureSheetColumnCapacity(spreadsheetId: string, sheetId: number, currentColCount: number, neededCols: number) {
      if (currentColCount >= neededCols) return;
      const delta = neededCols - currentColCount;
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}:batchUpdate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          requests: [{
            appendDimension: {
              sheetId,
              dimension: 'COLUMNS',
              length: delta,
            },
          }],
        }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error?.message || 'Error ampliando columnas en pestaña Google Sheets.');
      }
    },
    async ensureSheetRowCapacity(spreadsheetId: string, sheetId: number, currentRowCount: number, neededRows: number) {
      if (neededRows <= currentRowCount) return;
      const delta = neededRows - currentRowCount + 500;
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}:batchUpdate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          requests: [{
            appendDimension: {
              sheetId,
              dimension: 'ROWS',
              length: delta,
            },
          }],
        }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error?.message || 'Error ampliando filas en pestaña Google Sheets.');
      }
    },
    async readRange(spreadsheetId: string, rangeA1: string): Promise<string[][]> {
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}/values/${encodeURIComponent(rangeA1)}`, { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || `Error leyendo rango ${rangeA1}.`);
      return data.values || [];
    },
    async writeRange(spreadsheetId: string, rangeA1: string, values: (string | number)[][]) {
      const res = await fetchGoogleWithRetry(
        `${baseUrl}/${spreadsheetId}/values/${encodeURIComponent(rangeA1)}?valueInputOption=USER_ENTERED`,
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({ range: rangeA1, majorDimension: 'ROWS', values }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || `Error escribiendo rango ${rangeA1}.`);
    },
    async batchWriteRanges(
      spreadsheetId: string,
      dataItems: Array<{ range: string; values: (string | number)[][] }>
    ) {
      if (dataItems.length === 0) return;
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}/values:batchUpdate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: dataItems.map((item) => ({
            range: item.range,
            majorDimension: 'ROWS',
            values: item.values,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Error escribiendo rangos en lote Google Sheets.');
    },
    async batchClearRanges(spreadsheetId: string, ranges: string[]) {
      if (ranges.length === 0) return;
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}/values:batchClear`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ranges }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Error limpiando rangos en lote Google Sheets.');
    },
    async clearRange(spreadsheetId: string, rangeA1: string) {
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}/values/${encodeURIComponent(rangeA1)}:clear`, {
        method: 'POST',
        headers,
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error?.message || `Error limpiando rango ${rangeA1}.`);
      }
    },
    async batchUpdateRequests(spreadsheetId: string, requests: Record<string, unknown>[]) {
      if (requests.length === 0) return;
      const chunkSize = 2500;
      for (let i = 0; i < requests.length; i += chunkSize) {
        const chunk = requests.slice(i, i + chunkSize);
        const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}:batchUpdate`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ requests: chunk }),
        });
        if (!res.ok) {
          const data = await res.json();
          throw new Error(data.error?.message || 'Error aplicando formato/filtros en Google Sheets.');
        }
      }
    },
  };
}

type SheetsAdapter = ReturnType<typeof createGoogleSheetsAdapter>;

function buildRepeatCellRequest(
  sheetId: number,
  rowIndex: number,
  colIndex: number,
  backgroundColor: { red: number; green: number; blue: number },
  bold: boolean,
  isHeader = false,
  customFgColor?: { red: number; green: number; blue: number }
): Record<string, unknown> {
  const foregroundColor = isHeader
    ? { red: 1, green: 1, blue: 1 }
    : customFgColor || { red: 0.06, green: 0.09, blue: 0.16 };
  return {
    repeatCell: {
      range: {
        sheetId,
        startRowIndex: rowIndex,
        endRowIndex: rowIndex + 1,
        startColumnIndex: colIndex,
        endColumnIndex: colIndex + 1,
      },
      cell: {
        userEnteredFormat: {
          backgroundColor,
          textFormat: { bold, foregroundColor },
        },
      },
      fields: 'userEnteredFormat.backgroundColor,userEnteredFormat.textFormat',
    },
  };
}

function evaluatePlayPrizeForSheet(
  num1: string,
  num2: string,
  qty: number,
  winningNumber: string | null | undefined,
  settings: {
    prize_first_second?: number | null;
    prize_second_first?: number | null;
    prize_second_third?: number | null;
    prize_third_second?: number | null;
  } | null
): { prize: number; rule: string | null } {
  const rawWin = String(winningNumber || '').trim();
  if (!rawWin) return { prize: 0, rule: null };
  const parts = rawWin.split('-').map((s) => s.trim());
  const first = parts[0] ? parts[0].padStart(2, '0') : '';
  const second = parts[1] ? parts[1].padStart(2, '0') : '';
  const third = parts[2] ? parts[2].padStart(2, '0') : '';
  const p1 = String(num1 || '').trim().padStart(2, '0');
  const p2 = String(num2 || '').trim().padStart(2, '0');

  let unitPrize = 0;
  let rule: string | null = null;
  if (first && second && p1 === first && p2 === second) {
    unitPrize = Number(settings?.prize_first_second ?? 1000);
    rule = '1ro+2do';
  } else if (second && first && p1 === second && p2 === first) {
    unitPrize = Number(settings?.prize_second_first ?? 1000);
    rule = '2do+1ro';
  } else if (second && third && p1 === second && p2 === third) {
    unitPrize = Number(settings?.prize_second_third ?? 200);
    rule = '2do+3ro';
  } else if (third && second && p1 === third && p2 === second) {
    unitPrize = Number(settings?.prize_third_second ?? 200);
    rule = '3ro+2do';
  }

  return {
    prize: unitPrize > 0 ? Number((unitPrize * Math.max(1, qty)).toFixed(2)) : 0,
    rule,
  };
}

async function ensureTab(
  adapter: SheetsAdapter,
  spreadsheetId: string,
  rawTabName: string,
  cachedMeta?: { title: string; timeZone?: string; sheets: SheetMetaItem[] },
  insertIndex?: number
): Promise<{ tab: SheetMetaItem; isNew: boolean }> {
  const cleanTitle = sanitizeTabName(rawTabName);
  const meta = cachedMeta || (await adapter.getSpreadsheetMeta(spreadsheetId));
  const existing = meta.sheets.find((s) => s.title.trim().toLowerCase() === cleanTitle.trim().toLowerCase());
  if (existing) {
    return { tab: existing, isNew: false };
  }
  const created = await adapter.addTab(spreadsheetId, cleanTitle, insertIndex);
  meta.sheets.push(created);
  return { tab: created, isNew: true };
}

function buildConditionalFormatRule(
  sheetId: number,
  startRowIndex: number,
  endRowIndex: number,
  startColumnIndex: number,
  endColumnIndex: number,
  formula: string,
  backgroundColor: { red: number; green: number; blue: number },
  bold: boolean,
  foregroundColor: { red: number; green: number; blue: number } = { red: 0.06, green: 0.09, blue: 0.16 }
): Record<string, unknown> {
  return {
    addConditionalFormatRule: {
      rule: {
        ranges: [{ sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex }],
        booleanRule: {
          condition: {
            type: 'CUSTOM_FORMULA',
            values: [{ userEnteredValue: formula }],
          },
          format: {
            backgroundColor,
            textFormat: { bold, foregroundColor },
          },
        },
      },
      index: 0,
    },
  };
}

function buildNumberFormatRequest(
  sheetId: number,
  startRowIndex: number,
  endRowIndex: number,
  startColumnIndex: number,
  endColumnIndex: number,
  type: 'DATE' | 'TIME' | 'NUMBER' | 'CURRENCY' | 'TEXT',
  pattern: string
): Record<string, unknown> {
  return {
    repeatCell: {
      range: { sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex },
      cell: { userEnteredFormat: { numberFormat: { type, pattern } } },
      fields: 'userEnteredFormat.numberFormat',
    },
  };
}

async function ensureDailyViewTabs(
  adapter: SheetsAdapter,
  spreadsheetId: string,
  cachedMeta: { title: string; timeZone?: string; sheets: SheetMetaItem[] },
  targetMonthKey: string,
  forceRefresh = false
) {
  const DAILY_TAB_TITLE = 'VISTA DIARIA';
  const expectedMarker = `${targetMonthKey}:v3`;
  const monthSuffix = formatMonthTabSuffix(targetMonthKey);
  const qResumen = `'RESUMEN ${monthSuffix}'`;
  const qVentas = `'VENTAS ${monthSuffix}'`;
  const qDaily = `'${DAILY_TAB_TITLE}'`;

  const dailyTabRes = await ensureTab(adapter, spreadsheetId, DAILY_TAB_TITLE, cachedMeta, 0);
  const dailyTab = dailyTabRes.tab;
  await adapter.ensureSheetColumnCapacity(spreadsheetId, dailyTab.sheetId, dailyTab.columnCount || 26, 28);
  dailyTab.columnCount = Math.max(dailyTab.columnCount || 26, 28);
  const maxRows = dailyTab.rowCount || 2000;

  const oldSplitTabs = cachedMeta.sheets.filter((s) => {
    const t = s.title.trim().toLowerCase().replace(/\s+/g, ' ');
    return t === 'resumen diario' || t === 'ventas diarias';
  });

  const needsTimezoneFix = cachedMeta.timeZone !== 'America/Panama';
  if (!dailyTabRes.isNew && !forceRefresh && !needsTimezoneFix && oldSplitTabs.length === 0) {
    const markerRows = await adapter.readRange(spreadsheetId, `${qDaily}!AA1:AA1`).catch(() => [] as string[][]);
    const currentMarker = String(markerRows?.[0]?.[0] || '').trim();
    if (currentMarker === expectedMarker) {
      return;
    }
  }

  let shouldInitSelector = dailyTabRes.isNew;
  if (!shouldInitSelector) {
    const selectorRows = await adapter.readRange(spreadsheetId, `${qDaily}!B2:B2`).catch(() => [] as string[][]);
    const existingSelector = String(selectorRows?.[0]?.[0] || '').trim();
    if (!existingSelector) {
      shouldInitSelector = true;
    }
  }

  await adapter.batchClearRanges(spreadsheetId, [
    `${qDaily}!A8:Y8`,
    `${qDaily}!AA1:AA40`,
  ]).catch(() => {});

  const dailyDateExpr =
    `=IF(OR(B2="",B2="HOY (Automático)"),YEAR(TODAY())&"-"&RIGHT("0"&MONTH(TODAY()),2)&"-"&RIGHT("0"&DAY(TODAY()),2),IF(ISNUMBER(B2),YEAR(B2)&"-"&RIGHT("0"&MONTH(B2),2)&"-"&RIGHT("0"&DAY(B2),2),TRIM(B2&"")))`;
  const dailyDateListFormula =
    `=IFERROR(SORT(UNIQUE(FILTER(ARRAYFORMULA(IF(ISNUMBER(${qResumen}!A2:A),YEAR(${qResumen}!A2:A)&"-"&RIGHT("0"&MONTH(${qResumen}!A2:A),2)&"-"&RIGHT("0"&DAY(${qResumen}!A2:A),2),IF(${qResumen}!A2:A="","",${qResumen}!A2:A&""))),${qResumen}!A2:A<>"")),1,FALSE),"")`;
  const dailyResumenFilterFormula =
    `=IFNA(FILTER(${qResumen}!A2:J,ARRAYFORMULA(IF(ISNUMBER(${qResumen}!A2:A),YEAR(${qResumen}!A2:A)&"-"&RIGHT("0"&MONTH(${qResumen}!A2:A),2)&"-"&RIGHT("0"&DAY(${qResumen}!A2:A),2),${qResumen}!A2:A&""))=D2),{"Sin movimientos para esta fecha","","","","","","","","",""})`;
  const dailyVentasFilterFormula =
    `=IFNA(FILTER(${qVentas}!A2:N,ARRAYFORMULA(IF(ISNUMBER(${qVentas}!B2:B),YEAR(${qVentas}!B2:B)&"-"&RIGHT("0"&MONTH(${qVentas}!B2:B),2)&"-"&RIGHT("0"&DAY(${qVentas}!B2:B),2),${qVentas}!B2:B&""))=D2),{"Sin ventas para esta fecha","","","","","","","","","","","","",""})`;

  const bannerRow: (string | number)[] = ['VISTA DIARIA DE PALETS (PANAMÁ)', ...Array(24).fill('')];
  const writeItems: Array<{ range: string; values: (string | number)[][] }> = [
    { range: `${qDaily}!A1:Y1`, values: [bannerRow] },
    { range: `${qDaily}!A2:A2`, values: [['Consultar Fecha:']] },
    {
      range: `${qDaily}!C2:E2`,
      values: [[
        'Fecha Mostrada:',
        dailyDateExpr,
        '=IF(OR(B2="",B2="HOY (Automático)"),"AUTOMÁTICO (cambia solo a las 12:00 AM)","CONSULTA MANUAL (volver a HOY (Automático))")',
      ]],
    },
    {
      range: `${qDaily}!A4:H5`,
      values: [
        ['Palets ($1)', 'Combinaciones', 'Recaudado ($)', 'Premios ($)', 'Balance Neto ($)', 'N° Tickets', 'Jugadas Válidas', 'Anuladas'],
        [
          '=IFERROR(SUM(D8:D),0)',
          '=IFERROR(SUMPRODUCT(--(LEN(C8:C)>0)),0)',
          '=IFERROR(SUM(E8:E),0)',
          '=IFERROR(SUM(F8:F),0)',
          '=IFERROR(SUM(G8:G),0)',
          '=IFERROR(SUM(H8:H),0)',
          '=IFERROR(COUNTIF(W8:W,"VALIDA"),0)',
          '=IFERROR(COUNTIF(W8:W,"ANULADA"),0)',
        ],
      ],
    },
    { range: `${qDaily}!A6:A6`, values: [['RESUMEN DEL DÍA']] },
    { range: `${qDaily}!L6:L6`, values: [['VENTAS DETALLADAS DEL DÍA']] },
    { range: `${qDaily}!A7:J7`, values: [RESUMEN_HEADERS] },
    { range: `${qDaily}!L7:Y7`, values: [VENTAS_HEADERS] },
    { range: `${qDaily}!A8:A8`, values: [[dailyResumenFilterFormula]] },
    { range: `${qDaily}!L8:L8`, values: [[dailyVentasFilterFormula]] },
    {
      range: `${qDaily}!AA1:AA3`,
      values: [[expectedMarker], ['HOY (Automático)'], [dailyDateListFormula]],
    },
  ];

  if (shouldInitSelector) {
    writeItems.push({ range: `${qDaily}!B2:B2`, values: [['HOY (Automático)']] });
  }

  await adapter.batchWriteRanges(spreadsheetId, writeItems);

  const requests: Record<string, unknown>[] = [];
  if (needsTimezoneFix) {
    requests.push({
      updateSpreadsheetProperties: {
        properties: { timeZone: 'America/Panama' },
        fields: 'timeZone',
      },
    });
    cachedMeta.timeZone = 'America/Panama';
  }

  for (let i = (dailyTab.conditionalFormatsCount || 0) - 1; i >= 0; i--) {
    requests.push({ deleteConditionalFormatRule: { sheetId: dailyTab.sheetId, index: i } });
  }

  for (let col = 0; col < 25; col++) {
    if (col === 10) continue; // columna K separadora
    requests.push(buildRepeatCellRequest(dailyTab.sheetId, 0, col, HEADER_BG, true, true));
    requests.push(buildRepeatCellRequest(dailyTab.sheetId, 6, col, HEADER_BG, true, true));
  }
  requests.push(buildRepeatCellRequest(dailyTab.sheetId, 0, 10, HEADER_BG, true, true));

  for (let col = 0; col < 8; col++) {
    requests.push(buildRepeatCellRequest(dailyTab.sheetId, 3, col, HEADER_BG, true, true));
    requests.push(buildRepeatCellRequest(dailyTab.sheetId, 4, col, WHITE_BG, true, false));
  }
  requests.push(buildRepeatCellRequest(dailyTab.sheetId, 1, 1, YELLOW_BG, true, false));
  requests.push(buildRepeatCellRequest(dailyTab.sheetId, 5, 0, WHITE_BG, true, false));
  requests.push(buildRepeatCellRequest(dailyTab.sheetId, 5, 11, WHITE_BG, true, false));

  requests.push(
    {
      setDataValidation: {
        range: {
          sheetId: dailyTab.sheetId,
          startRowIndex: 1,
          endRowIndex: 2,
          startColumnIndex: 1,
          endColumnIndex: 2,
        },
        rule: {
          condition: {
            type: 'ONE_OF_RANGE',
            values: [{ userEnteredValue: `=${qDaily}!$AA$2:$AA$40` }],
          },
          showCustomUi: true,
          strict: false,
        },
      },
    },
    {
      updateDimensionProperties: {
        range: { sheetId: dailyTab.sheetId, dimension: 'COLUMNS', startIndex: 26, endIndex: 27 },
        properties: { hiddenByUser: true },
        fields: 'hiddenByUser',
      },
    },
    {
      updateDimensionProperties: {
        range: { sheetId: dailyTab.sheetId, dimension: 'COLUMNS', startIndex: 10, endIndex: 11 },
        properties: { pixelSize: 28 },
        fields: 'pixelSize',
      },
    },
    {
      updateSheetProperties: {
        properties: { sheetId: dailyTab.sheetId, index: 0, gridProperties: { frozenRowCount: 7 } },
        fields: 'index,gridProperties.frozenRowCount',
      },
    }
  );

  const lossFg = { red: 0.6, green: 0.11, blue: 0.11 };
  const winFg = { red: 0.08, green: 0.5, blue: 0.24 };
  const cancelFg = { red: 0.78, green: 0.13, blue: 0.13 };

  requests.push(
    buildNumberFormatRequest(dailyTab.sheetId, 1, 2, 1, 2, 'TEXT', '@'),
    buildNumberFormatRequest(dailyTab.sheetId, 1, 2, 3, 4, 'TEXT', '@'),
    buildNumberFormatRequest(dailyTab.sheetId, 4, 5, 0, 2, 'NUMBER', '#,##0'),
    buildNumberFormatRequest(dailyTab.sheetId, 4, 5, 2, 5, 'CURRENCY', '"$"#,##0.00'),
    buildNumberFormatRequest(dailyTab.sheetId, 4, 5, 5, 8, 'NUMBER', '#,##0'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 0, 1, 'DATE', 'yyyy-mm-dd'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 2, 3, 'TEXT', '@'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 3, 4, 'NUMBER', '#,##0'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 4, 7, 'CURRENCY', '"$"#,##0.00'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 7, 8, 'NUMBER', '#,##0'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 12, 13, 'DATE', 'yyyy-mm-dd'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 13, 14, 'TIME', 'hh:mm:ss'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 16, 17, 'TEXT', '@'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 17, 19, 'NUMBER', '#,##0'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 19, 21, 'CURRENCY', '"$"#,##0.00'),
    buildNumberFormatRequest(dailyTab.sheetId, 7, maxRows, 23, 24, 'CURRENCY', '"$"#,##0.00'),
    buildConditionalFormatRule(dailyTab.sheetId, 4, 5, 4, 5, '=E5<0', RED_BG, true, lossFg),
    buildConditionalFormatRule(dailyTab.sheetId, 4, 5, 4, 5, '=E5>=0', GREEN_BG, true, winFg),
    buildConditionalFormatRule(dailyTab.sheetId, 7, maxRows, 2, 3, '=REGEXMATCH($J8&"","VENTAS")', YELLOW_BG, true),
    buildConditionalFormatRule(dailyTab.sheetId, 7, maxRows, 9, 10, '=REGEXMATCH($J8&"","VENTAS")', YELLOW_BG, true),
    buildConditionalFormatRule(dailyTab.sheetId, 7, maxRows, 5, 6, '=AND(ISNUMBER($F8),$F8>0)', RED_BG, true, lossFg),
    buildConditionalFormatRule(dailyTab.sheetId, 7, maxRows, 6, 7, '=AND(ISNUMBER($G8),$G8<0)', RED_BG, true, lossFg),
    buildConditionalFormatRule(dailyTab.sheetId, 7, maxRows, 6, 7, '=AND(ISNUMBER($G8),$G8>=0,LEN($C8&"")>0)', WHITE_BG, true, winFg),
    buildConditionalFormatRule(dailyTab.sheetId, 7, maxRows, 11, 25, '=$W8="ANULADA"', WHITE_BG, false, cancelFg),
    buildConditionalFormatRule(
      dailyTab.sheetId,
      7,
      maxRows,
      16,
      17,
      '=AND($W8="VALIDA",SUMIFS($S$8:$S,$O$8:$O,$O8,$Q$8:$Q,$Q8,$W$8:$W,"VALIDA")>=2)',
      YELLOW_BG,
      true
    ),
    buildConditionalFormatRule(dailyTab.sheetId, 7, maxRows, 23, 25, '=AND($W8="VALIDA",ISNUMBER($X8),$X8>0)', RED_BG, true, lossFg)
  );

  for (const oldTab of oldSplitTabs) {
    requests.push({ deleteSheet: { sheetId: oldTab.sheetId } });
  }

  await adapter.batchUpdateRequests(spreadsheetId, requests);
  dailyTab.conditionalFormatsCount = 10;
  if (oldSplitTabs.length > 0) {
    const removedIds = new Set(oldSplitTabs.map((t) => t.sheetId));
    cachedMeta.sheets = cachedMeta.sheets.filter((s) => !removedIds.has(s.sheetId));
  }
}

async function fetchMonthPaletTickets(supabaseAdmin: SupabaseClient, monthKey: string): Promise<PaletTicketRow[]> {
  const monthStart = `${monthKey}-01`;
  const nextMonthStart = getNextMonthStartDate(monthKey);
  const allTickets: PaletTicketRow[] = [];
  let from = 0;
  const pageSize = 1000;

  while (true) {
    const { data, error } = await supabaseAdmin
      .from('palet_tickets')
      .select('id, ticket_number, draw_id, draw_name, vendor_id, client_name, client_identifier, date, created_at, status, is_simulation, palet_plays(id, numbers, num1, num2, quantity, amount)')
      .eq('is_simulation', false)
      .gte('date', monthStart)
      .lt('date', nextMonthStart)
      .order('created_at', { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) throw error;
    if (!data || data.length === 0) break;

    allTickets.push(...(data as PaletTicketRow[]));
    if (data.length < pageSize) break;
    from += pageSize;
  }

  return allTickets;
}

async function fetchAllActiveMonthKeys(supabaseAdmin: SupabaseClient): Promise<string[]> {
  const monthSet = new Set<string>([getPanamaCurrentMonthKey()]);
  let from = 0;
  const pageSize = 1000;

  while (true) {
    const { data, error } = await supabaseAdmin
      .from('palet_tickets')
      .select('date')
      .eq('is_simulation', false)
      .order('date', { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) throw error;
    if (!data || data.length === 0) break;

    for (const row of data as Array<{ date?: string }>) {
      const m = String(row.date || '').slice(0, 7);
      if (/^\d{4}-\d{2}$/.test(m)) monthSet.add(m);
    }
    if (data.length < pageSize) break;
    from += pageSize;
  }

  return Array.from(monthSet).sort();
}

async function syncMonthlyTabs(
  supabaseAdmin: SupabaseClient,
  adapter: SheetsAdapter,
  spreadsheetId: string,
  cachedMeta: { title: string; sheets: SheetMetaItem[] },
  targetMonthKeys: string[],
  cleanLegacy = false
) {
  const uniqueMonths = Array.from(
    new Set(targetMonthKeys.filter((m) => /^\d{4}-\d{2}$/.test(m)))
  ).sort();
  if (uniqueMonths.length === 0) uniqueMonths.push(getPanamaCurrentMonthKey());

  const [{ data: draws }, { data: settings }] = await Promise.all([
    supabaseAdmin.from('palet_draws').select('draw_id, is_enabled, sheet_tab_name, sheet_tab_id'),
    supabaseAdmin.from('palet_settings').select('*').eq('id', 1).maybeSingle(),
  ]);

  const drawLabelMap = new Map<string, string>();
  const legacyTabNames = new Set<string>(['sheet1', 'hoja 1', 'hoja1', 'ventas palets', 'resumen palets']);
  const legacyTabIds = new Set<number>();

  for (const d of (draws || []) as Array<{
    draw_id: string;
    is_enabled: boolean;
    sheet_tab_name?: string | null;
    sheet_tab_id?: number | null;
  }>) {
    const label = sanitizeTabName(d.sheet_tab_name || d.draw_id);
    drawLabelMap.set(d.draw_id, label);
    if (d.sheet_tab_name) legacyTabNames.add(d.sheet_tab_name.trim().toLowerCase().replace(/\s+/g, ' '));
    if (d.sheet_tab_id) legacyTabIds.add(Number(d.sheet_tab_id));
  }

  const enabledCount = (draws || []).filter((d: { is_enabled?: boolean }) => d.is_enabled).length;
  const keepMonthlyIds = new Set<number>();

  for (let mIdx = 0; mIdx < uniqueMonths.length; mIdx++) {
    if (mIdx > 0) await new Promise((r) => setTimeout(r, 800));
    const monthKey = uniqueMonths[mIdx];
    const monthSuffix = formatMonthTabSuffix(monthKey);
    const ventasTabName = `VENTAS ${monthSuffix}`;
    const resumenTabName = `RESUMEN ${monthSuffix}`;
    const monthStart = `${monthKey}-01`;
    const nextMonthStart = getNextMonthStartDate(monthKey);

    const [tickets, { data: resultsData }] = await Promise.all([
      fetchMonthPaletTickets(supabaseAdmin, monthKey),
      supabaseAdmin
        .from('results')
        .select('draw_id, date, winning_number')
        .gte('date', monthStart)
        .lt('date', nextMonthStart),
    ]);

    const resultsMap = new Map<string, string>();
    for (const r of (resultsData || []) as Array<{ draw_id: string; date: string; winning_number: string }>) {
      resultsMap.set(`${r.draw_id}::${String(r.date).slice(0, 10)}`, r.winning_number);
    }

    const ticketIds = tickets.map((t) => t.id);
    const payoutMap = new Map<string, number>();
    for (let i = 0; i < ticketIds.length; i += 200) {
      const chunk = ticketIds.slice(i, i + 200);
      const { data: pData } = await supabaseAdmin
        .from('palet_payouts')
        .select('ticket_id, amount')
        .in('ticket_id', chunk);
      for (const p of (pData || []) as Array<{ ticket_id: string; amount: number }>) {
        payoutMap.set(p.ticket_id, (payoutMap.get(p.ticket_id) || 0) + Number(p.amount || 0));
      }
    }

    const ventasTabRes = await ensureTab(adapter, spreadsheetId, ventasTabName, cachedMeta);
    const resumenTabRes = await ensureTab(adapter, spreadsheetId, resumenTabName, cachedMeta);
    const ventasTab = ventasTabRes.tab;
    const resumenTab = resumenTabRes.tab;
    keepMonthlyIds.add(ventasTab.sheetId);
    keepMonthlyIds.add(resumenTab.sheetId);

    const rows: Array<{
      dayDrawComboKey: string;
      isTwoOrMore: boolean;
      hasPrize: boolean;
      isCancelled: boolean;
      values: (string | number)[];
    }> = [];
    const validComboMap = new Map<
      string,
      {
        date: string;
        drawLabel: string;
        combo: string;
        times: number;
        qty: number;
        usd: number;
        prize: number;
        clients: Set<string>;
      }
    >();
    const runningTimes = new Map<string, number>();
    let totalPrizesPaid = 0;

    for (const t of tickets) {
      const timeStr = formatPanamaTime(t.created_at);
      const dateStr = String(t.date || '').slice(0, 10);
      const drawLabel = drawLabelMap.get(t.draw_id) || t.draw_name || t.draw_id;
      const clientName = (t.client_name || '').trim()
        ? t.client_name!.trim()
        : t.client_identifier
        ? `No registrado (${t.client_identifier})`
        : t.ticket_number
        ? `No registrado (#${t.ticket_number})`
        : `No registrado (${String(t.id).split('-')[0].toUpperCase()})`;
      const isCancelled = t.status === 'cancelled';
      const isPaidTicket = t.status === 'paid' || payoutMap.has(t.id);
      if (!isCancelled && payoutMap.has(t.id)) {
        totalPrizesPaid += Number(payoutMap.get(t.id) || 0);
      }
      const officialWinner = resultsMap.get(`${t.draw_id}::${dateStr}`);

      // Consolidar jugadas duplicadas de la misma combinación dentro del mismo ticket en 1 solo renglón
      const mergedPlays = new Map<string, { combo: string; n1: string; n2: string; qty: number }>();
      for (const p of t.palet_plays || []) {
        const qty = Math.max(1, Math.floor(Number(p.quantity) || Number(p.amount) || 1));
        const combo = p.numbers || `${String(p.num1).padStart(2, '0')}-${String(p.num2).padStart(2, '0')}`;
        const n1 = String(p.num1 || combo.split('-')[0] || '').padStart(2, '0');
        const n2 = String(p.num2 || combo.split('-')[1] || '').padStart(2, '0');
        const existingPlay = mergedPlays.get(combo);
        if (existingPlay) {
          existingPlay.qty += qty;
        } else {
          mergedPlays.set(combo, { combo, n1, n2, qty });
        }
      }

      for (const mp of mergedPlays.values()) {
        const qty = mp.qty;
        const unitPrice = 1.0;
        const totalAmt = Number((qty * unitPrice).toFixed(2));
        const combo = mp.combo;
        const recordId = `${t.id}:${combo}`;
        const dayDrawComboKey = `${dateStr}::${t.draw_id}::${combo}`;

        let accum = 0;
        let playPrize = 0;
        let prizeStatus = isCancelled ? 'ANULADA' : 'PENDIENTE RESULTADO';

        if (!isCancelled) {
          accum = (runningTimes.get(dayDrawComboKey) || 0) + qty;
          runningTimes.set(dayDrawComboKey, accum);

          if (officialWinner) {
            const evalRes = evaluatePlayPrizeForSheet(mp.n1, mp.n2, qty, officialWinner, settings);
            playPrize = evalRes.prize;
            if (evalRes.prize > 0 && evalRes.rule) {
              prizeStatus = isPaidTicket ? `PAGADO (${evalRes.rule})` : `GANADOR (${evalRes.rule})`;
            } else {
              prizeStatus = 'NO PREMIADO';
            }
          }

          const agg = validComboMap.get(dayDrawComboKey) || {
            date: dateStr,
            drawLabel,
            combo,
            times: 0,
            qty: 0,
            usd: 0,
            prize: 0,
            clients: new Set<string>(),
          };
          agg.times += 1;
          agg.qty += qty;
          agg.usd += totalAmt;
          agg.prize = Number((agg.prize + playPrize).toFixed(2));
          agg.clients.add(clientName);
          validComboMap.set(dayDrawComboKey, agg);
        }

        const sheetSafeCombo = `'${String(combo).replace(/^'+/, '')}`;
        rows.push({
          dayDrawComboKey,
          isTwoOrMore: false,
          hasPrize: playPrize > 0,
          isCancelled,
          values: [
            recordId,
            dateStr,
            timeStr,
            drawLabel,
            clientName,
            sheetSafeCombo,
            isCancelled ? 0 : accum,
            qty,
            unitPrice,
            totalAmt,
            t.vendor_id || 'Desconocido',
            isCancelled ? 'ANULADA' : 'VALIDA',
            playPrize,
            prizeStatus,
          ],
        });
      }
    }

    for (const r of rows) {
      const agg = validComboMap.get(r.dayDrawComboKey);
      r.isTwoOrMore = !r.isCancelled && Boolean(agg && (agg.qty >= 2 || agg.times >= 2));
    }

    const summaryEntries = Array.from(validComboMap.values())
      .map((agg) => ({
        date: agg.date,
        drawLabel: agg.drawLabel,
        combo: agg.combo,
        times: agg.times,
        qty: agg.qty,
        usd: Number(agg.usd.toFixed(2)),
        prize: Number(agg.prize.toFixed(2)),
        net: Number((agg.usd - agg.prize).toFixed(2)),
        clients: Array.from(agg.clients).join(', '),
      }))
      .sort((a, b) => {
        const dCmp = b.date.localeCompare(a.date);
        if (dCmp !== 0) return dCmp;
        const lCmp = a.drawLabel.localeCompare(b.drawLabel);
        if (lCmp !== 0) return lCmp;
        return b.qty !== a.qty ? b.qty - a.qty : b.times - a.times;
      });

    const totalSales = summaryEntries.reduce((s, e) => s + e.qty, 0);
    const totalUsd = Number(summaryEntries.reduce((s, e) => s + e.usd, 0).toFixed(2));
    const totalPrizesWon = Number(summaryEntries.reduce((s, e) => s + e.prize, 0).toFixed(2));
    const netBalance = Number((totalUsd - totalPrizesWon).toFixed(2));

    const kpiBlock: (string | number)[][] = [
      [`RESUMEN ${monthSuffix}`, ''],
      ['Sorteos habilitados', enabledCount],
      ['Palets vendidos ($1)', totalSales],
      ['Combinaciones (Día+Sorteo)', summaryEntries.length],
      ['Total Recaudado ($)', totalUsd],
      ['Premios / Pérdida ($)', totalPrizesWon],
      ['Premios Ya Pagados ($)', Number(totalPrizesPaid.toFixed(2))],
      ['Balance Neto ($)', netBalance],
      ['Actualización (Panamá)', formatPanamaDateTime(new Date())],
    ];

    await Promise.all([
      adapter.ensureSheetRowCapacity(spreadsheetId, ventasTab.sheetId, ventasTab.rowCount, rows.length + 5),
      adapter.ensureSheetRowCapacity(spreadsheetId, resumenTab.sheetId, resumenTab.rowCount, summaryEntries.length + 10),
    ]);

    const clearRanges: string[] = [];
    if (!ventasTabRes.isNew) {
      clearRanges.push(`'${ventasTab.title}'!A2:N${Math.max(ventasTab.rowCount, rows.length + 5)}`);
    }
    if (!resumenTabRes.isNew) {
      clearRanges.push(`'${resumenTab.title}'!A2:J${Math.max(resumenTab.rowCount, summaryEntries.length + 10)}`);
      clearRanges.push(`'${resumenTab.title}'!L1:M12`);
    }
    if (clearRanges.length > 0) {
      await adapter.batchClearRanges(spreadsheetId, clearRanges);
    }

    const writeChunkSize = 3000;
    const batchData: Array<{ range: string; values: (string | number)[][] }> = [
      { range: `'${ventasTab.title}'!A1:N1`, values: [VENTAS_HEADERS] },
      { range: `'${resumenTab.title}'!A1:J1`, values: [RESUMEN_HEADERS] },
      { range: `'${resumenTab.title}'!L1:M${kpiBlock.length}`, values: kpiBlock },
    ];

    for (let i = 0; i < rows.length; i += writeChunkSize) {
      const slice = rows.slice(i, i + writeChunkSize);
      const startRow = 2 + i;
      const endRow = startRow + slice.length - 1;
      batchData.push({
        range: `'${ventasTab.title}'!A${startRow}:N${endRow}`,
        values: slice.map((r) => r.values),
      });
    }

    const summaryRows = summaryEntries.map((e) => {
      const flags: string[] = [];
      if (e.qty >= 2 || e.times >= 2) flags.push(`${Math.max(e.qty, e.times)} VENTAS`);
      if (e.prize > 0) flags.push('PREMIADO');
      const sheetSafeCombo = `'${String(e.combo).replace(/^'+/, '')}`;
      return [
        e.date,
        e.drawLabel,
        sheetSafeCombo,
        e.qty,
        e.usd,
        e.prize,
        e.net,
        e.times,
        e.clients,
        flags.join(' · '),
      ];
    });
    for (let i = 0; i < summaryRows.length; i += writeChunkSize) {
      const slice = summaryRows.slice(i, i + writeChunkSize);
      const startRow = 2 + i;
      const endRow = startRow + slice.length - 1;
      batchData.push({
        range: `'${resumenTab.title}'!A${startRow}:J${endRow}`,
        values: slice,
      });
    }

    for (let i = 0; i < batchData.length; i += 20) {
      await adapter.batchWriteRanges(spreadsheetId, batchData.slice(i, i + 20));
    }

    const batchRequests: Record<string, unknown>[] = [];
    for (let col = 0; col < VENTAS_HEADERS.length; col++) {
      batchRequests.push(buildRepeatCellRequest(ventasTab.sheetId, 0, col, HEADER_BG, true, true));
    }
    for (let col = 0; col < RESUMEN_HEADERS.length; col++) {
      batchRequests.push(buildRepeatCellRequest(resumenTab.sheetId, 0, col, HEADER_BG, true, true));
    }
    batchRequests.push(buildRepeatCellRequest(resumenTab.sheetId, 0, 11, HEADER_BG, true, true));
    batchRequests.push(buildRepeatCellRequest(resumenTab.sheetId, 0, 12, HEADER_BG, true, true));
    batchRequests.push(
      buildRepeatCellRequest(
        resumenTab.sheetId,
        7,
        12,
        netBalance >= 0 ? GREEN_BG : RED_BG,
        true,
        false,
        netBalance >= 0 ? { red: 0.08, green: 0.5, blue: 0.24 } : { red: 0.6, green: 0.11, blue: 0.11 }
      )
    );

    batchRequests.push(
      {
        updateSheetProperties: {
          properties: { sheetId: ventasTab.sheetId, gridProperties: { frozenRowCount: 1 } },
          fields: 'gridProperties.frozenRowCount',
        },
      },
      {
        updateSheetProperties: {
          properties: { sheetId: resumenTab.sheetId, gridProperties: { frozenRowCount: 1 } },
          fields: 'gridProperties.frozenRowCount',
        },
      },
      {
        setBasicFilter: {
          filter: {
            range: {
              sheetId: ventasTab.sheetId,
              startRowIndex: 0,
              endRowIndex: Math.max(rows.length + 1, 2),
              startColumnIndex: 0,
              endColumnIndex: VENTAS_HEADERS.length,
            },
          },
        },
      },
      {
        setBasicFilter: {
          filter: {
            range: {
              sheetId: resumenTab.sheetId,
              startRowIndex: 0,
              endRowIndex: Math.max(summaryRows.length + 1, 2),
              startColumnIndex: 0,
              endColumnIndex: RESUMEN_HEADERS.length,
            },
          },
        },
      },
      {
        repeatCell: {
          range: {
            sheetId: ventasTab.sheetId,
            startRowIndex: 1,
            endRowIndex: Math.max(ventasTab.rowCount, rows.length + 5),
            startColumnIndex: 0,
            endColumnIndex: VENTAS_HEADERS.length,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: WHITE_BG,
              textFormat: { bold: false, foregroundColor: { red: 0.06, green: 0.09, blue: 0.16 } },
            },
          },
          fields: 'userEnteredFormat.backgroundColor,userEnteredFormat.textFormat',
        },
      },
      {
        repeatCell: {
          range: {
            sheetId: resumenTab.sheetId,
            startRowIndex: 1,
            endRowIndex: Math.max(resumenTab.rowCount, summaryEntries.length + 10),
            startColumnIndex: 0,
            endColumnIndex: RESUMEN_HEADERS.length,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: WHITE_BG,
              textFormat: { bold: false, foregroundColor: { red: 0.06, green: 0.09, blue: 0.16 } },
            },
          },
          fields: 'userEnteredFormat.backgroundColor,userEnteredFormat.textFormat',
        },
      },
      buildNumberFormatRequest(ventasTab.sheetId, 1, Math.max(ventasTab.rowCount, rows.length + 5), 5, 6, 'TEXT', '@'),
      buildNumberFormatRequest(resumenTab.sheetId, 1, Math.max(resumenTab.rowCount, summaryEntries.length + 10), 2, 3, 'TEXT', '@')
    );

    rows.forEach((r, idx) => {
      if (r.isCancelled) {
        const cancelFg = { red: 0.78, green: 0.13, blue: 0.13 };
        batchRequests.push({
          repeatCell: {
            range: {
              sheetId: ventasTab.sheetId,
              startRowIndex: idx + 1,
              endRowIndex: idx + 2,
              startColumnIndex: 0,
              endColumnIndex: VENTAS_HEADERS.length,
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: WHITE_BG,
                textFormat: { bold: false, foregroundColor: cancelFg },
              },
            },
            fields: 'userEnteredFormat.backgroundColor,userEnteredFormat.textFormat',
          },
        });
        batchRequests.push(buildRepeatCellRequest(ventasTab.sheetId, idx + 1, 11, WHITE_BG, true, false, cancelFg));
        batchRequests.push(buildRepeatCellRequest(ventasTab.sheetId, idx + 1, 13, WHITE_BG, true, false, cancelFg));
        return;
      }
      if (r.isTwoOrMore) {
        batchRequests.push(buildRepeatCellRequest(ventasTab.sheetId, idx + 1, 5, YELLOW_BG, true));
      }
      if (r.hasPrize) {
        const lossFg = { red: 0.6, green: 0.11, blue: 0.11 };
        batchRequests.push(buildRepeatCellRequest(ventasTab.sheetId, idx + 1, 12, RED_BG, true, false, lossFg));
        batchRequests.push(buildRepeatCellRequest(ventasTab.sheetId, idx + 1, 13, RED_BG, true, false, lossFg));
      }
    });

    summaryEntries.forEach((e, idx) => {
      const lossFg = { red: 0.6, green: 0.11, blue: 0.11 };
      const winFg = { red: 0.08, green: 0.5, blue: 0.24 };
      if (e.qty >= 2 || e.times >= 2) {
        batchRequests.push(buildRepeatCellRequest(resumenTab.sheetId, idx + 1, 2, YELLOW_BG, true));
        batchRequests.push(buildRepeatCellRequest(resumenTab.sheetId, idx + 1, 9, YELLOW_BG, true));
      }
      if (e.prize > 0) {
        batchRequests.push(buildRepeatCellRequest(resumenTab.sheetId, idx + 1, 5, RED_BG, true, false, lossFg));
      }
      if (e.net < 0) {
        batchRequests.push(buildRepeatCellRequest(resumenTab.sheetId, idx + 1, 6, RED_BG, true, false, lossFg));
      } else {
        batchRequests.push(buildRepeatCellRequest(resumenTab.sheetId, idx + 1, 6, WHITE_BG, true, false, winFg));
      }
    });

    if (cleanLegacy && mIdx === uniqueMonths.length - 1) {
      const deletedLegacyIds: number[] = [];
      for (const s of cachedMeta.sheets) {
        if (keepMonthlyIds.has(s.sheetId)) continue;
        const normTitle = s.title.trim().toLowerCase().replace(/\s+/g, ' ');
        if (/^(ventas|resumen)\s+[a-z]{3}\s+\d{4}$/i.test(normTitle)) continue;
        if (normTitle === 'vista diaria' || normTitle === 'resumen diario' || normTitle === 'ventas diarias') continue;
        if (
          legacyTabIds.has(s.sheetId) ||
          legacyTabNames.has(normTitle) ||
          /^(hoja|sheet)\s*\d+$/i.test(normTitle)
        ) {
          batchRequests.push({ deleteSheet: { sheetId: s.sheetId } });
          deletedLegacyIds.push(s.sheetId);
        }
      }
      await adapter.batchUpdateRequests(spreadsheetId, batchRequests);
      if (deletedLegacyIds.length > 0) {
        cachedMeta.sheets = cachedMeta.sheets.filter((s) => !deletedLegacyIds.includes(s.sheetId));
        await supabaseAdmin.from('palet_draws').update({ sheet_tab_id: null }).in('sheet_tab_id', deletedLegacyIds);
      }
    } else {
      await adapter.batchUpdateRequests(spreadsheetId, batchRequests);
    }
  }

  const panamaCurrMonth = getPanamaCurrentMonthKey();
  const hasCurrMonthTab = cachedMeta.sheets.some(
    (s) => s.title.trim().toLowerCase() === `ventas ${formatMonthTabSuffix(panamaCurrMonth).toLowerCase()}`
  );
  const dailyTargetMonthKey = hasCurrMonthTab ? panamaCurrMonth : uniqueMonths[uniqueMonths.length - 1];
  await ensureDailyViewTabs(adapter, spreadsheetId, cachedMeta, dailyTargetMonthKey, cleanLegacy);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const internalSecret = Deno.env.get('PALET_SYNC_INTERNAL_SECRET') || '';
  const supabaseAdmin = createClient(supabaseUrl, serviceKey);

  try {
    const body = await req.json().catch(() => ({} as Record<string, unknown>));
    const action = String(body.action || 'process_queue');

    // Validar secret interno (cron / pg_net / service_role)
    const authHeader = req.headers.get('authorization') || '';
    const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
    const headerSecret = req.headers.get('x-palet-sync-secret') || '';
    const isInternalCall =
      (Boolean(serviceKey) && bearerToken === serviceKey) ||
      (Boolean(internalSecret) && headerSecret === internalSecret);

    // Acción 1: Guardar credenciales de Google de forma segura SOLO en private.palet_sheets_secrets
    if (action === 'configure_credentials') {
      const actor = await authenticateActor(
        supabaseAdmin,
        String(body.adminUsername || ''),
        String(body.adminPassword || '')
      );
      if (!actor || !actor.isSuperAdmin) {
        return new Response(
          JSON.stringify({ error: 'Solo el Administrador Principal puede configurar Google Sheets.' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const authMode = String(body.authMode || 'service_account');
      const serviceAccountJson = body.serviceAccountJson ? String(body.serviceAccountJson) : '';
      const oauthCodeOrRefreshToken = body.oauthCodeOrRefreshToken ? String(body.oauthCodeOrRefreshToken) : null;
      const documentName = String(body.documentName || 'CONTROL GENERAL DE PALETS').trim();
      const rawSpreadsheetId = String(body.spreadsheetId || '').trim();
      const urlMatch = rawSpreadsheetId.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/i);
      const normalizedBodyId = urlMatch?.[1] ? urlMatch[1] : rawSpreadsheetId;

      const [{ data: existingCfg }, { data: existingSecret, error: secretReadErr }] = await Promise.all([
        supabaseAdmin.from('palet_sheets_config').select('spreadsheet_id, spreadsheet_url').eq('id', 1).maybeSingle(),
        supabaseAdmin.schema('private').from('palet_sheets_secrets').select('credentials_json, oauth_refresh_token').eq('id', 1).maybeSingle(),
      ]);
      if (secretReadErr) {
        throw new Error(`Error accediendo a private.palet_sheets_secrets: ${secretReadErr.message}`);
      }

      let parsedCreds: SecretsRecord['credentials_json'] = null;
      let accountEmail: string | null = null;
      if (authMode === 'service_account') {
        if (serviceAccountJson) {
          parsedCreds = JSON.parse(serviceAccountJson);
          accountEmail = parsedCreds?.client_email || null;
        } else if (existingSecret?.credentials_json) {
          parsedCreds = existingSecret.credentials_json as SecretsRecord['credentials_json'];
          accountEmail = parsedCreds?.client_email || null;
        }
      }

      const resolvedRefreshToken = authMode === 'oauth2'
        ? (oauthCodeOrRefreshToken || existingSecret?.oauth_refresh_token || null)
        : null;

      const { error: secretUpsertErr } = await supabaseAdmin.schema('private').from('palet_sheets_secrets').upsert({
        id: 1,
        auth_mode: authMode,
        credentials_json: parsedCreds,
        oauth_refresh_token: resolvedRefreshToken,
        updated_at: new Date().toISOString(),
        updated_by: actor.username,
      });
      if (secretUpsertErr) {
        throw new Error(`Error guardando credenciales en private.palet_sheets_secrets: ${secretUpsertErr.message}`);
      }

      let finalSpreadsheetId = normalizedBodyId || String(existingCfg?.spreadsheet_id || '').trim();
      let finalUrl = finalSpreadsheetId
        ? `https://docs.google.com/spreadsheets/d/${finalSpreadsheetId}`
        : String(existingCfg?.spreadsheet_url || '').trim();

      try {
        const { accessToken, accountEmail: resolvedEmail } = await getGoogleAccessToken({
          auth_mode: authMode,
          credentials_json: parsedCreds,
          oauth_refresh_token: resolvedRefreshToken,
        });
        const adapter = createGoogleSheetsAdapter(accessToken);

        if (!finalSpreadsheetId) {
          const created = await adapter.createSpreadsheet(documentName);
          finalSpreadsheetId = created.spreadsheetId;
          finalUrl = created.spreadsheetUrl;
        } else {
          await adapter.getSpreadsheetMeta(finalSpreadsheetId);
        }

        await supabaseAdmin.from('palet_sheets_config').update({
          document_name: documentName,
          spreadsheet_id: finalSpreadsheetId,
          spreadsheet_url: finalUrl,
          connected_account_email: resolvedEmail || accountEmail,
          connection_status: 'connected',
          last_error: null,
          updated_at: new Date().toISOString(),
          updated_by: actor.username,
        }).eq('id', 1);

        return new Response(
          JSON.stringify({ success: true, spreadsheetId: finalSpreadsheetId, spreadsheetUrl: finalUrl }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      } catch (googleErr: unknown) {
        const gMsg = googleErr instanceof Error ? googleErr.message : String(googleErr);
        await supabaseAdmin.from('palet_sheets_config').update({
          connected_account_email: accountEmail,
          connection_status: 'error',
          last_error: gMsg,
          updated_at: new Date().toISOString(),
          updated_by: actor.username,
        }).eq('id', 1);
        throw googleErr;
      }
    }

    // Autenticar full_resync (solo Admin autorizado) y process_queue (servidor o usuario autenticado)
    if (action === 'full_resync') {
      const actor = await authenticateActor(
        supabaseAdmin,
        String(body.adminUsername || ''),
        String(body.adminPassword || '')
      );
      if (!actor || !actor.isSuperAdmin) {
        return new Response(
          JSON.stringify({ error: 'Solo el Administrador Principal puede ejecutar resincronización completa.' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    } else if (!isInternalCall) {
      const actor = await authenticateActor(
        supabaseAdmin,
        String(body.actorUsername || body.adminUsername || ''),
        String(body.actorPassword || body.adminPassword || '')
      );
      if (!actor) {
        return new Response(
          JSON.stringify({ error: 'Autenticación requerida para procesar la cola de sincronización.' }),
          { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    const [{ data: config }, { data: secrets, error: secretsReadErr }] = await Promise.all([
      supabaseAdmin.from('palet_sheets_config').select('*').eq('id', 1).maybeSingle(),
      supabaseAdmin.schema('private').from('palet_sheets_secrets').select('*').eq('id', 1).maybeSingle(),
    ]);
    if (secretsReadErr) {
      const errMsg = `Error leyendo private.palet_sheets_secrets: ${secretsReadErr.message}`;
      await supabaseAdmin.from('palet_sheets_config').update({
        connection_status: 'pending_credentials',
        last_error: errMsg,
      }).eq('id', 1);
      return new Response(
        JSON.stringify({ success: false, status: 'pending_credentials', error: errMsg }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (action === 'process_queue' && config && config.auto_sync_enabled === false && body.manual !== true) {
      return new Response(
        JSON.stringify({ success: true, skipped: 'auto_sync_disabled', syncedCount: 0, failedCount: 0 }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (!config?.spreadsheet_id) {
      return new Response(
        JSON.stringify({ success: false, status: 'not_configured', message: 'Documento Google Sheets pendiente de configurar.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    let accessToken: string;
    try {
      const tokenRes = await getGoogleAccessToken(secrets as SecretsRecord | null);
      accessToken = tokenRes.accessToken;
    } catch (credErr: unknown) {
      const errMsg = credErr instanceof Error ? credErr.message : String(credErr);
      await supabaseAdmin.from('palet_sheets_config').update({
        connection_status: 'pending_credentials',
        last_error: errMsg,
      }).eq('id', 1);
      return new Response(
        JSON.stringify({ success: false, status: 'pending_credentials', error: errMsg }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const adapter = createGoogleSheetsAdapter(accessToken);
    const cachedMeta = await adapter.getSpreadsheetMeta(config.spreadsheet_id);

    if (action === 'full_resync') {
      try {
        const allMonths = await fetchAllActiveMonthKeys(supabaseAdmin);
        await syncMonthlyTabs(supabaseAdmin, adapter, config.spreadsheet_id, cachedMeta, allMonths, true);

        await supabaseAdmin
          .from('palet_sheets_sync_queue')
          .update({
            status: 'synced',
            locked_at: null,
            synced_at: new Date().toISOString(),
            last_error: null,
          })
          .in('status', ['pending', 'failed']);

        await supabaseAdmin.from('palet_sheets_config').update({
          connection_status: 'connected',
          last_sync_at: new Date().toISOString(),
          last_error: null,
        }).eq('id', 1);

        return new Response(JSON.stringify({ success: true, syncedDraws: allMonths.length, mode: 'monthly' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (resyncErr: unknown) {
        const rMsg = resyncErr instanceof Error ? resyncErr.message : String(resyncErr);
        await supabaseAdmin.from('palet_sheets_config').update({
          connection_status: 'error',
          last_error: rMsg,
        }).eq('id', 1);
        throw resyncErr;
      }
    }

    if (action === 'sync_month') {
      if (config.auto_sync_enabled === false && body.manual !== true) {
        return new Response(
          JSON.stringify({ success: true, skipped: 'auto_sync_disabled' }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const reqMonth = /^\d{4}-\d{2}$/.test(String(body.monthKey || ''))
        ? String(body.monthKey)
        : getPanamaCurrentMonthKey();
      await syncMonthlyTabs(supabaseAdmin, adapter, config.spreadsheet_id, cachedMeta, [reqMonth], false);
      await supabaseAdmin.from('palet_sheets_config').update({
        connection_status: 'connected',
        last_sync_at: new Date().toISOString(),
        last_error: null,
      }).eq('id', 1);
      return new Response(
        JSON.stringify({ success: true, monthKey: reqMonth, mode: 'monthly' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (body.manual === true) {
      await supabaseAdmin
        .from('palet_sheets_sync_queue')
        .update({ next_retry_at: new Date().toISOString() })
        .in('status', ['pending', 'failed'])
        .lt('attempts', 15);
    }

    // Adquisición atómica de lote bloqueado por sorteo (FOR UPDATE SKIP LOCKED en BD)
    const { data: claimedItems, error: claimErr } = await supabaseAdmin.rpc('claim_palet_sync_batch', {
      p_limit: 25,
    });
    if (claimErr) throw claimErr;

    const items = (claimedItems || []) as Array<{
      id: string;
      ticket_id?: string | null;
      draw_id: string | null;
      attempts: number;
      payload?: { sheet_tab_name?: string; date?: string };
    }>;

    const lockedDrawIds = new Set<string>();
    const ticketIdsForMonths: string[] = [];
    for (const item of items) {
      if (item.draw_id) lockedDrawIds.add(item.draw_id);
      if (item.ticket_id) ticketIdsForMonths.push(item.ticket_id);
    }

    let syncedCount = 0;
    let failedCount = 0;

    if (items.length > 0) {
      try {
        const monthSet = new Set<string>();
        for (const item of items) {
          const pDate = String(item.payload?.date || '').slice(0, 7);
          if (/^\d{4}-\d{2}$/.test(pDate)) monthSet.add(pDate);
        }
        if (ticketIdsForMonths.length > 0) {
          const { data: tDates } = await supabaseAdmin
            .from('palet_tickets')
            .select('date')
            .in('id', ticketIdsForMonths);
          for (const td of (tDates || []) as Array<{ date?: string }>) {
            const m = String(td.date || '').slice(0, 7);
            if (/^\d{4}-\d{2}$/.test(m)) monthSet.add(m);
          }
        }
        if (monthSet.size === 0) monthSet.add(getPanamaCurrentMonthKey());

        await syncMonthlyTabs(
          supabaseAdmin,
          adapter,
          config.spreadsheet_id,
          cachedMeta,
          Array.from(monthSet),
          false
        );
        const itemIds = items.map((i) => i.id);
        await supabaseAdmin
          .from('palet_sheets_sync_queue')
          .update({
            status: 'synced',
            locked_at: null,
            synced_at: new Date().toISOString(),
            last_error: null,
          })
          .in('id', itemIds);
        syncedCount = items.length;
      } catch (batchErr: unknown) {
        failedCount = items.length;
        const errMessage = batchErr instanceof Error ? batchErr.message : String(batchErr);
        for (const item of items) {
          const nextAttempts = (item.attempts || 0) + 1;
          const backoffMinutes = Math.min(60, Math.pow(2, nextAttempts));
          await supabaseAdmin
            .from('palet_sheets_sync_queue')
            .update({
              status: 'failed',
              locked_at: null,
              attempts: nextAttempts,
              next_retry_at: new Date(Date.now() + backoffMinutes * 60000).toISOString(),
              last_error: errMessage,
            })
            .eq('id', item.id);
        }
      } finally {
        for (const dId of lockedDrawIds) {
          await supabaseAdmin.rpc('release_palet_draw_lock', { p_draw_id: dId });
        }
      }
    }

    await supabaseAdmin.from('palet_sheets_config').update({
      connection_status: failedCount > 0 ? 'error' : 'connected',
      last_sync_at: syncedCount > 0 ? new Date().toISOString() : config.last_sync_at,
      last_error: failedCount > 0 ? 'Algunos registros fallaron y serán reintentados automáticamente.' : null,
    }).eq('id', 1);

    return new Response(
      JSON.stringify({ success: true, syncedCount, failedCount }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: unknown) {
    const errMessage = err instanceof Error ? err.message : String(err);
    return new Response(
      JSON.stringify({ success: false, error: errMessage }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
