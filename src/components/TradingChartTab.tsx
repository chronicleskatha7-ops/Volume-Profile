import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type LogicalRange,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { Loader2, Maximize2, RefreshCw } from 'lucide-react';
import { InstrumentSearch } from './InstrumentSearch.tsx';
import {
  buildUnifiedConfluenceZones,
  computeCompositeProfile,
} from '../lib/compositeProfile.ts';
import {
  computeMultiSessionCvd,
  formatCvdValue,
  type ChartTimeframe,
  type CvdPolarityMode,
  type CvdUnit,
  type MultiSessionCvdBar,
} from '../lib/cvd.ts';
import type {
  ChartHistoryResponse,
  ChartHistorySession,
  InstrumentRecord,
  LiveEngineSnapshot,
} from '../types.ts';

interface TradingChartTabProps {
  liveSnapshot: LiveEngineSnapshot | null;
  selectedInstrument: InstrumentRecord | null;
  switchingContract?: boolean;
  onSwitchContract: (rec: InstrumentRecord) => Promise<void>;
}

const TIMEFRAMES: ChartTimeframe[] = [1, 3, 5, 15, 30, 60];
const QUICK_RANGES = [
  { id: '1D', label: '1D', days: 1 },
  { id: '3D', label: '3D', days: 3 },
  { id: '5D', label: '5D', days: 5 },
  { id: '15D', label: '15D', days: 15 },
  { id: 'ALL', label: 'All', days: 999 },
] as const;

