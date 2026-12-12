import type { Candle } from '../../src/types/index.js';

export type { Candle };

export interface BollingerResult {
  upper: number;
  middle: number; // SMA20
  lower: number;
  stdDev: number;
  zScore: number;
  widthPercent: number;
}

export interface DonchianResult {
  upper: number; // Highest High of previous N closed candles (excluding current)
  lower: number; // Lowest Low of previous N closed candles (excluding current)
}

export interface IndicatorSuite {
  ema50: number;
  ema200: number;
  ema20: number;
  sma20: number;
  stdDev20: number;
  atr: number;
  rsi: number;
  adx: number;
  plusDI: number;
  minusDI: number;
  bollingerBands: BollingerResult;
  donchian20: DonchianResult;
  chandelierLongStop22: number;
  chandelierShortStop22: number;
  volumeSMA20: number;
  relativeVolume: number;
  volumeZScore: number;
  price: number;
  candleTime: number;
}

/**
 * Drops the last candle if it is still unclosed relative to `nowMs`.
 * Always guarantees strategies operate strictly on closed candles.
 * Candle `time` is candle open timestamp in ms.
 */
export function dropUnclosedCandle(
  candles: Candle[],
  intervalMs: number,
  nowMs: number = Date.now()
): Candle[] {
  if (!Array.isArray(candles) || candles.length === 0) return [];
  const sorted = [...candles]
    .filter((c) => Number.isFinite(c.time) && Number.isFinite(c.close) && c.close > 0)
    .sort((a, b) => a.time - b.time);

  // Deduplicate identical timestamps keeping latest
  const deduped: Candle[] = [];
  for (const c of sorted) {
    if (deduped.length > 0 && deduped[deduped.length - 1].time === c.time) {
      deduped[deduped.length - 1] = c;
    } else {
      deduped.push(c);
    }
  }

  if (deduped.length === 0) return [];
  const last = deduped[deduped.length - 1];
  // A candle whose open time is `last.time` closes at `last.time + intervalMs`.
  // If current time has not passed candle close time (with a small 1500ms clock skew safety), drop it.
  if (intervalMs > 0 && nowMs < last.time + intervalMs - 1500) {
    return deduped.slice(0, -1);
  }
  return deduped;
}

export function timeframeToIntervalMs(tf: string): number {
  const norm = (tf || '1h').toLowerCase().trim();
  if (norm === '1m' || norm === '1') return 60 * 1000;
  if (norm === '5m' || norm === '5') return 5 * 60 * 1000;
  if (norm === '15m' || norm === '15') return 15 * 60 * 1000;
  if (norm === '30m' || norm === '30') return 30 * 60 * 1000;
  if (norm === '1h' || norm === '60') return 60 * 60 * 1000;
  if (norm === '4h' || norm === '240') return 4 * 60 * 60 * 1000;
  if (norm === '1d' || norm === 'd' || norm === '1440') return 24 * 60 * 60 * 1000;
  return 60 * 60 * 1000;
}

export function timeframeToDeltaResolution(tf: string): string {
  const norm = (tf || '1h').toLowerCase().trim();
  if (norm === '1m' || norm === '1') return '1';
  if (norm === '5m' || norm === '5') return '5';
  if (norm === '15m' || norm === '15') return '15';
  if (norm === '30m' || norm === '30') return '30';
  if (norm === '1h' || norm === '60') return '60';
  if (norm === '4h' || norm === '240') return '240';
  if (norm === '1d' || norm === 'd' || norm === '1440') return 'D';
  return '60';
}

/**
 * Exact EMA:
 * a = 2 / (N + 1)
 * EMA_t = a * P_t + (1 - a) * EMA_(t-1)
 * Seeded cleanly at index (period - 1) using SMA of first `period` values.
 */
export function calculateEMA(values: number[], period: number): number[] {
  const n = values.length;
  if (n === 0 || period <= 0) return [];
  if (period === 1) return [...values];

  const a = 2 / (period + 1);
  const out = new Array<number>(n).fill(NaN);

  if (n < period) {
    // Fallback progressive EMA if short slice passed
    out[0] = values[0];
    for (let i = 1; i < n; i++) {
      out[i] = a * values[i] + (1 - a) * out[i - 1];
    }
    return out;
  }

  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += values[i];
  }
  const seedSma = sum / period;
  for (let i = 0; i < period - 1; i++) {
    out[i] = values[i]; // Prefix fill for index alignment before seed
  }
  out[period - 1] = seedSma;

  for (let i = period; i < n; i++) {
    out[i] = a * values[i] + (1 - a) * out[i - 1];
  }
  return out;
}

