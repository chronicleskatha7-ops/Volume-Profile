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
  telegram?: TelegramStatus;
  scripMaster: ScripMasterStatus;
  cacheContracts?: number;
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

export interface CandleQualityReport {
  rawCount: number;
  validCount: number;
  droppedInvalidCount: number;
  droppedDuplicateCount: number;
  droppedOutOfWindowCount: number;
  zeroVolumeCount: number;
  expectedSessionBars: number;
  missingMinutes: string[];
  firstBarIst: string | null;
  lastBarIst: string | null;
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

export interface ProfileComparisonVariant {
  id: string;
  label: string;
  note: string;
  binCount: number;
  rowHeight: number;
  poc: number;
  vah: number;
  val: number;
  vaActualPct: number;
}

export interface AnalyzeResponse {
  instrument: InstrumentRecord;
  request: {
    date: string;
    fromTime: string;
    toTime: string;
    rowsLayout: 'number_of_rows' | 'ticks_per_row';
    rowSize: number;
    valueAreaPct: number;
    vaExpansion: 'two_row' | 'one_row';
    pocTieBreak: 'center' | 'higher' | 'lower';
    tickSize: number;
    snapToTick: boolean;
  };
  quality: CandleQualityReport;
  bars: CandleBar[];
  profile: {
    summary: VolumeProfileSummary;
    bins: ProfileBin[];
  };
  variants: ProfileComparisonVariant[];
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

export interface NakedPocScanResponse {
  instrument: InstrumentRecord;
  fetchMeta: {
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
  };
  scan: {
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
  };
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
  fetchMeta: NakedPocScanResponse['fetchMeta'] | null;
  scan: NakedPocScanResponse['scan'] | null;
  events: LiveEngineEvent[];
}

export type RadarLevelKind = 'NPOC' | 'PD_VAH' | 'PD_POC' | 'PD_VAL' | 'CONFLUENCE';
export type RadarBucket = 'TOUCHING' | 'APPROACHING' | 'RADAR' | 'AWAY';
export type RadarIndexState = 'idle' | 'waiting_auth' | 'indexing' | 'ready' | 'paused' | 'error';

export interface RadarNearestLevel {
  id: string;
  kind: RadarLevelKind;
  label: string;
  price: number;
  distanceRs: number;
  distancePct: number;
  absDistancePct: number;
  direction: 'BELOW_PRICE' | 'ABOVE_PRICE' | 'AT_LEVEL';
  originDate?: string;
  sessionsAge?: number;
  gapCount?: number;
  confluenceCount?: number;
  zoneLow?: number;
  zoneHigh?: number;
  zoneLabels?: string[];
}

export interface RadarStockRow {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  refPrice: number;
  latestSessionDate: string;
  previousDayDate?: string | null;
  isStale?: boolean;
  isLiveTick: boolean;
  lastTickIst: string | null;
  moveFromPrevClosePct: number;
  approachTrend: 'TOWARD_LEVEL' | 'AWAY_FROM_LEVEL' | 'FLAT';
  bucket: RadarBucket;
  touchedToday: boolean;
  touchedLevelLabels: string[];
  nearestLevel: RadarNearestLevel | null;
  nearestNpoc: RadarNearestLevel | null;
  nearestConfluence: RadarNearestLevel | null;
  nearestPd: RadarNearestLevel | null;
  activeNpocCount: number;
  confluenceCount: number;
  priorSessionsCount: number;
}

export interface RadarProgress {
  state: RadarIndexState;
  universeCount: number;
  indexedCount: number;
  pendingCount: number;
  reusedFromCacheCount: number;
  errorsCount: number;
  currentSymbol: string | null;
  lastSavedSymbol: string | null;
  lastSavedAtIso: string | null;
  etaSec: number | null;
  lastCompletedAtIso: string | null;
  lastError: string | null;
}

export interface RadarSnapshot {
  version: number;
  istDay: string;
  istTime: string;
  marketOpen: boolean;
  wsState: WsConnectionState;
  subscribedTokensCount: number;
  totalTicksToday: number;
  expectedPrevDay?: string;
  verifiedCount?: number;
  staleCount?: number;
  progress: RadarProgress;
  counts: {
    touching: number;
    approaching: number;
    radar: number;
    away: number;
    touchedToday: number;
    stale?: number;
  };
  items: RadarStockRow[];
  updatedAtIso: string;
}

export interface RadarStoredEntry {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  tickSize: number;
  lotsize: number;
  configKey: string;
  indexedForDay: string;
  latestSessionDate: string;
  latestClose: number;
  latestHigh: number;
  latestLow: number;
  priorSessionsCount: number;
  previousDayDate: string | null;
  previousDayVah: number | null;
  previousDayPoc: number | null;
  previousDayVal: number | null;
  activeNakedPocs: Array<{
    id: string;
    originDate: string;
    poc: number;
    sessionsAge: number;
    gapCount: number;
  }>;
  confluenceZones: Array<{
    id: string;
    low: number;
    high: number;
    center: number;
    widthPct: number;
    memberCount: number;
    labels: string[];
  }>;
  savedAtIso: string;
}

export interface RadarCloudStatus {
  authReady: boolean;
  signedIn: boolean;
  userName: string | null;
  syncState: 'idle' | 'hydrating' | 'syncing' | 'synced' | 'error';
  cloudCount: number | null;
  lastSyncedIst: string | null;
  error: string | null;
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

export type PlaybookKeyKind = 'CVAH' | 'CPOC' | 'CVAL' | 'HVN' | 'LVN' | 'CONF';
export type PlaybookBucket = 'TOUCHING' | 'PREPARING' | 'WATCH' | 'AWAY';
export type PlaybookActionCode =
  | 'WATCH_LONG'
  | 'WATCH_SHORT'
  | 'TAKE_PROFIT'
  | 'DECISION_ZONE'
  | 'WAIT';
export type PlaybookApproach = 'FROM_ABOVE' | 'FROM_BELOW' | 'AT_LEVEL';

export interface PlaybookLiveLevel {
  id: string;
  kind: PlaybookKeyKind;
  label: string;
  role: string;
  price: number;
  zoneLow: number;
  zoneHigh: number;
  isComposite: boolean;
  confluenceLabels?: string[];
  latestSessionTouches: number;
  lastTouchTimeIst: string | null;
  histSamples: number;
  histRejectPct: number | null;
  histBreakPct: number | null;
  histAvgNet30Pct: number | null;
  distanceRs: number;
  distancePct: number;
  absDistancePct: number;
  side: 'ABOVE' | 'BELOW' | 'AT';
}

export interface PlaybookPlan {
  actionCode: PlaybookActionCode;
  actionLabel: string;
  headline: string;
  approach: PlaybookApproach;
  boxZone: 'BELOW_VALUE' | 'AT_FLOOR' | 'LOWER_VALUE' | 'AT_MAGNET' | 'UPPER_VALUE' | 'AT_CEILING' | 'ABOVE_VALUE';
  boxZoneLabel: string;
  triggerPrice: number;
  invalidationPrice: number;
  target1Price: number | null;
  target1Label: string | null;
  target2Price: number | null;
  target2Label: string | null;
  rewardPct: number | null;
  riskPct: number | null;
  rrRatio: number | null;
  waitFor: string[];
  skipIf: string;
}

export interface PlaybookRow {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  sessionsCount: number;
  latestSessionDate: string;
  refPrice: number;
  isLiveTick: boolean;
  lastTickIst: string | null;
  moveFromPrevClosePct: number;
  bucket: PlaybookBucket;
  positionInBoxPct: number;
  cVal: number;
  cPoc: number;
  cVah: number;
  profileLow: number;
  profileHigh: number;
  latest5mRvol: number | null;
  latest5mDelta: number | null;
  activeLevel: PlaybookLiveLevel;
  levels: PlaybookLiveLevel[];
  plan: PlaybookPlan;
}

export interface PlaybookBoardResponse {
  state: 'idle' | 'scanning' | 'ready' | 'error';
  scannedCount: number;
  totalFiles: number;
  currentSymbol: string | null;
  error: string | null;
  cacheUpdatedAtIso: string | null;
  counts: {
    touching: number;
    preparing: number;
    watch: number;
    away: number;
    floorCeiling: number;
    atMagnet: number;
    longSetups: number;
    shortSetups: number;
  };
  items: PlaybookRow[];
}

export type PaperOptionType = 'CE' | 'PE';
export type PaperPricingSource = 'ANGEL1_DEPTH' | 'ANGEL1_LTP' | 'ANGEL1_CLOSE';
export type PaperExitReason =
  | 'TARGET_2'
  | 'TARGET_1'
  | 'TARGET_1_SL'
  | 'UNDERLYING_SL'
  | 'EOD_SQUAREOFF'
  | 'MANUAL';

export interface PaperPosition {
  id: string;
  token: string;
  optionToken: string;
  exch_seg: string;
  symbol: string;
  name: string;
  optionSymbol: string;
  optionType: PaperOptionType;
  strike: number;
  expiry: string;
  lotSize: number;
  qty: number;
  levelLabel: string;
  levelKind: string;
  levelPrice: number;
  playbookRR: number | null;
  openedAtIso: string;
  openedAtIst: string;
  openedIstDay: string;
  entryUnderlying: number;
  currentUnderlying: number;
  initialUnderlyingSl: number;
  underlyingSl: number;
  target1Price: number;
  target1Label: string | null;
  target2Price: number | null;
  target2Label: string | null;
  t1Hit: boolean;
  t1HitAtIst: string | null;
  t1OptionPrice: number | null;
  slMovedToT1: boolean;
  entryOptionPrice: number;
  currentOptionPrice: number;
  bestBid: number;
  bestAsk: number;
  spreadPct: number | null;
  optionVolume: number;
  openInterest: number;
  impliedVolatility: number | null;
  delta: number | null;
  thetaPerDay: number | null;
  buyCostRs: number;
  entryChargesRs: number;
  unrealizedGrossRs: number;
  unrealizedNetRs: number;
  unrealizedPct: number;
  pricingSource: PaperPricingSource;
}

export interface PaperClosedTrade {
  id: string;
  token: string;
  optionToken: string;
  exch_seg: string;
  name: string;
  optionSymbol: string;
  optionType: PaperOptionType;
  strike: number;
  expiry: string;
  qty: number;
  levelLabel: string;
  levelKind: string;
  playbookRR: number | null;
  openedAtIst: string;
  closedAtIst: string;
  openedIstDay: string;
  closedIstDay: string;
  holdMinutes: number;
  entryUnderlying: number;
  exitUnderlying: number;
  underlyingMovePct: number;
  initialUnderlyingSl: number;
  underlyingSl: number;
  target1Price: number;
  target2Price: number | null;
  t1Hit: boolean;
  t1HitAtIst: string | null;
  t1OptionPrice: number | null;
  slMovedToT1: boolean;
  entryOptionPrice: number;
  exitOptionPrice: number;
  grossPnlRs: number;
  chargesRs: number;
  netPnlRs: number;
  netPnlPct: number;
  exitReason: PaperExitReason;
  exitReasonLabel: string;
  pricingSource: PaperPricingSource;
}

export interface PaperLevelSummary {
  levelKind: string;
  trades: number;
  t1Hits: number;
  t2Hits: number;
  t1TrailExits: number;
  slHits: number;
  eodExits: number;
  t1HitRatePct: number;
  winRatePct: number;
  avgNetPct: number;
  totalNetRs: number;
}

export interface PaperLogEntry {
  id: string;
  timeIst: string;
  istDay: string;
  kind: 'ENTRY' | 'T1' | 'EXIT' | 'SKIP' | 'SYSTEM';
  symbol?: string;
  message: string;
}

export interface PaperStats {
  openCount: number;
  closedCount: number;
  t1HitsTotal: number;
  t2HitsTotal: number;
  t1TrailCount: number;
  slHitsTotal: number;
  eodCount: number;
  wins: number;
  losses: number;
  t1HitRatePct: number;
  winRatePct: number;
  totalGrossRs: number;
  totalChargesRs: number;
  totalNetRs: number;
  avgNetPct: number;
  profitFactor: number | null;
}

export interface TelegramStatus {
  configured: boolean;
  missingKeys: string[];
  lastSentAtIso: string | null;
  lastError: string | null;
}

export interface PaperStateResponse {
  istDay: string;
  istTime: string;
  marketOpen: boolean;
  optionsCatalogCount: number;
  angelQuoteStatus: 'OK' | 'UNAVAILABLE' | 'IDLE';
  lastQuoteError: string | null;
  lastEvalIst: string | null;
  eventsProcessed: number;
  telegram: TelegramStatus;
  stats: PaperStats;
  levelBreakdown: PaperLevelSummary[];
  positions: PaperPosition[];
  trades: PaperClosedTrade[];
  logs: PaperLogEntry[];
}
