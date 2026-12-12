import type { Candle, IndicatorSuite } from './indicators.js';
import { computeAllIndicators } from './indicators.js';
import type { HistoricalForensicMove, VerifiedSourceLink, DeltaTicker } from '../../src/types/index.js';

export interface ForensicsAnalysisResult {
  symbol: string;
  isSignificantMove: boolean;
  movePercent24h: number;
  preMoveIndicators: IndicatorSuite;
  forensicRecord: HistoricalForensicMove;
  similarityScore: number;
}

export class MoveForensicsEngine {
  /**
   * Deterministic pre-move forensic analysis using closed-candle indicators (strictly zero Math.random()).
   */
  public analyzeMove(
    symbol: string,
    allCandles: Candle[],
    movePercent24h: number,
    ticker?: DeltaTicker,
    sourceLinks?: VerifiedSourceLink[]
  ): ForensicsAnalysisResult | null {
    if (!allCandles || allCandles.length < 25) return null;

    const preMoveCutoff = Math.max(18, allCandles.length - 6);
    const preMoveCandles = allCandles.slice(0, preMoveCutoff);
    const preMoveIndicators = computeAllIndicators(preMoveCandles);
    const lastPreMove = preMoveCandles[preMoveCandles.length - 1];
    const currentPrice = Number(ticker?.close || lastPreMove.close || 0);

    const isUpwardMove = movePercent24h > 0;
    const absMove = Math.abs(movePercent24h);

    const vwapEst = preMoveIndicators.sma20 || preMoveIndicators.ema20;
    const vwapDevPct = currentPrice > 0 && vwapEst > 0 ? ((currentPrice - vwapEst) / currentPrice) * 100 : 0;
    const vwapDeviation = `${vwapDevPct >= 0 ? '+' : ''}${vwapDevPct.toFixed(2)}% vs SMA20 ($${vwapEst.toFixed(4)})`;

    const rawOi = Number(ticker?.open_interest || 0);
    const openInterestDelta = `OI: ${rawOi > 0 ? rawOi.toLocaleString() : 'N/A'} contracts`;

    const rawFunding = ticker?.funding_rate
      ? typeof ticker.funding_rate === 'string'
        ? parseFloat(ticker.funding_rate)
        : ticker.funding_rate
      : 0;
    const fundingPct = (Math.abs(rawFunding) < 0.005 ? rawFunding * 100 : rawFunding).toFixed(4);
    const fundingRateAndTrend = `${fundingPct}% (${rawFunding < 0 ? 'Negative / Short Crowded' : rawFunding > 0.01 ? 'High Positive / Long Heavy' : 'Balanced'})`;

    const atrVol = preMoveIndicators.atr > 0 ? preMoveIndicators.atr : currentPrice * 0.02;
    const bbWidth = preMoveIndicators.bollingerBands.widthPercent;
    const preMoveCompression = bbWidth < 6.5;

    const trendLabel =
      preMoveIndicators.ema50 > preMoveIndicators.ema200
        ? 'UPTREND'
        : preMoveIndicators.ema50 < preMoveIndicators.ema200
        ? 'DOWNTREND'
        : 'RANGE';

    const regimeLabel =
      preMoveIndicators.adx >= 25
        ? 'Trend Regime (ADX >= 25)'
        : preMoveIndicators.adx <= 20
        ? 'Mean Reversion Regime (ADX <= 20)'
        : 'Deadzone (20 < ADX < 25)';

    const donchianRef = isUpwardMove ? preMoveIndicators.donchian20.upper : preMoveIndicators.donchian20.lower;
    const kabSetupBanega =
      preMoveIndicators.adx >= 25
        ? `Strategy A (Trend): Valid when closed candle breaks Donchian(20) ${isUpwardMove ? 'Upper' : 'Lower'} ($${donchianRef.toFixed(4)}) with Volume > 1.5x SMA20 and HTF EMA50/200 aligned.`
        : `Strategy B (Mean Reversion): Valid on ADX <= 20 when candle closes back inside BB(20,2) after Z-Score ${isUpwardMove ? '<= -2 & RSI < 30' : '>= +2 & RSI > 70'}.`;

    const recordId = `FORENSIC_${symbol}_${lastPreMove.time}`;
    const forensicRecord: HistoricalForensicMove = {
      id: recordId,
      symbol,
      detectedAt: new Date(lastPreMove.time || Date.now()).toISOString(),
      movePercent24h,
      moveMagnitudePercent: movePercent24h,
      preMoveTrend: trendLabel,
      preMoveRsi: Math.round(preMoveIndicators.rsi * 10) / 10,
      preMoveAdx: Math.round(preMoveIndicators.adx * 10) / 10,
      preMoveVolumeZScore: Math.round(preMoveIndicators.volumeZScore * 100) / 100,
      preMoveVolumeAcceleration: Math.round(preMoveIndicators.relativeVolume * 10) / 10,
      preMoveOiChangePercent: 0,
      preMoveVolatilityAtr: Math.round(atrVol * 10000) / 10000,
      preMoveAtr: Math.round(atrVol * 10000) / 10000,
      preMoveCandlePattern: preMoveCompression ? 'BB Squeeze' : 'Expansion',
      preMoveStructure: regimeLabel,
      breakoutType: preMoveIndicators.adx >= 25 ? 'Donchian Trend Breakout' : 'Bollinger Mean Reversion',
      triggerPattern: `${regimeLabel} | RVOL ${preMoveIndicators.relativeVolume.toFixed(2)}x | Z=${preMoveIndicators.bollingerBands.zScore.toFixed(2)}`,
      subsequentMovePercent: movePercent24h,
      durationHours: 24,
      moveDurationBars: preMoveCandles.length,
      evidenceSummary: `Pre-move state: ${trendLabel}, RSI(14)=${Math.round(preMoveIndicators.rsi)}, ADX(14)=${Math.round(preMoveIndicators.adx)}, Z=${preMoveIndicators.bollingerBands.zScore.toFixed(2)}, Vol=${preMoveIndicators.relativeVolume.toFixed(2)}x.`,
      deepRationale: `${regimeLabel} with Bollinger Width ${bbWidth.toFixed(2)}% and ATR ${atrVol.toFixed(4)} prior to ${movePercent24h >= 0 ? '+' : ''}${movePercent24h.toFixed(1)}% move.`,
      preMoveCompression,
      kabSetupBanega,
      newsCatalyst: `${symbol} moved ${movePercent24h >= 0 ? '+' : ''}${movePercent24h.toFixed(2)}% in 24h on Delta Exchange.`,
      sourceLinks: sourceLinks || [],
      vwapDeviation,
      openInterestDelta,
      fundingRateAndTrend,
      cvdAndTakerFlow: `24H Move: ${movePercent24h >= 0 ? '+' : ''}${movePercent24h.toFixed(2)}% | Volume Z-Score: ${preMoveIndicators.volumeZScore.toFixed(2)}`,
      liquidationContext: `24H Range High: $${Number(ticker?.high || currentPrice).toFixed(4)} | Low: $${Number(ticker?.low || currentPrice).toFixed(4)}`,
      orderFlowImbalance: `Bid: ${ticker?.quotes?.best_bid_price || 'N/A'} | Ask: ${ticker?.quotes?.best_ask_price || 'N/A'}`,
      momentumDivergence: `RSI(14): ${Math.round(preMoveIndicators.rsi * 10) / 10} | ADX(14): ${Math.round(preMoveIndicators.adx * 10) / 10} | Z-Score: ${preMoveIndicators.bollingerBands.zScore.toFixed(2)}`,
      fibPivotLevels: `SMA20: $${preMoveIndicators.sma20.toFixed(4)} | BB Upper: $${preMoveIndicators.bollingerBands.upper.toFixed(4)} | BB Lower: $${preMoveIndicators.bollingerBands.lower.toFixed(4)}`,
      btcMarketRegime: regimeLabel,
      historicalWinRate: 0,
      sampleSize: preMoveCandles.length,
    };

    return {
      symbol,
      isSignificantMove: absMove >= 4.0,
      movePercent24h,
      preMoveIndicators,
      forensicRecord,
      similarityScore: 0,
    };
  }

