export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type DeltaEnvironment = 'production' | 'india' | 'testnet';

export interface ExchangeConfig {
  apiKey: string;
  apiSecret: string;
  environment: DeltaEnvironment;
  serverIp?: string;
  isConnected: boolean;
  isReadMode: boolean; // true = READ MODE, false = LIVE MODE
  autoTradeEnabled: boolean; // true = AUTO TRADE ON
  tradingCapital: number;
  capitalLimit: number;
  maxDailyLoss: number;
  maxOpenTrades: number;
  lotSize: number;
  minExpectedNetProfitPercent: number;
  minNetEdgePercent: number;
  minRiskReward: number;
  leverageMode: 'AUTOMATIC' | 'MANUAL';
  manualLeverage: number;
  tradingType: 'FUTURES_ONLY' | 'OPTIONS_ONLY' | 'FUTURES_AND_OPTIONS' | 'ARBITRAGE';
  lastTestedAt?: string;
  authError?: string;
  // Alert & Notification Settings
  notificationsEnabled?: boolean;
  soundAlertsEnabled?: boolean;
  visualAlertsEnabled?: boolean;
  alertOnApproaching?: boolean;
  alertOnTriggered?: boolean;
  alertOnTpHit?: boolean; // Specific alert for TP Hit
  alertOnSlHit?: boolean; // Specific alert for SL Hit
  alertOnTriggerWarnings?: boolean; // Specific alert for setup trigger warnings
  alertOnApiDisconnect?: boolean; // Specific alert for API connectivity issues
  muteTriggerAlerts?: boolean; // Mute entry trigger notifications
  muteTpHitAlerts?: boolean; // Mute TP Hit notifications
  muteSlHitAlerts?: boolean; // Mute SL Hit notifications
  muteReconnectAlerts?: boolean; // Mute Reconnection notifications
  // NOTE: Vital error alerts & critical system disconnections are ALWAYS ACTIVE and CANNOT be muted!
  notifyOnApproaching?: boolean;
  notifyOnTriggered?: boolean;
  enableSoundAlerts?: boolean;
  enableBrowserPush?: boolean;
  minArbitrageNetProfitUsd?: number;
  autoExecuteArbitrage?: boolean;
  autoSaveHistory?: boolean; // Controls whether trade, setup, and performance records are persisted to DB
  // 50% TP Progress Engine Settings
  tpProgressEnabled?: boolean; // Enable/disable 50% TP Progress Partial Profit Booking
  tpProgressTriggerPercent?: number; // Trigger % threshold (e.g. 50%)
  tpProgressBookPercent?: number; // Lot size % to book (e.g. 30%)
  tpProgressSlBufferPercent?: number; // Breakeven SL buffer % (e.g. 3%)
  // Multi-Timeframe Future Setup Scanning
  scanningTimeframe?: SetupTimeframe; // Active timeframe scanned by bot engine
  botScanningTimeframes?: SetupTimeframe[]; // Active timeframes for Bot setups (e.g. 15m, 30m, 1h, 4h, 1d)
  exchangeScanningTimeframes?: SetupTimeframe[]; // Active timeframes for Exchange setups (e.g. 15m, 30m, 1h, 4h, 1d)
  // Price Change Distribution (PCD) Intelligence Settings
  pcdEnabled?: boolean; // Master toggle: Price Change Distribution Intelligence ON/OFF
  pcdBreadthFilterEnabled?: boolean; // Prevent counter-trend setups (e.g. No Longs in deep red market)
  pcdChopProtectionEnabled?: boolean; // Protect against noise/wicks when market is compressed in Neutral bracket
  pcdMinBullishRatioForLongs?: number; // Minimum % green coins required for standard Longs (e.g. 40%)
  pcdMaxBearishRatioForShorts?: number; // Minimum % red coins required for standard Shorts (e.g. 40%)
  pcdAllowOutliersInOppositeMarket?: boolean; // Permit extreme Relative Strength leaders even if broad market is opposing
  pcdConfluenceScoreBonus?: number; // Confluence score bonus (+10 pts) for breadth-aligned setups
  pcdMinOutlierGainPercent?: number; // % gain threshold to qualify as Relative Strength leader (e.g. 5.0%)
  // Side Change / Opposite Order Settings
  sideChangeEnabled?: boolean; // When ON, places only the opposite side order on Delta Exchange
  sideChangeSlMode?: 'SL' | '10%' | '20%' | '30%' | '40%' | '50%'; // SL setting: direct inverted (TP=SL) or percentage of margin
  // Countdown Section / Expiry Cooldown Settings
  countdownMode?: 'OFF' | 'ONLY_TIMEFRAME' | 'ALL_TIMEFRAMES'; // OFF = normal, ONLY_TIMEFRAME = 15m:4h, 30m:8h, 1h:12h, 4h:24h, ALL_TIMEFRAMES = blocks entire coin
  countdownAllTfDuration?: '12h' | '24h' | 'CUSTOM'; // Preset for All Timeframes mode
  countdownCustomHours?: number; // Custom hours when countdownAllTfDuration === 'CUSTOM'
  // Auto Close Order on Exchange (Live PnL & Lot Sizing)
  autoCloseOnExchangeEnabled?: boolean; // Master toggle: Auto close orders on Delta Exchange
  autoCloseProfitPnlPercent?: number | null; // Configurable profit PnL % threshold (100%, 120%, 150%, 200%, 300%, 500%, or custom; null = OFF)
  autoCloseLossPnlPercent?: number | null; // Configurable loss PnL % threshold (20%, 50%, 80%, 100%, or custom; null = OFF)
  autoCloseLotMode?: 'ALL' | 'CUSTOM'; // 'ALL' = close entire position, 'CUSTOM' = close specific lot size
  autoCloseLotSize?: number; // Specific lot quantity to close (1, 2, 3, 5, 10, 50, 100, 500, etc.)
  // Dual-Strategy & Regime Switch Settings (Strategy A Trend + Strategy B Mean Reversion)
  paperMode?: boolean; // True = Paper/Testnet simulation mode without submitting live production orders
  adxTrendMin?: number; // Default 25: ADX >= adxTrendMin allows Strategy A (Trend)
  adxMeanRevMax?: number; // Default 20: ADX <= adxMeanRevMax allows Strategy B (Mean Reversion)
  strategyARiskPercent?: number; // Default 1.0% of equity per trade
  strategyBRiskPercent?: number; // Default 0.5% of equity per trade
  maxPortfolioRiskPercent?: number; // Default 5.0% max combined portfolio risk
  maxDailyLossPercent?: number; // Default 3.0% of equity daily loss circuit breaker
  maxLeverageCap?: number; // Default 3x max allowed leverage cap
  volumeMultiplier?: number; // Default 1.5x VolumeSMA(20) filter for Strategy A
  maxFundingRatePercent?: number; // Default 0.05% (per 8h) max funding rate guard
  strategyAFixedTpR?: number; // Optional Strategy A fixed TP in R-multiples (0 = disabled, Chandelier + EMA50 trailing exit only)
  timeStopCandles?: number; // Default 12 closed candles time stop for Strategy B
  doubleVerifyDelaySec?: number; // Default 45s (30-60s) delay before second verification pass
  universeMinTurnoverUsd?: number; // Min 24h USD turnover for dynamic universe filter
  universeMaxSpreadPercent?: number; // Max bid-ask spread % for dynamic universe filter
  universeMinAgeDays?: number; // Min contract listing age / activity threshold
}

