import { formatLotteryTime, type LotteryConfig } from './lotteryRules';

export const PALET_FIXED_UNIT_PRICE = 1.00;
export const PALET_APP_VERSION = 2;

export interface PaletSettings {
  unitPrice: number;
  prizeFirstSecond: number;
  prizeSecondFirst: number;
  prizeSecondThird: number;
  prizeThirdSecond: number;
  vendorCommissionPct?: number;
  minAppVersion: number;
  updatedAt?: string;
}

export const DEFAULT_PALET_SETTINGS: PaletSettings = {
  unitPrice: PALET_FIXED_UNIT_PRICE,
  prizeFirstSecond: 1000,
  prizeSecondFirst: 1000,
  prizeSecondThird: 200,
  prizeThirdSecond: 200,
  vendorCommissionPct: 0,
  minAppVersion: PALET_APP_VERSION,
};

export interface PaletDrawConfig {
  drawId: string;
  isEnabled: boolean;
  sheetTabName: string;
  sheetTabId?: number | null;
  updatedAt?: string;
  updatedBy?: string | null;
}

export interface PaletPlayRecord {
  id: string;
  ticket_id: string;
  numbers: string; // "XX-YY"
  num1: string;
  num2: string;
  quantity: number;
  unit_price: number;
  amount: number;
  created_at?: string;
}

export interface PaletPayoutInfo {
  id: string;
  amount: number;
  matched_rules: string;
  winning_number: string;
  paid_by: string;
  paid_by_name?: string | null;
  created_at: string;
}

export interface PaletTicketRecord {
  id: string;
  ticket_number?: number;
  client_request_id?: string | null;
  vendor_id: string;
  client_name: string | null;
  client_identifier?: string | null;
  draw_id: string;
  draw_name?: string | null;
  date: string;
  created_at: string;
  status: 'active' | 'cancelled' | 'paid';
  total_amount: number;
  unit_price?: number;
  reprint_count?: number;
  is_simulation?: boolean;
  source?: string;
  cancelled_at?: string | null;
  cancelled_by?: string | null;
  cancel_reason?: string | null;
  palet_plays?: PaletPlayRecord[];
  palet_payout?: PaletPayoutInfo | null;
}

export interface PaletCombinationAggregate {
  key: string; // `${drawId}__${date}__${combination}`
  combination: string;
  num1: string;
  num2: string;
  timesSold: number; // veces vendida (registros válidos)
  totalQuantity: number; // cantidad total de unidades
  totalDollars: number;
  drawId: string;
  drawName: string;
  date: string;
  highlightYellow: boolean; // >= 2 ventas válidas
  clients: string[];
}

export interface PaletPrizeEvaluation {
  matchedRule: 'Primero + Segundo' | 'Segundo + Primero' | 'Segundo + Tercero' | 'Tercero + Segundo' | null;
  prizePerUnit: number;
  totalPrize: number;
}

/**
 * Sanitiza un nombre de pestaña para Google Sheets (máx 100 chars, sin \ / ? * [ ]).
 */
export function sanitizePaletTabName(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[\\/?*[\]]/g, '-')
    .slice(0, 100);
}

/**
 * Construye el nombre real de pestaña en Google Sheets para un sorteo existente.
 * Nunca duplica ni inventa nombres ficticios.
 */
export function buildRealDrawTabName(lottery: Pick<LotteryConfig, 'name' | 'hour' | 'minute'>): string {
  const raw = `${lottery.name} ${formatLotteryTime(lottery.hour, lottery.minute)}`.trim();
  return sanitizePaletTabName(raw);
}

/**
 * Formatea una combinación exacta de 4 dígitos como XX-YY sin reordenarla.
 */
export function normalizePaletCombination(raw: string): { num1: string; num2: string; combination: string } | null {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length !== 4) return null;
  const num1 = digits.slice(0, 2);
  const num2 = digits.slice(2, 4);
  return { num1, num2, combination: `${num1}-${num2}` };
}

/**
 * Evalúa el premio exacto de una combinación de PALETS según el orden ganador.
 * Reglas ordenadas y distintas (no intercambia, fusiona ni duplica premios):
 * - Primero + Segundo => $1,000
 * - Segundo + Primero => $1,000
 * - Segundo + Tercero => $200
 * - Tercero + Segundo => $200
 */
