import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Building2,
  Calendar,
  RefreshCw,
  Trophy,
  Users,
  DollarSign,
  Tag,
  Percent,
  ChevronDown,
  ChevronUp,
  Layers,
  Info,
} from 'lucide-react';
import { supabase } from '../../utils/supabase';
import { useStore, type User } from '../../store/useStore';
import {
  getPanamaLocalISODate,
  getStartOfPanamaDayUTC,
  getEndOfPanamaDayUTC,
} from '../../utils/dateUtils';
import { isGranjitaLottery } from '../../utils/lotteryRules';
import {
  fetchPaletPayoutsScoped,
  fetchPaletSettings,
  fetchPaletTickets,
  fetchPendingPaletWinners,
  type PaletPayoutRecord,
  type PaletWinnerRecord,
} from '../../services/paletService';
import {
  DEFAULT_PALET_SETTINGS,
  buildRealDrawTabName,
  evaluatePaletPrize,
  formatPaletClientDisplay,
  type PaletTicketRecord,
} from '../../utils/paletRules';

interface SubAdminVendorRow {
  vendorId: string;
  vendorName: string;
  commissionPct: number;
  tradTickets: number;
  tradGross: number;
  tradCommission: number;
  tradPrizes: number;
  paletTickets: number;
  paletUnits: number;
  paletGross: number;
  paletCommission: number;
  paletPrizes: number;
  totalNet: number;
}

interface SubAdminGroupSummary {
  subAdmin: User;
  vendors: User[];
  tradTickets: number;
  tradGross: number;
  tradCommission: number;
  tradPrizes: number;
  tradNet: number;
  granjitaGross: number;
  paletTickets: number;
  paletUnits: number;
  paletGross: number;
  paletCommission: number;
  paletPrizes: number;
  paletPrizesPaid: number;
  paletPrizesPending: number;
  paletNet: number;
  totalGross: number;
  totalPrizes: number;
  totalNet: number;
  winners: PaletWinnerRecord[];
  vendorRows: SubAdminVendorRow[];
}

