import { useEffect, useRef } from 'react';
import { getPanamaLocalISODate } from '../utils/dateUtils';

interface UseAutoPanamaDateOptions {
  /** Also advance if selectedDate is strictly older than Panama today when a day rollover is detected. */
  advancePastDates?: boolean;
  /** Optional local UI refresh callback executed on focus, visibilitychange, and every intervalMs (avoid network calls here). */
  onTick?: () => void;
  /** Optional callback executed only on mount / window focus / tab becoming visible (e.g. fetchLotteries). */
  onFocusSync?: () => void;
  /** Interval in milliseconds (default 30_000). */
  intervalMs?: number;
}

/**
 * Keeps a date state aligned with Panama today (America/Panama) when the day rolls over
 * while a screen remains mounted or resumes from background, without overwriting manually
 * selected future dates (or past dates unless advancePastDates is true).
 */
export function useAutoPanamaDate(
  selectedDate: string,
  setSelectedDate: (date: string) => void,
  options: UseAutoPanamaDateOptions = {}
) {
  const { advancePastDates = false, onTick, onFocusSync, intervalMs = 30_000 } = options;
  const lastAutoTodayRef = useRef<string>(getPanamaLocalISODate());
  const selectedRef = useRef<string>(selectedDate);
  const onTickRef = useRef(onTick);
  const onFocusSyncRef = useRef(onFocusSync);

  selectedRef.current = selectedDate;
  onTickRef.current = onTick;
  onFocusSyncRef.current = onFocusSync;

  useEffect(() => {
    const syncDate = () => {
      const panamaToday = getPanamaLocalISODate();
      if (panamaToday !== lastAutoTodayRef.current) {
        const currentSelected = selectedRef.current;
        const shouldAdvance =
          currentSelected === lastAutoTodayRef.current ||
          (advancePastDates && currentSelected < panamaToday);
        lastAutoTodayRef.current = panamaToday;
        if (shouldAdvance) {
          setSelectedDate(panamaToday);
        }
      }
      onTickRef.current?.();
    };

    const handleVisibilityOrFocus = (e?: Event) => {
      if (e?.type === 'visibilitychange' && document.visibilityState !== 'visible') return;
      onFocusSyncRef.current?.();
      syncDate();
    };

    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    const timer = setInterval(syncDate, intervalMs);

    return () => {
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      clearInterval(timer);
    };
  }, [advancePastDates, intervalMs, setSelectedDate]);
}
