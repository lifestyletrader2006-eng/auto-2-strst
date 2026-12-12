import type {
  DeltaProduct,
  DeltaTicker,
  PriceChangeDistributionState,
  DistributionBucket,
  ExchangeConfig,
} from '../../src/types/index.js';

const ALLOWED_FUTURES_CONTRACT_TYPES = new Set([
  'perpetual_futures',
  'perpetual_future',
  'futures',
  'future',
]);

const EXCLUDED_CONTRACT_TYPES = new Set([
  'spot',
  'call_options',
  'put_options',
  'move_options',
  'binary_call_options',
  'binary_put_options',
  'interest_rate_swaps',
  'spreads',
]);

/**
 * Authoritative Delta Exchange futures/perpetual contract classifier.
 * Handles Delta's plural `perpetual_futures` as well as `perpetual_future`/`futures`
 * while strictly excluding `spot`, `call_options`, `put_options`, `move_options`,
 * `binary_call_options`, `binary_put_options`, and option/spot symbol prefixes.
 */
export function isFuturesContract(contractType?: string, symbol?: string): boolean {
  if (symbol) {
    const upper = symbol.toUpperCase().trim();
    if (
      upper.startsWith('C-') ||
      upper.startsWith('P-') ||
      upper.startsWith('MV-') ||
      upper.startsWith('B-C-') ||
      upper.startsWith('B-P-') ||
      upper.includes('_USDT') ||
      upper.includes('_USDC')
    ) {
      return false;
    }
  }
  if (contractType) {
    const norm = contractType.toLowerCase().trim();
    if (EXCLUDED_CONTRACT_TYPES.has(norm)) return false;
    if (ALLOWED_FUTURES_CONTRACT_TYPES.has(norm)) return true;
    return norm.includes('future') && !norm.includes('option') && !norm.includes('spot');
  }
  return Boolean(symbol);
}

export class PriceChangeDistributionEngine {
  private lastState: PriceChangeDistributionState | null = null;
  private lastComputeTime = 0;

  public reset(): void {
    this.lastState = null;
    this.lastComputeTime = 0;
  }

  /**
   * Filters strictly to Delta perpetual / futures contracts (never spot, binary options, move options, or C-/P- options).
   * When live `futuresProducts` are supplied, also restricts tickers to matching operational futures symbols so
   * StatusDashboard Total Futures and PCD Total Universe match 1-to-1.
   */
  public static filterFuturesTickers(
    tickers: DeltaTicker[],
    futuresProducts?: DeltaProduct[]
  ): DeltaTicker[] {
    if (!Array.isArray(tickers)) return [];

    const allowedSymbols =
      futuresProducts && futuresProducts.length > 0
        ? new Set(
            futuresProducts
              .filter(
                (p) =>
                  p?.symbol &&
                  isFuturesContract(p.contract_type, p.symbol) &&
                  (!p.trading_status || p.trading_status === 'operational')
              )
              .map((p) => p.symbol)
          )
        : null;

    return tickers.filter((t) => {
      if (!t || !t.symbol) return false;
      if (!isFuturesContract(t.contract_type, t.symbol)) return false;
      if (allowedSymbols && allowedSymbols.size > 0 && !allowedSymbols.has(t.symbol)) {
        return false;
      }
      return (
        t.price_change_percent_24h !== undefined ||
        t.ltp_change_24h !== undefined ||
        t.mark_change_24h !== undefined ||
        Number(t.close) > 0 ||
        Number(t.mark_price) > 0
      );
    });
  }

