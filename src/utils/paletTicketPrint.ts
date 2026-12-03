import { Capacitor } from '@capacitor/core';
import { BluetoothSerial } from '@e-is/capacitor-bluetooth-serial';
import {
  DEFAULT_PALET_SETTINGS,
  PALET_FIXED_UNIT_PRICE,
  formatPaletClientDisplay,
  type PaletSettings,
  type PaletTicketRecord,
} from './paletRules';
import { formatPanamaTime } from './dateUtils';

export function buildPaletPrizeLinesText(settings: PaletSettings = DEFAULT_PALET_SETTINGS): string[] {
  return [
    `Primero + Segundo: $${settings.prizeFirstSecond.toLocaleString('en-US')}`,
    `Segundo + Primero: $${settings.prizeSecondFirst.toLocaleString('en-US')}`,
    `Segundo + Tercero: $${settings.prizeSecondThird.toLocaleString('en-US')}`,
    `Tercero + Segundo: $${settings.prizeThirdSecond.toLocaleString('en-US')}`,
  ];
}

export function buildPaletTicketPrintText(
  ticket: PaletTicketRecord,
  options?: {
    ticketHeader?: string;
    ticketFooter?: string;
    settings?: PaletSettings;
    isReprint?: boolean;
  }
): string {
  const settings = options?.settings || DEFAULT_PALET_SETTINGS;
  const unitPrice = settings.unitPrice || PALET_FIXED_UNIT_PRICE;
  const ref = `#${ticket.ticket_number || ticket.id.split('-')[0].toUpperCase()}`;
  const clientDisplay = formatPaletClientDisplay(
    ticket.client_name,
    ticket.client_identifier,
    ticket.id,
    ticket.ticket_number
  );
  const drawLabel = (ticket.draw_name || ticket.draw_id).toUpperCase();
  const timeStr = formatPanamaTime(ticket.created_at, false);

  const lines: string[] = [
    options?.ticketHeader || 'GO',
    `=== PALETS ($${unitPrice.toFixed(2)} c/u) ===`,
    ...(options?.isReprint ? ['*** REIMPRESION DE TICKET ***'] : []),
    `Fecha: ${String(ticket.date).slice(0, 10)} ${timeStr} (PA)`,
    `Ticket: ${ref}`,
    `Cliente: ${clientDisplay}`,
    `Operador: ${String(ticket.vendor_id || 'CAJA').toUpperCase()}`,
    `Estado: ${ticket.status === 'cancelled' ? 'ANULADO' : ticket.status === 'paid' ? 'PAGADO' : 'VALIDO'}`,
    '',
    `${drawLabel}`,
    '----------------------',
    'COMB / CANT / TOTAL',
  ];

  let computedTotal = 0;
  for (const p of ticket.palet_plays || []) {
    const qty = Math.max(1, Math.floor(Number(p.quantity) || Number(p.amount) || 1));
    const sub = qty * unitPrice;
    computedTotal += sub;
    lines.push(`${p.numbers} / ${qty}x$${unitPrice.toFixed(2)} / $${sub.toFixed(2)}`);
  }

  lines.push('----------------------');
  lines.push(`TOTAL A PAGAR: $${(Number(ticket.total_amount) || computedTotal).toFixed(2)}`);
  lines.push('----------------------');
  lines.push('PREMIOS PALETS (ORDEN):');
  lines.push(...buildPaletPrizeLinesText(settings));
  lines.push('----------------------');
  if (ticket.palet_payout) {
    lines.push(`PREMIO PAGADO: $${Number(ticket.palet_payout.amount).toFixed(2)}`);
    lines.push(`Pagado por: ${ticket.palet_payout.paid_by}`);
    lines.push('----------------------');
  }
  lines.push(options?.ticketFooter || 'REVISE SU TICKET\nVALIDO POR 3 DIAS\n* GRACIAS POR PREFERIRNOS *');
  lines.push('');
  lines.push('');

  return lines.join('\n');
}

export async function printPaletText(ticketString: string): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    try {
      const targetMac = localStorage.getItem('bt_printer_mac');
      if (!targetMac) {
        alert('¡Impresora no configurada! En el MENÚ LATERAL entra a "Agregar Impresora", busca y selecciona tu impresora primero.');
        return;
      }

      await BluetoothSerial.connect({ address: targetMac });
      await BluetoothSerial.write({ address: targetMac, value: ticketString });
      setTimeout(async () => {
        try {
          await BluetoothSerial.disconnect({ address: targetMac });
        } catch {
          // ignore disconnect errors
        }
      }, 1000);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : JSON.stringify(e);
      alert('Error Bluetooth Nativo: ' + msg);
      window.location.href = 'intent:' + encodeURIComponent(ticketString) + '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
    }
    return;
  }

  const printDiv = document.getElementById('print-section');
  if (printDiv) {
    printDiv.innerHTML = `<pre style="font-family:monospace;white-space:pre-wrap;font-size:14px;color:black;text-align:left;">${ticketString}</pre>`;
    setTimeout(() => {
      window.print();
    }, 50);
  } else {
    window.location.href = 'intent:' + encodeURIComponent(ticketString) + '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
  }
}
