import { useState, useEffect, useRef } from 'react';
import { supabase } from '../../utils/supabase';
import { useStore } from '../../store/useStore';
import TicketDetailsModal from '../../components/TicketDetailsModal';
import PaletTicketDetailsModal from '../../components/PaletTicketDetailsModal';
import { fetchPendingWinners, type PendingWinner } from '../../services/prizeService';
import {
  fetchPaletSettings,
  fetchPaletTicketsPaged,
  fetchPendingPaletWinners,
  payPaletPrize,
  type PaletWinnerRecord,
} from '../../services/paletService';
import { DEFAULT_PALET_SETTINGS, formatPaletClientDisplay, type PaletSettings, type PaletTicketRecord } from '../../utils/paletRules';
import { getPanamaLocalISODate } from '../../utils/dateUtils';
import { formatLotteryTime, isGranjitaLottery } from '../../utils/lotteryRules';
import { formatAnimalDisplay } from '../../utils/granjitaAnimals';
import { RefreshCw, Calendar } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { Share } from '@capacitor/share';

const getLotteryFlag = (name: string) => {
  const lower = (name || '').toLowerCase().trim();
  if (lower.includes('nica')) return '🇳🇮';
  if (lower.includes('honduras')) return '🇭🇳';
  if (lower.includes('tica')) return '🇨🇷';
  if (lower.includes('monazo')) return '🇨🇷';
  if (lower.includes('primera')) return '🇩🇴';
  if (lower.includes('nacional')) return '🇵🇦';
  if (lower.includes('anguilla')) return '🇦🇮';
  if (lower.includes('new york') || lower.includes('florida')) return '🇺🇸';
  if (lower.includes('granjita')) return '🚜';
  return '🇨🇷';
};

