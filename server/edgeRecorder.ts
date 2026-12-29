import fs from 'node:fs';
import path from 'node:path';
import type { OptionEdgeSnapshot } from './optionEdgeEngine.ts';

const HISTORY_DIR = path.resolve(process.cwd(), 'data', 'store', 'edge-history');
const SIGNALS_FILE = path.join(HISTORY_DIR, 'signals.jsonl');
const SNAPSHOT_INTERVAL_MS = 60_000;
const RETENTION_DAYS = 60;

export interface CompactEdgeSnapshot {
  ts: string;
  istDay: string;
  istTime: string;
  marketPhase: string;
  timeRegime: string;
  action: OptionEdgeSnapshot['action'];
  bullScore: number;
  bearScore: number;
  spot: number | null;
  fut: number | null;
  basisPts: number | null;
  basisChgPts: number | null;
  futOi: number | null;
  futOiChgPct: number | null;
  positioning: string;
  expiry: string | null;
  atmStrike: number | null;
  atmStraddleRs: number | null;
  atmIv: number | null;
  ivTrend: string;
  pcrOi: number | null;
  writerTrap: string;
  sessionCvd: number | null;
  orb15: [number | null, number | null];
  orb30: [number | null, number | null];
  depthPct: number | null;
  tickQuotePct: number;
  atr5m: number | null;
  compRatio: number | null;
  pdLevels: [number | null, number | null, number | null]; // VAL, POC, VAH
  planSymbol: string | null;
  chain: Array<{
    k: number;
    ceLtp?: number;
    ceOi?: number;
    ceIv?: number | null;
    ceD?: number | null;
    ceT?: number | null;
    peLtp?: number;
    peOi?: number;
    peIv?: number | null;
    peD?: number | null;
    peT?: number | null;
  }>;
}

export interface RecordedSignal {
  id: string;
  istDay: string;
  entryTimeIst: string;
  action: 'BUY_CE' | 'BUY_PE';
  contractSymbol: string;
  strikeChoice: 'ATM' | 'ITM1';
  expiry: string;
  lotsize: number;
  futEntry: number;
  futSl: number;
  activeFutSl: number;
  futT1: number;
  futT2: number;
  optEntry: number;
  optSl: number;
  optT1: number;
  optT2: number;
  rr1: number;
  bullScore: number;
  bearScore: number;
  hitT1: boolean;
  status: 'OPEN' | 'CLOSED';
  exitTimeIst: string | null;
  exitReason: string | null;
  futExit: number | null;
  optExit: number | null;
  ptsPerFut: number | null; // 50% at T1 + 50% at final exit
  pnlPerLotRs: number | null; // estimated option ₹/lot using actual exit/trigger
  whyBuy: string[];
}

export interface EdgeHistorySummary {
  todayIst: string;
  recordingActive: boolean;
  recordedDays: Array<{ date: string; snapshotCount: number; sizeKb: number }>;
  totalSnapshotsToday: number;
  todaySignals: RecordedSignal[];
  recentSignals: RecordedSignal[];
  todayStats: {
    tradesTaken: number;
    openCount: number;
    wins: number;
    losses: number;
    realizedPts: number;
    realizedPnlPerLotRs: number;
  };
}

