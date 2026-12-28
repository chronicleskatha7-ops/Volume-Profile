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

export interface TelegramStatus {
  configured: boolean;
  missingKeys: string[];
  lastSentAtIso: string | null;
  lastError: string | null;
}

export type CvdDivergenceType = 'ABSORPTION' | 'EXHAUSTION';
export type CvdDivergenceSide = 'BULLISH' | 'BEARISH';
export type CvdDivergencePolarity = 'close_prev' | 'open_close';
export type CvdDivergenceMode = 'auto' | 'today' | 'latest';

export interface CvdDivergenceZoneContext {
  label: string;
  kind: PlaybookKeyKind;
  price: number;
  distancePct: number;
  absDistancePct: number;
  bucket: PlaybookBucket;
  atZone: boolean;
}

export interface CvdDivergenceSparklinePoint {
  timeIst: string;
  price: number;
  cvd: number;
}

export interface CvdDivergenceRow {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  sessionDate: string;
  type: CvdDivergenceType;
  side: CvdDivergenceSide;
  formedTimeIst: string;
  swing1TimeIst: string;
  divergenceBars: number;
  divergenceMinutes: number;
  barsAgo: number;
  latestBarTimeIst: string;
  swing1Price: number;
  swing2Price: number;
  swing1Cvd: number;
  swing2Cvd: number;
  priceDiffPct: number;
  cvdDiffLots: number;
  cvdSessionRangeLots: number;
  cvdMovePctOfRange: number;
  invalidationPrice: number;
  spotPrice: number;
  distanceToInvalidationPct: number;
  moveFromPrevClosePct: number;
  isLiveTick: boolean;
  lastTickIst: string | null;
  zone: CvdDivergenceZoneContext | null;
  sparkline: CvdDivergenceSparklinePoint[];
  swing1Idx: number;
  swing2Idx: number;
}

export interface CvdDivergenceResponse {
  istDay: string;
  istTime: string;
  timeframe: 5;
  polarity: CvdDivergencePolarity;
  minBars: 3 | 6 | 9;
  sessionMode: 'today' | 'latest';
  hasTodayData: boolean;
  sessionDateUsed: string | null;
  liveTrackedTokens: number;
  totalUniverse: number;
  totalScanned: number;
  marketOpen: boolean;
  wsState: WsConnectionState;
  counts: {
    total: number;
    absorption: number;
    exhaustion: number;
    bullish: number;
    bearish: number;
    bullishAbsorption: number;
    bearishAbsorption: number;
    bullishExhaustion: number;
    bearishExhaustion: number;
    atZone: number;
  };
  items: CvdDivergenceRow[];
  updatedAtIso: string;
}

export type PaperSide = 'BUY' | 'SELL';
export type PaperTradeStatus = 'OPEN' | 'CLOSED';
export type PaperTradePhase = 'INITIAL' | 'T1_HIT_TRAILING' | 'CLOSED';
export type PaperExitReason = 'INITIAL_SL' | 'TRAIL_SL_AT_T1' | 'TARGET_2' | 'EOD_SQUAREOFF' | 'MANUAL_CLOSE';

export interface PaperVpLevelSnapshot {
  date: string;
  poc: number;
  vah: number;
  val: number;
}

export interface PaperTrade {
  id: string;
  dayDate: string;
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  side: PaperSide;
  status: PaperTradeStatus;
  phase: PaperTradePhase;
  openedTimeIst: string;
  openedBarTimeIst: string;
  entryPrice: number;
  initialSl: number;
  currentSl: number;
  target1: number;
  target2: number;
  riskPerShare: number;
  riskBudgetRs: number;
  qty: number;
  opening920High: number;
  opening920Low: number;
  rvol5m: number;
  rvolSource?: 'SLOT_30D' | 'TODAY_AVG';
  slotAvgVolLots: number;
  barVolLots: number;
  cvdAtEntry: number;
  cvdPriorExtreme: number;
  cvdBarDelta: number;
  vpToday: PaperVpLevelSnapshot;
  vpPrev1: PaperVpLevelSnapshot;
  vpPrev2: PaperVpLevelSnapshot;
  lastPrice: number;
  unrealizedPnlRs: number;
  unrealizedR: number;
  t1HitTimeIst: string | null;
  exitTimeIst: string | null;
  exitPrice: number | null;
  exitReason: PaperExitReason | null;
  realizedPnlRs: number | null;
  realizedR: number | null;
  simulated?: boolean;
}

export interface PaperWatchRow {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  bias: PaperSide | null;
  score: number;
  vpAligned: boolean;
  breakoutAligned: boolean;
  rvolAligned: boolean;
  cvdAligned: boolean;
  rvol5m: number | null;
  spotPrice: number;
  opening920High: number | null;
  opening920Low: number | null;
  lastBarTimeIst: string | null;
  cvdClose: number;
  reason: string;
  hasTradeToday: boolean;
}

export interface PaperSummary {
  totalTrades: number;
  openCount: number;
  t1TrailingCount: number;
  closedCount: number;
  wins: number;
  losses: number;
  winRatePct: number;
  realizedPnlRs: number;
  unrealizedPnlRs: number;
  netPnlRs: number;
  netR: number;
}

export interface PaperReplayResponse {
  sessionDate: string;
  totalScanned: number;
  summary: PaperSummary;
  trades: PaperTrade[];
  generatedAtIso: string;
}

export interface PaperStateResponse {
  istDay: string;
  istTime: string;
  marketOpen: boolean;
  enabled: boolean;
  baselineReady: boolean;
  baselineCount: number;
  lastEvalIst: string | null;
  rules: {
    vpRule: string;
    openingRange: string;
    rvolMin: number;
    cvdRule: string;
    riskPerTradeRs: number;
    rrTarget1: number;
    rrTarget2: number;
    entryWindowIst: string;
    eodSquareOffIst: string;
  };
  summary: PaperSummary;
  openTrades: PaperTrade[];
  closedTrades: PaperTrade[];
  historyTrades: PaperTrade[];
  watchlist: PaperWatchRow[];
  updatedAtIso: string;
}