export default function SubAdminsDashboard() {
  const store = useStore();
  const [startDate, setStartDate] = useState(getPanamaLocalISODate());
  const [endDate, setEndDate] = useState(getPanamaLocalISODate());
  const [selectedSubAdmin, setSelectedSubAdmin] = useState<string>('all');
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [expandedWinnerKey, setExpandedWinnerKey] = useState<string | null>(null);
  const [expandedSubAdminVendors, setExpandedSubAdminVendors] = useState<Record<string, boolean>>({});

  const [tickets, setTickets] = useState<Array<{
    id: string;
    created_at: string;
    vendor_id: string;
    total_amount: number | string;
    status: string;
    ticket_numbers: Array<{ amount: number; draw_id: string }>;
  }>>([]);
  const [payouts, setPayouts] = useState<Array<{ ticket_id: string; amount: number | string; paid_by: string | null }>>([]);
  const [paletTickets, setPaletTickets] = useState<PaletTicketRecord[]>([]);
  const [paletPayouts, setPaletPayouts] = useState<PaletPayoutRecord[]>([]);
  const [paletWinners, setPaletWinners] = useState<PaletWinnerRecord[]>([]);
  const [paletCommissionPct, setPaletCommissionPct] = useState(0);

  const subAdmins = useMemo(
    () => store.users.filter((u) => u.isSubAdmin).sort((a, b) => a.username.localeCompare(b.username)),
    [store.users]
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    try {
      let users = useStore.getState().users;
      if (!users || users.length === 0) {
        await store.fetchUsers();
        users = useStore.getState().users;
      }

      const currentSubAdmins = users.filter((u) => u.isSubAdmin);
      const subAdminNames = new Set(currentSubAdmins.map((u) => u.username.toLowerCase()));
      const scopedVendorIds = Array.from(
        new Set(
          users
            .filter((u) => u.isSubAdmin || (u.parentAdminId && subAdminNames.has(u.parentAdminId.toLowerCase())))
            .map((u) => u.username)
            .filter(Boolean)
        )
      );

      if (scopedVendorIds.length === 0) {
        setTickets([]);
        setPayouts([]);
        setPaletTickets([]);
        setPaletPayouts([]);
        setPaletWinners([]);
        setLoading(false);
        return;
      }

      const rangeStart = getStartOfPanamaDayUTC(startDate <= endDate ? startDate : endDate);
      const rangeEnd = getEndOfPanamaDayUTC(endDate >= startDate ? endDate : startDate);
      const safeStart = startDate <= endDate ? startDate : endDate;
      const safeEnd = endDate >= startDate ? endDate : startDate;

      // 1. Cargar tickets tradicionales de toda la red Sub-Admin
      const allTickets: Array<{
        id: string;
        created_at: string;
        vendor_id: string;
        total_amount: number | string;
        status: string;
      }> = [];
      let from = 0;
      const step = 1000;
      while (true) {
        const { data, error } = await supabase
          .from('tickets')
          .select('id, created_at, vendor_id, total_amount, status')
          .in('vendor_id', scopedVendorIds)
          .gte('created_at', rangeStart)
          .lte('created_at', rangeEnd)
          .order('created_at', { ascending: false })
          .range(from, from + step - 1);
        if (error) throw new Error(error.message);
        if (!data || data.length === 0) break;
        allTickets.push(...data);
        if (data.length < step) break;
        from += step;
      }

      // 2. Cargar ticket_numbers & payouts por lotes
      const ticketIds = allTickets.map((t) => t.id);
      const tnMap: Record<string, Array<{ amount: number; draw_id: string }>> = {};
      const allPayouts: Array<{ ticket_id: string; amount: number | string; paid_by: string | null }> = [];

      for (let i = 0; i < ticketIds.length; i += 50) {
        const chunk = ticketIds.slice(i, i + 50);
        const [{ data: tnData }, { data: payData }] = await Promise.all([
          supabase.from('ticket_numbers').select('ticket_id, amount, draw_id').in('ticket_id', chunk),
          supabase.from('payouts').select('ticket_id, amount, paid_by').in('ticket_id', chunk),
        ]);
        (tnData || []).forEach((tn: { ticket_id: string; amount: number; draw_id: string }) => {
          if (!tnMap[tn.ticket_id]) tnMap[tn.ticket_id] = [];
          tnMap[tn.ticket_id].push({ amount: tn.amount, draw_id: tn.draw_id });
        });
        if (payData) {
          allPayouts.push(...(payData as Array<{ ticket_id: string; amount: number | string; paid_by: string | null }>));
        }
      }

      setTickets(
        allTickets.map((t) => ({
          ...t,
          ticket_numbers: tnMap[t.id] || [],
        }))
      );
      setPayouts(allPayouts);

      // 3. Cargar PALETS de la red Sub-Admin
      const scopedSet = new Set(scopedVendorIds.map((v) => v.toLowerCase()));
      const [pTicketsAll, pCfg, pPayoutsAll, singleDayWinners, rangeResults] = await Promise.all([
        fetchPaletTickets({ startDate: safeStart, endDate: safeEnd }).catch(() => [] as PaletTicketRecord[]),
        fetchPaletSettings().catch(() => DEFAULT_PALET_SETTINGS),
        fetchPaletPayoutsScoped({ startDate: safeStart, endDate: safeEnd, dateMode: 'paid_date' }).catch(() => [] as PaletPayoutRecord[]),
        safeStart === safeEnd ? fetchPendingPaletWinners(safeEnd, true).catch(() => null as PaletWinnerRecord[] | null) : Promise.resolve(null),
        safeStart !== safeEnd
          ? supabase.from('results').select('draw_id, date, winning_number').gte('date', safeStart).lte('date', safeEnd).then((r) => r.data || [])
          : Promise.resolve([]),
      ]);

      const scopedPaletTickets = pTicketsAll.filter((pt) => !pt.is_simulation && scopedSet.has((pt.vendor_id || '').toLowerCase()));
      const scopedPaletPayouts = pPayoutsAll.filter((po) => scopedSet.has((po.ticket_vendor_id || po.paid_by || '').toLowerCase()));

      let winnersList: PaletWinnerRecord[] = [];
      if (Array.isArray(singleDayWinners)) {
        winnersList = singleDayWinners.filter((w) => scopedSet.has((w.vendor_id || '').toLowerCase()));
      } else if (scopedPaletTickets.length > 0) {
        const resList = Array.isArray(rangeResults) && rangeResults.length > 0
          ? rangeResults
          : (await supabase.from('results').select('draw_id, date, winning_number').gte('date', safeStart).lte('date', safeEnd)).data || [];
        const winMap = new Map<string, string>();
        resList.forEach((r: { draw_id: string; date: string; winning_number: string }) => {
          if (r.draw_id && r.date && r.winning_number) {
            winMap.set(`${r.draw_id}::${String(r.date).slice(0, 10)}`, String(r.winning_number));
          }
        });
        const payMap = new Map<string, { amount: number; paid_by?: string | null; created_at?: string | null }>();
        scopedPaletPayouts.forEach((po) => {
          payMap.set(po.ticket_id, {
            amount: (payMap.get(po.ticket_id)?.amount || 0) + (Number(po.amount) || 0),
            paid_by: po.paid_by,
            created_at: po.created_at,
          });
        });

        scopedPaletTickets.forEach((pt) => {
          if (pt.status === 'cancelled') return;
          const dateKey = String(pt.date || '').slice(0, 10);
          const winRaw = winMap.get(`${pt.draw_id}::${dateKey}`);
          if (!winRaw) return;
          const parts = winRaw.split('-').map((s) => s.trim());
          const winObj = { first: parts[0], second: parts[1], third: parts[2] };
          let grossPrize = 0;
          const winCombos: string[] = [];
          const descParts: string[] = [];
          (pt.palet_plays || []).forEach((pl) => {
            const qty = Math.max(1, Math.floor(Number(pl.quantity) || Number(pl.amount) || 1));
            const evalRes = evaluatePaletPrize(pl.num1, pl.num2, qty, winObj, pCfg);
            if (evalRes.totalPrize > 0 && evalRes.matchedRule) {
              grossPrize += evalRes.totalPrize;
              const comboStr = pl.numbers || `${String(pl.num1).padStart(2, '0')}-${String(pl.num2).padStart(2, '0')}`;
              winCombos.push(comboStr);
              descParts.push(`${comboStr} (${evalRes.matchedRule} x${qty})`);
            }
          });
          if (grossPrize > 0) {
            const paidRec = payMap.get(pt.id);
            const alreadyPaid = paidRec?.amount || 0;
            winnersList.push({
              ticket_id: pt.id,
              ticket_number: pt.ticket_number,
              vendor_id: pt.vendor_id,
              client_name: formatPaletClientDisplay(pt.client_name, pt.client_identifier, pt.id, pt.ticket_number),
              client_identifier: pt.client_identifier,
              draw_id: pt.draw_id,
              draw_name: pt.draw_name ?? null,
              ticket_date: pt.date,
              status: pt.status,
              winning_number: winRaw,
              winning_numbers: winCombos.join(', '),
              description: descParts.join(' | '),
              gross_prize: grossPrize,
              already_paid: alreadyPaid,
              remaining_prize: Math.max(0, grossPrize - alreadyPaid),
              paid_by: paidRec?.paid_by || null,
              paid_at: paidRec?.created_at || null,
            });
          }
        });
      }

      setPaletTickets(scopedPaletTickets);
      setPaletPayouts(scopedPaletPayouts);
      setPaletWinners(winnersList);
      setPaletCommissionPct(pCfg.vendorCommissionPct ?? 0);
    } catch (err: unknown) {
      setFetchError(err instanceof Error ? err.message : 'Error cargando cajas de Sub-Admins.');
    } finally {
      setLoading(false);
    }
  }, [startDate, endDate, store]);

  useEffect(() => {
    store.fetchUsers();
    store.fetchLotteries();
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startDate, endDate, store.users.length]);

  const summaries: SubAdminGroupSummary[] = useMemo(() => {
    const payoutsByTicket = new Map<string, number>();
    payouts.forEach((p) => {
      if (p.ticket_id) {
        payoutsByTicket.set(p.ticket_id, (payoutsByTicket.get(p.ticket_id) || 0) + (parseFloat(String(p.amount)) || 0));
      }
    });

    return subAdmins
      .filter((sa) => selectedSubAdmin === 'all' || sa.username.toLowerCase() === selectedSubAdmin.toLowerCase())
      .map((sa) => {
        const assignedVendors = store.users.filter(
          (u) => !u.isSubAdmin && (u.parentAdminId || '').toLowerCase() === sa.username.toLowerCase()
        );
        const ownerUsers = [sa, ...assignedVendors];
        const ownerSet = new Set(ownerUsers.map((u) => u.username.toLowerCase()));
        const userByLower = new Map<string, User>();
        ownerUsers.forEach((u) => userByLower.set(u.username.toLowerCase(), u));

        const vMap = new Map<string, SubAdminVendorRow>();
        const ensureVendorRow = (rawVid: string): SubAdminVendorRow => {
          const key = (rawVid || 'desconocido').toLowerCase();
          const uObj = userByLower.get(key);
          if (!vMap.has(key)) {
            vMap.set(key, {
              vendorId: uObj?.username || rawVid,
              vendorName: uObj?.name || uObj?.username || rawVid,
              commissionPct: uObj?.commission ?? 0,
              tradTickets: 0,
              tradGross: 0,
              tradCommission: 0,
              tradPrizes: 0,
              paletTickets: 0,
              paletUnits: 0,
              paletGross: 0,
              paletCommission: 0,
              paletPrizes: 0,
              totalNet: 0,
            });
          }
          return vMap.get(key)!;
        };

        ownerUsers.forEach((u) => ensureVendorRow(u.username));

        let tradTickets = 0;
        let tradGross = 0;
        let tradCommission = 0;
        let tradPrizes = 0;
        let granjitaGross = 0;

        tickets.forEach((t) => {
          if (t.status === 'cancelled') return;
          const vKey = (t.vendor_id || '').toLowerCase();
          if (!ownerSet.has(vKey)) return;
          const row = ensureVendorRow(t.vendor_id);
          const amt = parseFloat(String(t.total_amount)) || 0;
          const comm = amt * (row.commissionPct / 100);
          const prize = payoutsByTicket.get(t.id) || 0;
          const isGranjita = (t.ticket_numbers || []).some((tn) => isGranjitaLottery(tn.draw_id));

          tradTickets += 1;
          tradGross += amt;
          tradCommission += comm;
          tradPrizes += prize;
          if (isGranjita) granjitaGross += amt;

          row.tradTickets += 1;
          row.tradGross += amt;
          row.tradCommission += comm;
          row.tradPrizes += prize;
        });

        let paletTicketsCount = 0;
        let paletUnits = 0;
        let paletGross = 0;

        paletTickets.forEach((pt) => {
          if (pt.status === 'cancelled' || pt.is_simulation) return;
          const vKey = (pt.vendor_id || '').toLowerCase();
          if (!ownerSet.has(vKey)) return;
          const row = ensureVendorRow(pt.vendor_id);
          const units = (pt.palet_plays || []).reduce(
            (s, pl) => s + Math.max(1, Math.floor(Number(pl.quantity) || Number(pl.amount) || 1)),
            0
          );
          const usd = Number(pt.total_amount) || units * 1.0;

          paletTicketsCount += 1;
          paletUnits += units;
          paletGross += usd;

          row.paletTickets += 1;
          row.paletUnits += units;
          row.paletGross += usd;
          row.paletCommission += usd * (paletCommissionPct / 100);
        });

        const scopedWinners = paletWinners.filter((w) => ownerSet.has((w.vendor_id || '').toLowerCase()));
        const winnerTicketIds = new Set(scopedWinners.map((w) => w.ticket_id));
        const scopedPaletPayouts = paletPayouts.filter((po) =>
          ownerSet.has((po.ticket_vendor_id || po.paid_by || '').toLowerCase())
        );

        scopedWinners.forEach((w) => {
          const row = ensureVendorRow(w.vendor_id);
          row.paletPrizes += Number(w.gross_prize) || 0;
        });
        scopedPaletPayouts.forEach((po) => {
          if (winnerTicketIds.has(po.ticket_id)) return;
          const row = ensureVendorRow(po.ticket_vendor_id || po.paid_by);
          row.paletPrizes += Number(po.amount) || 0;
        });

        const paletCommission = paletGross * (paletCommissionPct / 100);
        const winnersPaid = scopedWinners.reduce((s, w) => s + (Number(w.already_paid) || 0), 0);
        const winnersPending = scopedWinners.reduce((s, w) => s + (Number(w.remaining_prize) || 0), 0);
        const priorDaysPaid = scopedPaletPayouts
          .filter((po) => !winnerTicketIds.has(po.ticket_id))
          .reduce((s, po) => s + (Number(po.amount) || 0), 0);

        const paletPrizesPaid = winnersPaid + priorDaysPaid;
        const paletPrizesPending = winnersPending;
        const paletPrizes = paletPrizesPaid + paletPrizesPending;
        const tradNet = tradGross - tradCommission - tradPrizes;
        const paletNet = paletGross - paletCommission - paletPrizes;

        const vendorRows = Array.from(vMap.values())
          .map((vr) => ({
            ...vr,
            totalNet:
              (vr.tradGross - vr.tradCommission - vr.tradPrizes) +
              (vr.paletGross - vr.paletCommission - vr.paletPrizes),
          }))
          .sort((a, b) => (b.tradGross + b.paletGross) - (a.tradGross + a.paletGross));

        return {
          subAdmin: sa,
          vendors: assignedVendors,
          tradTickets,
          tradGross,
          tradCommission,
          tradPrizes,
          tradNet,
          granjitaGross,
          paletTickets: paletTicketsCount,
          paletUnits,
          paletGross,
          paletCommission,
          paletPrizes,
          paletPrizesPaid,
          paletPrizesPending,
          paletNet,
          totalGross: tradGross + paletGross,
          totalPrizes: tradPrizes + paletPrizes,
          totalNet: tradNet + paletNet,
          winners: scopedWinners,
          vendorRows,
        };
      });
  }, [subAdmins, selectedSubAdmin, store.users, tickets, payouts, paletTickets, paletPayouts, paletWinners, paletCommissionPct]);

  const totals = useMemo(() => {
    return summaries.reduce(
      (acc, s) => ({
        gross: acc.gross + s.totalGross,
        commissions: acc.commissions + s.tradCommission + s.paletCommission,
        prizes: acc.prizes + s.totalPrizes,
        paletPending: acc.paletPending + s.paletPrizesPending,
        net: acc.net + s.totalNet,
        tickets: acc.tickets + s.tradTickets + s.paletTickets,
        winnersCount: acc.winnersCount + s.winners.length,
      }),
      { gross: 0, commissions: 0, prizes: 0, paletPending: 0, net: 0, tickets: 0, winnersCount: 0 }
    );
  }, [summaries]);

  return (
    <div style={{ padding: '2rem', backgroundColor: '#f4f7f6', minHeight: '100%', color: '#333' }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#fff', padding: '1.1rem 1.5rem', borderRadius: '10px', boxShadow: '0 2px 4px rgba(0,0,0,0.03)', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <div style={{ backgroundColor: '#0284c7', color: '#fff', padding: '0.55rem', borderRadius: '8px', display: 'flex' }}>
            <Building2 size={22} />
          </div>
          <div>
            <h2 style={{ margin: 0, fontSize: '1.2rem', color: '#17233D', fontWeight: 800 }}>
              Red de Sub-Administradores (Cajas Independientes)
            </h2>
            <span style={{ fontSize: '0.78rem', color: '#64748b' }}>
              Ventas, premios y PALETS de cada Sub-Admin y sus vendedores (separado de tu caja Madre)
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            style={{ padding: '0.45rem 0.7rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.85rem' }}
          />
          <span style={{ color: '#64748b', fontSize: '0.85rem', fontWeight: 700 }}>al</span>
          <input
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            style={{ padding: '0.45rem 0.7rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.85rem' }}
          />
          <select
            value={selectedSubAdmin}
            onChange={(e) => setSelectedSubAdmin(e.target.value)}
            style={{ padding: '0.45rem 0.75rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.85rem', fontWeight: 700, backgroundColor: '#fff' }}
          >
            <option value="all">Todos los Sub-Admins ({subAdmins.length})</option>
            {subAdmins.map((sa) => (
              <option key={sa.username} value={sa.username}>
                {sa.name} (@{sa.username})
              </option>
            ))}
          </select>
          <button
            onClick={loadData}
            disabled={loading}
            style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', padding: '0.45rem 0.9rem', borderRadius: '6px', border: 'none', backgroundColor: '#17233D', color: '#fff', fontSize: '0.82rem', fontWeight: 700, cursor: loading ? 'wait' : 'pointer' }}
          >
            <RefreshCw size={14} style={{ animation: loading ? 'spin 1s linear infinite' : 'none' }} />
            {loading ? 'Cargando...' : 'Actualizar'}
          </button>
        </div>
      </div>

      {/* Aviso informativo */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', backgroundColor: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e40af', padding: '0.75rem 1rem', borderRadius: '8px', marginBottom: '1.25rem', fontSize: '0.82rem', fontWeight: 600 }}>
        <Info size={18} />
        <span>Estos totales no se suman ni se restan en el Dashboard del Admin Madre porque cada Sub-Admin maneja su propia caja.</span>
      </div>

      {fetchError && (
        <div style={{ backgroundColor: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', padding: '0.85rem 1rem', borderRadius: '8px', marginBottom: '1.25rem', fontWeight: 600 }}>
          {fetchError}
        </div>
      )}

      {/* KPIs Consolidados de Sub-Admins */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '1rem', marginBottom: '1.5rem' }}>
        <KpiCard title="VENTAS SUB-ADMINS" value={`$${totals.gross.toFixed(2)}`} icon={<DollarSign size={18} />} color="#0284c7" />
        <KpiCard title="BALANCE NETO RED" value={`$${totals.net.toFixed(2)}`} icon={<DollarSign size={18} />} color={totals.net >= 0 ? '#16a34a' : '#dc2626'} />
        <KpiCard title="TICKETS TOTALES" value={totals.tickets.toString()} icon={<Tag size={18} />} color="#64748b" />
        <KpiCard title="COMISIONES" value={`$${totals.commissions.toFixed(2)}`} icon={<Percent size={18} />} color="#d97706" />
        <KpiCard
          title={totals.paletPending > 0 ? 'PREMIOS (INCL. POR PAGAR)' : 'PREMIOS TOTALES'}
          value={`$${totals.prizes.toFixed(2)}`}
          subtitle={totals.paletPending > 0 ? `PALETS por pagar: $${totals.paletPending.toFixed(2)}` : undefined}
          icon={<Trophy size={18} />}
          color="#dc2626"
        />
      </div>

      {/* Tarjetas individuales por Sub-Admin */}
      {summaries.length === 0 ? (
        <div style={{ backgroundColor: '#fff', borderRadius: '10px', padding: '3rem', textAlign: 'center', color: '#94a3b8' }}>
          <Users size={32} style={{ margin: '0 auto 0.75rem', opacity: 0.5 }} />
          <p style={{ margin: 0, fontWeight: 600 }}>No hay Sub-Administradores registrados.</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {summaries.map((s) => {
            const vendorsExpanded = expandedSubAdminVendors[s.subAdmin.username] ?? true;

            // Agrupar ganadores PALETS de este Sub-Admin por sorteo + combinación
            const winGroupsMap = new Map<string, {
              key: string;
              drawLabel: string;
              winningCombo: string;
              officialResult: string;
              totalWon: number;
              totalRemaining: number;
              items: PaletWinnerRecord[];
            }>();
            s.winners.forEach((w) => {
              const combo = (w.winning_numbers || '').trim() || w.winning_number || 'Palet';
              const key = `${s.subAdmin.username}::${w.draw_id}::${combo}`;
              const lotCfg = store.lotteriesMaster.find((l) => l.id === w.draw_id);
              const drawLabel = lotCfg ? buildRealDrawTabName(lotCfg) : (w.draw_name || w.draw_id);
              const existing = winGroupsMap.get(key) || {
                key,
                drawLabel,
                winningCombo: combo,
                officialResult: w.winning_number,
                totalWon: 0,
                totalRemaining: 0,
                items: [],
              };
              existing.totalWon += Number(w.gross_prize) || 0;
              existing.totalRemaining += Number(w.remaining_prize) || 0;
              existing.items.push(w);
              winGroupsMap.set(key, existing);
            });
            const winGroups = Array.from(winGroupsMap.values()).sort((a, b) => b.totalWon - a.totalWon);

            return (
              <div key={s.subAdmin.username} style={{ backgroundColor: '#fff', borderRadius: '12px', padding: '1.25rem 1.5rem', boxShadow: '0 2px 6px rgba(0,0,0,0.03)', border: '1px solid #e2e8f0' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #f1f5f9', paddingBottom: '0.85rem', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.75rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.7rem' }}>
                    <div style={{ width: '40px', height: '40px', borderRadius: '10px', backgroundColor: '#e0f2fe', color: '#0369a1', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 900, fontSize: '1.1rem' }}>
                      {s.subAdmin.name.charAt(0).toUpperCase()}
                    </div>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#0f172a', fontWeight: 800 }}>
                          {s.subAdmin.name}
                        </h3>
                        <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#0369a1', backgroundColor: '#e0f2fe', padding: '0.15rem 0.5rem', borderRadius: '6px' }}>
                          @{s.subAdmin.username}
                        </span>
                        <span style={{ fontSize: '0.72rem', fontWeight: 700, color: s.subAdmin.status === 'Activo' ? '#15803d' : '#b91c1c', backgroundColor: s.subAdmin.status === 'Activo' ? '#dcfce7' : '#fee2e2', padding: '0.15rem 0.5rem', borderRadius: '6px' }}>
                          {s.subAdmin.status}
                        </span>
                      </div>
                      <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '0.15rem' }}>
                        {s.vendors.length} vendedor(es): {s.vendors.length > 0 ? s.vendors.map((v) => `@${v.username}`).join(', ') : 'Ninguno asignado'}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                    {s.winners.length > 0 && (
                      <span style={{ fontSize: '0.75rem', fontWeight: 800, backgroundColor: '#fee2e2', color: '#b91c1c', padding: '0.25rem 0.65rem', borderRadius: '999px', border: '1px solid #fca5a5' }}>
                        🏆 {s.winners.length} PALET{s.winners.length > 1 ? 'S' : ''} premiado{s.winners.length > 1 ? 's' : ''} (-${s.paletPrizes.toFixed(2)})
                      </span>
                    )}
                    <div style={{ textAlign: 'right', backgroundColor: s.totalNet >= 0 ? '#f0fdf4' : '#fef2f2', padding: '0.45rem 0.85rem', borderRadius: '8px', border: `1px solid ${s.totalNet >= 0 ? '#86efac' : '#fca5a5'}` }}>
                      <div style={{ fontSize: '0.68rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Neto Sub-Admin</div>
                      <div style={{ fontSize: '1.15rem', fontWeight: 900, color: s.totalNet >= 0 ? '#15803d' : '#b91c1c' }}>
                        ${s.totalNet.toFixed(2)}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Resumen Tradicional + PALETS de este Sub-Admin */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '0.9rem', marginBottom: '1rem' }}>
                  <div style={{ backgroundColor: '#f8fafc', borderRadius: '10px', padding: '0.9rem', border: '1px solid #e2e8f0' }}>
                    <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#475569', textTransform: 'uppercase', marginBottom: '0.4rem', display: 'flex', justifyContent: 'space-between' }}>
                      <span>Lotería Tradicional</span>
                      <span>{s.tradTickets} tks</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem' }}><span>Ventas:</span><strong>${s.tradGross.toFixed(2)}</strong></div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', color: '#d97706' }}><span>Comisiones:</span><strong>-${s.tradCommission.toFixed(2)}</strong></div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', color: '#dc2626' }}><span>Premios:</span><strong>-${s.tradPrizes.toFixed(2)}</strong></div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', borderTop: '1px dashed #cbd5e1', marginTop: '0.35rem', paddingTop: '0.35rem', fontWeight: 800, color: s.tradNet >= 0 ? '#15803d' : '#dc2626' }}>
                      <span>Neto Tradicional:</span><span>${s.tradNet.toFixed(2)}</span>
                    </div>
                  </div>

                  <div style={{ backgroundColor: '#fffbeb', borderRadius: '10px', padding: '0.9rem', border: '1px solid #fcd34d' }}>
                    <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#92400e', textTransform: 'uppercase', marginBottom: '0.4rem', display: 'flex', justifyContent: 'space-between' }}>
                      <span><Layers size={12} style={{ display: 'inline', marginRight: 4 }} />Módulo PALETS</span>
                      <span>{s.paletTickets} tks · {s.paletUnits} u.</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem' }}><span>Ventas PALETS:</span><strong style={{ color: '#0f766e' }}>${s.paletGross.toFixed(2)}</strong></div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', color: '#d97706' }}><span>Comisiones:</span><strong>-${s.paletCommission.toFixed(2)}</strong></div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', color: '#dc2626' }}><span>Premios PALETS:</span><strong>-${s.paletPrizes.toFixed(2)}</strong></div>
                    {(s.paletPrizesPending > 0 || s.paletPrizesPaid > 0) && (
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', color: '#78350f', marginTop: '0.15rem' }}>
                        <span>Pagados: -${s.paletPrizesPaid.toFixed(2)}</span>
                        <span style={{ color: s.paletPrizesPending > 0 ? '#b91c1c' : '#15803d', fontWeight: 800 }}>
                          Por pagar: -${s.paletPrizesPending.toFixed(2)}
                        </span>
                      </div>
                    )}
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', borderTop: '1px dashed #f59e0b', marginTop: '0.35rem', paddingTop: '0.35rem', fontWeight: 800, color: s.paletNet >= 0 ? '#15803d' : '#dc2626' }}>
                      <span>Neto PALETS:</span><span>${s.paletNet.toFixed(2)}</span>
                    </div>
                  </div>
                </div>

                {/* PALETS Ganadores de este Sub-Admin */}
                {winGroups.length > 0 && (
                  <div style={{ marginBottom: '1rem', padding: '0.85rem', backgroundColor: '#fef2f2', borderRadius: '10px', border: '1px solid #fecaca' }}>
                    <div style={{ fontSize: '0.8rem', fontWeight: 800, color: '#991b1b', marginBottom: '0.5rem', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.4rem' }}>
                      <span>🏆 PALETS Ganadores ({s.subAdmin.name})</span>
                      <span style={{ fontSize: '0.72rem', color: '#64748b' }}>Toca la combinación para ver el ganador</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                      {winGroups.map((g) => {
                        const isOpen = expandedWinnerKey === g.key;
                        const isPending = g.totalRemaining > 0.001;
                        return (
                          <div key={g.key} style={{ backgroundColor: '#fff', borderRadius: '8px', border: `1px solid ${isPending ? '#fca5a5' : '#86efac'}`, overflow: 'hidden' }}>
                            <button
                              type="button"
                              onClick={() => setExpandedWinnerKey(isOpen ? null : g.key)}
                              style={{ width: '100%', border: 'none', background: 'transparent', padding: '0.6rem 0.85rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer', textAlign: 'left', flexWrap: 'wrap', gap: '0.5rem' }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                                <span style={{ fontFamily: 'monospace', fontWeight: 900, fontSize: '0.95rem', backgroundColor: isPending ? '#dc2626' : '#16a34a', color: '#fff', padding: '0.18rem 0.55rem', borderRadius: '6px' }}>
                                  {g.winningCombo}
                                </span>
                                <div>
                                  <div style={{ fontSize: '0.84rem', fontWeight: 800, color: '#0f172a' }}>{g.drawLabel}</div>
                                  <div style={{ fontSize: '0.7rem', color: '#64748b' }}>Resultado: {g.officialResult} · {g.items.length} ganador(es)</div>
                                </div>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                <div style={{ textAlign: 'right' }}>
                                  <div style={{ fontSize: '0.92rem', fontWeight: 900, color: '#b91c1c' }}>-${g.totalWon.toFixed(2)}</div>
                                  <div style={{ fontSize: '0.68rem', fontWeight: 800, color: isPending ? '#b91c1c' : '#15803d' }}>
                                    {isPending ? `Por pagar: $${g.totalRemaining.toFixed(2)}` : 'Pagado'}
                                  </div>
                                </div>
                                {isOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                              </div>
                            </button>
                            {isOpen && (
                              <div style={{ borderTop: '1px solid #f1f5f9', padding: '0.6rem 0.85rem', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                                {g.items.map((w) => (
                                  <div key={w.ticket_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.8rem', backgroundColor: '#f8fafc', padding: '0.45rem 0.65rem', borderRadius: '6px', flexWrap: 'wrap', gap: '0.5rem' }}>
                                    <div>
                                      <strong>👤 {formatPaletClientDisplay(w.client_name, w.client_identifier, w.ticket_id, w.ticket_number)}</strong>
                                      <div style={{ fontSize: '0.72rem', color: '#475569' }}>
                                        {g.drawLabel} · {w.description} · @{w.vendor_id}
                                      </div>
                                    </div>
                                    <strong style={{ color: '#dc2626' }}>Ganó ${Number(w.gross_prize).toFixed(2)}</strong>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Tabla de vendedores de este Sub-Admin */}
                <div>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedSubAdminVendors((prev) => ({
                        ...prev,
                        [s.subAdmin.username]: !vendorsExpanded,
                      }))
                    }
                    style={{ border: 'none', background: '#f1f5f9', color: '#334155', padding: '0.4rem 0.75rem', borderRadius: '6px', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.4rem', marginBottom: vendorsExpanded ? '0.6rem' : 0 }}
                  >
                    <Calendar size={14} />
                    {vendorsExpanded ? 'Ocultar desglose por vendedor' : `Ver desglose por vendedor (${s.vendorRows.length})`}
                    {vendorsExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                  </button>

                  {vendorsExpanded && (
                    <div style={{ overflowX: 'auto' }}>
                      <table style={{ width: '100%', minWidth: '580px', borderCollapse: 'collapse', fontSize: '0.82rem', textAlign: 'left' }}>
                        <thead>
                          <tr style={{ backgroundColor: '#f8fafc', color: '#64748b', textTransform: 'uppercase', fontSize: '0.72rem' }}>
                            <th style={{ padding: '0.6rem 0.75rem', borderBottom: '1px solid #e2e8f0' }}>Cajero / Usuario</th>
                            <th style={{ padding: '0.6rem 0.75rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>Tickets</th>
                            <th style={{ padding: '0.6rem 0.75rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>Venta Trad.</th>
                            <th style={{ padding: '0.6rem 0.75rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>Venta PALETS</th>
                            <th style={{ padding: '0.6rem 0.75rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>Premios</th>
                            <th style={{ padding: '0.6rem 0.75rem', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>Neto</th>
                          </tr>
                        </thead>
                        <tbody>
                          {s.vendorRows.map((vr) => (
                            <tr key={vr.vendorId} style={{ borderBottom: '1px solid #f1f5f9' }}>
                              <td style={{ padding: '0.6rem 0.75rem', fontWeight: 700, color: '#1e293b' }}>
                                {vr.vendorName} <span style={{ color: '#64748b', fontWeight: 500 }}>@{vr.vendorId}</span>
                              </td>
                              <td style={{ padding: '0.6rem 0.75rem', textAlign: 'right', color: '#475569' }}>
                                {vr.tradTickets + vr.paletTickets}
                              </td>
                              <td style={{ padding: '0.6rem 0.75rem', textAlign: 'right', fontWeight: 600 }}>
                                ${vr.tradGross.toFixed(2)}
                              </td>
                              <td style={{ padding: '0.6rem 0.75rem', textAlign: 'right', fontWeight: 600, color: '#b45309' }}>
                                ${vr.paletGross.toFixed(2)}
                              </td>
                              <td style={{ padding: '0.6rem 0.75rem', textAlign: 'right', fontWeight: 700, color: '#dc2626' }}>
                                -${(vr.tradPrizes + vr.paletPrizes).toFixed(2)}
                              </td>
                              <td style={{ padding: '0.6rem 0.75rem', textAlign: 'right', fontWeight: 800, color: vr.totalNet >= 0 ? '#15803d' : '#dc2626' }}>
                                ${vr.totalNet.toFixed(2)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function KpiCard({
  title,
  value,
  subtitle,
  icon,
  color,
}: {
  title: string;
  value: string;
  subtitle?: string;
  icon: React.ReactNode;
  color: string;
}) {
  return (
    <div style={{ backgroundColor: '#fff', borderRadius: '8px', padding: '1.25rem', boxShadow: '0 2px 4px rgba(0,0,0,0.02)', borderLeft: `4px solid ${color}` }}>
      <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center', marginBottom: '0.4rem', color }}>
        {icon}
        <div style={{ fontSize: '0.7rem', fontWeight: 'bold', letterSpacing: '0.5px' }}>{title}</div>
      </div>
      <div style={{ fontSize: '1.45rem', fontWeight: 800, color: '#17233D' }}>{value}</div>
      {subtitle && <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#b91c1c', marginTop: '0.2rem' }}>{subtitle}</div>}
    </div>
  );
}
