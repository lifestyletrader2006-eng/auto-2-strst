import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateADXSeries,
  calculateATR,
  calculateBollingerSeries,
  calculateDonchianAt,
  calculateEMA,
  calculateRSI,
  calculateSMA,
  computeAllIndicators,
  dropUnclosedCandle,
} from '../backend/analysis/indicators.js';
import { FutureSetupEngine } from '../backend/strategies/futureSetupEngine.js';
import { RiskManager } from '../backend/risk/riskManager.js';
import { OrderManager } from '../backend/orders/orderManager.js';
import { PriceChangeDistributionEngine, isFuturesContract } from '../backend/analysis/priceChangeDistribution.js';
import { BacktestEngine } from '../backend/backtest/backtestEngine.js';
import { DeltaExchangeClient } from '../backend/exchange/deltaClient.js';
import { BotDatabase } from '../backend/database/db.js';
import { SmartBotWorker } from '../backend/bot/botWorker.js';
import { ArbitrageEngine } from '../backend/strategies/arbitrageEngine.js';
import { NewsResearchEngine } from '../backend/analysis/newsResearch.js';
import type { Candle, DeltaProduct, DeltaTicker, ExchangeConfig } from '../src/types/index.js';

function makeBaseConfig(overrides: Partial<ExchangeConfig> = {}): ExchangeConfig {
  return {
    apiKey: '',
    apiSecret: '',
    environment: 'testnet',
    isConnected: false,
    isReadMode: true,
    autoTradeEnabled: false,
    tradingCapital: 10000,
    capitalLimit: 10000,
    maxDailyLoss: 500,
    maxOpenTrades: 5,
    lotSize: 1,
    minExpectedNetProfitPercent: 1.0,
    minNetEdgePercent: 0.5,
    minRiskReward: 1.0,
    leverageMode: 'AUTOMATIC',
    manualLeverage: 10,
    tradingType: 'FUTURES_ONLY',
    paperMode: true,
    adxTrendMin: 25,
    adxMeanRevMax: 20,
    strategyARiskPercent: 1.0,
    strategyBRiskPercent: 0.5,
    maxPortfolioRiskPercent: 5.0,
    maxDailyLossPercent: 3.0,
    maxLeverageCap: 3,
    volumeMultiplier: 1.5,
    maxFundingRatePercent: 0.05,
    strategyAFixedTpR: 0,
    timeStopCandles: 12,
    doubleVerifyDelaySec: 45,
    ...overrides,
  };
}

function buildSteadyUptrendCandles(count: number, startTime: number, intervalMs: number, startPrice = 100, step = 1.0): Candle[] {
  const out: Candle[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    price += step;
    out.push({
      time: startTime + i * intervalMs,
      open: price - step * 0.4,
      high: price + step * 0.6,
      low: price - step * 0.6,
      close: price,
      volume: 1000,
    });
  }
  return out;
}

function buildLowAdxRangeCandles(count: number, startTime: number, intervalMs: number, basePrice = 100): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < count; i++) {
    // Alternating micro oscillations keep ADX well below 20
    const offset = i % 2 === 0 ? 0.4 : -0.4;
    const c = basePrice + offset;
    out.push({
      time: startTime + i * intervalMs,
      open: basePrice - offset * 0.5,
      high: basePrice + 0.8,
      low: basePrice - 0.8,
      close: c,
      volume: 1000,
    });
  }
  return out;
}

const btcProduct: DeltaProduct = {
  id: 139,
  symbol: 'BTCUSD',
  description: 'BTC Perpetual',
  contract_type: 'perpetual_future',
  underlying_asset: { symbol: 'BTC' },
  quoting_asset: { symbol: 'USD' },
  settling_asset: { symbol: 'USD' },
  tick_size: '0.5',
  contract_value: '0.001',
};

function makeTicker(symbol: string, price: number, fundingRate = 0.0001): DeltaTicker {
  return {
    symbol,
    product_id: 139,
    close: price,
    mark_price: price,
    index_price: price,
    high: price * 1.02,
    low: price * 0.98,
    volume: 50000,
    turnover: 5000000,
    open_interest: 10000,
    funding_rate: fundingRate,
    quotes: {
      best_bid_price: String(price - 0.5),
      best_bid_size: '10',
      best_ask_price: String(price + 0.5),
      best_ask_size: '10',
    },
    price_change_percent_24h: 1.5,
  };
}

test('1. Closed-Candle Dropping & Exact Indicator Formulas', () => {
  const tfMs = 60 * 60 * 1000;
  const baseTime = 1700000000000;
  const raw = buildSteadyUptrendCandles(30, baseTime, tfMs, 100, 1);
  const lastCandle = raw[raw.length - 1];

  // Still open -> last candle MUST be dropped
  const dropped = dropUnclosedCandle(raw, tfMs, lastCandle.time + tfMs - 10000);
  assert.equal(dropped.length, 29, 'Unclosed candle must be excluded');

  // Fully closed -> all 30 retained
  const kept = dropUnclosedCandle(raw, tfMs, lastCandle.time + tfMs + 5000);
  assert.equal(kept.length, 30, 'Closed candle must be retained');

  // Exact EMA seeded with SMA(N)
  const seq = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
  const ema5 = calculateEMA(seq, 5);
  assert.equal(ema5[4], 12, 'EMA(5) at index 4 must equal SMA([10..14]) = 12');
  const expectedIdx5 = (2 / 6) * 15 + (1 - 2 / 6) * 12;
  assert.ok(Math.abs(ema5[5] - expectedIdx5) < 1e-9);

  // Donchian(20) strictly excludes current bar
  const don = calculateDonchianAt(kept, 29, 20);
  assert.ok(don.upper < kept[29].high, 'Donchian upper at index 29 must exclude bar 29 high');

  // Bollinger & Z-Score exact identity
  const closes = kept.map((c) => c.close);
  const bb = calculateBollingerSeries(closes, 20, 2);
  const sma = calculateSMA(closes, 20);
  assert.ok(Math.abs(bb[29].middle - sma[29]) < 1e-9);
  const recomputedZ = (closes[29] - bb[29].middle) / bb[29].stdDev;
  assert.ok(Math.abs(bb[29].zScore - recomputedZ) < 1e-9);

  // Suite check
  const suite = computeAllIndicators(kept);
  assert.ok(suite.atr > 0);
  assert.ok(suite.rsi > 70, 'Steady uptrend RSI must be > 70');
  assert.ok(suite.adx > 25, 'Steady uptrend ADX must be > 25');
});

test('2. Strategy A (Trend Following) Long Signal + Funding Guard + Trailing Exit Design', () => {
  const engine = new FutureSetupEngine();
  const h4Ms = 4 * 60 * 60 * 1000;
  const d1Ms = 24 * 60 * 60 * 1000;
  const endNow = 1710000000000;

  const d1Candles = buildSteadyUptrendCandles(260, endNow - 270 * d1Ms, d1Ms, 30000, 120);
  const h4Candles = buildSteadyUptrendCandles(310, endNow - 320 * h4Ms, h4Ms, 40000, 35);
  // Make the final 4H candle a strong volume Donchian breakout
  const last4h = h4Candles[h4Candles.length - 1];
  last4h.close += 150;
  last4h.high = last4h.close + 20;
  last4h.volume = 3000; // > 1.5x 1000

  const cfg = makeBaseConfig();
  const setup = engine.evaluateDualStrategy(
    btcProduct,
    makeTicker('BTCUSD', last4h.close, 0.0001), // 0.01% <= 0.05%
    { '1d': d1Candles, '4h': h4Candles },
    cfg,
    endNow
  );

  assert.ok(setup, 'Strategy A Long setup must be produced');
  assert.equal(setup.strategyType, 'TREND_A');
  assert.equal(setup.direction, 'BUY/LONG');
  assert.equal(setup.tp1, 0, 'Strategy A must have tp1 === 0 by default (Chandelier + EMA50 trailing)');
  assert.ok(setup.sl < setup.entryPrice, 'SL must be below entry for Long');
  assert.ok((setup.adxAtSignal || 0) >= 25, 'ADX must be >= 25');
  assert.ok((setup.chandelierStop || 0) >= setup.sl);

  // Crowded positive funding (0.12% > 0.05%) MUST reject Long
  const blockedByFunding = engine.evaluateDualStrategy(
    btcProduct,
    makeTicker('BTCUSD', last4h.close, 0.12),
    { '1d': d1Candles, '4h': h4Candles },
    cfg,
    endNow
  );
  assert.equal(blockedByFunding, null, 'Extreme crowded funding rate must reject Strategy A Long');
});

