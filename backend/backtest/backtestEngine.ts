import type {
  BacktestParams,
  BacktestResult,
  Candle,
  DeltaProduct,
  DeltaTicker,
  ExchangeConfig,
  FutureSetup,
  HistoricalForensicMove,
} from '../../src/types/index.js';
import {
  calculateATR,
  calculateEMA,
  highestHighAt,
  lowestLowAt,
  timeframeToIntervalMs,
} from '../analysis/indicators.js';
import { FutureSetupEngine, REQUIRED_CLOSED_CANDLES, roundToTickSize } from '../strategies/futureSetupEngine.js';

interface SimTradeOutcome {
  date: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  entry: number;
  exit: number;
  pnl: number;
  grossPnl: number;
  fees: number;
  slippage: number;
  funding: number;
  result: 'WIN' | 'LOSS';
  pnlPercent: number;
  strategyType: 'TREND_A' | 'MEAN_REV_B';
  exitReason: string;
  holdingMinutes: number;
  signalTime: number;
}

export class BacktestEngine {
  private setupEngine = new FutureSetupEngine();

  private resolveContractValue(symbol: string): number {
    const upper = (symbol || '').toUpperCase();
    if (upper.startsWith('BTC')) return 0.001;
    if (upper.startsWith('ETH')) return 0.01;
    if (upper.startsWith('SOL')) return 0.1;
    return 1;
  }

  private buildMockProduct(symbol: string): DeltaProduct {
    return {
      id: 1,
      symbol,
      description: symbol,
      contract_type: 'perpetual_future',
      underlying_asset: { symbol },
      quoting_asset: { symbol: 'USD' },
      settling_asset: { symbol: 'USD' },
      tick_size: symbol.startsWith('BTC') ? '0.5' : symbol.startsWith('ETH') ? '0.05' : '0.01',
      contract_value: String(this.resolveContractValue(symbol)),
    };
  }

  private buildMockTicker(symbol: string, candle: Candle): DeltaTicker {
    return {
      symbol,
      product_id: 1,
      close: candle.close,
      mark_price: candle.close,
      index_price: candle.close,
      high: candle.high,
      low: candle.low,
      volume: candle.volume,
      turnover: candle.volume * candle.close,
      open_interest: 1000,
      funding_rate: 0.0001,
      quotes: {
        best_bid_price: String(candle.close),
        best_bid_size: '10',
        best_ask_price: String(candle.close),
        best_ask_size: '10',
      },
      price_change_percent_24h: 0,
    };
  }

