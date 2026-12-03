// Supabase Edge Function: palet-sheets-sync
// Sincroniza de forma segura (credenciales solo en servidor) las ventas, anulaciones y sorteos PALETS
// hacia el documento único "CONTROL GENERAL DE PALETS" en Google Sheets API v4.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-palet-sync-secret',
};

const YELLOW_BG = { red: 0.996, green: 0.941, blue: 0.541 };
const WHITE_BG = { red: 1, green: 1, blue: 1 };
const HEADER_BG = { red: 0.09, green: 0.137, blue: 0.239 };

const LEDGER_HEADERS = [
  'ID Registro',
  'Fecha',
  'Hora',
  'Cliente',
  'Combinación',
  'Veces Vendida Acum.',
  'Cantidad',
  'Precio Unitario',
  'Importe Total',
  'Operador',
  'Estado',
];

interface SheetMetaItem {
  sheetId: number;
  title: string;
  rowCount: number;
}

interface FormatUpdateItem {
  rowIndex: number;
  colIndex: number;
  format: {
    backgroundColor?: { red: number; green: number; blue: number };
    bold?: boolean;
  };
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
    async getSpreadsheetMeta(spreadsheetId: string): Promise<{ title: string; sheets: SheetMetaItem[] }> {
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}?fields=properties.title,sheets.properties`, { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Error leyendo documento Google Sheets.');
      return {
        title: data.properties?.title || 'CONTROL GENERAL DE PALETS',
        sheets: (data.sheets || []).map((s: { properties: { sheetId: number; title: string; gridProperties?: { rowCount?: number } } }) => ({
          sheetId: s.properties.sheetId,
          title: s.properties.title,
          rowCount: Number(s.properties.gridProperties?.rowCount || 1000),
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
    async addTab(spreadsheetId: string, rawTitle: string): Promise<SheetMetaItem> {
      const title = sanitizeTabName(rawTitle);
      const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}:batchUpdate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          requests: [{
            addSheet: {
              properties: {
                title,
                gridProperties: { rowCount: 2000, columnCount: 20 },
              },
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
      };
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
    async formatCells(spreadsheetId: string, sheetId: number, updates: FormatUpdateItem[]) {
      if (updates.length === 0) return;
      const chunkSize = 2500;
      for (let i = 0; i < updates.length; i += chunkSize) {
        const chunk = updates.slice(i, i + chunkSize);
        const requests = chunk.map((u) => {
          const userEnteredFormat: Record<string, unknown> = {};
          const fields: string[] = [];
          if (u.format.backgroundColor) {
            userEnteredFormat.backgroundColor = u.format.backgroundColor;
            fields.push('userEnteredFormat.backgroundColor');
          }
          if (u.format.bold !== undefined) {
            const isHeader = u.format.backgroundColor === HEADER_BG;
            userEnteredFormat.textFormat = {
              bold: u.format.bold,
              foregroundColor: isHeader ? { red: 1, green: 1, blue: 1 } : { red: 0.06, green: 0.09, blue: 0.16 },
            };
            fields.push('userEnteredFormat.textFormat');
          }
          return {
            repeatCell: {
              range: {
                sheetId,
                startRowIndex: u.rowIndex,
                endRowIndex: u.rowIndex + 1,
                startColumnIndex: u.colIndex,
                endColumnIndex: u.colIndex + 1,
              },
              cell: { userEnteredFormat },
              fields: fields.join(','),
            },
          };
        });
        const res = await fetchGoogleWithRetry(`${baseUrl}/${spreadsheetId}:batchUpdate`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ requests }),
        });
        if (!res.ok) {
          const data = await res.json();
          throw new Error(data.error?.message || 'Error formateando celdas.');
        }
      }
    },
  };
}

type SheetsAdapter = ReturnType<typeof createGoogleSheetsAdapter>;

async function ensureTab(adapter: SheetsAdapter, spreadsheetId: string, rawTabName: string): Promise<SheetMetaItem> {
  const cleanTitle = sanitizeTabName(rawTabName);
  const meta = await adapter.getSpreadsheetMeta(spreadsheetId);
  const existing = meta.sheets.find((s) => s.title.trim().toLowerCase() === cleanTitle.trim().toLowerCase());
  if (existing) {
    const firstRow = await adapter.readRange(spreadsheetId, `'${existing.title}'!A1:K1`);
    if (!firstRow || firstRow.length === 0 || !firstRow[0] || firstRow[0].length === 0) {
      await adapter.writeRange(spreadsheetId, `'${existing.title}'!A1:K1`, [LEDGER_HEADERS]);
    }
    return existing;
  }
  const created = await adapter.addTab(spreadsheetId, cleanTitle);
  await adapter.writeRange(spreadsheetId, `'${created.title}'!A1:K1`, [LEDGER_HEADERS]);
  await adapter.formatCells(
    spreadsheetId,
    created.sheetId,
    LEDGER_HEADERS.map((_, colIndex) => ({
      rowIndex: 0,
      colIndex,
      format: { backgroundColor: HEADER_BG, bold: true },
    }))
  );
  return created;
}

async function fetchAllDrawTickets(supabaseAdmin: SupabaseClient, drawId: string): Promise<PaletTicketRow[]> {
  const allTickets: PaletTicketRow[] = [];
  let from = 0;
  const pageSize = 1000;

  while (true) {
    const { data, error } = await supabaseAdmin
      .from('palet_tickets')
      .select('id, ticket_number, vendor_id, client_name, client_identifier, date, created_at, status, is_simulation, palet_plays(id, numbers, num1, num2, quantity, amount)')
      .eq('draw_id', drawId)
      .eq('is_simulation', false)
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

async function syncTabFromDatabase(
  supabaseAdmin: SupabaseClient,
  adapter: SheetsAdapter,
  spreadsheetId: string,
  drawId: string,
  tabName: string
) {
  const tab = await ensureTab(adapter, spreadsheetId, tabName);
  const tickets = await fetchAllDrawTickets(supabaseAdmin, drawId);

  const rows: Array<{ combo: string; isCancelled: boolean; values: (string | number)[] }> = [];
  const validComboMap = new Map<string, { times: number; qty: number; usd: number; clients: Set<string> }>();
  const runningTimes = new Map<string, number>();

  for (const t of tickets) {
    const timeStr = formatPanamaTime(t.created_at);
    const dateStr = String(t.date || '').slice(0, 10);
    const clientName = (t.client_name || '').trim()
      ? t.client_name!.trim()
      : t.client_identifier
      ? `No registrado (${t.client_identifier})`
      : t.ticket_number
      ? `No registrado (#${t.ticket_number})`
      : `No registrado (${String(t.id).split('-')[0].toUpperCase()})`;
    const isCancelled = t.status === 'cancelled';

    for (const p of t.palet_plays || []) {
      const qty = Math.max(1, Math.floor(Number(p.quantity) || Number(p.amount) || 1));
      const unitPrice = 1.0;
      const totalAmt = Number((qty * unitPrice).toFixed(2));
      const combo = p.numbers || `${String(p.num1).padStart(2, '0')}-${String(p.num2).padStart(2, '0')}`;
      const recordId = `${t.id}:${p.id}`;

      let accum = 0;
      if (!isCancelled) {
        accum = (runningTimes.get(combo) || 0) + 1;
        runningTimes.set(combo, accum);
        const agg = validComboMap.get(combo) || { times: 0, qty: 0, usd: 0, clients: new Set<string>() };
        agg.times += 1;
        agg.qty += qty;
        agg.usd += totalAmt;
        agg.clients.add(clientName);
        validComboMap.set(combo, agg);
      }

      rows.push({
        combo,
        isCancelled,
        values: [
          recordId,
          dateStr,
          timeStr,
          clientName,
          combo,
          isCancelled ? 0 : accum,
          qty,
          unitPrice,
          totalAmt,
          t.vendor_id || 'Desconocido',
          isCancelled ? 'ANULADA' : 'VALIDA',
        ],
      });
    }
  }

