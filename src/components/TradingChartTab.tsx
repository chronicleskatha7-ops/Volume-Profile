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
import { SignalScorecardPanel } from './SignalScorecardPanel.tsx';
import {
  DEFAULT_ABSORPTION_CONFIG,
  detectAbsorptionExhaustion,
  type AbsorptionConfig,
  type AbsorptionSignal,
} from '../lib/absorptionEngine.ts';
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
  const [showSessionLevels, setShowSessionLevels] = useState(true);
  const [showActiveNpocs, setShowActiveNpocs] = useState(true);
  const [showMitigatedNpocs, setShowMitigatedNpocs] = useState(false);
  const [showConfluence, setShowConfluence] = useState(true);
  const [showCvd, setShowCvd] = useState(true);
  const [showSignals, setShowSignals] = useState(true);
  const [showScorecard, setShowScorecard] = useState(true);
  const [absConfig, setAbsConfig] = useState<AbsorptionConfig>(DEFAULT_ABSORPTION_CONFIG);
  const [selectedSignalId, setSelectedSignalId] = useState<string | null>(null);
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

  const absResult = useMemo(() => {
    if (!mergedHistory || mergedHistory.summaryOnly || cvdData.bars.length === 0) {
      return detectAbsorptionExhaustion({
        sessions: [],
        cvdBars: [],
        timeframe,
        tickSize: 0.05,
        config: absConfig,
      });
    }
    return detectAbsorptionExhaustion({
      sessions: mergedHistory.sessions,
      cvdBars: cvdData.bars,
      timeframe,
      tickSize: mergedHistory.instrument.tickSize,
      config: absConfig,
    });
  }, [mergedHistory, cvdData.bars, timeframe, absConfig]);

  const overlayStateRef = useRef({
    mergedHistory,
    cvdData,
    absResult,
    absConfig,
    showVp,
    showSessionLevels,
    showActiveNpocs,
    showMitigatedNpocs,
    showConfluence,
    showSignals,
    selectedSignalId,
  });
  overlayStateRef.current = {
    mergedHistory,
    cvdData,
    absResult,
    absConfig,
    showVp,
    showSessionLevels,
    showActiveNpocs,
    showMitigatedNpocs,
    showConfluence,
    showSignals,
    selectedSignalId,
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
      absResult: ar,
      absConfig: ac,
      showVp: vpOn,
      showSessionLevels: lvlOn,
      showActiveNpocs: actOn,
      showMitigatedNpocs: mitOn,
      showConfluence: confOn,
      showSignals: sigOn,
      selectedSignalId: selSigId,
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

    // 1. Subtle Confluence Zones horizontal bands
    if (confOn && mh.confluenceZones.length > 0) {
      ctx.fillStyle = 'rgba(245, 158, 11, 0.11)';
      for (const z of mh.confluenceZones) {
        const yTop = series.priceToCoordinate(z.high);
        const yBot = series.priceToCoordinate(z.low);
        if (yTop === null || yBot === null) continue;
        const top = Math.min(yTop, yBot) - 1.5;
        const h = Math.max(3, Math.abs(yBot - yTop) + 3);
        ctx.fillRect(0, top, plotRight, h);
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

    // 4. Absorption / Exhaustion confluence markers + selected risk/reward box
    const selSig = selSigId ? ar.signals.find((s) => s.id === selSigId) ?? null : null;
    if (selSig) {
      const xSetup = timeScale.timeToCoordinate(selSig.setupChartTime as UTCTimestamp);
      const xEntry =
        selSig.triggerChartTime !== null
          ? timeScale.timeToCoordinate(selSig.triggerChartTime as UTCTimestamp)
          : xSetup;
      const exitBarIdx = selSig.outcome?.exitBarIndex ?? selSig.immOutcome?.exitBarIndex ?? null;
      const exitBar = exitBarIdx !== null ? cd.bars[exitBarIdx] : null;
      const xExitRaw = exitBar
        ? timeScale.timeToCoordinate(exitBar.chartTime as UTCTimestamp)
        : null;
      const xStart = Math.max(0, xEntry ?? xSetup ?? 0);
      const xEnd = Math.min(plotRight, xExitRaw !== null ? Math.max(xStart + 24, xExitRaw) : Math.min(plotRight, xStart + 90));

      const entryP = selSig.entryPrice ?? selSig.immEntryPrice;
      const stopP = selSig.stopPrice ?? selSig.immStopPrice;
      const exitP = selSig.outcome?.exitPrice ?? selSig.immOutcome?.exitPrice ?? null;
      const tgtP = ac.exitMode === 'fixed_r' ? (selSig.targetPrice ?? selSig.immTargetPrice) : exitP;
      const trailPath =
        ac.exitMode !== 'fixed_r'
          ? (selSig.outcome?.trailPath ?? selSig.immOutcome?.trailPath ?? [])
          : [];
      const yEntry = series.priceToCoordinate(entryP);
      const yStop = series.priceToCoordinate(stopP);
      const yTgt = tgtP !== null ? series.priceToCoordinate(tgtP) : null;

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotRight, plotBottom);
      ctx.clip();

      const isProfitExit =
        exitP !== null &&
        ((selSig.direction === 'BULL' && exitP > entryP) ||
          (selSig.direction === 'BEAR' && exitP < entryP));

      if (yEntry !== null && yTgt !== null && xEnd > xStart && (ac.exitMode === 'fixed_r' || isProfitExit)) {
        ctx.fillStyle = 'rgba(16, 185, 129, 0.13)';
        ctx.fillRect(xStart, Math.min(yEntry, yTgt), xEnd - xStart, Math.max(1, Math.abs(yTgt - yEntry)));
      }
      if (yEntry !== null && yStop !== null && xEnd > xStart) {
        ctx.fillStyle = 'rgba(225, 29, 72, 0.11)';
        ctx.fillRect(xStart, Math.min(yEntry, yStop), xEnd - xStart, Math.max(1, Math.abs(yStop - yEntry)));
      }

      const drawPlanLine = (y: number | null, color: string, dash: number[]) => {
        if (y === null || y < -2 || y > plotBottom + 2) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.setLineDash(dash);
        ctx.beginPath();
        ctx.moveTo(xStart, y);
        ctx.lineTo(xEnd, y);
        ctx.stroke();
        ctx.setLineDash([]);
      };
      drawPlanLine(yEntry, '#0f172a', [4, 3]);
      drawPlanLine(yStop, 'rgba(225, 29, 72, 0.55)', [3, 3]);
      if (ac.exitMode === 'fixed_r') {
        drawPlanLine(yTgt, '#059669', [3, 3]);
      }

      // Draw stepped Trailing Stop-Loss staircase!
      if (trailPath.length > 0) {
        ctx.strokeStyle = '#d97706';
        ctx.lineWidth = 2;
        ctx.beginPath();
        let lastX = xStart;
        let lastY = series.priceToCoordinate(trailPath[0].stopPrice);
        if (lastY !== null) {
          ctx.moveTo(lastX, lastY);
        }
        for (let i = 1; i < trailPath.length; i++) {
          const px = timeScale.timeToCoordinate(trailPath[i].chartTime as UTCTimestamp);
          const py = series.priceToCoordinate(trailPath[i].stopPrice);
          if (px === null || py === null) continue;
          if (lastY !== null) {
            ctx.lineTo(px, lastY); // horizontal hold
          }
          ctx.lineTo(px, py); // vertical ratchet step
          lastX = px;
          lastY = py;
        }
        if (lastY !== null && xEnd > lastX) {
          ctx.lineTo(xEnd, lastY);
        }
        ctx.stroke();
      }

      // Actual exit marker dot for trailing/EOD exit
      if (exitP !== null && exitBar !== null) {
        const exX = timeScale.timeToCoordinate(exitBar.chartTime as UTCTimestamp);
        const exY = series.priceToCoordinate(exitP);
        if (exX !== null && exY !== null) {
          ctx.beginPath();
          ctx.arc(exX, exY, 4.2, 0, Math.PI * 2);
          ctx.fillStyle = isProfitExit ? '#059669' : '#e11d48';
          ctx.fill();
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
      }

      ctx.restore();
    }

    if (sigOn && ar.signals.length > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotRight, plotBottom);
      ctx.clip();
      ctx.font = '700 9.5px "IBM Plex Mono", monospace';
      ctx.textAlign = 'center';

      for (const sig of ar.signals) {
        const isSelected = sig.id === selSigId;
        if (sig.status !== 'CONFIRMED' && !isSelected) continue;

        const x = timeScale.timeToCoordinate(sig.setupChartTime as UTCTimestamp);
        if (x === null || x < -24 || x > plotRight + 24) continue;
        const anchorPrice = sig.direction === 'BULL' ? sig.setupLow : sig.setupHigh;
        const yRaw = series.priceToCoordinate(anchorPrice);
        if (yRaw === null) continue;

        const arrow = sig.direction === 'BULL' ? '▲' : '▼';
        const base = sig.kind === 'BOTH' ? 'AE' : sig.kind === 'ABS' ? 'A' : 'E';
        const label = `${base}${arrow}`;
        const pillW = sig.kind === 'BOTH' ? 28 : 22;
        const pillH = 14;
        const py =
          sig.direction === 'BULL'
            ? Math.min(plotBottom - pillH - 2, yRaw + 8)
            : Math.max(2, yRaw - pillH - 8);

        ctx.fillStyle =
          sig.direction === 'BULL'
            ? isSelected ? '#0f766e' : 'rgba(15, 118, 110, 0.90)'
            : isSelected ? '#be123c' : 'rgba(190, 18, 60, 0.90)';
        ctx.beginPath();
        ctx.roundRect(x - pillW / 2, py, pillW, pillH, 3);
        ctx.fill();

        if (isSelected) {
          ctx.strokeStyle = '#0f172a';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        } else if (sig.lowConfidence) {
          ctx.strokeStyle = '#f59e0b';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 1.5]);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        ctx.fillStyle = '#ffffff';
        ctx.fillText(label, x, py + 10.5);

        // Draw crisp Gate 4 trigger dot on the confirmation bar
        if (sig.status === 'CONFIRMED' && sig.triggerChartTime !== null && sig.entryPrice !== null) {
          const tx = timeScale.timeToCoordinate(sig.triggerChartTime as UTCTimestamp);
          const ty = series.priceToCoordinate(sig.entryPrice);
          if (tx !== null && ty !== null) {
            ctx.beginPath();
            ctx.arc(tx, ty, isSelected ? 4 : 2.8, 0, Math.PI * 2);
            ctx.fillStyle = sig.direction === 'BULL' ? '#10b981' : '#f43f5e';
            ctx.fill();
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1;
            ctx.stroke();
          }
        }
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

    // Right-axis badges for selected signal Entry / Stop / Target
    if (selSig && rightScaleWidth > 20) {
      ctx.save();
      ctx.font = '600 9.5px "IBM Plex Mono", monospace';
      ctx.textAlign = 'center';
      const entryP = selSig.entryPrice ?? selSig.immEntryPrice;
      const stopP = selSig.stopPrice ?? selSig.immStopPrice;
      const exitOrTgt =
        ac.exitMode === 'fixed_r'
          ? (selSig.targetPrice ?? selSig.immTargetPrice)
          : (selSig.outcome?.exitPrice ?? selSig.immOutcome?.exitPrice ?? selSig.targetPrice ?? selSig.immTargetPrice);
      const isProfitExit =
        (selSig.direction === 'BULL' && exitOrTgt > entryP) ||
        (selSig.direction === 'BEAR' && exitOrTgt < entryP);
      const tags = [
        { p: exitOrTgt, bg: ac.exitMode === 'fixed_r' || isProfitExit ? '#059669' : '#d97706' },
        { p: entryP, bg: '#0f172a' },
        { p: stopP, bg: '#e11d48' },
      ];
      for (const t of tags) {
        const y = series.priceToCoordinate(t.p);
        if (y === null || y < 8 || y > plotBottom - 8) continue;
        const bw = Math.min(rightScaleWidth - 4, 72);
        const bx = plotRight + 2;
        ctx.fillStyle = t.bg;
        ctx.beginPath();
        ctx.roundRect(bx, y - 7.5, bw, 15, 3);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillText(fmtPrice(t.p), bx + bw / 2, y + 3.2);
      }
      ctx.restore();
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
    showSessionLevels,
    showActiveNpocs,
    showMitigatedNpocs,
    showConfluence,
    showCvd,
    showSignals,
    showScorecard,
    selectedSignalId,
    absResult,
    scheduleOverlayDraw,
  ]);

  const handleSelectSignal = (sig: AbsorptionSignal) => {
    setSelectedSignalId(sig.id);
    setShowSignals(true);
    const priceChart = priceChartRef.current;
    const cvdChart = cvdChartRef.current;
    if (!priceChart || !cvdChart || cvdData.bars.length === 0) return;

    const center = sig.setupBarIndex;
    const from = Math.max(0, center - 18);
    const to = Math.min(cvdData.bars.length + 4, center + 28);
    priceChart.priceScale('right').applyOptions({ autoScale: true });
    cvdChart.priceScale('right').applyOptions({ autoScale: true });
    syncingRangeRef.current = true;
    priceChart.timeScale().setVisibleLogicalRange({ from, to });
    if (showCvdRef.current) {
      cvdChart.timeScale().setVisibleLogicalRange({ from, to });
    }
    syncingRangeRef.current = false;
    scheduleOverlayDraw();
  };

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
            { label: 'VAH/POC/VAL', active: showSessionLevels, toggle: () => setShowSessionLevels((v) => !v), activeCls: 'bg-slate-100 border-slate-300 text-slate-900' },
            { label: 'nPOCs', active: showActiveNpocs, toggle: () => setShowActiveNpocs((v) => !v), activeCls: 'bg-amber-50 border-amber-300 text-amber-900' },
            { label: 'Mitigated', active: showMitigatedNpocs, toggle: () => setShowMitigatedNpocs((v) => !v), activeCls: 'bg-slate-100 border-slate-300 text-slate-700' },
            { label: 'Conf', active: showConfluence, toggle: () => setShowConfluence((v) => !v), activeCls: 'bg-amber-50 border-amber-200 text-amber-800' },
            { label: 'CVD 1D', active: showCvd, toggle: () => setShowCvd((v) => !v), activeCls: 'bg-teal-50 border-teal-300 text-teal-900' },
            { label: 'ABS/EXH', active: showSignals, toggle: () => setShowSignals((v) => !v), activeCls: 'bg-rose-50 border-rose-300 text-rose-900' },
            {
              label: `Scorecard · ${absResult.scorecard.confirmedCount}`,
              active: showScorecard,
              toggle: () => setShowScorecard((v) => !v),
              activeCls: 'bg-slate-900 border-slate-900 text-white',
            },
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

      {/* Main Chart Card + Collapsible 4-Gate Scorecard Panel */}
      <div className="flex-1 min-h-0 flex flex-col lg:flex-row gap-2.5">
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

        {showScorecard && mergedHistory && (
          <SignalScorecardPanel
            symbol={mergedHistory.instrument.symbol}
            sessionsCount={mergedHistory.sessions.length}
            timeframe={timeframe}
            signals={absResult.signals}
            scorecard={absResult.scorecard}
            selectedSignalId={selectedSignalId}
            config={absConfig}
            onConfigChange={setAbsConfig}
            onSelectSignal={handleSelectSignal}
            onClose={() => setShowScorecard(false)}
          />
        )}
      </div>
    </div>
  );
}