function roundTo(val: number, decimals = 2): number {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

function minuteOfDayFromIst(istTime: string): number {
  const [h, m] = istTime.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 60 + m;
}

class EdgeRecorder {
  private lastSnapshotMs = 0;
  private lastRecordedAction = '';
  private signals: RecordedSignal[] = [];
  private loaded = false;
  private todayIst = '';
  private todaySnapshotCount = 0;
  private prunedOnce = false;

  start() {
    if (this.loaded) return;
    this.ensureDir();
    this.loadSignals();
    this.pruneOldFiles();
    this.loaded = true;
  }

  private ensureDir() {
    try {
      fs.mkdirSync(HISTORY_DIR, { recursive: true });
    } catch {
      // non-fatal
    }
  }

  private loadSignals() {
    this.signals = [];
    if (!fs.existsSync(SIGNALS_FILE)) return;
    try {
      const lines = fs.readFileSync(SIGNALS_FILE, 'utf8').split('\n').filter(Boolean);
      const map = new Map<string, RecordedSignal>();
      for (const line of lines) {
        try {
          const rec = JSON.parse(line) as RecordedSignal;
          if (rec && rec.id) map.set(rec.id, rec);
        } catch {
          // ignore malformed line
        }
      }
      this.signals = Array.from(map.values()).slice(-300);
    } catch {
      // ignore corrupt file
    }
  }

  private persistSignal(sig: RecordedSignal) {
    this.ensureDir();
    fs.appendFile(SIGNALS_FILE, `${JSON.stringify(sig)}\n`, 'utf8', () => {
      // fire-and-forget async append
    });
  }

  private pruneOldFiles() {
    if (this.prunedOnce) return;
    this.prunedOnce = true;
    try {
      const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
      for (const entry of fs.readdirSync(HISTORY_DIR)) {
        if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry)) continue;
        const full = path.join(HISTORY_DIR, entry);
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) {
          fs.unlinkSync(full);
        }
      }
    } catch {
      // non-fatal
    }
  }

  private countTodaySnapshots(istDay: string): number {
    const file = path.join(HISTORY_DIR, `${istDay}.jsonl`);
    if (!fs.existsSync(file)) return 0;
    try {
      const text = fs.readFileSync(file, 'utf8');
      let count = 0;
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) count++;
      }
      return count;
    } catch {
      return 0;
    }
  }

  observe(snap: OptionEdgeSnapshot) {
    if (!this.loaded) this.start();
    if (snap.loading) return;

    if (this.todayIst !== snap.istDay) {
      this.todayIst = snap.istDay;
      this.todaySnapshotCount = this.countTodaySnapshots(snap.istDay);
      this.lastRecordedAction = '';
    }

    const isLive = snap.marketPhase === 'LIVE';
    const nowMs = Date.now();

    // 1. Track open signal outcomes using live futures price & live option LTP
    this.updateOpenSignals(snap);

    // 2. Open a new recorded signal when action flips into BUY_CE / BUY_PE live
    if (isLive && snap.plan && (snap.action === 'BUY_CE' || snap.action === 'BUY_PE')) {
      const openToday = this.signals.find((s) => s.istDay === snap.istDay && s.status === 'OPEN');
      if (!openToday && this.lastRecordedAction !== snap.action) {
        const p = snap.plan;
        const sig: RecordedSignal = {
          id: `${snap.istDay}_${snap.updatedIst.replace(/:/g, '')}_${p.action}`,
          istDay: snap.istDay,
          entryTimeIst: snap.updatedIst,
          action: p.action,
          contractSymbol: p.contractSymbol,
          strikeChoice: p.strikeChoice,
          expiry: p.expiry,
          lotsize: p.lotsize,
          futEntry: p.futTriggerPrice,
          futSl: p.futSlPrice,
          activeFutSl: p.futSlPrice,
          futT1: p.futTarget1Price,
          futT2: p.futTarget2Price,
          optEntry: p.optionEntryHigh,
          optSl: p.optionSl,
          optT1: p.optionTarget1,
          optT2: p.optionTarget2,
          rr1: p.rrTarget1,
          bullScore: snap.bullScore,
          bearScore: snap.bearScore,
          hitT1: false,
          status: 'OPEN',
          exitTimeIst: null,
          exitReason: null,
          futExit: null,
          optExit: null,
          ptsPerFut: null,
          pnlPerLotRs: null,
          whyBuy: p.whyBuy.slice(0, 6),
        };
        this.signals.push(sig);
        if (this.signals.length > 300) this.signals.shift();
        this.persistSignal(sig);
        this.appendSnapshot(snap);
        this.lastSnapshotMs = nowMs;
      }
    }
    this.lastRecordedAction = snap.action;

    // 3. Record 1-minute live full snapshot (Spot/Fut/Basis/OI/ATM±3 Chain/Greeks/Depth/CVD/ORB)
    if (isLive && nowMs - this.lastSnapshotMs >= SNAPSHOT_INTERVAL_MS) {
      this.appendSnapshot(snap);
      this.lastSnapshotMs = nowMs;
    }
  }

  private findLegLtp(snap: OptionEdgeSnapshot, symbol: string): number | null {
    for (const row of snap.chain) {
      if (row.ce?.symbol === symbol && row.ce.ltp > 0) return row.ce.ltp;
      if (row.pe?.symbol === symbol && row.pe.ltp > 0) return row.pe.ltp;
    }
    return null;
  }

  private updateOpenSignals(snap: OptionEdgeSnapshot) {
    const fut = snap.futures.price;
    if (fut === null || fut <= 0) return;
    const mins = minuteOfDayFromIst(snap.updatedIst);

    for (const sig of this.signals) {
      if (sig.status !== 'OPEN') continue;
      const isLong = sig.action === 'BUY_CE';
      const dir = isLong ? 1 : -1;
      const legLtp = this.findLegLtp(snap, sig.contractSymbol);

      // Force close stale signal from a prior day
      if (sig.istDay < snap.istDay) {
        sig.status = 'CLOSED';
        sig.exitTimeIst = '15:15:00';
        sig.exitReason = 'Session Rollover';
        sig.futExit = sig.futEntry;
        sig.optExit = sig.optEntry;
        sig.ptsPerFut = 0;
        sig.pnlPerLotRs = 0;
        this.persistSignal(sig);
        continue;
      }

      if (snap.marketPhase !== 'LIVE') continue;

      let exitReason: string | null = null;
      let futExit = fut;
      let changed = false;

      if (!sig.hitT1) {
        const hitSl = isLong ? fut <= sig.activeFutSl : fut >= sig.activeFutSl;
        const hitT1 = isLong ? fut >= sig.futT1 : fut <= sig.futT1;
        if (hitSl) {
          exitReason = 'SL Hit';
          futExit = sig.activeFutSl;
        } else if (hitT1) {
          sig.hitT1 = true;
          sig.activeFutSl = sig.futEntry;
          changed = true;
          const hitT2 = isLong ? fut >= sig.futT2 : fut <= sig.futT2;
          if (hitT2) {
            exitReason = 'T1 + T2 Hit';
            futExit = sig.futT2;
          }
        }
      } else {
        const hitT2 = isLong ? fut >= sig.futT2 : fut <= sig.futT2;
        const hitBe = isLong ? fut <= sig.activeFutSl : fut >= sig.activeFutSl;
        if (hitBe) {
          exitReason = 'T1 + BE TSL';
          futExit = sig.activeFutSl;
        } else if (hitT2) {
          exitReason = 'T1 + T2 Hit';
          futExit = sig.futT2;
        }
      }

      if (!exitReason && mins >= 15 * 60 + 15) {
        exitReason = sig.hitT1 ? 'T1 + 15:15 EOD' : '15:15 EOD';
        futExit = fut;
      }

      if (exitReason) {
        const fullPts = dir * (futExit - sig.futEntry);
        const pts = sig.hitT1
          ? 0.5 * dir * (sig.futT1 - sig.futEntry) + 0.5 * fullPts
          : fullPts;
        const optFinal =
          legLtp ??
          (exitReason === 'SL Hit'
            ? sig.optSl
            : exitReason === 'T1 + T2 Hit'
              ? sig.optT2
              : sig.optEntry + pts * 0.55);
        const optRealized = sig.hitT1
          ? 0.5 * (sig.optT1 - sig.optEntry) + 0.5 * (optFinal - sig.optEntry)
          : optFinal - sig.optEntry;
        sig.status = 'CLOSED';
        sig.exitTimeIst = snap.updatedIst;
        sig.exitReason = exitReason;
        sig.futExit = roundTo(futExit, 2);
        sig.optExit = roundTo(Math.max(0.05, optFinal), 2);
        sig.ptsPerFut = roundTo(pts, 2);
        sig.pnlPerLotRs = Math.round(optRealized * sig.lotsize);
        this.persistSignal(sig);
      } else if (changed) {
        this.persistSignal(sig);
      }
    }
  }

  private appendSnapshot(snap: OptionEdgeSnapshot) {
    this.ensureDir();
    const compact: CompactEdgeSnapshot = {
      ts: snap.updatedAtIso,
      istDay: snap.istDay,
      istTime: snap.updatedIst,
      marketPhase: snap.marketPhase,
      timeRegime: snap.timeRegime,
      action: snap.action,
      bullScore: snap.bullScore,
      bearScore: snap.bearScore,
      spot: snap.spot.price,
      fut: snap.futures.price,
      basisPts: snap.futures.basisPts,
      basisChgPts: snap.futures.basisChangePts,
      futOi: snap.futures.oi,
      futOiChgPct: snap.futures.oiChangePct,
      positioning: snap.futures.positioning,
      expiry: snap.optionsSummary.expiry,
      atmStrike: snap.optionsSummary.atmStrike,
      atmStraddleRs: snap.optionsSummary.atmStraddleRs,
      atmIv: snap.optionsSummary.atmIv,
      ivTrend: snap.optionsSummary.ivTrend,
      pcrOi: snap.optionsSummary.pcrOi,
      writerTrap: snap.optionsSummary.writerTrap,
      sessionCvd: snap.orderFlow.cvdSessionCloseLots,
      orb15: [snap.orderFlow.orb15Low, snap.orderFlow.orb15High],
      orb30: [snap.orderFlow.orb30Low, snap.orderFlow.orb30High],
      depthPct: snap.orderFlow.depthImbalancePct,
      tickQuotePct: snap.orderFlow.tickQuotePct,
      atr5m: snap.volatility.atr5m,
      compRatio: snap.volatility.compressionRatio,
      pdLevels: [snap.orderFlow.pdVal, snap.orderFlow.pdPoc, snap.orderFlow.pdVah],
      planSymbol: snap.plan?.contractSymbol ?? null,
      chain: snap.chain.map((r) => ({
        k: r.strike,
        ceLtp: r.ce?.ltp,
        ceOi: r.ce?.oi,
        ceIv: r.ce?.iv,
        ceD: r.ce?.delta,
        ceT: r.ce?.theta,
        peLtp: r.pe?.ltp,
        peOi: r.pe?.oi,
        peIv: r.pe?.iv,
        peD: r.pe?.delta,
        peT: r.pe?.theta,
      })),
    };
    const file = path.join(HISTORY_DIR, `${snap.istDay}.jsonl`);
    this.todaySnapshotCount++;
    fs.appendFile(file, `${JSON.stringify(compact)}\n`, 'utf8', () => {
      // non-blocking append
    });
  }

  getHistorySummary(currentDay?: string, marketPhase?: string): EdgeHistorySummary {
    if (!this.loaded) this.start();
    const today = currentDay || this.todayIst || new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

    const recordedDays: Array<{ date: string; snapshotCount: number; sizeKb: number }> = [];
    try {
      if (fs.existsSync(HISTORY_DIR)) {
        const files = fs
          .readdirSync(HISTORY_DIR)
          .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
          .sort()
          .reverse()
          .slice(0, 30);
        for (const f of files) {
          const full = path.join(HISTORY_DIR, f);
          const st = fs.statSync(full);
          const content = fs.readFileSync(full, 'utf8');
          let lines = 0;
          for (let i = 0; i < content.length; i++) if (content.charCodeAt(i) === 10) lines++;
          recordedDays.push({
            date: f.replace('.jsonl', ''),
            snapshotCount: lines,
            sizeKb: Math.round((st.size / 1024) * 10) / 10,
          });
        }
      }
    } catch {
      // ignore read errors
    }

    const todaySignals = this.signals.filter((s) => s.istDay === today).slice().reverse();
    const closedToday = todaySignals.filter((s) => s.status === 'CLOSED');
    const wins = closedToday.filter((s) => (s.pnlPerLotRs ?? 0) > 0).length;
    const losses = closedToday.filter((s) => (s.pnlPerLotRs ?? 0) < 0).length;
    const realizedPts = roundTo(closedToday.reduce((a, s) => a + (s.ptsPerFut ?? 0), 0), 2);
    const realizedPnlPerLotRs = Math.round(closedToday.reduce((a, s) => a + (s.pnlPerLotRs ?? 0), 0));

    return {
      todayIst: today,
      recordingActive: marketPhase === 'LIVE',
      recordedDays,
      totalSnapshotsToday: today === this.todayIst ? this.todaySnapshotCount : recordedDays.find((d) => d.date === today)?.snapshotCount ?? 0,
      todaySignals,
      recentSignals: this.signals.slice(-25).reverse(),
      todayStats: {
        tradesTaken: todaySignals.length,
        openCount: todaySignals.filter((s) => s.status === 'OPEN').length,
        wins,
        losses,
        realizedPts,
        realizedPnlPerLotRs,
      },
    };
  }

  getDaySnapshots(date: string): CompactEdgeSnapshot[] {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const file = path.join(HISTORY_DIR, `${date}.jsonl`);
    if (!fs.existsSync(file)) return [];
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      const out: CompactEdgeSnapshot[] = [];
      for (const l of lines) {
        try {
          out.push(JSON.parse(l) as CompactEdgeSnapshot);
        } catch {
          // skip corrupt line
        }
      }
      return out;
    } catch {
      return [];
    }
  }
}

export const edgeRecorder = new EdgeRecorder();