  const summaryEntries = Array.from(validComboMap.entries())
    .map(([combo, agg]) => ({
      combo,
      times: agg.times,
      qty: agg.qty,
      usd: Number(agg.usd.toFixed(2)),
      clients: Array.from(agg.clients).join(', '),
    }))
    .sort((a, b) => (b.times !== a.times ? b.times - a.times : b.qty - a.qty));

  const totalSales = summaryEntries.reduce((s, e) => s + e.times, 0);
  const totalUsd = summaryEntries.reduce((s, e) => s + e.usd, 0);

  const summaryBlock: (string | number)[][] = [
    ['RESUMEN DEL SORTEO', tab.title, '', '', '', ''],
    ['Total de ventas del sorteo', totalSales, '', '', '', ''],
    ['Combinaciones diferentes vendidas', summaryEntries.length, '', '', '', ''],
    ['Total recaudado', totalUsd, '', '', '', ''],
    ['Última actualización (Panamá)', formatPanamaDateTime(new Date()), '', '', '', ''],
    ['', '', '', '', '', ''],
    ['Combinación Más Vendida', 'Veces Vendida', 'Cantidad Total', 'Total Recaudado', 'Clientes', 'Resaltado'],
    ...summaryEntries.map((e) => [
      e.combo,
      e.times,
      e.qty,
      e.usd,
      e.clients,
      e.times >= 2 ? '2+ VENTAS' : '',
    ]),
  ];

