import { useState, useEffect } from 'react';
import { supabase } from '../../utils/supabase';
import { useStore } from '../../store/useStore';
import { getLocalISODate, getStartOfDayUTC, getEndOfDayUTC } from '../../utils/dateUtils';
import { Printer, Calendar, Banknote } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { BluetoothSerial } from '@e-is/capacitor-bluetooth-serial';

export default function CashClose() {
  const store = useStore();
  const [loading, setLoading] = useState(true);
  
  // Data State
  const [totalSales, setTotalSales] = useState(0);
  const [sales020, setSales020] = useState(0);
  const [sales025, setSales025] = useState(0);
  const [tickets020, setTickets020] = useState(0);
  const [tickets025, setTickets025] = useState(0);
  const [totalPayouts, setTotalPayouts] = useState(0);
  const [payouts020, setPayouts020] = useState(0);
  const [payouts025, setPayouts025] = useState(0);
  
  const commissionPerc = store.currentUser?.commission || 0;
  const targetDate = getLocalISODate();

  const fetchCloseData = async () => {
    setLoading(true);
    try {
      const vendorId = store.currentUser?.username || 'vendedor_desconocido';

      // 1. Fetch Sales for Today with ticket_numbers to identify modality
      const { data: tickets, error: tErr } = await supabase
        .from('tickets')
        .select('id, total_amount, status, created_at, ticket_numbers(amount)')
        .eq('vendor_id', vendorId)
        .gte('created_at', getStartOfDayUTC(targetDate))
        .lte('created_at', getEndOfDayUTC(targetDate));

      let salesCalc = 0;
      let s020 = 0;
      let s025 = 0;
      let t020 = 0;
      let t025 = 0;
      const ticketModalityMap: Record<string, '0.20' | '0.25'> = {};

      if (!tErr && tickets) {
        tickets.forEach(t => {
           // Enforce strict local date match to prevent UTC boundary shifts
           const ticketDate = t.created_at ? getLocalISODate(new Date(t.created_at)) : null;
           if (ticketDate && ticketDate !== targetDate) return;

           if (t.status !== 'cancelled') {
             const amt = parseFloat(t.total_amount) || 0;
             salesCalc += amt;

             const numbers = t.ticket_numbers || [];
             const viles = numbers.reduce((sum: number, tn: any) => sum + (parseFloat(tn.amount) || 0), 0) || 1;
             const isQuarter = (amt / viles) >= 0.235;
             const mod = isQuarter ? '0.25' : '0.20';
             ticketModalityMap[t.id] = mod;

             if (isQuarter) {
               s025 += amt;
               t025 += 1;
             } else {
               s020 += amt;
               t020 += 1;
             }
           }
        });
      }
      setTotalSales(salesCalc);
      setSales020(s020);
      setSales025(s025);
      setTickets020(t020);
      setTickets025(t025);

      // 2. Fetch Payouts for Today's Tickets
      const vendorDbId = store.currentUser?.id || '00000000-0000-0000-0000-000000000000';
      let payoutsCalc = 0;
      let p020 = 0;
      let p025 = 0;
      if (tickets && tickets.length > 0) {
         const ticketIds = tickets.map(t => t.id);
         const { data: payouts, error: pErr } = await supabase
            .from('payouts')
            .select('amount, ticket_id')
            .eq('paid_by', String(vendorDbId))
            .in('ticket_id', ticketIds);

         if (!pErr && payouts) {
            payouts.forEach(p => {
              const pAmt = parseFloat(p.amount) || 0;
              payoutsCalc += pAmt;
              const mod = (p.ticket_id && ticketModalityMap[p.ticket_id]) || '0.20';
              if (mod === '0.25') {
                p025 += pAmt;
              } else {
                p020 += pAmt;
              }
            });
         }
      }
      setTotalPayouts(payoutsCalc);
      setPayouts020(p020);
      setPayouts025(p025);

    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchCloseData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const totalCommission = totalSales * (commissionPerc / 100);
  const totalNet = totalSales - totalCommission - totalPayouts;

  const handlePrintZ = async () => {
     const text = `${store.ticketHeader}
--------------------------------
CIERRE DE CAJA "Z"
Fecha: ${targetDate}
Cajero: ${store.currentUser?.name || store.currentUser?.username || 'Vendedor'}
--------------------------------
DESGLOSE POR MODALIDAD:
Venta $0.20 (${tickets020} tks):  $${sales020.toFixed(2)}
Venta $0.25 (${tickets025} tks):  $${sales025.toFixed(2)}
--------------------------------
TOTAL VENTA BRUTA:  $${totalSales.toFixed(2)}
Comision (${commissionPerc}%):   -$${totalCommission.toFixed(2)}
Premios Pagados:   -$${totalPayouts.toFixed(2)}
--------------------------------
NETO A ENTREGAR:    $${totalNet.toFixed(2)}
--------------------------------
REPORTE OFICIAL DEL TURNO
${store.ticketFooter}

`;
     if (Capacitor.isNativePlatform()) {
         try {
             const targetMac = localStorage.getItem('bt_printer_mac');
             if (!targetMac) {
                 alert("¡Impresora no configurada! Vaya al menú lateral 'Agregar Impresora' primero.");
                 return;
             }
             
             await BluetoothSerial.connect({ address: targetMac });
             await BluetoothSerial.write({ address: targetMac, value: text });
             setTimeout(async () => {
                await BluetoothSerial.disconnect({ address: targetMac });
             }, 1000);
         } catch (e: any) {
             alert("Error Bluetooth Nativo: " + (e.message || JSON.stringify(e)));
             window.location.href = 'intent:' + encodeURIComponent(text) + '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
         }
     } else {
         const printDiv = document.getElementById('print-section');
         if (printDiv) {
           printDiv.innerHTML = `<pre style="font-family:monospace;white-space:pre-wrap;font-size:14px;color:black;">${text}</pre>`;
           setTimeout(() => window.print(), 50);
         } else {
           window.location.href = 'intent:' + encodeURIComponent(text) + '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
         }
     }
  };

  if (loading) {
     return <div className="p-6 text-center text-white">Preparando cálculo de caja...</div>;
  }

  return (
    <div className="flex flex-col h-full w-full overflow-y-auto no-scrollbar" style={{ padding: 'var(--spacing-md)' }}>
      <header style={{ marginBottom: 'var(--spacing-md)', paddingLeft: '3rem' }}>
         <h2 className="text-active">Cierre de Caja "Z"</h2>
         <span className="text-secondary" style={{ fontSize: '0.9rem' }}>Cuadre financiero del turno</span>
      </header>

      <div className="surface rounded-xl p-6 border border-slate-700 bg-slate-900 shadow-xl mb-6">
         <div className="flex justify-between items-center mb-6 border-b border-slate-800 pb-4">
            <span className="text-gray-400 font-bold uppercase text-xs flex items-center gap-2">
               <Calendar size={16} /> {targetDate}
            </span>
            <span className="text-teal-400 font-bold bg-teal-900/30 px-3 py-1 rounded-full text-xs">
               Turno Activo
            </span>
         </div>

         <div className="flex flex-col gap-3">
            {/* Desglose por Modalidad (Separado) */}
            <div className="grid grid-cols-2 gap-2">
               <div className="bg-sky-950/40 border border-sky-800/60 rounded-xl p-3 flex flex-col justify-between">
                  <div className="flex items-center justify-between mb-1">
                     <span className="text-[11px] font-bold text-sky-400 uppercase tracking-wide">Modalidad $0.20</span>
                     <span className="text-[10px] bg-sky-900/60 text-sky-200 px-1.5 py-0.5 rounded font-mono font-semibold">{tickets020} tks</span>
                  </div>
                  <div className="text-xl font-black text-white">${sales020.toFixed(2)}</div>
                  {totalPayouts > 0 && (
                     <div className="text-[11px] text-gray-400 mt-1">Premios: <span className="text-red-400 font-semibold">-${payouts020.toFixed(2)}</span></div>
                  )}
               </div>

               <div className="bg-purple-950/40 border border-purple-800/60 rounded-xl p-3 flex flex-col justify-between">
                  <div className="flex items-center justify-between mb-1">
                     <span className="text-[11px] font-bold text-purple-400 uppercase tracking-wide">Modalidad $0.25</span>
                     <span className="text-[10px] bg-purple-900/60 text-purple-200 px-1.5 py-0.5 rounded font-mono font-semibold">{tickets025} tks</span>
                  </div>
                  <div className="text-xl font-black text-white">${sales025.toFixed(2)}</div>
                  {totalPayouts > 0 && (
                     <div className="text-[11px] text-gray-400 mt-1">Premios: <span className="text-red-400 font-semibold">-${payouts025.toFixed(2)}</span></div>
                  )}
               </div>
            </div>

            {/* Total Venta Consolidada (Junto) */}
            <div className="bg-slate-800/60 border border-slate-700/60 p-4 rounded-xl flex flex-col gap-2.5">
               <div className="flex justify-between items-center">
                  <span className="text-gray-200 font-bold text-sm">Total Venta Bruta (0.20 + 0.25):</span>
                  <span className="text-white font-black text-xl">${totalSales.toFixed(2)}</span>
               </div>

               <div className="flex justify-between items-center text-sm border-t border-slate-700/50 pt-2">
                  <span className="text-gray-300 flex flex-col">
                    <span>Comisión Retenida:</span>
                    <span className="text-[11px] text-yellow-500 font-medium">{commissionPerc}% del total</span>
                  </span>
                  <span className="text-yellow-500 font-bold text-base">-${totalCommission.toFixed(2)}</span>
               </div>

               <div className="flex justify-between items-center text-sm border-t border-slate-700/50 pt-2">
                  <span className="text-gray-300">Premios Pagados:</span>
                  <span className="text-red-400 font-bold text-base">-${totalPayouts.toFixed(2)}</span>
               </div>
            </div>
         </div>

         <div className="mt-6 border-t-[3px] border-dashed border-slate-700 pt-6">
            <div className="flex flex-col items-center justify-center bg-teal-900/20 py-6 rounded-xl border border-teal-800/50">
               <span className="text-gray-400 uppercase tracking-widest text-xs font-bold mb-2">Efectivo Físico a Entregar</span>
               <span className="text-5xl font-black text-teal-400 drop-shadow-md">
                 ${Math.max(0, totalNet).toFixed(2)}
               </span>
               {totalNet < 0 && (
                 <span className="text-red-400 text-xs mt-2 font-bold bg-red-900/30 px-3 py-1 rounded-full">
                   (La banca te debe a ti: $${Math.abs(totalNet).toFixed(2)})
                 </span>
               )}
            </div>
         </div>
      </div>

      <button 
         onClick={handlePrintZ}
         className="w-full bg-blue-600 active:bg-blue-700 text-white font-bold p-4 rounded-xl flex justify-center items-center gap-3 shadow-lg"
      >
         <Printer size={22} /> Imprimir Comprobante "Z"
      </button>

      <div className="mt-4 p-4 bg-slate-800/50 rounded-xl border border-slate-700">
         <h4 className="text-sm font-bold text-gray-300 mb-2 flex items-center gap-2">
            <Banknote size={16} className="text-green-400" /> Instrucciones:
         </h4>
         <p className="text-xs text-gray-400 leading-relaxed">
            Este reporte agrupa matemáticamente todo lo que procesaste hoy desde tu dispositivo local. Verifica que el dinero en tus bolsillos coincida con el <strong>Efectivo Físico a Entregar</strong> antes de imprimir y entregárselo al supervisor de la agencia.
         </p>
      </div>

    </div>
  );
}