export function evaluatePaletPrize(
  num1: string,
  num2: string,
  quantity: number,
  winningResult: { first?: string; second?: string; third?: string },
  settings: PaletSettings = DEFAULT_PALET_SETTINGS
): PaletPrizeEvaluation {
  const p1 = String(num1).trim().padStart(2, '0');
  const p2 = String(num2).trim().padStart(2, '0');
  const qty = Math.max(1, Math.floor(Number(quantity) || 1));

  const first = winningResult.first ? String(winningResult.first).trim().padStart(2, '0') : '';
  const second = winningResult.second ? String(winningResult.second).trim().padStart(2, '0') : '';
  const third = winningResult.third ? String(winningResult.third).trim().padStart(2, '0') : '';

  if (first && second && p1 === first && p2 === second) {
    const perUnit = settings.prizeFirstSecond;
    return { matchedRule: 'Primero + Segundo', prizePerUnit: perUnit, totalPrize: qty * perUnit };
  }
  if (second && first && p1 === second && p2 === first) {
    const perUnit = settings.prizeSecondFirst;
    return { matchedRule: 'Segundo + Primero', prizePerUnit: perUnit, totalPrize: qty * perUnit };
  }
  if (second && third && p1 === second && p2 === third) {
    const perUnit = settings.prizeSecondThird;
    return { matchedRule: 'Segundo + Tercero', prizePerUnit: perUnit, totalPrize: qty * perUnit };
  }
  if (third && second && p1 === third && p2 === second) {
    const perUnit = settings.prizeThirdSecond;
    return { matchedRule: 'Tercero + Segundo', prizePerUnit: perUnit, totalPrize: qty * perUnit };
  }

  return { matchedRule: null, prizePerUnit: 0, totalPrize: 0 };
}

/**
 * Formatea el nombre real del cliente o "No registrado" preservando el identificador disponible.
 */
export function formatPaletClientDisplay(
  clientName?: string | null,
  clientIdentifier?: string | null,
  ticketId?: string,
  ticketNumber?: number
): string {
  const trimmed = (clientName || '').trim();
  if (trimmed) return trimmed;
  const ident = (clientIdentifier || '').trim();
  if (ident) return `No registrado (${ident})`;
  if (ticketNumber) return `No registrado (#${ticketNumber})`;
  if (ticketId) return `No registrado (${ticketId.split('-')[0].toUpperCase()})`;
  return 'No registrado';
}

/**
 * Agrupa ventas válidas y confirmadas de PALETS por Sorteo, Fecha y Combinación exacta.
 * Excluye tickets anulados/cancelados y simulaciones.
 * Resalta únicamente combinaciones con 2 o más ventas válidas.
 */