  // Ampliar capacidad dinámica si supera las filas actuales (evita límite 1,000 o 10,000)
  const requiredRows = Math.max(rows.length + 2, summaryBlock.length + 2);
  await adapter.ensureSheetRowCapacity(spreadsheetId, tab.sheetId, tab.rowCount, requiredRows);

  // Limpiar rangos completos dinámicos (sin truncar después de 10,000 filas)
  const clearEndRow = Math.max(tab.rowCount, requiredRows);
  await adapter.clearRange(spreadsheetId, `'${tab.title}'!A2:K${clearEndRow}`);
  await adapter.clearRange(spreadsheetId, `'${tab.title}'!M1:R${clearEndRow}`);

  // Escribir en bloques seguros si supera miles de registros
  const writeChunkSize = 3000;
  for (let i = 0; i < rows.length; i += writeChunkSize) {
    const slice = rows.slice(i, i + writeChunkSize);
    const startRow = 2 + i;
    const endRow = startRow + slice.length - 1;
    await adapter.writeRange(
      spreadsheetId,
      `'${tab.title}'!A${startRow}:K${endRow}`,
      slice.map((r) => r.values)
    );
  }

  for (let i = 0; i < summaryBlock.length; i += writeChunkSize) {
    const slice = summaryBlock.slice(i, i + writeChunkSize);
    const startRow = 1 + i;
    const endRow = startRow + slice.length - 1;
    await adapter.writeRange(spreadsheetId, `'${tab.title}'!M${startRow}:R${endRow}`, slice);
  }

  const formatUpdates: FormatUpdateItem[] = [];
  rows.forEach((r, idx) => {
    const agg = validComboMap.get(r.combo);
    const isYellow = !r.isCancelled && Boolean(agg && agg.times >= 2);
    formatUpdates.push({
      rowIndex: idx + 1,
      colIndex: 4,
      format: { backgroundColor: isYellow ? YELLOW_BG : WHITE_BG, bold: isYellow },
    });
  });

  summaryEntries.forEach((e, idx) => {
    formatUpdates.push({
      rowIndex: 7 + idx,
      colIndex: 12,
      format: { backgroundColor: e.times >= 2 ? YELLOW_BG : WHITE_BG, bold: e.times >= 2 },
    });
  });

  await adapter.formatCells(spreadsheetId, tab.sheetId, formatUpdates);
  await supabaseAdmin
    .from('palet_draws')
    .update({ sheet_tab_id: tab.sheetId, sheet_tab_name: tab.title })
    .eq('draw_id', drawId);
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
      const spreadsheetId = String(body.spreadsheetId || '').trim();

      const { data: existingSecret } = await supabaseAdmin
        .schema('private')
        .from('palet_sheets_secrets')
        .select('credentials_json, oauth_refresh_token')
        .eq('id', 1)
        .maybeSingle();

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

      await supabaseAdmin.schema('private').from('palet_sheets_secrets').upsert({
        id: 1,
        auth_mode: authMode,
        credentials_json: parsedCreds,
        oauth_refresh_token: resolvedRefreshToken,
        updated_at: new Date().toISOString(),
        updated_by: actor.username,
      });

      const { accessToken, accountEmail: resolvedEmail } = await getGoogleAccessToken({
        auth_mode: authMode,
        credentials_json: parsedCreds,
        oauth_refresh_token: resolvedRefreshToken,
      });
      const adapter = createGoogleSheetsAdapter(accessToken);

      let finalSpreadsheetId = spreadsheetId;
      let finalUrl = finalSpreadsheetId ? `https://docs.google.com/spreadsheets/d/${finalSpreadsheetId}` : '';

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

