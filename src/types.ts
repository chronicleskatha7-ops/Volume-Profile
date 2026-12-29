export interface ScripMasterStatus {
  state: 'idle' | 'loading' | 'ready' | 'error';
  totalRawCount: number;
  indexedCount: number;
  loadedAtIso: string | null;
  lastModifiedHeader: string | null;
  istDay: string | null;
  error: string | null;
}

export interface AngelCredentialStatus {
  configured: boolean;
  missingKeys: string[];
  sessionActive: boolean;
}

export interface HealthResponse {
  angel: AngelCredentialStatus;
  scripMaster: ScripMasterStatus;
  serverTimeIst: string;
}

export interface InstrumentRecord {
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  expirySortKey: number;
  lotsize: number;
  instrumenttype: string;
  exch_seg: string;
  rawTickSizePaise: number;
  tickSize: number;
  freezeQty: number;
  category: 'FUT' | 'EQ' | 'IDX';
}

export interface CandleBar {
  timestamp: string;
  timeIst: string;
  epochMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ProfileBin {
  index: number;
  low: number;
  high: number;
  mid: number;
  upVolume: number;
  downVolume: number;
  totalVolume: number;
  pctOfTotal: number;
  inValueArea: boolean;
  isPoc: boolean;
}

export interface VolumeProfileSummary {
  profileLow: number;
  profileHigh: number;
  rangeSpan: number;
  tickSizeUsed: number;
  rawRowHeight: number;
  ticksPerRow: number;
  rowHeight: number;
  binCount: number;
  totalVolume: number;
  totalUpVolume: number;
  totalDownVolume: number;
  vaTargetVolume: number;
  vaActualVolume: number;
  vaActualPct: number;
  poc: number;
  pocLow: number;
  pocHigh: number;
  pocIndex: number;
  pocVolume: number;
  vah: number;
  vahMid: number;
  val: number;
  valMid: number;
}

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
  sessionsAge: number;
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

export interface NakedPocScanData {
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
  latestProfileBins: ProfileBin[];
  latestProfileSummary: VolumeProfileSummary;
}

export type MarketPhase =
  | 'PRE_OPEN'
  | 'LIVE'
  | 'POST_CLOSE'
  | 'CLOSED_WEEKEND'
  | 'CLOSED_OVERNIGHT';

export type EngineHealth =
  | 'BOOTING'
  | 'READY_IDLE'
  | 'LIVE_SYNCED'
  | 'DEGRADED'
  | 'STALE'
  | 'HOLIDAY_OR_NO_DATA'
  | 'CREDENTIALS_MISSING'
  | 'ERROR';

export interface LiveEngineEvent {
  timeIst: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export type FeedMode = 'WEBSOCKET' | 'REST_FALLBACK' | 'IDLE';
export type WsConnectionState = 'CONNECTED' | 'CONNECTING' | 'DISCONNECTED' | 'PAUSED_CLOSED';

export interface LiveCacheStats {
  cachedSessionsCount: number;
  fetchedSessionsThisBoot: number;
  checkedHolidayCount: number;
  lastSavedAtIso: string | null;
  storeFile: string | null;
}

export interface LiveFetchMeta {
  fromDate: string;
  toDate: string;
  fromTime: string;
  toTime: string;
  chunkCount: number;
  totalRawBars: number;
  totalValidBars: number;
  droppedInvalidCount: number;
  droppedDuplicateCount: number;
  note: string | null;
}

export interface LiveEngineSnapshot {
  version: number;
  health: EngineHealth;
  marketPhase: MarketPhase;
  feedMode: FeedMode;
  wsState: WsConnectionState;
  wsReconnectCount: number;
  lastTickIst: string | null;
  ticksReceivedToday: number;
  liveLtp: number | null;
  liveAtp: number | null;
  cacheStats: LiveCacheStats;
  istDay: string;
  istTime: string;
  weekdayIst: string;
  instrument: InstrumentRecord | null;
  baselineLoadedForDay: string | null;
  baselinePriorSessionsCount: number;
  lastSyncedAtIso: string | null;
  lastSyncedIst: string | null;
  lastBarDate: string | null;
  lastBarTimeIst: string | null;
  nextSyncAtIso: string | null;
  nextSyncInSec: number | null;
  todayBarsCount: number;
  todayMissingMinutes: string[];
  consecutiveFailures: number;
  lastError: string | null;
  postCloseReconciledDay: string | null;
  fetchMeta: LiveFetchMeta | null;
  scan: NakedPocScanData | null;
  events: LiveEngineEvent[];
}

export interface ChartHistorySession {
  date: string;
  bars: CandleBar[];
  bins: ProfileBin[];
  summary: VolumeProfileSummary;
  pocStatus: 'ACTIVE' | 'MITIGATED' | 'CURRENT_SESSION';
}

export interface ChartHistoryNakedPoc {
  id: string;
  originDate: string;
  poc: number;
  pocLow: number;
  pocHigh: number;
  status: 'ACTIVE' | 'MITIGATED';
  isPreviousDayPoc: boolean;
  sessionsAge: number;
  mitigatedDate: string | null;
  mitigatedTimeIst: string | null;
  gapCount: number;
}

export interface ChartHistoryResponse {
  instrument: InstrumentRecord;
  latestSessionDate: string;
  previousDayDate: string | null;
  previousDayVah: number | null;
  previousDayPoc: number | null;
  previousDayVal: number | null;
  confluenceZones: ConfluenceZone[];
  nakedPocs: ChartHistoryNakedPoc[];
  sessions: ChartHistorySession[];
  summaryOnly?: boolean;
  updatedAtIso: string;
}