test('3. Strategy B (Mean Reversion) Long & Short + ADX Deadzone (20..25)', () => {
  const engine = new FutureSetupEngine();
  const h1Ms = 60 * 60 * 1000;
  const endNow = 1710000000000;

  // Build 310 low-ADX oscillating candles around 100
  const h1Long = buildLowAdxRangeCandles(310, endNow - 320 * h1Ms, h1Ms, 100);
  // Single sharp mean-reversion flush at bar 308 keeps ADX <= 20 while driving RSI(14) < 30 & Z <= -2
  h1Long[308] = {
    time: h1Long[308].time,
    open: 99.6,
    high: 99.8,
    low: 92.2,
    close: 92.5,
    volume: 1200,
  };
  // Confirmation candle closes just back inside Lower BB so R:R to SMA20 >= 1.0
  h1Long[309] = {
    time: h1Long[309].time,
    open: 92.8,
    high: 96.15,
    low: 92.7,
    close: 96.05,
    volume: 1100,
  };

  const adxCheck = calculateADXSeries(h1Long, 14).adx[309];
  const rsiPrev = calculateRSI(h1Long.map((c) => c.close), 14)[308];
  assert.ok(adxCheck <= 20, `Expected low ADX <= 20, got ${adxCheck}`);
  assert.ok(rsiPrev < 30, `Expected prev RSI < 30, got ${rsiPrev}`);

  const mrLong = engine.evaluateDualStrategy(
    { ...btcProduct, symbol: 'SOLUSD', tick_size: '0.01', contract_value: '0.1' },
    makeTicker('SOLUSD', 96.05),
    { '1h': h1Long },
    makeBaseConfig(),
    endNow
  );
  assert.ok(mrLong, 'Strategy B Long snapback must trigger');
  assert.equal(mrLong.strategyType, 'MEAN_REV_B');
  assert.equal(mrLong.direction, 'BUY/LONG');
  assert.ok(mrLong.tp1 > mrLong.entryPrice, 'Strategy B Long TP must be SMA20 above entry');
  assert.ok(mrLong.riskReward >= 1.0, 'Strategy B R:R must be >= 1.0');

  // Mirror Short check
  const h1Short = buildLowAdxRangeCandles(310, endNow - 320 * h1Ms, h1Ms, 100);
  h1Short[308] = {
    time: h1Short[308].time,
    open: 100.4,
    high: 107.8,
    low: 100.2,
    close: 107.5,
    volume: 1200,
  };
  h1Short[309] = {
    time: h1Short[309].time,
    open: 107.2,
    high: 107.3,
    low: 103.85,
    close: 103.95,
    volume: 1100,
  };
  const mrShort = engine.evaluateDualStrategy(
    { ...btcProduct, symbol: 'SOLUSD', tick_size: '0.01', contract_value: '0.1' },
    makeTicker('SOLUSD', 103.95),
    { '1h': h1Short },
    makeBaseConfig(),
    endNow
  );
  assert.ok(mrShort, 'Strategy B Short snapback must trigger');
  assert.equal(mrShort.strategyType, 'MEAN_REV_B');
  assert.equal(mrShort.direction, 'SELL/SHORT');
  assert.ok(mrShort.tp1 < mrShort.entryPrice, 'Strategy B Short TP must be SMA20 below entry');

  // Deadzone test: if adxMeanRevMax is 0 and adxTrendMin is 90, 20..25 ADX range produces null
  const deadzoneSetup = engine.evaluateDualStrategy(
    { ...btcProduct, symbol: 'SOLUSD', tick_size: '0.01', contract_value: '0.1' },
    makeTicker('SOLUSD', 96.05),
    { '1h': h1Long },
    makeBaseConfig({ adxTrendMin: 90, adxMeanRevMax: 1 }),
    endNow
  );
  assert.equal(deadzoneSetup, null, 'Regime deadzone must return null');
});

test('4. Auto Timeframe Fallback (4H -> 1H)', () => {
  const engine = new FutureSetupEngine();
  const h1Ms = 60 * 60 * 1000;
  const d1Ms = 24 * 60 * 60 * 1000;
  const endNow = 1710000000000;

  const d1 = buildSteadyUptrendCandles(260, endNow - 270 * d1Ms, d1Ms, 30000, 120);
  const shortH4 = buildSteadyUptrendCandles(80, endNow - 90 * 4 * h1Ms, 4 * h1Ms, 40000, 35); // < 300!
  const fullH1 = buildSteadyUptrendCandles(310, endNow - 320 * h1Ms, h1Ms, 40000, 15);
  fullH1[309].close += 80;
  fullH1[309].high = fullH1[309].close + 10;
  fullH1[309].volume = 3000;

  const setup = engine.evaluateDualStrategy(
    btcProduct,
    makeTicker('BTCUSD', fullH1[309].close, 0.0001),
    { '1d': d1, '4h': shortH4, '1h': fullH1 },
    makeBaseConfig(),
    endNow
  );

  assert.ok(setup, 'Should fall back from insufficient 4H (<300) to 1H (>=300)');
  assert.equal(setup.timeframe, '1h');
  assert.equal(setup.fallbackFromTimeframe, '4h');
});

test('5. Risk Manager: Uniform Lot Size, Equity Risk Fallback, Leverage Modes & Portfolio Limits', () => {
  const risk = new RiskManager();
  const cfgFallback = makeBaseConfig({
    tradingCapital: 10000,
    lotSize: 0, // 0 triggers equity risk sizing fallback
    strategyARiskPercent: 1.0, // $100 risk
    strategyBRiskPercent: 0.5, // $50 risk
    leverageMode: 'AUTOMATIC',
    maxLeverageCap: 3,
    manualLeverage: 10, // capped to 3x in AUTOMATIC mode
    maxOpenTrades: 5,
    maxPortfolioRiskPercent: 5.0,
    maxDailyLossPercent: 3.0, // $300
    maxDailyLoss: 500, // min($300, $500) = $300
  });

  const setupA: any = {
    id: 'ST_A_1',
    coin: 'BTCUSD',
    entryPrice: 50000,
    sl: 49500, // stopDistance = $500 -> baseQty = $100 / $500 = 0.2 BTC = 200 contracts (cv=0.001)
    tp1: 0,
    riskReward: 0,
    strategyType: 'TREND_A',
    tickSize: '0.5',
  };

  const resFallback = risk.validateTrade(setupA, cfgFallback, [], 0, 10000, 100, btcProduct, false);
  assert.equal(resFallback.allowed, true);
  assert.equal(resFallback.calculatedLeverage, 3, 'AUTOMATIC leverage must be capped at maxLeverageCap = 3x');
  assert.equal(resFallback.calculatedQuantity, 200, 'When lotSize=0, 0.2 BTC / 0.001 contract_value = 200 contracts');
  assert.equal(resFallback.calculatedRiskUsd, 100, '200 * 0.001 * $500 = $100 exact risk');

  // Configured lotSize > 0 must be enforced uniformly regardless of equity/stop distance
  const cfgFixedLot = makeBaseConfig({
    ...cfgFallback,
    lotSize: 5,
    leverageMode: 'MANUAL',
    manualLeverage: 10,
  });
  const resFixedLot = risk.validateTrade(setupA, cfgFixedLot, [], 0, 10000, 100, btcProduct, false);
  assert.equal(resFixedLot.allowed, true);
  assert.equal(resFixedLot.calculatedQuantity, 5, 'Configured lotSize=5 must apply directly');
  assert.equal(resFixedLot.calculatedLeverage, 10, 'MANUAL leverage must apply exact manualLeverage=10x');

  // 3% daily loss circuit breaker ($300 on $10,000)
  const blockedDaily = risk.validateTrade(setupA, cfgFallback, [], 305, 10000, 100, btcProduct, false);
  assert.equal(blockedDaily.allowed, false);
  assert.ok(blockedDaily.blockReason?.includes('MAX DAILY LOSS'));

  // 5% max portfolio risk cap ($500 on $10,000)
  const existingRiskTrades: any[] = [
    { coin: 'ETHUSD', status: 'OPEN', riskUsd: 250, capitalUsed: 1000 },
    { coin: 'SOLUSD', status: 'OPEN', riskUsd: 220, capitalUsed: 1000 },
  ];
  const blockedPortfolio = risk.validateTrade(setupA, cfgFallback, existingRiskTrades, 0, 10000, 100, btcProduct, false);
  assert.equal(blockedPortfolio.allowed, false);
  assert.ok(blockedPortfolio.blockReason?.includes('MAX PORTFOLIO RISK'));
});

