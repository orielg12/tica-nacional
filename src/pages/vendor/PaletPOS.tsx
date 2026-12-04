import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useStore } from '../../store/useStore';
import { getAvailableLotteries, formatLotteryTime, type LotteryConfig } from '../../utils/lotteryRules';
import { getPanamaLocalISODate, getPanamaNowParts } from '../../utils/dateUtils';
import {
  PALET_APP_VERSION,
  PALET_FIXED_UNIT_PRICE,
  DEFAULT_PALET_SETTINGS,
  formatPaletClientDisplay,
  type PaletDrawConfig,
  type PaletSettings,
} from '../../utils/paletRules';
import {
  createPaletSale,
  fetchPaletDraws,
  fetchPaletSettings,
  generatePaletRequestId,
  type PaletSaleResult,
} from '../../services/paletService';
import { buildPaletPrizeLinesText, printPaletText } from '../../utils/paletTicketPrint';
import { supabase } from '../../utils/supabase';
import SafeTextInput from '../../components/shared/SafeTextInput';
import { Trash2, Plus, X, Printer as PrinterIcon, MessageCircle, Minus, AlertTriangle, Dices } from 'lucide-react';
import { Capacitor } from '@capacitor/core';

export default function PaletPOS() {
  const store = useStore();

  // TODOS los hooks declarados incondicionalmente arriba para cumplir Rules of Hooks
  const [lotteries, setLotteries] = useState<LotteryConfig[]>([]);
  const [paletDraws, setPaletDraws] = useState<PaletDrawConfig[]>([]);
  const [paletSettings, setPaletSettings] = useState<PaletSettings>(DEFAULT_PALET_SETTINGS);
  const [currentNumber, setCurrentNumber] = useState('');
  const [currentQuantity, setCurrentQuantity] = useState<number>(1);
  const [clientName, setClientName] = useState('');
  const [ticketDate, setTicketDate] = useState(() => getPanamaLocalISODate());

  const [isBusy, setIsBusy] = useState(false);
  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [printedTicket, setPrintedTicket] = useState<string | null>(null);
  const [confirmationMessage, setConfirmationMessage] = useState<string | null>(null);
  const [partialNotice, setPartialNotice] = useState<string | null>(null);
  const [isDesktop, setIsDesktop] = useState(false);

  // Idempotencia estable por lote de venta + sorteo para evitar doble cobro en reintentos
  const pendingRequestKeysRef = useRef<{ signature: string; keysByDraw: Record<string, string> }>({
    signature: '',
    keysByDraw: {},
  });

  const unitPrice = paletSettings.unitPrice || PALET_FIXED_UNIT_PRICE;
  const paletCart = store.paletCart;
  const selectedPaletLotteries = store.selectedPaletLotteries;

  const syncPaletServerConfig = useCallback(async () => {
    try {
      const [cfg, draws] = await Promise.all([fetchPaletSettings(), fetchPaletDraws()]);
      setPaletSettings(cfg);
      setPaletDraws(draws);
    } catch (e) {
      console.warn('Error sincronizando configuración PALETS:', e);
    }
  }, []);

  useEffect(() => {
    store.fetchLotteries();
    syncPaletServerConfig();

    const channel = supabase
      .channel('vendor-palets-rules-sync')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'palet_draws' }, syncPaletServerConfig)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'palet_settings' }, syncPaletServerConfig)
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncPaletServerConfig]);

  const enabledDrawSet = useMemo(() => {
    const set = new Set<string>();
    paletDraws.forEach((pd) => {
      if (pd.isEnabled) set.add(pd.drawId);
    });
    return set;
  }, [paletDraws]);

  useEffect(() => {
    const updateAvailable = () => {
      const allOpen = getAvailableLotteries(ticketDate, store.lotteriesMaster);
      const enabledOnly = allOpen.filter((l) => enabledDrawSet.has(l.id));
      setLotteries(enabledOnly);

      const currentSelected = useStore.getState().selectedPaletLotteries;
      const invalidSelected = currentSelected.filter((sl) => !enabledOnly.some((e) => e.id === sl.id));
      if (invalidSelected.length > 0) {
        invalidSelected.forEach((inv) => useStore.getState().togglePaletLottery(inv));
      }
    };

    updateAvailable();

    const handleFocus = (e?: Event) => {
      if (e?.type === 'visibilitychange' && document.visibilityState !== 'visible') return;
      useStore.getState().fetchLotteries();
      useStore.getState().fetchUsers();
      syncPaletServerConfig();
      updateAvailable();
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleFocus);

    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleFocus);
    };
  }, [store.lotteriesMaster, ticketDate, enabledDrawSet, syncPaletServerConfig]);

  useEffect(() => {
    if (Capacitor.isNativePlatform()) {
      setIsDesktop(false);
      return;
    }
    const checkSize = () => {
      setIsDesktop(window.innerWidth >= 1024);
    };
    checkSize();
    window.addEventListener('resize', checkSize);
    return () => window.removeEventListener('resize', checkSize);
  }, []);

  // Guard de acceso DESPUÉS de todos los hooks
  const isPaletForbidden = Boolean(
    store.currentUser && store.currentUser.role === 'Vendedor' && store.currentUser.allowPalet === false
  );
  const isOutdatedApp = PALET_APP_VERSION < paletSettings.minAppVersion;

  if (isPaletForbidden) {
    return (
      <div className="flex flex-col items-center justify-center h-full bg-slate-950 text-white p-6 text-center">
        <div className="w-20 h-20 bg-red-950/40 rounded-full flex items-center justify-center border border-red-800/40 shadow-inner mb-6">
          <span className="text-3xl text-red-500 font-bold">!</span>
        </div>
        <h2 className="text-2xl font-black text-red-400 mb-2 uppercase tracking-wide">Acceso Denegado</h2>
        <p className="text-slate-400 max-w-sm text-sm">
          No tienes permisos autorizados para vender <strong>Palets</strong>. Contacta al Administrador del sistema.
        </p>
      </div>
    );
  }

  const handleNumpadPress = (val: string) => {
    if (currentNumber.length < 4) {
      setCurrentNumber((prev) => (prev + val).slice(0, 4));
    }
  };

  const handleBackspace = () => {
    setCurrentNumber(currentNumber.slice(0, -1));
  };

  const handleAdd = () => {
    if (isOutdatedApp) {
      alert('⚠️ Tu aplicación requiere actualización para continuar vendiendo PALETS.');
      return;
    }
    if (selectedPaletLotteries.length === 0) {
      alert('⚠️ Selecciona al menos un SORTEO habilitado para PALETS.');
      return;
    }
    if (currentNumber.length !== 4) {
      alert('⚠️ Ingresa una combinación PALET de 4 dígitos (ej. 1234).');
      return;
    }
    if (currentQuantity < 1) {
      alert('⚠️ La cantidad mínima es 1 unidad.');
      return;
    }

    const num1 = currentNumber.substring(0, 2);
    const num2 = currentNumber.substring(2, 4);

    store.addPaletPlay(num1, num2, currentQuantity);
    setCurrentNumber('');
  };

  const handleRandomCombinations = (count = 1) => {
    if (isOutdatedApp) {
      alert('⚠️ Tu aplicación requiere actualización para continuar vendiendo PALETS.');
      return;
    }
    if (selectedPaletLotteries.length === 0) {
      if (count === 1) {
        const n1 = Math.floor(Math.random() * 100).toString().padStart(2, '0');
        const n2 = Math.floor(Math.random() * 100).toString().padStart(2, '0');
        setCurrentNumber(n1 + n2);
        return;
      }
      alert('⚠️ Selecciona al menos un SORTEO habilitado para PALETS.');
      return;
    }

    const qty = Math.max(1, Math.floor(currentQuantity || 1));
    const existing = new Set(paletCart.map((item) => item.number));
    let added = 0;
    let guard = 0;
    while (added < count && guard < 250) {
      guard++;
      const n1 = Math.floor(Math.random() * 100).toString().padStart(2, '0');
      const n2 = Math.floor(Math.random() * 100).toString().padStart(2, '0');
      const combo = `${n1}-${n2}`;
      if (!existing.has(combo)) {
        existing.add(combo);
        store.addPaletPlay(n1, n2, qty);
        added++;
      }
    }
    setCurrentNumber('');
  };

  const calculateTotal = () => {
    return paletCart.reduce((sum, item) => {
      const qty = Math.max(1, Math.floor(item.quantity || item.amount || 1));
      const drawCount = item.lotteries?.length || 1;
      return sum + qty * unitPrice * drawCount;
    }, 0);
  };

  const generateTicketTextFromResults = (
    results: PaletSaleResult[],
    confirmedCartItems: typeof paletCart,
    clientLabel: string
  ) => {
    const confirmedDrawSet = new Set(results.map((r) => r.draw_id));
    const vendorName = store.currentUser?.username || 'Caja';
    const refIds = results.map((r) => `#${r.ticket_number || r.ticket_id.split('-')[0].toUpperCase()}`).join(', ');
    const panamaNow = getPanamaNowParts();
    const header =
      `${store.ticketHeader}\n` +
      `=== PALETS ($${unitPrice.toFixed(2)} c/u) ===\n` +
      `Fecha: ${ticketDate} ${String(panamaNow.hour).padStart(2, '0')}:${String(panamaNow.minute).padStart(2, '0')} (PA)\n` +
      `Ticket(s): ${refIds}\n` +
      `Cliente: ${clientLabel}\n` +
      `Operador: ${vendorName.toUpperCase()}\n\n`;

    let itemsStr = '';
    const grouped: Record<string, { lottery: LotteryConfig; items: typeof paletCart }> = {};

    confirmedCartItems.forEach((item) => {
      (item.lotteries || []).forEach((lot) => {
        if (!confirmedDrawSet.has(lot.id)) return;
        if (!grouped[lot.id]) {
          grouped[lot.id] = { lottery: lot, items: [] };
        }
        grouped[lot.id].items.push(item);
      });
    });

    Object.values(grouped).forEach((group) => {
      itemsStr += `${group.lottery.name.toUpperCase()} (${formatLotteryTime(group.lottery.hour, group.lottery.minute)})\n`;
      itemsStr += `----------------------\nCOMB / CANT / TOTAL\n`;
      group.items.forEach((item) => {
        const qty = Math.max(1, Math.floor(item.quantity || item.amount || 1));
        const sub = qty * unitPrice;
        itemsStr += `${item.number} / ${qty}x$${unitPrice.toFixed(2)} / $${sub.toFixed(2)}\n`;
      });
      itemsStr += `----------------------\n\n`;
    });

    const grandTotal = results.reduce((s, r) => s + Number(r.total_amount || 0), 0);
    const prizeLines = buildPaletPrizeLinesText(paletSettings).join('\n');
    const footer =
      `TOTAL A PAGAR: $${grandTotal.toFixed(2)}\n` +
      `----------------------\n` +
      `PREMIOS PALETS (ORDEN):\n` +
      `${prizeLines}\n` +
      `----------------------\n` +
      `REVISE SU TICKET\nVALIDO POR 3 DIAS\n* GRACIAS POR PREFERIRNOS *\n\n\n\n`;

    return header + itemsStr + footer;
  };

  const generatePaletShareMessage = (
    results: PaletSaleResult[],
    confirmedCartItems: typeof paletCart
  ) => {
    const confirmedDrawSet = new Set(results.map((r) => r.draw_id));
    const grandTotal = results.reduce((s, r) => s + Number(r.total_amount || 0), 0);
    const lines: string[] = [
      `🎯 *JUGADA PALETS CONFIRMADA* ✅`,
      '',
    ];

    const grouped: Record<string, { lottery: LotteryConfig; items: typeof paletCart }> = {};
    confirmedCartItems.forEach((item) => {
      (item.lotteries || []).forEach((lot) => {
        if (!confirmedDrawSet.has(lot.id)) return;
        if (!grouped[lot.id]) grouped[lot.id] = { lottery: lot, items: [] };
        grouped[lot.id].items.push(item);
      });
    });

    Object.values(grouped).forEach((g) => {
      lines.push(`🎰 *${g.lottery.name} (${formatLotteryTime(g.lottery.hour, g.lottery.minute)})*`);
      g.items.forEach((item) => {
        const qty = Math.max(1, Math.floor(item.quantity || item.amount || 1));
        lines.push(`• *${item.number}* — ${qty} u. → $${(qty * unitPrice).toFixed(2)}`);
      });
      lines.push('');
    });

    lines.push(`💰 *TOTAL: $${grandTotal.toFixed(2)}*`);
    return lines.join('\n');
  };

  const processTransaction = async (action: 'print' | 'share' | 'save') => {
    if (paletCart.length === 0 || isBusy) return;

    if (isOutdatedApp) {
      alert('⚠️ Tu aplicación requiere actualización para continuar vendiendo PALETS.');
      return;
    }

    setIsBusy(true);
    setPartialNotice(null);

    const snapshotCart = [...paletCart];
    const currentVendor = store.currentUser?.username || '';
    const currentVendorPassword = store.currentUser?.password || '';
    const source: 'APK' | 'POS' = Capacitor.isNativePlatform() ? 'APK' : 'POS';

    const createdResults: PaletSaleResult[] = [];
    const failedDraws: Array<{ drawName: string; reason: string }> = [];

    try {
      const playsByDraw = new Map<
        string,
        {
          lottery: LotteryConfig;
          plays: Array<{ num1: string; num2: string; quantity: number; clientUnitPrice: number }>;
        }
      >();

      const panamaNow = getPanamaNowParts();

      for (const item of snapshotCart) {
        const numParts = item.number.split('-');
        const n1 = (item.num1 || numParts[0] || '00').padStart(2, '0');
        const n2 = (item.num2 || numParts[1] || '00').padStart(2, '0');
        const qty = Math.max(1, Math.floor(item.quantity || item.amount || 1));

        for (const lot of item.lotteries || []) {
          if (!enabledDrawSet.has(lot.id)) {
            throw new Error(`El sorteo "${lot.name}" fue deshabilitado para PALETS.`);
          }
          if (ticketDate === panamaNow.dateStr) {
            const closeLimit = lot.hour * 60 + lot.minute - (lot.closeMinutes ?? 10);
            if (panamaNow.totalMinutes >= closeLimit) {
              throw new Error(`El sorteo "${lot.name}" ya cerró para ventas.`);
            }
          }
          const entry = playsByDraw.get(lot.id) || { lottery: lot, plays: [] };
          const existingPlay = entry.plays.find((p) => p.num1 === n1 && p.num2 === n2);
          if (existingPlay) {
            existingPlay.quantity += qty;
          } else {
            entry.plays.push({
              num1: n1,
              num2: n2,
              quantity: qty,
              clientUnitPrice: unitPrice,
            });
          }
          playsByDraw.set(lot.id, entry);
        }
      }

      if (playsByDraw.size === 0) {
        throw new Error('Selecciona al menos un sorteo habilitado para PALETS.');
      }

      // Firma determinista del contenido actual por si hay reintento tras corte parcial/red
      const cartSignature = JSON.stringify({
        vendor: currentVendor,
        date: ticketDate,
        client: clientName.trim(),
        draws: Array.from(playsByDraw.entries()).map(([dId, g]) => [dId, g.plays]),
      });

      if (pendingRequestKeysRef.current.signature !== cartSignature) {
        const nextKeys: Record<string, string> = {};
        for (const dId of playsByDraw.keys()) {
          nextKeys[dId] = generatePaletRequestId(`sale-${dId}`);
        }
        pendingRequestKeysRef.current = { signature: cartSignature, keysByDraw: nextKeys };
      }

      for (const [drawId, group] of playsByDraw.entries()) {
        const reqKey = pendingRequestKeysRef.current.keysByDraw[drawId] || generatePaletRequestId(`sale-${drawId}`);
        try {
          const res = await createPaletSale({
            vendorId: currentVendor,
            vendorPassword: currentVendorPassword,
            clientName,
            drawId,
            saleDate: ticketDate,
            plays: group.plays,
            source,
            appVersion: PALET_APP_VERSION,
            clientRequestId: reqKey,
          });
          createdResults.push(res);
          // Remover inmediatamente este sorteo ya confirmado del carrito para NUNCA re-cobrarlo si falla otro posterior
          store.removePaletLotteryFromCart(drawId);
          delete pendingRequestKeysRef.current.keysByDraw[drawId];
        } catch (drawErr: unknown) {
          const msg = drawErr instanceof Error ? drawErr.message : String(drawErr);
          failedDraws.push({ drawName: group.lottery.name, reason: msg });
        }
      }

      if (createdResults.length > 0) {
        const clientDisplay = formatPaletClientDisplay(
          clientName,
          null,
          createdResults[0]?.ticket_id,
          createdResults[0]?.ticket_number
        );
        const ticketString = generateTicketTextFromResults(createdResults, snapshotCart, clientDisplay);
        const shareMsg = generatePaletShareMessage(createdResults, snapshotCart);

        setConfirmationMessage(shareMsg);
        if (action === 'print' || action === 'save') {
          setPrintedTicket(ticketString);
        } else if (action === 'share') {
          if (navigator.share) {
            await navigator.share({ title: 'Ticket de Lotería - Palets', text: shareMsg });
          } else {
            window.open(`https://wa.me/?text=${encodeURIComponent(shareMsg)}`, '_blank');
          }
        }
      }

      if (failedDraws.length === 0) {
        store.clearPaletCart();
        store.clearPaletLotteries();
        pendingRequestKeysRef.current = { signature: '', keysByDraw: {} };
        setCurrentNumber('');
        setCurrentQuantity(1);
        setClientName('');
        setShowCheckoutModal(false);
      } else {
        const failedSummary = failedDraws.map((f) => `• ${f.drawName}: ${f.reason}`).join('\n');
        if (createdResults.length > 0) {
          setPartialNotice(
            `Se confirmaron ${createdResults.length} sorteo(s) y fueron retirados del carrito para no cobrarlos dos veces. Pendientes con error:\n${failedSummary}`
          );
          setShowCheckoutModal(false);
        } else {
          alert('ERROR AL PROCESAR PALET:\n' + failedSummary);
        }
        syncPaletServerConfig();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      alert('ERROR AL PROCESAR PALET: ' + msg);
      syncPaletServerConfig();
    } finally {
      setIsBusy(false);
    }
  };

  const handlePrintThermal = async () => {
    if (!printedTicket) return;
    await printPaletText(printedTicket);
  };

  const renderCartList = () => {
    if (paletCart.length === 0) {
      return (
        <div className="flex flex-col items-center justify-center h-full text-gray-500 opacity-40 py-12">
          <p className="font-bold text-xs uppercase tracking-widest">SIN COMBINACIONES EN CARRITO</p>
        </div>
      );
    }
    return (
      <div className="space-y-2 pb-6">
        {paletCart.map((item, index) => {
          const qty = Math.max(1, Math.floor(item.quantity || item.amount || 1));
          const perDraw = qty * unitPrice;
          const totalForItem = perDraw * (item.lotteries?.length || 1);
          return (
            <div
              key={item.id}
              className="flex justify-between items-center bg-[#1e293b]/70 rounded-xl p-3 shadow text-white border-l-4 border-amber-500"
            >
              <div className="flex items-center gap-3">
                <span className="text-gray-500 text-xs font-mono">#{index + 1}</span>
                <div className="bg-amber-950/40 border border-amber-800/40 rounded-xl px-3 h-11 flex items-center justify-center shadow-inner">
                  <span className="text-base font-bold font-mono tracking-tighter text-amber-400">
                    🎯 PALET {item.number}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <div className="text-right flex flex-col">
                  <span className="text-xs text-slate-300 font-mono">
                    {qty} u. × ${unitPrice.toFixed(2)}
                  </span>
                  <span className="text-sm text-teal-400 font-mono font-bold">
                    ${totalForItem.toFixed(2)}
                  </span>
                  {item.lotteries && item.lotteries.length > 0 && (
                    <span className="text-[9px] text-gray-400 font-bold uppercase mt-0.5 tracking-wider leading-none">
                      [{item.lotteries.map((l) => l.name.substring(0, 4)).join(', ')}]
                    </span>
                  )}
                </div>
                <button onClick={() => store.removePaletPlay(item.id)} className="bg-red-950/40 text-red-400 p-2 rounded-xl">
                  <Trash2 size={16} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const quickQuantities = [1, 2, 3, 4, 5, 10];

  return (
    <div className={`flex w-full h-full bg-gray-900 overflow-hidden text-white ${isDesktop ? 'flex-row' : 'flex-col'}`}>
      {/* COLUMNA IZQUIERDA */}
      <div className="flex-1 min-h-0 flex flex-col bg-gray-900 h-full overflow-y-auto no-scrollbar">
        {isOutdatedApp && (
          <div className="bg-red-900/90 border-b border-red-500 px-4 py-2.5 text-xs font-bold text-red-100 flex items-center gap-2">
            <AlertTriangle size={16} className="shrink-0 text-amber-300" />
            <span>
              Versión obsoleta (v{PALET_APP_VERSION}). Se requiere v{paletSettings.minAppVersion}+ para vender PALETS a ${unitPrice.toFixed(2)}. Actualiza tu APK.
            </span>
          </div>
        )}

        {partialNotice && (
          <div className="bg-amber-950 border-b border-amber-600 px-4 py-2.5 text-xs text-amber-100 whitespace-pre-line flex justify-between items-start gap-2">
            <span>{partialNotice}</span>
            <button onClick={() => setPartialNotice(null)} className="text-amber-300 font-black">✕</button>
          </div>
        )}

        {/* SELECTOR DE SORTEO HABILITADO PARA PALETS */}
        <div className="flex-none bg-gray-800 px-3 py-2 lg:px-6 lg:py-4 border-b border-gray-700 z-10 w-full overflow-hidden shadow-md">
          <div className="flex flex-wrap justify-between items-center gap-1.5 mb-1.5 lg:mb-3">
            <div className="flex items-center gap-1.5 min-w-0">
              <label className="text-gray-400 text-[10px] lg:text-sm uppercase font-bold tracking-wider truncate">Sorteos PALETS:</label>
              <span className="bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1.5 py-0.5 rounded text-[10px] font-black shrink-0">
                FIJO ${unitPrice.toFixed(2)}
              </span>
            </div>
            <input
              type="date"
              value={ticketDate}
              onChange={(e) => setTicketDate(e.target.value)}
              className="bg-gray-900 border border-gray-600 text-teal-400 text-xs lg:text-base lg:px-3 lg:py-1.5 font-bold rounded px-1.5 py-0.5 outline-none"
            />
          </div>
          <div className="flex items-center gap-2 w-full">
            <select
              value=""
              className="bg-gray-900 border border-gray-600 text-teal-400 text-xs sm:text-sm lg:text-lg font-bold font-mono tracking-wide rounded p-2 lg:p-3 outline-none w-[132px] sm:w-[155px] lg:w-[210px] shrink-0 cursor-pointer"
              onChange={(e) => {
                const val = e.target.value;
                if (val) {
                  const selectedLotto = lotteries.find((l) => l.id === val);
                  if (selectedLotto) {
                    store.togglePaletLottery(selectedLotto);
                  }
                }
              }}
            >
              <option value="">{lotteries.length === 0 ? 'Sin sorteos' : '+ AÑADIR'}</option>
              {lotteries.map((l) => (
                <option key={l.id} value={l.id}>
                  {selectedPaletLotteries.some((sl) => sl.id === l.id) ? '✓ ' : ''}
                  {l.name} - {formatLotteryTime(l.hour, l.minute)}
                </option>
              ))}
            </select>

            <div className="flex-1 flex gap-1 lg:gap-2 overflow-x-auto no-scrollbar pb-1">
              {lotteries.length === 0 && (
                <span className="text-xs text-amber-400 font-bold mt-2">Ningún sorteo habilitado para PALETS.</span>
              )}
              {lotteries.length > 0 && selectedPaletLotteries.length === 0 && (
                <span className="text-xs lg:text-base text-gray-500 italic mt-2">Ninguno seleccionado...</span>
              )}
              {selectedPaletLotteries.map((lotto) => (
                <div
                  key={lotto.id}
                  onClick={() => store.togglePaletLottery(lotto)}
                  className="bg-teal-700 active:bg-teal-800 cursor-pointer text-white text-[11px] lg:text-sm px-2 py-1 lg:px-3 lg:py-2 flex items-center gap-2 rounded font-bold whitespace-nowrap mt-1 shadow-sm transition-all"
                  title="Toca para deseleccionar"
                >
                  <span>
                    {lotto.name} {formatLotteryTime(lotto.hour, lotto.minute)}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      store.togglePaletLottery(lotto);
                    }}
                    className="text-teal-200 bg-teal-800/50 rounded-full p-[2px]"
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* INPUT DISPLAY DE PALET Y PREMIO OFICIAL ORDENADO */}
        <div className="flex-none px-3 py-1.5 sm:py-2 lg:px-6 lg:py-4 bg-gray-950 border-b border-gray-800 flex flex-col gap-1.5">
          <div className="flex justify-between items-center gap-2 sm:gap-3">
            <div className="flex-1 bg-[#1e293b] p-2 lg:px-5 lg:py-4 rounded-lg border border-gray-800 flex justify-between items-center">
              <span className="text-slate-400 font-bold text-xs lg:text-base uppercase">PALET</span>
              <span className="text-xl sm:text-2xl lg:text-4xl font-mono font-bold text-amber-400">
                {currentNumber.padEnd(4, '-')}
              </span>
            </div>

            <div className="flex-1 bg-[#1e293b] p-2 lg:px-5 lg:py-4 rounded-lg border border-gray-800 flex justify-between items-center">
              <div className="flex flex-col">
                <span className="text-slate-400 font-bold text-[10px] lg:text-xs uppercase">IMPORTE</span>
                <span className="text-[10px] lg:text-xs text-amber-400 font-bold">{currentQuantity} × ${unitPrice.toFixed(2)}</span>
              </div>
              <span className="text-xl sm:text-2xl lg:text-4xl font-mono font-bold text-teal-400">
                ${(currentQuantity * unitPrice).toFixed(2)}
              </span>
            </div>
          </div>

          <div className="bg-amber-950/20 border border-amber-900/30 rounded-lg px-2 py-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10px] sm:text-[11px]">
            <div className="flex justify-between text-slate-300">
              <span>1ro + 2do:</span>
              <strong className="text-amber-400 font-mono">${(currentQuantity * paletSettings.prizeFirstSecond).toLocaleString()}</strong>
            </div>
            <div className="flex justify-between text-slate-300">
              <span>2do + 1ro:</span>
              <strong className="text-amber-400 font-mono">${(currentQuantity * paletSettings.prizeSecondFirst).toLocaleString()}</strong>
            </div>
            <div className="flex justify-between text-slate-300">
              <span>2do + 3ro:</span>
              <strong className="text-amber-400 font-mono">${(currentQuantity * paletSettings.prizeSecondThird).toLocaleString()}</strong>
            </div>
            <div className="flex justify-between text-slate-300">
              <span>3ro + 2do:</span>
              <strong className="text-amber-400 font-mono">${(currentQuantity * paletSettings.prizeThirdSecond).toLocaleString()}</strong>
            </div>
          </div>
        </div>

        {/* SELECTOR DE CANTIDAD */}
        <div className="flex-none px-3 py-1.5 lg:px-6 bg-gray-900 border-b border-gray-800">
          <div className="flex justify-between items-center mb-1">
            <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
              Unidades (${unitPrice.toFixed(2)} c/u):
            </label>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setCurrentQuantity((q) => Math.max(1, q - 1))}
                className="bg-slate-800 border border-slate-700 text-white rounded px-2 py-0.5 active:bg-slate-700"
              >
                <Minus size={13} />
              </button>
              <span className="font-mono font-black text-amber-400 px-1.5 text-xs sm:text-sm">{currentQuantity} u.</span>
              <button
                type="button"
                onClick={() => setCurrentQuantity((q) => q + 1)}
                className="bg-slate-800 border border-slate-700 text-white rounded px-2 py-0.5 active:bg-slate-700"
              >
                <Plus size={13} />
              </button>
            </div>
          </div>
          <div className="grid grid-cols-6 gap-1">
            {quickQuantities.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => setCurrentQuantity(q)}
                className={`py-1 rounded-lg font-bold font-mono text-[10px] sm:text-xs transition-all border ${
                  currentQuantity === q
                    ? 'bg-teal-500 text-slate-950 border-teal-400 shadow-md'
                    : 'bg-slate-800 text-slate-300 border-slate-700 hover:text-white'
                }`}
              >
                {q} (${(q * unitPrice).toFixed(0)})
              </button>
            ))}
          </div>
        </div>

        {/* ÁREA DE JUGADAS MÓVIL (encima del teclado, a la misma altura que Punto de Venta) */}
        {!isDesktop && (
          <div className="flex-1 min-h-[36px] overflow-y-auto bg-[#0f172a] p-2 sm:p-3 no-scrollbar w-full">
            {renderCartList()}
          </div>
        )}

        {/* SPACER DESKTOP - empuja el teclado al fondo igual que Punto de Venta */}
        {isDesktop && <div className="flex-1"></div>}

        {/* TECLADO NUMÉRICO & CONTROLES DE VENTA (misma altura que Punto de Venta) */}
        <div
          className={`flex-none ${
            isDesktop
              ? 'bg-transparent p-6 flex flex-col justify-end mt-auto w-full'
              : 'bg-[#111827] pb-safe border-t border-gray-800 shadow-[0_-10px_30px_rgba(0,0,0,0.3)] w-full relative z-20 px-2 pt-2'
          }`}
        >
          <div className={`w-full mx-auto flex flex-col gap-2.5 ${isDesktop ? 'bg-gray-800 p-6 rounded-2xl border border-gray-700 shadow-xl' : ''}`}>
            {/* NOMBRE DEL CLIENTE ARRIBA DEL TECLADO */}
            <div className="w-full">
              <SafeTextInput
                placeholder="Nombre del cliente (Opcional)"
                value={clientName}
                onValueChange={setClientName}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  }
                }}
                className="w-full bg-[#1e293b] border border-gray-700 text-white rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-teal-400 transition-colors placeholder-gray-500"
              />
            </div>

            <div className="flex gap-2 w-full">
              <div className="flex-[3] grid grid-cols-3 gap-2">
                {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((num) => (
                  <button
                    key={num}
                    type="button"
                    onClick={() => handleNumpadPress(num.toString())}
                    className="bg-[#1f2937] active:opacity-70 rounded-lg h-[48px] sm:h-[55px] flex items-center justify-center text-xl sm:text-2xl font-bold font-mono text-white shadow"
                  >
                    {num}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => handleNumpadPress('00')}
                  className="bg-[#1f2937] active:opacity-70 rounded-lg h-[48px] sm:h-[55px] flex items-center justify-center text-xl sm:text-2xl font-bold font-mono text-teal-400 shadow"
                >
                  00
                </button>
                <button
                  type="button"
                  onClick={() => handleNumpadPress('0')}
                  className="bg-[#1f2937] active:opacity-70 rounded-lg h-[48px] sm:h-[55px] flex items-center justify-center text-xl sm:text-2xl font-bold font-mono text-white shadow"
                >
                  0
                </button>
                <button
                  type="button"
                  onClick={handleBackspace}
                  className="bg-red-900/20 text-red-500 active:bg-red-900/50 rounded-lg h-[48px] sm:h-[55px] flex items-center justify-center shadow"
                >
                  <Trash2 size={24} />
                </button>
              </div>

              <div className="flex-[1] flex flex-col gap-2">
                <button
                  type="button"
                  onClick={handleAdd}
                  className={`rounded-lg h-full flex items-center justify-center shadow-lg transition-colors text-white ${
                    currentNumber.length === 4 && selectedPaletLotteries.length > 0 && !isOutdatedApp
                      ? 'bg-teal-500 active:bg-teal-400'
                      : 'bg-teal-800 opacity-70 cursor-not-allowed'
                  }`}
                >
                  <Plus size={38} />
                </button>
              </div>
            </div>

            {/* BARRA AZAR (DADO PARA GENERAR COMBINACIONES) + DESKTOP/MÓVIL */}
            <div className="px-1 py-0.5 flex gap-1.5 w-full items-center">
              <button
                type="button"
                onClick={() => handleRandomCombinations(1)}
                disabled={isOutdatedApp}
                className="flex-1 bg-amber-500 hover:bg-amber-400 active:bg-amber-600 disabled:opacity-50 text-slate-950 rounded-lg px-2.5 py-1.5 text-xs font-black transition-colors flex items-center justify-center gap-1.5 shadow-sm whitespace-nowrap"
                title="Generar 1 combinación PALET al azar"
              >
                <Dices size={16} />
                <span>AZAR (+1)</span>
              </button>
              <button
                type="button"
                onClick={() => handleRandomCombinations(3)}
                disabled={isOutdatedApp}
                className="bg-amber-600/90 hover:bg-amber-500 active:bg-amber-700 disabled:opacity-50 text-slate-950 rounded-lg px-2.5 py-1.5 text-xs font-black transition-colors flex items-center gap-1 shadow-sm whitespace-nowrap"
                title="Generar 3 combinaciones PALET al azar"
              >
                <Dices size={14} />
                <span>+3</span>
              </button>
              <button
                type="button"
                onClick={() => handleRandomCombinations(5)}
                disabled={isOutdatedApp}
                className="bg-amber-600/90 hover:bg-amber-500 active:bg-amber-700 disabled:opacity-50 text-slate-950 rounded-lg px-2.5 py-1.5 text-xs font-black transition-colors flex items-center gap-1 shadow-sm whitespace-nowrap"
                title="Generar 5 combinaciones PALET al azar"
              >
                <Dices size={14} />
                <span>+5</span>
              </button>
              {!isDesktop && paletCart.length > 0 && (
                <button
                  type="button"
                  onClick={() => store.clearPaletCart()}
                  className="bg-red-950/70 border border-red-800/60 text-red-400 rounded-lg px-2.5 py-1.5 text-xs font-bold whitespace-nowrap"
                >
                  Vaciar ({paletCart.length})
                </button>
              )}
            </div>

            {/* BOTÓN PROCESAR PALETS MÓVIL (misma altura h-[50px] que Punto de Venta) */}
            {!isDesktop && (
              <div className="pb-1 sm:pb-2">
                <button
                  type="button"
                  onClick={() => setShowCheckoutModal(true)}
                  disabled={paletCart.length === 0 || isOutdatedApp}
                  className="w-full bg-[#0ea5e9] disabled:bg-gray-800 disabled:text-gray-600 active:bg-[#0284c7] border-[#0369a1] text-white rounded-lg h-[50px] flex items-center justify-center shadow-lg transition-colors mt-0.5 border-b-4 disabled:border-b-0 active:translate-y-1 active:border-b-0"
                >
                  <span className="font-black text-xl sm:text-2xl tracking-widest text-shadow">PROCESAR PALETS</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* COLUMNA DERECHA: Carrito Desktop */}
      {isDesktop && (
        <div className="flex flex-col w-[450px] xl:w-[500px] h-full bg-[#0f172a] border-l border-gray-800">
          <div className="flex-none bg-gray-800 px-4 py-3.5 lg:px-6 lg:py-5 border-b border-gray-700 flex justify-between items-center">
            <span className="text-gray-400 font-bold text-xs lg:text-base uppercase tracking-wider">Palets ({paletCart.length})</span>
            {paletCart.length > 0 && (
              <button onClick={() => store.clearPaletCart()} className="text-red-400 hover:text-red-300 text-xs font-bold uppercase">
                Vaciar
              </button>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-4 no-scrollbar">{renderCartList()}</div>

          <div className="flex-none p-4 bg-gray-800 border-t border-gray-700 flex flex-col gap-3">
            <div className="flex justify-between items-center">
              <span className="text-gray-400 font-bold text-xs uppercase tracking-wider">TOTAL PALETS</span>
              <span className="text-2xl font-black text-teal-400 font-mono">${calculateTotal().toFixed(2)}</span>
            </div>

            <button
              type="button"
              onClick={() => setShowCheckoutModal(true)}
              disabled={paletCart.length === 0 || isOutdatedApp}
              className="w-full bg-teal-500 hover:bg-teal-400 disabled:bg-gray-800 disabled:text-gray-600 h-[55px] rounded-xl font-black uppercase tracking-widest text-slate-950 text-xl shadow-lg transition-all border-b-4 border-teal-700 disabled:border-b-0 active:translate-y-0.5 active:border-b-0"
            >
              PROCESAR PALETS
            </button>
          </div>
        </div>
      )}

      {/* CHECKOUT MODAL */}
      {showCheckoutModal && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center modal-safe-container z-50 animate-fade-in">
          <div className="bg-slate-800 p-5 sm:p-6 rounded-2xl border border-slate-700 w-full max-w-sm modal-safe-panel overflow-y-auto flex flex-col gap-4 text-center">
            <h3 className="text-xl font-black tracking-wide text-transparent bg-clip-text bg-gradient-to-r from-teal-400 to-emerald-300">
              Confirmar Venta PALETS
            </h3>

            <SafeTextInput
              placeholder="Nombre del cliente (Recomendado)"
              value={clientName}
              onValueChange={setClientName}
              className="bg-slate-900 border border-slate-700 text-white rounded p-3 text-sm outline-none focus:border-teal-500 w-full"
            />

            <div className="flex justify-between bg-slate-900 p-3 rounded-lg border border-slate-700 text-sm">
              <span>Precio unitario:</span>
              <strong className="text-amber-400 font-mono">${unitPrice.toFixed(2)} / comb.</strong>
            </div>

            <div className="flex justify-between bg-slate-900 p-3 rounded-lg border border-slate-700 text-sm">
              <span>Total a pagar:</span>
              <strong className="text-teal-400 font-mono text-lg">${calculateTotal().toFixed(2)}</strong>
            </div>

            <div className="flex gap-2 mt-2">
              <button
                onClick={() => setShowCheckoutModal(false)}
                disabled={isBusy}
                className="flex-1 bg-slate-700 py-3 rounded-xl font-bold text-slate-300 active:bg-slate-600 transition-all text-sm"
              >
                Atrás
              </button>
              <button
                onClick={() => processTransaction('print')}
                disabled={isBusy}
                className="flex-1 bg-teal-600 py-3 rounded-xl font-bold text-white active:bg-teal-500 transition-all text-sm uppercase"
              >
                {isBusy ? 'Procesando...' : 'Confirmar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* THERMAL PRINT / COPY MODAL */}
      {printedTicket && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center modal-safe-container z-50">
          <div className="bg-slate-800 p-5 sm:p-6 rounded-2xl border border-slate-700 w-full max-w-sm modal-safe-panel overflow-y-auto flex flex-col gap-4">
            <h3 className="text-center font-bold text-teal-400">¡Ticket PALETS Confirmado!</h3>
            <pre className="bg-slate-900 p-3 rounded-lg border border-slate-700 text-xs font-mono text-slate-300 max-h-[250px] overflow-y-auto leading-relaxed">
              {printedTicket}
            </pre>
            <div className="flex flex-col gap-2">
              {confirmationMessage && (
                <button
                  onClick={() => {
                    const url = `https://wa.me/?text=${encodeURIComponent(confirmationMessage)}`;
                    window.open(url, '_blank');
                  }}
                  className="w-full bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white py-3 rounded-xl font-bold flex justify-center items-center gap-2 text-sm shadow"
                >
                  <MessageCircle size={18} /> ENVIAR POR WHATSAPP
                </button>
              )}
              <div className="flex gap-2">
                <button
                  onClick={handlePrintThermal}
                  className="flex-1 bg-teal-600 hover:bg-teal-500 py-3 rounded-xl font-bold flex justify-center items-center gap-1.5 text-sm text-white"
                >
                  <PrinterIcon size={18} /> Imprimir
                </button>
                <button
                  onClick={() => {
                    setPrintedTicket(null);
                    setConfirmationMessage(null);
                  }}
                  className="flex-1 bg-slate-700 hover:bg-slate-600 py-3 rounded-xl font-bold text-sm text-slate-300"
                >
                  Cerrar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