function fmtPrice(p: number): string {
  return p.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtShortDate(iso: string): string {
  const parts = iso.split('-');
  if (parts.length !== 3) return iso;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const m = Number(parts[1]) - 1;
  return `${Number(parts[2])} ${months[m] ?? parts[1]}`;
}

function fmtVol(v: number): string {
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (Math.abs(v) >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return Math.round(v).toLocaleString('en-IN');
}

export function TradingChartTab({
  liveSnapshot,
  selectedInstrument,
  switchingContract = false,
  onSwitchContract,
}: TradingChartTabProps) {
  const [history, setHistory] = useState<ChartHistoryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [timeframe, setTimeframe] = useState<ChartTimeframe>(5);
  const [cvdUnit, setCvdUnit] = useState<CvdUnit>('shares');
  const [cvdPolarity, setCvdPolarity] = useState<CvdPolarityMode>('close_prev');

  const [showVp, setShowVp] = useState(true);
  const [showCompositeVp, setShowCompositeVp] = useState(true);
  const [showCompositeNodes, setShowCompositeNodes] = useState(true);
  const [showSessionLevels, setShowSessionLevels] = useState(true);
  const [showActiveNpocs, setShowActiveNpocs] = useState(true);
  const [showMitigatedNpocs, setShowMitigatedNpocs] = useState(false);
  const [showConfluence, setShowConfluence] = useState(true);
  const [showCvd, setShowCvd] = useState(true);
  const [showPicker, setShowPicker] = useState(false);

  const [hoveredBar, setHoveredBar] = useState<MultiSessionCvdBar | null>(null);

  const priceWrapRef = useRef<HTMLDivElement | null>(null);
  const priceContainerRef = useRef<HTMLDivElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cvdContainerRef = useRef<HTMLDivElement | null>(null);

  const priceChartRef = useRef<IChartApi | null>(null);
  const priceSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const cvdChartRef = useRef<IChartApi | null>(null);
  const cvdSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);

  const syncingRangeRef = useRef(false);
  const syncingCrossRef = useRef(false);
  const rafDrawRef = useRef<number | null>(null);
  const loadedKeyRef = useRef<string | null>(null);
  const didAutoZoomRef = useRef<string | null>(null);
  const lastDatasetKeyRef = useRef<string | null>(null);
  const prevBarsLenRef = useRef<number>(0);
  const lastPushedTimeRef = useRef<number>(-1);
  const showCvdRef = useRef<boolean>(showCvd);
  showCvdRef.current = showCvd;

  const activeInst = liveSnapshot?.instrument ?? selectedInstrument;
  const activeKey = activeInst ? `${activeInst.exch_seg}:${activeInst.token}` : null;
  const abortRef = useRef<AbortController | null>(null);
  const historyCacheRef = useRef<Map<string, ChartHistoryResponse>>(new Map());

  const fetchHistory = useCallback(async (exchange?: string, token?: string) => {
    const reqKey = exchange && token ? `${exchange}:${token}` : null;
    const cached = reqKey ? historyCacheRef.current.get(reqKey) : undefined;
    if (cached && !cached.summaryOnly) {
      loadedKeyRef.current = reqKey;
      setHistory(cached);
      setError(null);
      setLoading(false);
      return;
    }
    if (cached) {
      loadedKeyRef.current = reqKey;
      setHistory(cached);
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(!cached);
    setError(null);
    try {
      const qs =
        exchange && token
          ? `?exchange=${encodeURIComponent(exchange)}&token=${encodeURIComponent(token)}`
          : '';
      const res = await fetch(`/api/live/chart-history${qs}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      const payload = (await res.json()) as ChartHistoryResponse & { error?: string };
      if (controller.signal.aborted) return;
      if (!res.ok) {
        if (!cached) {
          setError(payload.error || 'Unable to load 30-day chart history.');
        }
        return;
      }
      const payloadKey = `${payload.instrument.exch_seg}:${payload.instrument.token}`;
      historyCacheRef.current.set(payloadKey, payload);
      loadedKeyRef.current = payloadKey;
      setHistory(payload);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (!cached) {
        setError(err instanceof Error ? err.message : 'Network error loading 30-day chart history.');
      }
    } finally {
      if (abortRef.current === controller) {
        setLoading(false);
      }
    }
  }, []);

  const hasFullLiveScan = Boolean(
    activeInst &&
      liveSnapshot?.scan &&
      liveSnapshot.instrument?.exch_seg === activeInst.exch_seg &&
      liveSnapshot.instrument?.token === activeInst.token,
  );

  // Load 30-day history initially, on contract switch, or to upgrade a Daily VP summary once full 1m scan arrives
  useEffect(() => {
    if (switchingContract) {
      const cached = activeKey ? historyCacheRef.current.get(activeKey) : undefined;
      if (cached) {
        setHistory(cached);
        setLoading(false);
      } else {
        setLoading(true);
      }
      setError(null);
      return;
    }
    if (!activeInst) {
      void fetchHistory();
      return;
    }
    if (loadedKeyRef.current !== activeKey || (history?.summaryOnly && hasFullLiveScan)) {
      void fetchHistory(activeInst.exch_seg, activeInst.token);
    }
  }, [activeKey, activeInst, switchingContract, hasFullLiveScan, history?.summaryOnly, fetchHistory]);

  // Merge real-time SSE updates into the latest session WITHOUT resetting zoom/pan
  const mergedHistory = useMemo<ChartHistoryResponse | null>(() => {
    if (!history) return null;
    if (
      !liveSnapshot?.instrument ||
      !liveSnapshot.scan ||
      liveSnapshot.instrument.token !== history.instrument.token ||
      liveSnapshot.instrument.exch_seg !== history.instrument.exch_seg
    ) {
      return history;
    }

    const scan = liveSnapshot.scan;
    const latestDate = scan.latestSessionDate;
    const nextSessions: ChartHistorySession[] = [...history.sessions];
    const existingIdx = nextSessions.findIndex((s) => s.date === latestDate);
    const updatedSession: ChartHistorySession = {
      date: latestDate,
      bars: scan.latestSessionBars,
      bins: scan.latestProfileBins,
      summary: scan.latestProfileSummary,
      pocStatus: 'CURRENT_SESSION',
    };

    if (existingIdx >= 0) {
      nextSessions[existingIdx] = updatedSession;
    } else if (scan.latestSessionBars.length > 0) {
      nextSessions.push(updatedSession);
      nextSessions.sort((a, b) => a.date.localeCompare(b.date));
    }

    return {
      ...history,
      latestSessionDate: scan.latestSessionDate,
      previousDayDate: scan.previousDayDate,
      previousDayVah: scan.previousDayVah,
      previousDayPoc: scan.previousDayPoc,
      previousDayVal: scan.previousDayVal,
      confluenceZones: scan.confluenceZones,
      nakedPocs: scan.allPocs.map((p) => ({
        id: p.id,
        originDate: p.originDate,
        poc: p.poc,
        pocLow: p.pocLow,
        pocHigh: p.pocHigh,
        status: p.status,
        isPreviousDayPoc: p.isPreviousDayPoc,
        sessionsAge: p.sessionsAge,
        mitigatedDate: p.mitigatedDate,
        mitigatedTimeIst: p.mitigatedTimeIst,
        gapCount: p.gapThroughEvents.length,
      })),
      sessions: nextSessions,
    };
  }, [history, liveSnapshot]);

  const cvdData = useMemo(() => {
    if (!mergedHistory) {
      return {
        bars: [] as MultiSessionCvdBar[],
        sessionBounds: [],
        byChartTime: new Map<number, MultiSessionCvdBar>(),
      };
    }
    return computeMultiSessionCvd({
      sessions: mergedHistory.sessions.map((s) => ({ date: s.date, bars: s.bars })),
      lotsize: mergedHistory.instrument.lotsize,
      timeframe,
      unit: cvdUnit,
      polarity: cvdPolarity,
    });
  }, [mergedHistory, timeframe, cvdUnit, cvdPolarity]);

  const compositeProfile = useMemo(() => {
    if (!mergedHistory || mergedHistory.summaryOnly) return null;
    return computeCompositeProfile({
      sessions: mergedHistory.sessions,
      tickSize: mergedHistory.instrument.tickSize,
    });
  }, [mergedHistory]);

  const unifiedConfluenceZones = useMemo(() => {
    if (!mergedHistory) return [];
    return buildUnifiedConfluenceZones({
      nakedPocs: mergedHistory.nakedPocs,
      previousDayDate: mergedHistory.previousDayDate,
      previousDayVah: mergedHistory.previousDayVah,
      previousDayVal: mergedHistory.previousDayVal,
      compositeProfile,
      tolerancePct: 0.15,
    });
  }, [mergedHistory, compositeProfile]);

  const overlayStateRef = useRef({
    mergedHistory,
    cvdData,
    compositeProfile,
    unifiedConfluenceZones,
    showVp,
    showCompositeVp,
    showCompositeNodes,
    showSessionLevels,
    showActiveNpocs,
    showMitigatedNpocs,
    showConfluence,
  });
  overlayStateRef.current = {
    mergedHistory,
    cvdData,
    compositeProfile,
    unifiedConfluenceZones,
    showVp,
    showCompositeVp,
    showCompositeNodes,
    showSessionLevels,
    showActiveNpocs,
    showMitigatedNpocs,
    showConfluence,
  };

  const drawOverlay = useCallback(() => {
    const canvas = overlayCanvasRef.current;
    const chart = priceChartRef.current;
    const series = priceSeriesRef.current;
    const wrap = priceWrapRef.current;
    if (!canvas || !chart || !series || !wrap) return;

    const {
      mergedHistory: mh,
      cvdData: cd,
      compositeProfile: cp,
      unifiedConfluenceZones: confZones,
      showVp: vpOn,
      showCompositeVp: cvpOn,
      showCompositeNodes: nodesOn,
      showSessionLevels: lvlOn,
      showActiveNpocs: actOn,
      showMitigatedNpocs: mitOn,
      showConfluence: confOn,
    } = overlayStateRef.current;

    const dpr = window.devicePixelRatio || 1;
    const width = wrap.clientWidth;
    const height = wrap.clientHeight;
    if (width <= 0 || height <= 0) return;

    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (!mh || cd.bars.length === 0 || cd.sessionBounds.length === 0) return;

    const timeScale = chart.timeScale();
    const rightScaleWidth = chart.priceScale('right').width();
    const plotRight = Math.max(0, width - rightScaleWidth);
    const timeAxisHeight = timeScale.height();
    const plotBottom = Math.max(0, height - timeAxisHeight);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotRight, plotBottom);
    ctx.clip();

    const sessByDate = new Map<string, ChartHistorySession>();
    for (const s of mh.sessions) sessByDate.set(s.date, s);

    const boundByDate = new Map<string, (typeof cd.sessionBounds)[number]>();
    for (const b of cd.sessionBounds) boundByDate.set(b.date, b);

    // 1. Unified Confluence Zones (active nPOCs + PD-VAH/VAL + 30d Composite levels)
    if (confOn && confZones.length > 0) {
      for (const z of confZones) {
        const yTop = series.priceToCoordinate(z.high);
        const yBot = series.priceToCoordinate(z.low);
        if (yTop === null || yBot === null) continue;
        const top = Math.min(yTop, yBot) - 2;
        const h = Math.max(4, Math.abs(yBot - yTop) + 4);
        if (top > plotBottom + 4 || top + h < -4) continue;

        ctx.fillStyle = z.hasComposite
          ? 'rgba(217, 119, 6, 0.16)'
          : 'rgba(245, 158, 11, 0.11)';
        ctx.fillRect(0, top, plotRight, h);

        if (z.hasComposite) {
          ctx.strokeStyle = 'rgba(180, 83, 9, 0.45)';
          ctx.lineWidth = 1;
          ctx.strokeRect(0, top, plotRight, h);
        }

        const label = `CONF ×${z.memberCount} · ${z.labels.join('+')}`;
        ctx.font = '600 9.5px "IBM Plex Mono", monospace';
        const tw = ctx.measureText(label).width;
        const rightGutter = cp && cvpOn ? Math.min(116, Math.max(56, plotRight * 0.14)) + 8 : 6;
        const lx = Math.max(6, plotRight - rightGutter - tw - 6);
        const ly = Math.max(12, Math.min(plotBottom - 3, top + h / 2 + 3.5));
        ctx.fillStyle = z.hasComposite ? 'rgba(254, 243, 199, 0.94)' : 'rgba(255, 251, 235, 0.9)';
        ctx.fillRect(lx - 3, ly - 9.5, tw + 6, 12);
        ctx.fillStyle = '#92400e';
        ctx.fillText(label, lx, ly);
      }
    }

    // 2. Per-session dividers, Volume Profile histograms, and VAH / POC / VAL lines
    for (let i = 0; i < cd.sessionBounds.length; i++) {
      const bound = cd.sessionBounds[i];
      const sess = sessByDate.get(bound.date);
      if (!sess) continue;

      const xStartRaw = timeScale.timeToCoordinate(bound.firstChartTime as UTCTimestamp);
      const xEndRaw = timeScale.timeToCoordinate(bound.lastChartTime as UTCTimestamp);
      const nextBound = cd.sessionBounds[i + 1];
      const xNextRaw = nextBound
        ? timeScale.timeToCoordinate(nextBound.firstChartTime as UTCTimestamp)
        : null;

      // Estimate coordinates cleanly even if one edge is offscreen
      const barSpacing = timeScale.options().barSpacing || 6;
      const xStart =
        xStartRaw !== null
          ? xStartRaw - barSpacing * 0.5
          : xEndRaw !== null
            ? xEndRaw - (bound.lastBarIndex - bound.firstBarIndex + 1) * barSpacing
            : -9999;
      const xEnd =
        xNextRaw !== null
          ? xNextRaw - barSpacing * 0.5
          : xEndRaw !== null
            ? xEndRaw + barSpacing * 0.65
            : xStart + (bound.lastBarIndex - bound.firstBarIndex + 1) * barSpacing;

      if (xEnd < -20 || xStart > plotRight + 20) continue;

      const sessionW = Math.max(1, xEnd - xStart);

      // Session separator line + date header
      if (xStart >= -2 && xStart <= plotRight + 2) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(Math.round(xStart) + 0.5, 0);
        ctx.lineTo(Math.round(xStart) + 0.5, plotBottom);
        ctx.stroke();
        ctx.setLineDash([]);

        if (sessionW >= 48) {
          ctx.font = '600 10px "IBM Plex Mono", monospace';
          ctx.fillStyle = '#475569';
          ctx.fillText(fmtShortDate(bound.date), Math.max(4, xStart + 4), 13);
        }
      }

      // Per-session Up/Down Volume Profile histogram (skip only if zoomed insanely far out)
      if (vpOn && sessionW >= 26 && sess.bins.length > 0) {
        const maxHistW = Math.min(130, sessionW * 0.34);
        let maxVol = 0;
        for (let b = 0; b < sess.bins.length; b++) {
          if (sess.bins[b].totalVolume > maxVol) maxVol = sess.bins[b].totalVolume;
        }
        if (maxVol > 0) {
          const yVah = series.priceToCoordinate(sess.summary.vah);
          const yVal = series.priceToCoordinate(sess.summary.val);
          if (yVah !== null && yVal !== null) {
            ctx.fillStyle = 'rgba(241, 245, 249, 0.65)';
            ctx.fillRect(xStart, Math.min(yVah, yVal), maxHistW, Math.max(1, Math.abs(yVal - yVah)));
          }

          for (let b = 0; b < sess.bins.length; b++) {
            const bin = sess.bins[b];
            const yTop = series.priceToCoordinate(bin.high);
            const yBot = series.priceToCoordinate(bin.low);
            if (yTop === null || yBot === null) continue;
            const barH = Math.max(0.8, Math.abs(yBot - yTop));
            const topY = Math.min(yTop, yBot);
            const upW = (bin.upVolume / maxVol) * maxHistW;
            const dnW = (bin.downVolume / maxVol) * maxHistW;
            const alpha = bin.inValueArea ? 0.68 : 0.28;

            if (upW > 0.3) {
              ctx.fillStyle = `rgba(8, 145, 178, ${alpha})`;
              ctx.fillRect(xStart, topY, upW, barH);
            }
            if (dnW > 0.3) {
              ctx.fillStyle = `rgba(225, 29, 72, ${alpha})`;
              ctx.fillRect(xStart + upW, topY, dnW, barH);
            }
          }
        }
      }

      // Session VAH (red), POC (amber), VAL (green)
      if (lvlOn && sessionW >= 18) {
        const lineEnd = Math.min(xEnd - 2, plotRight);
        const lineStart = Math.max(xStart, 0);
        if (lineEnd > lineStart) {
          const levels = [
            { price: sess.summary.vah, color: 'rgba(220, 38, 38, 0.85)', width: 1.15 },
            { price: sess.summary.poc, color: 'rgba(217, 119, 6, 0.95)', width: 1.6 },
            { price: sess.summary.val, color: 'rgba(22, 163, 74, 0.85)', width: 1.15 },
          ];
          for (const lv of levels) {
            const y = series.priceToCoordinate(lv.price);
            if (y === null || y < -2 || y > plotBottom + 2) continue;
            ctx.strokeStyle = lv.color;
            ctx.lineWidth = lv.width;
            ctx.beginPath();
            ctx.moveTo(lineStart, y);
            ctx.lineTo(lineEnd, y);
            ctx.stroke();
          }
        }
      }
    }

    // 3. Naked POC rays (active extend to right edge; mitigated optionally stop at mitigatedDate)
    for (const np of mh.nakedPocs) {
      if (np.status === 'ACTIVE' && !actOn) continue;
      if (np.status === 'MITIGATED' && !mitOn) continue;

      const y = series.priceToCoordinate(np.poc);
      if (y === null || y < -10 || y > plotBottom + 10) continue;

      const originBound = boundByDate.get(np.originDate);
      const startXRaw = originBound
        ? timeScale.timeToCoordinate(originBound.firstChartTime as UTCTimestamp)
        : 0;
      const startX = startXRaw !== null ? Math.max(0, startXRaw) : 0;

      let endX = plotRight;
      if (np.status === 'MITIGATED' && np.mitigatedDate) {
        const mitBound = boundByDate.get(np.mitigatedDate);
        const mitXRaw = mitBound
          ? timeScale.timeToCoordinate(mitBound.lastChartTime as UTCTimestamp)
          : null;
        if (mitXRaw === null && mitBound && mitBound.firstBarIndex < (timeScale.getVisibleLogicalRange()?.from ?? 0)) {
          continue;
        }
        if (mitXRaw !== null) endX = Math.min(plotRight, mitXRaw);
      }

      if (endX <= startX + 2) continue;

      ctx.strokeStyle = np.status === 'ACTIVE' ? '#d97706' : 'rgba(148, 163, 184, 0.55)';
      ctx.lineWidth = np.status === 'ACTIVE' ? 1.4 : 1;
      ctx.setLineDash(np.status === 'ACTIVE' ? [6, 3] : [2, 3]);
      ctx.beginPath();
      ctx.moveTo(startX, y);
      ctx.lineTo(endX, y);
      ctx.stroke();
      ctx.setLineDash([]);

      if (np.status === 'ACTIVE') {
        const label = `${np.isPreviousDayPoc ? 'PD-POC' : 'nPOC'} ${np.originDate.slice(5)}`;
        ctx.font = '600 9.5px "IBM Plex Mono", monospace';
        const tw = ctx.measureText(label).width;
        const labelX = Math.min(plotRight - tw - 6, startX + 6);
        if (labelX > 2) {
          ctx.fillStyle = 'rgba(255, 251, 235, 0.9)';
          ctx.fillRect(labelX - 3, y - 13, tw + 6, 12);
          ctx.fillStyle = '#92400e';
          ctx.fillText(label, labelX, y - 3.5);
        }
      }
    }

    ctx.restore();

    // 3b. 30-day Composite Volume Profile (right-anchored histogram, cPOC, cVAH/cVAL, HVNs, LVNs)
    if (cp && (cvpOn || nodesOn)) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotRight, plotBottom);
      ctx.clip();

      if (nodesOn) {
        // Subtle acceptance bands for Composite HVNs
        for (const hvn of cp.hvns) {
          const yTop = series.priceToCoordinate(hvn.zoneHigh);
          const yBot = series.priceToCoordinate(hvn.zoneLow);
          const yMid = series.priceToCoordinate(hvn.price);
          if (yMid === null || yMid < -10 || yMid > plotBottom + 10) continue;
          if (yTop !== null && yBot !== null) {
            ctx.fillStyle = 'rgba(14, 116, 144, 0.065)';
            ctx.fillRect(0, Math.min(yTop, yBot), plotRight, Math.max(2, Math.abs(yBot - yTop)));
          }
          ctx.strokeStyle = 'rgba(14, 116, 144, 0.42)';
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(0, yMid);
          ctx.lineTo(plotRight, yMid);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.font = '600 9.5px "IBM Plex Mono", monospace';
          const lbl = `HVN ${fmtPrice(hvn.price)}`;
          const tw = ctx.measureText(lbl).width;
          ctx.fillStyle = 'rgba(236, 254, 255, 0.9)';
          ctx.fillRect(4, yMid - 12, tw + 6, 11.5);
          ctx.fillStyle = '#0e7490';
          ctx.fillText(lbl, 7, yMid - 3);
        }

        // Sharp rejection/air-pocket lines for Composite LVNs
        for (const lvn of cp.lvns) {
          const yTop = series.priceToCoordinate(lvn.zoneHigh);
          const yBot = series.priceToCoordinate(lvn.zoneLow);
          const yMid = series.priceToCoordinate(lvn.price);
          if (yMid === null || yMid < -10 || yMid > plotBottom + 10) continue;
          if (yTop !== null && yBot !== null) {
            ctx.fillStyle = 'rgba(192, 38, 211, 0.055)';
            ctx.fillRect(0, Math.min(yTop, yBot), plotRight, Math.max(2, Math.abs(yBot - yTop)));
          }
          ctx.strokeStyle = 'rgba(162, 28, 175, 0.58)';
          ctx.lineWidth = 1.1;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(0, yMid);
          ctx.lineTo(plotRight, yMid);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.font = '600 9.5px "IBM Plex Mono", monospace';
          const lbl = `LVN ${fmtPrice(lvn.price)}`;
          const tw = ctx.measureText(lbl).width;
          ctx.fillStyle = 'rgba(253, 244, 255, 0.92)';
          ctx.fillRect(4, yMid - 12, tw + 6, 11.5);
          ctx.fillStyle = '#86198f';
          ctx.fillText(lbl, 7, yMid - 3);
        }
      }

      if (cvpOn) {
        const maxHistW = Math.min(116, Math.max(56, plotRight * 0.14));
        const maxVol = Math.max(cp.pocVolume, 1);

        // Soft 70% Composite Value Area backing
        const yVah = series.priceToCoordinate(cp.vah);
        const yVal = series.priceToCoordinate(cp.val);
        if (yVah !== null && yVal !== null) {
          ctx.fillStyle = 'rgba(67, 56, 202, 0.045)';
          ctx.fillRect(
            plotRight - maxHistW,
            Math.min(yVah, yVal),
            maxHistW,
            Math.max(1, Math.abs(yVal - yVah)),
          );
        }

        // Right-anchored composite histogram bars (growing leftward from plotRight)
        for (let i = 0; i < cp.bins.length; i++) {
          const bin = cp.bins[i];
          if (bin.totalVolume <= 0) continue;
          const yTop = series.priceToCoordinate(bin.high);
          const yBot = series.priceToCoordinate(bin.low);
          if (yTop === null || yBot === null) continue;
          const topY = Math.min(yTop, yBot);
          const barH = Math.max(1, Math.abs(yBot - yTop) - 0.35);
          if (topY > plotBottom + 2 || topY + barH < -2) continue;

          const totalW = (bin.totalVolume / maxVol) * maxHistW;
          const upW = (bin.upVolume / maxVol) * maxHistW;
          const dnW = Math.max(0, totalW - upW);
          const alpha = bin.isPoc ? 0.56 : bin.inValueArea ? 0.30 : 0.13;

          if (dnW > 0.3) {
            ctx.fillStyle = `rgba(190, 18, 60, ${alpha})`;
            ctx.fillRect(plotRight - dnW, topY, dnW, barH);
          }
          if (upW > 0.3) {
            ctx.fillStyle = `rgba(67, 56, 202, ${alpha})`;
            ctx.fillRect(plotRight - dnW - upW, topY, upW, barH);
          }
        }

        // cVAH / cVAL dashed boundary lines
        const drawCompLine = (price: number, color: string, width: number, dash: number[], label: string) => {
          const y = series.priceToCoordinate(price);
          if (y === null || y < -2 || y > plotBottom + 2) return;
          ctx.strokeStyle = color;
          ctx.lineWidth = width;
          ctx.setLineDash(dash);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(plotRight, y);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.font = '600 9.5px "IBM Plex Mono", monospace';
          const tw = ctx.measureText(label).width;
          const lx = Math.max(6, plotRight - maxHistW - tw - 10);
          ctx.fillStyle = 'rgba(238, 242, 255, 0.92)';
          ctx.fillRect(lx - 3, y - 12.5, tw + 6, 11.5);
          ctx.fillStyle = '#3730a3';
          ctx.fillText(label, lx, y - 3.5);
        };

        drawCompLine(cp.vah, 'rgba(67, 56, 202, 0.58)', 1.15, [6, 4], `cVAH ${fmtPrice(cp.vah)}`);
        drawCompLine(cp.val, 'rgba(67, 56, 202, 0.58)', 1.15, [6, 4], `cVAL ${fmtPrice(cp.val)}`);
        drawCompLine(cp.poc, 'rgba(67, 56, 202, 0.95)', 1.85, [], `cPOC ${fmtPrice(cp.poc)}`);
      }

      ctx.restore();
    }

    // Right-axis price badges for active Naked POCs (drawn cleanly inside the right price scale gutter)
    if (actOn && rightScaleWidth > 20) {
      ctx.save();
      ctx.font = '600 10px "IBM Plex Mono", monospace';
      for (const np of mh.nakedPocs) {
        if (np.status !== 'ACTIVE') continue;
        const y = series.priceToCoordinate(np.poc);
        if (y === null || y < 8 || y > plotBottom - 8) continue;
        const text = fmtPrice(np.poc);
        const bw = Math.min(rightScaleWidth - 4, 72);
        const bx = plotRight + 2;
        ctx.fillStyle = '#b45309';
        ctx.beginPath();
        ctx.roundRect(bx, y - 8, bw, 16, 3);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.fillText(text, bx + bw / 2, y + 3.5);
      }
      ctx.restore();
    }

    // Right-axis price badge for 30-day Composite POC (distinct indigo gutter tag)
    if (cp && cvpOn && rightScaleWidth > 20) {
      const y = series.priceToCoordinate(cp.poc);
      if (y !== null && y >= 8 && y <= plotBottom - 8) {
        ctx.save();
        ctx.font = '600 10px "IBM Plex Mono", monospace';
        const bw = Math.min(rightScaleWidth - 4, 72);
        const bx = plotRight + 2;
        ctx.fillStyle = '#4338ca';
        ctx.beginPath();
        ctx.roundRect(bx, y - 8, bw, 16, 3);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.fillText(fmtPrice(cp.poc), bx + bw / 2, y + 3.5);
        ctx.restore();
      }
    }
  }, []);

  const scheduleOverlayDraw = useCallback(() => {
    if (rafDrawRef.current !== null) return;
    rafDrawRef.current = window.requestAnimationFrame(() => {
      rafDrawRef.current = null;
      drawOverlay();
    });
  }, [drawOverlay]);

  // Mount & synchronize lightweight-charts Price + CVD instances
  useEffect(() => {
    const priceEl = priceContainerRef.current;
    const cvdEl = cvdContainerRef.current;
    if (!priceEl || !cvdEl) return;

    const priceChart = createChart(priceEl, {
      layout: {
        background: { type: ColorType.Solid, color: '#ffffff' },
        textColor: '#475569',
        fontFamily: 'IBM Plex Mono, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#f1f5f9' },
        horzLines: { color: '#f1f5f9' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#64748b', width: 1, style: LineStyle.Dashed, labelBackgroundColor: '#0f172a' },
        horzLine: { color: '#64748b', width: 1, style: LineStyle.Dashed, labelBackgroundColor: '#0f172a' },
      },
      rightPriceScale: {
        borderColor: '#e2e8f0',
        minimumWidth: 82,
        scaleMargins: { top: 0.08, bottom: 0.08 },
      },
      timeScale: {
        borderColor: '#e2e8f0',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 8,
        minBarSpacing: 0.5,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: { time: true, price: true },
        axisDoubleClickReset: { time: true, price: true },
      },
    });

    const priceSeries = priceChart.addSeries(CandlestickSeries, {
      upColor: '#0f766e',
      downColor: '#be123c',
      borderVisible: false,
      wickUpColor: '#0f766e',
      wickDownColor: '#be123c',
      priceFormat: { type: 'price', precision: 2, minMove: 0.05 },
    });

    const cvdChart = createChart(cvdEl, {
      layout: {
        background: { type: ColorType.Solid, color: '#ffffff' },
        textColor: '#475569',
        fontFamily: 'IBM Plex Mono, monospace',
        fontSize: 10.5,
      },
      grid: {
        vertLines: { color: '#f8fafc' },
        horzLines: { color: '#f1f5f9' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#64748b', width: 1, style: LineStyle.Dashed, labelBackgroundColor: '#0f172a' },
        horzLine: { color: '#64748b', width: 1, style: LineStyle.Dashed, labelBackgroundColor: '#0f172a' },
      },
      rightPriceScale: {
        borderColor: '#e2e8f0',
        minimumWidth: 82,
        scaleMargins: { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderColor: '#e2e8f0',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 8,
        minBarSpacing: 0.5,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: { time: true, price: true },
        axisDoubleClickReset: { time: true, price: true },
      },
    });

    const cvdSeries = cvdChart.addSeries(CandlestickSeries, {
      upColor: '#0f766e',
      downColor: '#be123c',
      borderVisible: false,
      wickUpColor: '#0f766e',
      wickDownColor: '#be123c',
      priceFormat: {
        type: 'custom',
        minMove: 1,
        formatter: (price: number) => formatCvdValue(price),
      },
    });

    cvdSeries.createPriceLine({
      price: 0,
      color: '#94a3b8',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: '0',
    });

    priceChartRef.current = priceChart;
    priceSeriesRef.current = priceSeries;
    cvdChartRef.current = cvdChart;
    cvdSeriesRef.current = cvdSeries;

    const handlePriceRange = (range: LogicalRange | null) => {
      if (range && !syncingRangeRef.current && showCvdRef.current) {
        syncingRangeRef.current = true;
        cvdChart.timeScale().setVisibleLogicalRange(range);
        syncingRangeRef.current = false;
      }
      scheduleOverlayDraw();
    };

    const handleCvdRange = (range: LogicalRange | null) => {
      if (range && !syncingRangeRef.current && showCvdRef.current) {
        syncingRangeRef.current = true;
        priceChart.timeScale().setVisibleLogicalRange(range);
        syncingRangeRef.current = false;
        scheduleOverlayDraw();
      }
    };

    priceChart.timeScale().subscribeVisibleLogicalRangeChange(handlePriceRange);
    cvdChart.timeScale().subscribeVisibleLogicalRangeChange(handleCvdRange);

    const handlePriceCross = (param: MouseEventParams<Time>) => {
      const t = param.time as number | undefined;
      if (t !== undefined) {
        const bar = overlayStateRef.current.cvdData.byChartTime.get(t) ?? null;
        setHoveredBar(bar);
        if (!syncingCrossRef.current && bar) {
          syncingCrossRef.current = true;
          cvdChart.setCrosshairPosition(bar.cvdClose, bar.chartTime as UTCTimestamp, cvdSeries);
          syncingCrossRef.current = false;
        }
      } else {
        setHoveredBar(null);
        if (!syncingCrossRef.current) {
          syncingCrossRef.current = true;
          cvdChart.clearCrosshairPosition();
          syncingCrossRef.current = false;
        }
      }
    };

    const handleCvdCross = (param: MouseEventParams<Time>) => {
      const t = param.time as number | undefined;
      if (t !== undefined) {
        const bar = overlayStateRef.current.cvdData.byChartTime.get(t) ?? null;
        setHoveredBar(bar);
        if (!syncingCrossRef.current && bar) {
          syncingCrossRef.current = true;
          priceChart.setCrosshairPosition(bar.close, bar.chartTime as UTCTimestamp, priceSeries);
          syncingCrossRef.current = false;
        }
      } else {
        setHoveredBar(null);
        if (!syncingCrossRef.current) {
          syncingCrossRef.current = true;
          priceChart.clearCrosshairPosition();
          syncingCrossRef.current = false;
        }
      }
    };

    priceChart.subscribeCrosshairMove(handlePriceCross);
    cvdChart.subscribeCrosshairMove(handleCvdCross);

    // Keep VP canvas tightly synced during right-axis vertical drags & resize
    const onPointerRedraw = () => scheduleOverlayDraw();
    const onDblClick = () => {
      priceChart.priceScale('right').applyOptions({ autoScale: true });
      scheduleOverlayDraw();
    };
    priceEl.addEventListener('pointermove', onPointerRedraw);
    priceEl.addEventListener('pointerup', onPointerRedraw);
    priceEl.addEventListener('dblclick', onDblClick);
    priceEl.addEventListener('wheel', onPointerRedraw, { passive: true });

    const ro = new ResizeObserver(() => {
      if (priceEl.clientWidth > 0 && priceEl.clientHeight > 0) {
        priceChart.applyOptions({ width: priceEl.clientWidth, height: priceEl.clientHeight });
      }
      if (cvdEl.clientWidth > 0 && cvdEl.clientHeight > 0) {
        cvdChart.applyOptions({ width: cvdEl.clientWidth, height: cvdEl.clientHeight });
      }
      scheduleOverlayDraw();
    });
    ro.observe(priceEl);
    ro.observe(cvdEl);

    return () => {
      if (rafDrawRef.current !== null) {
        cancelAnimationFrame(rafDrawRef.current);
        rafDrawRef.current = null;
      }
      ro.disconnect();
      priceEl.removeEventListener('pointermove', onPointerRedraw);
      priceEl.removeEventListener('pointerup', onPointerRedraw);
      priceEl.removeEventListener('dblclick', onDblClick);
      priceEl.removeEventListener('wheel', onPointerRedraw);
      priceChart.timeScale().unsubscribeVisibleLogicalRangeChange(handlePriceRange);
      cvdChart.timeScale().unsubscribeVisibleLogicalRangeChange(handleCvdRange);
      priceChart.unsubscribeCrosshairMove(handlePriceCross);
      cvdChart.unsubscribeCrosshairMove(handleCvdCross);
      priceChart.remove();
      cvdChart.remove();
      priceChartRef.current = null;
      priceSeriesRef.current = null;
      cvdChartRef.current = null;
      cvdSeriesRef.current = null;
    };
  }, [scheduleOverlayDraw]);

  // Apply chart data: full setData on contract/timeframe/CVD-settings switch, incremental update() on live ticks!
  useEffect(() => {
    const priceSeries = priceSeriesRef.current;
    const cvdSeries = cvdSeriesRef.current;
    const priceChart = priceChartRef.current;
    const cvdChart = cvdChartRef.current;
    if (!priceSeries || !cvdSeries || !priceChart || !cvdChart || !mergedHistory || cvdData.bars.length === 0) {
      return;
    }

    const modeTag = mergedHistory.summaryOnly ? 'D' : 'I';
    const datasetKey = `${mergedHistory.instrument.exch_seg}:${mergedHistory.instrument.token}|${modeTag}|${timeframe}|${cvdUnit}|${cvdPolarity}`;
    const isFullReset =
      lastDatasetKeyRef.current !== datasetKey ||
      cvdData.bars.length < prevBarsLenRef.current;

    if (isFullReset) {
      priceSeries.applyOptions({
        priceFormat: {
          type: 'price',
          precision: 2,
          minMove: mergedHistory.instrument.tickSize > 0 ? mergedHistory.instrument.tickSize : 0.05,
        },
      });

      priceSeries.setData(
        cvdData.bars.map((b) => ({
          time: b.chartTime as UTCTimestamp,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        })),
      );
      cvdSeries.setData(
        cvdData.bars.map((b) => ({
          time: b.chartTime as UTCTimestamp,
          open: b.cvdOpen,
          high: b.cvdHigh,
          low: b.cvdLow,
          close: b.cvdClose,
        })),
      );

      lastDatasetKeyRef.current = datasetKey;
      lastPushedTimeRef.current = cvdData.bars[cvdData.bars.length - 1].chartTime;

      const zoomKey = `${mergedHistory.instrument.exch_seg}:${mergedHistory.instrument.token}|${modeTag}|${timeframe}`;
      if (didAutoZoomRef.current !== zoomKey) {
        didAutoZoomRef.current = zoomKey;
        const total = cvdData.bars.length;
        let from: number;
        let to: number;
        if (mergedHistory.summaryOnly) {
          from = -1;
          to = total + 2;
        } else {
          const targetSessions =
            timeframe <= 1 ? 1 : timeframe <= 3 ? 2 : timeframe <= 5 ? 3 : timeframe <= 15 ? 7 : 15;
          const startBound =
            cvdData.sessionBounds[Math.max(0, cvdData.sessionBounds.length - targetSessions)];
          from = startBound ? Math.max(0, startBound.firstBarIndex - 2) : Math.max(0, total - 180);
          to = total + 4;
        }
        priceChart.priceScale('right').applyOptions({ autoScale: true });
        cvdChart.priceScale('right').applyOptions({ autoScale: true });
        syncingRangeRef.current = true;
        priceChart.timeScale().setVisibleLogicalRange({ from, to });
        cvdChart.timeScale().setVisibleLogicalRange({ from, to });
        syncingRangeRef.current = false;
      }
    } else if (cvdData.bars.length === prevBarsLenRef.current) {
      // Same bar count: safely update only the live tip bar (never passes an older timestamp to update()).
      const last = cvdData.bars[cvdData.bars.length - 1];
      if (last.chartTime >= lastPushedTimeRef.current) {
        priceSeries.update({
          time: last.chartTime as UTCTimestamp,
          open: last.open,
          high: last.high,
          low: last.low,
          close: last.close,
        });
        cvdSeries.update({
          time: last.chartTime as UTCTimestamp,
          open: last.cvdOpen,
          high: last.cvdHigh,
          low: last.cvdLow,
          close: last.cvdClose,
        });
        lastPushedTimeRef.current = last.chartTime;
      }
    } else {
      // New bar(s) appended: sync full setData so the just-closed bar is exact while keeping zoom/pan.
      const prevRange = priceChart.timeScale().getVisibleLogicalRange();
      priceSeries.setData(
        cvdData.bars.map((b) => ({
          time: b.chartTime as UTCTimestamp,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        })),
      );
      cvdSeries.setData(
        cvdData.bars.map((b) => ({
          time: b.chartTime as UTCTimestamp,
          open: b.cvdOpen,
          high: b.cvdHigh,
          low: b.cvdLow,
          close: b.cvdClose,
        })),
      );
      lastPushedTimeRef.current = cvdData.bars[cvdData.bars.length - 1].chartTime;
      if (prevRange) {
        syncingRangeRef.current = true;
        priceChart.timeScale().setVisibleLogicalRange(prevRange);
        cvdChart.timeScale().setVisibleLogicalRange(prevRange);
        syncingRangeRef.current = false;
      }
    }

    prevBarsLenRef.current = cvdData.bars.length;
    scheduleOverlayDraw();
  }, [mergedHistory, cvdData, timeframe, cvdUnit, cvdPolarity, scheduleOverlayDraw]);

  // Redraw overlay whenever visual toggles change or CVD visibility changes
  useEffect(() => {
    const priceEl = priceContainerRef.current;
    const cvdEl = cvdContainerRef.current;
    if (priceChartRef.current && priceEl) {
      priceChartRef.current.applyOptions({ width: priceEl.clientWidth, height: priceEl.clientHeight });
    }
    if (cvdChartRef.current && cvdEl && showCvd) {
      cvdChartRef.current.applyOptions({ width: cvdEl.clientWidth, height: cvdEl.clientHeight });
    }
    scheduleOverlayDraw();
  }, [
    showVp,
    showCompositeVp,
    showCompositeNodes,
    compositeProfile,
    unifiedConfluenceZones,
    showSessionLevels,
    showActiveNpocs,
    showMitigatedNpocs,
    showConfluence,
    showCvd,
    scheduleOverlayDraw,
  ]);

  const jumpToDays = (days: number) => {
    const priceChart = priceChartRef.current;
    const cvdChart = cvdChartRef.current;
    if (!priceChart || !cvdChart || cvdData.bars.length === 0) return;

    const total = cvdData.bars.length;
    const from =
      days >= 999
        ? -2
        : cvdData.sessionBounds[Math.max(0, cvdData.sessionBounds.length - days)]?.firstBarIndex ?? 0;

    priceChart.priceScale('right').applyOptions({ autoScale: true });
    cvdChart.priceScale('right').applyOptions({ autoScale: true });
    syncingRangeRef.current = true;
    priceChart.timeScale().setVisibleLogicalRange({ from, to: total + 4 });
    cvdChart.timeScale().setVisibleLogicalRange({ from, to: total + 4 });
    syncingRangeRef.current = false;
    scheduleOverlayDraw();
  };

  const resetAutoFit = () => {
    priceChartRef.current?.priceScale('right').applyOptions({ autoScale: true });
    cvdChartRef.current?.priceScale('right').applyOptions({ autoScale: true });
    scheduleOverlayDraw();
  };

  const handleSelectInstrument = async (rec: InstrumentRecord) => {
    setShowPicker(false);
    setLoading(true);
    setError(null);
    try {
      await onSwitchContract(rec);
      await fetchHistory(rec.exch_seg, rec.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to switch futures contract.');
      setLoading(false);
    }
  };

  const activeBar = hoveredBar ?? (cvdData.bars.length > 0 ? cvdData.bars[cvdData.bars.length - 1] : null);
  const activeSession = useMemo(() => {
    if (!mergedHistory || !activeBar) return null;
    return mergedHistory.sessions.find((s) => s.date === activeBar.sessionDate) ?? null;
  }, [mergedHistory, activeBar]);

  const activeNpocCount = mergedHistory?.nakedPocs.filter((p) => p.status === 'ACTIVE').length ?? 0;
  const isLiveConnected =
    liveSnapshot?.marketPhase === 'LIVE' && liveSnapshot.wsState === 'CONNECTED';

  return (
    <div className="flex flex-col gap-2.5 h-[calc(100vh-88px)] min-h-[600px]">
      {/* Compact TradingView-style top control bar */}
      <div className="bg-white border border-slate-200 rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowPicker((v) => !v)}
            title={
              mergedHistory?.instrument.symbol
                ? `Angel One feed: ${mergedHistory.instrument.symbol}`
                : activeInst?.symbol
                  ? `Angel One feed: ${activeInst.symbol}`
                  : 'Select continuous front-month futures'
            }
            className="px-2.5 py-1.5 text-xs font-mono font-semibold bg-slate-900 text-white rounded-md hover:bg-slate-800 cursor-pointer whitespace-nowrap"
          >
            {mergedHistory?.instrument.name
              ? `${mergedHistory.instrument.name.toUpperCase()}1!`
              : activeInst?.name
                ? `${activeInst.name.toUpperCase()}1!`
                : 'Select Futures'}
          </button>

          {mergedHistory && (
            <span className="text-[11px] font-mono tabular-nums text-slate-500 hidden sm:inline">
              {mergedHistory.instrument.symbol} · {mergedHistory.sessions.length}d · Lot {mergedHistory.instrument.lotsize} · {activeNpocCount} active nPOC
              {unifiedConfluenceZones.length > 0 && (
                <span className="text-amber-700 font-semibold ml-1.5">· {unifiedConfluenceZones.length} conf</span>
              )}
              {compositeProfile && (
                <span className="text-indigo-700 font-semibold ml-1.5">· cPOC {fmtPrice(compositeProfile.poc)}</span>
              )}
              {mergedHistory.summaryOnly ? (
                <span className="text-amber-700 font-sans font-medium ml-1.5">· Daily VP (1m sync pending)</span>
              ) : isLiveConnected ? (
                <span className="text-emerald-700 font-sans font-semibold ml-1.5">· Live</span>
              ) : null}
            </span>
          )}

          {/* Timeframe buttons */}
          <div className="flex items-center p-0.5 bg-slate-100 rounded-md" role="group" aria-label="Timeframe">
            {TIMEFRAMES.map((tf) => {
              const disabled = Boolean(mergedHistory?.summaryOnly);
              return (
                <button
                  key={tf}
                  type="button"
                  disabled={disabled}
                  title={
                    disabled
                      ? '1-minute intraday candles are not cached yet for this stock — they auto-download when Angel One responds.'
                      : `Switch to ${tf === 60 ? '1h' : `${tf}m`} bars`
                  }
                  onClick={() => setTimeframe(tf)}
                  className={`px-2 py-1 text-xs font-mono font-medium rounded whitespace-nowrap ${
                    disabled
                      ? 'text-slate-400 cursor-not-allowed opacity-60'
                      : timeframe === tf
                        ? 'bg-slate-900 text-white cursor-pointer'
                        : 'text-slate-600 hover:text-slate-900 cursor-pointer'
                  }`}
                >
                  {tf === 60 ? '1h' : `${tf}m`}
                </button>
              );
            })}
            {mergedHistory?.summaryOnly && (
              <span
                title="Showing 1D candles until Angel One returns 1-minute intraday history."
                className="ml-0.5 px-1.5 py-0.5 text-[10px] font-mono font-semibold bg-amber-100 text-amber-800 rounded whitespace-nowrap"
              >
                1D
              </span>
            )}
          </div>

          {/* Quick date jumps */}
          <div className="flex items-center p-0.5 bg-slate-100 rounded-md" role="group" aria-label="Zoom range">
            {QUICK_RANGES.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => jumpToDays(r.days)}
                className="px-2 py-1 text-xs font-mono text-slate-600 hover:text-slate-900 hover:bg-white rounded cursor-pointer whitespace-nowrap"
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>

        {/* Layer toggles */}
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { label: '30d VP', active: showVp, toggle: () => setShowVp((v) => !v), activeCls: 'bg-cyan-50 border-cyan-300 text-cyan-900' },
            { label: 'cVP', active: showCompositeVp, toggle: () => setShowCompositeVp((v) => !v), activeCls: 'bg-indigo-50 border-indigo-300 text-indigo-900' },
            { label: 'HVN/LVN', active: showCompositeNodes, toggle: () => setShowCompositeNodes((v) => !v), activeCls: 'bg-fuchsia-50 border-fuchsia-300 text-fuchsia-900' },
            { label: 'VAH/POC/VAL', active: showSessionLevels, toggle: () => setShowSessionLevels((v) => !v), activeCls: 'bg-slate-100 border-slate-300 text-slate-900' },
            { label: 'nPOCs', active: showActiveNpocs, toggle: () => setShowActiveNpocs((v) => !v), activeCls: 'bg-amber-50 border-amber-300 text-amber-900' },
            { label: 'Mitigated', active: showMitigatedNpocs, toggle: () => setShowMitigatedNpocs((v) => !v), activeCls: 'bg-slate-100 border-slate-300 text-slate-700' },
            { label: 'Conf', active: showConfluence, toggle: () => setShowConfluence((v) => !v), activeCls: 'bg-amber-50 border-amber-200 text-amber-800' },
            { label: 'CVD 1D', active: showCvd, toggle: () => setShowCvd((v) => !v), activeCls: 'bg-teal-50 border-teal-300 text-teal-900' },
          ].map((btn) => (
            <button
              key={btn.label}
              type="button"
              onClick={btn.toggle}
              className={`px-2 py-1 text-[11px] font-medium rounded border cursor-pointer whitespace-nowrap ${
                btn.active ? btn.activeCls : 'bg-white border-slate-200 text-slate-400 hover:text-slate-700'
              }`}
            >
              {btn.label}
            </button>
          ))}

          <button
            type="button"
            onClick={resetAutoFit}
            title="Auto-fit price axis"
            className="p-1.5 text-slate-600 hover:text-slate-900 border border-slate-200 rounded bg-white hover:bg-slate-50 cursor-pointer"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void fetchHistory(activeInst?.exch_seg, activeInst?.token)}
            disabled={loading}
            title="Reload 30-day chart history"
            className="p-1.5 text-slate-600 hover:text-slate-900 border border-slate-200 rounded bg-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Inline Contract Picker Drawer */}
      {showPicker && (
        <div className="bg-white border border-slate-200 rounded-lg p-3">
          <InstrumentSearch
            selected={activeInst ?? null}
            onSelect={(rec) => {
              void handleSelectInstrument(rec);
            }}
          />
        </div>
      )}

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-3.5 py-2 text-xs text-red-800">
          {error}
        </div>
      )}

      {/* Main Chart Card */}
      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 min-h-[420px] bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col relative">
        {loading && !mergedHistory && (
          <div className="absolute inset-0 z-20 bg-white/90 flex flex-col items-center justify-center gap-2 text-xs text-slate-600">
            <Loader2 className="w-5 h-5 animate-spin text-slate-500" />
            <span>Loading 30-day Volume Profile &amp; CVD history...</span>
          </div>
        )}

        {/* Price Chart + Synchronized 30-day VP Overlay */}
        <div ref={priceWrapRef} className={`relative w-full min-h-0 ${showCvd ? 'flex-[3]' : 'flex-1'}`}>
          <div ref={priceContainerRef} className="w-full h-full" />
          <canvas
            ref={overlayCanvasRef}
            className="absolute inset-0 pointer-events-none z-10"
          />

          {/* Floating TradingView-style OHLC + Session VP HUD */}
          {activeBar && (
            <div className="pointer-events-none absolute top-2 left-2.5 z-20 flex flex-col gap-0.5 bg-white/85 backdrop-blur-sm border border-slate-200/80 rounded px-2.5 py-1.5 text-[11px] font-mono tabular-nums shadow-sm max-w-[calc(100%-104px)]">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-semibold text-slate-900">
                  {activeBar.sessionDate} {activeBar.timeIst}
                </span>
                <span className={activeBar.close >= activeBar.open ? 'text-teal-700 font-semibold' : 'text-rose-700 font-semibold'}>
                  O {fmtPrice(activeBar.open)} · H {fmtPrice(activeBar.high)} · L {fmtPrice(activeBar.low)} · C {fmtPrice(activeBar.close)}
                </span>
                <span className="text-slate-600">
                  Vol {fmtVol(cvdUnit === 'shares' ? activeBar.volumeDisplay : activeBar.volumeLots)}
                  {cvdUnit === 'lots' ? ' lots' : ''}
                </span>
              </div>
              {activeSession && (
                <div className="flex flex-wrap items-center gap-x-2.5 text-[10.5px]">
                  <span className="text-red-700 font-medium">VAH {fmtPrice(activeSession.summary.vah)}</span>
                  <span className="text-amber-700 font-semibold">POC {fmtPrice(activeSession.summary.poc)}</span>
                  <span className="text-emerald-700 font-medium">VAL {fmtPrice(activeSession.summary.val)}</span>
                  <span className="text-slate-500">
                    {activeSession.bars.length}×1m · {fmtVol(activeSession.summary.totalVolume)} lots
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Synchronized CVD 1D Sub-Pane */}
        <div
          className={`border-t border-slate-200 flex flex-col relative ${
            showCvd ? 'flex-[1.05] min-h-[145px]' : 'hidden'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1 bg-slate-50/80 border-b border-slate-100 text-[11px] font-mono tabular-nums z-10">
            <div className="flex flex-wrap items-center gap-x-2">
              <span className="font-sans font-semibold text-slate-800">
                CVD 1D (1m→{timeframe === 60 ? '1h' : `${timeframe}m`})
              </span>
              {activeBar && (
                <span className={activeBar.cvdClose >= activeBar.cvdOpen ? 'text-teal-700 font-semibold' : 'text-rose-700 font-semibold'}>
                  O {formatCvdValue(activeBar.cvdOpen)} · H {formatCvdValue(activeBar.cvdHigh)} · L {formatCvdValue(activeBar.cvdLow)} · C {formatCvdValue(activeBar.cvdClose)}
                  <span className="text-slate-500 font-normal ml-1.5">
                    (Δ {activeBar.cvdDelta >= 0 ? '+' : ''}
                    {formatCvdValue(activeBar.cvdDelta)})
                  </span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 font-sans">
              <div className="flex items-center p-0.5 bg-slate-200/70 rounded">
                <button
                  type="button"
                  onClick={() => setCvdUnit('shares')}
                  className={`px-1.5 py-0.5 text-[10.5px] font-medium rounded cursor-pointer ${
                    cvdUnit === 'shares' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                  }`}
                >
                  Shares
                </button>
                <button
                  type="button"
                  onClick={() => setCvdUnit('lots')}
                  className={`px-1.5 py-0.5 text-[10.5px] font-medium rounded cursor-pointer ${
                    cvdUnit === 'lots' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                  }`}
                >
                  Lots
                </button>
              </div>
              <div className="flex items-center p-0.5 bg-slate-200/70 rounded" title="1-minute bar polarity rule">
                <button
                  type="button"
                  onClick={() => setCvdPolarity('close_prev')}
                  className={`px-1.5 py-0.5 text-[10.5px] font-medium rounded cursor-pointer ${
                    cvdPolarity === 'close_prev' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                  }`}
                >
                  C/PrevC
                </button>
                <button
                  type="button"
                  onClick={() => setCvdPolarity('open_close')}
                  className={`px-1.5 py-0.5 text-[10.5px] font-medium rounded cursor-pointer ${
                    cvdPolarity === 'open_close' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                  }`}
                >
                  C/O
                </button>
              </div>
            </div>
          </div>

          <div ref={cvdContainerRef} className="w-full flex-1 min-h-0" />
        </div>
        </div>
      </div>
    </div>
  );
}