test('6. Double Verify, Setup Expiration & Closed-Candle Trailing / TimeStop Exits', () => {
  const engine = new FutureSetupEngine();
  const h1Ms = 60 * 60 * 1000;
  const endNow = 1710000000000;
  const steadyUp = buildSteadyUptrendCandles(60, endNow - 65 * h1Ms, h1Ms, 100, 1);

  const setup: any = {
    id: 'ST_VERIFY',
    coin: 'SOLUSD',
    direction: 'BUY/LONG',
    entryPrice: 150,
    sl: 145,
    tp1: 0,
    atrAtSignal: 2.0,
    strategyType: 'TREND_A',
    timeframe: '1h',
    candleIntervalMs: h1Ms,
    signalCandleTime: endNow - 3 * h1Ms,
    createdAt: new Date(endNow - 3 * h1Ms).toISOString(),
  };

  // Drift <= 0.3 * ATR (0.6) passes
  const passVerify = engine.verifyPendingSetup(setup, 150.4, steadyUp, makeBaseConfig());
  assert.equal(passVerify.passed, true);

  // Drift > 0.3 * ATR fails
  const failVerify = engine.verifyPendingSetup(setup, 151.0, steadyUp, makeBaseConfig());
  assert.equal(failVerify.passed, false);

  // Setup must NOT expire prematurely at 3h for 1h timeframe (fixed wait = 12h)
  const midWaitRes = engine.checkSetupExpiration(setup, 150.2, steadyUp, makeBaseConfig(), endNow);
  assert.equal(midWaitRes.expired, false, '1h setup must wait full 12h window before expiring');

  // Setup MUST expire once fixed 12h wait window elapses
  const after12h = new Date(setup.createdAt).getTime() + 12 * 60 * 60 * 1000 + 1000;
  const expRes = engine.checkSetupExpiration(setup, 150.2, steadyUp, makeBaseConfig(), after12h);
  assert.equal(expRes.expired, true);
  assert.ok(expRes.reason?.includes('EXPIRED'));

  // Strategy B Time Stop at 12 closed candles
  const mrTrade: any = {
    tradeId: 'MR_TIME_STOP',
    coin: 'SOLUSD',
    side: 'BUY',
    entryPrice: 100,
    sl: 95,
    tp: 106,
    strategyType: 'MEAN_REV_B',
    candlesHeld: 11,
    timeStopCandles: 12,
    createdAt: new Date(endNow - 15 * h1Ms).toISOString(),
    lastCandleTimeEvaluated: steadyUp[steadyUp.length - 2].time,
  };
  const tsExit = engine.evaluateOpenTradeClosedCandle(mrTrade, steadyUp, makeBaseConfig());
  assert.equal(tsExit.shouldExit, true);
  assert.equal(tsExit.exitReason, 'TIME_STOP');

  // Strategy A Chandelier profit-only trailing & EMA50 exit
  const trendTrade: any = {
    tradeId: 'TREND_CHAND',
    coin: 'SOLUSD',
    side: 'BUY',
    entryPrice: 110,
    sl: 104,
    tp: 0,
    chandelierStop: 104,
    strategyType: 'TREND_A',
    candlesHeld: 2,
    createdAt: new Date(endNow - 10 * h1Ms).toISOString(),
    lastCandleTimeEvaluated: steadyUp[steadyUp.length - 2].time,
  };
  const chRes = engine.evaluateOpenTradeClosedCandle(trendTrade, steadyUp, makeBaseConfig());
  assert.equal(chRes.shouldExit, false);
  assert.ok((chRes.newSl || 0) > trendTrade.sl, 'Chandelier stop must trail upward in profit direction');

  // Force close below EMA50 on final candle -> EMA50_EXIT
  const breakdownCandles = [...steadyUp];
  const last = { ...breakdownCandles[breakdownCandles.length - 1], close: 105, low: 104 };
  breakdownCandles[breakdownCandles.length - 1] = last;
  const emaExit = engine.evaluateOpenTradeClosedCandle(trendTrade, breakdownCandles, makeBaseConfig());
  assert.equal(emaExit.shouldExit, true);
  assert.equal(emaExit.exitReason, 'EMA50_EXIT');
});