  /**
   * Simulates a single candidate setup strictly forward on entry-timeframe candles with zero look-ahead bias.
   */
  private simulateSetupForward(
    setup: FutureSetup,
    entryCandles: Candle[],
    signalIdx: number,
    equity: number,
    config: Partial<ExchangeConfig>,
    tfIntervalMs: number
  ): { trade?: SimTradeOutcome; exitIdx: number } {
    const expiryBars = setup.strategyType === 'MEAN_REV_B' ? 3 : 2;
    const atrSignal = setup.atrAtSignal && setup.atrAtSignal > 0 ? setup.atrAtSignal : Math.abs(setup.entryPrice - setup.sl) / 2;
    const isLong = setup.direction === 'BUY/LONG';

    // 1. Wait for limit order fill within setup expiration window (2 candles A, 3 candles B)
    let fillIdx = -1;
    for (let f = signalIdx + 1; f < Math.min(entryCandles.length, signalIdx + 1 + expiryBars); f++) {
      const bar = entryCandles[f];
      // Expiry check prior to fill: SL/TP touched or >1xATR adverse drift
      if (isLong && bar.low <= setup.sl) return { exitIdx: f };
      if (!isLong && bar.high >= setup.sl) return { exitIdx: f };
      if (setup.tp1 > 0) {
        if (isLong && bar.high >= setup.tp1) return { exitIdx: f };
        if (!isLong && bar.low <= setup.tp1) return { exitIdx: f };
      }
      if (Math.abs(bar.close - setup.entryPrice) > atrSignal && ((isLong && bar.low > setup.entryPrice) || (!isLong && bar.high < setup.entryPrice))) {
        return { exitIdx: f };
      }

      // Limit fill check: price traded at or through limit price
      const filled = isLong ? bar.low <= setup.entryPrice : bar.high >= setup.entryPrice;
      if (filled) {
        fillIdx = f;
        break;
      }
    }

    if (fillIdx === -1) {
      return { exitIdx: signalIdx + expiryBars };
    }

    // 2. Equity-risk position sizing + 3x leverage cap
    const riskPct = setup.strategyType === 'MEAN_REV_B'
      ? config.strategyBRiskPercent ?? 0.5
      : config.strategyARiskPercent ?? 1.0;
    const stopDist = Math.abs(setup.entryPrice - setup.sl);
    if (stopDist <= 0 || setup.entryPrice <= 0) return { exitIdx: fillIdx };

    const maxLev = Math.max(1, config.maxLeverageCap ?? 3);
    const desiredRiskUsd = Math.max(1, equity * (riskPct / 100));
    let notionalUsd = (desiredRiskUsd / stopDist) * setup.entryPrice;
    const maxNotional = equity * maxLev;
    if (notionalUsd > maxNotional) {
      notionalUsd = maxNotional;
    }
    const qtyBase = notionalUsd / setup.entryPrice;
    const marginUsed = notionalUsd / maxLev;

    // Precompute ATR & EMA50 up to max horizon without look-ahead per step
    const timeStopBars = config.timeStopCandles ?? 12;
    const maxForward = setup.strategyType === 'MEAN_REV_B' ? timeStopBars : 96;
    const horizonEnd = Math.min(entryCandles.length - 1, fillIdx + maxForward);

    let activeSl = setup.sl;
    let exitPrice = entryCandles[horizonEnd].close;
    let exitIdx = horizonEnd;
    let exitReason = 'END_OF_DATA';

    // Slice indicators progressively so step `f` only sees `[0..f]`
    const atrSeries = calculateATR(entryCandles.slice(0, horizonEnd + 1), 14);
    const ema50Series = calculateEMA(
      entryCandles.slice(0, horizonEnd + 1).map((c) => c.close),
      50
    );

    for (let f = fillIdx; f <= horizonEnd; f++) {
      const bar = entryCandles[f];
      const barsHeld = f - fillIdx + 1;

      // Intrabar SL check first (conservative assumption)
      if (isLong ? bar.low <= activeSl : bar.high >= activeSl) {
        exitPrice = activeSl;
        exitIdx = f;
        exitReason = activeSl !== setup.sl ? 'CHANDELIER_STOP' : 'SL HIT';
        break;
      }

      // Fixed TP check if defined (Strategy B SMA20 or optional Strategy A fixed TP)
      if (setup.tp1 > 0 && (isLong ? bar.high >= setup.tp1 : bar.low <= setup.tp1)) {
        exitPrice = setup.tp1;
        exitIdx = f;
        exitReason = 'TP HIT';
        break;
      }

      if (setup.strategyType === 'MEAN_REV_B') {
        if (barsHeld >= timeStopBars) {
          exitPrice = bar.close;
          exitIdx = f;
          exitReason = 'TIME_STOP';
          break;
        }
      } else {
        // Strategy A: closed-candle EMA50 exit & Chandelier profit-only trailing stop
        const ema50 = ema50Series[f] || bar.close;
        if ((isLong && bar.close < ema50) || (!isLong && bar.close > ema50)) {
          exitPrice = bar.close;
          exitIdx = f;
          exitReason = 'EMA50_EXIT';
          break;
        }

        const currAtr = atrSeries[f] || atrSignal;
        const hh22 = highestHighAt(entryCandles, f, 22);
        const ll22 = lowestLowAt(entryCandles, f, 22);
        const cand = roundToTickSize(isLong ? hh22 - 3 * currAtr : ll22 + 3 * currAtr, setup.tickSize);
        if (isLong && cand > activeSl) {
          activeSl = cand;
        } else if (!isLong && cand > 0 && cand < activeSl) {
          activeSl = cand;
        }
      }
    }

    const rawPnl = isLong ? (exitPrice - setup.entryPrice) * qtyBase : (setup.entryPrice - exitPrice) * qtyBase;
    // Delta fees: 2 bps maker entry + 5 bps taker exit (or 7 bps round trip); slippage 4 bps; funding per 8h held
    const fees = notionalUsd * 0.0007;
    const slippage = notionalUsd * 0.0004;
    const holdingMinutes = Math.max(15, Math.round(((exitIdx - fillIdx + 1) * tfIntervalMs) / 60000));
    const fundingIntervals = Math.floor(holdingMinutes / 480);
    const funding = notionalUsd * 0.0001 * Math.max(0, fundingIntervals);

    const netPnl = rawPnl - fees - slippage - funding;
    const pnlPercent = marginUsed > 0 ? Math.round((netPnl / marginUsed) * 10000) / 100 : 0;

    return {
      exitIdx,
      trade: {
        date: new Date(entryCandles[signalIdx].time).toISOString().split('T')[0],
        symbol: setup.coin,
        side: isLong ? 'BUY' : 'SELL',
        entry: Math.round(setup.entryPrice * 10000) / 10000,
        exit: Math.round(exitPrice * 10000) / 10000,
        pnl: Math.round(netPnl * 100) / 100,
        grossPnl: Math.round(rawPnl * 100) / 100,
        fees: Math.round(fees * 100) / 100,
        slippage: Math.round(slippage * 100) / 100,
        funding: Math.round(funding * 100) / 100,
        result: netPnl >= 0 ? 'WIN' : 'LOSS',
        pnlPercent,
        strategyType: setup.strategyType || 'TREND_A',
        exitReason,
        holdingMinutes,
        signalTime: entryCandles[signalIdx].time,
      },
    };
  }