  public computeSimilarity(
    currentIndicators: IndicatorSuite,
    historicalLibrary: HistoricalForensicMove[]
  ): {
    similarityPercent: number;
    sampleSize: number;
    historicalEvidence: string;
    historicalWinRate: number;
  } {
    if (!historicalLibrary || historicalLibrary.length === 0) {
      return {
        similarityPercent: 0,
        sampleSize: 0,
        historicalEvidence: 'No historical forensic moves collected yet.',
        historicalWinRate: 0,
      };
    }

    let totalSimilarity = 0;
    let favorableMatches = 0;
    let matchCount = 0;

    for (const record of historicalLibrary) {
      const rsiSim = Math.max(0, 1 - Math.abs(currentIndicators.rsi - record.preMoveRsi) / 100);
      const adxSim = Math.max(0, 1 - Math.abs(currentIndicators.adx - record.preMoveAdx) / 100);
      const zSim = Math.max(0, 1 - Math.min(1, Math.abs(currentIndicators.volumeZScore - record.preMoveVolumeZScore) / 4));
      const recordScore = rsiSim * 0.35 + adxSim * 0.35 + zSim * 0.3;

      if (recordScore >= 0.55) {
        matchCount++;
        totalSimilarity += recordScore;
        if (record.subsequentMovePercent > 0) favorableMatches++;
      }
    }

    const similarityPercent = matchCount > 0 ? Math.round((totalSimilarity / matchCount) * 100) : 0;
    const historicalWinRate = matchCount > 0 ? Math.round((favorableMatches / matchCount) * 100) : 0;

    return {
      similarityPercent,
      sampleSize: matchCount,
      historicalEvidence:
        matchCount > 0
          ? `Matched ${matchCount} historical records (similarity ${similarityPercent}%, positive move rate ${historicalWinRate}%).`
          : 'No close historical matches in forensic library yet.',
      historicalWinRate,
    };
  }
}