export interface CoinCountdownRecord {
  id: string;
  coin: string;
  timeframe: string; // '15m' | '30m' | '1h' | '4h' | '1d' | 'ALL'
  mode: 'ONLY_TIMEFRAME' | 'ALL_TIMEFRAMES';
  closedAt: string; // ISO string
  expiresAt: string; // ISO string
  durationHours: number;
  remainingSeconds: number;
  remainingFormatted: string;
  closeReason: string; // 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | string
  tradeId?: string;
  orderId?: string;
}

export interface DistributionBucket {
  range: string;
  min: number;
  max: number;
  count: number;
  percent: number;
  color: string;
  coins: Array<{ symbol: string; change24h: number; volume: number }>;
}

export interface PriceChangeDistributionState {
  totalCoins: number;
  positiveCoins: number;
  negativeCoins: number;
  neutralCoins: number;
  bullishRatio: number;
  bearishRatio: number;
  marketRegime: 'STRONG_BULLISH' | 'MODERATE_BULLISH' | 'NEUTRAL_CHOP' | 'MODERATE_BEARISH' | 'STRONG_BEARISH';
  regimeLabel: string;
  regimeAdvice: string;
  buckets: DistributionBucket[];
  relativeStrengthCoins: Array<{ symbol: string; change24h: number; reason: string }>;
  relativeWeaknessCoins: Array<{ symbol: string; change24h: number; reason: string }>;
  updatedAt: string;
}

