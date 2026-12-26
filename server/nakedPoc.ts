import type { CandleBar } from './angelClient.ts';
import { computeVolumeProfile, type VolumeProfileConfig } from './volumeProfile.ts';

export interface FirstTouchEvent {
  date: string;
  timeIst: string;
  epochMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  isPreviousDayPocOnTouch: boolean;
  pinBarEvaluationStatus: 'PENDING_STRATEGY_RULES';
}

export interface GapThroughEvent {
  date: string;
  prevSessionClose: number;
  gapOpen: number;
  direction: 'GAP_ABOVE' | 'GAP_BELOW';
}

export interface NakedPocEntry {
  id: string;
  originDate: string;
  poc: number;
  pocLow: number;
  pocHigh: number;
  vah: number;
  val: number;
  profileLow: number;
  profileHigh: number;
  sessionVolume: number;
  sessionBars: number;
  status: 'ACTIVE' | 'MITIGATED';
  isPreviousDayPoc: boolean;
  sessionsAge: number; // Number of completed sessions since origin (0 = latest completed)
  sessionsSurvived: number;
  distanceFromClose: number;
  distancePct: number;
  mitigatedDate: string | null;
  mitigatedTimeIst: string | null;
  firstTouchEvent: FirstTouchEvent | null;
  gapThroughEvents: GapThroughEvent[];
}

export interface ConfluenceMember {
  id: string;
  originDate: string;
  type: 'NPOC' | 'PD_VAH' | 'PD_VAL';
  price: number;
  label: string;
}

export interface ConfluenceZone {
  id: string;
  low: number;
  high: number;
  center: number;
  widthPct: number;
  memberCount: number;
  members: ConfluenceMember[];
}

export interface SessionProfileRow {
  date: string;
  barCount: number;
  firstBarIst: string;
  lastBarIst: string;
  profileLow: number;
  profileHigh: number;
  vah: number;
  poc: number;
  val: number;
  totalVolume: number;
  vaActualPct: number;
  binCount: number;
  pocStatus: 'ACTIVE' | 'MITIGATED' | 'CURRENT_SESSION';
}

export interface NakedPocScanResult {
  lookbackRequested: number;
  sessionsAnalyzed: number;
  priorSessionsCount: number;
  latestSessionDate: string;
  latestSessionClose: number;
  latestSessionHigh: number;
  latestSessionLow: number;
  latestSessionBars: CandleBar[];
  previousDayDate: string | null;
  previousDayVah: number | null;
  previousDayPoc: number | null;
  previousDayVal: number | null;
  confluenceTolerancePct: number;
  activeNakedPocs: NakedPocEntry[];
  mitigatedPocs: NakedPocEntry[];
  allPocs: NakedPocEntry[];
  confluenceZones: ConfluenceZone[];
  sessions: SessionProfileRow[];
  latestProfileBins: ReturnType<typeof computeVolumeProfile>['bins'];
  latestProfileSummary: ReturnType<typeof computeVolumeProfile>['summary'];
}