export function aggregatePaletSales(
  tickets: PaletTicketRecord[],
  lotteriesMaster: LotteryConfig[],
  filters?: {
    drawId?: string;
    date?: string;
    startDate?: string;
    endDate?: string;
    onlyTwoOrMore?: boolean;
  }
): PaletCombinationAggregate[] {
  const lotMap = new Map<string, LotteryConfig>();
  lotteriesMaster.forEach(l => lotMap.set(l.id, l));

  const map = new Map<string, PaletCombinationAggregate>();

  for (const ticket of tickets) {
    // Excluir anuladas, canceladas y simulaciones
    if (ticket.status === 'cancelled' || ticket.is_simulation) continue;

    const ticketDate = String(ticket.date || '').slice(0, 10);
    if (filters?.drawId && filters.drawId !== 'all' && ticket.draw_id !== filters.drawId) continue;
    if (filters?.date && ticketDate !== filters.date) continue;
    if (filters?.startDate && ticketDate < filters.startDate) continue;
    if (filters?.endDate && ticketDate > filters.endDate) continue;

    const lotCfg = lotMap.get(ticket.draw_id);
    const drawName =
      ticket.draw_name ||
      (lotCfg ? buildRealDrawTabName(lotCfg) : ticket.draw_id);

    const clientDisplay = formatPaletClientDisplay(
      ticket.client_name,
      ticket.client_identifier,
      ticket.id,
      ticket.ticket_number
    );

    const plays = ticket.palet_plays || [];
    for (const play of plays) {
      const n1 = String(play.num1 || '').padStart(2, '0');
      const n2 = String(play.num2 || '').padStart(2, '0');
      const combination = play.numbers || `${n1}-${n2}`;
      const qty = Math.max(1, Math.floor(Number(play.quantity) || Number(play.amount) || 1));
      const unitPrice = PALET_FIXED_UNIT_PRICE;
      const playDollars = qty * unitPrice;

      const key = `${ticket.draw_id}__${ticketDate}__${combination}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          key,
          combination,
          num1: n1,
          num2: n2,
          timesSold: 1,
          totalQuantity: qty,
          totalDollars: playDollars,
          drawId: ticket.draw_id,
          drawName,
          date: ticketDate,
          highlightYellow: false,
          clients: [clientDisplay],
        });
      } else {
        existing.timesSold += 1;
        existing.totalQuantity += qty;
        existing.totalDollars += playDollars;
        if (!existing.clients.includes(clientDisplay)) {
          existing.clients.push(clientDisplay);
        }
      }
    }
  }

  let rows = Array.from(map.values()).map(row => ({
    ...row,
    highlightYellow: row.totalQuantity >= 2 || row.timesSold >= 2,
  }));

  if (filters?.onlyTwoOrMore) {
    rows = rows.filter(r => r.totalQuantity >= 2 || r.timesSold >= 2);
  }

  // Ordenar de mayor a menor cantidad vendida (unidades/palets, luego tickets, luego fecha desc)
  rows.sort((a, b) => {
    if (b.totalQuantity !== a.totalQuantity) return b.totalQuantity - a.totalQuantity;
    if (b.timesSold !== a.timesSold) return b.timesSold - a.timesSold;
    if (b.date !== a.date) return b.date.localeCompare(a.date);
    return a.combination.localeCompare(b.combination);
  });

  return rows;
}

export interface PaletVendorSummaryEntry {
  vendorKey: string;
  vendorDisplay: string;
  validTickets: number;
  cancelledTickets: number;
  cancelledAmount: number;
  units: number;
  gross: number;
  commission: number;
  prizesPaid: number;
  net: number;
  drawUnits: Record<string, number>;
  drawUsd: Record<string, number>;
}

export interface PaletVendorAndDrawSummary {
  vendorMap: Record<string, PaletVendorSummaryEntry>;
  drawUnits: Record<string, number>;
  drawUsd: Record<string, number>;
  scopedActiveTickets: PaletTicketRecord[];
  scopedCancelledTickets: PaletTicketRecord[];
  scopedPayouts: Array<{ amount: number; paid_by: string; ticket_vendor_id?: string }>;
  totals: {
    validCount: number;
    cancelledCount: number;
    cancelledAmount: number;
    units: number;
    gross: number;
    commission: number;
    prizes: number;
    net: number;
  };
}

/**
 * Resume ventas y pagos reales de PALETS por cajero y por sorteo,
 * atribuyendo premios estrictamente al pagador (paid_by) para coincidir con cierres de caja.
 */
export function summarizePaletsByVendorAndDraw(
  tickets: PaletTicketRecord[],
  payouts: Array<{ amount: number; paid_by: string; ticket_vendor_id?: string }>,
  commissionPct = 0,
  options?: {
    allowedVendorsLower?: Set<string> | null;
    selectedVendor?: string;
    usernameMap?: Record<string, string>;
  }
): PaletVendorAndDrawSummary {
  const allowedSet = options?.allowedVendorsLower ?? null;
  const selectedLower =
    options?.selectedVendor && options.selectedVendor !== 'all'
      ? options.selectedVendor.trim().toLowerCase()
      : null;
  const usernameMap = options?.usernameMap || {};

  const resolveDisplay = (rawId: string) => {
    const clean = (rawId || 'desconocido').trim();
    return usernameMap[clean] || usernameMap[clean.toLowerCase()] || clean;
  };

  const vendorMap: Record<string, PaletVendorSummaryEntry> = {};
  const drawUnits: Record<string, number> = {};
  const drawUsd: Record<string, number> = {};

  const ensureEntry = (rawId: string): PaletVendorSummaryEntry => {
    const display = resolveDisplay(rawId);
    const key = display.toLowerCase();
    if (!vendorMap[key]) {
      vendorMap[key] = {
        vendorKey: key,
        vendorDisplay: display,
        validTickets: 0,
        cancelledTickets: 0,
        cancelledAmount: 0,
        units: 0,
        gross: 0,
        commission: 0,
        prizesPaid: 0,
        net: 0,
        drawUnits: {},
        drawUsd: {},
      };
    }
    return vendorMap[key];
  };

  const scopedActiveTickets: PaletTicketRecord[] = [];
  const scopedCancelledTickets: PaletTicketRecord[] = [];

  for (const pt of tickets) {
    if (pt.is_simulation) continue;
    const rawVendor = pt.vendor_id || 'desconocido';
    const canonical = resolveDisplay(rawVendor);
    const vKey = canonical.toLowerCase();
    if (allowedSet && !allowedSet.has(rawVendor.toLowerCase()) && !allowedSet.has(vKey)) continue;
    if (selectedLower && vKey !== selectedLower && rawVendor.toLowerCase() !== selectedLower) continue;

    const entry = ensureEntry(rawVendor);
    const ticketAmt = Number(pt.total_amount || 0);

    if (pt.status === 'cancelled') {
      entry.cancelledTickets += 1;
      entry.cancelledAmount += ticketAmt;
      scopedCancelledTickets.push(pt);
      continue;
    }

    scopedActiveTickets.push(pt);
    entry.validTickets += 1;

    const plays = pt.palet_plays || [];
    let ticketUnits = 0;
    for (const pl of plays) {
      const q = Math.max(1, Math.floor(Number(pl.quantity) || Number(pl.amount) || 1));
      ticketUnits += q;
    }
    if (plays.length === 0 && ticketAmt > 0) {
      ticketUnits = Math.max(1, Math.round(ticketAmt));
    }

    const usd = ticketAmt > 0 ? ticketAmt : ticketUnits * PALET_FIXED_UNIT_PRICE;
    entry.units += ticketUnits;
    entry.gross += usd;

    if (pt.draw_id) {
      drawUnits[pt.draw_id] = (drawUnits[pt.draw_id] || 0) + ticketUnits;
      drawUsd[pt.draw_id] = (drawUsd[pt.draw_id] || 0) + usd;
      entry.drawUnits[pt.draw_id] = (entry.drawUnits[pt.draw_id] || 0) + ticketUnits;
      entry.drawUsd[pt.draw_id] = (entry.drawUsd[pt.draw_id] || 0) + usd;
    }
  }

  const scopedPayouts: Array<{ amount: number; paid_by: string; ticket_vendor_id?: string }> = [];
  for (const po of payouts) {
    const rawPayer = po.paid_by || po.ticket_vendor_id || 'desconocido';
    const canonicalPayer = resolveDisplay(rawPayer);
    const pKey = canonicalPayer.toLowerCase();
    if (allowedSet && !allowedSet.has(rawPayer.toLowerCase()) && !allowedSet.has(pKey)) continue;
    if (selectedLower && pKey !== selectedLower && rawPayer.toLowerCase() !== selectedLower) continue;

    scopedPayouts.push(po);
    const entry = ensureEntry(rawPayer);
    entry.prizesPaid += Number(po.amount || 0);
  }

  let validCount = 0;
  let cancelledCount = 0;
  let cancelledAmount = 0;
  let units = 0;
  let gross = 0;
  let commission = 0;
  let prizes = 0;

  Object.values(vendorMap).forEach((entry) => {
    entry.commission = entry.gross * (commissionPct / 100);
    entry.net = entry.gross - entry.commission - entry.prizesPaid;
    validCount += entry.validTickets;
    cancelledCount += entry.cancelledTickets;
    cancelledAmount += entry.cancelledAmount;
    units += entry.units;
    gross += entry.gross;
    commission += entry.commission;
    prizes += entry.prizesPaid;
  });

  return {
    vendorMap,
    drawUnits,
    drawUsd,
    scopedActiveTickets,
    scopedCancelledTickets,
    scopedPayouts,
    totals: {
      validCount,
      cancelledCount,
      cancelledAmount,
      units,
      gross,
      commission,
      prizes,
      net: gross - commission - prizes,
    },
  };
}