export interface DeltaProduct {
  id: number;
  symbol: string;
  description: string;
  contract_type: string; // 'perpetual_future' | 'futures' | 'call_options' | 'put_options'
  underlying_asset: {
    symbol: string;
  };
  quoting_asset: {
    symbol: string;
  };
  settling_asset: {
    symbol: string;
  };
  tick_size: string;
  contract_value: string;
  contract_unit_currency?: string;
  maker_commission_rate?: string;
  taker_commission_rate?: string;
  strike_price?: string;
  settlement_time?: number;
  max_leverage_notional?: string;
  trading_status?: string;
}

export interface DeltaTicker {
  symbol: string;
  product_id: number;
  close: number;
  mark_price: number;
  index_price: number;
  spot_price?: number | string;
  high: number;
  low: number;
  volume: number;
  turnover: number;
  open_interest: number;
  funding_rate: number;
  quotes: {
    best_bid_price: string;
    best_bid_size: string;
    best_ask_price: string;
    best_ask_size: string;
  };
  price_change_percent_24h: number;
  ltp_change_24h?: number | string;
  mark_change_24h?: number | string;
  open?: number;
  contract_type?: string;
  tick_size?: string;
  contract_value?: string;
  status?: string;
  whyMoved?: {
    reason: string;
    catalyst: string;
    signal: string;
    volumeSurge?: string;
    fundingSignal?: string;
  };
}

export type SetupStatus =
  | 'WATCHING'
  | 'NEAR SETUP'
  | 'TRIGGER APPROACHING'
  | 'PENDING_VERIFY'
  | 'TRIGGERED'
  | 'ORDER SUBMITTED'
  | 'EXCHANGE CONFIRMED'
  | 'FILLED'
  | 'TRADE OPEN'
  | 'SL HIT'
  | 'TP HIT'
  | 'INVALIDATED'
  | 'EXPIRED'
  | 'REJECTED';

export interface IndicatorConfirmations {
  trend: string;
  rsi: number;
  macd: string;
  adx: number;
  volumeProfile: string;
  volatility: string;
  pattern: string;
  marketStructure: string;
}

export interface VerifiedSourceLink {
  sourceName: string;
  title: string;
  publishedAt: string;
  url: string;
  sourceType: 'Official' | 'Primary' | 'Secondary';
  evidence: string;
}

export interface SetupHistoryRecord {
  id: string;
  setupId: string;
  tradeId?: string;
  orderId?: string;
  timestamp: string; // Date and Time trade opened
  openedAt?: string; // Exact open date & time
  closedAt: string; // Exact close date & time
  durationMinutes?: number;
  durationFormatted?: string;
  coin: string;
  exchange?: 'Delta';
  direction: 'BUY/LONG' | 'SELL/SHORT';
  entryPrice: number;
  actualFillPrice?: number;
  tp1: number;
  tp2?: number;
  tp3?: number;
  sl: number;
  exitPrice?: number;
  outcome: 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'LIQUIDATED' | 'CLOSED' | 'INVALIDATED';
  closeReason?: 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'LIQUIDATED';
  liquidationPrice?: number;
  setupCreatedAt?: string; // Kab bana tha setup
  realizedPnl: number;
  pnlPercent: number;
  riskRewardAchieved: number;
  executionMode?: 'EXCHANGE' | 'BOT_SIMULATED';
  executionType?: 'EXCHANGE_LIVE' | 'BOT_VIRTUAL';
  orderNotPlacedReason?: string; // Why order was not placed on exchange if BOT_VIRTUAL
  tpHitAt?: string;
  slHitAt?: string;
  timeframe?: string;
  riskReward?: number;
  // "Kyu banta tha setup" (Why setup formed / Initial thesis & primary reason)
  whyFormed: string;
  primaryReason: string;
  supportingReasons: string[];
  // "Setup reason kya hua" (Outcome trigger: TP Hit or SL Hit and why)
  outcomeReason: string;
  score: number;
  leverage?: number;
  capitalUsed?: number;
  margin?: number; // Margin capital used
  livePrice?: number; // Latest/exit price matching exchange
  orderType?: 'BOT' | 'EXCHANGE'; // Friendly order source
  // 50% TP Progress Detailed Booking Record
  partialProfitBooked?: boolean;
  partialProfitBookedAt?: string; // Exact Date and Time when 50% TP profit was booked
  partialProfitBookedPrice?: number; // Price at which 50% TP profit was booked
  partialProfitBookedPnl?: number; // Realized profit from 50% TP booking
  sourceLinks?: VerifiedSourceLink[];
  pcdReason?: string;
  marketBreadthAtEntry?: string;
  pcdStatus?: string;
  // Side Change Architecture Fields
  sideChangeEnabled?: boolean;
  isSideChangedOrder?: boolean;
  originalSide?: string;
  changedSide?: string;
  sideChangeSlSetting?: string;
  normalSetupPnl?: number;
  normalSetupPnlPercent?: number;
  sideChangedPnl?: number;
  sideChangedPnlPercent?: number;
  highestPrice?: number;
  lowestPrice?: number;
  grossPnl?: number;
  commission?: number;
  netPnl?: number;
  exchangeResponse?: any;
  tradeLogs?: Array<{ time: string; event: string; details?: string }>;
  normalSetupSnapshot?: {
    entry: number;
    tp1: number;
    sl: number;
    direction: string;
    pnl?: number;
    pnlPercent?: number;
  };
}