test('7. Side Change Inversion with tp1 === 0 & OrderManager Lifecycle Guard', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test-'));
  const db = new BotDatabase(tmpDir);
  const worker = new SmartBotWorker(db);
  const om = new OrderManager();

  // Execute Strategy A setup (tp1 = 0) with Side Change ON in Paper Mode
  db.updateConfig(makeBaseConfig({ sideChangeEnabled: true, sideChangeSlMode: 'SL', paperMode: true }));
  const setupA: any = {
    id: `ST_SIDE_${Date.now()}`,
    coin: 'BTCUSD',
    exchange: 'Delta',
    instrumentType: 'Future',
    direction: 'BUY/LONG',
    currentPrice: 60000,
    triggerPrice: 60000,
    entryPrice: 60000,
    tp1: 0, // Trailing Strategy A has tp1 = 0!
    sl: 59000,
    atrAtSignal: 400,
    distanceToTrigger: 0,
    distanceToTriggerPercent: 0,
    expectedMovePercent: 2,
    riskPercent: 1.6,
    rewardPercent: 2,
    riskReward: 0,
    score: 82,
    historicalProbability: 0,
    sampleSize: 300,
    confidence: 80,
    reason: 'Trend A Breakout',
    historicalEvidence: 'Closed candles',
    indicatorConfirmations: {
      trend: 'UPTREND',
      rsi: 60,
      macd: 'N/A',
      adx: 30,
      volumeProfile: '2.0x',
      volatility: 'ATR 400',
      pattern: 'Donchian(20)',
      marketStructure: '4H',
    },
    status: 'TRIGGERED',
    createdAt: new Date().toISOString(),
    productId: 139,
    timeframe: '4h',
    strategy: 'Strategy A: Trend Following',
    strategyType: 'TREND_A',
    contractValue: 0.001,
    tickSize: '0.5',
  };

  const execRes = await worker.executeSetupTrade(setupA, true, 'BOT');
  assert.equal(execRes.success, true);

  const savedTrade = db.getTrades().find((t) => t.setupId === setupA.id);
  assert.ok(savedTrade, 'Side-changed paper trade must be saved');
  assert.equal(savedTrade.side, 'SELL', 'Side Change must invert BUY/LONG -> SELL');
  assert.equal(savedTrade.isSideChangedOrder, true);
  assert.equal(savedTrade.tp, 59000, 'Side-changed TP uses original SL');
  assert.ok(savedTrade.sl > savedTrade.entryPrice, 'Side-changed SELL must have valid synthetic SL > entry even when original tp1 === 0');

  // Verify OrderManager does NOT trigger false TP_HIT when tp === 0
  const trailTrade: any = {
    tradeId: 'TRAIL_ZERO_TP',
    coin: 'BTCUSD',
    side: 'BUY',
    entryPrice: 60000,
    actualFillPrice: 60000,
    currentPrice: 65000,
    tp: 0,
    sl: 59000,
    quantity: 100,
    contractValue: 0.001,
    leverage: 3,
    status: 'OPEN',
    realizedPnl: 0,
  };
  const monRes = await om.monitorTradeLifecycle(trailTrade, 68000, new DeltaExchangeClient({ apiKey: '', apiSecret: '', environment: 'testnet' }), () => {}, { tpProgressEnabled: true });
  assert.equal(monRes.trade.status, 'OPEN', 'Trade with tp === 0 must remain OPEN on upside move (no false TP_HIT)');
  assert.equal(monRes.actionTaken, undefined);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('8. Futures-Only Price Change Distribution Filter (Global & India Contracts)', () => {
  assert.equal(isFuturesContract('perpetual_futures', 'BTCUSD'), true);
  assert.equal(isFuturesContract('perpetual_future', 'ETHUSD'), true);
  assert.equal(isFuturesContract('futures', 'BTCUSD-280326'), true);
  assert.equal(isFuturesContract('spot', 'BTC_USDT'), false);
  assert.equal(isFuturesContract('move_options', 'MV-BTC-65000-280326'), false);
  assert.equal(isFuturesContract('binary_call_options', 'B-C-BTC-65000-280326'), false);
  assert.equal(isFuturesContract('call_options', 'C-BTC-70000-280326'), false);

  const mixedTickers: any[] = [
    { symbol: 'BTCUSD', contract_type: 'perpetual_futures', close: 65000, price_change_percent_24h: 3.2, volume: 1000 },
    { symbol: 'ETHUSD', contract_type: 'perpetual_futures', close: 3200, price_change_percent_24h: -2.1, volume: 800 },
    { symbol: 'BTC_USDT', contract_type: 'spot', close: 65010, price_change_percent_24h: 3.1, volume: 500 },
    { symbol: 'MV-BTC-65000-280326', contract_type: 'move_options', close: 900, price_change_percent_24h: 12, volume: 20 },
    { symbol: 'B-C-BTC-65000-280326', contract_type: 'binary_call_options', close: 0.5, price_change_percent_24h: 8, volume: 15 },
    { symbol: 'C-BTC-70000-280326', contract_type: 'call_options', close: 400, price_change_percent_24h: 45, volume: 10 },
    { symbol: 'P-ETH-3000-280326', contract_type: 'put_options', close: 120, price_change_percent_24h: -30, volume: 5 },
  ];

  const futuresProducts: any[] = [
    { id: 1, symbol: 'BTCUSD', contract_type: 'perpetual_futures', trading_status: 'operational' },
    { id: 2, symbol: 'ETHUSD', contract_type: 'perpetual_futures', trading_status: 'operational' },
  ];

  const futuresOnly = PriceChangeDistributionEngine.filterFuturesTickers(mixedTickers, futuresProducts);
  assert.equal(futuresOnly.length, 2, 'Spot, Move, Binary, and Call/Put options must be excluded from PCD');
  assert.deepEqual(
    futuresOnly.map((t) => t.symbol),
    ['BTCUSD', 'ETHUSD']
  );

  const pcd = new PriceChangeDistributionEngine();
  const state = pcd.computeDistribution(mixedTickers, futuresProducts);
  assert.equal(state.totalCoins, futuresProducts.length, 'PCD totalCoins must match operational futures universe count');
});

test('9. BacktestEngine Dual-Strategy Simulation & Exchange PnL Helper', () => {
  const bt = new BacktestEngine();
  const h1Ms = 60 * 60 * 1000;
  const h4Ms = 4 * h1Ms;
  const d1Ms = 24 * h1Ms;
  const endNow = 1710000000000;

  const d1 = buildSteadyUptrendCandles(280, endNow - 280 * d1Ms, d1Ms, 30000, 100);
  const h4 = buildSteadyUptrendCandles(340, endNow - 340 * h4Ms, h4Ms, 40000, 30);
  h4[305].close += 160;
  h4[305].high = h4[305].close + 20;
  h4[305].volume = 3500;
  // Next candle pulls back to limit entry then climbs
  h4[306].low = h4[305].close - 5;
  h4[306].close = h4[305].close + 200;

  const h1 = buildLowAdxRangeCandles(340, endNow - 340 * h1Ms, h1Ms, 100);

  const result = bt.runBacktest(
    {
      backtestType: 'FUTURE',
      symbol: 'BTCUSD',
      timeRange: '1m',
      useSmartBotScanData: false,
      initialCapital: 10000,
      riskRewardMin: 1.0,
    },
    { BTCUSD: h1 },
    [],
    makeBaseConfig(),
    { BTCUSD: { '1d': d1, '4h': h4, '1h': h1 } }
  );

  assert.ok(result.strategyABreakdown, 'Backtest must include Strategy A breakdown');
  assert.ok(result.strategyBBreakdown, 'Backtest must include Strategy B breakdown');
  assert.ok(result.totalSetups >= 0);

  const pnlCalc = SmartBotWorker.calculateExchangePnl({
    margin: '100.0',
    unrealized_pnl: '120.0',
  });
  assert.equal(pnlCalc.unrealizedPnl, 120);
  assert.equal(pnlCalc.pnlPercent, 120);
});

test('10. Dual-Strategy Diagnostics (Setup Found vs Abhi Nahi Mila) & Environment Cache Reset', async () => {
  const engine = new FutureSetupEngine();
  const h4Ms = 4 * 60 * 60 * 1000;
  const d1Ms = 24 * 60 * 60 * 1000;
  const endNow = 1710000000000;

  // Case A: Insufficient candles diagnostic
  const insuffRes = engine.evaluateDualStrategyWithDiagnostics(
    btcProduct,
    makeTicker('BTCUSD', 65000),
    { '1d': [], '4h': [], '1h': [], '15m': [] },
    makeBaseConfig(),
    endNow
  );
  assert.equal(insuffRes.setup, null);
  assert.equal(insuffRes.diagnostic.status, 'NO_SETUP_YET');
  assert.equal(insuffRes.diagnostic.regime, 'INSUFFICIENT_DATA');
  assert.ok(insuffRes.diagnostic.reason.length > 0);

  // Case B: High ADX (>=25) without volume surge / breakout -> TREND_A NO_SETUP_YET reason
  const d1 = buildSteadyUptrendCandles(260, endNow - 270 * d1Ms, d1Ms, 30000, 120);
  const h4NoBreak = buildSteadyUptrendCandles(310, endNow - 320 * h4Ms, h4Ms, 40000, 35);
  h4NoBreak[309].volume = 500; // below 1.5x avg volume
  h4NoBreak[309].close = h4NoBreak[308].close - 10; // no Donchian upper breakout
  const noSetupTrend = engine.evaluateDualStrategyWithDiagnostics(
    btcProduct,
    makeTicker('BTCUSD', h4NoBreak[309].close, 0.0001),
    { '1d': d1, '4h': h4NoBreak },
    makeBaseConfig(),
    endNow
  );
  assert.equal(noSetupTrend.setup, null);
  assert.equal(noSetupTrend.diagnostic.status, 'NO_SETUP_YET');
  assert.equal(noSetupTrend.diagnostic.regime, 'TREND');
  assert.ok(noSetupTrend.diagnostic.strategyChecked.includes('Strategy A'));
  assert.ok(noSetupTrend.diagnostic.reason.includes('Strategy A'));

  // Case C: Deadzone diagnostic (ADX strictly between adxMeanRevMax=1 and adxTrendMin=105)
  const deadzoneRes = engine.evaluateDualStrategyWithDiagnostics(
    btcProduct,
    makeTicker('BTCUSD', h4NoBreak[309].close, 0.0001),
    { '1d': d1, '4h': h4NoBreak },
    makeBaseConfig({ adxTrendMin: 105, adxMeanRevMax: 1 }),
    endNow
  );
  assert.equal(deadzoneRes.setup, null);
  assert.equal(deadzoneRes.diagnostic.regime, 'DEADZONE');

  // Case D: Environment switch resets stale cache on SmartBotWorker
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-env-reset-'));
  const db = new BotDatabase(tmpDir);
  db.updateConfig(makeBaseConfig({ environment: 'production' }));
  const worker = new SmartBotWorker(db);
  (worker as any).products = [{ id: 1, symbol: 'BTCUSD', contract_type: 'perpetual_futures', trading_status: 'operational' }];
  (worker as any).liveTickers.set('BTCUSD', makeTicker('BTCUSD', 65000));
  worker.updateCredentialsAndConfig({ environment: 'india' });
  assert.equal(worker.getProducts().length, 0, 'Environment change must clear stale products cache');
  assert.equal(worker.getTickers().length, 0, 'Environment change must clear stale tickers cache');
  assert.equal(worker.getPriceChangeDistributionState().totalCoins, 0, 'Environment change must reset PCD cache');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('11. Full-Universe Scan (>45 Coins) & Terminal Setup Non-Locking', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-full-scan-test-'));
  const db = new BotDatabase(tmpDir);
  db.updateConfig(makeBaseConfig({ universeMinTurnoverUsd: 0, universeMaxSpreadPercent: 0, universeMinAgeDays: 0 }));

  // 1) Terminal setup (EXPIRED) must NOT lock entry/sl of a fresh setup on the same (coin, tf)
  const oldExpired: any = {
    id: 'OLD_EXP_1',
    coin: 'BTCUSD',
    exchange: 'Delta',
    instrumentType: 'Future',
    direction: 'BUY/LONG',
    currentPrice: 60000,
    triggerPrice: 60000,
    entryPrice: 60000,
    tp1: 0,
    sl: 58500,
    distanceToTrigger: 0,
    distanceToTriggerPercent: 0,
    expectedMovePercent: 2,
    riskPercent: 2.5,
    rewardPercent: 0,
    riskReward: 0,
    score: 80,
    historicalProbability: 0,
    sampleSize: 300,
    confidence: 80,
    reason: 'Expired old signal',
    historicalEvidence: 'Closed candles',
    indicatorConfirmations: { trend: 'UP', rsi: 60, macd: 'N/A', adx: 30, volumeProfile: '2x', volatility: 'ATR', pattern: 'Donchian', marketStructure: '4H' },
    status: 'EXPIRED',
    createdAt: '2026-01-01T00:00:00.000Z',
    productId: 139,
    timeframe: '4h',
    strategyType: 'TREND_A',
  };
  db.saveSetup(oldExpired);

  const freshNew: any = {
    ...oldExpired,
    id: 'NEW_FRESH_2',
    direction: 'SELL/SHORT',
    entryPrice: 72000,
    triggerPrice: 72000,
    sl: 73500,
    status: 'WATCHING',
    createdAt: '2026-02-01T00:00:00.000Z',
    reason: 'Fresh signal',
  };
  db.saveSetup(freshNew);

  const btc4h = db.getSetups().find((s) => s.coin === 'BTCUSD' && s.timeframe === '4h');
  assert.ok(btc4h, 'Fresh BTCUSD 4h setup must exist');
  assert.equal(btc4h.id, 'NEW_FRESH_2', 'Terminal EXPIRED setup must NOT keep its old id');
  assert.equal(btc4h.entryPrice, 72000, 'Terminal EXPIRED setup must NOT lock new entryPrice');
  assert.equal(btc4h.sl, 73500, 'Terminal EXPIRED setup must NOT lock new sl');
  assert.equal(btc4h.direction, 'SELL/SHORT', 'Terminal EXPIRED setup must NOT lock old direction');

  // 2) Full-universe scan must evaluate ALL 60 operational futures (no 45-coin cap)
  const worker = new SmartBotWorker(db);
  const mockProducts: DeltaProduct[] = Array.from({ length: 60 }, (_, idx) => ({
    id: 1000 + idx,
    symbol: `COIN${idx}USD`,
    description: `Coin ${idx} Perpetual`,
    contract_type: 'perpetual_futures',
    underlying_asset: { symbol: `COIN${idx}` },
    quoting_asset: { symbol: 'USD' },
    settling_asset: { symbol: 'USD' },
    tick_size: '0.01',
    contract_value: '1',
    trading_status: 'operational',
  }));
  (worker as any).products = mockProducts;
  for (let idx = 0; idx < 60; idx++) {
    (worker as any).liveTickers.set(`COIN${idx}USD`, {
      ...makeTicker(`COIN${idx}USD`, 100 + idx),
      turnover: (60 - idx) * 10000,
    });
  }
  // Stub candle fetcher so test runs offline in <50ms
  (worker as any).fetchClosedCandlesForTf = async () => [];

  await worker.scanAndCreateSetups(false);
  const summary = worker.getScanSummary();
  assert.equal(summary.totalFuturesUniverse, 60);
  assert.equal(summary.eligibleScanned, 60, 'Scanner must process all 60 coins without a 45-coin truncation');
  assert.equal(worker.getScanDiagnostics().length, 60);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('12. OrderManager 1-Contract Partial TP Guard & Recovery contractValue Accuracy', async () => {
  const om = new OrderManager();
  const client = new DeltaExchangeClient({ apiKey: '', apiSecret: '', environment: 'testnet' });

  // 1-contract trade at >50% progress to TP must NOT book phantom partial profit while staying qty=1
  const singleLotTrade: any = {
    tradeId: 'SINGLE_LOT',
    coin: 'SOLUSD',
    side: 'BUY',
    entryPrice: 100,
    actualFillPrice: 100,
    currentPrice: 106,
    tp: 110,
    sl: 95,
    quantity: 1,
    contractValue: 1,
    leverage: 3,
    status: 'OPEN',
    realizedPnl: 0,
  };
  const singleRes = await om.monitorTradeLifecycle(singleLotTrade, 106, client, () => {}, { tpProgressEnabled: true, tpProgressTriggerPercent: 50, tpProgressBookPercent: 30 });
  assert.equal(singleRes.trade.quantity, 1);
  assert.equal(singleRes.trade.realizedPnl, 0, 'Single-contract position must not generate phantom partial realized PnL');
  assert.equal(singleRes.actionTaken, undefined);

  // 10-contract trade at >50% progress to TP books 3 integer contracts cleanly -> remaining 7
  const multiLotTrade: any = { ...singleLotTrade, tradeId: 'MULTI_LOT', quantity: 10 };
  const multiRes = await om.monitorTradeLifecycle(multiLotTrade, 106, client, () => {}, { tpProgressEnabled: true, tpProgressTriggerPercent: 50, tpProgressBookPercent: 30 });
  assert.equal(multiRes.actionTaken, 'PARTIAL_PROFIT_BOOKED');
  assert.equal(multiRes.trade.quantity, 7);
  assert.equal(multiRes.trade.realizedPnl, 18);

  // Verify reconcileAndRecoverOpenTrades applies contractValue (0.001 for BTCUSD)
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-cv-recover-test-'));
  const db = new BotDatabase(tmpDir);
  db.saveTrade({
    tradeId: 'TRD_BTC_CV',
    setupId: 'STP_BTC_CV',
    orderId: 'BOT_VIRTUAL_1',
    exchange: 'Delta',
    coin: 'BTCUSD',
    instrumentType: 'Future',
    side: 'BUY',
    entryPrice: 60000,
    actualFillPrice: 60000,
    currentPrice: 61000,
    tp: 65000,
    sl: 58000,
    quantity: 100,
    contractValue: 0.001,
    capitalUsed: 2000,
    leverage: 3,
    fees: 0,
    funding: 0,
    realizedPnl: 0,
    unrealizedPnl: 0,
    pnlPercent: 0,
    createdAt: new Date().toISOString(),
    status: 'OPEN',
    executionType: 'BOT_VIRTUAL',
  });
  const worker = new SmartBotWorker(db);
  // Avoid network calls inside reconcileAndRecoverOpenTrades by seeding ticker and monkey-patching getTickers
  (worker as any).products = [btcProduct];
  (worker as any).liveTickers.set('BTCUSD', makeTicker('BTCUSD', 61000));
  (worker as any).client.getTickers = async () => ({ tickers: [makeTicker('BTCUSD', 61000)], latencyMs: 10 });
  await worker.reconcileAndRecoverOpenTrades();
  const recovered = db.getTrades().find((t) => t.tradeId === 'TRD_BTC_CV');
  assert.ok(recovered);
  // 100 contracts * 0.001 BTC/contract * $1000 price move = $100 (NOT $100,000!)
  assert.equal(recovered.unrealizedPnl, 100, 'Recovered BTCUSD unrealizedPnL must multiply by contractValue 0.001');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('13. Disconnected Worker Strict Gating & clearSessionData()', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-disconnected-gate-'));
  const db = new BotDatabase(tmpDir);
  db.updateConfig(makeBaseConfig({ isConnected: false, apiKey: '', apiSecret: '' }));
  const worker = new SmartBotWorker(db);

  // Even if cached arrays exist before disconnect, disconnected getters MUST report 0 / empty
  (worker as any).products = [btcProduct];
  (worker as any).liveTickers.set('BTCUSD', makeTicker('BTCUSD', 65000));
  (worker as any).scanDiagnostics = [{ coin: 'BTCUSD', status: 'NO_SETUP_YET', reason: 'stale' }];

  const offlineStatus = worker.getStatus();
  assert.equal(offlineStatus.isConnected, false);
  assert.equal(offlineStatus.totalFuturesCoins, 0, 'Disconnected status must report 0 futures coins');
  const offlineSummary = worker.getScanSummary();
  assert.equal(offlineSummary.totalFuturesUniverse, 0, 'Disconnected scan summary must report 0 universe');
  assert.equal(offlineSummary.eligibleScanned, 0);

  // clearSessionData clears in-memory & non-active DB caches cleanly
  worker.clearSessionData();
  assert.equal(worker.getProducts().length, 0);
  assert.equal(worker.getTickers().length, 0);
  assert.equal(worker.getScanDiagnostics().length, 0);
  assert.equal(worker.getPriceChangeDistributionState().totalCoins, 0);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('14. ArbitrageEngine Requires Real Executable Bid/Ask Quotes (No Synthetic Quotes)', () => {
  const arb = new ArbitrageEngine();
  const callProd: DeltaProduct = {
    ...btcProduct,
    id: 2001,
    symbol: 'C-BTC-65000-280326',
    contract_type: 'call_options',
    strike_price: '65000',
    settlement_time: 1806235200000,
  };
  const putProd: DeltaProduct = {
    ...btcProduct,
    id: 2002,
    symbol: 'P-BTC-65000-280326',
    contract_type: 'put_options',
    strike_price: '65000',
    settlement_time: 1806235200000,
  };

  // Option tickers with close price only and empty/zero orderbook quotes MUST NOT produce fabricated arbitrage
  const incompleteCallTicker: DeltaTicker = {
    ...makeTicker('C-BTC-65000-280326', 1800),
    product_id: 2001,
    quotes: { best_bid_price: '0', best_bid_size: '0', best_ask_price: '0', best_ask_size: '0' },
  };
  const incompletePutTicker: DeltaTicker = {
    ...makeTicker('P-BTC-65000-280326', 900),
    product_id: 2002,
    quotes: { best_bid_price: '0', best_bid_size: '0', best_ask_price: '0', best_ask_size: '0' },
  };

  const emptyResults = arb.findArbitrageOpportunities(
    'BTC',
    makeTicker('BTCUSD', 65500),
    btcProduct,
    [incompleteCallTicker, incompletePutTicker],
    [callProd, putProd],
    0.1,
    1
  );
  assert.equal(emptyResults.length, 0, 'Missing bid/ask orderbook quotes must never fabricate option arbitrage');
});

test('15. 30m Timeframe Support & Accurate Signal-Close Expiration Boundary', () => {
  const engine = new FutureSetupEngine();
  const m30Ms = 30 * 60 * 1000;
  const d1Ms = 24 * 60 * 60 * 1000;
  const endNow = 1710000000000;

  const d1 = buildSteadyUptrendCandles(260, endNow - 270 * d1Ms, d1Ms, 30000, 120);
  const m30 = buildSteadyUptrendCandles(310, endNow - 320 * m30Ms, m30Ms, 40000, 18);
  const last30m = m30[m30.length - 1];
  last30m.close += 120;
  last30m.high = last30m.close + 15;
  last30m.volume = 3000;

  const setup30m = engine.evaluateDualStrategy(
    btcProduct,
    makeTicker('BTCUSD', last30m.close, 0.0001),
    { '1d': d1, '30m': m30 },
    makeBaseConfig(),
    endNow
  );
  assert.ok(setup30m, '30m timeframe must evaluate and produce valid setups');
  assert.equal(setup30m.timeframe, '30m');

  // Right at the signal candle close (endNow right after last30m close), candlesElapsed === 0 -> NOT expired
  const signalCloseMs = (setup30m.signalCandleTime || last30m.time) + m30Ms;
  const checkAtSignal = engine.checkSetupExpiration(setup30m, setup30m.entryPrice, m30, makeBaseConfig(), signalCloseMs + 1000);
  assert.equal(checkAtSignal.expired, false, 'Fresh setup at signal close must NOT expire immediately');
  assert.equal(checkAtSignal.candlesElapsed, 0);
});

test('16. Timeframe Stats Deduplicates Closed Trades Across trades[] and history[]', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-tf-dedup-'));
  const db = new BotDatabase(tmpDir);
  const worker = new SmartBotWorker(db);

  // Record a closed trade AND its matching SetupHistoryRecord (same tradeId)
  db.saveTrade({
    tradeId: 'TRD_DUP_1',
    setupId: 'STP_DUP_1',
    orderId: 'ORD_DUP_1',
    exchange: 'Delta',
    coin: 'ETHUSD',
    instrumentType: 'Future',
    side: 'BUY',
    entryPrice: 3000,
    actualFillPrice: 3000,
    currentPrice: 3150,
    tp: 3150,
    sl: 2950,
    quantity: 10,
    contractValue: 0.01,
    capitalUsed: 100,
    leverage: 3,
    fees: 0,
    funding: 0,
    realizedPnl: 15,
    unrealizedPnl: 0,
    pnlPercent: 15,
    createdAt: new Date().toISOString(),
    closedAt: new Date().toISOString(),
    status: 'TP HIT',
    timeframe: '30m',
    executionType: 'BOT_VIRTUAL',
  });
  db.saveHistory({
    id: 'HIST_DUP_1',
    tradeId: 'TRD_DUP_1',
    orderId: 'ORD_DUP_1',
    setupId: 'STP_DUP_1',
    timestamp: new Date().toISOString(),
    coin: 'ETHUSD',
    timeframe: '30m',
    direction: 'BUY/LONG',
    entryPrice: 3000,
    sl: 2950,
    tp1: 3150,
    score: 85,
    riskRewardAchieved: 3.0,
    riskReward: 3.0,
    outcome: 'TP HIT',
    realizedPnl: 15,
    pnlPercent: 15,
    openedAt: new Date().toISOString(),
    closedAt: new Date().toISOString(),
    executionType: 'BOT_VIRTUAL',
    whyFormed: 'Trend A Breakout',
    primaryReason: 'Trend A Breakout',
    supportingReasons: ['ADX > 25'],
    outcomeReason: 'Target reached',
  });

  const stats = worker.getTimeframeStats();
  const tf30m = stats.find((s: any) => s.timeframe === '30m');
  assert.ok(tf30m, '30m bucket must be present in getTimeframeStats()');
  assert.equal(tf30m.totalTrades, 1, 'Closed trade present in both trades and history must be counted ONCE, not twice');
  assert.equal(tf30m.wins, 1);
  assert.equal(tf30m.netPnl, 15);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('17. NewsResearchEngine.researchSetup() Runs Cleanly & Appends Telemetry Without Fake URLs', async () => {
  const engine = new NewsResearchEngine();
  // Seed official article only so offline unit test does not wait on external network
  (engine as any).lastFetchTime = Date.now();
  (engine as any).cachedArticles = [
    {
      sourceName: 'Delta Exchange Docs & Specs',
      title: 'Delta Exchange Perpetual Futures Margin, Funding & Settlement Rules',
      publishedAt: new Date().toISOString(),
      url: 'https://support.delta.exchange/hc/en-us/categories/360001097231-Announcements',
      sourceType: 'Official',
      evidence: 'Exchange contract reference',
    },
  ];
  (engine as any).fetchCoinSpecificHeadlines = async () => [];
  (engine as any).fetchGeminiGroundedCatalyst = async () => ({ links: [] });

  const mockSetup: any = {
    id: 'STP_RES_1',
    coin: 'SOLUSD',
    direction: 'BUY/LONG',
    entryPrice: 140,
    timeframe: '1h',
    strategyType: 'TREND_A',
    whyFormed: 'Donchian breakout on 1H',
    supportingReasons: ['ADX 31.2 confirms trend'],
  };
  const enriched = await engine.researchSetup(mockSetup, makeTicker('SOLUSD', 140));
  assert.ok(Array.isArray(enriched.sourceLinks) && enriched.sourceLinks.length >= 1);
  assert.ok(enriched.sourceLinks!.every((l) => l.url.startsWith('https://')));
  assert.ok(enriched.supportingReasons!.some((r) => r.startsWith('Live Check (SOLUSD):')));
});

test('18. Fixed Timeframe Wait Windows (15m=2h, 30m=4h, 1h=12h, 4h=36h), Instant Trigger & Fresh Re-Scan', async () => {
  const { SETUP_EXPIRY_HOURS, getSetupExpiryDurationHours } = await import('../backend/strategies/futureSetupEngine.js');
  assert.equal(SETUP_EXPIRY_HOURS['15m'], 2);
  assert.equal(SETUP_EXPIRY_HOURS['30m'], 4);
  assert.equal(SETUP_EXPIRY_HOURS['1h'], 12);
  assert.equal(SETUP_EXPIRY_HOURS['4h'], 36);
  assert.equal(getSetupExpiryDurationHours('15m'), 2);
  assert.equal(getSetupExpiryDurationHours('4h'), 36);

  const engine = new FutureSetupEngine();
  const baseCreated = 1710000000000;
  const cases: Array<{ tf: '15m' | '30m' | '1h' | '4h'; hours: number }> = [
    { tf: '15m', hours: 2 },
    { tf: '30m', hours: 4 },
    { tf: '1h', hours: 12 },
    { tf: '4h', hours: 36 },
  ];

  for (const c of cases) {
    const s: any = {
      id: `EXP_${c.tf}`,
      coin: 'SOLUSD',
      direction: 'BUY/LONG',
      entryPrice: 100,
      sl: 95,
      tp1: 0,
      timeframe: c.tf,
      status: 'WATCHING',
      createdAt: new Date(baseCreated).toISOString(),
      expiresAt: new Date(baseCreated + c.hours * 3600000).toISOString(),
    };
    const justBefore = engine.checkSetupExpiration(s, 105, [], makeBaseConfig(), baseCreated + c.hours * 3600000 - 5000);
    assert.equal(justBefore.expired, false, `${c.tf} setup must stay active right before ${c.hours}h window ends`);
    const justAfter = engine.checkSetupExpiration(s, 105, [], makeBaseConfig(), baseCreated + c.hours * 3600000 + 1000);
    assert.equal(justAfter.expired, true, `${c.tf} setup must expire strictly after ${c.hours}h window ends`);
  }

  // Verify instant trigger on price match (no PENDING_VERIFY stall) and fresh re-scan on expiry
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-instant-trigger-'));
  const db = new BotDatabase(tmpDir);
  db.updateConfig(makeBaseConfig({ isConnected: true, autoTradeEnabled: true, paperMode: true, lotSize: 2 }));
  const worker = new SmartBotWorker(db);
  (worker as any).products = [{ ...btcProduct, symbol: 'SOLUSD', tick_size: '0.01', contract_value: '0.1' }];

  // 1) Instant trigger check: price drops to entryPrice -> opens trade immediately without PENDING_VERIFY
  const watchSetup: any = {
    id: 'STP_INSTANT_1',
    coin: 'SOLUSD',
    exchange: 'Delta',
    instrumentType: 'Future',
    direction: 'BUY/LONG',
    currentPrice: 102,
    triggerPrice: 100,
    entryPrice: 100,
    tp1: 110,
    sl: 95,
    atrAtSignal: 1.5,
    distanceToTrigger: 2,
    distanceToTriggerPercent: 2,
    expectedMovePercent: 10,
    riskPercent: 5,
    rewardPercent: 10,
    riskReward: 2,
    score: 88,
    historicalProbability: 0,
    sampleSize: 300,
    confidence: 88,
    reason: 'Instant trigger test',
    historicalEvidence: 'Closed candles',
    indicatorConfirmations: { trend: 'UP', rsi: 55, macd: 'N/A', adx: 30, volumeProfile: '2x', volatility: 'ATR', pattern: 'Donchian', marketStructure: '15m' },
    status: 'WATCHING',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 2 * 3600000).toISOString(),
    expiryDurationHours: 2,
    productId: 139,
    timeframe: '15m',
    strategyType: 'MEAN_REV_B',
    contractValue: 0.1,
    tickSize: '0.01',
  };
  db.saveSetup(watchSetup);
  (worker as any).liveTickers.set('SOLUSD', makeTicker('SOLUSD', 99.9));
  await worker.monitorActiveSetups();
  const afterTrigger = db.getSetups().find((s) => s.id === 'STP_INSTANT_1');
  assert.equal(afterTrigger?.status, 'TRADE OPEN', 'Setup must immediately trigger and open trade on price match');
  assert.ok(db.getTrades().some((t) => t.setupId === 'STP_INSTANT_1' && t.status === 'OPEN'));

  // 2) Expiry triggers rescanCoinFresh
  const ethProduct: DeltaProduct = { ...btcProduct, id: 140, symbol: 'ETHUSD', tick_size: '0.1', contract_value: '0.01' };
  (worker as any).products.push(ethProduct);
  (worker as any).liveTickers.set('ETHUSD', makeTicker('ETHUSD', 3000));
  const expiredWatch: any = {
    ...watchSetup,
    id: 'STP_EXP_RESCAN',
    coin: 'ETHUSD',
    timeframe: '15m',
    status: 'WATCHING',
    hasTriggeredOnce: false,
    hasOrderPlaced: false,
    triggeredAt: undefined,
    verifiedAt: undefined,
    completedAt: undefined,
    pendingOrderId: undefined,
    createdAt: new Date(Date.now() - 3 * 3600000).toISOString(),
    expiresAt: new Date(Date.now() - 60000).toISOString(),
  };
  db.saveSetup(expiredWatch);

  let rescannedCoins: string[] = [];
  const origRescan = worker.rescanCoinFresh.bind(worker);
  (worker as any).rescanCoinFresh = async (coin: string) => {
    rescannedCoins.push(coin);
    return origRescan(coin);
  };
  (worker as any).fetchClosedCandlesForTf = async () => [];
  await worker.monitorActiveSetups();
  assert.ok(rescannedCoins.includes('ETHUSD'), 'Expired setup must trigger fresh coin re-scan');
  assert.equal(db.getSetups().find((s) => s.id === 'STP_EXP_RESCAN')?.status, 'EXPIRED');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('19. Entry-Only Exchange Orders (No TP/SL on Delta) + Auto Close Live ROE% Evaluation', async () => {
  const om = new OrderManager();
  let placeOrderCalls: any[] = [];
  let bracketOrderCalls = 0;

  const mockClient: any = {
    hasCredentials: () => true,
    changeLeverage: async () => ({ success: true }),
    placeOrder: async (payload: any) => {
      placeOrderCalls.push(payload);
      return { order: { id: 'ORD_ENTRY_ONLY_1', average_fill_price: '60000', state: 'filled', unfilled_size: 0 } };
    },
    placeBracketOrder: async () => {
      bracketOrderCalls++;
      return { order: { id: 'BRACKET_SHOULD_NOT_RUN' } };
    },
  };

  const liveConfig = makeBaseConfig({
    isConnected: true,
    isReadMode: false,
    autoTradeEnabled: true,
    paperMode: false,
    lotSize: 3,
  });

  const exec = await om.executeLiveOrder(
    {
      id: 'STP_ENTRY_ONLY',
      coin: 'BTCUSD',
      instrumentType: 'Future',
      productId: 139,
      direction: 'BUY/LONG',
      entryPrice: 60000,
      tp1: 63000,
      sl: 58500,
      timeframe: '1h',
      score: 85,
      strategyType: 'MEAN_REV_B',
      contractValue: 0.001,
      tickSize: '0.5',
    } as any,
    mockClient,
    liveConfig,
    10,
    3,
    18,
    () => {},
    btcProduct
  );

  assert.equal(exec.success, true);
  assert.ok(exec.trade);
  assert.equal(placeOrderCalls.length, 1, 'Only one entry order must be submitted to Delta Exchange');
  assert.equal(bracketOrderCalls, 0, 'Zero bracket/SL/TP orders must be placed on Delta Exchange');
  assert.equal(placeOrderCalls[0].stop_order_type, undefined);
  assert.equal(exec.trade.tp, 0, 'Exchange live trade tp must be 0 (managed by Auto Close)');
  assert.equal(exec.trade.sl, 0, 'Exchange live trade sl must be 0 (managed by Auto Close)');
  assert.equal(exec.trade.autoCloseManaged, true);
  assert.equal(exec.trade.referenceTp, 63000);
  assert.equal(exec.trade.referenceSl, 58500);

  // OrderManager simulated lifecycle must leave EXCHANGE_LIVE / autoCloseManaged trade OPEN
  const monRes = await om.monitorTradeLifecycle(exec.trade, 64000, mockClient, () => {}, { tpProgressEnabled: true });
  assert.equal(monRes.trade.status, 'OPEN');
  assert.equal(monRes.actionTaken, undefined);

  // Worker evaluateAutoCloseForTrade triggers fast close when live ROE% hits configured profit/loss threshold
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-autoclose-test-'));
  const db = new BotDatabase(tmpDir);
  db.updateConfig(makeBaseConfig({
    autoCloseOnExchangeEnabled: true,
    autoCloseProfitPnlPercent: 120,
    autoCloseLossPnlPercent: 40,
    autoCloseLotMode: 'ALL',
  }));
  const worker = new SmartBotWorker(db);
  const liveTrade: any = { ...exec.trade, tradeId: 'TRD_AC_1', executionType: 'BOT_VIRTUAL', status: 'OPEN', pnlPercent: 50 };
  db.saveTrade(liveTrade);

  assert.equal(await worker.evaluateAutoCloseForTrade(liveTrade, 50), false, '50% < 120% must not auto-close');
  assert.equal(await worker.evaluateAutoCloseForTrade(liveTrade, 125), true, '125% >= 120% must auto-close');
  assert.equal(db.getTrades().find((t) => t.tradeId === 'TRD_AC_1')?.status, 'CLOSED');

  // Loss threshold check
  const lossTrade: any = { ...exec.trade, tradeId: 'TRD_AC_LOSS', coin: 'ETHUSD', executionType: 'BOT_VIRTUAL', status: 'OPEN', pnlPercent: -45 };
  db.saveTrade(lossTrade);
  assert.equal(await worker.evaluateAutoCloseForTrade(lossTrade, -45), true, '-45% <= -40% must auto-close');
  assert.equal(db.getTrades().find((t) => t.tradeId === 'TRD_AC_LOSS')?.status, 'CLOSED');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('20. Uniform Lot Size Across All Coins (BTC / ETH / SOL) & Manual Leverage Mode', () => {
  const risk = new RiskManager();
  const cfg = makeBaseConfig({
    tradingCapital: 50000,
    lotSize: 7,
    leverageMode: 'MANUAL',
    manualLeverage: 15,
    maxLeverageCap: 3, // Ignored in MANUAL mode
    maxPortfolioRiskPercent: 50,
    maxDailyLoss: 10000,
    maxDailyLossPercent: 50,
  });

  const ethProd: DeltaProduct = { ...btcProduct, id: 140, symbol: 'ETHUSD', contract_value: '0.01', tick_size: '0.1' };
  const solProd: DeltaProduct = { ...btcProduct, id: 141, symbol: 'SOLUSD', contract_value: '1', tick_size: '0.01' };

  const btcGate = risk.validateTrade({ id: 'S_BTC', coin: 'BTCUSD', entryPrice: 60000, sl: 59000, tp1: 0, riskReward: 0, strategyType: 'TREND_A' } as any, cfg, [], 0, 50000, 100, btcProduct, false);
  const ethGate = risk.validateTrade({ id: 'S_ETH', coin: 'ETHUSD', entryPrice: 3000, sl: 2940, tp1: 0, riskReward: 0, strategyType: 'TREND_A' } as any, cfg, [], 0, 50000, 100, ethProd, false);
  const solGate = risk.validateTrade({ id: 'S_SOL', coin: 'SOLUSD', entryPrice: 150, sl: 145, tp1: 0, riskReward: 0, strategyType: 'TREND_A' } as any, cfg, [], 0, 50000, 100, solProd, false);

  for (const [sym, gate] of [['BTCUSD', btcGate], ['ETHUSD', ethGate], ['SOLUSD', solGate]] as const) {
    assert.equal(gate.allowed, true, `${sym} must pass validation`);
    assert.equal(gate.calculatedQuantity, 7, `${sym} must use exact configured lotSize=7`);
    assert.equal(gate.calculatedLeverage, 15, `${sym} must use exact MANUAL leverage=15x`);
  }
});

test('21. Live Mode & Auto-Trade Stay ON Across Connection Errors, Auto-Reconnect & Restart', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-persist-live-'));

  // 1) Save Live Mode + Auto-Trade ON with credentials, then simulate temporary isConnected: false on disk
  const db1 = new BotDatabase(tmpDir);
  db1.updateConfig(
    makeBaseConfig({
      apiKey: 'TEST_KEY_12345',
      apiSecret: 'TEST_SECRET_67890',
      environment: 'india',
      isConnected: false,
      isReadMode: false,
      autoTradeEnabled: true,
      paperMode: false,
    })
  );

  // Reloading DB with valid credentials MUST preserve isReadMode=false and autoTradeEnabled=true
  const db2 = new BotDatabase(tmpDir);
  const reloadedCfg = db2.getConfig();
  assert.equal(reloadedCfg.isReadMode, false, 'Restart with credentials must preserve Live Mode (isReadMode=false)');
  assert.equal(reloadedCfg.autoTradeEnabled, true, 'Restart with credentials must preserve Auto-Trade ON');

  // 2) Reloading DB with EMPTY credentials must safely default back to Read-Only & Auto-Trade OFF
  const tmpEmptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-empty-creds-'));
  const dbEmpty1 = new BotDatabase(tmpEmptyDir);
  dbEmpty1.updateConfig(
    makeBaseConfig({
      apiKey: '',
      apiSecret: '',
      isConnected: false,
      isReadMode: false,
      autoTradeEnabled: true,
    })
  );
  const dbEmpty2 = new BotDatabase(tmpEmptyDir);
  assert.equal(dbEmpty2.getConfig().isReadMode, true);
  assert.equal(dbEmpty2.getConfig().autoTradeEnabled, false);

  // 3) Worker runLoopCycle(): transient auth failure must NOT turn off Live Mode or Auto-Trade,
  // and subsequent recovery MUST auto-reconnect seamlessly
  db2.updateConfig({ isConnected: true, isReadMode: false, autoTradeEnabled: true });
  const worker = new SmartBotWorker(db2);
  (worker as any).botStatus = 'RUNNING';
  const client = worker.getClient() as any;

  let shouldFailAuth = true;
  client.getProducts = async () => ({ products: [btcProduct], latencyMs: 10 });
  client.getTickers = async () => ({ tickers: [makeTicker('BTCUSD', 65000)], latencyMs: 10 });
  client.getBalances = async () => ({ balances: [], latencyMs: 10 });
  client.getPositions = async () => ({ positions: [], latencyMs: 10 });
  client.testConnection = async () =>
    shouldFailAuth
      ? { success: false, error: 'Temporary timeout (HTTP 503)' }
      : { success: true, latencyMs: 25, balanceSummary: [{ asset: 'USD', available: 1000, total: 1000 }] };
  (worker as any).syncPositionsFast = async () => {};
  (worker as any).scanAndCreateSetups = async () => {};
  (worker as any).runMoveForensicsScan = async () => {};
  (worker as any).scanArbitrage = async () => {};
  (worker as any).lastAuthCheckTime = 0;

  await (worker as any).runLoopCycle();
  assert.equal(worker.getStatus().isConnected, false);
  assert.equal(db2.getConfig().isReadMode, false, 'Connection failure must NEVER switch bot to Read-Only Mode');
  assert.equal(db2.getConfig().autoTradeEnabled, true, 'Connection failure must NEVER turn off Auto-Trade');

  // Now simulate Delta returning online while config.isConnected is still false in DB
  shouldFailAuth = false;
  (worker as any).lastAuthCheckTime = 0;
  await (worker as any).runLoopCycle();
  assert.equal(worker.getStatus().isConnected, true, 'Worker must auto-reconnect automatically once Delta responds');
  assert.equal(db2.getConfig().isConnected, true);
  assert.equal(db2.getConfig().isReadMode, false, 'Live Mode must remain ON after auto-reconnect');
  assert.equal(db2.getConfig().autoTradeEnabled, true, 'Auto-Trade must remain ON after auto-reconnect');

  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(tmpEmptyDir, { recursive: true, force: true });
});