  /**
   * Computes the full 7-bracket Price Change Distribution from live Delta Futures tickers.
   */
  public computeDistribution(
    tickers: DeltaTicker[],
    futuresProducts?: DeltaProduct[]
  ): PriceChangeDistributionState {
    const validTickers = PriceChangeDistributionEngine.filterFuturesTickers(tickers, futuresProducts);

    const totalCoins = validTickers.length;
    if (totalCoins === 0) {
      return this.getEmptyState();
    }

    let positiveCount = 0;
    let negativeCount = 0;
    let neutralCount = 0;

    const bucketDefs = [
      { range: '< -10%', min: -Infinity, max: -10, color: '#ef4444' },
      { range: '-10% to -5%', min: -10, max: -5, color: '#f87171' },
      { range: '-5% to -2%', min: -5, max: -2, color: '#fb923c' },
      { range: '-2% to +2%', min: -2, max: 2, color: '#94a3b8' },
      { range: '+2% to +5%', min: 2, max: 5, color: '#38bdf8' },
      { range: '+5% to +10%', min: 5, max: 10, color: '#4ade80' },
      { range: '> +10%', min: 10, max: Infinity, color: '#10b981' },
    ];

    const bucketCoins: Record<number, Array<{ symbol: string; change24h: number; volume: number }>> = {
      0: [],
      1: [],
      2: [],
      3: [],
      4: [],
      5: [],
      6: [],
    };

    for (const t of validTickers) {
      const rawChg =
        t.price_change_percent_24h !== undefined
          ? Number(t.price_change_percent_24h)
          : t.ltp_change_24h !== undefined
          ? Number(t.ltp_change_24h)
          : t.mark_change_24h !== undefined
          ? Number(t.mark_change_24h)
          : 0;
      const change = Number.isFinite(rawChg) ? rawChg : 0;
      const vol = Number(t.turnover ?? t.volume ?? 0);

      if (change > 0.05) positiveCount++;
      else if (change < -0.05) negativeCount++;
      else neutralCount++;

      let assigned = false;
      for (let i = 0; i < bucketDefs.length; i++) {
        const b = bucketDefs[i];
        if (change >= b.min && change < b.max) {
          bucketCoins[i].push({ symbol: t.symbol, change24h: change, volume: vol });
          assigned = true;
          break;
        }
      }
      if (!assigned) {
        if (change >= 10) bucketCoins[6].push({ symbol: t.symbol, change24h: change, volume: vol });
        else if (change <= -10) bucketCoins[0].push({ symbol: t.symbol, change24h: change, volume: vol });
      }
    }

    const buckets: DistributionBucket[] = bucketDefs.map((def, idx) => {
      const coins = bucketCoins[idx].sort((a, b) => b.volume - a.volume);
      const count = coins.length;
      const percent = totalCoins > 0 ? Math.round((count / totalCoins) * 1000) / 10 : 0;
      return {
        range: def.range,
        min: def.min,
        max: def.max,
        count,
        percent,
        color: def.color,
        coins,
      };
    });

    const bullishRatio = totalCoins > 0 ? Math.round((positiveCount / totalCoins) * 1000) / 10 : 50;
    const bearishRatio = totalCoins > 0 ? Math.round((negativeCount / totalCoins) * 1000) / 10 : 50;

    let marketRegime: PriceChangeDistributionState['marketRegime'] = 'NEUTRAL_CHOP';
    let regimeLabel = 'Neutral Compression / Balanced Breadth';
    let regimeAdvice = 'Market breadth is balanced across Delta futures. ADX regime switch determines Strategy A vs B.';

    const chopBucketPercent = buckets[3].percent;

    if (chopBucketPercent >= 60) {
      marketRegime = 'NEUTRAL_CHOP';
      regimeLabel = `Range Compression (${chopBucketPercent}% in [-2%, +2%])`;
      regimeAdvice = 'Low expansion across futures. Strategy B (Mean Reversion when ADX <= 20) favored over breakouts.';
    } else if (bullishRatio >= 65) {
      marketRegime = 'STRONG_BULLISH';
      regimeLabel = `Strong Bullish Breadth (${bullishRatio}% Green)`;
      regimeAdvice = 'Broad futures rally. Strategy A Long breakouts (ADX >= 25) aligned with market breadth.';
    } else if (bullishRatio >= 55) {
      marketRegime = 'MODERATE_BULLISH';
      regimeLabel = `Moderate Bullish Drift (${bullishRatio}% Green)`;
      regimeAdvice = 'Positive breadth bias on Delta futures.';
    } else if (bearishRatio >= 65) {
      marketRegime = 'STRONG_BEARISH';
      regimeLabel = `Strong Bearish Breadth (${bearishRatio}% Red)`;
      regimeAdvice = 'Broad futures selloff. Strategy A Short breakdowns favored; Longs gated unless outlier.';
    } else if (bearishRatio >= 55) {
      marketRegime = 'MODERATE_BEARISH';
      regimeLabel = `Moderate Bearish Drift (${bearishRatio}% Red)`;
      regimeAdvice = 'Downside breadth bias on Delta futures.';
    }

    const relativeStrengthCoins: Array<{ symbol: string; change24h: number; reason: string }> = [];
    const relativeWeaknessCoins: Array<{ symbol: string; change24h: number; reason: string }> = [];

    for (const t of validTickers) {
      const change = Number(t.price_change_percent_24h ?? 0);
      if (change >= 4.0) {
        relativeStrengthCoins.push({
          symbol: t.symbol,
          change24h: change,
          reason:
            bearishRatio >= 55
              ? `Outperforming bearish market (${change.toFixed(1)}% vs ${bearishRatio}% Red)`
              : `Top Futures Momentum Leader (+${change.toFixed(1)}%)`,
        });
      } else if (change <= -4.0) {
        relativeWeaknessCoins.push({
          symbol: t.symbol,
          change24h: change,
          reason: `Weakest Futures Laggard (${change.toFixed(1)}%)`,
        });
      }
    }

    relativeStrengthCoins.sort((a, b) => b.change24h - a.change24h);
    relativeWeaknessCoins.sort((a, b) => a.change24h - b.change24h);

    const state: PriceChangeDistributionState = {
      totalCoins,
      positiveCoins: positiveCount,
      negativeCoins: negativeCount,
      neutralCoins: neutralCount,
      bullishRatio,
      bearishRatio,
      marketRegime,
      regimeLabel,
      regimeAdvice,
      buckets,
      relativeStrengthCoins: relativeStrengthCoins.slice(0, 15),
      relativeWeaknessCoins: relativeWeaknessCoins.slice(0, 15),
      updatedAt: new Date().toISOString(),
    };

    this.lastState = state;
    this.lastComputeTime = Date.now();
    return state;
  }