    const [{ data: config }, { data: secrets }] = await Promise.all([
      supabaseAdmin.from('palet_sheets_config').select('*').eq('id', 1).maybeSingle(),
      supabaseAdmin.schema('private').from('palet_sheets_secrets').select('*').eq('id', 1).maybeSingle(),
    ]);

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

    if (action === 'full_resync') {
      const { data: draws } = await supabaseAdmin.from('palet_draws').select('*');
      const targetDraws = body.drawId
        ? (draws || []).filter((d: { draw_id: string }) => d.draw_id === body.drawId)
        : (draws || []).filter((d: { is_enabled: boolean }) => d.is_enabled);

      let syncedDraws = 0;
      for (const d of targetDraws) {
        const { data: locked } = await supabaseAdmin.rpc('acquire_palet_draw_lock', {
          p_draw_id: d.draw_id,
          p_lock_seconds: 120,
        });
        if (!locked) continue;

        try {
          await syncTabFromDatabase(supabaseAdmin, adapter, config.spreadsheet_id, d.draw_id, d.sheet_tab_name);
          syncedDraws++;
        } finally {
          await supabaseAdmin.rpc('release_palet_draw_lock', { p_draw_id: d.draw_id });
        }
      }

      await supabaseAdmin.from('palet_sheets_config').update({
        connection_status: 'connected',
        last_sync_at: new Date().toISOString(),
        last_error: null,
      }).eq('id', 1);

      return new Response(JSON.stringify({ success: true, syncedDraws }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Adquisición atómica de lote bloqueado por sorteo (FOR UPDATE SKIP LOCKED en BD)
    const { data: claimedItems, error: claimErr } = await supabaseAdmin.rpc('claim_palet_sync_batch', {
      p_limit: 25,
    });
    if (claimErr) throw claimErr;

    const items = (claimedItems || []) as Array<{
      id: string;
      draw_id: string | null;
      attempts: number;
      payload?: { sheet_tab_name?: string };
    }>;

    const syncedDrawsMap = new Map<string, boolean>();
    const failedDrawsMap = new Map<string, string>();
    const lockedDrawIds = new Set<string>();
    let syncedCount = 0;
    let failedCount = 0;

    try {
      for (const item of items) {
        if (item.draw_id) lockedDrawIds.add(item.draw_id);
        try {
          if (item.draw_id && failedDrawsMap.has(item.draw_id)) {
            throw new Error(failedDrawsMap.get(item.draw_id)!);
          }
          if (item.draw_id && !syncedDrawsMap.has(item.draw_id)) {
            const { data: drawCfg } = await supabaseAdmin
              .from('palet_draws')
              .select('sheet_tab_name')
              .eq('draw_id', item.draw_id)
              .maybeSingle();

            const tabName = drawCfg?.sheet_tab_name || item.payload?.sheet_tab_name || item.draw_id;
            try {
              await syncTabFromDatabase(supabaseAdmin, adapter, config.spreadsheet_id, item.draw_id, tabName);
              syncedDrawsMap.set(item.draw_id, true);
            } catch (drawErr: unknown) {
              const drawErrMsg = drawErr instanceof Error ? drawErr.message : String(drawErr);
              failedDrawsMap.set(item.draw_id, drawErrMsg);
              throw drawErr;
            }
          }

          await supabaseAdmin.from('palet_sheets_sync_queue').update({
            status: 'synced',
            locked_at: null,
            synced_at: new Date().toISOString(),
            last_error: null,
          }).eq('id', item.id);
          syncedCount++;
        } catch (itemErr: unknown) {
          failedCount++;
          const nextAttempts = (item.attempts || 0) + 1;
          const backoffMinutes = Math.min(60, Math.pow(2, nextAttempts));
          const errMessage = itemErr instanceof Error ? itemErr.message : String(itemErr);
          await supabaseAdmin.from('palet_sheets_sync_queue').update({
            status: 'failed',
            locked_at: null,
            attempts: nextAttempts,
            next_retry_at: new Date(Date.now() + backoffMinutes * 60000).toISOString(),
            last_error: errMessage,
          }).eq('id', item.id);
        }
      }
    } finally {
      for (const dId of lockedDrawIds) {
        await supabaseAdmin.rpc('release_palet_draw_lock', { p_draw_id: dId });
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
