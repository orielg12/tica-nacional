import { getStartOfPanamaDayUTC, getEndOfPanamaDayUTC, getPanamaLocalISODate, formatPanamaTime } from '../../utils/dateUtils';
import { isGranjitaLottery, LOTTERY_SCHEDULE } from '../../utils/lotteryRules';
import React, { useState, useEffect, useRef } from 'react';
import { supabase } from '../../utils/supabase';
import { useStore } from '../../store/useStore';
import { Calendar, ArrowRight, AlertCircle, Activity, Download, ChevronDown, ChevronUp } from 'lucide-react';
import {
  fetchPaletPayoutsScoped,
  fetchPaletSettings,
  fetchPaletTickets,
  type PaletPayoutRecord,
} from '../../services/paletService';
import {
  buildRealDrawTabName,
  formatPaletClientDisplay,
  summarizePaletsByVendorAndDraw,
  type PaletTicketRecord,
  type PaletVendorSummaryEntry,
} from '../../utils/paletRules';

export default function AdminReports() {
  const store = useStore();
  const [tickets, setTickets] = useState<any[]>([]);
  const [payouts, setPayouts] = useState<any[]>([]);
  const [covers, setCovers] = useState<any[]>([]);
  const [paletTickets, setPaletTickets] = useState<PaletTicketRecord[]>([]);
  const [paletPayouts, setPaletPayouts] = useState<PaletPayoutRecord[]>([]);
  const [paletCommissionPct, setPaletCommissionPct] = useState(0);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  
  // Debounce ref para agrupar múltiples eventos Realtime y evitar recargas masivas
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  
  // Rango de fechas por defecto a Hoy (Panamá)
  const [startDate, setStartDate] = useState(getPanamaLocalISODate());
  const [endDate, setEndDate] = useState(getPanamaLocalISODate());
  const [selectedVendor, setSelectedVendor] = useState<string>('all');
  const [selectedModality, setSelectedModality] = useState<'all' | 'traditional' | '0.20' | '0.25' | 'palets'>('all');
  const [selectedGranjita, setSelectedGranjita] = useState<'all' | 'no_granjita' | 'only_granjita'>('all');
  const [expandedVendor, setExpandedVendor] = useState<string | null>(null);

  const currentUser = store.currentUser;
  const isSubAdmin = currentUser?.isSubAdmin;
  const subAdminVendorIds = isSubAdmin
    ? store.users
        .filter(u => u.parentAdminId === currentUser?.username)
        .map(u => u.username)
        .concat(currentUser?.username || '')
    : null;

  const fetchGlobalSales = async () => {
    setLoading(true);
    setFetchError(null);
    try {
      const rangeStartUTC = getStartOfPanamaDayUTC(startDate);
      const rangeEndUTC = getEndOfPanamaDayUTC(endDate);

      // 1. Traer tickets sin join anidado para evitar statement timeout (57014) en rangos largos
      const allTicketsData: any[] = [];
      let from = 0;
      const step = 1000;
      while (true) {
        let query = supabase
          .from('tickets')
          .select('id, created_at, vendor_id, client_name, total_amount, status')
          .gte('created_at', rangeStartUTC)
          .lte('created_at', rangeEndUTC)
          .order('created_at', { ascending: false })
          .range(from, from + step - 1);

        if (subAdminVendorIds && subAdminVendorIds.length > 0) {
          query = query.in('vendor_id', subAdminVendorIds);
        }

        const { data, error } = await query;
        if (error) {
          throw new Error(`Error al consultar tickets: ${error.message}`);
        }
        if (!data || data.length === 0) break;
        allTicketsData.push(...data);
        if (data.length < step) break;
        from += step;
      }

      const { data: coversData, error: coversErr } = await supabase
        .from('covers')
        .select('excess_amount')
        .gte('created_at', rangeStartUTC)
        .lte('created_at', rangeEndUTC);
      if (coversErr) {
        console.warn('Error cargando covers:', coversErr);
      }

      if (allTicketsData.length > 0) {
        const ticketIds = allTicketsData.map(t => t.id);

        // 2. Cargar ticket_numbers por lotes pequeños (evita timeout y truncamiento de 1000 filas)
        const tnMap: Record<string, Array<{ amount: number; draw_id: string; number_played: string }>> = {};
        const tnChunkSize = 40;
        const tnChunks: string[][] = [];
        for (let i = 0; i < ticketIds.length; i += tnChunkSize) {
          tnChunks.push(ticketIds.slice(i, i + tnChunkSize));
        }

        const concurrency = 6;
        for (let i = 0; i < tnChunks.length; i += concurrency) {
          const batch = tnChunks.slice(i, i + concurrency);
          await Promise.all(
            batch.map(async (chunk) => {
              let offset = 0;
              const pageSize = 1000;
              while (true) {
                const { data: tnData, error: tnErr } = await supabase
                  .from('ticket_numbers')
                  .select('ticket_id, amount, draw_id, number_played')
                  .in('ticket_id', chunk)
                  .range(offset, offset + pageSize - 1);
                if (tnErr) {
                  throw new Error(`Error al consultar jugadas: ${tnErr.message}`);
                }
                if (!tnData || tnData.length === 0) break;
                (tnData as Array<{ ticket_id: string; amount: number; draw_id: string; number_played: string }>).forEach((tn) => {
                  if (!tnMap[tn.ticket_id]) tnMap[tn.ticket_id] = [];
                  tnMap[tn.ticket_id].push({
                    amount: tn.amount,
                    draw_id: tn.draw_id,
                    number_played: tn.number_played,
                  });
                });
                if (tnData.length < pageSize) break;
                offset += pageSize;
              }
            })
          );
        }

        const hydratedTickets = allTicketsData.map(t => ({
          ...t,
          ticket_numbers: tnMap[t.id] || [],
        }));
        setTickets(hydratedTickets);

        // 3. Cargar payouts por lotes con concurrencia controlada
        const payoutChunkSize = 100;
        const payoutChunks: string[][] = [];
        for (let i = 0; i < ticketIds.length; i += payoutChunkSize) {
          payoutChunks.push(ticketIds.slice(i, i + payoutChunkSize));
        }
        const allPayouts: Array<{ ticket_id: string; amount: number | string; paid_by: string | null }> = [];
        for (let i = 0; i < payoutChunks.length; i += concurrency) {
          const batch = payoutChunks.slice(i, i + concurrency);
          const results = await Promise.all(
            batch.map(chunk =>
              supabase
                .from('payouts')
                .select('ticket_id, amount, paid_by')
                .in('ticket_id', chunk)
            )
          );
          results.forEach(r => {
            if (r.error) {
              console.warn('Error cargando payouts:', r.error);
            } else if (r.data) {
              allPayouts.push(...(r.data as Array<{ ticket_id: string; amount: number | string; paid_by: string | null }>));
            }
          });
        }
        setPayouts(allPayouts);
      } else {
        setTickets([]);
        setPayouts([]);
      }

      if (coversData) {
        setCovers(coversData);
      }

      // Cargar ventas, comisión y pagos reales PALETS del rango (aislado y autenticado)
      const [pTickets, pCfg, pPayouts] = await Promise.all([
        fetchPaletTickets({ startDate, endDate }).catch(() => [] as PaletTicketRecord[]),
        fetchPaletSettings().catch(() => ({ vendorCommissionPct: 0 })),
        fetchPaletPayoutsScoped({ startDate, endDate, dateMode: 'paid_date' }).catch(() => [] as PaletPayoutRecord[]),
      ]);
      setPaletTickets(pTickets);
      setPaletCommissionPct(pCfg.vendorCommissionPct ?? 0);
      setPaletPayouts(pPayouts);
    } catch (err: unknown) {
      console.error('Error en fetchGlobalSales:', err);
      const message = err instanceof Error ? err.message : 'Error al cargar el reporte desde el servidor.';
      setFetchError(message);
    } finally {
      setLoading(false);
    }
  };

  const subAdminUsersCount = isSubAdmin ? store.users.length : 0;

  useEffect(() => {
    store.fetchUsers();
    fetchGlobalSales();

    const triggerDebouncedFetch = () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        fetchGlobalSales();
      }, 800);
    };

    // Suscripción Realtime para actualizar reportes en vivo con debounce compartido
    const channel = supabase.channel('reports-live-sync')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tickets' }, triggerDebouncedFetch)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payouts' }, triggerDebouncedFetch)
      .subscribe();

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      supabase.removeChannel(channel);
    };
  }, [startDate, endDate, subAdminUsersCount]);


  // --- CALCULOS GLOBALES ---
  // Mapa de comisiones por id o username de vendedor para búsqueda rápida
  const commissionMap: Record<string, number> = {};
  const usernameMap: Record<string, string> = {};
  store.users.forEach(u => {
     // El sistema vieja guardaba numérico, el nuevo usa username text
     if (u.username) {
         commissionMap[u.username] = u.commission;
         usernameMap[u.id.toString()] = u.username;
         usernameMap[u.username] = u.username;
     }
     commissionMap[u.id.toString()] = u.commission;
  });

  const isTicketGranjita = (t: any) =>
    (t.ticket_numbers || []).some((tn: any) => isGranjitaLottery(tn.draw_id));

  const ticketGranjitaMap: Record<string, boolean> = {};
  tickets.forEach(t => {
    ticketGranjitaMap[t.id] = isTicketGranjita(t);
  });

  // Filtramos tickets anulados
  const allActiveTickets = tickets.filter(t => t.status !== 'cancelled');
  
  // Filtrar por La Granjita / Tradicional según selección
  const activeTickets = allActiveTickets.filter(t => {
    const isGranjita = ticketGranjitaMap[t.id];
    if (selectedGranjita === 'no_granjita') return !isGranjita;
    if (selectedGranjita === 'only_granjita') return isGranjita;
    return true;
  });

  // Calcular totales de Granjita (para mostrar resumen independientemente del filtro)
  const granjitaTickets = allActiveTickets.filter(t => ticketGranjitaMap[t.id]);
  const granjitaSales = granjitaTickets.reduce((acc, t) => acc + (parseFloat(t.total_amount) || 0), 0);
  const tradSales = allActiveTickets
    .filter(t => !ticketGranjitaMap[t.id])
    .reduce((acc, t) => acc + (parseFloat(t.total_amount) || 0), 0);
  const granjitaPrizes = payouts
    .filter(p => p.ticket_id && ticketGranjitaMap[p.ticket_id])
    .reduce((acc, p) => acc + (parseFloat(p.amount) || 0), 0);

  const cancelledTickets = tickets.filter(t => {
    if (t.status !== 'cancelled') return false;
    const isG = ticketGranjitaMap[t.id];
    if (selectedGranjita === 'no_granjita') return !isG;
    if (selectedGranjita === 'only_granjita') return isG;
    return true;
  });
  const totalCancelledAmount = cancelledTickets.reduce((acc, t) => acc + (parseFloat(t.total_amount) || 0), 0);

  let globalGross = 0;
  let globalCommission = 0;
  
  let global020Ventas = 0;
  let global020Comisiones = 0;
  let global020Premios = 0;
  let global020Tickets = 0;
  
  let global025Ventas = 0;
  let global025Comisiones = 0;
  let global025Premios = 0;
  let global025Tickets = 0;
  
  // Tickets agrupados por vendedor y por lotería (Viles y USD exacto)
  const vendorTotals: Record<string, { 
    gross: number, commission: number, prizesPaid: number, ticketCount: number,
    tickets020: number, ventas020: number, premios020: number, comisiones020: number,
    tickets025: number, ventas025: number, premios025: number, comisiones025: number,
    cancelledCount: number, cancelledAmount: number,
    lotterySalesViles: Record<string, number>,
    lotterySalesUSD: Record<string, number>
  }> = {};
  
  const lotterySalesViles: Record<string, number> = {};
  const lotterySalesUSD: Record<string, number> = {};

  const initVendor = (vid: string) => {
     if (!vendorTotals[vid]) {
       vendorTotals[vid] = { 
           gross: 0, commission: 0, prizesPaid: 0, ticketCount: 0,
           tickets020: 0, ventas020: 0, premios020: 0, comisiones020: 0,
           tickets025: 0, ventas025: 0, premios025: 0, comisiones025: 0,
           cancelledCount: 0, cancelledAmount: 0,
           lotterySalesViles: {},
           lotterySalesUSD: {}
       };
     }
  };

  cancelledTickets.forEach(t => {
     const rawVid = t.vendor_id?.toString() || 'desconocido';
     const vid = usernameMap[rawVid] || rawVid;
     initVendor(vid);
     vendorTotals[vid].cancelledCount += 1;
     vendorTotals[vid].cancelledAmount += (parseFloat(t.total_amount) || 0);
  });

  activeTickets.forEach(t => {
     const amount = parseFloat(t.total_amount) || 0;
     const rawVid = t.vendor_id?.toString() || 'desconocido';
     const vid = usernameMap[rawVid] || rawVid;
     initVendor(vid);
     vendorTotals[vid].ticketCount += 1;
     
     // Determinar modalidad (0.20 vs 0.25) para calcular precio real por vil
     const tiempos = t.ticket_numbers?.reduce((acc: number, tn: any) => acc + parseFloat(tn.amount || '0'), 0) || 1;
     const isQuarterMode = (amount / tiempos) >= 0.24;
     const unitPrice = isQuarterMode ? 0.25 : 0.20;

     // Agregar a lotterySales (Viles y USD exacto por sorteo)
     t.ticket_numbers?.forEach((tn: any) => {
       const draw = tn.draw_id || 'Sin Sorteo';
       const viles = parseFloat(tn.amount) || 0;
       const isPalet = tn.number_played && String(tn.number_played).length === 4;
       const itemUsd = isPalet ? viles : (viles * unitPrice);

       lotterySalesViles[draw] = (lotterySalesViles[draw] || 0) + viles;
       lotterySalesUSD[draw] = (lotterySalesUSD[draw] || 0) + itemUsd;

       vendorTotals[vid].lotterySalesViles[draw] = (vendorTotals[vid].lotterySalesViles[draw] || 0) + viles;
       vendorTotals[vid].lotterySalesUSD[draw] = (vendorTotals[vid].lotterySalesUSD[draw] || 0) + itemUsd;
     });

     const commPerc = commissionMap[vid] || 0;
     const commAmount = amount * (commPerc / 100);

     const ticketPayouts = payouts.filter(p => p.ticket_id === t.id);
     let ticketPrize = 0;
     ticketPayouts.forEach(p => {
       ticketPrize += parseFloat(p.amount || '0');
     });

     vendorTotals[vid].prizesPaid += ticketPrize;

     if (isQuarterMode) {
        global025Ventas += amount;
        global025Comisiones += commAmount;
        global025Premios += ticketPrize;
        global025Tickets += 1;
        vendorTotals[vid].tickets025 += 1;
        vendorTotals[vid].ventas025 += amount;
        vendorTotals[vid].comisiones025 += commAmount;
        vendorTotals[vid].premios025 += ticketPrize;
     } else {
        global020Ventas += amount;
        global020Comisiones += commAmount;
        global020Premios += ticketPrize;
        global020Tickets += 1;
        vendorTotals[vid].tickets020 += 1;
        vendorTotals[vid].ventas020 += amount;
        vendorTotals[vid].comisiones020 += commAmount;
        vendorTotals[vid].premios020 += ticketPrize;
     }
     
     globalGross += amount;
     globalCommission += commAmount;

     vendorTotals[vid].gross += amount;
     vendorTotals[vid].commission += commAmount;
  });

  // Calcular la Utilidad Neta Real Global (respetando filtro Granjita)
  const filteredPayouts = payouts.filter(p => {
    const isG = Boolean(p.ticket_id && ticketGranjitaMap[p.ticket_id]);
    if (selectedGranjita === 'no_granjita') return !isG;
    if (selectedGranjita === 'only_granjita') return isG;
    return true;
  });
  const totalCovers = selectedGranjita === 'only_granjita' ? 0 : covers.reduce((acc, c) => acc + parseFloat(c.excess_amount || '0'), 0);
  const totalPayoutNet = filteredPayouts.reduce((acc, p) => acc + parseFloat(p.amount || '0'), 0);
  const globalNet = globalGross - globalCommission - totalCovers - totalPayoutNet;

  // --- VARIABLES DE VISTA (GLOBAL vs VENDEDOR SELECCIONADO) ---
  const isGlobal = selectedVendor === 'all';
  
  const baseGross = isGlobal ? globalGross : (vendorTotals[selectedVendor]?.gross || 0);
  const baseCommission = isGlobal ? globalCommission : (vendorTotals[selectedVendor]?.commission || 0);
  const basePrizes = isGlobal ? totalPayoutNet : (vendorTotals[selectedVendor]?.prizesPaid || 0);
  const baseNet = isGlobal ? globalNet : (baseGross - baseCommission - basePrizes);
  
  const baseActiveCount = isGlobal ? activeTickets.length : (vendorTotals[selectedVendor]?.ticketCount || 0);
  const baseCancelledCount = isGlobal ? cancelledTickets.length : (vendorTotals[selectedVendor]?.cancelledCount || 0);
  const baseCancelledAmount = isGlobal ? totalCancelledAmount : (vendorTotals[selectedVendor]?.cancelledAmount || 0);

  const display020Tickets = isGlobal ? global020Tickets : (vendorTotals[selectedVendor]?.tickets020 || 0);
  const display020Ventas = isGlobal ? global020Ventas : (vendorTotals[selectedVendor]?.ventas020 || 0);
  const display020Comisiones = isGlobal ? global020Comisiones : (vendorTotals[selectedVendor]?.comisiones020 || 0);
  const display020Premios = isGlobal ? global020Premios : (vendorTotals[selectedVendor]?.premios020 || 0);
  const display020Net = display020Ventas - display020Comisiones - display020Premios;

  const display025Tickets = isGlobal ? global025Tickets : (vendorTotals[selectedVendor]?.tickets025 || 0);
  const display025Ventas = isGlobal ? global025Ventas : (vendorTotals[selectedVendor]?.ventas025 || 0);
  const display025Comisiones = isGlobal ? global025Comisiones : (vendorTotals[selectedVendor]?.comisiones025 || 0);
  const display025Premios = isGlobal ? global025Premios : (vendorTotals[selectedVendor]?.premios025 || 0);
  const display025Net = display025Ventas - display025Comisiones - display025Premios;

  // --- CÁLCULO INDEPENDIENTE PALETS ($1.00 c/u) ---
  const subAdminVendorSet = subAdminVendorIds
    ? new Set(subAdminVendorIds.map((id) => id.toLowerCase()))
    : null;

  const paletSummary = summarizePaletsByVendorAndDraw(
    paletTickets,
    paletPayouts,
    paletCommissionPct,
    {
      allowedVendorsLower: subAdminVendorSet,
      selectedVendor,
      usernameMap,
    }
  );

  const activePaletTickets = paletSummary.scopedActiveTickets;
  const cancelledPaletTickets = paletSummary.scopedCancelledTickets;
  const paletUnits = paletSummary.totals.units;
  const paletGross = paletSummary.totals.gross;
  const paletCancelledAmount = paletSummary.totals.cancelledAmount;
  const paletCommission = paletSummary.totals.commission;
  const paletPrizes = paletSummary.totals.prizes;
  const paletNet = paletSummary.totals.net;

  const includePaletsInGeneral = selectedGranjita === 'all' && selectedModality === 'all';
  const showPaletSection = selectedGranjita === 'all' && (selectedModality === 'all' || selectedModality === 'palets');
  const includeTraditionalInBreakdown = selectedModality !== 'palets';

  // Lista unificada de cajeros para el filtro (tradicional + exclusivos PALETS)
  const allVendorDropdownIds = Array.from(
    new Set([
      ...Object.keys(vendorTotals),
      ...paletTickets
        .filter((pt) => !pt.is_simulation)
        .map((pt) => usernameMap[pt.vendor_id] || pt.vendor_id)
        .filter((vid) => !subAdminVendorSet || subAdminVendorSet.has(vid.toLowerCase())),
    ])
  ).sort((a, b) => a.localeCompare(b));

  // Desglose unificado por cajero/usuario (Tradicional + PALETS separados, sin duplicar)
  const combinedVendorKeys = Array.from(
    new Set([
      ...(includeTraditionalInBreakdown
        ? Object.keys(vendorTotals).filter(
            (vid) => selectedVendor === 'all' || vid.toLowerCase() === selectedVendor.toLowerCase()
          )
        : []),
      ...(showPaletSection
        ? Object.values(paletSummary.vendorMap).map((p) => p.vendorDisplay)
        : []),
    ])
  );

  const zeroTradVendor = {
    gross: 0,
    commission: 0,
    prizesPaid: 0,
    ticketCount: 0,
    tickets020: 0,
    ventas020: 0,
    premios020: 0,
    comisiones020: 0,
    tickets025: 0,
    ventas025: 0,
    premios025: 0,
    comisiones025: 0,
    cancelledCount: 0,
    cancelledAmount: 0,
    lotterySalesViles: {} as Record<string, number>,
    lotterySalesUSD: {} as Record<string, number>,
  };

  const zeroPaletVendor = (vid: string): PaletVendorSummaryEntry => ({
    vendorKey: vid.toLowerCase(),
    vendorDisplay: vid,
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
  });

  const combinedVendorRows = combinedVendorKeys
    .map((vid) => {
      const tRaw = includeTraditionalInBreakdown ? vendorTotals[vid] : undefined;
      const trad = tRaw
        ? selectedModality === '0.20'
          ? {
              ...tRaw,
              ticketCount: tRaw.tickets020,
              gross: tRaw.ventas020,
              commission: tRaw.comisiones020,
              prizesPaid: tRaw.premios020,
            }
          : selectedModality === '0.25'
            ? {
                ...tRaw,
                ticketCount: tRaw.tickets025,
                gross: tRaw.ventas025,
                commission: tRaw.comisiones025,
                prizesPaid: tRaw.premios025,
              }
            : tRaw
        : zeroTradVendor;
      const pal = showPaletSection ? paletSummary.vendorMap[vid.toLowerCase()] || zeroPaletVendor(vid) : zeroPaletVendor(vid);
      const tradNet = trad.gross - trad.commission - trad.prizesPaid;
      const totalNet = tradNet + pal.net;
      return {
        vendorId: vid,
        trad,
        palet: pal,
        tradNet,
        totalNet,
        totalGross: trad.gross + pal.gross,
        totalTickets: trad.ticketCount + pal.validTickets,
      };
    })
    .filter((row) => row.totalTickets > 0 || row.totalGross > 0 || row.trad.prizesPaid > 0 || row.palet.prizesPaid > 0 || row.trad.cancelledCount > 0 || row.palet.cancelledTickets > 0)
    .sort((a, b) => b.totalNet - a.totalNet);

  // Filtrado según la Modalidad seleccionada (all, 0.20, 0.25, palets)
  let displayGross = baseGross + (includePaletsInGeneral ? paletGross : 0);
  let displayCommission = baseCommission + (includePaletsInGeneral ? paletCommission : 0);
  let displayPrizes = basePrizes + (includePaletsInGeneral ? paletPrizes : 0);
  let displayNet = baseNet + (includePaletsInGeneral ? paletNet : 0);
  let displayActiveCount = baseActiveCount + (includePaletsInGeneral ? activePaletTickets.length : 0);

  if (selectedModality === '0.20') {
    displayGross = display020Ventas;
    displayCommission = display020Comisiones;
    displayPrizes = display020Premios;
    displayNet = display020Net;
    displayActiveCount = display020Tickets;
  } else if (selectedModality === '0.25') {
    displayGross = display025Ventas;
    displayCommission = display025Comisiones;
    displayPrizes = display025Premios;
    displayNet = display025Net;
    displayActiveCount = display025Tickets;
  } else if (selectedModality === 'palets') {
    displayGross = selectedGranjita === 'all' ? paletGross : 0;
    displayCommission = selectedGranjita === 'all' ? paletCommission : 0;
    displayPrizes = selectedGranjita === 'all' ? paletPrizes : 0;
    displayNet = selectedGranjita === 'all' ? paletNet : 0;
    displayActiveCount = selectedGranjita === 'all' ? activePaletTickets.length : 0;
  }

  const displayCancelledCount =
    selectedModality === 'palets'
      ? (selectedGranjita === 'all' ? cancelledPaletTickets.length : 0)
      : selectedModality === 'all' || selectedModality === 'traditional'
        ? baseCancelledCount + (includePaletsInGeneral ? cancelledPaletTickets.length : 0)
        : 0;
  const displayCancelledAmount =
    selectedModality === 'palets'
      ? (selectedGranjita === 'all' ? paletCancelledAmount : 0)
      : selectedModality === 'all' || selectedModality === 'traditional'
        ? baseCancelledAmount + (includePaletsInGeneral ? paletCancelledAmount : 0)
        : 0;
  const displayTotalIssued = displayActiveCount + displayCancelledCount;

  const currentLotteryViles = isGlobal ? lotterySalesViles : (vendorTotals[selectedVendor]?.lotterySalesViles || {});
  const currentLotteryUSD = isGlobal ? lotterySalesUSD : (vendorTotals[selectedVendor]?.lotterySalesUSD || {});

  const traditionalTopLotteries = includeTraditionalInBreakdown
    ? Object.keys(currentLotteryViles).map((draw) => {
        const lotteryConfig = store.lotteriesMaster.find((l) => l.id === draw) || LOTTERY_SCHEDULE.find((l) => l.id === draw);
        const name = lotteryConfig
          ? `${lotteryConfig.name} ${lotteryConfig.hour > 12 ? lotteryConfig.hour - 12 : lotteryConfig.hour === 0 ? 12 : lotteryConfig.hour}:${lotteryConfig.minute.toString().padStart(2, '0')} ${lotteryConfig.hour >= 12 ? 'PM' : 'AM'}`
          : draw;
        return {
          id: draw,
          name,
          viles: currentLotteryViles[draw] || 0,
          usd: currentLotteryUSD[draw] || 0,
          isPalet: false,
        };
      })
    : [];

  const paletTopLotteries = showPaletSection
    ? Object.keys(paletSummary.drawUnits).map((drawId) => {
        const lotteryConfig = store.lotteriesMaster.find((l) => l.id === drawId) || LOTTERY_SCHEDULE.find((l) => l.id === drawId);
        const baseName = lotteryConfig ? buildRealDrawTabName(lotteryConfig) : drawId;
        return {
          id: `palet:${drawId}`,
          name: `${baseName}`,
          viles: paletSummary.drawUnits[drawId] || 0,
          usd: paletSummary.drawUsd[drawId] || 0,
          isPalet: true,
        };
      })
    : [];

  const sortedLotteries = [...traditionalTopLotteries, ...paletTopLotteries].sort((a, b) => b.usd - a.usd);

  const handleExportCSV = () => {
     let csvContent = "data:text/csv;charset=utf-8,\uFEFF";
     csvContent += "ID Vendedor;Comision Trad.;Tickets Trad.;Venta Trad.;Comision Ret. Trad.;Premios Trad.;Neto Trad.;Tickets PALETS;Unidades PALETS;Venta PALETS;Comision PALETS;Premios PALETS;Neto PALETS;Total General a Entregar\n";

     let sumTradTks = 0;
     let sumTradGross = 0;
     let sumTradComm = 0;
     let sumTradPrizes = 0;
     let sumTradNet = 0;
     let sumPalTks = 0;
     let sumPalUnits = 0;
     let sumPalGross = 0;
     let sumPalComm = 0;
     let sumPalPrizes = 0;
     let sumPalNet = 0;
     let sumGrandNet = 0;

     combinedVendorRows.forEach((row) => {
       const perc = commissionMap[row.vendorId] !== undefined ? commissionMap[row.vendorId] : 0;
       const line = [
         row.vendorId,
         `${perc}%`,
         row.trad.ticketCount,
         row.trad.gross.toFixed(2),
         row.trad.commission.toFixed(2),
         row.trad.prizesPaid.toFixed(2),
         row.tradNet.toFixed(2),
         row.palet.validTickets,
         row.palet.units,
         row.palet.gross.toFixed(2),
         row.palet.commission.toFixed(2),
         row.palet.prizesPaid.toFixed(2),
         row.palet.net.toFixed(2),
         row.totalNet.toFixed(2),
       ].join(';');
       csvContent += `${line}\n`;

       sumTradTks += row.trad.ticketCount;
       sumTradGross += row.trad.gross;
       sumTradComm += row.trad.commission;
       sumTradPrizes += row.trad.prizesPaid;
       sumTradNet += row.tradNet;
       sumPalTks += row.palet.validTickets;
       sumPalUnits += row.palet.units;
       sumPalGross += row.palet.gross;
       sumPalComm += row.palet.commission;
       sumPalPrizes += row.palet.prizesPaid;
       sumPalNet += row.palet.net;
       sumGrandNet += row.totalNet;
     });

     csvContent += `\nTOTALES;;${sumTradTks};${sumTradGross.toFixed(2)};${sumTradComm.toFixed(2)};${sumTradPrizes.toFixed(2)};${sumTradNet.toFixed(2)};${sumPalTks};${sumPalUnits};${sumPalGross.toFixed(2)};${sumPalComm.toFixed(2)};${sumPalPrizes.toFixed(2)};${sumPalNet.toFixed(2)};${sumGrandNet.toFixed(2)}\n`;

     const encodedUri = encodeURI(csvContent);
     const link = document.createElement("a");
     link.setAttribute("href", encodedUri);
     link.setAttribute("download", `resumen_contable_${startDate}_al_${endDate}.csv`);
     document.body.appendChild(link);
     link.click();
     try { document.body.removeChild(link); } catch (e) {}
  };

  const handleExportDetailedTicketsCSV = () => {
     let csvContent = "data:text/csv;charset=utf-8,\uFEFF";
     csvContent += "Modalidad;ID Ticket;Fecha / Hora;Vendedor;Cliente;Monto Total ($);Estado;Sorteos y Jugadas\n";

     if (includeTraditionalInBreakdown) {
       activeTickets.forEach(t => {
         const rawVid = t.vendor_id?.toString() || 'desconocido';
         const vendor = usernameMap[rawVid] || rawVid;
         if (selectedVendor !== 'all' && vendor.toLowerCase() !== selectedVendor.toLowerCase()) return;
         const dateStr = new Date(t.created_at).toLocaleString('es-PA');
         const client = (t.client_name || 'General').replace(/;/g, ',');
         const total = parseFloat(t.total_amount || '0').toFixed(2);
         const status = t.status || 'active';
         const playsSummary = (t.ticket_numbers || [])
           .map((tn: any) => `${tn.draw_id}:${tn.number_played}=${tn.amount}v`)
           .join(' | ');

         csvContent += `Tradicional;${t.id};${dateStr};${vendor};${client};${total};${status};"${playsSummary}"\n`;
       });
     }

     if (showPaletSection) {
       activePaletTickets.forEach((pt) => {
         const vendor = usernameMap[pt.vendor_id] || pt.vendor_id;
         const dateStr = `${String(pt.date || '').slice(0, 10)} ${formatPanamaTime(pt.created_at, true)} (PA)`;
         const client = formatPaletClientDisplay(pt.client_name, pt.client_identifier, pt.id, pt.ticket_number).replace(/;/g, ',');
         const total = Number(pt.total_amount || 0).toFixed(2);
         const status = pt.status || 'active';
         const drawLabel = pt.draw_name || pt.draw_id;
         const playsSummary = (pt.palet_plays || [])
           .map((pl) => `${drawLabel}:${pl.numbers}x${pl.quantity || pl.amount || 1}`)
           .join(' | ');

         csvContent += `PALETS ($1.00);#${pt.ticket_number || pt.id};${dateStr};${vendor};${client};${total};${status};"${playsSummary}"\n`;
       });
     }

     const encodedUri = encodeURI(csvContent);
     const link = document.createElement("a");
     link.setAttribute("href", encodedUri);
     link.setAttribute("download", `detalle_boletos_${startDate}_al_${endDate}.csv`);
     document.body.appendChild(link);
     link.click();
     try { document.body.removeChild(link); } catch (e) {}
  };

  return (
    <div className="rpt-root" style={{ padding: '2rem', backgroundColor: '#f4f7f6', minHeight: '100%', color: '#333' }}>
      <style>{`
        @media (max-width: 768px) {
          .rpt-root { padding: 0.75rem !important; padding-bottom: 4rem !important; }
          .rpt-header { flex-direction: column !important; align-items: flex-start !important; gap: 0.75rem !important; }
          .rpt-header-actions { width: 100% !important; flex-wrap: wrap !important; }
          .rpt-filter-bar { flex-direction: column !important; align-items: stretch !important; }
          .rpt-cards-grid { grid-template-columns: 1fr 1fr !important; gap: 0.75rem !important; }
          .rpt-money-grid { grid-template-columns: 1fr !important; gap: 0.75rem !important; }
          .rpt-modal-grid { grid-template-columns: 1fr !important; }
          .rpt-table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
          .rpt-table-wrap table { min-width: 600px; }
          .rpt-lottery-grid { grid-template-columns: 1fr !important; }
        }
        @media (max-width: 400px) {
          .rpt-root { padding: 0.5rem !important; padding-bottom: 4rem !important; }
          .rpt-cards-grid { grid-template-columns: 1fr !important; }
        }
      `}</style>
      
      {/* HEADER PAGE */}
      <div className="rpt-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#fff', padding: '1rem 1.5rem', borderRadius: '8px', boxShadow: '0 2px 4px rgba(0,0,0,0.02)', marginBottom: '1.5rem' }}>
         <div>
           <h2 style={{ margin: 0, fontSize: '1.2rem', color: '#17233D', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
             <Activity size={20} color="#3399ff" /> Panel de Utilidades Globales
           </h2>
           <span style={{ fontSize: '0.85rem', color: '#6c757d' }}>Visualiza las ventas y rendimientos de toda tu red de banqueros.</span>
         </div>
         <div className="rpt-header-actions" style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
           <button onClick={handleExportCSV} disabled={loading || combinedVendorRows.length === 0} style={{ backgroundColor: '#10b981', color: '#fff', padding: '0.6rem 1rem', borderRadius: '6px', fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '0.5rem', border: 'none', cursor: 'pointer' }}>
             <Download size={16} /> Resumen CSV
           </button>
           <button onClick={handleExportDetailedTicketsCSV} disabled={loading || ((!includeTraditionalInBreakdown || activeTickets.length === 0) && (!showPaletSection || activePaletTickets.length === 0))} style={{ backgroundColor: '#0284c7', color: '#fff', padding: '0.6rem 1rem', borderRadius: '6px', fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '0.5rem', border: 'none', cursor: 'pointer' }}>
             <Download size={16} /> Detalle Boletos CSV
           </button>
           <button onClick={fetchGlobalSales} style={{ backgroundColor: '#3399ff', color: '#fff', padding: '0.6rem 1rem', borderRadius: '6px', fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '0.5rem', border: 'none', cursor: 'pointer' }}>
             Actualizar Data
           </button>
         </div>
      </div>

      {/* FILTER BAR */}
      <div className="rpt-filter-bar" style={{ display: 'flex', gap: '1rem', backgroundColor: '#fff', padding: '1.5rem', borderRadius: '8px', boxShadow: '0 2px 4px rgba(0,0,0,0.02)', marginBottom: '1.5rem', alignItems: 'flex-end', flexWrap: 'wrap' }}>
         <div style={{ flex: 1, minWidth: '150px' }}>
            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 'bold', color: '#6c757d', marginBottom: '0.5rem' }}>Fecha Inicio</label>
            <input 
              type="date" 
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              style={{ padding: '0.8rem', borderRadius: '6px', border: '1px solid #ced4da', width: '100%', fontSize: '0.95rem' }}
            />
         </div>
         <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', paddingBottom: '0.8rem', color: '#cbd5e1' }}>
            <ArrowRight size={20} />
         </div>
         <div style={{ flex: 1, minWidth: '150px' }}>
            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 'bold', color: '#6c757d', marginBottom: '0.5rem' }}>Fecha Fin</label>
            <input 
              type="date" 
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              style={{ padding: '0.8rem', borderRadius: '6px', border: '1px solid #ced4da', width: '100%', fontSize: '0.95rem' }}
            />
         </div>
         <div style={{ flex: 1, minWidth: '150px' }}>
            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 'bold', color: '#6c757d', marginBottom: '0.5rem' }}>Cajero</label>
            <select 
              value={selectedVendor}
              onChange={(e) => setSelectedVendor(e.target.value)}
              style={{ padding: '0.8rem', borderRadius: '6px', border: '1px solid #ced4da', width: '100%', fontSize: '0.95rem', backgroundColor: '#fff', fontWeight: 'bold' }}
            >
               <option value="all">Todos los Cajeros</option>
               {allVendorDropdownIds.map(vid => (
                  <option key={vid} value={vid}>{vid}</option>
               ))}
            </select>
         </div>
         <div style={{ flex: 1, minWidth: '150px' }}>
            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 'bold', color: '#6c757d', marginBottom: '0.5rem' }}>Modalidad</label>
            <select 
              value={selectedModality}
              onChange={(e) => setSelectedModality(e.target.value as any)}
              style={{ padding: '0.8rem', borderRadius: '6px', border: '1px solid #3b82f6', width: '100%', fontSize: '0.95rem', backgroundColor: '#eff6ff', fontWeight: 'bold', color: '#1e40af' }}
            >
               <option value="all">Todas (Tradicional + PALETS)</option>
               <option value="traditional">🏛️ Solo Tradicional ($0.20 + $0.25)</option>
               <option value="0.20">Solo Modalidad $0.20</option>
               <option value="0.25">Solo Modalidad $0.25</option>
               <option value="palets">🎯 Solo PALETS ($1.00)</option>
            </select>
         </div>
         <div style={{ flex: 1, minWidth: '150px' }}>
            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 'bold', color: '#16a34a', marginBottom: '0.5rem' }}>🚜 La Granjita</label>
            <select 
              value={selectedGranjita}
              onChange={(e) => setSelectedGranjita(e.target.value as any)}
              style={{ padding: '0.8rem', borderRadius: '6px', border: '1px solid #16a34a', width: '100%', fontSize: '0.95rem', backgroundColor: '#f0fdf4', fontWeight: 'bold', color: '#166534' }}
            >
               <option value="all">🌐 Todas (Con Granjita)</option>
               <option value="no_granjita">🏛️ Sin Granjita (Solo Tradicional)</option>
               <option value="only_granjita">🚜 Solo La Granjita</option>
            </select>
         </div>
         <button 
           onClick={fetchGlobalSales}
           disabled={loading}
           style={{ padding: '0.8rem 1.5rem', height: '48px', border: 'none', backgroundColor: '#17233D', color: '#fff', borderRadius: '6px', cursor: loading ? 'not-allowed' : 'pointer', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '0.5rem' }}
         >
            <Calendar size={18} /> {loading ? 'Calculando...' : 'Filtrar Periodo'}
         </button>
      </div>

      {fetchError && (
        <div style={{ backgroundColor: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', padding: '1rem 1.25rem', borderRadius: '8px', marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.6rem', fontWeight: 600 }}>
          <AlertCircle size={20} />
          <span>{fetchError}</span>
        </div>
      )}

      {/* GLOBAL SUMMARY (OPERATIVO) */}
      <div className="rpt-cards-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '1.5rem', marginBottom: '1.5rem' }}>
         <div style={{ backgroundColor: '#fff', padding: '1.4rem', borderRadius: '8px', boxShadow: '0 2px 4px rgba(0,0,0,0.04)', borderLeft: '5px solid #3b82f6' }}>
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#64748b', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Tickets Emitidos</p>
            <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '2rem', fontWeight: 800, color: '#1e293b' }}>{displayTotalIssued}</h3>
         </div>
         <div style={{ backgroundColor: '#fff', padding: '1.4rem', borderRadius: '8px', boxShadow: '0 2px 4px rgba(0,0,0,0.04)', borderLeft: '5px solid #10b981' }}>
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#64748b', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Tickets Activos</p>
            <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '2rem', fontWeight: 800, color: '#047857' }}>{displayActiveCount}</h3>
         </div>
         <div style={{ backgroundColor: '#fff', padding: '1.4rem', borderRadius: '8px', boxShadow: '0 2px 4px rgba(0,0,0,0.04)', borderLeft: '5px solid #ef4444' }}>
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#64748b', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Tickets Anulados</p>
            <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '2rem', fontWeight: 800, color: '#ef4444' }}>{displayCancelledCount} <span style={{fontSize:'1rem', color:'#94a3b8', fontWeight: 600}}>(-${displayCancelledAmount.toFixed(2)})</span></h3>
         </div>
      </div>

      {/* GRANJITA BREAKDOWN — only shown if there are granjita tickets in the period */}
      {granjitaTickets.length > 0 && selectedGranjita === 'all' && (
        <div style={{ backgroundColor: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '10px', padding: '1.25rem 1.5rem', marginBottom: '1.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <h4 style={{ margin: 0, fontSize: '1rem', color: '#166534', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              🚜 La Granjita — Movimiento del Periodo
            </h4>
            <span style={{ fontSize: '0.78rem', color: '#16a34a', backgroundColor: '#dcfce7', padding: '0.2rem 0.6rem', borderRadius: '10px', fontWeight: 700 }}>
              {granjitaTickets.length} tickets Granjita
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.75rem' }}>
            <div style={{ backgroundColor: '#fff', padding: '0.85rem 1rem', borderRadius: '8px', border: '1px solid #bbf7d0' }}>
              <p style={{ margin: 0, fontSize: '0.72rem', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Venta Granjita</p>
              <span style={{ fontSize: '1.4rem', fontWeight: 900, color: '#15803d' }}>${granjitaSales.toFixed(2)}</span>
            </div>
            <div style={{ backgroundColor: '#fff', padding: '0.85rem 1rem', borderRadius: '8px', border: '1px solid #bbf7d0' }}>
              <p style={{ margin: 0, fontSize: '0.72rem', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Premios Granjita</p>
              <span style={{ fontSize: '1.4rem', fontWeight: 900, color: '#dc2626' }}>-${granjitaPrizes.toFixed(2)}</span>
            </div>
            <div style={{ backgroundColor: '#fff', padding: '0.85rem 1rem', borderRadius: '8px', border: '1px solid #bbf7d0' }}>
              <p style={{ margin: 0, fontSize: '0.72rem', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Venta Tradicional</p>
              <span style={{ fontSize: '1.4rem', fontWeight: 900, color: '#0369a1' }}>${tradSales.toFixed(2)}</span>
            </div>
            <div style={{ backgroundColor: '#fff', padding: '0.85rem 1rem', borderRadius: '8px', border: '1px solid #bbf7d0' }}>
              <p style={{ margin: 0, fontSize: '0.72rem', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>% Granjita del Total</p>
              <span style={{ fontSize: '1.4rem', fontWeight: 900, color: '#7c3aed' }}>
                {(granjitaSales + tradSales) > 0 ? ((granjitaSales / (granjitaSales + tradSales)) * 100).toFixed(1) : '0.0'}%
              </span>
            </div>
          </div>
        </div>
      )}

      {/* PALETS INDEPENDENT BREAKDOWN */}
      {showPaletSection && (
        <div style={{ backgroundColor: '#fffbeb', border: '1px solid #fcd34d', borderRadius: '10px', padding: '1.25rem 1.5rem', marginBottom: '1.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <h4 style={{ margin: 0, fontSize: '1rem', color: '#92400e', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              🎯 Módulo PALETS ($1.00 c/u) — Comparativa vs Tradicional
            </h4>
            <span style={{ fontSize: '0.78rem', color: '#92400e', backgroundColor: '#fef3c7', padding: '0.2rem 0.65rem', borderRadius: '10px', fontWeight: 800 }}>
              {activePaletTickets.length} válidos · {paletUnits} u. {cancelledPaletTickets.length > 0 ? `· ${cancelledPaletTickets.length} anulados` : ''}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.75rem' }}>
            <div style={{ backgroundColor: '#fff', padding: '0.85rem 1rem', borderRadius: '8px', border: '1px solid #fde68a' }}>
              <p style={{ margin: 0, fontSize: '0.72rem', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Ventas Tradicionales</p>
              <span style={{ fontSize: '1.25rem', fontWeight: 900, color: '#0369a1' }}>${baseGross.toFixed(2)}</span>
              <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '0.2rem' }}>Premios: -${basePrizes.toFixed(2)} · Com: -${baseCommission.toFixed(2)}</div>
            </div>
            <div style={{ backgroundColor: '#fff', padding: '0.85rem 1rem', borderRadius: '8px', border: '1px solid #fcd34d' }}>
              <p style={{ margin: 0, fontSize: '0.72rem', color: '#92400e', fontWeight: 700, textTransform: 'uppercase' }}>Ventas PALETS</p>
              <span style={{ fontSize: '1.25rem', fontWeight: 900, color: '#b45309' }}>${paletGross.toFixed(2)}</span>
              <div style={{ fontSize: '0.72rem', color: '#78350f', marginTop: '0.2rem' }}>Comisión ({paletCommissionPct}%): -${paletCommission.toFixed(2)}</div>
            </div>
            <div style={{ backgroundColor: '#fff', padding: '0.85rem 1rem', borderRadius: '8px', border: '1px solid #fecaca' }}>
              <p style={{ margin: 0, fontSize: '0.72rem', color: '#dc2626', fontWeight: 700, textTransform: 'uppercase' }}>Premios PALETS Pagados</p>
              <span style={{ fontSize: '1.25rem', fontWeight: 900, color: '#dc2626' }}>-${paletPrizes.toFixed(2)}</span>
              <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '0.2rem' }}>Neto PALETS: ${paletNet.toFixed(2)}</div>
            </div>
            <div style={{ backgroundColor: '#0f172a', padding: '0.85rem 1rem', borderRadius: '8px', color: '#fff' }}>
              <p style={{ margin: 0, fontSize: '0.72rem', color: '#94a3b8', fontWeight: 700, textTransform: 'uppercase' }}>Total General Neto</p>
              <span style={{ fontSize: '1.35rem', fontWeight: 900, color: '#4ade80' }}>${(baseNet + paletNet).toFixed(2)}</span>
              <div style={{ fontSize: '0.72rem', color: '#cbd5e1', marginTop: '0.2rem' }}>Tradicional + PALETS</div>
            </div>
          </div>
        </div>
      )}

      {/* TOP LOTTERIES */}
      {sortedLotteries.length > 0 && (
         <div style={{ backgroundColor: '#fff', padding: '1.5rem', borderRadius: '8px', boxShadow: '0 2px 4px rgba(0,0,0,0.02)', marginBottom: '1.5rem' }}>
            <h3 style={{ margin: '0 0 1rem 0', fontSize: '1.15rem', color: '#17233D', display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 'bold' }}>
               <Activity size={20} color="#f59e0b" /> Sorteos con Mayor Actividad
            </h3>
            <div className="rpt-lottery-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem' }}>
               {sortedLotteries.slice(0, 8).map((lottery, idx) => (
                  <div key={lottery.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '1rem', backgroundColor: lottery.isPalet ? '#fffbeb' : '#f8fafc', borderRadius: '8px', border: lottery.isPalet ? '1px solid #fcd34d' : '1px solid #cbd5e1' }}>
                     <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginBottom: '0.3rem', flexWrap: 'wrap' }}>
                           <span style={{ fontSize: '0.85rem', color: '#475569', fontWeight: 900, backgroundColor: '#e2e8f0', padding: '0.15rem 0.45rem', borderRadius: '4px' }}>#{idx + 1}</span>
                           <span style={{ fontSize: '1rem', color: '#0f172a', fontWeight: 'bold' }}>{lottery.name}</span>
                           {lottery.isPalet && (
                             <span style={{ fontSize: '0.65rem', fontWeight: 900, backgroundColor: '#fef3c7', color: '#92400e', padding: '0.12rem 0.45rem', borderRadius: '999px' }}>
                               🎯 PALET
                             </span>
                           )}
                        </div>
                        <div style={{ fontSize: '0.85rem', color: '#64748b', fontWeight: '600' }}>
                          {lottery.viles.toLocaleString()} {lottery.isPalet ? 'unidades ($1.00)' : 'viles jugados'}
                        </div>
                     </div>
                     <span style={{ fontSize: '1.35rem', color: lottery.isPalet ? '#b45309' : '#15803d', fontWeight: 900 }}>${lottery.usd.toFixed(2)}</span>
                  </div>
               ))}
            </div>
         </div>
      )}

      {/* GLOBAL TICKERS */}
      <div className="rpt-money-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1.5rem', marginBottom: '2rem' }}>
         <div style={{ backgroundColor: '#fff', padding: '1.6rem', borderRadius: '8px', boxShadow: '0 4px 6px rgba(0,0,0,0.04)', borderLeft: '5px solid #3b82f6' }}>
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#6c757d', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '1px' }}>
               {selectedModality === 'traditional'
                 ? 'Venta Solo Tradicional'
                 : selectedModality === 'palets'
                   ? 'Venta PALETS ($1.00)'
                   : selectedModality !== 'all'
                     ? `Venta ($${selectedModality})`
                     : (isGlobal ? "Venta Bruta Global" : "Venta Bruta Cajero")}
            </p>
            <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '2.3rem', fontWeight: 800, color: '#17233D' }}>${displayGross.toFixed(2)}</h3>
         </div>
         <div style={{ backgroundColor: '#fff', padding: '1.6rem', borderRadius: '8px', boxShadow: '0 4px 6px rgba(0,0,0,0.04)', borderLeft: '5px solid #f59e0b' }}>
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#6c757d', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '1px' }}>
               {isGlobal ? "Comisiones Pagadas" : "Comisiones Cajero"}
            </p>
            <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '2.3rem', fontWeight: 800, color: '#d97706' }}>${displayCommission.toFixed(2)}</h3>
         </div>
         <div style={{ backgroundColor: '#fff', padding: '1.6rem', borderRadius: '8px', boxShadow: '0 4px 6px rgba(0,0,0,0.04)', borderLeft: '5px solid #ef4444' }}>
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#6c757d', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '1px' }}>
               {isGlobal ? "Premios Pagados" : "Premios Cajero"}
            </p>
            <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '2.3rem', fontWeight: 800, color: '#dc2626' }}>${displayPrizes.toFixed(2)}</h3>
         </div>
         <div style={{ backgroundColor: '#0f172a', padding: '1.6rem', borderRadius: '8px', boxShadow: '0 6px 16px rgba(15,23,42,0.3)', borderLeft: '5px solid #10b981', color: '#fff' }}>
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#94a3b8', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '1px' }}>
               {isGlobal ? "Utilidad Líquida a Recibir" : "Utilidad Líquida Cajero"}
            </p>
            <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '2.5rem', fontWeight: 900, color: '#4ade80', textShadow: '0 0 12px rgba(74,222,128,0.2)' }}>
               ${displayNet.toFixed(2)}
            </h3>
         </div>
      </div>


      {/* ANALYTICS BY MODALITY */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '1.5rem', marginBottom: '2rem' }}>
         {/* 0.20 BLOCK */}
         <div style={{ backgroundColor: '#fff', padding: '1.8rem', borderRadius: '10px', boxShadow: '0 4px 6px rgba(0,0,0,0.04)', borderTop: '5px solid #64748b', border: '1px solid #e2e8f0' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.2rem', borderBottom: '1px solid #f1f5f9', paddingBottom: '0.8rem' }}>
               <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <Activity size={22} color="#64748b" />
                  <h3 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 'bold', color: '#1e293b', textTransform: 'uppercase' }}>Modalidad $0.20</h3>
               </div>
               <span style={{ fontSize: '0.85rem', fontWeight: 'bold', backgroundColor: '#f1f5f9', padding: '0.2rem 0.6rem', borderRadius: '12px', color: '#475569' }}>Paga x11</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem', fontSize: '1rem' }}>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#64748b', fontWeight: '600' }}>Tickets Vendidos:</span>
                  <span style={{ fontWeight: 800, fontSize: '1.15rem', color: '#1e293b' }}>{display020Tickets}</span>
               </div>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#64748b', fontWeight: '600' }}>Venta Bruta:</span>
                  <span style={{ fontWeight: 800, fontSize: '1.25rem', color: '#2563eb' }}>${display020Ventas.toFixed(2)}</span>
               </div>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#64748b', fontWeight: '600' }}>Premios Pagados:</span>
                  <span style={{ fontWeight: 800, fontSize: '1.25rem', color: '#dc2626' }}>-${display020Premios.toFixed(2)}</span>
               </div>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#64748b', fontWeight: '600' }}>Comisiones (10%):</span>
                  <span style={{ fontWeight: 800, fontSize: '1.25rem', color: '#d97706' }}>-${display020Comisiones.toFixed(2)}</span>
               </div>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.6rem', paddingTop: '0.8rem', borderTop: '2px dashed #cbd5e1' }}>
                  <span style={{ color: '#0f172a', fontWeight: 'bold', fontSize: '1.1rem' }}>GANANCIA NETA:</span>
                  <span style={{ fontWeight: 900, fontSize: '1.5rem', color: (display020Ventas - display020Premios - display020Comisiones) >= 0 ? '#16a34a' : '#ef4444' }}>
                     ${(display020Ventas - display020Premios - display020Comisiones).toFixed(2)}
                  </span>
               </div>
            </div>
         </div>

         {/* 0.25 BLOCK */}
         <div style={{ backgroundColor: '#fff', padding: '1.8rem', borderRadius: '10px', boxShadow: '0 4px 6px rgba(0,0,0,0.04)', borderTop: '5px solid #0284c7', border: '1px solid #e2e8f0' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.2rem', borderBottom: '1px solid #f1f5f9', paddingBottom: '0.8rem' }}>
               <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <Activity size={22} color="#0284c7" />
                  <h3 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 'bold', color: '#0369a1', textTransform: 'uppercase' }}>Modalidad $0.25</h3>
               </div>
               <span style={{ fontSize: '0.85rem', fontWeight: 'bold', backgroundColor: '#e0f2fe', padding: '0.2rem 0.6rem', borderRadius: '12px', color: '#0369a1' }}>Paga x14</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem', fontSize: '1rem' }}>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#64748b', fontWeight: '600' }}>Tickets Vendidos:</span>
                  <span style={{ fontWeight: 800, fontSize: '1.15rem', color: '#1e293b' }}>{display025Tickets}</span>
               </div>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#64748b', fontWeight: '600' }}>Venta Bruta:</span>
                  <span style={{ fontWeight: 800, fontSize: '1.25rem', color: '#2563eb' }}>${display025Ventas.toFixed(2)}</span>
               </div>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#64748b', fontWeight: '600' }}>Premios Pagados:</span>
                  <span style={{ fontWeight: 800, fontSize: '1.25rem', color: '#dc2626' }}>-${display025Premios.toFixed(2)}</span>
               </div>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#64748b', fontWeight: '600' }}>Comisiones (10%):</span>
                  <span style={{ fontWeight: 800, fontSize: '1.25rem', color: '#d97706' }}>-${display025Comisiones.toFixed(2)}</span>
               </div>
               <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.6rem', paddingTop: '0.8rem', borderTop: '2px dashed #cbd5e1' }}>
                  <span style={{ color: '#0f172a', fontWeight: 'bold', fontSize: '1.1rem' }}>GANANCIA NETA:</span>
                  <span style={{ fontWeight: 900, fontSize: '1.5rem', color: (display025Ventas - display025Premios - display025Comisiones) >= 0 ? '#16a34a' : '#ef4444' }}>
                     ${(display025Ventas - display025Premios - display025Comisiones).toFixed(2)}
                  </span>
               </div>
            </div>
         </div>
      </div>

      {/* PARTNER SPLIT BLOCK */}
      {store.partnerModeActive && (
         <div style={{ backgroundColor: '#fff', borderRadius: '8px', padding: '1.5rem', boxShadow: '0 2px 4px rgba(0,0,0,0.02)', marginBottom: '2rem', border: '1px solid #e2e8f0' }}>
            <h4 style={{ margin: '0 0 1rem 0', fontSize: '1.1rem', color: '#17233D', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <AlertCircle size={18} color="#64748b" /> Distribución de Utilidad Neta
            </h4>
            
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '1.5rem' }}>
               <div style={{ padding: '1rem', backgroundColor: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1' }}>
                  <p style={{ margin: 0, fontSize: '0.8rem', color: '#64748b', fontWeight: 'bold' }}>RESPALDO BASE</p>
                  <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '1.4rem', color: '#0f172a' }}>${Number(store.partnerCapital).toFixed(2)}</h3>
               </div>
               
               {store.partnerReinvestPct > 0 && (
                 <div style={{ padding: '1rem', backgroundColor: '#ecfdf5', borderRadius: '8px', border: '1px dashed #6ee7b7' }}>
                    <p style={{ margin: 0, fontSize: '0.8rem', color: '#15803d', fontWeight: 'bold' }}>CRECIMIENTO BANCA ({store.partnerReinvestPct}%)</p>
                    <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '1.4rem', color: displayNet >= 0 ? '#10b981' : '#dc3545' }}>
                       ${(displayNet * (store.partnerReinvestPct / 100)).toFixed(2)}
                    </h3>
                 </div>
               )}
               
               <div style={{ padding: '1rem', backgroundColor: '#f5f3ff', borderRadius: '8px', border: '1px dashed #c4b5fd' }}>
                  <p style={{ margin: 0, fontSize: '0.8rem', color: '#8b5cf6', fontWeight: 'bold' }}>SOCIO ({store.partnerSplit}%)</p>
                  <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '1.4rem', color: displayNet >= 0 ? '#8b5cf6' : '#dc3545' }}>
                     ${(displayNet * (store.partnerSplit / 100)).toFixed(2)}
                  </h3>
               </div>
               
               <div style={{ padding: '1rem', backgroundColor: '#eff6ff', borderRadius: '8px', border: '1px dashed #93c5fd' }}>
                  <p style={{ margin: 0, fontSize: '0.8rem', color: '#3b82f6', fontWeight: 'bold' }}>ADMIN ({100 - store.partnerSplit - (store.partnerReinvestPct || 0)}%)</p>
                  <h3 style={{ margin: '0.5rem 0 0 0', fontSize: '1.4rem', color: displayNet >= 0 ? '#3b82f6' : '#dc3545' }}>
                     ${(displayNet * ((100 - store.partnerSplit - (store.partnerReinvestPct || 0)) / 100)).toFixed(2)}
                  </h3>
               </div>
            </div>
         </div>
      )}

      {/* VENDOR BREAKDOWN TABLE */}
      <div style={{ backgroundColor: '#fff', borderRadius: '8px', boxShadow: '0 2px 4px rgba(0,0,0,0.02)', overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
         <div style={{ padding: '1rem 1.5rem', borderBottom: '1px solid #f1f5f9', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: '1.1rem', color: '#17233D' }}>Desglose por Cajero/Usuario</h3>
            <span style={{ fontSize: '0.85rem', color: '#6c757d', backgroundColor: '#f8fafc', padding: '0.2rem 0.6rem', borderRadius: '12px' }}>
              {combinedVendorRows.length} cajero(s) activos en periodo
            </span>
         </div>
         
         <div className="rpt-table-wrap">
         {loading ? (
            <div style={{ padding: '3rem', textAlign: 'center', color: '#94a3b8' }}>
               Cargando transacciones de cajeros...
            </div>
         ) : combinedVendorRows.length > 0 ? (
            <table style={{ width: '100%', minWidth: '680px', borderCollapse: 'collapse', textAlign: 'left' }}>
               <thead>
                 <tr style={{ backgroundColor: '#f8fafc', color: '#64748b', fontSize: '0.85rem', textTransform: 'uppercase' }}>
                   <th style={{ padding: '1rem 1.5rem', borderBottom: '1px solid #e2e8f0' }}>ID Vendedor</th>
                   <th style={{ padding: '1rem 1.5rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>% Coms</th>
                   <th style={{ padding: '1rem 1.5rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>Cant. Tickets</th>
                   <th style={{ padding: '1rem 1.5rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>Venta Bruta</th>
                   <th style={{ padding: '1rem 1.5rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>Comisión</th>
                   <th style={{ padding: '1rem 1.5rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right', color: '#ef4444' }}>Premios Pagados</th>
                   <th style={{ padding: '1rem 1.5rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right', fontWeight: 'bold', color: '#17233D' }}>Efectivo a Entregar</th>
                 </tr>
               </thead>
               <tbody>
                  {combinedVendorRows.map((row) => {
                     const vid = row.vendorId;
                     const totals = row.trad;
                     const pal = row.palet;
                     const percentage = commissionMap[vid];
                     const isExpanded = expandedVendor === vid;
                     const hasPalet = pal.validTickets > 0 || pal.gross > 0 || pal.prizesPaid > 0 || pal.cancelledTickets > 0;
                     const hasTrad = totals.ticketCount > 0 || totals.gross > 0 || totals.prizesPaid > 0;
                     
                     return (
                       <React.Fragment key={vid}>
                         <tr style={{ borderBottom: isExpanded ? 'none' : '1px solid #f1f5f9', cursor: 'pointer', backgroundColor: isExpanded ? '#f8fafc' : 'transparent' }} onClick={() => setExpandedVendor(isExpanded ? null : vid)}>
                           <td style={{ padding: '1rem 1.5rem', fontWeight: 'bold', color: '#334155' }}>
                             <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                               <div style={{ width: '28px', height: '28px', backgroundColor: hasPalet && !hasTrad ? '#fef3c7' : '#e0f2fe', color: hasPalet && !hasTrad ? '#92400e' : '#0284c7', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.8rem' }}>
                                 {vid.charAt(0).toUpperCase()}
                               </div>
                               <span>{vid}</span>
                               {hasPalet && (
                                 <span style={{ fontSize: '0.68rem', fontWeight: 800, backgroundColor: '#fef3c7', color: '#92400e', padding: '0.1rem 0.45rem', borderRadius: '999px' }}>
                                   {hasTrad ? '+PALETS' : 'SOLO PALETS'}
                                 </span>
                               )}
                               {isExpanded ? <ChevronUp size={16} color="#64748b" /> : <ChevronDown size={16} color="#64748b" />}
                             </div>
                           </td>
                           <td style={{ padding: '1rem 1.5rem', textAlign: 'right', color: '#64748b' }}>
                             {percentage !== undefined ? `${percentage}%` : 'N/A'}
                             {hasPalet && <div style={{ fontSize: '0.7rem', color: '#92400e' }}>P: {paletCommissionPct}%</div>}
                           </td>
                           <td style={{ padding: '1rem 1.5rem', textAlign: 'right', color: '#64748b' }}>
                             <div>{row.totalTickets}</div>
                             {hasPalet && <div style={{ fontSize: '0.7rem', color: '#92400e' }}>T:{totals.ticketCount} · P:{pal.validTickets}</div>}
                           </td>
                           <td style={{ padding: '1rem 1.5rem', textAlign: 'right', color: '#475569' }}>
                             <div>${row.totalGross.toFixed(2)}</div>
                             {hasPalet && <div style={{ fontSize: '0.7rem', color: '#92400e' }}>T:${totals.gross.toFixed(2)} · P:${pal.gross.toFixed(2)}</div>}
                           </td>
                           <td style={{ padding: '1rem 1.5rem', textAlign: 'right', color: '#f59e0b' }}>
                             <div>- ${(totals.commission + pal.commission).toFixed(2)}</div>
                             {hasPalet && <div style={{ fontSize: '0.7rem', color: '#92400e' }}>T:${totals.commission.toFixed(2)} · P:${pal.commission.toFixed(2)}</div>}
                           </td>
                           <td style={{ padding: '1rem 1.5rem', textAlign: 'right', color: '#ef4444', fontWeight: 'bold' }}>
                             <div>- ${(totals.prizesPaid + pal.prizesPaid).toFixed(2)}</div>
                             {hasPalet && <div style={{ fontSize: '0.7rem', color: '#92400e' }}>T:${totals.prizesPaid.toFixed(2)} · P:${pal.prizesPaid.toFixed(2)}</div>}
                           </td>
                           <td style={{ padding: '1rem 1.5rem', textAlign: 'right', fontWeight: 'bold', color: row.totalNet >= 0 ? '#10b981' : '#ef4444' }}>
                             <div>${row.totalNet.toFixed(2)}</div>
                             {hasPalet && <div style={{ fontSize: '0.7rem', color: '#64748b' }}>T:${row.tradNet.toFixed(2)} · P:${pal.net.toFixed(2)}</div>}
                           </td>
                         </tr>
                         
                         {isExpanded && (
                           <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
                             <td colSpan={7} style={{ padding: '0 1.5rem 1.5rem 1.5rem' }}>
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1.5rem', backgroundColor: '#fff', padding: '1.5rem', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                                   
                                   {/* Desglose de Modalidades */}
                                   <div>
                                      <h4 style={{ margin: '0 0 1rem 0', color: '#334155', fontSize: '0.9rem', borderBottom: '1px solid #f1f5f9', paddingBottom: '0.5rem' }}>Desglose por Modalidad</h4>
                                      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
                                         <div style={{ flex: 1, minWidth: '140px', backgroundColor: '#f8fafc', padding: '1rem', borderRadius: '6px' }}>
                                            <p style={{ margin: 0, fontWeight: 'bold', color: '#64748b', fontSize: '0.8rem' }}>Banca $0.20</p>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.5rem', fontSize: '0.85rem' }}><span>Venta:</span> <strong>${totals.ventas020.toFixed(2)}</strong></div>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.3rem', fontSize: '0.85rem' }}><span>Premios:</span> <strong style={{color:'#ef4444'}}>-${totals.premios020.toFixed(2)}</strong></div>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.3rem', fontSize: '0.85rem', borderTop: '1px dashed #cbd5e1', paddingTop: '0.3rem' }}><span>Neto:</span> <strong>${(totals.ventas020 - totals.premios020 - totals.comisiones020).toFixed(2)}</strong></div>
                                         </div>
                                         <div style={{ flex: 1, minWidth: '140px', backgroundColor: '#f0f9ff', padding: '1rem', borderRadius: '6px' }}>
                                            <p style={{ margin: 0, fontWeight: 'bold', color: '#0284c7', fontSize: '0.8rem' }}>Banca $0.25</p>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.5rem', fontSize: '0.85rem' }}><span>Venta:</span> <strong>${totals.ventas025.toFixed(2)}</strong></div>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.3rem', fontSize: '0.85rem' }}><span>Premios:</span> <strong style={{color:'#ef4444'}}>-${totals.premios025.toFixed(2)}</strong></div>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.3rem', fontSize: '0.85rem', borderTop: '1px dashed #cbd5e1', paddingTop: '0.3rem' }}><span>Neto:</span> <strong>${(totals.ventas025 - totals.premios025 - totals.comisiones025).toFixed(2)}</strong></div>
                                         </div>
                                         {hasPalet && (
                                           <div style={{ flex: 1, minWidth: '140px', backgroundColor: '#fffbeb', padding: '1rem', borderRadius: '6px', border: '1px solid #fde68a' }}>
                                              <p style={{ margin: 0, fontWeight: 'bold', color: '#92400e', fontSize: '0.8rem' }}>🎯 PALETS ($1.00)</p>
                                              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.5rem', fontSize: '0.85rem' }}><span>Venta ({pal.units} u.):</span> <strong>${pal.gross.toFixed(2)}</strong></div>
                                              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.3rem', fontSize: '0.85rem' }}><span>Comisión:</span> <strong style={{color:'#d97706'}}>-${pal.commission.toFixed(2)}</strong></div>
                                              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.3rem', fontSize: '0.85rem' }}><span>Premios:</span> <strong style={{color:'#ef4444'}}>-${pal.prizesPaid.toFixed(2)}</strong></div>
                                              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.3rem', fontSize: '0.85rem', borderTop: '1px dashed #f59e0b', paddingTop: '0.3rem' }}><span>Neto PALETS:</span> <strong>${pal.net.toFixed(2)}</strong></div>
                                           </div>
                                         )}
                                      </div>
                                   </div>
                                   
                                   {/* Sorteos más vendidos de este cajero */}
                                   <div>
                                      <h4 style={{ margin: '0 0 1rem 0', color: '#334155', fontSize: '0.9rem', borderBottom: '1px solid #f1f5f9', paddingBottom: '0.5rem' }}>Sorteos Vendidos</h4>
                                      <div style={{ maxHeight: '160px', overflowY: 'auto' }}>
                                        {(Object.entries(totals.lotterySalesViles).length > 0 || Object.entries(pal.drawUnits).length > 0) ? (
                                           <table style={{ width: '100%', fontSize: '0.85rem' }}>
                                              <tbody>
                                                 {Object.entries(totals.lotterySalesViles)
                                                    .sort(([, aViles], [, bViles]) => (bViles as number) - (aViles as number))
                                                    .map(([drawId, viles]) => {
                                                       const lotteryConfig = store.lotteriesMaster.find(l => l.id === drawId) || LOTTERY_SCHEDULE.find(l => l.id === drawId);
                                                       const name = lotteryConfig ? `${lotteryConfig.name} ${lotteryConfig.hour > 12 ? lotteryConfig.hour - 12 : (lotteryConfig.hour === 0 ? 12 : lotteryConfig.hour)}:${lotteryConfig.minute.toString().padStart(2, '0')} ${lotteryConfig.hour >= 12 ? 'PM' : 'AM'}` : drawId;
                                                       const usd = totals.lotterySalesUSD[drawId] || 0;
                                                       return (
                                                          <tr key={`trad-${drawId}`}>
                                                             <td style={{ padding: '0.3rem 0', color: '#475569' }}>{name}</td>
                                                             <td style={{ padding: '0.3rem 0', textAlign: 'right', fontWeight: 'bold' }}>{viles as number} viles (${usd.toFixed(2)})</td>
                                                          </tr>
                                                       );
                                                    })
                                                 }
                                                 {Object.entries(pal.drawUnits)
                                                    .sort(([, aUnits], [, bUnits]) => bUnits - aUnits)
                                                    .map(([drawId, units]) => {
                                                       const lotteryConfig = store.lotteriesMaster.find(l => l.id === drawId) || LOTTERY_SCHEDULE.find(l => l.id === drawId);
                                                       const name = lotteryConfig ? buildRealDrawTabName(lotteryConfig) : drawId;
                                                       const usd = pal.drawUsd[drawId] || 0;
                                                       return (
                                                          <tr key={`palet-${drawId}`}>
                                                             <td style={{ padding: '0.3rem 0', color: '#92400e', fontWeight: 600 }}>🎯 {name} (PALET)</td>
                                                             <td style={{ padding: '0.3rem 0', textAlign: 'right', fontWeight: 'bold', color: '#b45309' }}>{units} u. (${usd.toFixed(2)})</td>
                                                          </tr>
                                                       );
                                                    })
                                                 }
                                              </tbody>
                                           </table>
                                        ) : (
                                           <p style={{ fontSize: '0.85rem', color: '#94a3b8' }}>Sin ventas de sorteos registradas.</p>
                                        )}
                                      </div>
                                   </div>

                                </div>
                             </td>
                           </tr>
                         )}
                       </React.Fragment>
                     );
                  })}
               </tbody>
            </table>
         ) : (
            <div style={{ padding: '3rem', textAlign: 'center', color: '#94a3b8' }}>
               <AlertCircle size={32} style={{ opacity: 0.5, marginBottom: '1rem' }} />
               <p style={{ margin: 0 }}>No hay ventas registradas en el rango seleccionado.</p>
            </div>
         )}
         </div>{/* end rpt-table-wrap */}
      </div>

    </div>
  );
}