  public getCachedState(): PriceChangeDistributionState {
    if (this.lastState) return this.lastState;
    return this.getEmptyState();
  }

  public evaluateBreadthPermission(
    direction: 'BUY/LONG' | 'SELL/SHORT',
    symbol: string,
    change24h: number,
    config: ExchangeConfig,
    strategyType?: 'TREND_A' | 'MEAN_REV_B'
  ): { allowed: boolean; reason: string; scoreBonus: number } {
    if (!config.pcdEnabled) {
      return { allowed: true, reason: 'PCD Breadth filter disabled', scoreBonus: 0 };
    }

    const state = this.getCachedState();
    if (state.totalCoins === 0) {
      return { allowed: true, reason: 'PCD calibrating (no tickers cached yet)', scoreBonus: 0 };
    }

    const isLong = direction.includes('BUY') || direction.includes('LONG');
    const minOutlierGain = config.pcdMinOutlierGainPercent ?? 5.0;
    const isOutlier = change24h >= minOutlierGain;
    const bonus = config.pcdConfluenceScoreBonus ?? 10;

    if (config.pcdChopProtectionEnabled && state.marketRegime === 'NEUTRAL_CHOP' && strategyType !== 'MEAN_REV_B') {
      const isStrongLeader = Math.abs(change24h) >= minOutlierGain;
      if (!isStrongLeader) {
        return {
          allowed: false,
          reason: `PCD Chop Protection: ${state.buckets[3]?.percent || 0}% futures compressed in [-2%, +2%].`,
          scoreBonus: 0,
        };
      }
    }

    if (config.pcdBreadthFilterEnabled) {
      const minBullishRatio = config.pcdMinBullishRatioForLongs ?? 40;
      const minBearishRatio = config.pcdMaxBearishRatioForShorts ?? 40;

      if (isLong && state.bullishRatio < minBullishRatio) {
        if (config.pcdAllowOutliersInOppositeMarket && isOutlier) {
          return {
            allowed: true,
            reason: `PCD Relative Strength Exemption: ${symbol} (+${change24h.toFixed(1)}%) defying ${state.bearishRatio}% Red market.`,
            scoreBonus: Math.round(bonus * 1.5),
          };
        }
        return {
          allowed: false,
          reason: `PCD Breadth Gate: Bullish futures ${state.bullishRatio}% < ${minBullishRatio}% threshold.`,
          scoreBonus: 0,
        };
      }

      if (!isLong && state.bearishRatio < minBearishRatio) {
        if (config.pcdAllowOutliersInOppositeMarket && change24h <= -minOutlierGain) {
          return {
            allowed: true,
            reason: `PCD Relative Weakness Exemption: ${symbol} (${change24h.toFixed(1)}%) breaking down vs ${state.bullishRatio}% Green market.`,
            scoreBonus: Math.round(bonus * 1.5),
          };
        }
        return {
          allowed: false,
          reason: `PCD Breadth Gate: Bearish futures ${state.bearishRatio}% < ${minBearishRatio}% threshold.`,
          scoreBonus: 0,
        };
      }
    }

    return { allowed: true, reason: 'PCD Breadth check passed', scoreBonus: bonus };
  }

  private getEmptyState(): PriceChangeDistributionState {
    return {
      totalCoins: 0,
      positiveCoins: 0,
      negativeCoins: 0,
      neutralCoins: 0,
      bullishRatio: 50,
      bearishRatio: 50,
      marketRegime: 'NEUTRAL_CHOP',
      regimeLabel: 'Calibrating Delta Futures Breadth...',
      regimeAdvice: 'Computing 24H price change distribution across Delta perpetual & futures contracts.',
      buckets: [],
      relativeStrengthCoins: [],
      relativeWeaknessCoins: [],
      updatedAt: new Date().toISOString(),
    };
  }
}