  /**
   * Runs dual-strategy (Trend A + Mean Reversion B + ADX Regime Switch) backtest without look-ahead bias.
   */
  public runBacktest(
    params: BacktestParams,
    historicalCandlesBySymbol: Record<string, Candle[]>,
    _historicalForensics: HistoricalForensicMove[] = [],
    config: Partial<ExchangeConfig> = {},
    multiTfBySymbol?: Record<string, { '1d'?: Candle[]; '4h'?: Candle[]; '1h'?: Candle[]; '30m'?: Candle[]; '15m'?: Candle[] }>
  ): BacktestResult {
    const symbolsToTest =
      params.symbol === 'ALL'
        ? Array.from(new Set([...Object.keys(historicalCandlesBySymbol), ...Object.keys(multiTfBySymbol || {})]))
        : [params.symbol].filter(
            (s) => Boolean(historicalCandlesBySymbol[s]?.length || multiTfBySymbol?.[s])
          );

    const rawTrades: SimTradeOutcome[] = [];

    for (const symbol of symbolsToTest) {
      const product = this.buildMockProduct(symbol);
      const tfBundle = multiTfBySymbol?.[symbol];
      const h1Candles = tfBundle?.['1h']?.length ? tfBundle['1h'] : historicalCandlesBySymbol[symbol] || [];
      const h4Candles = tfBundle?.['4h'] || [];
      const d1Candles = tfBundle?.['1d'] || [];

      const simulatedTradesForSymbol: SimTradeOutcome[] = [];

      // Pass 1: Strategy A (4H Entry + 1D Trend) when multi-TF history is rich enough
      if (h4Candles.length >= REQUIRED_CLOSED_CANDLES['4h'] && d1Candles.length >= REQUIRED_CLOSED_CANDLES['1d']) {
        const tfMs4h = timeframeToIntervalMs('4h');
        const startIdx = Math.min(h4Candles.length - 5, REQUIRED_CLOSED_CANDLES['4h']);
        for (let i = startIdx; i < h4Candles.length - 4; i++) {
          const bar = h4Candles[i];
          const h4Slice = h4Candles.slice(0, i + 1);
          const d1Slice = d1Candles.filter((c) => c.time + timeframeToIntervalMs('1d') <= bar.time + tfMs4h);
          if (d1Slice.length < REQUIRED_CLOSED_CANDLES['1d']) continue;

          const setup = this.setupEngine.evaluateDualStrategy(
            product,
            this.buildMockTicker(symbol, bar),
            { '1d': d1Slice, '4h': h4Slice },
            config,
            bar.time + tfMs4h + 2000
          );
          if (!setup || setup.strategyType !== 'TREND_A') continue;

          const sim = this.simulateSetupForward(setup, h4Candles, i, params.initialCapital, config, tfMs4h);
          if (sim.trade) {
            simulatedTradesForSymbol.push(sim.trade);
          }
          i = Math.max(i, sim.exitIdx);
        }
      }

      // Pass 2: Strategy B (1H Mean Reversion + 4H Context)
      if (h1Candles.length >= REQUIRED_CLOSED_CANDLES['1h']) {
        const tfMs1h = timeframeToIntervalMs('1h');
        const startIdx = Math.min(h1Candles.length - 5, REQUIRED_CLOSED_CANDLES['1h']);
        for (let i = startIdx; i < h1Candles.length - 4; i++) {
          const bar = h1Candles[i];
          const h1Slice = h1Candles.slice(0, i + 1);
          const h4Slice = h4Candles.length > 0
            ? h4Candles.filter((c) => c.time + timeframeToIntervalMs('4h') <= bar.time + tfMs1h)
            : undefined;

          const setup = this.setupEngine.evaluateDualStrategy(
            product,
            this.buildMockTicker(symbol, bar),
            { '1h': h1Slice, ...(h4Slice && h4Slice.length > 0 ? { '4h': h4Slice } : {}) },
            config,
            bar.time + tfMs1h + 2000
          );
          if (!setup || setup.strategyType !== 'MEAN_REV_B') continue;
          if (params.riskRewardMin > 1 && setup.riskReward < params.riskRewardMin) continue;

          const sim = this.simulateSetupForward(setup, h1Candles, i, params.initialCapital, config, tfMs1h);
          if (sim.trade) {
            simulatedTradesForSymbol.push(sim.trade);
          }
          i = Math.max(i, sim.exitIdx);
        }
      } else if (!h4Candles.length && h1Candles.length >= 60) {
        // Fallback single-series simulation when caller passes a compact array (e.g. short CSV/unit slice)
        const tfMs1h = timeframeToIntervalMs('1h');
        for (let i = 40; i < h1Candles.length - 4; i++) {
          const bar = h1Candles[i];
          const slice = h1Candles.slice(0, i + 1);
          const setup = this.setupEngine.evaluateInstrument(
            product,
            this.buildMockTicker(symbol, bar),
            slice,
            [],
            params.riskRewardMin,
            config,
            '1h'
          );
          if (!setup) continue;
          const sim = this.simulateSetupForward(setup, h1Candles, i, params.initialCapital, config, tfMs1h);
          if (sim.trade) {
            simulatedTradesForSymbol.push(sim.trade);
          }
          i = Math.max(i, sim.exitIdx);
        }
      }

      rawTrades.push(...simulatedTradesForSymbol);
    }

    // Sort chronologically to compute accurate equity curve, drawdown, and streaks
    rawTrades.sort((a, b) => a.signalTime - b.signalTime);

    let grossPnl = 0;
    let totalFees = 0;
    let totalSlippage = 0;
    let totalFunding = 0;
    let wins = 0;
    let losses = 0;
    let winSum = 0;
    let lossSum = 0;
    let largestWin = 0;
    let largestLoss = 0;
    let peakEquity = params.initialCapital;
    let currentEquity = params.initialCapital;
    let maxDrawdown = 0;
    let maxDrawdownPercent = 0;
    let currentWinStreak = 0;
    let maxWinStreak = 0;
    let currentLossStreak = 0;
    let maxLossStreak = 0;
    let totalHoldingMinutes = 0;

    let aTrades = 0;
    let aWins = 0;
    let aNetPnl = 0;
    let bTrades = 0;
    let bWins = 0;
    let bNetPnl = 0;

    for (const t of rawTrades) {
      grossPnl += t.grossPnl;
      totalFees += t.fees;
      totalSlippage += t.slippage;
      totalFunding += t.funding;
      totalHoldingMinutes += t.holdingMinutes;

      currentEquity += t.pnl;
      if (currentEquity > peakEquity) peakEquity = currentEquity;
      const dd = peakEquity - currentEquity;
      if (dd > maxDrawdown) {
        maxDrawdown = dd;
        maxDrawdownPercent = peakEquity > 0 ? (dd / peakEquity) * 100 : 0;
      }

      if (t.result === 'WIN') {
        wins++;
        winSum += t.pnl;
        if (t.pnl > largestWin) largestWin = t.pnl;
        currentWinStreak++;
        currentLossStreak = 0;
        if (currentWinStreak > maxWinStreak) maxWinStreak = currentWinStreak;
      } else {
        losses++;
        lossSum += Math.abs(t.pnl);
        if (Math.abs(t.pnl) > largestLoss) largestLoss = Math.abs(t.pnl);
        currentLossStreak++;
        currentWinStreak = 0;
        if (currentLossStreak > maxLossStreak) maxLossStreak = currentLossStreak;
      }

      if (t.strategyType === 'TREND_A') {
        aTrades++;
        if (t.result === 'WIN') aWins++;
        aNetPnl += t.pnl;
      } else {
        bTrades++;
        if (t.result === 'WIN') bWins++;
        bNetPnl += t.pnl;
      }
    }

    const totalSetups = wins + losses;
    const winRate = totalSetups > 0 ? Math.round((wins / totalSetups) * 1000) / 10 : 0;
    const netPnl = Math.round((grossPnl - totalFees - totalSlippage - totalFunding) * 100) / 100;
    const avgWin = wins > 0 ? Math.round((winSum / wins) * 100) / 100 : 0;
    const avgLoss = losses > 0 ? Math.round((lossSum / losses) * 100) / 100 : 0;
    const profitFactor = lossSum > 0 ? Math.round((winSum / lossSum) * 100) / 100 : winSum > 0 ? 99 : 0;
    const expectancy =
      totalSetups > 0
        ? Math.round(((winRate / 100) * avgWin - ((100 - winRate) / 100) * avgLoss) * 100) / 100
        : 0;

    return {
      totalSetups,
      wins,
      losses,
      winRate,
      grossPnl: Math.round(grossPnl * 100) / 100,
      fees: Math.round(totalFees * 100) / 100,
      funding: Math.round(totalFunding * 100) / 100,
      slippage: Math.round(totalSlippage * 100) / 100,
      netPnl,
      averageWin: avgWin,
      averageLoss: avgLoss,
      largestWin: Math.round(largestWin * 100) / 100,
      largestLoss: Math.round(largestLoss * 100) / 100,
      profitFactor,
      expectancy,
      maxDrawdown: Math.round(maxDrawdown * 100) / 100,
      maxDrawdownPercent: Math.round(maxDrawdownPercent * 100) / 100,
      averageHoldingTimeMinutes: totalSetups > 0 ? Math.round(totalHoldingMinutes / totalSetups) : 0,
      consecutiveWinsMax: maxWinStreak,
      consecutiveLossesMax: maxLossStreak,
      sampleSize: totalSetups,
      strategyABreakdown: {
        trades: aTrades,
        wins: aWins,
        winRate: aTrades > 0 ? Math.round((aWins / aTrades) * 1000) / 10 : 0,
        netPnl: Math.round(aNetPnl * 100) / 100,
      },
      strategyBBreakdown: {
        trades: bTrades,
        wins: bWins,
        winRate: bTrades > 0 ? Math.round((bWins / bTrades) * 1000) / 10 : 0,
        netPnl: Math.round(bNetPnl * 100) / 100,
      },
      trades: rawTrades.slice(-50).map((t) => ({
        date: t.date,
        symbol: t.symbol,
        side: t.side,
        entry: t.entry,
        exit: t.exit,
        pnl: t.pnl,
        result: t.result,
        pnlPercent: t.pnlPercent,
        strategyType: t.strategyType,
        exitReason: t.exitReason,
      })),
    };
  }
}
