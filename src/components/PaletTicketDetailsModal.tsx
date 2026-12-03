import { useState } from 'react';
import { Printer, X, CheckCircle2, XCircle, Trophy, Clock } from 'lucide-react';
import {
  DEFAULT_PALET_SETTINGS,
  PALET_FIXED_UNIT_PRICE,
  formatPaletClientDisplay,
  type PaletSettings,
  type PaletTicketRecord,
} from '../utils/paletRules';
import { buildPaletPrizeLinesText, buildPaletTicketPrintText, printPaletText } from '../utils/paletTicketPrint';
import { incrementPaletReprint } from '../services/paletService';
import { useStore } from '../store/useStore';
import { formatPanamaTime } from '../utils/dateUtils';

interface Props {
  ticket: PaletTicketRecord;
  settings?: PaletSettings;
  onClose: () => void;
  onUpdated?: () => void;
}

export default function PaletTicketDetailsModal({ ticket, settings = DEFAULT_PALET_SETTINGS, onClose, onUpdated }: Props) {
  const store = useStore();
  const [printing, setPrinting] = useState(false);

  const ref = `#${ticket.ticket_number || ticket.id.split('-')[0].toUpperCase()}`;
  const clientDisplay = formatPaletClientDisplay(
    ticket.client_name,
    ticket.client_identifier,
    ticket.id,
    ticket.ticket_number
  );
  const prizeLines = buildPaletPrizeLinesText(settings);

  const handleReprint = async () => {
    setPrinting(true);
    try {
      await incrementPaletReprint(ticket.id).catch(() => {});
      const text = buildPaletTicketPrintText(ticket, {
        ticketHeader: store.ticketHeader,
        ticketFooter: store.ticketFooter,
        settings,
        isReprint: true,
      });
      await printPaletText(text);
      onUpdated?.();
    } finally {
      setPrinting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/80 flex items-center justify-center modal-safe-container z-50">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-md modal-safe-panel overflow-y-auto text-white shadow-2xl p-4 sm:p-5 flex flex-col gap-4">
        <div className="flex justify-between items-center border-b border-slate-800 pb-3">
          <div>
            <h3 className="text-lg font-black text-amber-400 font-mono m-0">PALET {ref}</h3>
            <span className="text-xs text-slate-400">
              {ticket.draw_name || ticket.draw_id} · {String(ticket.date).slice(0, 10)} {formatPanamaTime(ticket.created_at, false)} (PA)
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-800 text-slate-300 hover:text-white"
            aria-label="Cerrar detalle"
          >
            <X size={18} />
          </button>
        </div>

        {/* Estado y auditoría */}
        <div className="grid grid-cols-2 gap-2 text-xs bg-slate-950/70 p-3 rounded-xl border border-slate-800">
          <div>
            <span className="text-slate-400 block">Cliente</span>
            <strong className="text-white">{clientDisplay}</strong>
          </div>
          <div>
            <span className="text-slate-400 block">Operador / Origen</span>
            <strong className="text-white">{ticket.vendor_id} ({ticket.source || 'POS'})</strong>
          </div>
          <div>
            <span className="text-slate-400 block">Estado</span>
            {ticket.status === 'cancelled' ? (
              <span className="text-red-400 font-bold inline-flex items-center gap-1"><XCircle size={13} /> ANULADO</span>
            ) : ticket.status === 'paid' ? (
              <span className="text-blue-400 font-bold inline-flex items-center gap-1"><Trophy size={13} /> PREMIO PAGADO</span>
            ) : (
              <span className="text-emerald-400 font-bold inline-flex items-center gap-1"><CheckCircle2 size={13} /> VÁLIDO</span>
            )}
          </div>
          <div>
            <span className="text-slate-400 block">Reimpresiones</span>
            <strong className="text-slate-200">{ticket.reprint_count ?? 0}</strong>
          </div>
        </div>

        {ticket.status === 'cancelled' && (
          <div className="bg-red-950/40 border border-red-800/60 rounded-xl p-3 text-xs text-red-200 space-y-1">
            <div className="font-bold text-red-400">Auditoría de Anulación (Registro histórico conservado)</div>
            <div>Anulado por: <strong>{ticket.cancelled_by || '—'}</strong></div>
            <div>Motivo: <strong>{ticket.cancel_reason || '—'}</strong></div>
            {ticket.cancelled_at && (
              <div className="flex items-center gap-1 text-red-300/80">
                <Clock size={12} /> {formatPanamaTime(ticket.cancelled_at, true)} (Panamá)
              </div>
            )}
          </div>
        )}

        {ticket.palet_payout && (
          <div className="bg-emerald-950/40 border border-emerald-700/60 rounded-xl p-3 text-xs text-emerald-100 space-y-1">
            <div className="font-bold text-emerald-400">Detalle de Premio Pagado</div>
            <div>Monto pagado: <strong className="text-lg font-mono">${Number(ticket.palet_payout.amount).toFixed(2)}</strong></div>
            <div>Regla(s): <strong>{ticket.palet_payout.matched_rules}</strong></div>
            <div>Resultado oficial: <strong className="font-mono">{ticket.palet_payout.winning_number}</strong></div>
            <div>Pagado por: <strong>{ticket.palet_payout.paid_by_name || ticket.palet_payout.paid_by}</strong></div>
          </div>
        )}

        {/* Combinaciones jugadas */}
        <div>
          <h4 className="text-xs uppercase tracking-wider text-slate-400 font-bold mb-2">
            Combinaciones (${(ticket.unit_price || PALET_FIXED_UNIT_PRICE).toFixed(2)} c/u)
          </h4>
          <div className="space-y-1.5">
            {(ticket.palet_plays || []).map((p) => {
              const qty = Math.max(1, Math.floor(Number(p.quantity) || Number(p.amount) || 1));
              const subtotal = qty * PALET_FIXED_UNIT_PRICE;
              return (
                <div key={p.id} className="flex justify-between items-center bg-slate-800/70 px-3 py-2 rounded-lg text-sm font-mono">
                  <span className="font-black text-amber-300">{p.numbers}</span>
                  <span className="text-slate-300">{qty} u. × ${PALET_FIXED_UNIT_PRICE.toFixed(2)}</span>
                  <span className="font-bold text-teal-400">${subtotal.toFixed(2)}</span>
                </div>
              );
            })}
          </div>
          <div className="flex justify-between items-center mt-3 pt-2 border-t border-slate-800 text-base font-black">
            <span className="text-slate-300">TOTAL</span>
            <span className="text-teal-400 font-mono">${Number(ticket.total_amount).toFixed(2)}</span>
          </div>
        </div>

        {/* 4 premios ordenados por separado */}
        <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-3 text-xs">
          <div className="font-bold text-amber-400 mb-1.5">Tabla Oficial de Premios (Ordenados)</div>
          <div className="grid grid-cols-2 gap-1 text-slate-300 font-mono">
            {prizeLines.map((line) => (
              <div key={line}>{line}</div>
            ))}
          </div>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleReprint}
            disabled={printing}
            className="flex-1 bg-blue-600 hover:bg-blue-500 text-white py-2.5 rounded-xl font-bold text-sm flex items-center justify-center gap-1.5"
          >
            <Printer size={16} /> {printing ? 'Imprimiendo...' : 'Re-imprimir'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex-1 bg-slate-700 hover:bg-slate-600 text-slate-200 py-2.5 rounded-xl font-bold text-sm"
          >
            Cerrar
          </button>
        </div>
      </div>
    </div>
  );
}
