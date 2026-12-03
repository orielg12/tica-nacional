import {
  PALET_FIXED_UNIT_PRICE,
  formatPaletClientDisplay,
  sanitizePaletTabName,
  type PaletTicketRecord,
} from '../utils/paletRules';
import { formatPanamaTime, getPanamaLocalISODate } from '../utils/dateUtils';

export interface SheetCellFormat {
  backgroundColor?: { red: number; green: number; blue: number };
  bold?: boolean;
  currency?: boolean;
}

export interface SheetAdapter {
  getSpreadsheetMeta(spreadsheetId: string): Promise<{
    title: string;
    sheets: Array<{ sheetId: number; title: string; rowCount?: number }>;
  }>;
  createSpreadsheet(title: string): Promise<{
    spreadsheetId: string;
    spreadsheetUrl: string;
  }>;
  addTab(spreadsheetId: string, title: string): Promise<{ sheetId: number; title: string; rowCount?: number }>;
  readRange(spreadsheetId: string, rangeA1: string): Promise<string[][]>;
  writeRange(spreadsheetId: string, rangeA1: string, values: (string | number)[][]): Promise<void>;
  clearRange(spreadsheetId: string, rangeA1: string): Promise<void>;
  formatCells(
    spreadsheetId: string,
    sheetId: number,
    updates: Array<{ rowIndex: number; colIndex: number; format: SheetCellFormat }>
  ): Promise<void>;
  ensureRowCapacity?: (spreadsheetId: string, sheetId: number, neededRows: number) => Promise<void>;
}

const YELLOW_BG = { red: 0.996, green: 0.941, blue: 0.541 }; // #FEF08A
const WHITE_BG = { red: 1, green: 1, blue: 1 };
const HEADER_BG = { red: 0.09, green: 0.137, blue: 0.239 }; // #17233D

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

export interface SyncPlayInput {
  recordId: string; // `${ticket_id}:${play_id}`
  date: string;
  time: string;
  client: string;
  combination: string;
  quantity: number;
  unitPrice: number;
  totalAmount: number;
  operator: string;
  status: 'VALIDA' | 'ANULADA';
}

export function ticketToSyncPlays(ticket: PaletTicketRecord): SyncPlayInput[] {
  const created = ticket.created_at ? new Date(ticket.created_at) : new Date();
  const timeStr = formatPanamaTime(created);
  const dateStr = String(ticket.date || '').slice(0, 10) || getPanamaLocalISODate(created);
  const clientDisplay = formatPaletClientDisplay(
    ticket.client_name,
    ticket.client_identifier,
    ticket.id,
    ticket.ticket_number
  );
  const statusLabel: 'VALIDA' | 'ANULADA' = ticket.status === 'cancelled' ? 'ANULADA' : 'VALIDA';

  return (ticket.palet_plays || []).map((play) => {
    const qty = Math.max(1, Math.floor(Number(play.quantity) || Number(play.amount) || 1));
    const unitPrice = PALET_FIXED_UNIT_PRICE;
    const combination = play.numbers || `${String(play.num1).padStart(2, '0')}-${String(play.num2).padStart(2, '0')}`;
    return {
      recordId: `${ticket.id}:${play.id}`,
      date: dateStr,
      time: timeStr,
      client: clientDisplay,
      combination,
      quantity: qty,
      unitPrice,
      totalAmount: Number((qty * unitPrice).toFixed(2)),
      operator: ticket.vendor_id || 'Desconocido',
      status: statusLabel,
    };
  });
}

// Lock en memoria por documento+pestaña para evitar escrituras simultáneas dentro del mismo proceso
const tabMutexes = new Map<string, Promise<unknown>>();

export function withTabSyncLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const previous = tabMutexes.get(lockKey) || Promise.resolve();
  const current = previous.catch(() => undefined).then(() => task());
  tabMutexes.set(lockKey, current);
  return current.finally(() => {
    if (tabMutexes.get(lockKey) === current) {
      tabMutexes.delete(lockKey);
    }
  });
}

/**
 * Asegura que exista una única pestaña con el nombre real del sorteo en CONTROL GENERAL DE PALETS.
 * Si ya existe, la reutiliza. Nunca duplica pestañas.
 */