export interface FutureSetup {
  id: string; // SETUP_ID
  coin: string;
  exchange: 'Delta';
  instrumentType: 'Future' | 'Option';
  direction: 'BUY/LONG' | 'SELL/SHORT';
  currentPrice: number;
  triggerPrice: number; // Trigger = Entry
  entryPrice: number;
  tp1: number;
  tp2?: number;
  tp3?: number;
  sl: number;
  distanceToTrigger: number;
  distanceToTriggerPercent: number;
  expectedMovePercent: number;
  riskPercent: number;
  rewardPercent: number;
  riskReward: number;
  score: number; // 0-100
  pcdReason?: string;
  marketBreadthAtEntry?: string;
  pcdVerdict?: string;
  historicalProbability: number; // 0-100%
  sampleSize: number;
  confidence: number; // 0-100%
  reason: string;
  historicalEvidence: string;
  indicatorConfirmations: IndicatorConfirmations;
  status: SetupStatus;
  createdAt: string;
  triggeredAt?: string;
  completedAt?: string;
  rejectedAt?: string;
  productId: number;
  timeframe: string;
  source?: string;
  strategy?: string;
  compositeKey?: string;
  // Enhanced Research & Forensics Fields
  whyFormed?: string;
  primaryReason?: string;
  supportingReasons?: string[];
  marketConditions?: {
    btcTrend: string;
    ethTrend: string;
    marketRegime: string;
    fundingRegime: string;
    volatilityIndex: string;
  };
  setupExpiration?: string;
  invalidationCondition?: string;
  kabSetupBanega?: string; // Exact anticipated trigger condition and ETA
  sourceLinks?: VerifiedSourceLink[]; // Mandatory clickable verified sources
  hasOrderPlaced?: boolean;
  orderPlacedAt?: string;
  orderNotPlacedReason?: string; // Stated reason why exchange order was not placed (Read Mode, Disconnected, Auto Trade Off, Error)
  hasTriggeredOnce?: boolean;
  executionMode?: 'EXCHANGE' | 'BOT_SIMULATED';
  volumeProfileNode?: 'HVN_POC' | 'NORMAL' | 'LVN_BREAKOUT';
  volumeProfileConcentration?: number; // e.g. 84%
  volumeProfileBins?: Array<{ price: number; volumePct: number; isPOC?: boolean }>;
  // Side Change & Countdown Status
  sideChangeEnabled?: boolean;
  isSideChangedOrder?: boolean;
  originalDirection?: 'BUY/LONG' | 'SELL/SHORT';
  isCountdownActive?: boolean;
  countdownRemainingFormatted?: string;
  // Dual-Strategy, Regime, Fallback, Double Verify & Expiry Fields
  strategyType?: 'TREND_A' | 'MEAN_REV_B';
  regime?: 'TREND' | 'MEAN_REVERSION';
  adxAtSignal?: number;
  atrAtSignal?: number;
  ema50AtSignal?: number;
  ema200AtSignal?: number;
  chandelierStop?: number;
  candleIntervalMs?: number;
  signalCandleTime?: number;
  fallbackFromTimeframe?: string;
  higherTimeframeUsed?: string;
  verifyScheduledAt?: string;
  verifiedAt?: string;
  expiredReason?: string;
  candlesElapsed?: number;
  pendingOrderId?: string;
  contractValue?: number;
  tickSize?: string;
  fundingRateAtSignal?: number;
  expiresAt?: string;
  expiryDurationHours?: number;
}

