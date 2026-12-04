import { useState, useEffect, useMemo, useRef, useCallback, type ReactNode } from 'react';
import {
  Layers,
  ToggleLeft,
  ToggleRight,
  DollarSign,
  Trophy,
  Search,
  TrendingUp,
  FileSpreadsheet,
  Sheet,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  XCircle,
  ExternalLink,
  ShieldCheck,
  Filter,
  Calendar,
  Printer,
  Eye,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
} from 'lucide-react';
import { supabase } from '../../utils/supabase';
import { useStore } from '../../store/useStore';
import { formatLotteryTime } from '../../utils/lotteryRules';
import { formatPanamaDateTime, formatPanamaTime, getPanamaLocalISODate } from '../../utils/dateUtils';
import {
  PALET_FIXED_UNIT_PRICE,
  DEFAULT_PALET_SETTINGS,
  aggregatePaletSales,
  buildRealDrawTabName,
  formatPaletClientDisplay,
  type PaletDrawConfig,
  type PaletSettings,
  type PaletTicketRecord,
} from '../../utils/paletRules';
import {
  fetchPaletSettings,
  fetchPaletDraws,
  fetchPaletTickets,
  fetchPaletPayoutsScoped,
  fetchPaletSheetsStatus,
  togglePaletDrawAdmin,
  updatePaletSettingsAdmin,
  cancelPaletSaleAdmin,
  incrementPaletReprint,
  revertPaletPayoutAdmin,
  updatePaletSheetsConfigAdmin,
  saveGoogleCredentialsServerOnly,
  triggerSheetsQueueSync,
  type PaletPayoutRecord,
  type PaletSheetsStatus,
  type PaletSyncQueueItem,
} from '../../services/paletService';
import { downloadPaletExcel } from '../../utils/paletExcelExport';
import { buildPaletTicketPrintText, printPaletText } from '../../utils/paletTicketPrint';
import PaletTicketDetailsModal from '../../components/PaletTicketDetailsModal';

type PaletTab =
  | 'draws'
  | 'config'
  | 'sales'
  | 'top'
  | 'reports'
  | 'sheets';

function getErrorMessage(err: unknown, fallback = 'Error inesperado.'): string {
  return err instanceof Error ? err.message : String(err || fallback);
}

function extractGoogleSpreadsheetId(rawId: string, rawUrl?: string): string {
  const candidates = [rawId, rawUrl || ''];
  for (const raw of candidates) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/i);
    if (match?.[1]) return match[1];
  }
  return String(rawId || '').trim();
}