export async function ensureDrawTab(
  adapter: SheetAdapter,
  spreadsheetId: string,
  tabName: string
): Promise<{ sheetId: number; title: string; created: boolean; rowCount: number }> {
  const cleanTitle = sanitizePaletTabName(tabName);
  const meta = await adapter.getSpreadsheetMeta(spreadsheetId);
  const existing = meta.sheets.find(
    (s) => s.title.trim().toLowerCase() === cleanTitle.trim().toLowerCase()
  );

  if (existing) {
    const firstRow = await adapter.readRange(spreadsheetId, `'${existing.title}'!A1:K1`);
    if (!firstRow || firstRow.length === 0 || !firstRow[0] || firstRow[0].length === 0) {
      await adapter.writeRange(spreadsheetId, `'${existing.title}'!A1:K1`, [LEDGER_HEADERS]);
    }
    return {
      sheetId: existing.sheetId,
      title: existing.title,
      created: false,
      rowCount: existing.rowCount ?? 1000,
    };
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

  return {
    sheetId: created.sheetId,
    title: created.title,
    created: true,
    rowCount: created.rowCount ?? 1000,
  };
}

/**
 * Sincroniza de forma idempotente (con exclusión mutua por pestaña y sin límite de 10,000 filas)
 * los eventos de un ticket en Google Sheets, recalculando acumulados, resumen y resaltado amarillo.
 */
export async function syncDrawTabRecords(
  adapter: SheetAdapter,
  spreadsheetId: string,
  tabName: string,
  playsToUpsert: SyncPlayInput[],
  cancelTicketId?: string
): Promise<{
  tabTitle: string;
  sheetId: number;
  totalRows: number;
  validSalesCount: number;
  highlightedCombinations: string[];
}> {
  const cleanTitle = sanitizePaletTabName(tabName);
  return withTabSyncLock(`${spreadsheetId}::${cleanTitle.toLowerCase()}`, async () => {
    const tab = await ensureDrawTab(adapter, spreadsheetId, cleanTitle);
    const dynamicReadLimit = Math.max(tab.rowCount, 100000);
    const existingRows = await adapter.readRange(spreadsheetId, `'${tab.title}'!A2:K${dynamicReadLimit}`);

    const ledger: SyncPlayInput[] = (existingRows || [])
      .filter((r) => r && r[0])
      .map((r) => ({
        recordId: String(r[0]),
        date: String(r[1] || ''),
        time: String(r[2] || ''),
        client: String(r[3] || 'No registrado'),
        combination: String(r[4] || ''),
        quantity: Math.max(1, parseInt(String(r[6] || '1'), 10) || 1),
        unitPrice: PALET_FIXED_UNIT_PRICE,
        totalAmount: parseFloat(String(r[8] || '1').replace(/[^0-9.-]/g, '')) || 1,
        operator: String(r[9] || ''),
        status: String(r[10] || 'VALIDA').toUpperCase() === 'ANULADA' ? 'ANULADA' : 'VALIDA',
      }));

    // Indexar por recordId para upsert idempotente (evita duplicados en reintentos)
    const indexById = new Map<string, number>();
    ledger.forEach((row, idx) => indexById.set(row.recordId, idx));

    for (const item of playsToUpsert) {
      const existingIdx = indexById.get(item.recordId);
      if (existingIdx !== undefined) {
        ledger[existingIdx] = {
          ...ledger[existingIdx],
          status: item.status,
          client: item.client || ledger[existingIdx].client,
        };
      } else {
        indexById.set(item.recordId, ledger.length);
        ledger.push(item);
      }
    }

    // Marcar como ANULADA sin eliminar filas originales (trazabilidad / historial)
    if (cancelTicketId) {
      for (let i = 0; i < ledger.length; i++) {
        if (ledger[i].recordId.startsWith(`${cancelTicketId}:`)) {
          ledger[i].status = 'ANULADA';
        }
      }
    }

    // Contar ventas válidas acumuladas por combinación y armar resumen
    const validComboTotals = new Map<
      string,
      { timesSold: number; totalQty: number; totalUsd: number; clients: Set<string> }
    >();

    const runningTimes = new Map<string, number>();
    const rowAccumulated: number[] = [];

    for (const row of ledger) {
      if (row.status === 'VALIDA') {
        const nextCount = (runningTimes.get(row.combination) || 0) + 1;
        runningTimes.set(row.combination, nextCount);
        rowAccumulated.push(nextCount);

        const agg = validComboTotals.get(row.combination) || {
          timesSold: 0,
          totalQty: 0,
          totalUsd: 0,
          clients: new Set<string>(),
        };
        agg.timesSold += 1;
        agg.totalQty += row.quantity;
        agg.totalUsd += row.totalAmount;
        agg.clients.add(row.client);
        validComboTotals.set(row.combination, agg);
      } else {
        rowAccumulated.push(0);
      }
    }

    const summaryEntries = Array.from(validComboTotals.entries())
      .map(([combination, agg]) => ({
        combination,
        timesSold: agg.timesSold,
        totalQty: agg.totalQty,
        totalUsd: Number(agg.totalUsd.toFixed(2)),
        clients: Array.from(agg.clients).join(', '),
      }))
      .sort((a, b) => {
        if (b.timesSold !== a.timesSold) return b.timesSold - a.timesSold;
        return b.totalQty - a.totalQty;
      });

    const highlightedCombinations = summaryEntries
      .filter((e) => e.timesSold >= 2)
      .map((e) => e.combination);

    const totalValidSales = summaryEntries.reduce((s, e) => s + e.timesSold, 0);
    const totalCollected = summaryEntries.reduce((s, e) => s + e.totalUsd, 0);

    const summaryBlock: (string | number)[][] = [
      ['RESUMEN DEL SORTEO', tab.title, '', '', '', ''],
      ['Total de ventas del sorteo', totalValidSales, '', '', '', ''],
      ['Combinaciones diferentes vendidas', summaryEntries.length, '', '', '', ''],
      ['Total recaudado', totalCollected, '', '', '', ''],
      ['Última actualización (Panamá)', `${getPanamaLocalISODate()} ${formatPanamaTime(new Date())}`, '', '', '', ''],
      ['', '', '', '', '', ''],
      ['Combinación Más Vendida', 'Veces Vendida', 'Cantidad Total', 'Total Recaudado', 'Clientes', 'Resaltado'],
      ...summaryEntries.map((entry) => [
        entry.combination,
        entry.timesSold,
        entry.totalQty,
        entry.totalUsd,
        entry.clients,
        entry.timesSold >= 2 ? '2+ VENTAS' : '',
      ]),
    ];

    const neededRows = Math.max(ledger.length + 2, summaryBlock.length + 2);
    if (adapter.ensureRowCapacity && neededRows > tab.rowCount) {
      await adapter.ensureRowCapacity(spreadsheetId, tab.sheetId, neededRows);
    }

    // Reescribir filas dinámicamente en bloques sin tope de 10,000 filas
    const clearRowEnd = Math.max(existingRows.length + 2, neededRows, tab.rowCount);
    await adapter.clearRange(spreadsheetId, `'${tab.title}'!A2:K${clearRowEnd}`);

    const chunkSize = 3000;
    for (let i = 0; i < ledger.length; i += chunkSize) {
      const slice = ledger.slice(i, i + chunkSize);
      const startRow = 2 + i;
      const endRow = startRow + slice.length - 1;
      const matrix = slice.map((row, sIdx) => {
        const gIdx = i + sIdx;
        return [
          row.recordId,
          row.date,
          row.time,
          row.client,
          row.combination,
          row.status === 'VALIDA' ? rowAccumulated[gIdx] : 0,
          row.quantity,
          row.unitPrice,
          row.totalAmount,
          row.operator,
          row.status,
        ];
      });
      await adapter.writeRange(spreadsheetId, `'${tab.title}'!A${startRow}:K${endRow}`, matrix);
    }

    // Resaltar en amarillo ÚNICAMENTE la celda de la combinación (Col E, index 4) si valid >= 2; quitar si < 2
    const formatUpdates: Array<{ rowIndex: number; colIndex: number; format: SheetCellFormat }> = [];
    ledger.forEach((row, idx) => {
      const agg = validComboTotals.get(row.combination);
      const shouldHighlight = row.status === 'VALIDA' && Boolean(agg && agg.timesSold >= 2);
      formatUpdates.push({
        rowIndex: idx + 1,
        colIndex: 4,
        format: {
          backgroundColor: shouldHighlight ? YELLOW_BG : WHITE_BG,
          bold: shouldHighlight,
        },
      });
    });

    await adapter.clearRange(spreadsheetId, `'${tab.title}'!M1:R${clearRowEnd}`);
    for (let i = 0; i < summaryBlock.length; i += chunkSize) {
      const slice = summaryBlock.slice(i, i + chunkSize);
      const startRow = 1 + i;
      const endRow = startRow + slice.length - 1;
      await adapter.writeRange(spreadsheetId, `'${tab.title}'!M${startRow}:R${endRow}`, slice);
    }

    summaryEntries.forEach((entry, sIdx) => {
      formatUpdates.push({
        rowIndex: 7 + sIdx,
        colIndex: 12,
        format: {
          backgroundColor: entry.timesSold >= 2 ? YELLOW_BG : WHITE_BG,
          bold: entry.timesSold >= 2,
        },
      });
    });

    if (formatUpdates.length > 0) {
      await adapter.formatCells(spreadsheetId, tab.sheetId, formatUpdates);
    }

    return {
      tabTitle: tab.title,
      sheetId: tab.sheetId,
      totalRows: ledger.length,
      validSalesCount: totalValidSales,
      highlightedCombinations,
    };
  });
}
