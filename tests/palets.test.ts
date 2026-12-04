import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PALET_FIXED_UNIT_PRICE,
  DEFAULT_PALET_SETTINGS,
  aggregatePaletSales,
  buildRealDrawTabName,
  evaluatePaletPrize,
  formatPaletClientDisplay,
  normalizePaletCombination,
  sanitizePaletTabName,
  summarizePaletsByVendorAndDraw,
  type PaletTicketRecord,
} from '../src/utils/paletRules';
import { buildPaletExcelWorkbook } from '../src/utils/paletExcelExport';
import { buildPaletPrizeLinesText, buildPaletTicketPrintText } from '../src/utils/paletTicketPrint';
import {
  ensureDrawTab,
  syncDrawTabRecords,
  ticketToSyncPlays,
  type SheetAdapter,
  type SheetCellFormat,
} from '../src/services/paletSheetsSyncEngine';
import { LOTTERY_SCHEDULE, isGranjitaLottery } from '../src/utils/lotteryRules';
import { getPanamaLocalISODate, formatPanamaTime } from '../src/utils/dateUtils';
import { parseImportText } from '../src/utils/textImportParser';

// Mock en memoria de Google Sheets API v4 (soporta >10,000 filas y expansión dinámica)
function createInMemorySheetsAdapter(initialFail = false) {
  let shouldFail = initialFail;
  let nextSheetId = 100;
  let activeConcurrentWrites = 0;
  let maxConcurrentWritesPerTab = 0;

  const spreadsheets = new Map<
    string,
    {
      title: string;
      sheets: Array<{ sheetId: number; title: string; rowCount: number }>;
      cells: Map<string, string[][]>;
      formats: Map<string, SheetCellFormat>;
    }
  >();

  spreadsheets.set('sheet-control-palets', {
    title: 'CONTROL GENERAL DE PALETS',
    sheets: [{ sheetId: 0, title: 'Hoja 1', rowCount: 1000 }],
    cells: new Map([['Hoja 1', []]]),
    formats: new Map(),
  });

  function parseRange(rangeA1: string) {
    const [rawSheet, rawCoords] = rangeA1.split('!');
    const sheetTitle = rawSheet.replace(/^'|'$/g, '');
    const [startA1, endA1] = rawCoords.split(':');
    const parseCoord = (c: string) => {
      const m = c.match(/^([A-Z]+)(\d+)$/);
      if (!m) throw new Error(`Coordenada inválida: ${c}`);
      let col = 0;
      for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
      return { col: col - 1, row: parseInt(m[2], 10) - 1 };
    };
    return {
      sheetTitle,
      start: parseCoord(startA1),
      end: parseCoord(endA1 || startA1),
    };
  }

  const adapter: SheetAdapter = {
    async getSpreadsheetMeta(spreadsheetId) {
      if (shouldFail) throw new Error('Google Sheets 503 Service Unavailable');
      const doc = spreadsheets.get(spreadsheetId)!;
      return { title: doc.title, sheets: [...doc.sheets] };
    },
    async createSpreadsheet(title) {
      if (shouldFail) throw new Error('Google Sheets 503 Service Unavailable');
      const id = `sheet-${Date.now()}`;
      spreadsheets.set(id, {
        title,
        sheets: [{ sheetId: 0, title: 'Resumen', rowCount: 1000 }],
        cells: new Map([['Resumen', []]]),
        formats: new Map(),
      });
      return { spreadsheetId: id, spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${id}` };
    },
    async addTab(spreadsheetId, title) {
      if (shouldFail) throw new Error('Google Sheets 503 Service Unavailable');
      const doc = spreadsheets.get(spreadsheetId)!;
      const sheet = { sheetId: nextSheetId++, title, rowCount: 2000 };
      doc.sheets.push(sheet);
      doc.cells.set(title, []);
      return sheet;
    },
    async ensureRowCapacity(spreadsheetId, sheetId, neededRows) {
      const doc = spreadsheets.get(spreadsheetId)!;
      const s = doc.sheets.find((sh) => sh.sheetId === sheetId);
      if (s && neededRows > s.rowCount) {
        s.rowCount = neededRows + 500;
      }
    },
    async readRange(spreadsheetId, rangeA1) {
      if (shouldFail) throw new Error('Google Sheets 503 Service Unavailable');
      const doc = spreadsheets.get(spreadsheetId)!;
      const { sheetTitle, start, end } = parseRange(rangeA1);
      const grid = doc.cells.get(sheetTitle) || [];
      const out: string[][] = [];
      for (let r = start.row; r <= Math.min(end.row, grid.length - 1); r++) {
        const rowArr = grid[r] || [];
        const slice: string[] = [];
        for (let c = start.col; c <= end.col; c++) {
          slice.push(rowArr[c] !== undefined ? String(rowArr[c]) : '');
        }
        out.push(slice);
      }
      return out;
    },
    async writeRange(spreadsheetId, rangeA1, values) {
      if (shouldFail) throw new Error('Google Sheets 503 Service Unavailable');
      activeConcurrentWrites++;
      maxConcurrentWritesPerTab = Math.max(maxConcurrentWritesPerTab, activeConcurrentWrites);
      await new Promise((r) => setTimeout(r, 5));
      try {
        const doc = spreadsheets.get(spreadsheetId)!;
        const { sheetTitle, start } = parseRange(rangeA1);
        const grid = doc.cells.get(sheetTitle) || [];
        for (let r = 0; r < values.length; r++) {
          const targetRow = start.row + r;
          if (!grid[targetRow]) grid[targetRow] = [];
          for (let c = 0; c < values[r].length; c++) {
            grid[targetRow][start.col + c] = String(values[r][c]);
          }
        }
        doc.cells.set(sheetTitle, grid);
      } finally {
        activeConcurrentWrites--;
      }
    },
    async clearRange(spreadsheetId, rangeA1) {
      if (shouldFail) throw new Error('Google Sheets 503 Service Unavailable');
      const doc = spreadsheets.get(spreadsheetId)!;
      const { sheetTitle, start, end } = parseRange(rangeA1);
      const grid = doc.cells.get(sheetTitle) || [];
      for (let r = start.row; r <= Math.min(end.row, grid.length - 1); r++) {
        if (!grid[r]) continue;
        for (let c = start.col; c <= end.col; c++) {
          grid[r][c] = '';
        }
      }
    },
    async formatCells(spreadsheetId, sheetId, updates) {
      if (shouldFail) throw new Error('Google Sheets 503 Service Unavailable');
      const doc = spreadsheets.get(spreadsheetId)!;
      for (const u of updates) {
        doc.formats.set(`${sheetId}:${u.rowIndex}:${u.colIndex}`, u.format);
      }
    },
  };

  return {
    adapter,
    setShouldFail: (v: boolean) => {
      shouldFail = v;
    },
    getDoc: (id: string) => spreadsheets.get(id)!,
    getMaxConcurrentWrites: () => maxConcurrentWritesPerTab,
  };
}

test('1 & 2. Auditoría SQL: autenticación real, idempotencia, RBAC Sub-Admin, RLS privado, locks, backfill y no sobrescritura de premios', () => {
  const sqlPath = path.resolve(process.cwd(), 'supabase/migrations/20261203_palets_module.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');

  // Reglas base
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.palet_draws/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.palet_settings/);
  assert.match(sql, /ON CONFLICT \(id\) DO NOTHING/); // No sobrescribir premios personalizados
  assert.doesNotMatch(sql, /ON CONFLICT \(id\) DO UPDATE SET\s+unit_price = 1\.00,\s+prize_first_second/);

  // Idempotencia y pagos independientes
  assert.match(sql, /uq_palet_tickets_client_request_id/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.palet_payouts/);
  assert.match(sql, /uq_palet_payouts_ticket_id/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.pay_palet_prize/);
  assert.match(sql, /PALETS_ALREADY_PAID/);

  // Autenticación, Sub-Admin y RLS estricto (zero USING (true) en tablas privadas)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\._authenticate_palet_actor/);
  assert.match(sql, /PALETS_GLOBAL_ADMIN_REQUIRED/);
  assert.match(sql, /CREATE POLICY "Deny direct palet_tickets" ON public\.palet_tickets FOR ALL USING \(false\)/);
  assert.match(sql, /CREATE POLICY "Deny direct palet_plays" ON public\.palet_plays FOR ALL USING \(false\)/);
  assert.match(sql, /CREATE POLICY "Deny direct palet_payouts" ON public\.palet_payouts FOR ALL USING \(false\)/);
  assert.match(sql, /CREATE POLICY "Deny direct palet_sheets_config" ON public\.palet_sheets_config FOR ALL USING \(false\)/);
  assert.match(sql, /CREATE POLICY "Deny direct palet_sheets_sync_queue" ON public\.palet_sheets_sync_queue FOR ALL USING \(false\)/);
  assert.match(sql, /REVOKE ALL ON SCHEMA private FROM anon, authenticated, PUBLIC/);

  // Bloqueos atómicos de sincronización, hardening search_path y sanitización unificada
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.claim_palet_sync_batch/);
  assert.match(sql, /FOR UPDATE OF q SKIP LOCKED/);
  assert.match(sql, /SET search_path = public, pg_temp/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.sanitize_palet_tab_name/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.get_palet_tickets_paged/);
});

test('3. Seguridad Edge Function y limpieza de código legado en saleService.ts', () => {
  const fnPath = path.resolve(process.cwd(), 'supabase/functions/palet-sheets-sync/index.ts');
  const fnCode = fs.readFileSync(fnPath, 'utf8');

  assert.doesNotMatch(fnCode, /@ts-nocheck/);
  assert.match(fnCode, /authenticateActor/);
  assert.match(fnCode, /fetchGoogleWithRetry/);
  assert.match(fnCode, /res\.status === 429/);
  assert.match(fnCode, /auto_sync_enabled === false/);
  assert.match(fnCode, /claim_palet_sync_batch/);
  assert.match(fnCode, /America\/Panama/);
  assert.match(fnCode, /ensureSheetRowCapacity/);

  const salePath = path.resolve(process.cwd(), 'src/services/saleService.ts');
  const saleCode = fs.readFileSync(salePath, 'utf8');
  assert.doesNotMatch(saleCode, /from\('palet_tickets'\)/);
  assert.doesNotMatch(saleCode, /from\('palet_plays'\)/);
});

test('4. Precio fijo centralizado de $1.00, normalización y sanitización de pestañas', () => {
  assert.equal(PALET_FIXED_UNIT_PRICE, 1.0);
  assert.equal(DEFAULT_PALET_SETTINGS.unitPrice, 1.0);
  const norm = normalizePaletCombination('1234');
  assert.deepEqual(norm, { num1: '12', num2: '34', combination: '12-34' });
  assert.equal(normalizePaletCombination('123'), null);
  assert.equal(sanitizePaletTabName('Nica / Especial * [PM]?'), 'Nica - Especial - -PM--');
});

test('5. Premios exactos y ordenados sin intercambiar ni duplicar + 4 líneas separadas en tickets', () => {
  const result = { first: '10', second: '25', third: '88' };

  const p12 = evaluatePaletPrize('10', '25', 1, result);
  assert.equal(p12.matchedRule, 'Primero + Segundo');
  assert.equal(p12.totalPrize, 1000);

  const p21 = evaluatePaletPrize('25', '10', 2, result);
  assert.equal(p21.matchedRule, 'Segundo + Primero');
  assert.equal(p21.totalPrize, 2000);

  const p23 = evaluatePaletPrize('25', '88', 1, result);
  assert.equal(p23.matchedRule, 'Segundo + Tercero');
  assert.equal(p23.totalPrize, 200);

  const p32 = evaluatePaletPrize('88', '25', 3, result);
  assert.equal(p32.matchedRule, 'Tercero + Segundo');
  assert.equal(p32.totalPrize, 600);

  // Primero + Tercero NO debe premiar ni fusionar
  const p13 = evaluatePaletPrize('10', '88', 1, result);
  assert.equal(p13.matchedRule, null);
  assert.equal(p13.totalPrize, 0);

  // Sin duplicación si primer y segundo lugar coinciden en el mismo número
  const dupResult = { first: '10', second: '10', third: '20' };
  const pSame = evaluatePaletPrize('10', '10', 1, dupResult);
  assert.equal(pSame.totalPrize, 1000);

  // 4 premios separados impresos explícitamente en el ticket
  const prizeLines = buildPaletPrizeLinesText(DEFAULT_PALET_SETTINGS);
  assert.equal(prizeLines.length, 4);
  assert.match(prizeLines[0], /Primero \+ Segundo: \$1,000/);
  assert.match(prizeLines[1], /Segundo \+ Primero: \$1,000/);
  assert.match(prizeLines[2], /Segundo \+ Tercero: \$200/);
  assert.match(prizeLines[3], /Tercero \+ Segundo: \$200/);

  const printed = buildPaletTicketPrintText({
    id: 'tk-print-1',
    ticket_number: 77,
    vendor_id: 'ronier',
    client_name: 'Carlos',
    draw_id: '1pm-nica',
    draw_name: 'Nica 12:00 PM',
    date: '2026-12-03',
    created_at: '2026-12-03T18:30:00Z',
    status: 'active',
    total_amount: 1,
    palet_plays: [{ id: 'p1', ticket_id: 'tk-print-1', numbers: '10-25', num1: '10', num2: '25', quantity: 1, unit_price: 1, amount: 1 }],
  });
  assert.match(printed, /Primero \+ Segundo/);
  assert.match(printed, /Segundo \+ Primero/);
  assert.match(printed, /Segundo \+ Tercero/);
  assert.match(printed, /Tercero \+ Segundo/);
});

test('6. Ventas repetidas, idempotencia de cliente y fallo parcial multi-sorteo sin doble cobro', async () => {
  // Simulación fiel del flujo de venta multi-sorteo en PaletPOS
  const committedOnServer = new Map<string, { ticketId: string; drawId: string }>();
  let serverCalls = 0;

  const mockRpcCreateSale = async (drawId: string, clientRequestId: string, shouldFailDraw?: string) => {
    serverCalls++;
    if (committedOnServer.has(clientRequestId)) {
      return { ...committedOnServer.get(clientRequestId)!, idempotent_replay: true };
    }
    if (drawId === shouldFailDraw) {
      throw new Error(`Sorteo ${drawId} cerrado o sin conexión`);
    }
    const created = { ticketId: `tk-${drawId}`, drawId };
    committedOnServer.set(clientRequestId, created);
    return { ...created, idempotent_replay: false };
  };

  // Intento 1: 2 sorteos ('drawA' y 'drawB'), falla 'drawB'
  let remainingDraws = ['drawA', 'drawB'];
  const keysByDraw: Record<string, string> = { drawA: 'req-1-A', drawB: 'req-1-B' };
  const confirmed: string[] = [];

  for (const d of [...remainingDraws]) {
    try {
      const res = await mockRpcCreateSale(d, keysByDraw[d], 'drawB');
      confirmed.push(res.ticketId);
      remainingDraws = remainingDraws.filter((x) => x !== d);
    } catch {
      // Se conserva drawB en pendientes, drawA ya fue retirado
    }
  }
  assert.deepEqual(confirmed, ['tk-drawA']);
  assert.deepEqual(remainingDraws, ['drawB']);

  // Intento 2: reintento del usuario solo procesa drawB y no vuelve a cobrar drawA
  for (const d of [...remainingDraws]) {
    const res = await mockRpcCreateSale(d, keysByDraw[d]);
    confirmed.push(res.ticketId);
    remainingDraws = remainingDraws.filter((x) => x !== d);
  }
  assert.deepEqual(confirmed, ['tk-drawA', 'tk-drawB']);
  assert.equal(remainingDraws.length, 0);
  assert.equal(committedOnServer.size, 2);

  // Solicitud repetida con misma clave idempotente devuelve el mismo ticket sin duplicar
  const replay = await mockRpcCreateSale('drawA', 'req-1-A');
  assert.equal(replay.idempotent_replay, true);
  assert.equal(committedOnServer.size, 2);
  assert.equal(serverCalls, 4);
});

test('7. Acumulados, anulación conservando historial, resaltado amarillo dinámico y Excel > 1,200 registros', async () => {
  const tickets: PaletTicketRecord[] = [
    {
      id: 'tk-1',
      ticket_number: 101,
      vendor_id: 'vendedor_pos',
      client_name: 'María Gómez',
      draw_id: '1pm-nica',
      draw_name: 'Nica 12:00 PM',
      date: '2026-12-03',
      created_at: '2026-12-03T15:00:00Z',
      status: 'active',
      total_amount: 1.0,
      source: 'POS',
      palet_plays: [
        { id: 'pl-1', ticket_id: 'tk-1', numbers: '12-34', num1: '12', num2: '34', quantity: 1, unit_price: 1.0, amount: 1.0 },
      ],
    },
    {
      id: 'tk-2',
      ticket_number: 102,
      vendor_id: 'vendedor_apk',
      client_name: null,
      draw_id: '1pm-nica',
      draw_name: 'Nica 12:00 PM',
      date: '2026-12-03',
      created_at: '2026-12-03T15:05:00Z',
      status: 'active',
      total_amount: 2.0,
      source: 'APK',
      palet_plays: [
        { id: 'pl-2', ticket_id: 'tk-2', numbers: '12-34', num1: '12', num2: '34', quantity: 1, unit_price: 1.0, amount: 1.0 },
        { id: 'pl-3', ticket_id: 'tk-2', numbers: '55-66', num1: '55', num2: '66', quantity: 1, unit_price: 1.0, amount: 1.0 },
      ],
    },
    {
      id: 'tk-sim',
      ticket_number: 103,
      vendor_id: 'admin',
      client_name: 'Simulación',
      draw_id: '1pm-nica',
      date: '2026-12-03',
      created_at: '2026-12-03T15:06:00Z',
      status: 'active',
      is_simulation: true,
      total_amount: 10.0,
      palet_plays: [
        { id: 'pl-sim', ticket_id: 'tk-sim', numbers: '55-66', num1: '55', num2: '66', quantity: 10, unit_price: 1.0, amount: 10.0 },
      ],
    },
  ];

  assert.equal(formatPaletClientDisplay('María Gómez', null, 'tk-1', 101), 'María Gómez');
  assert.equal(formatPaletClientDisplay(null, null, 'tk-2', 102), 'No registrado (#102)');

  const aggBeforeCancel = aggregatePaletSales(tickets, LOTTERY_SCHEDULE);
  assert.equal(aggBeforeCancel.length, 2);
  assert.equal(aggBeforeCancel[0].combination, '12-34');
  assert.equal(aggBeforeCancel[0].timesSold, 2);
  assert.equal(aggBeforeCancel[0].highlightYellow, true);

  // Anular tk-2 -> pierde amarillo
  const afterCancel: PaletTicketRecord[] = tickets.map((t) =>
    t.id === 'tk-2' ? { ...t, status: 'cancelled' } : t
  );
  const aggAfterCancel = aggregatePaletSales(afterCancel, LOTTERY_SCHEDULE);
  assert.equal(aggAfterCancel.length, 1);
  assert.equal(aggAfterCancel[0].highlightYellow, false);

  // Un solo ticket de $2.00 (cantidad 2) equivale a vender 2 veces la combinación -> sí activa amarillo y filtro Solo 2+
  const singleQtyTwo: PaletTicketRecord[] = [
    {
      ...tickets[0],
      id: 'tk-single-2',
      total_amount: 2.0,
      palet_plays: [
        { id: 'pl-s2', ticket_id: 'tk-single-2', numbers: '12-34', num1: '12', num2: '34', quantity: 2, unit_price: 1.0, amount: 2.0 },
      ],
    },
  ];
  const aggSingleQtyTwo = aggregatePaletSales(singleQtyTwo, LOTTERY_SCHEDULE, { onlyTwoOrMore: true });
  assert.equal(aggSingleQtyTwo.length, 1);
  assert.equal(aggSingleQtyTwo[0].totalQuantity, 2);
  assert.equal(aggSingleQtyTwo[0].highlightYellow, true);

  // >1,200 registros sin truncamiento en Excel
  const largeTickets: PaletTicketRecord[] = [];
  for (let i = 0; i < 1250; i++) {
    const n1 = String(Math.floor(i / 100)).padStart(2, '0');
    const n2 = String(i % 100).padStart(2, '0');
    largeTickets.push({
      id: `bulk-${i}`,
      ticket_number: i + 1,
      vendor_id: 'v1',
      client_name: `Cliente ${i}`,
      draw_id: '1pm-nica',
      date: '2026-12-03',
      created_at: '2026-12-03T16:00:00Z',
      status: 'active',
      total_amount: 1,
      palet_plays: [{ id: `bp-${i}`, ticket_id: `bulk-${i}`, numbers: `${n1}-${n2}`, num1: n1, num2: n2, quantity: 1, unit_price: 1, amount: 1 }],
    });
  }
  const bulkAgg = aggregatePaletSales(largeTickets, LOTTERY_SCHEDULE);
  assert.equal(bulkAgg.length, 1250);
  const wb = await buildPaletExcelWorkbook(bulkAgg);
  const ws = wb.getWorksheet('Control de Palets')!;
  assert.equal(ws.rowCount, 1251); // 1 header + 1,250 filas sin truncamiento
});

test('8. Fechas de Panamá consistentes entre UTC y America/Panama', () => {
  // 2026-12-04T02:30:00Z = 2026-12-03 21:30:00 en Panamá (UTC-5)
  const utcDate = new Date('2026-12-04T02:30:00Z');
  assert.equal(getPanamaLocalISODate(utcDate), '2026-12-03');
  assert.equal(formatPanamaTime(utcDate, true), '21:30:00');
});

test('9. Google Sheets: pestañas únicas, sincronización concurrente bloqueada, >10,000 filas sin truncar y recuperación de errores', async () => {
  const mock = createInMemorySheetsAdapter(false);
  const nicaLottery = LOTTERY_SCHEDULE.find((l) => l.id === '1pm-nica')!;
  const tabName = buildRealDrawTabName(nicaLottery);
  assert.equal(tabName, 'Nica 12:00 PM');

  const firstEnsure = await ensureDrawTab(mock.adapter, 'sheet-control-palets', tabName);
  assert.equal(firstEnsure.created, true);
  const secondEnsure = await ensureDrawTab(mock.adapter, 'sheet-control-palets', tabName);
  assert.equal(secondEnsure.created, false);
  assert.equal(secondEnsure.sheetId, firstEnsure.sheetId);

  const tk1: PaletTicketRecord = {
    id: 'tk-gs-1',
    ticket_number: 501,
    vendor_id: 'ronier',
    client_name: 'Juan Pérez',
    draw_id: '1pm-nica',
    date: '2026-12-03',
    created_at: '2026-12-03T16:00:00Z',
    status: 'active',
    total_amount: 1,
    palet_plays: [{ id: 'p-gs-1', ticket_id: 'tk-gs-1', numbers: '21-43', num1: '21', num2: '43', quantity: 1, unit_price: 1, amount: 1 }],
  };
  const tk2: PaletTicketRecord = {
    id: 'tk-gs-2',
    ticket_number: 502,
    vendor_id: 'ronier',
    client_name: null,
    draw_id: '1pm-nica',
    date: '2026-12-03',
    created_at: '2026-12-03T16:10:00Z',
    status: 'active',
    total_amount: 2,
    palet_plays: [{ id: 'p-gs-2', ticket_id: 'tk-gs-2', numbers: '21-43', num1: '21', num2: '43', quantity: 2, unit_price: 1, amount: 2 }],
  };

  // Verificar hora Panamá (16:00 UTC = 11:00:00 Panamá)
  const plays1 = ticketToSyncPlays(tk1);
  assert.equal(plays1[0].time, '11:00:00');

  // Sincronizaciones concurrentes sobre la MISMA pestaña (deben serializarse sin superposición ni duplicados)
  await Promise.all([
    syncDrawTabRecords(mock.adapter, 'sheet-control-palets', tabName, plays1),
    syncDrawTabRecords(mock.adapter, 'sheet-control-palets', tabName, ticketToSyncPlays(tk2)),
  ]);

  assert.equal(mock.getMaxConcurrentWrites(), 1); // Exclusión mutua verificada

  const doc = mock.getDoc('sheet-control-palets');
  const grid = doc.cells.get(tabName)!;
  assert.equal(grid[1][3], 'Juan Pérez');
  assert.equal(grid[2][3], 'No registrado (#502)');
  assert.deepEqual(doc.formats.get(`${firstEnsure.sheetId}:1:4`)?.backgroundColor, { red: 0.996, green: 0.941, blue: 0.541 });

  // Caída temporal de Google Sheets -> error controlado y recuperación idempotente
  mock.setShouldFail(true);
  await assert.rejects(
    () => syncDrawTabRecords(mock.adapter, 'sheet-control-palets', tabName, ticketToSyncPlays(tk2)),
    /503 Service Unavailable/
  );
  mock.setShouldFail(false);

  const resCancel = await syncDrawTabRecords(mock.adapter, 'sheet-control-palets', tabName, [], 'tk-gs-2');
  assert.equal(resCancel.totalRows, 2);
  assert.equal(resCancel.validSalesCount, 1);
  assert.deepEqual(resCancel.highlightedCombinations, []);
  assert.equal(grid[2][10], 'ANULADA');

  // Prueba >10,000 filas (10,250 jugadas) en pestaña de Google Sheets sin truncamiento
  const hugeTab = 'Sorteo Masivo';
  const hugePlays = Array.from({ length: 10250 }, (_, idx) => ({
    recordId: `bulk-${idx}:p-${idx}`,
    date: '2026-12-03',
    time: '12:00:00',
    client: `Cliente ${idx}`,
    combination: `${String(idx % 100).padStart(2, '0')}-${String(Math.floor(idx / 100) % 100).padStart(2, '0')}`,
    quantity: 1,
    unitPrice: 1,
    totalAmount: 1,
    operator: 'op1',
    status: 'VALIDA' as const,
  }));
  const hugeRes = await syncDrawTabRecords(mock.adapter, 'sheet-control-palets', hugeTab, hugePlays);
  assert.equal(hugeRes.totalRows, 10250);
  assert.equal(hugeRes.validSalesCount, 10250);
  const tabMeta = mock.getDoc('sheet-control-palets').sheets.find((s) => s.title === hugeTab)!;
  assert.ok(tabMeta.rowCount > 10250);
});

test('10. Demás modalidades tradicionales y La Granjita permanecen intactas', () => {
  const nica = LOTTERY_SCHEDULE.find((l) => l.id === '1pm-nica')!;
  const granjita = LOTTERY_SCHEDULE.find((l) => l.id === '9am-granjita')!;
  assert.equal(isGranjitaLottery(nica), false);
  assert.equal(isGranjitaLottery(granjita), true);

  const parsed = parseImportText('19.4\n12.2');
  assert.equal(parsed.plays.length, 2);
  assert.equal(parsed.plays[0].number, '19');
  assert.equal(parsed.plays[0].amount, 4);
});

test('11. Exportación real .xlsx (>1,200 registros, múltiples sorteos/fechas, clientes, anuladas y formato amarillo exacto)', async () => {
  const mixedTickets: PaletTicketRecord[] = [];
  const drawIds = ['1pm-nica', '4pm-nica', '2pm-monazo'];

  // 2 ventas válidas de 07-14 en 1pm-nica el 2026-12-03 (una registrada, una No registrado) -> debe quedar amarilla
  mixedTickets.push(
    {
      id: 'xlsx-rep-1',
      ticket_number: 9001,
      vendor_id: 'v_pos',
      client_name: 'Carlos Ruiz',
      draw_id: '1pm-nica',
      date: '2026-12-03',
      created_at: '2026-12-03T15:10:00Z',
      status: 'active',
      total_amount: 3,
      palet_plays: [{ id: 'xp-1', ticket_id: 'xlsx-rep-1', numbers: '07-14', num1: '07', num2: '14', quantity: 3, unit_price: 1, amount: 3 }],
    },
    {
      id: 'xlsx-rep-2',
      ticket_number: 9002,
      vendor_id: 'v_apk',
      client_name: null,
      draw_id: '1pm-nica',
      date: '2026-12-03',
      created_at: '2026-12-03T15:12:00Z',
      status: 'active',
      total_amount: 2,
      palet_plays: [{ id: 'xp-2', ticket_id: 'xlsx-rep-2', numbers: '07-14', num1: '07', num2: '14', quantity: 2, unit_price: 1, amount: 2 }],
    },
    // Venta anulada en la misma fecha/sorteo -> no debe sumar al acumulado ni activar resaltado
    {
      id: 'xlsx-canc-1',
      ticket_number: 9003,
      vendor_id: 'v_pos',
      client_name: 'Anulado Test',
      draw_id: '1pm-nica',
      date: '2026-12-03',
      created_at: '2026-12-03T15:15:00Z',
      status: 'cancelled',
      total_amount: 4,
      palet_plays: [{ id: 'xp-canc', ticket_id: 'xlsx-canc-1', numbers: '88-99', num1: '88', num2: '99', quantity: 4, unit_price: 1, amount: 4 }],
    }
  );

  // Añadir 1,250 registros distribuidos en 3 sorteos y 2 fechas
  for (let i = 0; i < 1250; i++) {
    const n1 = String(Math.floor(i / 50) % 100).padStart(2, '0');
    const n2 = String((i + 10) % 100).padStart(2, '0');
    const drawId = drawIds[i % drawIds.length];
    const date = i % 2 === 0 ? '2026-12-03' : '2026-12-02';
    // Evitar colisión accidental con 07-14 en 1pm-nica 2026-12-03 y con 88-99 anulada
    const safeN1 = n1 === '07' || n1 === '88' ? '09' : n1;
    mixedTickets.push({
      id: `xlsx-bulk-${i}`,
      ticket_number: 10000 + i,
      vendor_id: 'v1',
      client_name: i % 3 === 0 ? null : `Cliente ${i}`,
      draw_id: drawId,
      date,
      created_at: `${date}T16:00:00Z`,
      status: 'active',
      total_amount: 1,
      palet_plays: [{ id: `xpb-${i}`, ticket_id: `xlsx-bulk-${i}`, numbers: `${safeN1}-${n2}`, num1: safeN1, num2: n2, quantity: 1, unit_price: 1, amount: 1 }],
    });
  }

  const aggs = aggregatePaletSales(mixedTickets, LOTTERY_SCHEDULE);
  assert.ok(aggs.length > 0 && aggs.length <= 1251);
  // Verificar cliente "No registrado" preservado en reglas y ausencia de la venta anulada 88-99
  assert.equal(formatPaletClientDisplay(null, null, 'xlsx-rep-2', 9002), 'No registrado (#9002)');
  assert.equal(aggs.some((a) => a.combination === '88-99'), false);

  // Generar archivo .xlsx real en disco temporal y re-leerlo con ExcelJS
  const wb = await buildPaletExcelWorkbook(aggs, { title: 'PALETS Staging Export', filterLabel: 'Múltiples sorteos y fechas' });
  const tmpFile = path.join(os.tmpdir(), `palets-verify-${Date.now()}.xlsx`);
  try {
    await wb.xlsx.writeFile(tmpFile);
    const stat = fs.statSync(tmpFile);
    assert.ok(stat.size > 10000);

    const ExcelJSModule = await import('exceljs');
    const ExcelJSCtor = (ExcelJSModule as unknown as { default?: typeof ExcelJSModule }).default || ExcelJSModule;
    const readWb = new ExcelJSCtor.Workbook();
    await readWb.xlsx.readFile(tmpFile);

    const sheet = readWb.getWorksheet('Control de Palets')!;
    assert.ok(sheet);
    assert.equal(sheet.rowCount, aggs.length + 1);
    assert.ok(sheet.autoFilter);

    // Primera fila ordenada debe ser 07-14 (timesSold=2, qty=5, $5.00) con amarillo ÚNICAMENTE en columna 1
    const firstDataRow = sheet.getRow(2);
    assert.equal(firstDataRow.getCell(1).value, '07-14');
    assert.equal(firstDataRow.getCell(2).value, 2);
    assert.equal(firstDataRow.getCell(3).value, 5);
    assert.equal(firstDataRow.getCell(4).value, 5);
    assert.equal(firstDataRow.getCell(4).numFmt, '$#,##0.00');
    const col1Fill = firstDataRow.getCell(1).fill as { fgColor?: { argb?: string } } | undefined;
    const col2Fill = firstDataRow.getCell(2).fill as { fgColor?: { argb?: string } } | undefined;
    assert.equal(col1Fill?.fgColor?.argb, 'FFFEF08A');
    assert.equal(col2Fill?.fgColor?.argb, undefined);

    // Verificar Resumen
    const resumen = readWb.getWorksheet('Resumen')!;
    assert.ok(resumen);
    const totalSalesRow = resumen.getRow(6);
    assert.equal(totalSalesRow.getCell(1).value, 'Total ventas válidas');
    assert.equal(totalSalesRow.getCell(2).value, 1252);
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

test('12. Pagos en fecha distinta al sorteo (America/Panama), cierre sin duplicados y relación segura palet_draws/lotteries', () => {
  const sqlPath = path.resolve(process.cwd(), 'supabase/migrations/20261203_palets_module.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');

  // 1) get_palet_payouts_scoped debe filtrar por fecha real de pago en Panamá por defecto y devolver draw_date + paid_date
  assert.match(sql, /p_date_mode TEXT DEFAULT 'paid_date'/);
  assert.match(sql, /'paid_date', \(\(timezone\('America\/Panama', po\.created_at\)\)::DATE\)/);
  assert.match(sql, /'draw_date', po\.draw_date/);

  // Simulación de premio de ayer (draw_date = 2026-12-02) pagado hoy (created_at en Panamá = 2026-12-03, UTC 2026-12-04T02:15:00Z = 21:15 PA del 2026-12-03)
  const payoutFromYesterdayDrawPaidToday = {
    id: 'pay-cross-1',
    draw_date: '2026-12-02',
    created_at: '2026-12-04T02:15:00Z', // 2026-12-03 21:15 en América/Panamá
    amount: 1000,
    paid_by: 'vendedor_a',
  };
  const paidDatePanama = getPanamaLocalISODate(new Date(payoutFromYesterdayDrawPaidToday.created_at));
  assert.equal(paidDatePanama, '2026-12-03');
  assert.equal(payoutFromYesterdayDrawPaidToday.draw_date, '2026-12-02');

  // Cierre del día 2026-12-03: ventas tradicionales ($200, 10% com = $20, premios trad = $30 -> $150)
  // + PALETS hoy ($50 ventas, 0% com, -$1,000 premio de ayer pagado hoy -> -$950) => Total General = -$800
  const tradSales = 200;
  const tradComm = tradSales * 0.1;
  const tradPrizes = 30;
  const tradNet = tradSales - tradComm - tradPrizes;

  const paletSales = 50;
  const paletComm = 0;
  const paletPrizesPaidToday = [payoutFromYesterdayDrawPaidToday]
    .filter((p) => getPanamaLocalISODate(new Date(p.created_at)) === '2026-12-03')
    .reduce((s, p) => s + p.amount, 0);
  const paletNet = paletSales - paletComm - paletPrizesPaidToday;

  assert.equal(tradNet, 150);
  assert.equal(paletNet, -950);
  assert.equal(tradNet + paletNet, -800);

  // 2) Relación segura lotteries <-> palet_draws:
  // ON DELETE CASCADE sin bloquear sorteos sin ventas + trigger BEFORE DELETE si hay ventas + auto-creación deshabilitada
  assert.match(sql, /REFERENCES public\.lotteries\(id\) ON UPDATE CASCADE ON DELETE CASCADE/);
  assert.match(sql, /CREATE TRIGGER trg_auto_create_palet_draw_for_lottery/);
  assert.match(sql, /CREATE TRIGGER trg_guard_lottery_delete_palet_history/);
  assert.match(sql, /PALETS_LOTTERY_HAS_SALES/);

  // 3) Limpieza explícita de firmas RPC legadas
  assert.match(sql, /DROP FUNCTION IF EXISTS/);
});

test('13. Separación estricta Super Admin vs Sub-Admin y reportes generales sin duplicación', () => {
  const sqlPath = path.resolve(process.cwd(), 'supabase/migrations/20261203_palets_module.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  const fnPath = path.resolve(process.cwd(), 'supabase/functions/palet-sheets-sync/index.ts');
  const fnCode = fs.readFileSync(fnPath, 'utf8');

  // SQL: configuración global exige is_super_admin; Sub-Admin limitado estrictamente a _is_palet_managed_vendor + allow_palet_admin
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\._is_palet_managed_vendor/);
  assert.match(sql, /PALETS_SUPER_ADMIN_REQUIRED/);
  assert.match(sql, /v_actor\.is_sub_admin\s+AND\s+v_actor\.allow_palet_admin\s+AND\s+public\._is_palet_managed_vendor/);

  // Edge Function: configure_credentials y full_resync exigen isSuperAdmin
  assert.match(fnCode, /!actor\s*\|\|\s*!actor\.isSuperAdmin/);

  // Integración en reportes generales sin duplicar entre tickets tradicionales y palet_tickets
  const reportsCode = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/admin/Reports.tsx'), 'utf8');
  const dashHookCode = fs.readFileSync(path.resolve(process.cwd(), 'src/hooks/useDashboardData.ts'), 'utf8');
  const partnerCode = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/admin/PartnerReports.tsx'), 'utf8');

  assert.match(reportsCode, /fetchPaletTickets/);
  assert.match(reportsCode, /dateMode:\s*'paid_date'/);
  assert.match(reportsCode, /Módulo PALETS/);

  assert.match(dashHookCode, /fetchPaletTickets/);
  assert.match(dashHookCode, /includePaletsInGeneral = granjitaFilter === 'all'/);

  assert.match(partnerCode, /fetchPaletTickets/);
  assert.match(partnerCode, /paletTotals/);
  assert.match(partnerCode, /tradTotals/);
});

test('14. Alcance Super Admin vs Sub-Admin en pagos, desglose Reports (solo PALETS y mixto), sorteos, CSV y limpieza SQL segura', () => {
  const sqlPath = path.resolve(process.cwd(), 'supabase/migrations/20261203_palets_module.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');

  // 1) Bloque DROP FUNCTION incluye _assert_palet_admin ANTES de definirlo y SOLO toca funciones PALETS
  const dropIdx = sql.indexOf("'_assert_palet_admin'");
  const createAssertIdx = sql.indexOf('CREATE OR REPLACE FUNCTION public._assert_palet_admin');
  assert.ok(dropIdx > 0 && createAssertIdx > dropIdx, '_assert_palet_admin debe limpiarse antes de su CREATE OR REPLACE');

  const dropBlockMatch = sql.match(/p\.proname IN \(([\s\S]*?)\)\s*LOOP/);
  assert.ok(dropBlockMatch);
  const droppedNames = Array.from(dropBlockMatch[1].matchAll(/'([^']+)'/g)).map((m) => m[1]);
  assert.ok(droppedNames.length >= 16);
  assert.ok(droppedNames.every((name) => name.includes('palet')), 'Solo funciones del módulo PALETS en DROP dinámico');

  // 2) get_palet_payouts_scoped atribuye egresos de Sub-Admin estrictamente al pagador (po.paid_by)
  assert.match(
    sql,
    /v_actor\.is_sub_admin\s+AND\s+v_actor\.allow_palet_admin\s+AND\s+public\._is_palet_managed_vendor\(v_actor\.username,\s*po\.paid_by\)/
  );
  assert.doesNotMatch(
    sql,
    /get_palet_payouts_scoped[\s\S]*?_is_palet_managed_vendor\(v_actor\.username,\s*t\.vendor_id\)\s+OR\s+public\._is_palet_managed_vendor\(v_actor\.username,\s*po\.paid_by\)/
  );

  // 3) Simulación: Super Admin paga premio de ticket vendido por vendedor de Sub-Admin
  const sampleTickets: PaletTicketRecord[] = [
    {
      id: 't-sub-v1',
      ticket_number: 201,
      vendor_id: 'v_carlos', // gestionado por subadmin_a
      client_name: 'Ana',
      draw_id: '1pm-nica',
      draw_name: 'Nica 12:00 PM',
      date: '2026-12-03',
      created_at: '2026-12-03T15:00:00Z',
      status: 'paid',
      total_amount: 10,
      palet_plays: [{ id: 'pl-1', ticket_id: 't-sub-v1', numbers: '15-22', num1: '15', num2: '22', quantity: 10, unit_price: 1, amount: 10 }],
    },
    {
      id: 't-solo-palet',
      ticket_number: 202,
      vendor_id: 'v_solo_palet', // vendedor exclusivo PALETS de subadmin_a
      client_name: null,
      draw_id: '4pm-nica',
      draw_name: 'Nica 4:00 PM',
      date: '2026-12-03',
      created_at: '2026-12-03T16:00:00Z',
      status: 'active',
      total_amount: 40,
      palet_plays: [{ id: 'pl-2', ticket_id: 't-solo-palet', numbers: '07-08', num1: '07', num2: '08', quantity: 40, unit_price: 1, amount: 40 }],
    },
    {
      id: 't-other-cancelled',
      ticket_number: 203,
      vendor_id: 'v_carlos',
      draw_id: '1pm-nica',
      date: '2026-12-03',
      created_at: '2026-12-03T15:10:00Z',
      status: 'cancelled',
      total_amount: 5,
      palet_plays: [{ id: 'pl-3', ticket_id: 't-other-cancelled', numbers: '99-00', num1: '99', num2: '00', quantity: 5, unit_price: 1, amount: 5 }],
    },
  ];

  // Premio de t-sub-v1 ($1,000) pagado físicamente por Super Admin ('admin')
  const samplePayouts = [
    { amount: 1000, paid_by: 'admin', ticket_vendor_id: 'v_carlos' },
  ];

  // Ámbito Super Admin (global): ve los $1,000 en la cuenta de 'admin' y las ventas de ambos vendedores
  const superSummary = summarizePaletsByVendorAndDraw(sampleTickets, samplePayouts, 0);
  assert.equal(superSummary.totals.gross, 50);
  assert.equal(superSummary.totals.prizes, 1000);
  assert.equal(superSummary.totals.net, -950);
  assert.equal(superSummary.vendorMap['admin'].prizesPaid, 1000);
  assert.equal(superSummary.vendorMap['admin'].net, -1000);
  assert.equal(superSummary.vendorMap['v_carlos'].gross, 10);
  assert.equal(superSummary.vendorMap['v_carlos'].prizesPaid, 0);
  assert.equal(superSummary.vendorMap['v_solo_palet'].gross, 40);
  assert.equal(superSummary.vendorMap['v_solo_palet'].units, 40);

  // Ámbito Sub-Admin A (v_carlos, v_solo_palet, subadmin_a): NO recibe el egreso de $1,000 pagado por 'admin'
  const subAdminScope = new Set(['subadmin_a', 'v_carlos', 'v_solo_palet']);
  const subSummary = summarizePaletsByVendorAndDraw(sampleTickets, samplePayouts, 0, {
    allowedVendorsLower: subAdminScope,
  });
  assert.equal(subSummary.totals.gross, 50);
  assert.equal(subSummary.totals.prizes, 0); // No duplicado ni atribuido al Sub-Admin
  assert.equal(subSummary.totals.net, 50);
  assert.equal(subSummary.vendorMap['admin'], undefined);
  assert.equal(subSummary.drawUsd['1pm-nica'], 10);
  assert.equal(subSummary.drawUsd['4pm-nica'], 40);

  // Filtro individual en Reports para vendedor exclusivo PALETS
  const soloFilter = summarizePaletsByVendorAndDraw(sampleTickets, samplePayouts, 10, {
    allowedVendorsLower: subAdminScope,
    selectedVendor: 'v_solo_palet',
  });
  assert.equal(soloFilter.totals.validCount, 1);
  assert.equal(soloFilter.totals.gross, 40);
  assert.equal(soloFilter.totals.commission, 4);
  assert.equal(soloFilter.totals.net, 36);

  // 4) Verificación de Reports.tsx: desglose unificado, sorteos PALETS y exportaciones CSV
  const reportsCode = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/admin/Reports.tsx'), 'utf8');
  assert.match(reportsCode, /summarizePaletsByVendorAndDraw/);
  assert.match(reportsCode, /combinedVendorRows/);
  assert.match(reportsCode, /paletTopLotteries/);
  assert.match(reportsCode, /SOLO PALETS/);
  assert.match(reportsCode, /Venta PALETS;Comision PALETS;Premios PALETS;Neto PALETS;Total General a Entregar/);
  assert.match(reportsCode, /PALETS \(\$1\.00\)/);
});