export default function PaletsModule() {
  const store = useStore();
  const currentUser = store.currentUser;
  const isSuperAdmin = Boolean(currentUser && currentUser.role === 'Admin' && !currentUser.isSubAdmin);
  const canManageGlobalPalets = isSuperAdmin || Boolean(currentUser?.role === 'Admin' && currentUser?.allowPaletAdmin);

  const [activeTab, setActiveTab] = useState<PaletTab>('sales');
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [settings, setSettings] = useState<PaletSettings>(DEFAULT_PALET_SETTINGS);
  const [paletDraws, setPaletDraws] = useState<PaletDrawConfig[]>([]);
  const [tickets, setTickets] = useState<PaletTicketRecord[]>([]);
  const [payouts, setPayouts] = useState<PaletPayoutRecord[]>([]);
  const [sheetsStatus, setSheetsStatus] = useState<PaletSheetsStatus>({
    documentName: 'CONTROL GENERAL DE PALETS',
    spreadsheetId: null,
    spreadsheetUrl: null,
    connectedAccountEmail: null,
    connectionStatus: 'not_configured',
    autoSyncEnabled: true,
    lastSyncAt: null,
    lastError: null,
  });
  const [syncQueue, setSyncQueue] = useState<PaletSyncQueueItem[]>([]);

  // Filtros (Panamá)
  const [filterMode, setFilterMode] = useState<'single' | 'range' | 'all'>('single');
  const [singleDate, setSingleDate] = useState(getPanamaLocalISODate());
  const [startDate, setStartDate] = useState(getPanamaLocalISODate());
  const [endDate, setEndDate] = useState(getPanamaLocalISODate());
  const [selectedDrawId, setSelectedDrawId] = useState<string>('all');
  const [onlyTwoOrMore, setOnlyTwoOrMore] = useState<boolean>(false);
  const [searchTerm, setSearchTerm] = useState('');

  // Paginación real
  const [aggPage, setAggPage] = useState(1);
  const [rawPage, setRawPage] = useState(1);
  const aggPageSize = 50;
  const rawPageSize = 50;

  // Modal de detalle de ticket
  const [viewingTicket, setViewingTicket] = useState<PaletTicketRecord | null>(null);

  // Formularios
  const [prizeFirstSecond, setPrizeFirstSecond] = useState('1000');
  const [prizeSecondFirst, setPrizeSecondFirst] = useState('1000');
  const [prizeSecondThird, setPrizeSecondThird] = useState('200');
  const [prizeThirdSecond, setPrizeThirdSecond] = useState('200');
  const [vendorCommissionPct, setVendorCommissionPct] = useState('0');
  const [minAppVersion, setMinAppVersion] = useState('2');

  const [docNameInput, setDocNameInput] = useState('CONTROL GENERAL DE PALETS');
  const [spreadsheetIdInput, setSpreadsheetIdInput] = useState('');
  const [spreadsheetUrlInput, setSpreadsheetUrlInput] = useState('');
  const [autoSyncInput, setAutoSyncInput] = useState(true);
  const [authModeInput, setAuthModeInput] = useState<'service_account' | 'oauth2'>('service_account');
  const [serviceAccountJsonInput, setServiceAccountJsonInput] = useState('');
  const [oauthTokenInput, setOauthTokenInput] = useState('');

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const adminUser = currentUser?.username || '';
  const adminPass = currentUser?.password || '';

  const loadAll = useCallback(async () => {
    if (!canManageGlobalPalets) {
      setLoading(false);
      return;
    }
    try {
      await useStore.getState().fetchLotteries();

      const ticketStart = filterMode === 'single' ? singleDate : filterMode === 'range' ? startDate : undefined;
      const ticketEnd = filterMode === 'single' ? singleDate : filterMode === 'range' ? endDate : undefined;

      const [cfg, draws, tks, pays, sheets] = await Promise.all([
        fetchPaletSettings(),
        fetchPaletDraws(),
        fetchPaletTickets({
          startDate: ticketStart,
          endDate: ticketEnd,
          drawId: selectedDrawId !== 'all' ? selectedDrawId : undefined,
          actorUsername: adminUser,
          actorPassword: adminPass,
        }),
        fetchPaletPayoutsScoped({
          startDate: ticketStart,
          endDate: ticketEnd,
          dateMode: 'paid_date',
        }).catch(() => [] as PaletPayoutRecord[]),
        isSuperAdmin
          ? fetchPaletSheetsStatus(adminUser, adminPass)
          : Promise.resolve({
              config: {
                documentName: 'CONTROL GENERAL DE PALETS',
                spreadsheetId: null,
                spreadsheetUrl: null,
                connectedAccountEmail: null,
                connectionStatus: 'not_configured' as const,
                autoSyncEnabled: true,
                lastSyncAt: null,
                lastError: null,
              },
              queue: [] as PaletSyncQueueItem[],
            }),
      ]);

      setSettings(cfg);
      setPrizeFirstSecond(String(cfg.prizeFirstSecond));
      setPrizeSecondFirst(String(cfg.prizeSecondFirst));
      setPrizeSecondThird(String(cfg.prizeSecondThird));
      setPrizeThirdSecond(String(cfg.prizeThirdSecond));
      setVendorCommissionPct(String(cfg.vendorCommissionPct ?? 0));
      setMinAppVersion(String(cfg.minAppVersion));

      setPaletDraws(draws);
      setTickets(tks);
      setPayouts(pays);

      setSheetsStatus(sheets.config);
      setSyncQueue(sheets.queue);
      setDocNameInput(sheets.config.documentName || 'CONTROL GENERAL DE PALETS');
      setSpreadsheetIdInput(sheets.config.spreadsheetId || '');
      setSpreadsheetUrlInput(sheets.config.spreadsheetUrl || '');
      setAutoSyncInput(sheets.config.autoSyncEnabled);
    } catch (err: unknown) {
      console.error('Error cargando módulo PALETS:', err);
      setStatusBanner({ type: 'err', text: getErrorMessage(err, 'Error cargando información de PALETS.') });
    } finally {
      setLoading(false);
    }
  }, [canManageGlobalPalets, isSuperAdmin, filterMode, singleDate, startDate, endDate, selectedDrawId, adminUser, adminPass]);

  useEffect(() => {
    loadAll();

    const debouncedReload = () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        loadAll();
      }, 600);
    };

    const channel = supabase
      .channel('admin-palets-rules-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'palet_draws' }, debouncedReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'palet_settings' }, debouncedReload)
      .subscribe();

    const intervalId = setInterval(() => {
      if (document.visibilityState === 'visible') {
        loadAll();
      }
    }, 20000);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      clearInterval(intervalId);
      supabase.removeChannel(channel);
    };
  }, [loadAll]);

  useEffect(() => {
    setAggPage(1);
    setRawPage(1);
  }, [filterMode, singleDate, startDate, endDate, selectedDrawId, onlyTwoOrMore, searchTerm]);

  const mergedDraws = useMemo(() => {
    const drawMap = new Map<string, PaletDrawConfig>();
    paletDraws.forEach((pd) => drawMap.set(pd.drawId, pd));

    return store.lotteriesMaster.map((lot) => {
      const cfg = drawMap.get(lot.id);
      const drawTickets = tickets.filter((t) => t.draw_id === lot.id && t.status !== 'cancelled' && !t.is_simulation);
      const drawTotal = drawTickets.reduce((s, t) => s + Number(t.total_amount || 0), 0);
      return {
        lottery: lot,
        isEnabled: cfg ? cfg.isEnabled : false,
        sheetTabName: cfg?.sheetTabName || buildRealDrawTabName(lot),
        validTicketsCount: drawTickets.length,
        totalSalesUsd: drawTotal,
      };
    });
  }, [store.lotteriesMaster, paletDraws, tickets]);

  const activeFilters = useMemo(() => {
    return {
      drawId: selectedDrawId,
      date: filterMode === 'single' ? singleDate : undefined,
      startDate: filterMode === 'range' ? startDate : undefined,
      endDate: filterMode === 'range' ? endDate : undefined,
      onlyTwoOrMore,
    };
  }, [selectedDrawId, filterMode, singleDate, startDate, endDate, onlyTwoOrMore]);

  const aggregatedRows = useMemo(() => {
    const base = aggregatePaletSales(tickets, store.lotteriesMaster, activeFilters);
    if (!searchTerm.trim()) return base;
    const q = searchTerm.trim().toLowerCase();
    return base.filter(
      (r) =>
        r.combination.toLowerCase().includes(q) ||
        r.drawName.toLowerCase().includes(q) ||
        r.clients.some((c) => c.toLowerCase().includes(q))
    );
  }, [tickets, store.lotteriesMaster, activeFilters, searchTerm]);

  const totalAggPages = Math.max(1, Math.ceil(aggregatedRows.length / aggPageSize));
  const pagedAggregatedRows = useMemo(() => {
    const startIdx = (aggPage - 1) * aggPageSize;
    return aggregatedRows.slice(startIdx, startIdx + aggPageSize);
  }, [aggregatedRows, aggPage]);

  const topCombinations = useMemo(() => {
    return aggregatedRows.slice(0, 100);
  }, [aggregatedRows]);

  const filteredRawTickets = useMemo(() => {
    return tickets.filter((t) => {
      if (t.is_simulation) return false;
      const tDate = String(t.date || '').slice(0, 10);
      if (selectedDrawId !== 'all' && t.draw_id !== selectedDrawId) return false;
      if (filterMode === 'single' && tDate !== singleDate) return false;
      if (filterMode === 'range' && (tDate < startDate || tDate > endDate)) return false;
      if (searchTerm.trim()) {
        const q = searchTerm.trim().toLowerCase();
        const clientText = formatPaletClientDisplay(t.client_name, t.client_identifier, t.id, t.ticket_number).toLowerCase();
        const combos = (t.palet_plays || []).map((p) => p.numbers).join(' ').toLowerCase();
        const matchId = t.id.toLowerCase().includes(q) || String(t.ticket_number || '').includes(q);
        if (!clientText.includes(q) && !combos.includes(q) && !matchId && !String(t.vendor_id).toLowerCase().includes(q)) {
          return false;
        }
      }
      return true;
    });
  }, [tickets, selectedDrawId, filterMode, singleDate, startDate, endDate, searchTerm]);

  const totalRawPages = Math.max(1, Math.ceil(filteredRawTickets.length / rawPageSize));
  const pagedRawTickets = useMemo(() => {
    const startIdx = (rawPage - 1) * rawPageSize;
    return filteredRawTickets.slice(startIdx, startIdx + rawPageSize);
  }, [filteredRawTickets, rawPage]);

  const periodTotals = useMemo(() => {
    const validTks = filteredRawTickets.filter((t) => t.status !== 'cancelled');
    const cancelledTks = filteredRawTickets.filter((t) => t.status === 'cancelled');
    const totalUsd = aggregatedRows.reduce((s, r) => s + r.totalDollars, 0);
    const totalUnits = aggregatedRows.reduce((s, r) => s + r.totalQuantity, 0);
    const totalTimesSold = aggregatedRows.reduce((s, r) => s + r.timesSold, 0);
    const twoOrMoreCount = aggregatedRows.filter((r) => r.highlightYellow).length;
    const paidPrizesUsd = payouts
      .filter((p) => selectedDrawId === 'all' || p.draw_id === selectedDrawId)
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);
    return {
      validTicketsCount: validTks.length,
      cancelledTicketsCount: cancelledTks.length,
      uniqueCombinations: aggregatedRows.length,
      totalUsd,
      totalUnits,
      totalTimesSold,
      twoOrMoreCount,
      paidPrizesUsd,
    };
  }, [filteredRawTickets, aggregatedRows, payouts, selectedDrawId]);

  const drawSummaryReport = useMemo(() => {
    const map = new Map<string, { drawId: string; drawName: string; tickets: number; units: number; usd: number; prizesPaid: number; uniqueCombos: number; twoPlusCombos: number }>();
    aggregatedRows.forEach((row) => {
      const curr = map.get(row.drawId) || {
        drawId: row.drawId,
        drawName: row.drawName,
        tickets: 0,
        units: 0,
        usd: 0,
        prizesPaid: 0,
        uniqueCombos: 0,
        twoPlusCombos: 0,
      };
      curr.units += row.totalQuantity;
      curr.usd += row.totalDollars;
      curr.uniqueCombos += 1;
      if (row.highlightYellow) curr.twoPlusCombos += 1;
      map.set(row.drawId, curr);
    });
    filteredRawTickets
      .filter((t) => t.status !== 'cancelled')
      .forEach((t) => {
        const lot = store.lotteriesMaster.find((l) => l.id === t.draw_id);
        const drawName = t.draw_name || (lot ? buildRealDrawTabName(lot) : t.draw_id);
        const curr = map.get(t.draw_id) || {
          drawId: t.draw_id,
          drawName,
          tickets: 0,
          units: 0,
          usd: 0,
          prizesPaid: 0,
          uniqueCombos: 0,
          twoPlusCombos: 0,
        };
        curr.tickets += 1;
        if (t.palet_payout) {
          curr.prizesPaid += Number(t.palet_payout.amount || 0);
        }
        map.set(t.draw_id, curr);
      });
    return Array.from(map.values()).sort((a, b) => b.usd - a.usd);
  }, [aggregatedRows, filteredRawTickets, store.lotteriesMaster]);

  if (!canManageGlobalPalets) {
    return (
      <div style={{ padding: '2.5rem', textAlign: 'center' }}>
        <h3 style={{ color: '#dc2626', fontWeight: 900 }}>⛔ Acceso Restringido</h3>
        <p style={{ color: '#64748b', maxWidth: 460, margin: '0.5rem auto' }}>
          Solo el <strong>Administrador Principal</strong> o un Sub-Administrador expresamente autorizado puede acceder a la configuración global del módulo PALETS.
        </p>
      </div>
    );
  }

  const handleToggleDraw = async (drawId: string, nextEnabled: boolean) => {
    setBusyAction(`draw:${drawId}`);
    setStatusBanner(null);
    try {
      await togglePaletDrawAdmin(drawId, nextEnabled, adminUser, adminPass);
      await loadAll();
      setStatusBanner({
        type: 'ok',
        text: nextEnabled
          ? 'Sorteo habilitado para PALETS. Su historial se mantiene intacto y se encoló la creación/reutilización de su pestaña en Google Sheets.'
          : 'Sorteo deshabilitado para nuevas ventas de PALETS. Todos sus registros e historial se conservaron intactos.',
      });
    } catch (err: unknown) {
      setStatusBanner({ type: 'err', text: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction('settings');
    setStatusBanner(null);
    try {
      await updatePaletSettingsAdmin(adminUser, adminPass, {
        unitPrice: PALET_FIXED_UNIT_PRICE,
        prizeFirstSecond: parseFloat(prizeFirstSecond) || 1000,
        prizeSecondFirst: parseFloat(prizeSecondFirst) || 1000,
        prizeSecondThird: parseFloat(prizeSecondThird) || 200,
        prizeThirdSecond: parseFloat(prizeThirdSecond) || 200,
        vendorCommissionPct: parseFloat(vendorCommissionPct) || 0,
        minAppVersion: parseInt(minAppVersion, 10) || 2,
      });
      await loadAll();
      setStatusBanner({
        type: 'ok',
        text: 'Configuración centralizada de PALETS ($1.00 fijo y premios ordenados) guardada en el servidor.',
      });
    } catch (err: unknown) {
      setStatusBanner({ type: 'err', text: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelTicket = async (ticket: PaletTicketRecord) => {
    const ref = ticket.ticket_number ? `#${ticket.ticket_number}` : ticket.id.split('-')[0].toUpperCase();
    const reason = window.prompt(
      `¿Confirmas ANULAR el ticket de PALETS ${ref} ($${Number(ticket.total_amount).toFixed(2)})?\n\nEl registro original NO será eliminado (se conservará para auditoría), los totales se recalcularán y el resaltado amarillo se actualizará automáticamente.`,
      'Anulación administrativa'
    );
    if (reason === null) return;

    setBusyAction(`cancel:${ticket.id}`);
    setStatusBanner(null);
    try {
      await cancelPaletSaleAdmin(ticket.id, adminUser, adminPass, reason);
      await loadAll();
      setStatusBanner({
        type: 'ok',
        text: `Ticket PALETS ${ref} marcado como ANULADO. Totales, resaltados y sincronización a Google Sheets actualizados.`,
      });
    } catch (err: unknown) {
      setStatusBanner({ type: 'err', text: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevertPayout = async (ticket: PaletTicketRecord) => {
    const ref = ticket.ticket_number ? `#${ticket.ticket_number}` : ticket.id.split('-')[0].toUpperCase();
    if (!window.confirm(`¿Confirmas REVERTIR el pago de premio del ticket PALETS ${ref}?`)) return;
    setBusyAction(`revert:${ticket.id}`);
    setStatusBanner(null);
    try {
      await revertPaletPayoutAdmin(ticket.id, adminUser, adminPass);
      await loadAll();
      setStatusBanner({ type: 'ok', text: `Pago de premio PALETS ${ref} revertido correctamente.` });
    } catch (err: unknown) {
      setStatusBanner({ type: 'err', text: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleReprintTicket = async (ticket: PaletTicketRecord) => {
    setBusyAction(`print:${ticket.id}`);
    try {
      await incrementPaletReprint(ticket.id).catch(() => {});
      const text = buildPaletTicketPrintText(ticket, {
        ticketHeader: store.ticketHeader,
        ticketFooter: store.ticketFooter,
        settings,
        isReprint: true,
      });
      await printPaletText(text);
      await loadAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportExcel = async () => {
    setBusyAction('excel');
    try {
      const rangeText =
        filterMode === 'single'
          ? singleDate
          : filterMode === 'range'
          ? `${startDate}_a_${endDate}`
          : 'Todos_los_registros';
      const drawText =
        selectedDrawId === 'all'
          ? 'Todos_Sorteos'
          : (mergedDraws.find((d) => d.lottery.id === selectedDrawId)?.sheetTabName || selectedDrawId).replace(/\s+/g, '_');

      await downloadPaletExcel(aggregatedRows, `PALETS_${drawText}_${rangeText}.xlsx`, {
        title: 'CONTROL GENERAL DE PALETS',
        filterLabel: `${drawText} · ${rangeText}${onlyTwoOrMore ? ' · Solo 2+ ventas' : ''}`,
      });
      setStatusBanner({
        type: 'ok',
        text: `Excel (.xlsx) descargado con ${aggregatedRows.length} combinaciones reales (sin truncamiento).`,
      });
    } catch (err: unknown) {
      setStatusBanner({ type: 'err', text: 'Error generando archivo Excel: ' + getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveSheetsConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction('sheets-cfg');
    setStatusBanner(null);
    try {
      const resolvedId = extractGoogleSpreadsheetId(spreadsheetIdInput, spreadsheetUrlInput);
      const resolvedUrl = spreadsheetUrlInput.trim() || (resolvedId ? `https://docs.google.com/spreadsheets/d/${resolvedId}` : '');
      await updatePaletSheetsConfigAdmin(adminUser, adminPass, {
        documentName: docNameInput || 'CONTROL GENERAL DE PALETS',
        spreadsheetId: resolvedId,
        spreadsheetUrl: resolvedUrl,
        autoSyncEnabled: autoSyncInput,
      });
      await loadAll();
      setStatusBanner({ type: 'ok', text: 'Configuración del documento Google Sheets actualizada.' });
    } catch (err: unknown) {
      setStatusBanner({ type: 'err', text: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleConnectGoogleAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction('sheets-auth');
    setStatusBanner(null);
    let parsedServiceEmail: string | null = null;
    try {
      const resolvedId =
        extractGoogleSpreadsheetId(spreadsheetIdInput, spreadsheetUrlInput) ||
        sheetsStatus.spreadsheetId ||
        undefined;

      if (authModeInput === 'service_account' && serviceAccountJsonInput.trim()) {
        let parsed: { client_email?: string; private_key?: string } | null = null;
        try {
          parsed = JSON.parse(serviceAccountJsonInput.trim());
        } catch {
          throw new Error('El JSON de la Cuenta de Servicio no es válido. Verifica haber copiado todo el archivo .json desde { hasta }.');
        }
        if (!parsed?.client_email || !parsed?.private_key) {
          throw new Error('El JSON no contiene "client_email" o "private_key". Asegúrate de pegar una llave JSON de Cuenta de Servicio de Google Cloud.');
        }
        parsedServiceEmail = parsed.client_email;
      }

      await saveGoogleCredentialsServerOnly({
        adminUsername: adminUser,
        adminPassword: adminPass,
        authMode: authModeInput,
        serviceAccountJson: authModeInput === 'service_account' ? serviceAccountJsonInput.trim() : undefined,
        oauthCodeOrRefreshToken: authModeInput === 'oauth2' ? oauthTokenInput.trim() : undefined,
        documentName: docNameInput || 'CONTROL GENERAL DE PALETS',
        spreadsheetId: resolvedId,
      });
      setServiceAccountJsonInput('');
      setOauthTokenInput('');
      await loadAll();
      setStatusBanner({
        type: 'ok',
        text: 'Cuenta de Google verificada y credenciales guardadas de forma segura en el servidor (nunca expuestas al navegador/APK).',
      });
    } catch (err: unknown) {
      const rawMsg = getErrorMessage(err);
      const emailHint = parsedServiceEmail ? ` (Cuenta: ${parsedServiceEmail})` : '';
      const permissionHint = /permission|not found|forbidden|quota|caller/i.test(rawMsg)
        ? ` Asegúrate de copiar el Spreadsheet ID de tu hoja y compartirla como Editor con${emailHint || ' el client_email del JSON'}.`
        : '';
      setStatusBanner({ type: 'err', text: `${rawMsg}${permissionHint}` });
    } finally {
      setBusyAction(null);
    }
  };

  const handleManualSync = async (forceFullResync: boolean) => {
    setBusyAction(forceFullResync ? 'full-sync' : 'queue-sync');
    setStatusBanner(null);
    try {
      const res = await triggerSheetsQueueSync({
        forceFullResync,
        manual: true,
        actorUsername: adminUser,
        actorPassword: adminPass,
      });
      await loadAll();
      setStatusBanner({
        type: 'ok',
        text: forceFullResync
          ? `Resincronización completa finalizada (${res?.syncedDraws ?? 0} sorteos).`
          : `Cola procesada: ${res?.syncedCount ?? 0} sincronizados, ${res?.failedCount ?? 0} fallidos.`,
      });
    } catch (err: unknown) {
      setStatusBanner({ type: 'err', text: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const pendingSyncCount = syncQueue.filter((q) => q.status === 'pending' || q.status === 'failed' || q.status === 'processing').length;
  const syncErrorItems = syncQueue.filter((q) => q.status === 'failed' || q.last_error);

  const tabs: Array<{ id: PaletTab; label: string; icon: ReactNode }> = !isSuperAdmin
    ? [
        { id: 'sales', label: '1. Control de Ventas (Mis Vendedores)', icon: <Layers size={16} /> },
        { id: 'top', label: '2. Más Vendidas', icon: <TrendingUp size={16} /> },
        { id: 'reports', label: '3. Reportes y Excel', icon: <FileSpreadsheet size={16} /> },
      ]
    : [
        { id: 'draws', label: '1. Gestión de Sorteos', icon: <ToggleRight size={16} /> },
        { id: 'config', label: '2. Precios y Premios', icon: <DollarSign size={16} /> },
        { id: 'sales', label: '3. Control de Ventas', icon: <Layers size={16} /> },
        { id: 'top', label: '4. Más Vendidas', icon: <TrendingUp size={16} /> },
        { id: 'reports', label: '5. Reportes y Excel', icon: <FileSpreadsheet size={16} /> },
        { id: 'sheets', label: '6. Integración Google Sheets', icon: <Sheet size={16} /> },
      ];

  const showFilterBar = activeTab === 'sales' || activeTab === 'top' || activeTab === 'reports';

  return (
    <div style={{ padding: '1.5rem', backgroundColor: '#f4f7f6', minHeight: '100%', color: '#1e293b' }}>
      {/* HEADER PRINCIPAL */}
      <div
        style={{
          backgroundColor: '#17233D',
          color: '#fff',
          padding: '1.25rem 1.5rem',
          borderRadius: '12px',
          marginBottom: '1rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '1rem',
          boxShadow: '0 4px 12px rgba(23,35,61,0.15)',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '1.4rem' }}>🎯</span>
            <h2 style={{ margin: 0, fontSize: '1.35rem', fontWeight: 900, letterSpacing: '0.5px' }}>
              MÓDULO INDEPENDIENTE: PALETS
            </h2>
            <span
              style={{
                backgroundColor: '#f59e0b',
                color: '#0f172a',
                fontSize: '0.72rem',
                fontWeight: 900,
                padding: '0.2rem 0.6rem',
                borderRadius: '999px',
              }}
            >
              PRECIO FIJO: $1.00 / COMBINACIÓN
            </span>
          </div>
          <p style={{ margin: '0.35rem 0 0 0', fontSize: '0.82rem', color: '#94a3b8' }}>
            Gestión aislada de sorteos, precios, ventas válidas, premios pagados, Excel y CONTROL GENERAL DE PALETS en Google Sheets.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <button
            onClick={handleExportExcel}
            disabled={busyAction === 'excel'}
            style={{
              backgroundColor: '#16a34a',
              color: '#fff',
              border: 'none',
              borderRadius: '8px',
              padding: '0.65rem 1.1rem',
              fontWeight: 800,
              fontSize: '0.85rem',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '0.45rem',
              boxShadow: '0 2px 6px rgba(22,163,74,0.35)',
            }}
          >
            <FileSpreadsheet size={18} />
            DESCARGAR EXCEL
          </button>
          <button
            onClick={loadAll}
            disabled={loading}
            style={{
              backgroundColor: 'rgba(255,255,255,0.1)',
              color: '#fff',
              border: '1px solid rgba(255,255,255,0.2)',
              borderRadius: '8px',
              padding: '0.65rem 0.9rem',
              fontWeight: 700,
              fontSize: '0.82rem',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '0.4rem',
            }}
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} /> Actualizar
          </button>
        </div>
      </div>

      {/* BANNER DE ESTADO */}
      {statusBanner && (
        <div
          style={{
            marginBottom: '1rem',
            padding: '0.85rem 1rem',
            borderRadius: '8px',
            backgroundColor: statusBanner.type === 'ok' ? '#dcfce7' : '#fee2e2',
            border: `1px solid ${statusBanner.type === 'ok' ? '#86efac' : '#fca5a5'}`,
            color: statusBanner.type === 'ok' ? '#166534' : '#991b1b',
            fontWeight: 700,
            fontSize: '0.85rem',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.5rem',
          }}
        >
          <span>{statusBanner.text}</span>
          <button
            onClick={() => setStatusBanner(null)}
            style={{ border: 'none', background: 'transparent', cursor: 'pointer', fontWeight: 900, color: 'inherit' }}
          >
            ✕
          </button>
        </div>
      )}

      {/* NAVEGACIÓN DE LAS 6 ÁREAS DE PALETS */}
      <div
        className="no-scrollbar"
        style={{
          display: 'flex',
          gap: '0.5rem',
          flexWrap: 'wrap',
          overflowX: 'auto',
          WebkitOverflowScrolling: 'touch',
          backgroundColor: '#fff',
          padding: '0.6rem',
          borderRadius: '10px',
          border: '1px solid #e2e8f0',
          marginBottom: '1rem',
        }}
      >
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.4rem',
                padding: '0.55rem 0.9rem',
                borderRadius: '8px',
                border: 'none',
                cursor: 'pointer',
                fontWeight: isActive ? 800 : 600,
                fontSize: '0.82rem',
                backgroundColor: isActive ? '#0f766e' : '#f1f5f9',
                color: isActive ? '#fff' : '#475569',
                transition: 'all 0.15s',
              }}
            >
              {tab.icon}
              <span>{tab.label}</span>
              {tab.id === 'sheets' && pendingSyncCount > 0 && (
                <span
                  style={{
                    backgroundColor: '#f59e0b',
                    color: '#0f172a',
                    fontSize: '0.7rem',
                    fontWeight: 900,
                    padding: '0.05rem 0.4rem',
                    borderRadius: '999px',
                  }}
                >
                  {pendingSyncCount}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* BARRA DE FILTROS PARA VENTAS / TOP / REPORTES */}
      {showFilterBar && (
        <div
          style={{
            backgroundColor: '#fff',
            padding: '1rem 1.25rem',
            borderRadius: '10px',
            border: '1px solid #e2e8f0',
            marginBottom: '1rem',
            display: 'flex',
            gap: '0.85rem',
            flexWrap: 'wrap',
            alignItems: 'flex-end',
          }}
        >
          <div style={{ minWidth: '150px' }}>
            <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 800, color: '#64748b', marginBottom: '0.3rem', textTransform: 'uppercase' }}>
              Periodo
            </label>
            <select
              value={filterMode}
              onChange={(e) => setFilterMode(e.target.value as 'single' | 'range' | 'all')}
              style={{ width: '100%', padding: '0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 700, fontSize: '0.85rem' }}
            >
              <option value="single">Fecha única (PA)</option>
              <option value="range">Rango de fechas</option>
              <option value="all">Todos los registros</option>
            </select>
          </div>

          {filterMode === 'single' && (
            <div style={{ minWidth: '155px' }}>
              <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 800, color: '#64748b', marginBottom: '0.3rem', textTransform: 'uppercase' }}>
                <Calendar size={12} style={{ display: 'inline', marginRight: 4 }} />Fecha (Panamá)
              </label>
              <input
                type="date"
                value={singleDate}
                onChange={(e) => setSingleDate(e.target.value)}
                style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 700, fontSize: '0.85rem' }}
              />
            </div>
          )}

          {filterMode === 'range' && (
            <>
              <div style={{ minWidth: '150px' }}>
                <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 800, color: '#64748b', marginBottom: '0.3rem', textTransform: 'uppercase' }}>
                  Desde
                </label>
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 700, fontSize: '0.85rem' }}
                />
              </div>
              <div style={{ minWidth: '150px' }}>
                <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 800, color: '#64748b', marginBottom: '0.3rem', textTransform: 'uppercase' }}>
                  Hasta
                </label>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 700, fontSize: '0.85rem' }}
                />
              </div>
            </>
          )}

          <div style={{ flex: '1 1 190px' }}>
            <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 800, color: '#64748b', marginBottom: '0.3rem', textTransform: 'uppercase' }}>
              Sorteo
            </label>
            <select
              value={selectedDrawId}
              onChange={(e) => setSelectedDrawId(e.target.value)}
              style={{ width: '100%', padding: '0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 700, fontSize: '0.85rem' }}
            >
              <option value="all">Todos los sorteos</option>
              {mergedDraws.map((d) => (
                <option key={d.lottery.id} value={d.lottery.id}>
                  {d.sheetTabName} {d.isEnabled ? '' : '(Deshabilitado)'}
                </option>
              ))}
            </select>
          </div>

          <div style={{ flex: '1 1 180px' }}>
            <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 800, color: '#64748b', marginBottom: '0.3rem', textTransform: 'uppercase' }}>
              Buscar Combinación / Cliente / Ticket
            </label>
            <div style={{ position: 'relative' }}>
              <input
                type="text"
                placeholder="Ej. 12-34 o Cliente..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                style={{ width: '100%', padding: '0.52rem 0.52rem 0.52rem 2rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.85rem' }}
              />
              <Search size={14} style={{ position: 'absolute', left: '0.65rem', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
            </div>
          </div>

          <button
            type="button"
            onClick={() => setOnlyTwoOrMore((v) => !v)}
            style={{
              padding: '0.55rem 0.9rem',
              borderRadius: '6px',
              border: `1px solid ${onlyTwoOrMore ? '#eab308' : '#cbd5e1'}`,
              backgroundColor: onlyTwoOrMore ? '#fef08a' : '#f8fafc',
              color: onlyTwoOrMore ? '#713f12' : '#475569',
              fontWeight: 800,
              fontSize: '0.8rem',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '0.4rem',
            }}
          >
            <Filter size={14} /> Solo 2+ ventas ({periodTotals.twoOrMoreCount})
          </button>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA 1: GESTIÓN DE SORTEOS                                            */}
      {/* ===================================================================== */}
      {activeTab === 'draws' && (
        <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0' }}>
          <div style={{ marginBottom: '1rem' }}>
            <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800 }}>Gestión Individual de Sorteos para PALETS</h3>
            <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.82rem', color: '#64748b' }}>
              Habilita o deshabilita cada sorteo real del sistema para PALETS. Deshabilitar un sorteo impide nuevas ventas desde POS, APK y Backend, pero conserva intacto todo su historial y su pestaña en Google Sheets.
            </p>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '0.85rem' }}>
            {mergedDraws.map((item) => {
              const isBusy = busyAction === `draw:${item.lottery.id}`;
              return (
                <div
                  key={item.lottery.id}
                  style={{
                    border: `1px solid ${item.isEnabled ? '#86efac' : '#e2e8f0'}`,
                    backgroundColor: item.isEnabled ? '#f0fdf4' : '#f8fafc',
                    borderRadius: '10px',
                    padding: '1rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.65rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                    <div>
                      <div style={{ fontWeight: 900, fontSize: '0.98rem', color: '#0f172a' }}>{item.sheetTabName}</div>
                      <div style={{ fontSize: '0.74rem', color: '#64748b' }}>
                        ID: <code>{item.lottery.id}</code> · {formatLotteryTime(item.lottery.hour, item.lottery.minute)}
                        {!item.lottery.isActive && (
                          <span style={{ color: '#dc2626', fontWeight: 800, marginLeft: 6 }}>(Inactiva globalmente)</span>
                        )}
                      </div>
                    </div>
                    <button
                      disabled={isBusy}
                      onClick={() => handleToggleDraw(item.lottery.id, !item.isEnabled)}
                      style={{
                        border: 'none',
                        borderRadius: '999px',
                        padding: '0.35rem 0.75rem',
                        fontWeight: 800,
                        fontSize: '0.76rem',
                        cursor: isBusy ? 'wait' : 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.35rem',
                        backgroundColor: item.isEnabled ? '#16a34a' : '#cbd5e1',
                        color: item.isEnabled ? '#fff' : '#334155',
                      }}
                    >
                      {item.isEnabled ? <ToggleRight size={16} /> : <ToggleLeft size={16} />}
                      {isBusy ? 'Guardando...' : item.isEnabled ? 'HABILITADO' : 'DESHABILITADO'}
                    </button>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', color: '#475569', borderTop: '1px solid rgba(148,163,184,0.2)', paddingTop: '0.5rem' }}>
                    <span>Tickets válidos (filtro): <strong>{item.validTicketsCount}</strong></span>
                    <span>Total válido: <strong>${item.totalSalesUsd.toFixed(2)}</strong></span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA 2: CONFIGURACIÓN DE PRECIOS Y PREMIOS                             */}
      {/* ===================================================================== */}
      {activeTab === 'config' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '1rem' }}>
          <form onSubmit={handleSaveSettings} style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0' }}>
            <h3 style={{ margin: '0 0 0.35rem 0', fontSize: '1.1rem', fontWeight: 800 }}>Precio Fijo y Reglas Centralizadas</h3>
            <p style={{ margin: '0 0 1rem 0', fontSize: '0.82rem', color: '#64748b' }}>
              El servidor exige este precio unitario en toda venta de POS, APK y Administración sin afectar las modalidades tradicionales.
            </p>

            <div style={{ backgroundColor: '#fef3c7', border: '1px solid #fcd34d', borderRadius: '8px', padding: '0.9rem', marginBottom: '1rem' }}>
              <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 800, color: '#92400e', textTransform: 'uppercase' }}>
                Precio por Combinación (Fijo en Backend)
              </label>
              <div style={{ fontSize: '1.75rem', fontWeight: 900, color: '#78350f', marginTop: '0.2rem' }}>
                ${settings.unitPrice.toFixed(2)} USD
              </div>
              <span style={{ fontSize: '0.74rem', color: '#92400e' }}>
                Validado por RPC y Trigger PostgreSQL. No modificable por caché o APK antigua.
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '1rem' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 700, color: '#475569', marginBottom: 4 }}>Primero + Segundo ($)</label>
                <input type="number" step="0.01" value={prizeFirstSecond} onChange={(e) => setPrizeFirstSecond(e.target.value)} style={{ width: '100%', padding: '0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 800 }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 700, color: '#475569', marginBottom: 4 }}>Segundo + Primero ($)</label>
                <input type="number" step="0.01" value={prizeSecondFirst} onChange={(e) => setPrizeSecondFirst(e.target.value)} style={{ width: '100%', padding: '0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 800 }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 700, color: '#475569', marginBottom: 4 }}>Segundo + Tercero ($)</label>
                <input type="number" step="0.01" value={prizeSecondThird} onChange={(e) => setPrizeSecondThird(e.target.value)} style={{ width: '100%', padding: '0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 800 }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 700, color: '#475569', marginBottom: 4 }}>Tercero + Segundo ($)</label>
                <input type="number" step="0.01" value={prizeThirdSecond} onChange={(e) => setPrizeThirdSecond(e.target.value)} style={{ width: '100%', padding: '0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 800 }} />
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '1rem' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 700, color: '#475569', marginBottom: 4 }}>
                  Comisión Vendedor PALETS (%)
                </label>
                <input type="number" min={0} max={100} step="0.1" value={vendorCommissionPct} onChange={(e) => setVendorCommissionPct(e.target.value)} style={{ width: '100%', padding: '0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 800 }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 700, color: '#475569', marginBottom: 4 }}>
                  Versión mínima APK/POS
                </label>
                <input type="number" min={2} value={minAppVersion} onChange={(e) => setMinAppVersion(e.target.value)} style={{ width: '100%', padding: '0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 800 }} />
              </div>
            </div>

            <button
              type="submit"
              disabled={busyAction === 'settings'}
              style={{
                backgroundColor: '#0f766e',
                color: '#fff',
                border: 'none',
                borderRadius: '8px',
                padding: '0.7rem 1.25rem',
                fontWeight: 800,
                cursor: 'pointer',
              }}
            >
              {busyAction === 'settings' ? 'Guardando...' : 'Guardar Configuración'}
            </button>
          </form>

          <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0' }}>
            <h3 style={{ margin: '0 0 0.35rem 0', fontSize: '1.1rem', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <Trophy size={18} color="#f59e0b" /> Tabla Oficial de Premios Ordenados
            </h3>
            <p style={{ margin: '0 0 1rem 0', fontSize: '0.82rem', color: '#64748b' }}>
              Las combinaciones son ordenadas y distintas. No se intercambian, fusionan ni duplican sus premios.
            </p>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ backgroundColor: '#17233D', color: '#fff', fontSize: '0.8rem' }}>
                  <th style={{ padding: '0.75rem', textAlign: 'left' }}>Combinación</th>
                  <th style={{ padding: '0.75rem', textAlign: 'right' }}>Premio</th>
                </tr>
              </thead>
              <tbody>
                {[
                  { name: 'Primero + Segundo', val: settings.prizeFirstSecond },
                  { name: 'Segundo + Primero', val: settings.prizeSecondFirst },
                  { name: 'Segundo + Tercero', val: settings.prizeSecondThird },
                  { name: 'Tercero + Segundo', val: settings.prizeThirdSecond },
                ].map((r) => (
                  <tr key={r.name} style={{ borderBottom: '1px solid #e2e8f0' }}>
                    <td style={{ padding: '0.75rem', fontWeight: 700 }}>{r.name}</td>
                    <td style={{ padding: '0.75rem', textAlign: 'right', fontWeight: 900, color: '#15803d', fontFamily: 'monospace', fontSize: '1rem' }}>
                      ${r.val.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA 3: CONTROL DE VENTAS                                             */}
      {/* ===================================================================== */}
      {activeTab === 'sales' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {/* KPIs */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.85rem' }}>
            <div style={{ backgroundColor: '#fff', padding: '1rem', borderRadius: '10px', borderLeft: '4px solid #0284c7' }}>
              <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Tickets Válidos</div>
              <div style={{ fontSize: '1.6rem', fontWeight: 900 }}>{periodTotals.validTicketsCount}</div>
            </div>
            <div style={{ backgroundColor: '#fff', padding: '1rem', borderRadius: '10px', borderLeft: '4px solid #16a34a' }}>
              <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Total Recaudado</div>
              <div style={{ fontSize: '1.6rem', fontWeight: 900, color: '#15803d' }}>${periodTotals.totalUsd.toFixed(2)}</div>
            </div>
            <div style={{ backgroundColor: '#fff', padding: '1rem', borderRadius: '10px', borderLeft: '4px solid #eab308' }}>
              <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Comb. 2+ Ventas</div>
              <div style={{ fontSize: '1.6rem', fontWeight: 900, color: '#a16207' }}>{periodTotals.twoOrMoreCount}</div>
            </div>
            <div style={{ backgroundColor: '#fff', padding: '1rem', borderRadius: '10px', borderLeft: '4px solid #8b5cf6' }}>
              <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Premios Pagados</div>
              <div style={{ fontSize: '1.6rem', fontWeight: 900, color: '#7c3aed' }}>${periodTotals.paidPrizesUsd.toFixed(2)}</div>
            </div>
            <div style={{ backgroundColor: '#fff', padding: '1rem', borderRadius: '10px', borderLeft: '4px solid #ef4444' }}>
              <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Tickets Anulados</div>
              <div style={{ fontSize: '1.6rem', fontWeight: 900, color: '#dc2626' }}>{periodTotals.cancelledTicketsCount}</div>
            </div>
          </div>

          {/* Tabla agrupada paginada */}
          <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0', overflowX: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>Control Agrupado de Ventas PALETS ({aggregatedRows.length} combinaciones)</h3>
                <span style={{ fontSize: '0.78rem', color: '#64748b' }}>
                  Únicamente la celda de la combinación se resalta en amarillo al alcanzar 2 o más ventas válidas. Ordenado de mayor a menor.
                </span>
              </div>
              <button
                onClick={handleExportExcel}
                style={{ backgroundColor: '#16a34a', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.45rem 0.85rem', fontWeight: 800, fontSize: '0.78rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.35rem' }}
              >
                <FileSpreadsheet size={15} /> DESCARGAR EXCEL
              </button>
            </div>

            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#17233D', color: '#fff' }}>
                  <th style={{ padding: '0.7rem', textAlign: 'center' }}>Número o Combinación</th>
                  <th style={{ padding: '0.7rem', textAlign: 'center' }}>N° Tickets</th>
                  <th style={{ padding: '0.7rem', textAlign: 'center' }}>Palets Vendidos ($1)</th>
                  <th style={{ padding: '0.7rem', textAlign: 'right' }}>Total Vendido ($)</th>
                  <th style={{ padding: '0.7rem', textAlign: 'left' }}>Nombre del Sorteo</th>
                  <th style={{ padding: '0.7rem', textAlign: 'center' }}>Fecha</th>
                </tr>
              </thead>
              <tbody>
                {pagedAggregatedRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                      No hay ventas válidas de PALETS registradas para los filtros seleccionados.
                    </td>
                  </tr>
                ) : (
                  pagedAggregatedRows.map((row) => (
                    <tr key={row.key} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td
                        style={{
                          padding: '0.65rem',
                          textAlign: 'center',
                          fontFamily: 'monospace',
                          fontWeight: 900,
                          fontSize: '0.95rem',
                          backgroundColor: row.highlightYellow ? '#fef08a' : 'transparent',
                          color: row.highlightYellow ? '#713f12' : '#0f172a',
                        }}
                      >
                        {row.combination}
                      </td>
                      <td style={{ padding: '0.65rem', textAlign: 'center', fontWeight: 800 }}>{row.timesSold}</td>
                      <td style={{ padding: '0.65rem', textAlign: 'center', fontWeight: 700 }}>{row.totalQuantity}</td>
                      <td style={{ padding: '0.65rem', textAlign: 'right', fontWeight: 900, color: '#15803d', fontFamily: 'monospace' }}>
                        ${row.totalDollars.toFixed(2)}
                      </td>
                      <td style={{ padding: '0.65rem', fontWeight: 700 }}>{row.drawName}</td>
                      <td style={{ padding: '0.65rem', textAlign: 'center', color: '#475569' }}>{row.date}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>

            {totalAggPages > 1 && (
              <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '0.5rem', marginTop: '0.75rem', fontSize: '0.8rem' }}>
                <button disabled={aggPage <= 1} onClick={() => setAggPage((p) => Math.max(1, p - 1))} style={{ padding: '0.35rem 0.6rem', borderRadius: 6, border: '1px solid #cbd5e1', cursor: 'pointer' }}>
                  <ChevronLeft size={14} />
                </button>
                <span>Página <strong>{aggPage}</strong> de <strong>{totalAggPages}</strong></span>
                <button disabled={aggPage >= totalAggPages} onClick={() => setAggPage((p) => Math.min(totalAggPages, p + 1))} style={{ padding: '0.35rem 0.6rem', borderRadius: 6, border: '1px solid #cbd5e1', cursor: 'pointer' }}>
                  <ChevronRight size={14} />
                </button>
              </div>
            )}
          </div>

          {/* Historial individual de tickets PALETS con paginación real */}
          <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0', overflowX: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>
                Tickets PALETS Emitidos ({filteredRawTickets.length} total)
              </h3>
              {totalRawPages > 1 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.8rem' }}>
                  <button disabled={rawPage <= 1} onClick={() => setRawPage((p) => Math.max(1, p - 1))} style={{ padding: '0.35rem 0.6rem', borderRadius: 6, border: '1px solid #cbd5e1', cursor: 'pointer' }}>
                    <ChevronLeft size={14} />
                  </button>
                  <span>Página <strong>{rawPage}</strong> de <strong>{totalRawPages}</strong></span>
                  <button disabled={rawPage >= totalRawPages} onClick={() => setRawPage((p) => Math.min(totalRawPages, p + 1))} style={{ padding: '0.35rem 0.6rem', borderRadius: 6, border: '1px solid #cbd5e1', cursor: 'pointer' }}>
                    <ChevronRight size={14} />
                  </button>
                </div>
              )}
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', color: '#475569', borderBottom: '2px solid #e2e8f0' }}>
                  <th style={{ padding: '0.65rem', textAlign: 'left' }}>Ticket</th>
                  <th style={{ padding: '0.65rem', textAlign: 'left' }}>Fecha / Hora (PA)</th>
                  <th style={{ padding: '0.65rem', textAlign: 'left' }}>Cliente</th>
                  <th style={{ padding: '0.65rem', textAlign: 'left' }}>Combinaciones</th>
                  <th style={{ padding: '0.65rem', textAlign: 'right' }}>Total</th>
                  <th style={{ padding: '0.65rem', textAlign: 'left' }}>Operador / Origen</th>
                  <th style={{ padding: '0.65rem', textAlign: 'center' }}>Estado</th>
                  <th style={{ padding: '0.65rem', textAlign: 'center' }}>Acción</th>
                </tr>
              </thead>
              <tbody>
                {pagedRawTickets.map((t) => {
                  const isCancelled = t.status === 'cancelled';
                  const isPaid = t.status === 'paid';
                  const clientDisplay = formatPaletClientDisplay(t.client_name, t.client_identifier, t.id, t.ticket_number);
                  const lot = store.lotteriesMaster.find((l) => l.id === t.draw_id);
                  const drawLabel = t.draw_name || (lot ? buildRealDrawTabName(lot) : t.draw_id);
                  return (
                    <tr
                      key={t.id}
                      style={{
                        borderBottom: '1px solid #f1f5f9',
                        backgroundColor: isCancelled ? '#fef2f2' : isPaid ? '#f0fdf4' : '#fff',
                        opacity: isCancelled ? 0.78 : 1,
                      }}
                    >
                      <td style={{ padding: '0.65rem', fontFamily: 'monospace', fontWeight: 800 }}>
                        #{t.ticket_number || t.id.split('-')[0].toUpperCase()}
                        <div style={{ fontSize: '0.7rem', color: '#64748b', fontFamily: 'sans-serif' }}>{drawLabel}</div>
                      </td>
                      <td style={{ padding: '0.65rem' }}>
                        <div>{String(t.date).slice(0, 10)}</div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                          {formatPanamaTime(t.created_at, false)}
                        </div>
                      </td>
                      <td style={{ padding: '0.65rem', fontWeight: 700 }}>{clientDisplay}</td>
                      <td style={{ padding: '0.65rem', fontFamily: 'monospace', fontWeight: 700 }}>
                        {(t.palet_plays || [])
                          .map((p) => `${p.numbers} (${p.quantity || p.amount}u)`)
                          .join(', ')}
                      </td>
                      <td style={{ padding: '0.65rem', textAlign: 'right', fontWeight: 900, color: isCancelled ? '#dc2626' : '#15803d' }}>
                        ${Number(t.total_amount).toFixed(2)}
                      </td>
                      <td style={{ padding: '0.65rem' }}>
                        <strong>{t.vendor_id}</strong> <span style={{ color: '#64748b', fontSize: '0.72rem' }}>({t.source || 'POS'})</span>
                      </td>
                      <td style={{ padding: '0.65rem', textAlign: 'center' }}>
                        {isCancelled ? (
                          <span style={{ backgroundColor: '#fee2e2', color: '#dc2626', padding: '0.2rem 0.5rem', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 800 }}>
                            ANULADA
                          </span>
                        ) : isPaid ? (
                          <div>
                            <span style={{ backgroundColor: '#dbeafe', color: '#1d4ed8', padding: '0.2rem 0.5rem', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 800 }}>
                              PAGADA
                            </span>
                            {t.palet_payout && (
                              <div style={{ fontSize: '0.7rem', color: '#15803d', fontWeight: 800 }}>
                                ${Number(t.palet_payout.amount).toFixed(2)}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span style={{ backgroundColor: '#dcfce7', color: '#15803d', padding: '0.2rem 0.5rem', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 800 }}>
                            VÁLIDA
                          </span>
                        )}
                      </td>
                      <td style={{ padding: '0.65rem', textAlign: 'center' }}>
                        <div style={{ display: 'flex', gap: '0.3rem', justifyContent: 'center', flexWrap: 'wrap' }}>
                          <button
                            onClick={() => setViewingTicket(t)}
                            style={{ backgroundColor: '#f8fafc', color: '#334155', border: '1px solid #cbd5e1', borderRadius: '6px', padding: '0.28rem 0.5rem', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 3 }}
                          >
                            <Eye size={12} /> Detalles
                          </button>
                          <button
                            onClick={() => handleReprintTicket(t)}
                            disabled={busyAction === `print:${t.id}`}
                            style={{ backgroundColor: '#eff6ff', color: '#2563eb', border: '1px solid #bfdbfe', borderRadius: '6px', padding: '0.28rem 0.5rem', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 3 }}
                          >
                            <Printer size={12} /> Reimprimir
                          </button>
                          {isPaid && (
                            <button
                              onClick={() => handleRevertPayout(t)}
                              disabled={busyAction === `revert:${t.id}`}
                              style={{ backgroundColor: '#fff7ed', color: '#c2410c', border: '1px solid #fdba74', borderRadius: '6px', padding: '0.28rem 0.5rem', fontSize: '0.72rem', fontWeight: 800, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 3 }}
                            >
                              <RotateCcw size={12} /> Revertir Pago
                            </button>
                          )}
                          {!isCancelled && !isPaid && (
                            <button
                              onClick={() => handleCancelTicket(t)}
                              disabled={busyAction === `cancel:${t.id}`}
                              style={{ backgroundColor: '#fee2e2', color: '#dc2626', border: '1px solid #fca5a5', borderRadius: '6px', padding: '0.28rem 0.5rem', fontSize: '0.72rem', fontWeight: 800, cursor: 'pointer' }}
                            >
                              Anular
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA 4: COMBINACIONES MÁS VENDIDAS                                    */}
      {/* ===================================================================== */}
      {activeTab === 'top' && (
        <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0', overflowX: 'auto' }}>
          <h3 style={{ margin: '0 0 0.35rem 0', fontSize: '1.1rem', fontWeight: 800 }}>Combinaciones Más Vendidas (Ranking en Tiempo Real)</h3>
          <p style={{ margin: '0 0 1rem 0', fontSize: '0.82rem', color: '#64748b' }}>
            Se actualiza automáticamente cuando se registran o anulan ventas. Mostrando Top {topCombinations.length} de {aggregatedRows.length} combinaciones reales.
          </p>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.86rem' }}>
            <thead>
              <tr style={{ backgroundColor: '#17233D', color: '#fff' }}>
                <th style={{ padding: '0.7rem', textAlign: 'center' }}>#</th>
                <th style={{ padding: '0.7rem', textAlign: 'center' }}>Combinación</th>
                <th style={{ padding: '0.7rem', textAlign: 'center' }}>N° Tickets</th>
                <th style={{ padding: '0.7rem', textAlign: 'center' }}>Palets Vendidos ($1)</th>
                <th style={{ padding: '0.7rem', textAlign: 'right' }}>Total Recaudado</th>
                <th style={{ padding: '0.7rem', textAlign: 'left' }}>Sorteo</th>
                <th style={{ padding: '0.7rem', textAlign: 'center' }}>Fecha</th>
                <th style={{ padding: '0.7rem', textAlign: 'left' }}>Clientes</th>
              </tr>
            </thead>
            <tbody>
              {topCombinations.map((row, idx) => (
                <tr key={row.key} style={{ borderBottom: '1px solid #f1f5f9' }}>
                  <td style={{ padding: '0.65rem', textAlign: 'center', fontWeight: 800, color: '#64748b' }}>{idx + 1}</td>
                  <td
                    style={{
                      padding: '0.65rem',
                      textAlign: 'center',
                      fontFamily: 'monospace',
                      fontWeight: 900,
                      fontSize: '0.98rem',
                      backgroundColor: row.highlightYellow ? '#fef08a' : 'transparent',
                      color: row.highlightYellow ? '#713f12' : '#0f172a',
                    }}
                  >
                    {row.combination}
                  </td>
                  <td style={{ padding: '0.65rem', textAlign: 'center', fontWeight: 800 }}>{row.timesSold}</td>
                  <td style={{ padding: '0.65rem', textAlign: 'center', fontWeight: 700 }}>{row.totalQuantity}</td>
                  <td style={{ padding: '0.65rem', textAlign: 'right', fontWeight: 900, color: '#15803d', fontFamily: 'monospace' }}>
                    ${row.totalDollars.toFixed(2)}
                  </td>
                  <td style={{ padding: '0.65rem', fontWeight: 700 }}>{row.drawName}</td>
                  <td style={{ padding: '0.65rem', textAlign: 'center' }}>{row.date}</td>
                  <td style={{ padding: '0.65rem', fontSize: '0.78rem', color: '#475569' }}>{row.clients.join(', ')}</td>
                </tr>
              ))}
              {topCombinations.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                    Sin ventas registradas para mostrar en el ranking.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA 5: REPORTES Y DESCARGA DE EXCEL                                  */}
      {/* ===================================================================== */}
      {activeTab === 'reports' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div
            style={{
              backgroundColor: '#fff',
              borderRadius: '10px',
              padding: '1.25rem',
              border: '1px solid #e2e8f0',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '1rem',
            }}
          >
            <div>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800 }}>Reportes y Cierre de PALETS</h3>
              <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.82rem', color: '#64748b' }}>
                Exporta a Excel (.xlsx) con encabezados, formato monetario, filtros automáticos, orden descendente y resaltado amarillo para combinaciones con 2+ ventas válidas.
              </p>
            </div>
            <button
              onClick={handleExportExcel}
              disabled={busyAction === 'excel'}
              style={{
                backgroundColor: '#16a34a',
                color: '#fff',
                border: 'none',
                borderRadius: '8px',
                padding: '0.75rem 1.35rem',
                fontWeight: 900,
                fontSize: '0.9rem',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
              }}
            >
              <FileSpreadsheet size={20} /> DESCARGAR EXCEL
            </button>
          </div>

          <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0', overflowX: 'auto' }}>
            <h4 style={{ margin: '0 0 0.85rem 0', fontWeight: 800 }}>Resumen Financiero por Sorteo</h4>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#17233D', color: '#fff' }}>
                  <th style={{ padding: '0.7rem', textAlign: 'left' }}>Sorteo</th>
                  <th style={{ padding: '0.7rem', textAlign: 'center' }}>Tickets Válidos</th>
                  <th style={{ padding: '0.7rem', textAlign: 'center' }}>Comb. Únicas</th>
                  <th style={{ padding: '0.7rem', textAlign: 'center' }}>2+ Ventas</th>
                  <th style={{ padding: '0.7rem', textAlign: 'center' }}>Unidades ($1.00)</th>
                  <th style={{ padding: '0.7rem', textAlign: 'right' }}>Total Recaudado</th>
                  <th style={{ padding: '0.7rem', textAlign: 'right' }}>Premios Pagados</th>
                  <th style={{ padding: '0.7rem', textAlign: 'right' }}>Balance Neto</th>
                </tr>
              </thead>
              <tbody>
                {drawSummaryReport.map((d) => (
                  <tr key={d.drawId} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.65rem', fontWeight: 800 }}>{d.drawName}</td>
                    <td style={{ padding: '0.65rem', textAlign: 'center' }}>{d.tickets}</td>
                    <td style={{ padding: '0.65rem', textAlign: 'center' }}>{d.uniqueCombos}</td>
                    <td style={{ padding: '0.65rem', textAlign: 'center', fontWeight: 800, color: '#a16207' }}>{d.twoPlusCombos}</td>
                    <td style={{ padding: '0.65rem', textAlign: 'center', fontWeight: 700 }}>{d.units}</td>
                    <td style={{ padding: '0.65rem', textAlign: 'right', fontWeight: 900, color: '#15803d', fontFamily: 'monospace' }}>
                      ${d.usd.toFixed(2)}
                    </td>
                    <td style={{ padding: '0.65rem', textAlign: 'right', fontWeight: 800, color: '#dc2626', fontFamily: 'monospace' }}>
                      -${d.prizesPaid.toFixed(2)}
                    </td>
                    <td style={{ padding: '0.65rem', textAlign: 'right', fontWeight: 900, color: (d.usd - d.prizesPaid) >= 0 ? '#0f766e' : '#dc2626', fontFamily: 'monospace' }}>
                      ${(d.usd - d.prizesPaid).toFixed(2)}
                    </td>
                  </tr>
                ))}
                {drawSummaryReport.length === 0 && (
                  <tr>
                    <td colSpan={8} style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                      No hay datos para el rango seleccionado.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0', overflowX: 'auto' }}>
            <h4 style={{ margin: '0 0 0.85rem 0', fontWeight: 800 }}>Historial de Premios Pagados PALETS (Fecha de Sorteo vs Fecha de Pago Panamá)</h4>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', color: '#475569', borderBottom: '2px solid #e2e8f0' }}>
                  <th style={{ padding: '0.6rem', textAlign: 'left' }}>Ticket</th>
                  <th style={{ padding: '0.6rem', textAlign: 'left' }}>Sorteo</th>
                  <th style={{ padding: '0.6rem', textAlign: 'center' }}>Fecha Sorteo</th>
                  <th style={{ padding: '0.6rem', textAlign: 'center' }}>Fecha Pago (PA)</th>
                  <th style={{ padding: '0.6rem', textAlign: 'left' }}>Pagado Por</th>
                  <th style={{ padding: '0.6rem', textAlign: 'left' }}>Regla</th>
                  <th style={{ padding: '0.6rem', textAlign: 'right' }}>Monto</th>
                </tr>
              </thead>
              <tbody>
                {payouts.filter((po) => selectedDrawId === 'all' || po.draw_id === selectedDrawId).map((po) => (
                  <tr key={po.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.55rem 0.6rem', fontFamily: 'monospace', fontWeight: 800 }}>
                      #{po.ticket_number || po.ticket_id.split('-')[0].toUpperCase()}
                    </td>
                    <td style={{ padding: '0.55rem 0.6rem' }}>{po.draw_name || po.draw_id}</td>
                    <td style={{ padding: '0.55rem 0.6rem', textAlign: 'center', color: '#64748b' }}>
                      {String(po.draw_date || '').slice(0, 10)}
                    </td>
                    <td style={{ padding: '0.55rem 0.6rem', textAlign: 'center', fontWeight: 700, color: '#0f766e' }}>
                      {po.paid_date || getPanamaLocalISODate(new Date(po.created_at))} {formatPanamaTime(po.created_at, false)}
                    </td>
                    <td style={{ padding: '0.55rem 0.6rem', fontWeight: 700 }}>{po.paid_by}</td>
                    <td style={{ padding: '0.55rem 0.6rem', color: '#475569' }}>{po.matched_rules}</td>
                    <td style={{ padding: '0.55rem 0.6rem', textAlign: 'right', fontWeight: 900, color: '#dc2626', fontFamily: 'monospace' }}>
                      -${Number(po.amount || 0).toFixed(2)}
                    </td>
                  </tr>
                ))}
                {payouts.filter((po) => selectedDrawId === 'all' || po.draw_id === selectedDrawId).length === 0 && (
                  <tr>
                    <td colSpan={7} style={{ padding: '1.5rem', textAlign: 'center', color: '#94a3b8' }}>
                      Sin pagos de premios PALETS en el período seleccionado.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0' }}>
            <h4 style={{ margin: '0 0 0.75rem 0', fontWeight: 800 }}>Tabla Oficial de Premios Aplicable (4 Combinaciones Ordenadas)</h4>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
              {[
                { label: 'Primero + Segundo', val: settings.prizeFirstSecond },
                { label: 'Segundo + Primero', val: settings.prizeSecondFirst },
                { label: 'Segundo + Tercero', val: settings.prizeSecondThird },
                { label: 'Tercero + Segundo', val: settings.prizeThirdSecond },
              ].map((item) => (
                <div key={item.label} style={{ padding: '0.75rem', borderRadius: '8px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontWeight: 700, fontSize: '0.85rem' }}>{item.label}</span>
                  <strong style={{ fontFamily: 'monospace', color: '#15803d', fontSize: '1rem' }}>${item.val.toLocaleString('en-US')}</strong>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA 6: INTEGRACIÓN GOOGLE SHEETS                                     */}
      {/* ===================================================================== */}
      {activeTab === 'sheets' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 900, color: '#17233D' }}>
                  INTEGRACIÓN GOOGLE SHEETS — {sheetsStatus.documentName}
                </h3>
                <span style={{ fontSize: '0.8rem', color: '#64748b', display: 'flex', alignItems: 'center', gap: '0.35rem', marginTop: 4 }}>
                  <ShieldCheck size={14} color="#16a34a" />
                  Credenciales almacenadas únicamente en el servidor (private schema / Edge Secrets). Nunca expuestas en navegador, POS ni APK.
                </span>
              </div>

              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button
                  onClick={() => handleManualSync(false)}
                  disabled={busyAction === 'queue-sync'}
                  style={{ backgroundColor: '#0284c7', color: '#fff', border: 'none', borderRadius: '8px', padding: '0.55rem 0.9rem', fontWeight: 800, fontSize: '0.8rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.35rem' }}
                >
                  <RefreshCw size={14} /> Reintentar Pendientes ({pendingSyncCount})
                </button>
                <button
                  onClick={() => handleManualSync(true)}
                  disabled={busyAction === 'full-sync'}
                  style={{ backgroundColor: '#0f766e', color: '#fff', border: 'none', borderRadius: '8px', padding: '0.55rem 0.9rem', fontWeight: 800, fontSize: '0.8rem', cursor: 'pointer' }}
                >
                  Sincronización Manual Completa
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem', marginBottom: '1rem' }}>
              <div style={{ padding: '0.85rem', borderRadius: '8px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0' }}>
                <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Estado de Conexión</div>
                <div style={{ marginTop: 4, fontWeight: 900, display: 'flex', alignItems: 'center', gap: '0.4rem', color: sheetsStatus.connectionStatus === 'connected' ? '#16a34a' : '#d97706' }}>
                  {sheetsStatus.connectionStatus === 'connected' ? <CheckCircle2 size={18} /> : <AlertTriangle size={18} />}
                  {sheetsStatus.connectionStatus === 'connected'
                    ? 'CONECTADO'
                    : sheetsStatus.connectionStatus === 'pending_credentials'
                    ? 'PENDIENTE DE CREDENCIALES'
                    : sheetsStatus.connectionStatus === 'error'
                    ? 'ERROR DE CONEXIÓN'
                    : 'NO CONFIGURADO'}
                </div>
                {sheetsStatus.connectedAccountEmail && (
                  <div style={{ fontSize: '0.74rem', color: '#475569', marginTop: 4 }}>Cuenta: {sheetsStatus.connectedAccountEmail}</div>
                )}
              </div>

              <div style={{ padding: '0.85rem', borderRadius: '8px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0' }}>
                <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Documento Google Sheets</div>
                {sheetsStatus.spreadsheetUrl ? (
                  <a
                    href={sheetsStatus.spreadsheetUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{ marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: '0.35rem', color: '#0284c7', fontWeight: 800, fontSize: '0.85rem' }}
                  >
                    Abrir {sheetsStatus.documentName} <ExternalLink size={14} />
                  </a>
                ) : (
                  <div style={{ marginTop: 4, fontSize: '0.82rem', color: '#94a3b8' }}>Sin documento vinculado</div>
                )}
              </div>

              <div style={{ padding: '0.85rem', borderRadius: '8px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0' }}>
                <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Última Sincronización (PA)</div>
                <div style={{ marginTop: 4, fontWeight: 800, fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                  <Clock size={15} color="#64748b" />
                  {sheetsStatus.lastSyncAt ? formatPanamaDateTime(sheetsStatus.lastSyncAt) : 'Nunca ejecutada'}
                </div>
                {sheetsStatus.lastError && (
                  <div style={{ marginTop: 4, fontSize: '0.74rem', color: '#dc2626', fontWeight: 700 }}>{sheetsStatus.lastError}</div>
                )}
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem' }}>
              <form onSubmit={handleSaveSheetsConfig} style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '1rem' }}>
                <h4 style={{ margin: '0 0 0.75rem 0', fontWeight: 800 }}>Configurar Documento Google Sheets</h4>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 700, color: '#475569' }}>Nombre del Documento</label>
                    <input type="text" value={docNameInput} onChange={(e) => setDocNameInput(e.target.value)} style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 700 }} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 700, color: '#475569' }}>Spreadsheet ID (opcional si el servidor lo crea)</label>
                    <input type="text" value={spreadsheetIdInput} onChange={(e) => setSpreadsheetIdInput(e.target.value)} placeholder="Ej. 1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms" style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontFamily: 'monospace', fontSize: '0.8rem' }} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 700, color: '#475569' }}>Enlace del Documento</label>
                    <input type="url" value={spreadsheetUrlInput} onChange={(e) => setSpreadsheetUrlInput(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/..." style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.8rem' }} />
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.82rem', fontWeight: 700 }}>
                    <input type="checkbox" checked={autoSyncInput} onChange={(e) => setAutoSyncInput(e.target.checked)} />
                    Sincronización automática en tiempo real activa
                  </label>
                  <button type="submit" disabled={busyAction === 'sheets-cfg'} style={{ backgroundColor: '#17233D', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.55rem 1rem', fontWeight: 800, cursor: 'pointer', alignSelf: 'flex-start' }}>
                    Guardar Documento
                  </button>
                </div>
              </form>

              <form onSubmit={handleConnectGoogleAccount} style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '1rem' }}>
                <h4 style={{ margin: '0 0 0.75rem 0', fontWeight: 800 }}>Conectar Cuenta Autorizada de Google (Solo Servidor)</h4>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 700, color: '#475569' }}>Método de Autorización</label>
                    <select value={authModeInput} onChange={(e) => setAuthModeInput(e.target.value as 'service_account' | 'oauth2')} style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 700 }}>
                      <option value="service_account">Cuenta de Servicio Google (JSON privado en servidor)</option>
                      <option value="oauth2">Token OAuth2 Autorizado (Servidor)</option>
                    </select>
                  </div>

                  {authModeInput === 'service_account' ? (
                    <div>
                      <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 700, color: '#475569' }}>JSON de Cuenta de Servicio</label>
                      <textarea
                        rows={4}
                        value={serviceAccountJsonInput}
                        onChange={(e) => setServiceAccountJsonInput(e.target.value)}
                        placeholder='{"type":"service_account","client_email":"...","private_key":"..."}'
                        style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontFamily: 'monospace', fontSize: '0.75rem' }}
                      />
                    </div>
                  ) : (
                    <div>
                      <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 700, color: '#475569' }}>OAuth2 Refresh Token</label>
                      <input
                        type="password"
                        value={oauthTokenInput}
                        onChange={(e) => setOauthTokenInput(e.target.value)}
                        placeholder="Se enviará directo al servidor y nunca volverá al cliente"
                        style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.8rem' }}
                      />
                    </div>
                  )}

                  <button type="submit" disabled={busyAction === 'sheets-auth'} style={{ backgroundColor: '#16a34a', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.55rem 1rem', fontWeight: 800, cursor: 'pointer', alignSelf: 'flex-start' }}>
                    {busyAction === 'sheets-auth' ? 'Conectando...' : 'Conectar Cuenta en Servidor'}
                  </button>
                </div>
              </form>
            </div>
          </div>

          <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '1.25rem', border: '1px solid #e2e8f0', overflowX: 'auto' }}>
            <h4 style={{ margin: '0 0 0.75rem 0', fontWeight: 800 }}>
              Cola de Sincronización y Registro de Errores ({syncQueue.length} recientes · {pendingSyncCount} pendientes · {syncErrorItems.length} con error)
            </h4>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', color: '#475569', borderBottom: '2px solid #e2e8f0' }}>
                  <th style={{ padding: '0.6rem', textAlign: 'left' }}>Evento</th>
                  <th style={{ padding: '0.6rem', textAlign: 'left' }}>Sorteo</th>
                  <th style={{ padding: '0.6rem', textAlign: 'center' }}>Estado</th>
                  <th style={{ padding: '0.6rem', textAlign: 'center' }}>Intentos</th>
                  <th style={{ padding: '0.6rem', textAlign: 'left' }}>Clave Idempotente</th>
                  <th style={{ padding: '0.6rem', textAlign: 'left' }}>Error / Última Sincronización</th>
                </tr>
              </thead>
              <tbody>
                {syncQueue.map((q) => (
                  <tr key={q.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.55rem', fontWeight: 700 }}>{q.event_type}</td>
                    <td style={{ padding: '0.55rem' }}>{q.draw_id || '—'}</td>
                    <td style={{ padding: '0.55rem', textAlign: 'center' }}>
                      {q.status === 'synced' ? (
                        <span style={{ color: '#15803d', fontWeight: 800 }}>SINCRONIZADO</span>
                      ) : q.status === 'failed' ? (
                        <span style={{ color: '#dc2626', fontWeight: 800, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                          <XCircle size={13} /> FALLIDO
                        </span>
                      ) : q.status === 'processing' ? (
                        <span style={{ color: '#0284c7', fontWeight: 800 }}>PROCESANDO</span>
                      ) : (
                        <span style={{ color: '#d97706', fontWeight: 800 }}>PENDIENTE</span>
                      )}
                    </td>
                    <td style={{ padding: '0.55rem', textAlign: 'center' }}>{q.attempts}</td>
                    <td style={{ padding: '0.55rem', fontFamily: 'monospace', fontSize: '0.72rem' }}>{q.dedupe_key}</td>
                    <td style={{ padding: '0.55rem', color: q.last_error ? '#dc2626' : '#475569' }}>
                      {q.last_error || (q.synced_at ? formatPanamaDateTime(q.synced_at) : 'En espera de sincronización')}
                    </td>
                  </tr>
                ))}
                {syncQueue.length === 0 && (
                  <tr>
                    <td colSpan={6} style={{ padding: '1.5rem', textAlign: 'center', color: '#94a3b8' }}>
                      No hay eventos en cola todavía.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {viewingTicket && (
        <PaletTicketDetailsModal
          ticket={viewingTicket}
          settings={settings}
          onClose={() => setViewingTicket(null)}
          onUpdated={loadAll}
        />
      )}
    </div>
  );
}