/**
 * Simple Moving Average series
 */
export function calculateSMA(values: number[], period: number): number[] {
  const n = values.length;
  if (n === 0 || period <= 0) return [];
  const out = new Array<number>(n).fill(NaN);
  let rolling = 0;
  for (let i = 0; i < n; i++) {
    rolling += values[i];
    if (i >= period) {
      rolling -= values[i - period];
    }
    const count = Math.min(i + 1, period);
    out[i] = rolling / count;
  }
  return out;
}

/**
 * Population Standard Deviation of the last `period` values at each index
 */
export function calculateStdDev(values: number[], period: number): number[] {
  const n = values.length;
  if (n === 0 || period <= 0) return [];
  const sma = calculateSMA(values, period);
  const out = new Array<number>(n).fill(0);

  for (let i = 0; i < n; i++) {
    const start = Math.max(0, i - period + 1);
    const len = i - start + 1;
    const mean = sma[i];
    let sqSum = 0;
    for (let j = start; j <= i; j++) {
      const diff = values[j] - mean;
      sqSum += diff * diff;
    }
    out[i] = Math.sqrt(sqSum / len);
  }
  return out;
}

/**
 * Bollinger Bands & Z-Score
 * SMA(20), sigma(20)
 * Upper = SMA20 + 2 * sigma20
 * Lower = SMA20 - 2 * sigma20
 * Z = (Close - SMA20) / sigma20
 */
export function calculateBollingerSeries(
  closes: number[],
  period = 20,
  mult = 2
): BollingerResult[] {
  const sma = calculateSMA(closes, period);
  const std = calculateStdDev(closes, period);
  return closes.map((close, i) => {
    const middle = sma[i] ?? close;
    const sigma = std[i] ?? 0;
    const upper = middle + mult * sigma;
    const lower = middle - mult * sigma;
    const zScore = sigma > 1e-12 ? (close - middle) / sigma : 0;
    const widthPercent = middle > 0 ? ((upper - lower) / middle) * 100 : 0;
    return { upper, middle, lower, stdDev: sigma, zScore, widthPercent };
  });
}

/**
 * True Range:
 * TR_t = max(H_t - L_t, |H_t - C_{t-1}|, |L_t - C_{t-1}|)
 */
export function calculateTrueRangeSeries(candles: Candle[]): number[] {
  if (candles.length === 0) return [];
  const tr = new Array<number>(candles.length);
  tr[0] = Math.max(0, candles[0].high - candles[0].low);
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const prevC = candles[i - 1].close;
    tr[i] = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
  }
  return tr;
}

/**
 * Wilder smoothing helper:
 * First value at index (period - 1) = initial average (or sum when sumMode = true),
 * Thereafter: S_t = S_{t-1} - S_{t-1}/N + X_t  (sumMode = true)
 *         OR: A_t = (A_{t-1} * (N - 1) + X_t) / N (sumMode = false)
 */
export function wilderSmoothAverage(values: number[], period: number): number[] {
  const n = values.length;
  if (n === 0 || period <= 0) return [];
  const out = new Array<number>(n).fill(0);
  if (n < period) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += values[i];
      out[i] = sum / (i + 1);
    }
    return out;
  }

  let initialSum = 0;
  for (let i = 0; i < period; i++) {
    initialSum += values[i];
    out[i] = initialSum / (i + 1);
  }
  out[period - 1] = initialSum / period;
  for (let i = period; i < n; i++) {
    out[i] = (out[i - 1] * (period - 1) + values[i]) / period;
  }
  return out;
}

/**
 * ATR(14) via Wilder smoothing of True Range
 */
export function calculateATR(candles: Candle[], period = 14): number[] {
  if (candles.length === 0) return [];
  const tr = calculateTrueRangeSeries(candles);
  // Standard Wilder ATR uses TR from index 1 onward when seeding, or full TR series
  return wilderSmoothAverage(tr, period);
}

/**
 * RSI(14) via Wilder smoothing
 */