export interface TradeRecord {
  tradeId: string;
  setupId: string;
  orderId: string;
  positionId?: string;
  exchange: 'Delta';
  coin: string;
  instrumentType: 'Future' | 'Option' | 'Arbitrage';
  side: 'BUY' | 'SELL';
  entryPrice: number;
  actualFillPrice: number;
  currentPrice: number;
  tp: number;
  sl: number;
  quantity: number;
  capitalUsed: number;
  leverage: number;
  fees: number;
  funding: number;
  exitPrice?: number;
  realizedPnl: number;
  unrealizedPnl: number;
  pnlPercent: number;
  createdAt: string;
  closedAt?: string;
  status: 'OPEN' | 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'LIQUIDATED' | 'CLOSED' | 'FAILED' | 'PARTIALLY_CLOSED';
  closeReason?: 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'LIQUIDATED';
  liquidationPrice?: number;
  setupCreatedAt?: string; // Kab bana tha setup
  margin?: number; // Margin capital used
  orderType?: 'BOT' | 'EXCHANGE';
  partialProfitBooked?: boolean;
  partialProfitBookedAt?: string; // Date & time when 50% TP progress profit was booked
  partialProfitBookedPrice?: number; // Price when 50% TP progress profit was booked
  partialProfitBookedPnl?: number; // Profit amount booked at 50% TP progress
  executionType?: 'EXCHANGE_LIVE' | 'BOT_VIRTUAL';
  orderNotPlacedReason?: string; // Reason why exchange order was not placed
  tpHitAt?: string;
  slHitAt?: string;
  executionNote?: string;
  timeframe?: string;
  strategy?: string;
  whyFormed?: string;
  primaryReason?: string;
  supportingReasons?: string[];
  pcdReason?: string;
  marketBreadthAtEntry?: string;
  // Side Change Architecture Fields
  sideChangeEnabled?: boolean;
  isSideChangedOrder?: boolean;
  originalSetupSide?: 'BUY/LONG' | 'SELL/SHORT' | string;
  sideChangeSlSetting?: string;
  normalSetupSnapshot?: {
    entry: number;
    tp1: number;
    sl: number;
    direction: string;
    pnl?: number;
    pnlPercent?: number;
    status?: 'OPEN' | 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'CLOSED';
    exitPrice?: number;
    closedAt?: string;
    hitAt?: string;
  };
  exchangeOrderStatus?: 'OPEN' | 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'CLOSED';
  exchangeOrderExitPrice?: number;
  exchangeOrderClosedAt?: string;
  highestPrice?: number;
  lowestPrice?: number;
  grossPnl?: number;
  commission?: number;
  netPnl?: number;
  exchangeResponse?: any;
  tradeLogs?: Array<{ time: string; event: string; details?: string }>;
  // Dual-Strategy Exit & Trailing Management Fields
  strategyType?: 'TREND_A' | 'MEAN_REV_B';
  chandelierStop?: number;
  atrAtEntry?: number;
  ema50AtLastCheck?: number;
  candlesHeld?: number;
  lastCandleTimeEvaluated?: number;
  contractValue?: number;
  tickSize?: string;
  timeStopCandles?: number;
  orderTypeDelta?: 'limit_order' | 'market_order';
  orderFillVerified?: boolean;
  fallbackFromTimeframe?: string;
  riskUsd?: number;
  autoCloseManaged?: boolean;
  referenceTp?: number;
  referenceSl?: number;
  autoClosePartialExecuted?: boolean;
  lastExchangeSyncAt?: string;
  direction?: 'BUY/LONG' | 'SELL/SHORT';
  regimeAtEntry?: string;
  rsiAtEntry?: number;
  adxAtEntry?: number;
}

