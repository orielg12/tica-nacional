import { getPanamaLocalISODate, getStartOfPanamaDayUTC, getEndOfPanamaDayUTC, formatPanamaTime } from '../../utils/dateUtils';
import { useState, useEffect } from 'react';
import { supabase } from '../../utils/supabase';
import { useStore } from '../../store/useStore';
import { isGranjitaLottery } from '../../utils/lotteryRules';
import { Search, Printer } from 'lucide-react';
import { BluetoothSerial } from '@e-is/capacitor-bluetooth-serial';
import { fetchPaletPayoutsScoped, fetchPaletSettings, fetchPaletTickets } from '../../services/paletService';
import { DEFAULT_PALET_SETTINGS, type PaletTicketRecord } from '../../utils/paletRules';

export default function Sales() {
  const store = useStore();
  const [tickets, setTickets] = useState<any[]>([]);
  const [paletTickets, setPaletTickets] = useState<PaletTicketRecord[]>([]);
  const [totalPayouts, setTotalPayouts] = useState(0);
  const [payouts020, setPayouts020] = useState(0);
  const [payouts025, setPayouts025] = useState(0);
  const [paletSales, setPaletSales] = useState(0);
  const [paletTicketsCount, setPaletTicketsCount] = useState(0);
  const [paletUnitsCount, setPaletUnitsCount] = useState(0);
  const [paletPayouts, setPaletPayouts] = useState(0);
  const [paletCommissionPct, setPaletCommissionPct] = useState(0);
  const [loading, setLoading] = useState(false);
  
  // Rango de fechas por defecto: Hoy (Panamá)
  const [startDate, setStartDate] = useState(getPanamaLocalISODate());
  const [endDate, setEndDate] = useState(getPanamaLocalISODate());

  const fetchSales = async () => {
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('tickets')
        .select('*, ticket_numbers(amount, draw_id)')
        .eq('vendor_id', store.currentUser?.username || 'vendedor_desconocido')
        .gte('created_at', getStartOfPanamaDayUTC(startDate))
        .lte('created_at', getEndOfPanamaDayUTC(endDate))
        .order('created_at', { ascending: false });
      
      if (!error && data) {
        setTickets(data);
        
        // Fetch payouts for these tickets
        const activeIds = data.filter(t => t.status !== 'cancelled').map(t => t.id);
        if (activeIds.length > 0) {
          const { data: payoutsData } = await supabase
            .from('payouts')
            .select('amount, ticket_id')
            .in('ticket_id', activeIds);
          
          let pTotal = 0;
          let p020 = 0;
          let p025 = 0;

          // Build local map for payouts modality
          const localModMap: Record<string, '0.20' | '0.25'> = {};
          data.filter(t => t.status !== 'cancelled').forEach(t => {
            const amt = parseFloat(t.total_amount || '0');
            const numbers = t.ticket_numbers || [];
            const viles = numbers.reduce((sum: number, tn: any) => sum + (parseFloat(tn.amount) || 0), 0) || 1;
            localModMap[t.id] = (amt / viles) >= 0.235 ? '0.25' : '0.20';
          });

          (payoutsData || []).forEach(p => {
            const pAmt = parseFloat(p.amount) || 0;
            pTotal += pAmt;
            if (localModMap[p.ticket_id] === '0.25') {
              p025 += pAmt;
            } else {
              p020 += pAmt;
            }
          });

          setTotalPayouts(pTotal);
          setPayouts020(p020);
          setPayouts025(p025);
        } else {
          setTotalPayouts(0);
          setPayouts020(0);
          setPayouts025(0);
        }
      } else {
        console.error("Supabase Error:", error);
      }

      // Fetch independent PALETS sales, settings and payouts for this vendor & date range
      const vendorId = store.currentUser?.username || 'vendedor_desconocido';
      const [paletRows, pCfg, paletPayRows] = await Promise.all([
        fetchPaletTickets({
          startDate,
          endDate,
          vendorId,
        }).catch(() => [] as PaletTicketRecord[]),
        fetchPaletSettings().catch(() => DEFAULT_PALET_SETTINGS),
        fetchPaletPayoutsScoped({
          startDate,
          endDate,
          paidBy: vendorId,
        }).catch(() => []),
      ]);

      setPaletTickets(paletRows);
      let pSales = 0;
      let pTks = 0;
      let pUnits = 0;
      paletRows.forEach((pt) => {
        if (pt.status === 'cancelled' || pt.is_simulation) return;
        pTks += 1;
        const units = (pt.palet_plays || []).reduce(
          (s, pl) => s + Math.max(1, Math.floor(Number(pl.quantity) || Number(pl.amount) || 1)),
          0
        );
        pUnits += units;
        pSales += units * 1.00;
      });
      const pPaid = paletPayRows.reduce((sum, po) => sum + (Number(po.amount) || 0), 0);
      setPaletSales(pSales);
      setPaletTicketsCount(pTks);
      setPaletUnitsCount(pUnits);
      setPaletPayouts(pPaid);
      setPaletCommissionPct(pCfg.vendorCommissionPct ?? 0);
    } catch (err) {
      console.error("Network error on fetchSales:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSales();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  let sales020 = 0;
  let sales025 = 0;
  let tickets020 = 0;
  let tickets025 = 0;
  let salesGranjita = 0;
  let salesTraditional = 0;
  let ticketsGranjitaCount = 0;
  const ticketModalityMap: Record<string, '0.20' | '0.25'> = {};

  const validTickets = tickets.filter(t => t.status !== 'cancelled');
  validTickets.forEach(t => {
    const amt = parseFloat(t.total_amount || '0');
    const numbers = t.ticket_numbers || [];
    const viles = numbers.reduce((sum: number, tn: any) => sum + (parseFloat(tn.amount) || 0), 0) || 1;
    const isQuarter = (amt / viles) >= 0.235;
    const mod = isQuarter ? '0.25' : '0.20';
    ticketModalityMap[t.id] = mod;

    const isGranjita = numbers.some((tn: any) => isGranjitaLottery(tn.draw_id));
    if (isGranjita) {
      salesGranjita += amt;
      ticketsGranjitaCount += 1;
    } else {
      salesTraditional += amt;
    }

    if (mod === '0.25') {
      sales025 += amt;
      tickets025 += 1;
    } else {
      sales020 += amt;
      tickets020 += 1;
    }
  });

  const hasGranjita = salesGranjita > 0;
  const hasPalets = paletSales > 0 || paletPayouts > 0 || paletTickets.length > 0;

  const totalSales = sales020 + sales025;
  const activeCount = validTickets.length;
  const cancelledCount = tickets.filter(t => t.status === 'cancelled').length;
  const commissionPerc = store.currentUser?.commission || 0;
  const commissionCalculated = totalSales * (commissionPerc / 100);
  const totalNet = totalSales - commissionCalculated - totalPayouts;
  const paletCommission = paletSales * (paletCommissionPct / 100);
  const paletNet = paletSales - paletCommission - paletPayouts;
  const grandTotalNet = totalNet + paletNet;

  const handlePrintReport = async () => {
    const vendorName = store.currentUser?.username || 'VENDEDOR';
    const nowStr = `${getPanamaLocalISODate()} ${formatPanamaTime(new Date(), false)} (PA)`;
    const granjitaSection = hasGranjita ? `
--------------------------------
TRAD. vs LA GRANJITA:
Tradicional:    $${salesTraditional.toFixed(2)}
La Granjita (${ticketsGranjitaCount} tks): $${salesGranjita.toFixed(2)}` : '';

    const paletSection = hasPalets ? `
--------------------------------
VENTAS PALETS (INDEPENDIENTE):
Tickets PALETS: ${paletTicketsCount} (${paletUnitsCount} u. x $1.00)
Venta PALETS:   $${paletSales.toFixed(2)}
Comision PALETS (${paletCommissionPct}%): -$${paletCommission.toFixed(2)}
Premios PALETS: -$${paletPayouts.toFixed(2)}
SUBTOTAL PALETS: $${paletNet.toFixed(2)}` : '';

    const reportString = 
`================================
       CORTE DE VENTAS
================================
Cajero: ${vendorName.toUpperCase()}
Fecha Emisión: ${nowStr}
Rango: ${startDate} al ${endDate}
--------------------------------
SUBTOTAL TRADICIONAL:
Venta $0.20 (${tickets020} tks):  $${sales020.toFixed(2)}
Venta $0.25 (${tickets025} tks):  $${sales025.toFixed(2)}${granjitaSection}
Subtotal Bruto:     $${totalSales.toFixed(2)}
Tickets Válidos:    ${activeCount}
Tickets Anulados:   ${cancelledCount}
Comisión (${commissionPerc}%):   -$${commissionCalculated.toFixed(2)}
Premios Pagados:   -$${totalPayouts.toFixed(2)}
SUBTOTAL TRAD. NETO: $${totalNet.toFixed(2)}${paletSection}
--------------------------------
TOTAL GENERAL A ENTREGAR: $${grandTotalNet.toFixed(2)}
================================




`;

    try {
      // 1. Android APK vía Bluetooth Serial nativo
      if ((window as any).Capacitor?.isNativePlatform?.()) {
        const targetMac = localStorage.getItem('bt_printer_mac');
        if (targetMac) {
          await BluetoothSerial.connect({ address: targetMac });
          await BluetoothSerial.write({ address: targetMac, value: reportString });
          setTimeout(async () => {
            await BluetoothSerial.disconnect({ address: targetMac });
          }, 1000);
          return;
        }
        window.location.href = 'intent:' + encodeURIComponent(reportString) + '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
        return;
      }

      // 2. Navegador / PC
      const printDiv = document.getElementById('print-section');
      if (printDiv) {
        printDiv.innerHTML = `<pre style="font-family:monospace;white-space:pre-wrap;font-size:14px;color:black;text-align:left;">${reportString}</pre>`;
        setTimeout(() => { window.print(); }, 50);
      } else {
        window.location.href = 'intent:' + encodeURIComponent(reportString) + '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
      }
    } catch (e: any) {
      console.warn("Error imprimiendo reporte:", e);
      window.location.href = 'intent:' + encodeURIComponent(reportString) + '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
    }
  };

  return (
    <div
      className="flex flex-col h-full min-h-0 w-full overflow-y-auto no-scrollbar"
      style={{ padding: 'var(--spacing-md)', paddingBottom: 'calc(4rem + var(--app-safe-bottom, 0px))' }}
    >
      <header style={{ marginBottom: 'var(--spacing-md)' }}>
         <h2 className="text-active">Reporte de Ventas</h2>
         <span className="text-secondary" style={{ fontSize: '0.9rem' }}>Consulta tu histórico de tickets</span>
      </header>

      {/* Controladores de Fechas */}
      <div className="surface flex-col gap-sm p-4 rounded-xl shadow-md border border-slate-800 bg-slate-900 mb-4">
         <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="flex-col w-full">
               <label className="text-gray-400 text-xs uppercase font-bold mb-1">Desde</label>
               <input 
                 type="date" 
                 value={startDate} 
                 onChange={e => setStartDate(e.target.value)}
                 className="w-full bg-slate-800 text-white rounded-lg p-2 border border-slate-700 outline-none"
               />
            </div>
            <div className="flex-col w-full">
               <label className="text-gray-400 text-xs uppercase font-bold mb-1">Hasta</label>
               <input 
                 type="date" 
                 value={endDate} 
                 onChange={e => setEndDate(e.target.value)}
                 className="w-full bg-slate-800 text-white rounded-lg p-2 border border-slate-700 outline-none"
               />
            </div>
         </div>
         <button 
           onClick={fetchSales}
           className="w-full bg-teal-600 active:bg-teal-500 text-white font-bold p-3 rounded-lg flex justify-center items-center gap-2 mt-2"
         >
           <Search size={18} /> Consultar
         </button>
      </div>

      {loading ? (
        <div style={{ padding: '2rem', textAlign: 'center' }} className="text-white">Calculando...</div>
      ) : (
        <>
          {/* TABLA DE RESULTADOS */}
          <div className="surface flex-col gap-2 text-white p-3.5 rounded-xl border border-slate-700 bg-slate-900 shadow-md">
            <div className="flex justify-between items-center border-b border-slate-700 pb-1.5 mb-1">
              <h3 className="text-teal-400 font-bold text-xs uppercase tracking-wide">
                Resultados Consolidado
              </h3>
              <span className="text-[11px] text-gray-400 font-mono">
                {activeCount} tks válidos {cancelledCount > 0 && `· ${cancelledCount} anulados`}
              </span>
            </div>

            {/* Desglose por Modalidad (Separado) */}
            <div className="grid grid-cols-2 gap-2 my-1">
              <div className="bg-sky-950/40 border border-sky-800/60 rounded-lg p-2.5 flex flex-col justify-between">
                <div className="flex items-center justify-between text-xs text-sky-400 font-bold uppercase mb-0.5">
                  <span>Modalidad $0.20</span>
                  <span className="text-[10px] bg-sky-900/60 px-1.5 py-0.5 rounded text-sky-200 font-mono">{tickets020} tks</span>
                </div>
                <div className="text-lg font-black text-white">${sales020.toFixed(2)}</div>
                {payouts020 > 0 && (
                  <div className="text-[10px] text-gray-400 mt-0.5">Premios: <span className="text-red-400 font-semibold">-${payouts020.toFixed(2)}</span></div>
                )}
              </div>

              <div className="bg-purple-950/40 border border-purple-800/60 rounded-lg p-2.5 flex flex-col justify-between">
                <div className="flex items-center justify-between text-xs text-purple-400 font-bold uppercase mb-0.5">
                  <span>Modalidad $0.25</span>
                  <span className="text-[10px] bg-purple-900/60 px-1.5 py-0.5 rounded text-purple-200 font-mono">{tickets025} tks</span>
                </div>
                <div className="text-lg font-black text-white">${sales025.toFixed(2)}</div>
                {payouts025 > 0 && (
                  <div className="text-[10px] text-gray-400 mt-0.5">Premios: <span className="text-red-400 font-semibold">-${payouts025.toFixed(2)}</span></div>
                )}
              </div>
            </div>

            {/* Granjita breakdown — SOLO si hubo ventas Granjita en el periodo */}
            {hasGranjita && (
              <div className="bg-green-950/40 border border-green-700/60 rounded-lg p-2.5 mt-1">
                <div className="flex items-center justify-between text-xs text-green-400 font-bold uppercase mb-1">
                  <span>🚜 Tradicional vs La Granjita</span>
                  <span className="text-[10px] bg-green-900/60 px-1.5 py-0.5 rounded text-green-200 font-mono">{ticketsGranjitaCount} Granjita</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="bg-slate-900/60 rounded-lg p-2">
                    <div className="text-[10px] text-gray-500 uppercase font-bold">Tradicional</div>
                    <div className="text-base font-black text-sky-300">${salesTraditional.toFixed(2)}</div>
                  </div>
                  <div className="bg-slate-900/60 rounded-lg p-2">
                    <div className="text-[10px] text-green-400 uppercase font-bold">🚜 Granjita</div>
                    <div className="text-base font-black text-green-300">${salesGranjita.toFixed(2)}</div>
                  </div>
                </div>
              </div>
            )}

            {/* PALETS independiente ($1.00 c/u) */}
            {hasPalets && (
              <div className="bg-amber-950/40 border border-amber-700/60 rounded-lg p-2.5 mt-1 space-y-1">
                <div className="flex items-center justify-between text-xs text-amber-400 font-bold uppercase">
                  <span>🎯 Subtotal PALETS ($1.00 c/u)</span>
                  <span className="text-[10px] bg-amber-900/60 px-1.5 py-0.5 rounded text-amber-200 font-mono">
                    {paletTicketsCount} tks · {paletUnitsCount} u.
                  </span>
                </div>
                <div className="flex justify-between text-xs text-amber-100">
                  <span>Venta Bruta PALETS:</span>
                  <strong className="font-mono">${paletSales.toFixed(2)}</strong>
                </div>
                <div className="flex justify-between text-xs text-yellow-400">
                  <span>Comisión PALETS ({paletCommissionPct}%):</span>
                  <strong className="font-mono">-${paletCommission.toFixed(2)}</strong>
                </div>
                <div className="flex justify-between text-xs text-red-400">
                  <span>Premios PALETS Pagados:</span>
                  <strong className="font-mono">-${paletPayouts.toFixed(2)}</strong>
                </div>
                <div className="flex justify-between text-sm border-t border-amber-800/50 pt-1 font-black text-amber-300">
                  <span>Neto PALETS:</span>
                  <span className="font-mono">${paletNet.toFixed(2)}</span>
                </div>
              </div>
            )}

            {/* Subtotal Tradicional */}
            <div className="flex justify-between items-center text-sm pt-1 border-t border-slate-800">
               <span className="text-gray-200 font-bold">Subtotal Tradicional ($0.20 + $0.25):</span>
               <span className="font-extrabold text-white text-base">${totalSales.toFixed(2)}</span>
            </div>

            <div className="flex justify-between items-center text-sm">
               <span className="text-gray-300">Comisión Tradicional ({commissionPerc}%):</span>
               <span className="font-bold text-yellow-500">-${commissionCalculated.toFixed(2)}</span>
            </div>

            {totalPayouts > 0 && (
              <div className="flex justify-between items-center text-sm">
                 <span className="text-gray-300">Premios Tradicionales Pagados:</span>
                 <span className="font-bold text-red-400">-${totalPayouts.toFixed(2)}</span>
              </div>
            )}

            <div className="flex justify-between items-center text-sm">
               <span className="text-sky-300 font-bold">Neto Tradicional:</span>
               <span className="font-bold text-sky-300">${totalNet.toFixed(2)}</span>
            </div>

            <div className="flex justify-between items-center text-base mt-1 pt-1.5 border-t border-slate-700">
               <span className="text-gray-200 font-bold">Total General Efectivo a Entregar:</span>
               <span className={`font-black text-lg ${grandTotalNet >= 0 ? 'text-teal-400' : 'text-red-400'}`}>${grandTotalNet.toFixed(2)}</span>
            </div>

            <button
              onClick={handlePrintReport}
              disabled={tickets.length === 0 && paletTickets.length === 0}
              className="w-full bg-slate-800 hover:bg-slate-700 active:bg-slate-600 border border-teal-500/50 text-teal-300 font-bold p-2.5 rounded-lg flex justify-center items-center gap-2 mt-2 transition-colors disabled:opacity-50"
            >
              <Printer size={16} /> Imprimir Corte de Caja
            </button>
          </div>
          
          <div className="flex-1 flex flex-col mt-4 min-h-0">
              <h4 className="text-white opacity-50 mb-2 flex-none">Histórico de Movimientos</h4>
              <div className="flex-1 overflow-y-auto flex flex-col gap-sm pb-24 no-scrollbar">
                {paletTickets.length > 0 && (
                  <div className="mb-2 space-y-2">
                    <div className="text-[11px] font-black uppercase text-amber-400 tracking-wider">
                      🎯 Movimientos PALETS ({paletTickets.length})
                    </div>
                    {paletTickets.map(pt => (
                      <div key={pt.id} className="surface flex-col gap-sm border border-amber-700/50" style={{ padding: 'var(--spacing-md)', opacity: pt.status === 'cancelled' ? 0.6 : 1, backgroundColor: '#1e293b', borderRadius: '8px' }}>
                        <div className="flex justify-between items-center" style={{ borderBottom: '1px solid #334155', paddingBottom: '0.5rem' }}>
                          <div className="flex items-center gap-2">
                            <span className="text-bold text-amber-300 font-mono" style={{ fontSize: '0.9rem' }}>
                              PALET #{pt.ticket_number || pt.id.split('-')[0].toUpperCase()}
                            </span>
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-900/60 text-amber-300 border border-amber-700/50">
                              $1.00 c/u
                            </span>
                          </div>
                          <span className={pt.status === 'cancelled' ? 'text-red-400 font-bold' : 'text-teal-400 font-bold'}>
                            ${Number(pt.total_amount).toFixed(2)}
                          </span>
                        </div>
                        <div className="flex justify-between items-center text-gray-400" style={{ fontSize: '0.8rem' }}>
                          <span>{String(pt.date).slice(0, 10)} {formatPanamaTime(pt.created_at, false)} · {pt.draw_name || pt.draw_id}</span>
                          <span>{pt.status === 'cancelled' ? 'Anulado' : pt.status === 'paid' ? 'Pagado' : 'Válido'}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {tickets.map(t => {
                  const isGranjitaTicket = (t.ticket_numbers || []).some((tn: any) => isGranjitaLottery(tn.draw_id));
                  return (
                    <div key={t.id} className="surface flex-col gap-sm" style={{ padding: 'var(--spacing-md)', opacity: t.status === 'cancelled' ? 0.6 : 1, backgroundColor: '#1e293b', borderRadius: '8px' }}>
                       <div className="flex justify-between items-center" style={{ borderBottom: '1px solid #334155', paddingBottom: '0.5rem' }}>
                          <div className="flex items-center gap-2">
                             <span className="text-bold text-white" style={{ fontSize: '0.9rem' }}>{t.id.split('-')[0] || t.id}</span>
                             <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${ticketModalityMap[t.id] === '0.25' ? 'bg-purple-900/60 text-purple-300 border border-purple-700/50' : 'bg-sky-900/60 text-sky-300 border border-sky-700/50'}`}>
                                ${ticketModalityMap[t.id] || '0.20'}
                             </span>
                             {isGranjitaTicket && (
                               <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-green-900/60 text-green-300 border border-green-700/50">
                                 🚜 Granjita
                               </span>
                             )}
                          </div>
                          <span className={t.status === 'cancelled' ? 'text-red-400 font-bold' : 'text-teal-400 font-bold'}>
                            ${parseFloat(t.total_amount).toFixed(2)}
                          </span>
                       </div>
                       <div className="flex justify-between items-center text-gray-400" style={{ fontSize: '0.8rem' }}>
                          <span>{(t.created_at).replace('T', ' ').slice(0, 16)}</span>
                          <span>{t.status === 'cancelled' ? 'Anulado' : 'Válido'}</span>
                       </div>
                    </div>
                  );
                })}
                {tickets.length === 0 && paletTickets.length === 0 && (
                  <p className="text-secondary text-center mt-4">No hay ventas registradas en las fechas indicadas.</p>
                )}
              </div>
          </div>
        </>
      )}

    </div>
  );
}