export function calculateRSI(closes: number[], period = 14): number[] {
  const n = closes.length;
  if (n === 0) return [];
  if (n === 1) return [50];

  const gains = new Array<number>(n).fill(0);
  const losses = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    const delta = closes[i] - closes[i - 1];
    gains[i] = delta > 0 ? delta : 0;
    losses[i] = delta < 0 ? -delta : 0;
  }

  const out = new Array<number>(n).fill(50);
  if (n <= period) {
    let avgG = 0;
    let avgL = 0;
    for (let i = 1; i < n; i++) {
      avgG += gains[i];
      avgL += losses[i];
    }
    avgG /= Math.max(1, n - 1);
    avgL /= Math.max(1, n - 1);
    out[n - 1] = avgL === 0 ? (avgG === 0 ? 50 : 100) : 100 - 100 / (1 + avgG / avgL);
    return out;
  }

  let sumG = 0;
  let sumL = 0;
  for (let i = 1; i <= period; i++) {
    sumG += gains[i];
    sumL += losses[i];
  }
  let avgGain = sumG / period;
  let avgLoss = sumL / period;
  out[period] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < n; i++) {
    avgGain = (avgGain * (period - 1) + gains[i]) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
    out[i] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

/**
 * ADX(14) via strict Wilder smoothing:
 * - Smoothed TR(14), +DM(14), -DM(14) using Wilder sum smoothing
 * - +DI = 100 * (+DM14 / TR14), -DI = 100 * (-DM14 / TR14)
 * - DX = 100 * |+DI - -DI| / (+DI + -DI)
 * - First ADX at index 2*period - 1 = average of first `period` DX values
 * - Subsequent ADX_t = (ADX_{t-1} * (period - 1) + DX_t) / period
 */
export function calculateADXSeries(
  candles: Candle[],
  period = 14
): { adx: number[]; plusDI: number[]; minusDI: number[] } {
  const n = candles.length;
  const adx = new Array<number>(n).fill(0);
  const plusDIArr = new Array<number>(n).fill(0);
  const minusDIArr = new Array<number>(n).fill(0);
  if (n < period * 2) {
    return { adx, plusDI: plusDIArr, minusDI: minusDIArr };
  }

  const tr = calculateTrueRangeSeries(candles);
  const plusDM = new Array<number>(n).fill(0);
  const minusDM = new Array<number>(n).fill(0);

  for (let i = 1; i < n; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;
  }

  let smoothTR = 0;
  let smoothPlusDM = 0;
  let smoothMinusDM = 0;
  for (let i = 1; i <= period; i++) {
    smoothTR += tr[i];
    smoothPlusDM += plusDM[i];
    smoothMinusDM += minusDM[i];
  }

  const dx = new Array<number>(n).fill(0);
  for (let i = period; i < n; i++) {
    if (i > period) {
      smoothTR = smoothTR - smoothTR / period + tr[i];
      smoothPlusDM = smoothPlusDM - smoothPlusDM / period + plusDM[i];
      smoothMinusDM = smoothMinusDM - smoothMinusDM / period + minusDM[i];
    }
    const pdi = smoothTR > 0 ? (100 * smoothPlusDM) / smoothTR : 0;
    const ndi = smoothTR > 0 ? (100 * smoothMinusDM) / smoothTR : 0;
    plusDIArr[i] = pdi;
    minusDIArr[i] = ndi;
    const diSum = pdi + ndi;
    dx[i] = diSum > 0 ? (100 * Math.abs(pdi - ndi)) / diSum : 0;
  }

  // Seed first ADX using mean of DX[period ... 2*period - 1]
  const adxSeedIdx = period * 2 - 1;
  let dxSum = 0;
  for (let i = period; i <= adxSeedIdx; i++) {
    dxSum += dx[i];
  }
  adx[adxSeedIdx] = dxSum / period;
  for (let i = adxSeedIdx + 1; i < n; i++) {
    adx[i] = (adx[i - 1] * (period - 1) + dx[i]) / period;
  }

  return { adx, plusDI: plusDIArr, minusDI: minusDIArr };
}

/**
 * Donchian Channel(N) at index `idx` strictly EXCLUDING current candle `idx`:
 * DonchianUpper(N) = max(high[idx - N ... idx - 1])
 * DonchianLower(N) = min(low[idx - N ... idx - 1])
 */
export function calculateDonchianAt(
  candles: Candle[],
  idx: number,
  period = 20
): DonchianResult {
  const end = Math.min(idx - 1, candles.length - 1);
  if (end < 0) return { upper: 0, lower: 0 };
  const start = Math.max(0, end - period + 1);
  let upper = -Infinity;
  let lower = Infinity;
  for (let i = start; i <= end; i++) {
    if (candles[i].high > upper) upper = candles[i].high;
    if (candles[i].low < lower) lower = candles[i].low;
  }
  return {
    upper: upper === -Infinity ? candles[end].high : upper,
    lower: lower === Infinity ? candles[end].low : lower,
  };
}

/**
 * Highest High of the last `period` closed candles ending at `idx` (inclusive)
 */
export function highestHighAt(candles: Candle[], idx: number, period = 22): number {
  const end = Math.min(idx, candles.length - 1);
  if (end < 0) return 0;
  const start = Math.max(0, end - period + 1);
  let maxH = -Infinity;
  for (let i = start; i <= end; i++) {
    if (candles[i].high > maxH) maxH = candles[i].high;
  }
  return maxH === -Infinity ? candles[end].high : maxH;
}

/**
 * Lowest Low of the last `period` closed candles ending at `idx` (inclusive)
 */
export function lowestLowAt(candles: Candle[], idx: number, period = 22): number {
  const end = Math.min(idx, candles.length - 1);
  if (end < 0) return 0;
  const start = Math.max(0, end - period + 1);
  let minL = Infinity;
  for (let i = start; i <= end; i++) {
    if (candles[i].low < minL) minL = candles[i].low;
  }
  return minL === Infinity ? candles[end].low : minL;
}

/**
 * Computes the complete clean quantitative indicator suite on closed candles.
 */
export function computeAllIndicators(candles: Candle[]): IndicatorSuite {
  if (!candles || candles.length === 0) {
    return {
      ema50: 0,
      ema200: 0,
      ema20: 0,
      sma20: 0,
      stdDev20: 0,
      atr: 0,
      rsi: 50,
      adx: 0,
      plusDI: 0,
      minusDI: 0,
      bollingerBands: { upper: 0, middle: 0, lower: 0, stdDev: 0, zScore: 0, widthPercent: 0 },
      donchian20: { upper: 0, lower: 0 },
      chandelierLongStop22: 0,
      chandelierShortStop22: 0,
      volumeSMA20: 0,
      relativeVolume: 1,
      volumeZScore: 0,
      price: 0,
      candleTime: 0,
    };
  }

  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume || 0);
  const lastIdx = candles.length - 1;
  const lastCandle = candles[lastIdx];

  const ema20Arr = calculateEMA(closes, 20);
  const ema50Arr = calculateEMA(closes, 50);
  const ema200Arr = calculateEMA(closes, 200);
  const sma20Arr = calculateSMA(closes, 20);
  const std20Arr = calculateStdDev(closes, 20);
  const bbArr = calculateBollingerSeries(closes, 20, 2);
  const atrArr = calculateATR(candles, 14);
  const rsiArr = calculateRSI(closes, 14);
  const adxData = calculateADXSeries(candles, 14);
  const volSmaArr = calculateSMA(volumes, 20);
  const volStdArr = calculateStdDev(volumes, 20);

  const donchian20 = calculateDonchianAt(candles, lastIdx, 20);
  const atr = atrArr[lastIdx] || 0;
  const hh22 = highestHighAt(candles, lastIdx, 22);
  const ll22 = lowestLowAt(candles, lastIdx, 22);
  const volSma20 = volSmaArr[lastIdx] || 0;
  const volStd20 = volStdArr[lastIdx] || 0;
  const relVol = volSma20 > 0 ? lastCandle.volume / volSma20 : 1;
  const volZ = volStd20 > 1e-12 ? (lastCandle.volume - volSma20) / volStd20 : 0;

  return {
    ema50: ema50Arr[lastIdx] ?? lastCandle.close,
    ema200: ema200Arr[lastIdx] ?? lastCandle.close,
    ema20: ema20Arr[lastIdx] ?? lastCandle.close,
    sma20: sma20Arr[lastIdx] ?? lastCandle.close,
    stdDev20: std20Arr[lastIdx] ?? 0,
    atr,
    rsi: rsiArr[lastIdx] ?? 50,
    adx: adxData.adx[lastIdx] ?? 0,
    plusDI: adxData.plusDI[lastIdx] ?? 0,
    minusDI: adxData.minusDI[lastIdx] ?? 0,
    bollingerBands: bbArr[lastIdx] || {
      upper: lastCandle.close,
      middle: lastCandle.close,
      lower: lastCandle.close,
      stdDev: 0,
      zScore: 0,
      widthPercent: 0,
    },
    donchian20,
    chandelierLongStop22: hh22 - 3 * atr,
    chandelierShortStop22: ll22 + 3 * atr,
    volumeSMA20: volSma20,
    relativeVolume: relVol,
    volumeZScore: volZ,
    price: lastCandle.close,
    candleTime: lastCandle.time,
  };
}
