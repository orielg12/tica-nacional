import { useState, useEffect, useRef } from 'react';
import { supabase } from '../../utils/supabase';
import { useStore } from '../../store/useStore';
import TicketDetailsModal from '../../components/TicketDetailsModal';
import { fetchPendingWinners, type PendingWinner } from '../../services/prizeService';
import { getPanamaLocalISODate } from '../../utils/dateUtils';
import { formatLotteryTime, isGranjitaLottery } from '../../utils/lotteryRules';
import { formatAnimalDisplay } from '../../utils/granjitaAnimals';
import { RefreshCw, Calendar, MessageCircle } from 'lucide-react';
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
  const [searchTerm, setSearchTerm] = useState('');
  const [viewingTicketId, setViewingTicketId] = useState<string | null>(null);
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
      const winners = await fetchPendingWinners(vendorId, dateToFetch);
      setPendingWinners(winners);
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
    try {
      // Obtener los detalles del ticket para armar el mensaje idéntico al de TicketDetailsModal
      const { data: ticket } = await supabase
        .from('tickets')
        .select('*, ticket_numbers(*)')
        .eq('id', w.ticket_id)
        .single();

      if (ticket && ticket.ticket_numbers?.length > 0) {
        const items = ticket.ticket_numbers;
        const drawIds = [...new Set(items.map((i: any) => i.draw_id))];

        const { data: results } = await supabase
          .from('results')
          .select('*')
          .in('draw_id', drawIds);

        const totalViles = items.reduce((sum: number, item: any) => sum + (parseFloat(item.amount) || 0), 0) || 1;
        const unitPrice = (parseFloat(ticket.total_amount) / totalViles) >= 0.24 ? 0.25 : 0.20;

        let totalPrizesWon = 0;
        const itemWins: Record<string, { tier: string, prize: number, multiplier: number, winNum: string, details: { tier: string, prize: number }[] }> = {};

        items.forEach((n: any) => {
          const result = (results || []).find((r: any) => r.draw_id === n.draw_id);
          if (result && result.winning_number) {
            const lotConfig = store.lotteriesMaster.find((l: any) => l.id === n.draw_id);
            const isGranjita = isGranjitaLottery(lotConfig);
            const [first, second, third] = result.winning_number.split('-');
            const numPlayed = String(n.number_played).trim();
            const tiempos = parseFloat(n.amount) || 0;

            const isMatch = (played: string, winNum?: string) => {
              if (!winNum) return false;
              const p = String(played).trim();
              const w = String(winNum).trim();
              if (p === w) return true;
              if (isGranjita) {
                if (p === '00' || w === '00') return p === w;
                if (p.replace(/^0+/, '') === w.replace(/^0+/, '')) return true;
              }
              return false;
            };

            let prizeMultiplier = 0;
            const details: { tier: string, prize: number }[] = [];

            if (isMatch(numPlayed, first)) {
              const mult = (unitPrice === 0.25 ? 14 : 11);
              prizeMultiplier += mult;
              details.push({ tier: isGranjita ? 'Ganador' : '1er Premio', prize: tiempos * mult });
            }
            if (!isGranjita && isMatch(numPlayed, second)) {
              prizeMultiplier += 3;
              details.push({ tier: '2do Premio', prize: tiempos * 3 });
            }
            if (!isGranjita && isMatch(numPlayed, third)) {
              prizeMultiplier += 2;
              details.push({ tier: '3er Premio', prize: tiempos * 2 });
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
            let drawTotal = 0;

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
                drawTotal += d.prize;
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
      const lines: string[] = [
        '🎉 ¡Felicidades! Tienes un Premio 🎉',
        '',
        `${flag} Sorteo: ${w.lottery_name || ''}${w.lottery_time ? ` ${w.lottery_time}` : ''}`.trim(),
        `🎫 Jugaste: al ${w.number}`,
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

  const filteredWinners = pendingWinners.filter(w =>
    w.remainingPrize > 0 &&
    (w.ticket_id.split('-')[0].toLowerCase().includes(searchTerm.toLowerCase()) ||
    (w.client || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
    String(w.ticket_number || '').includes(searchTerm))
  );

  const totalPendingPrizes = filteredWinners.reduce((sum, w) => sum + w.remainingPrize, 0);

  return (
    <div className="flex flex-col h-[100dvh] w-full overflow-hidden bg-slate-950">
      {/* Top Header & Search (Fixed) */}
      <div className="flex-none p-4 pb-2">
        <div className="flex justify-between items-center mb-2">
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-bold text-teal-400">Resultados y Premios</h2>
            {totalPendingPrizes > 0 && (
              <span className="bg-amber-400/20 text-amber-300 border border-amber-400/40 text-xs px-2.5 py-0.5 rounded-full font-black">
                {filteredWinners.length}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {/* Banner Monto Total de Premios (Zona Amarilla) */}
            <div className="bg-gradient-to-r from-amber-500/20 to-yellow-500/20 border border-amber-400/50 px-3 py-1 rounded-xl flex items-center gap-1.5 shadow-sm">
              <span className="text-[10px] text-amber-200/90 font-bold uppercase tracking-wider">Total:</span>
              <span className="text-amber-400 font-mono font-black text-base tracking-tight">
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
        <div className="flex items-center justify-between gap-2 mb-2.5 bg-slate-900/90 px-3 py-2 rounded-xl border border-slate-800">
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
      <div className="flex-1 overflow-y-auto px-4 pt-1 pb-32 space-y-3 touch-pan-y no-scrollbar">
        {isFetching && pendingWinners.length === 0 ? (
          <p className="text-gray-400 text-center mt-8">Cargando premios...</p>
        ) : filteredWinners.map(w => (
          <div key={w.key_id} className="flex flex-col gap-2 bg-slate-900 border border-amber-500/30 ring-1 ring-amber-500/20 p-4 rounded-xl relative shadow-md">
            {/* Cabecera del Ticket: Sorteo + Hora (zona roja) y Número desplazado a la derecha */}
            <div className="flex justify-between items-center pb-2.5 border-b border-slate-800">
              <div className="flex flex-col">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-sm font-black text-sky-400 tracking-wide uppercase">
                    {w.lottery_name || 'Sorteo'}
                  </span>
                  {w.lottery_time && (
                    <span className="text-[11px] font-bold text-amber-300 bg-amber-950/70 border border-amber-500/40 px-1.5 py-0.5 rounded">
                      {w.lottery_time}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-gray-400 mt-0.5">
                  Ticket <span className="text-white font-mono font-bold">#{w.ticket_number || w.ticket_id.split('-')[0].toUpperCase()}</span>
                  {w.ticket_date && <span className="text-slate-400 font-medium ml-1.5">({w.ticket_date})</span>}
                </div>
              </div>

              {/* Número ganador desplazado a la derecha con el monto del premio */}
              <div className="flex items-center gap-3">
                <div className="flex flex-col items-center justify-center bg-teal-950/60 border border-teal-500/40 px-2.5 py-1 rounded-lg">
                  <span className="text-[9px] text-teal-300 font-bold uppercase tracking-wider">Número</span>
                  <span className="text-bold text-teal-300 font-mono text-xl font-black">{w.number}</span>
                </div>
                <div className="flex flex-col items-end">
                  {w.alreadyPaid > 0 && (
                    <span className="text-gray-500 font-mono text-xs line-through">${w.grossPrize.toFixed(2)}</span>
                  )}
                  <span className="text-amber-400 font-mono text-xl font-black">
                    ${w.remainingPrize.toFixed(2)}
                  </span>
                  {w.alreadyPaid > 0 && (
                    <span className="text-orange-400 font-mono text-[10px]">(-${w.alreadyPaid.toFixed(2)} cobrado)</span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex justify-between items-center text-gray-400 text-xs mt-0.5">
              <div className="flex flex-col">
                <span className="text-xs text-slate-300 font-semibold">{w.description}</span>
                <span className="text-xs mt-0.5">Cliente: <span className="text-white font-bold">{w.client || 'General'}</span></span>
              </div>
              <span className="text-amber-400 font-bold text-[11px] bg-amber-950/60 border border-amber-500/40 px-2.5 py-0.5 rounded-lg">Pendiente</span>
            </div>

            {/* Acciones de Payout y Compartir */}
            <div className="flex items-center gap-2 mt-3.5 pt-2.5 border-t border-slate-800/80">
              <button
                type="button"
                onClick={() => handleShareWhatsApp(w)}
                className="bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white font-bold px-3.5 py-3 rounded-xl text-xs sm:text-sm border border-emerald-400/40 shadow-sm transition-all active:scale-95 flex items-center justify-center gap-1.5 shrink-0"
                title="Compartir premio por WhatsApp"
              >
                <MessageCircle size={18} className="text-white" />
                <span>WhatsApp</span>
              </button>

              <button
                className="bg-slate-800 hover:bg-slate-700 active:bg-slate-600 text-gray-200 font-bold px-3.5 py-3 rounded-xl text-xs sm:text-sm border border-slate-700 shadow-sm transition-all active:scale-95 shrink-0"
                onClick={() => setViewingTicketId(w.ticket_id)}
              >
                Detalles
              </button>

              <button
                className="flex-1 min-w-0 bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 active:scale-95 text-white font-black py-3 px-2 rounded-xl text-xs sm:text-sm shadow-md border border-teal-400/40 flex items-center justify-center gap-1.5 transition-all"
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
        {!isFetching && filteredWinners.length === 0 && (
          <div className="text-center py-12">
            <p className="text-gray-400 font-bold text-base">No hay premios pendientes de pago.</p>
          </div>
        )}
      </div>

      {viewingTicketId && <TicketDetailsModal ticketId={viewingTicketId} onClose={() => setViewingTicketId(null)} />}
    </div>
  );
}