export interface OptionChainItem {
  underlying: string;
  expiry: string;
  strike: number;
  call: {
    symbol: string;
    productId: number;
    bid: number;
    ask: number;
    ltp: number;
    volume: number;
    oi: number;
    iv?: number | null;
    delta?: number | null;
    gamma?: number | null;
    vega?: number | null;
    theta?: number | null;
    contractMultiplier: number;
    takerFee: number;
  };
  put: {
    symbol: string;
    productId: number;
    bid: number;
    ask: number;
    ltp: number;
    volume: number;
    oi: number;
    iv?: number | null;
    delta?: number | null;
    gamma?: number | null;
    vega?: number | null;
    theta?: number | null;
    contractMultiplier: number;
    takerFee: number;
  };
  futuresPrice: number;
  basis: number;
}

export interface ArbitrageSetup {
  id: string; // ARBITRAGE_SETUP_ID
  coin: string;
  expiry: string;
  expiryType?: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  strike: number;
  type: 'CONVERSION' | 'REVERSAL' | 'BOX_SPREAD' | 'BASIS_CARRY' | 'SYNTHETIC_ARB' | 'CALENDAR_SPREAD';
  futureLeg: {
    symbol: string;
    side: 'BUY' | 'SELL';
    price: number;
    size: number;
  };
  callLeg: {
    symbol: string;
    side: 'BUY' | 'SELL';
    price: number;
    size: number;
  };
  putLeg: {
    symbol: string;
    side: 'BUY' | 'SELL';
    price: number;
    size: number;
  };
  grossEdge: number;
  fees: number;
  totalFees?: number;
  slippage: number;
  funding: number;
  carry: number;
  safetyBuffer: number;
  netProfit: number;
  netEdgePercent: number;
  capitalRequired: number;
  liquidityScore: number;
  isCandidate: boolean;
  status: 'ANALYZING' | 'TRADE CANDIDATE' | 'INSUFFICIENT LIQUIDITY' | 'EXECUTING' | 'EXECUTED' | 'FAILED';
  createdAt: string;
  kabSetupBanega?: string;
  executionLegsBreakdown?: Array<{
    legNumber: number;
    action: 'BUY' | 'SELL';
    instrument: 'Future' | 'Call Option' | 'Put Option';
    symbol: string;
    strike?: number;
    expiry?: string;
    price: number;
    size: number;
    reason: string;
  }>;
}

export interface BotErrorRecord {
  errorId: string;
  timestamp: string;
  severity: 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';
  module: 'API' | 'MarketData' | 'Order' | 'Bot' | 'Risk' | 'TPSL' | 'Scanner';
  subModule: string;
  functionName: string;
  exchange: 'Delta';
  market?: string;
  coin?: string;
  setupId?: string;
  orderId?: string;
  positionId?: string;
  requestId?: string;
  errorCode?: string;
  httpStatus?: number;
  deltaErrorCode?: string | number;
  errorMessage: string;
  systemMessage: string;
  inputValidation?: string;
  dataStatus: string;
  retryCount: number;
  recoveryAction: string;
  finalStatus: 'OPEN' | 'RESOLVED' | 'SUPPRESSED';
}

export interface HistoricalForensicMove {
  id: string;
  symbol: string;
  detectedAt: string;
  movePercent24h: number;
  moveMagnitudePercent?: number; // Alias for compatibility
  preMoveTrend: string;
  preMoveRsi: number;
  preMoveAdx: number;
  preMoveVolumeZScore: number;
  preMoveVolumeAcceleration?: number;
  preMoveOiChangePercent: number;
  preMoveVolatilityAtr: number;
  preMoveAtr?: number;
  preMoveCandlePattern: string;
  preMoveStructure: string;
  breakoutType: string;
  triggerPattern?: string; // e.g. "BOS Bullish + RVOL Volume Surge"
  subsequentMovePercent: number;
  durationHours: number;
  moveDurationBars?: number;
  evidenceSummary: string;
  deepRationale?: string;
  preMoveCompression?: boolean;
  
  // ADVANCED FORENSICS & RESEARCH DIMENSIONS
  kabSetupBanega: string; // "Kab setup banega" - Exact trigger conditions, ETA, and rule threshold!
  newsCatalyst?: string;
  sourceLinks?: VerifiedSourceLink[]; // Verified, clickable source links
  vwapDeviation?: string;
  openInterestDelta?: string;
  fundingRateAndTrend?: string;
  cvdAndTakerFlow?: string;
  liquidationContext?: string;
  orderFlowImbalance?: string;
  momentumDivergence?: string;
  fibPivotLevels?: string;
  btcMarketRegime?: string;
  historicalWinRate?: number;
  sampleSize?: number;
}