export default function Results() {
  const store = useStore();
  const [selectedDate, setSelectedDate] = useState(getPanamaLocalISODate());
  const [isFetching, setIsFetching] = useState(false);
  const [payingId, setPayingId] = useState<string | null>(null);
  const [pendingWinners, setPendingWinners] = useState<PendingWinner[]>([]);
  const [pendingPaletWinners, setPendingPaletWinners] = useState<PaletWinnerRecord[]>([]);
  const [paletSettings, setPaletSettings] = useState<PaletSettings>(DEFAULT_PALET_SETTINGS);
  const [searchTerm, setSearchTerm] = useState('');
  const [viewingTicketId, setViewingTicketId] = useState<string | null>(null);
  const [viewingPaletTicket, setViewingPaletTicket] = useState<PaletTicketRecord | null>(null);
  const selectedDateRef = useRef(selectedDate);
  selectedDateRef.current = selectedDate;

  const loadWinners = async (dateParam?: string) => {
    const dateToFetch = dateParam || selectedDateRef.current;
    setIsFetching(true);
    try {
      if (store.lotteriesMaster.length === 0) {
        await store.fetchLotteries();
      }
      const currentUser = store.currentUser;
      const isVendor = currentUser?.role === 'vendor' || currentUser?.role === 'Vendedor';
      const vendorId = isVendor ? currentUser?.username : undefined;
      const [winners, paletWinners, pCfg] = await Promise.all([
        fetchPendingWinners(vendorId, dateToFetch),
        fetchPendingPaletWinners(dateToFetch, false).catch(() => [] as PaletWinnerRecord[]),
        fetchPaletSettings().catch(() => DEFAULT_PALET_SETTINGS),
      ]);
      setPendingWinners(winners);
      setPendingPaletWinners(paletWinners);
      setPaletSettings(pCfg);
    } catch (e: any) {
      console.error("Error cargando premios:", e);
    } finally {
      setIsFetching(false);
    }
  };

  useEffect(() => {
    loadWinners(selectedDate);

    let debounceTimer: any = null;
    const triggerDebouncedLoad = () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        loadWinners(selectedDateRef.current);
      }, 500);
    };

    // Supabase Realtime live sync for instant prize updates
    const channel = supabase.channel('vendor-results-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'results' }, triggerDebouncedLoad)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tickets' }, triggerDebouncedLoad)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payouts' }, triggerDebouncedLoad)
      .subscribe();

    return () => {
      clearTimeout(debounceTimer);
      supabase.removeChannel(channel);
    };
  }, [selectedDate]);


  const handlePay = async (w: PendingWinner) => {
    const shortId = w.ticket_id.split('-')[0].toUpperCase();
    const remaining = w.remainingPrize;
    if (!window.confirm(`⚠️ ¿Confirmas el PAGO del ticket #${w.ticket_number || shortId}?\n\nSaldo a Entregar: $${remaining.toFixed(2)}\n\nEsta acción registrará el premio como cobrado en el sistema.`)) {
      return;
    }

    try {
      setPayingId(w.ticket_id);
      const vendorId = store.currentUser?.id || '00000000-0000-0000-0000-000000000000';

      const { error: payoutError } = await supabase.from('payouts').insert({
        ticket_id: w.ticket_id,
        amount: remaining,
        paid_by: vendorId.toString()
      });

      if (!payoutError) {
        // Mark ticket as paid since we're paying the full remaining balance
        await supabase.from('tickets').update({ status: 'paid' }).eq('id', w.ticket_id);

        // Register external reimbursement if applicable
        if (w.reimbursement > 0) {
          await supabase.from('payouts').insert({
            ticket_id: w.ticket_id,
            amount: -w.reimbursement,
            paid_by: 'EXTERNAL_BANK_REIMBURSEMENT'
          });
        }
      } else {
        console.error("Error inserting payout:", payoutError);
        alert("Error conectando con la Nube de Pagos.");
        return;
      }

      setPendingWinners(prev => prev.filter(item => item.ticket_id !== w.ticket_id));
      alert("¡Premio pagado exitosamente!");
    } catch (err: any) {
      alert("Error al pagar premio: " + err.message);
    } finally {
      setPayingId(null);
    }
  };

  const handleShareWhatsApp = async (w: PendingWinner) => {
    let prizeMsg = '';
    let ticketItemsFallback: any[] = [];
    try {
      // Obtener los detalles del ticket para armar el mensaje idéntico al de TicketDetailsModal
      const { data: ticket } = await supabase
        .from('tickets')
        .select('*, ticket_numbers(*)')
        .eq('id', w.ticket_id)
        .single();

      if (ticket && ticket.ticket_numbers?.length > 0) {
        const items = ticket.ticket_numbers;
        ticketItemsFallback = items;
        const drawIds = [...new Set(items.map((i: any) => i.draw_id))];
        const ticketDate = getPanamaLocalISODate(new Date(ticket.created_at));
        const datesToQuery = [...new Set([ticketDate, w.ticket_date].filter(Boolean))] as string[];

        const { data: results } = await supabase
          .from('results')
          .select('*')
          .in('date', datesToQuery)
          .in('draw_id', drawIds);

        const totalViles = items.reduce((sum: number, item: any) => sum + (parseFloat(item.amount) || 0), 0) || 1;
        const unitPrice = (parseFloat(ticket.total_amount) / totalViles) >= 0.24 ? 0.25 : 0.20;

        let totalPrizesWon = 0;
        const itemWins: Record<string, { tier: string, prize: number, multiplier: number, winNum: string, details: { tier: string, prize: number }[] }> = {};

        items.forEach((n: any) => {
          const result = (results || []).find((r: any) =>
            r.draw_id === n.draw_id && (r.date === ticketDate || (w.ticket_date && r.date === w.ticket_date))
          );
          if (result && result.winning_number) {
            const lotConfig = store.lotteriesMaster.find((l: any) => l.id === n.draw_id);
            const isGranjita = isGranjitaLottery(lotConfig);
            const [first, second, third] = result.winning_number.split('-');
            const numPlayed = String(n.number_played).trim();
            const tiempos = parseFloat(n.amount) || 0;

            const isMatch = (played: string, winNum?: string) => {
              if (!winNum) return false;
              const p = String(played).trim();
              const winStr = String(winNum).trim();
              if (p === winStr) return true;
              if (isGranjita) {
                if (p === '00' || winStr === '00') return p === winStr;
                if (p.replace(/^0+/, '') === winStr.replace(/^0+/, '')) return true;
              } else {
                if (p.padStart(2, '0') === winStr.padStart(2, '0')) return true;
              }
              return false;
            };

            let prizeMultiplier = 0;
            const details: { tier: string, prize: number }[] = [];

            if (isGranjita) {
              if (isMatch(numPlayed, first)) {
                prizeMultiplier += 18;
                details.push({ tier: 'Ganador', prize: tiempos * 18 });
              }
            } else {
              if (isMatch(numPlayed, first)) {
                const mult = (unitPrice === 0.25 ? 14 : 11);
                prizeMultiplier += mult;
                details.push({ tier: '1er Premio', prize: tiempos * mult });
              }
              if (isMatch(numPlayed, second)) {
                prizeMultiplier += 3;
                details.push({ tier: '2do Premio', prize: tiempos * 3 });
              }
              if (isMatch(numPlayed, third)) {
                prizeMultiplier += 2;
                details.push({ tier: '3er Premio', prize: tiempos * 2 });
              }
            }

            if (prizeMultiplier > 0) {
              const prize = tiempos * prizeMultiplier;
              const posStr = details.map(d => d.tier.replace(' Premio', '')).join(' y ') + (isGranjita ? '' : ' Premio');
              itemWins[n.id] = { tier: posStr, prize, multiplier: prizeMultiplier, winNum: first || second || third, details };
              totalPrizesWon += prize;
            }
          }
        });

        const winningDrawIds = [...new Set(items.filter((item: any) => itemWins[item.id]).map((item: any) => item.draw_id))];
        if (winningDrawIds.length > 0) {
          const lines: string[] = [];
          lines.push('🎉 ¡Felicidades! Tienes un Premio 🎉');
          lines.push('');

          winningDrawIds.forEach((dId: any) => {
            const lotConfig = store.lotteriesMaster.find((l: any) => l.id === dId);
            const drawName = lotConfig?.name || String(dId).toUpperCase();
            const drawTime = lotConfig ? formatLotteryTime(lotConfig.hour, lotConfig.minute) : '';
            const flag = getLotteryFlag(drawName);
            const isGranjita = isGranjitaLottery(lotConfig);
            const winningItemsForDraw = items.filter((item: any) => item.draw_id === dId && itemWins[item.id]);

            lines.push(`${flag} Sorteo: ${drawName}${drawTime ? ` ${drawTime}` : ''}`);

            const jugadaMap: Record<string, number> = {};
            winningItemsForDraw.forEach((item: any) => {
              const numKey = isGranjita ? formatAnimalDisplay(item.number_played) : String(item.number_played).padStart(2, '0');
              jugadaMap[numKey] = (jugadaMap[numKey] || 0) + (parseFloat(item.amount) || 0);
            });
            lines.push(`🎫 Jugaste: ${Object.entries(jugadaMap).map(([num, amt]) => `${amt} al ${num}`).join(', ')}`);

            const tierOrder: Record<string, number> = { '1er Premio': 1, '2do Premio': 2, '3er Premio': 3 };
            const prizeMap: Record<string, { tier: string; winNum: string; amount: number; viles: number }> = {};

            winningItemsForDraw.forEach((item: any) => {
              const win = itemWins[item.id];
              if (!win || !win.details) return;
              win.details.forEach(d => {
                const numKey = isGranjita ? formatAnimalDisplay(item.number_played) : String(item.number_played).padStart(2, '0');
                const key = `${d.tier}__${numKey}`;
                const amt = parseFloat(item.amount) || 0;
                if (!prizeMap[key]) {
                  prizeMap[key] = { tier: d.tier, winNum: numKey, amount: 0, viles: 0 };
                }
                prizeMap[key].amount += d.prize;
                prizeMap[key].viles += amt;
              });
            });

            Object.values(prizeMap)
              .sort((a, b) => (tierOrder[a.tier] ?? 9) - (tierOrder[b.tier] ?? 9))
              .forEach(p => {
                const tierEmoji = p.tier.startsWith('1er') ? '🥇' : p.tier.startsWith('2do') ? '🥈' : '🥉';
                lines.push(`${tierEmoji} ${p.tier} (${p.winNum}) · ${p.viles} viles → $${p.amount.toFixed(2)}`);
              });

            lines.push('');
          });

          lines.push(`💵 TOTAL GANADO: $${totalPrizesWon.toFixed(2)}`);
          prizeMsg = lines.join('\n');
        }
      }
    } catch (fetchErr) {
      console.warn("Fallback direct prize format:", fetchErr);
    }

    // Fallback si no se pudieron cargar los renglones individuales
    if (!prizeMsg) {
      const flag = getLotteryFlag(w.lottery_name || '');
      const fallbackJugadas = ticketItemsFallback.length > 0
        ? ticketItemsFallback.map((item: any) => `${parseFloat(item.amount) || 0} al ${String(item.number_played).padStart(2, '0')}`).join(', ')
        : `al ${w.number}`;
      const lines: string[] = [
        '🎉 ¡Felicidades! Tienes un Premio 🎉',
        '',
        `${flag} Sorteo: ${w.lottery_name || ''}${w.lottery_time ? ` ${w.lottery_time}` : ''}`.trim(),
        `🎫 Jugaste: ${fallbackJugadas}`,
        `🥇 ${w.description || 'Premio Ganador'} → $${w.grossPrize.toFixed(2)}`,
        '',
        `💵 TOTAL GANADO: $${w.grossPrize.toFixed(2)}`
      ];
      prizeMsg = lines.join('\n');
    }

    try {
      if (Capacitor.isNativePlatform()) {
        try {
          await Share.share({
            title: 'Premio Ganador',
            text: prizeMsg,
            dialogTitle: 'Compartir Premio por WhatsApp'
          });
          return;
        } catch (err: any) {
          if (err?.message !== 'Share canceled') {
            window.location.href = `https://wa.me/?text=${encodeURIComponent(prizeMsg)}`;
          }
          return;
        }
      }

      if (navigator.share) {
        try {
          await navigator.share({
            title: 'Premio Ganador',
            text: prizeMsg
          });
          return;
        } catch (err: any) {
          if (err?.name === 'AbortError') return;
        }
      }

      window.open(`https://wa.me/?text=${encodeURIComponent(prizeMsg)}`, '_blank');
    } catch (e) {
      try {
        await navigator.clipboard.writeText(prizeMsg);
        alert('Mensaje copiado al portapapeles. ¡Pégalo en WhatsApp!');
      } catch {}
    }
  };

  const handlePayPalet = async (pw: PaletWinnerRecord) => {
    const ref = `#${pw.ticket_number || pw.ticket_id.split('-')[0].toUpperCase()}`;
    if (!window.confirm(`⚠️ ¿Confirmas el PAGO del premio PALET ${ref}?\n\nSaldo a Entregar: $${pw.remaining_prize.toFixed(2)}\n(${pw.description})\n\nSe registrará el pago único para evitar pagos duplicados.`)) {
      return;
    }
    try {
      setPayingId(pw.ticket_id);
      await payPaletPrize(pw.ticket_id);
      setPendingPaletWinners(prev => prev.filter(item => item.ticket_id !== pw.ticket_id));
      alert(`¡Premio PALET ${ref} pagado exitosamente!`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      alert('Error al pagar premio PALET: ' + msg);
      loadWinners();
    } finally {
      setPayingId(null);
    }
  };

  const handleViewPaletDetails = async (pw: PaletWinnerRecord) => {
    try {
      const res = await fetchPaletTicketsPaged({
        startDate: pw.ticket_date,
        endDate: pw.ticket_date,
        drawId: pw.draw_id,
        search: String(pw.ticket_number || pw.ticket_id),
        limit: 20,
      });
      const found = res.items.find((it) => it.id === pw.ticket_id) || res.items[0];
      if (found) setViewingPaletTicket(found);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      alert('No se pudo cargar el detalle PALET: ' + msg);
    }
  };

  const handleSharePaletWhatsApp = async (pw: PaletWinnerRecord) => {
    const clientLabel = formatPaletClientDisplay(pw.client_name, pw.client_identifier, pw.ticket_id, pw.ticket_number);
    const msg = [
      '🎉 *¡Felicidades! Premio PALETS Confirmado* 🎉',
      '',
      `🎯 *Sorteo:* ${pw.draw_name || pw.draw_id} (${pw.ticket_date})`,
      `🎫 *Ticket:* #${pw.ticket_number || pw.ticket_id.split('-')[0].toUpperCase()} · ${clientLabel}`,
      `🔢 *Combinación:* ${pw.description}`,
      `🏆 *Resultado Oficial:* ${pw.winning_number}`,
      '',
      `💵 *TOTAL GANADO: $${pw.remaining_prize.toFixed(2)}*`,
    ].join('\n');

    try {
      if (Capacitor.isNativePlatform()) {
        await Share.share({ title: 'Premio PALETS Ganador', text: msg, dialogTitle: 'Compartir Premio PALETS' });
        return;
      }
      if (navigator.share) {
        await navigator.share({ title: 'Premio PALETS Ganador', text: msg });
        return;
      }
      window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank');
    } catch {
      window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank');
    }
  };

  const filteredWinners = pendingWinners.filter(w =>
    w.remainingPrize > 0 &&
    (w.ticket_id.split('-')[0].toLowerCase().includes(searchTerm.toLowerCase()) ||
    (w.client || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
    String(w.ticket_number || '').includes(searchTerm))
  );

  const filteredPaletWinners = pendingPaletWinners.filter(pw =>
    pw.remaining_prize > 0 &&
    (pw.ticket_id.split('-')[0].toLowerCase().includes(searchTerm.toLowerCase()) ||
    (pw.client_name || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
    String(pw.ticket_number || '').includes(searchTerm) ||
    pw.winning_numbers.toLowerCase().includes(searchTerm.toLowerCase()))
  );

  const totalPendingTraditional = filteredWinners.reduce((sum, w) => sum + w.remainingPrize, 0);
  const totalPendingPalet = filteredPaletWinners.reduce((sum, w) => sum + w.remaining_prize, 0);
  const totalPendingPrizes = totalPendingTraditional + totalPendingPalet;
  const totalPendingCount = filteredWinners.length + filteredPaletWinners.length;

  return (
    <div className="flex flex-col h-full min-h-0 w-full overflow-hidden bg-slate-950">
      {/* Top Header & Search (Fixed) */}
      <div className="flex-none p-3 sm:p-4 pb-2">
        <div className="flex flex-wrap justify-between items-center gap-2 mb-2">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-lg sm:text-xl font-bold text-teal-400 truncate">Resultados y Premios</h2>
            {totalPendingPrizes > 0 && (
              <span className="bg-amber-400/20 text-amber-300 border border-amber-400/40 text-xs px-2.5 py-0.5 rounded-full font-black shrink-0">
                {totalPendingCount}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {/* Banner Monto Total de Premios (Zona Amarilla) */}
            <div className="bg-gradient-to-r from-amber-500/20 to-yellow-500/20 border border-amber-400/50 px-2.5 sm:px-3 py-1 rounded-xl flex items-center gap-1.5 shadow-sm">
              <span className="text-[10px] text-amber-200/90 font-bold uppercase tracking-wider">Total:</span>
              <span className="text-amber-400 font-mono font-black text-sm sm:text-base tracking-tight">
                ${totalPendingPrizes.toFixed(2)}
              </span>
            </div>
            <button
              onClick={() => loadWinners()}
              disabled={isFetching}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 text-teal-300 border border-slate-700 active:bg-slate-700 font-bold text-sm transition-colors"
              title="Refrescar Lista de Premios"
            >
              <RefreshCw size={16} className={isFetching ? 'animate-spin text-teal-400' : ''} />
            </button>
          </div>
        </div>
        <p className="text-gray-400 text-xs mb-2">Tickets ganadores pendientes de cobro.</p>

        {/* Selector de Fecha */}
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5 bg-slate-900/90 px-3 py-2 rounded-xl border border-slate-800">
          <div className="flex items-center gap-2">
            <Calendar size={16} className="text-teal-400" />
            <span className="text-xs font-bold text-gray-300">Fecha:</span>
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => {
                const d = e.target.value;
                setSelectedDate(d);
                loadWinners(d);
              }}
              className="bg-slate-800 border border-slate-700 text-teal-300 font-bold px-2 py-1 rounded-lg text-xs outline-none focus:border-teal-500"
            />
          </div>
          {selectedDate !== getPanamaLocalISODate() && (
            <button
              onClick={() => {
                const today = getPanamaLocalISODate();
                setSelectedDate(today);
                loadWinners(today);
              }}
              className="px-2.5 py-1 rounded-lg bg-teal-600 active:bg-teal-700 text-white text-xs font-bold transition-colors shadow"
            >
              Ir a Hoy
            </button>
          )}
        </div>

        {/* Barra de Búsqueda Rápida */}
        <div className="p-2.5 rounded-xl border border-teal-900 bg-slate-900 border-opacity-50 flex items-center shadow-lg">
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar por ID, # ticket o cliente..."
            className="w-full bg-transparent outline-none text-teal-300 font-bold tracking-wider placeholder-slate-600 text-base uppercase"
          />
        </div>
      </div>

      {/* Lista de Premios con Scroll Suave */}
      <div
        className="flex-1 min-h-0 overflow-y-auto px-3 sm:px-4 pt-1 space-y-3 touch-pan-y no-scrollbar"
        style={{ paddingBottom: 'calc(5rem + var(--app-safe-bottom, 0px))' }}
      >
        {isFetching && pendingWinners.length === 0 ? (
          <p className="text-gray-400 text-center mt-8">Cargando premios...</p>
        ) : filteredWinners.map(w => (
          <div key={w.key_id} className="flex flex-col gap-2 bg-slate-900 border border-amber-500/30 ring-1 ring-amber-500/20 p-3.5 rounded-xl relative shadow-md">
            {/* Cabecera del Ticket: Izquierda Sorteo/Ticket | Rosadito: Números Ganadores | Rojo: Monto | Morado: Botón WhatsApp */}
            <div className="flex justify-between items-center gap-2 pb-2.5 border-b border-slate-800">
              <div className="flex flex-col flex-1 min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-sm font-black text-sky-400 tracking-wide uppercase truncate">
                    {w.lottery_name || 'Sorteo'}
                  </span>
                  {w.lottery_time && (
                    <span className="text-[10px] font-bold text-amber-300 bg-amber-950/70 border border-amber-500/40 px-1.5 py-0.5 rounded shrink-0">
                      {w.lottery_time}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-gray-400 mt-0.5 truncate">
                  Ticket <span className="text-white font-mono font-bold">#{w.ticket_number || w.ticket_id.split('-')[0].toUpperCase()}</span>
                  {w.ticket_date && <span className="text-slate-400 font-medium ml-1">({w.ticket_date})</span>}
                </div>
              </div>

              {/* Rosadito (Números con los que ganó) + Rojo (Monto) + Morado (Botón WhatsApp oficial) */}
              <div className="flex items-center gap-2 shrink-0">
                {/* Rosadito: Números Ganadores */}
                <div className="flex flex-col items-center justify-center bg-teal-950/60 border border-teal-500/40 px-2 py-1 rounded-lg max-w-[92px]">
                  <span className="text-[8px] text-teal-300 font-bold uppercase tracking-wider leading-none mb-0.5">Ganó</span>
                  <span className="text-teal-300 font-mono text-sm sm:text-base font-black leading-tight text-center break-words">
                    {w.number}
                  </span>
                </div>

                {/* Rojo: Monto del Premio */}
                <div className="flex flex-col items-end">
                  {w.alreadyPaid > 0 && (
                    <span className="text-gray-500 font-mono text-[10px] line-through leading-none">${w.grossPrize.toFixed(2)}</span>
                  )}
                  <span className="text-amber-400 font-mono text-lg sm:text-xl font-black leading-tight">
                    ${w.remainingPrize.toFixed(2)}
                  </span>
                  {w.alreadyPaid > 0 && (
                    <span className="text-orange-400 font-mono text-[9px] leading-none">(-${w.alreadyPaid.toFixed(2)})</span>
                  )}
                </div>

                {/* Morado: Botón de WhatsApp con icono oficial */}
                <button
                  type="button"
                  onClick={() => handleShareWhatsApp(w)}
                  className="w-10 h-10 rounded-full bg-[#25D366] hover:bg-[#22c35e] active:scale-95 flex items-center justify-center shadow-md border border-white/25 shrink-0 transition-transform"
                  title="Compartir premio por WhatsApp"
                  aria-label="Compartir premio por WhatsApp"
                >
                  <svg viewBox="0 0 32 32" className="w-6 h-6 fill-white" aria-hidden="true">
                    <path d="M16.004 2.667C8.64 2.667 2.667 8.64 2.667 16.004c0 2.353.615 4.651 1.784 6.678L2.56 29.58l7.065-1.853a13.28 13.28 0 0 0 6.379 1.624h.006c7.363 0 13.337-5.973 13.337-13.337 0-3.562-1.387-6.912-3.907-9.431a13.249 13.249 0 0 0-9.436-3.916zm0 24.442h-.005a11.074 11.074 0 0 1-5.646-1.547l-.405-.24-4.193 1.1 1.12-4.088-.264-.42a11.06 11.06 0 0 1-1.696-5.908c0-6.113 4.974-11.087 11.094-11.087 2.962 0 5.747 1.155 7.84 3.251a11.024 11.024 0 0 1 3.246 7.841c0 6.115-4.975 11.098-11.091 11.098zm6.082-8.308c-.333-.167-1.972-.973-2.278-1.084-.305-.112-.528-.167-.75.167-.223.333-.861 1.084-1.056 1.307-.194.222-.389.25-.722.083-.333-.167-1.408-.519-2.681-1.655-.991-.884-1.66-1.976-1.855-2.31-.194-.333-.021-.513.146-.68.15-.149.333-.389.5-.583.167-.195.222-.334.333-.556.112-.222.056-.417-.027-.583-.084-.167-.75-1.807-1.028-2.474-.271-.65-.546-.562-.75-.572-.194-.01-.417-.012-.639-.012s-.583.084-.889.417c-.305.334-1.167 1.14-1.167 2.78 0 1.64 1.194 3.225 1.361 3.447.167.222 2.35 3.588 5.694 5.032.795.344 1.416.549 1.9.702.798.254 1.525.218 2.099.132.641-.096 1.972-.806 2.25-1.584.278-.778.278-1.445.195-1.584-.084-.14-.306-.223-.639-.389z" />
                  </svg>
                </button>
              </div>
            </div>

            <div className="flex justify-between items-center text-gray-400 text-xs mt-0.5">
              <div className="flex flex-col">
                <span className="text-xs text-slate-300 font-semibold">{w.description}</span>
                <span className="text-xs mt-0.5">Cliente: <span className="text-white font-bold">{w.client || 'General'}</span></span>
              </div>
              <span className="text-amber-400 font-bold text-[11px] bg-amber-950/60 border border-amber-500/40 px-2.5 py-0.5 rounded-lg shrink-0">Pendiente</span>
            </div>

            {/* Acciones de Payout */}
            <div className="flex gap-2.5 mt-2.5 pt-2.5 border-t border-slate-800/80">
              <button
                className="flex-1 bg-slate-800 hover:bg-slate-700 active:bg-slate-600 text-white font-bold py-3 rounded-xl text-sm border border-slate-600 shadow-sm transition-all active:scale-95"
                onClick={() => setViewingTicketId(w.ticket_id)}
              >
                Detalles
              </button>

              <button
                className="flex-1 bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 active:scale-95 text-white font-black py-3 px-2 rounded-xl text-sm shadow-md border border-teal-400/40 flex items-center justify-center gap-1.5 transition-all"
                onClick={() => handlePay(w)}
                disabled={payingId === w.ticket_id}
              >
                {payingId === w.ticket_id ? (
                  <span className="text-white font-bold">Procesando...</span>
                ) : (
                  <span className="text-white font-black tracking-wide truncate">💰 PAGAR ${w.remainingPrize.toFixed(2)}</span>
                )}
              </button>
            </div>
          </div>
        ))}
        {/* Sección Independiente de Premios PALETS ($1.00 c/u) */}
        {filteredPaletWinners.length > 0 && (
          <div className="pt-3 mt-2 border-t border-amber-600/40 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-black text-amber-400 uppercase tracking-wider">
                🎯 Premios PALETS Pendientes ({filteredPaletWinners.length})
              </span>
              <span className="text-xs font-mono font-black text-amber-300">
                Subtotal: ${totalPendingPalet.toFixed(2)}
              </span>
            </div>
            {filteredPaletWinners.map((pw) => {
              const clientLabel = formatPaletClientDisplay(pw.client_name, pw.client_identifier, pw.ticket_id, pw.ticket_number);
              return (
                <div key={pw.ticket_id} className="flex flex-col gap-2 bg-slate-900 border border-amber-500/50 ring-1 ring-amber-500/30 p-3.5 rounded-xl shadow-md">
                  <div className="flex justify-between items-center gap-2 pb-2.5 border-b border-slate-800">
                    <div className="flex flex-col flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[10px] font-black bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1.5 py-0.5 rounded">
                          🎯 PALET
                        </span>
                        <span className="text-sm font-black text-sky-400 truncate">
                          {pw.draw_name || pw.draw_id}
                        </span>
                      </div>
                      <div className="text-[11px] text-gray-400 mt-0.5 truncate">
                        Ticket <span className="text-white font-mono font-bold">#{pw.ticket_number || pw.ticket_id.split('-')[0].toUpperCase()}</span>
                        <span className="text-slate-400 ml-1">({pw.ticket_date})</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <div className="flex flex-col items-center justify-center bg-amber-950/60 border border-amber-500/40 px-2 py-1 rounded-lg max-w-[100px]">
                        <span className="text-[8px] text-amber-300 font-bold uppercase tracking-wider leading-none mb-0.5">Palet</span>
                        <span className="text-amber-300 font-mono text-xs sm:text-sm font-black leading-tight text-center">
                          {pw.winning_numbers}
                        </span>
                      </div>

                      <div className="flex flex-col items-end">
                        <span className="text-amber-400 font-mono text-lg sm:text-xl font-black leading-tight">
                          ${pw.remaining_prize.toFixed(2)}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleSharePaletWhatsApp(pw)}
                        className="w-10 h-10 rounded-full bg-[#25D366] hover:bg-[#22c35e] active:scale-95 flex items-center justify-center shadow-md border border-white/25 shrink-0"
                        title="Compartir premio PALET por WhatsApp"
                      >
                        <svg viewBox="0 0 32 32" className="w-6 h-6 fill-white" aria-hidden="true">
                          <path d="M16.004 2.667C8.64 2.667 2.667 8.64 2.667 16.004c0 2.353.615 4.651 1.784 6.678L2.56 29.58l7.065-1.853a13.28 13.28 0 0 0 6.379 1.624h.006c7.363 0 13.337-5.973 13.337-13.337 0-3.562-1.387-6.912-3.907-9.431a13.249 13.249 0 0 0-9.436-3.916zm0 24.442h-.005a11.074 11.074 0 0 1-5.646-1.547l-.405-.24-4.193 1.1 1.12-4.088-.264-.42a11.06 11.06 0 0 1-1.696-5.908c0-6.113 4.974-11.087 11.094-11.087 2.962 0 5.747 1.155 7.84 3.251a11.024 11.024 0 0 1 3.246 7.841c0 6.115-4.975 11.098-11.091 11.098zm6.082-8.308c-.333-.167-1.972-.973-2.278-1.084-.305-.112-.528-.167-.75.167-.223.333-.861 1.084-1.056 1.307-.194.222-.389.25-.722.083-.333-.167-1.408-.519-2.681-1.655-.991-.884-1.66-1.976-1.855-2.31-.194-.333-.021-.513.146-.68.15-.149.333-.389.5-.583.167-.195.222-.334.333-.556.112-.222.056-.417-.027-.583-.084-.167-.75-1.807-1.028-2.474-.271-.65-.546-.562-.75-.572-.194-.01-.417-.012-.639-.012s-.583.084-.889.417c-.305.334-1.167 1.14-1.167 2.78 0 1.64 1.194 3.225 1.361 3.447.167.222 2.35 3.588 5.694 5.032.795.344 1.416.549 1.9.702.798.254 1.525.218 2.099.132.641-.096 1.972-.806 2.25-1.584.278-.778.278-1.445.195-1.584-.084-.14-.306-.223-.639-.389z" />
                        </svg>
                      </button>
                    </div>
                  </div>

                  <div className="flex justify-between items-center text-gray-400 text-xs mt-0.5">
                    <div className="flex flex-col">
                      <span className="text-xs text-slate-300 font-semibold">{pw.description}</span>
                      <span className="text-xs mt-0.5">
                        Cliente: <span className="text-white font-bold">{clientLabel}</span> · Resultado: <strong className="font-mono text-emerald-300">{pw.winning_number}</strong>
                      </span>
                    </div>
                    <span className="text-amber-400 font-bold text-[11px] bg-amber-950/60 border border-amber-500/40 px-2.5 py-0.5 rounded-lg shrink-0">Pendiente</span>
                  </div>

                  <div className="flex gap-2.5 mt-2 pt-2 border-t border-slate-800/80">
                    <button
                      type="button"
                      className="flex-1 bg-slate-800 hover:bg-slate-700 text-white font-bold py-2.5 rounded-xl text-sm border border-slate-600"
                      onClick={() => handleViewPaletDetails(pw)}
                    >
                      Detalles
                    </button>
                    <button
                      type="button"
                      className="flex-1 bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 text-white font-black py-2.5 px-2 rounded-xl text-sm shadow-md border border-amber-400/40 flex items-center justify-center gap-1.5"
                      onClick={() => handlePayPalet(pw)}
                      disabled={payingId === pw.ticket_id}
                    >
                      {payingId === pw.ticket_id ? 'Procesando...' : `💰 PAGAR $${pw.remaining_prize.toFixed(2)}`}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {!isFetching && filteredWinners.length === 0 && filteredPaletWinners.length === 0 && (
          <div className="text-center py-12">
            <p className="text-gray-400 font-bold text-base">No hay premios pendientes de pago.</p>
          </div>
        )}
      </div>

      {viewingTicketId && <TicketDetailsModal ticketId={viewingTicketId} onClose={() => setViewingTicketId(null)} />}
      {viewingPaletTicket && (
        <PaletTicketDetailsModal
          ticket={viewingPaletTicket}
          settings={paletSettings}
          onClose={() => setViewingPaletTicket(null)}
          onUpdated={() => loadWinners()}
        />
      )}
    </div>
  );
}