function roundTo(val: number, decimals = 2): number {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

/**
 * Evaluates contract-specific futures Naked POCs across completed sessions using:
 * - Strict wick-based mitigation: bar.low <= nPOC && nPOC <= bar.high
 * - Strict gap-through rule: opening gaps past nPOC DO NOT mitigate
 * - Yesterday's POC registered as active at 09:15; firstTouchEvent saved independently
 *   so Pin Bar strategy evaluation runs independently from mitigation retirement
 * - Non-destructive confluence zones (never merges or deletes individual nPOC levels)
 */
export function computeNakedPocs(params: {
  symbol: string;
  allSessions: Array<{ date: string; bars: CandleBar[] }>;
  vpConfig: VolumeProfileConfig;
  lookbackSessions: number;
  confluenceTolerancePct: number;
}): NakedPocScanResult {
  const { symbol, vpConfig, lookbackSessions, confluenceTolerancePct } = params;
  const nonEmpty = params.allSessions
    .filter((s) => s.bars.length > 0)
    .sort((a, b) => a.date.localeCompare(b.date));

  if (nonEmpty.length === 0) {
    throw new Error('No trading sessions returned by Angel One for this contract.');
  }

  // Keep latest evaluation session + up to `lookbackSessions` prior completed sessions
  const sliceCount = Math.max(1, Math.min(lookbackSessions + 1, nonEmpty.length));
  const windowSessions = nonEmpty.slice(nonEmpty.length - sliceCount);

  const profiles = windowSessions.map((session) => ({
    session,
    result: computeVolumeProfile(session.bars, vpConfig),
  }));

  const latestIdx = profiles.length - 1;
  const latestItem = profiles[latestIdx];
  const latestBars = latestItem.session.bars;
  const latestClose = latestBars[latestBars.length - 1].close;
  const latestHigh = latestItem.result.summary.profileHigh;
  const latestLow = latestItem.result.summary.profileLow;

  const prevDayItem = latestIdx >= 1 ? profiles[latestIdx - 1] : null;
  const allPocs: NakedPocEntry[] = [];

  // Register every prior completed session's POC (strictly separate per originDate)
  for (let i = 0; i < latestIdx; i++) {
    const origin = profiles[i];
    const originSummary = origin.result.summary;
    const nPocPrice = originSummary.poc;
    const isPreviousDayPoc = i === latestIdx - 1;

    let status: 'ACTIVE' | 'MITIGATED' = 'ACTIVE';
    let mitigatedDate: string | null = null;
    let mitigatedTimeIst: string | null = null;
    let firstTouchEvent: FirstTouchEvent | null = null;
    const gapThroughEvents: GapThroughEvent[] = [];
    let sessionsSurvived = 0;

    let prevSessionClose = origin.session.bars[origin.session.bars.length - 1].close;

    // Walk every subsequent session chronologically (including latest session)
    for (let j = i + 1; j <= latestIdx; j++) {
      const next = profiles[j];
      const bars = next.session.bars;
      const openPrice = bars[0].open;

      // Record gap-through events strictly for audit (DOES NOT mitigate!)
      if (status === 'ACTIVE') {
        if (prevSessionClose < nPocPrice && openPrice > nPocPrice) {
          gapThroughEvents.push({
            date: next.session.date,
            prevSessionClose,
            gapOpen: openPrice,
            direction: 'GAP_ABOVE',
          });
        } else if (prevSessionClose > nPocPrice && openPrice < nPocPrice) {
          gapThroughEvents.push({
            date: next.session.date,
            prevSessionClose,
            gapOpen: openPrice,
            direction: 'GAP_BELOW',
          });
        }
      }

      let touchedThisSession = false;
      if (status === 'ACTIVE') {
        for (let b = 0; b < bars.length; b++) {
          const bar = bars[b];
          // Strict wick-based touch: Low <= nPOC <= High (no close confirm, no buffer)
          if (bar.low <= nPocPrice && nPocPrice <= bar.high) {
            firstTouchEvent = {
              date: next.session.date,
              timeIst: bar.timeIst,
              epochMs: bar.epochMs,
              open: bar.open,
              high: bar.high,
              low: bar.low,
              close: bar.close,
              volume: bar.volume,
              isPreviousDayPocOnTouch: j === i + 1,
              pinBarEvaluationStatus: 'PENDING_STRATEGY_RULES',
            };
            status = 'MITIGATED';
            mitigatedDate = next.session.date;
            mitigatedTimeIst = bar.timeIst;
            touchedThisSession = true;
            break;
          }
        }
      }

      if (!touchedThisSession && status === 'ACTIVE') {
        sessionsSurvived++;
      }

      prevSessionClose = bars[bars.length - 1].close;
    }

    const distanceFromClose = nPocPrice - latestClose;
    const distancePct = latestClose > 0 ? (distanceFromClose / latestClose) * 100 : 0;

    allPocs.push({
      id: `${symbol}:${origin.session.date}`,
      originDate: origin.session.date,
      poc: nPocPrice,
      pocLow: originSummary.pocLow,
      pocHigh: originSummary.pocHigh,
      vah: originSummary.vah,
      val: originSummary.val,
      profileLow: originSummary.profileLow,
      profileHigh: originSummary.profileHigh,
      sessionVolume: originSummary.totalVolume,
      sessionBars: origin.session.bars.length,
      status,
      isPreviousDayPoc,
      sessionsAge: latestIdx - i,
      sessionsSurvived,
      distanceFromClose: roundTo(distanceFromClose, 2),
      distancePct: roundTo(distancePct, 2),
      mitigatedDate,
      mitigatedTimeIst,
      firstTouchEvent,
      gapThroughEvents,
    });
  }

  // Sort active nPOCs closest-to-highest price for clean scanning
  const activeNakedPocs = allPocs
    .filter((p) => p.status === 'ACTIVE')
    .sort((a, b) => b.poc - a.poc);

  const mitigatedPocs = allPocs
    .filter((p) => p.status === 'MITIGATED')
    .sort((a, b) => (b.mitigatedDate || '').localeCompare(a.mitigatedDate || ''));

  // Build non-destructive Confluence Zones (Active nPOCs + Previous Day VAH / VAL)
  const candidates: ConfluenceMember[] = activeNakedPocs.map((p) => ({
    id: p.id,
    originDate: p.originDate,
    type: 'NPOC',
    price: p.poc,
    label: p.isPreviousDayPoc ? `PD-POC (${p.originDate})` : `nPOC (${p.originDate})`,
  }));

  if (prevDayItem) {
    candidates.push({
      id: `${symbol}:${prevDayItem.session.date}:VAH`,
      originDate: prevDayItem.session.date,
      type: 'PD_VAH',
      price: prevDayItem.result.summary.vah,
      label: `PD-VAH (${prevDayItem.session.date})`,
    });
    candidates.push({
      id: `${symbol}:${prevDayItem.session.date}:VAL`,
      originDate: prevDayItem.session.date,
      type: 'PD_VAL',
      price: prevDayItem.result.summary.val,
      label: `PD-VAL (${prevDayItem.session.date})`,
    });
  }

  candidates.sort((a, b) => a.price - b.price);

  const confluenceZones: ConfluenceZone[] = [];
  const tol = Math.max(0.01, Math.min(2, confluenceTolerancePct));
  let group: ConfluenceMember[] = [];

  const flushGroup = () => {
    if (group.length >= 2) {
      const low = group[0].price;
      const high = group[group.length - 1].price;
      const center = roundTo((low + high) / 2, 2);
      const widthPct = low > 0 ? roundTo(((high - low) / low) * 100, 3) : 0;
      confluenceZones.push({
        id: `zone:${low.toFixed(2)}:${high.toFixed(2)}:${group.length}`,
        low,
        high,
        center,
        widthPct,
        memberCount: group.length,
        members: [...group].sort((a, b) => b.price - a.price),
      });
    }
    group = [];
  };

  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    if (group.length === 0) {
      group.push(item);
      continue;
    }
    const anchor = group[group.length - 1].price;
    const pctDiff = anchor > 0 ? ((item.price - anchor) / anchor) * 100 : 0;
    if (pctDiff <= tol) {
      group.push(item);
    } else {
      flushGroup();
      group.push(item);
    }
  }
  flushGroup();
  confluenceZones.sort((a, b) => b.center - a.center);

  // Build chronological session rows (newest first)
  const pocByDate = new Map(allPocs.map((p) => [p.originDate, p]));
  const sessions: SessionProfileRow[] = profiles
    .map((item, idx) => {
      const s = item.result.summary;
      const pocEntry = pocByDate.get(item.session.date);
      return {
        date: item.session.date,
        barCount: item.session.bars.length,
        firstBarIst: item.session.bars[0].timeIst,
        lastBarIst: item.session.bars[item.session.bars.length - 1].timeIst,
        profileLow: s.profileLow,
        profileHigh: s.profileHigh,
        vah: s.vah,
        poc: s.poc,
        val: s.val,
        totalVolume: s.totalVolume,
        vaActualPct: s.vaActualPct,
        binCount: s.binCount,
        pocStatus:
          idx === latestIdx
            ? ('CURRENT_SESSION' as const)
            : pocEntry?.status === 'MITIGATED'
              ? ('MITIGATED' as const)
              : ('ACTIVE' as const),
      };
    })
    .reverse();

  return {
    lookbackRequested: lookbackSessions,
    sessionsAnalyzed: profiles.length,
    priorSessionsCount: latestIdx,
    latestSessionDate: latestItem.session.date,
    latestSessionClose: latestClose,
    latestSessionHigh: latestHigh,
    latestSessionLow: latestLow,
    latestSessionBars: latestBars,
    previousDayDate: prevDayItem ? prevDayItem.session.date : null,
    previousDayVah: prevDayItem ? prevDayItem.result.summary.vah : null,
    previousDayPoc: prevDayItem ? prevDayItem.result.summary.poc : null,
    previousDayVal: prevDayItem ? prevDayItem.result.summary.val : null,
    confluenceTolerancePct: tol,
    activeNakedPocs,
    mitigatedPocs,
    allPocs: allPocs.sort((a, b) => b.originDate.localeCompare(a.originDate)),
    confluenceZones,
    sessions,
    latestProfileBins: latestItem.result.bins,
    latestProfileSummary: latestItem.result.summary,
  };
}