export interface BacktestParams {
  type?: 'Future' | 'Option' | 'Future + Option' | 'Arbitrage';
  backtestType?: 'FUTURE' | 'OPTION' | 'FUTURE_AND_OPTION' | 'ARBITRAGE';
  symbol: string; // 'ALL' or specific symbol
  timeframe?: '1m' | '2m' | '3m' | '6m' | '1y' | '2y';
  timeRange?: '1m' | '2m' | '3m' | '6m' | '1y' | '2y';
  useSmartBotScanData: boolean;
  initialCapital: number;
  riskRewardMin: number;
}

export interface BacktestResult {
  totalSetups: number;
  wins: number;
  losses: number;
  winRate: number;
  grossPnl: number;
  fees: number;
  funding: number;
  slippage: number;
  netPnl: number;
  averageWin: number;
  averageLoss: number;
  largestWin: number;
  largestLoss: number;
  profitFactor: number;
  expectancy: number;
  maxDrawdown: number;
  maxDrawdownPercent: number;
  averageHoldingTimeMinutes: number;
  consecutiveWinsMax: number;
  consecutiveLossesMax: number;
  sampleSize: number;
  trades: Array<{
    date: string;
    symbol: string;
    side: 'BUY' | 'SELL';
    entry: number;
    exit: number;
    pnl: number;
    result: 'WIN' | 'LOSS';
    pnlPercent: number;
    strategyType?: 'TREND_A' | 'MEAN_REV_B';
    exitReason?: string;
  }>;
  strategyABreakdown?: { trades: number; wins: number; winRate: number; netPnl: number };
  strategyBBreakdown?: { trades: number; wins: number; winRate: number; netPnl: number };
}

export interface BotStatusState {
  isConnected: boolean;
  connectionState: 'CONNECTED' | 'DISCONNECTED' | 'CONNECTING' | 'ERROR';
  botStatus: 'RUNNING' | 'PAUSED' | 'HALTED' | 'RECOVERING';
  lastPingMs: number;
  dataFreshnessSeconds: number;
  totalFuturesCoins: number;
  totalSetups: number;
  openSetups: number;
  triggeredSetups: number;
  openTrades: number;
  totalOrders: number;
  tpHitCount: number;
  slHitCount: number;
  runningPnl: number;
  totalCapital: number;
  usedCapital: number;
  availableCapital: number;
  reservedMargin: number;
  realizedPnl: number;
  unrealizedPnl: number;
  dailyPnl: number;
  liveExchangeBalance?: number;
  exchangeMarginUsed?: number;
  activeEnvironment: DeltaEnvironment;
  isReadMode: boolean;
  autoTradeEnabled: boolean;
  lastExchangeSyncAt?: string;
}

export type SetupTimeframe = '15m' | '30m' | '1h' | '4h' | '1d';

export interface TimeframeStats {
  timeframe: SetupTimeframe;
  label: string;
  candleMinutes: number;
  totalSetups: number;
  openSetups: number;
  triggeredSetups: number;
  tpHits: number;
  slHits: number;
  winRate: number;
  totalPnl: number;
  avgRiskReward: number;
  confluenceScore: number;
  isCurrentActive: boolean;
}

export interface ScanCoinDiagnostic {
  coin: string;
  productId?: number;
  livePrice: number;
  change24h: number;
  turnoverUsd: number;
  adx?: number;
  rsi?: number;
  zScore?: number;
  fundingRatePct?: number;
  timeframeChecked?: string;
  higherTimeframeUsed?: string;
  regime: 'TREND' | 'MEAN_REVERSION' | 'DEADZONE' | 'INSUFFICIENT_DATA' | 'SKIPPED';
  strategyChecked: string;
  status: 'SETUP_FOUND' | 'NO_SETUP_YET' | 'BLOCKED_PCD' | 'ACTIVE_POSITION' | 'COOLDOWN';
  direction?: 'BUY/LONG' | 'SELL/SHORT';
  score?: number;
  reason: string;
  missingConditions?: string[];
  checkedAt: string;
}

export interface ScanSummary {
  environment: DeltaEnvironment;
  totalFuturesUniverse: number;
  eligibleScanned: number;
  setupsFound: number;
  noSetupYetCount: number;
  blockedByPcdCount: number;
  activeOrCooldownCount: number;
  deadzoneCount: number;
  insufficientDataCount: number;
  strategyACount: number;
  strategyBCount: number;
  lastScannedAt: string;
  isScanning: boolean;
}

