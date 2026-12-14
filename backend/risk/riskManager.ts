import type {
  DeltaProduct,
  ExchangeConfig,
  FutureSetup,
  TradeRecord,
} from '../../src/types/index.js';
import { roundToTickSize } from '../strategies/futureSetupEngine.js';

export interface RiskValidationResult {
  allowed: boolean;
  blockReason?: string;
  calculatedLeverage: number;
  calculatedQuantity: number; // Delta contract lots
  calculatedBaseQty: number; // Underlying base units
  calculatedCapitalRequired: number; // Required margin in USD
  calculatedRiskUsd: number;
  effectiveRiskReward: number;
  contractValue: number;
  tickSize?: string;
}

export class RiskManager {
  public resolveContractValue(symbol: string, product?: DeltaProduct | null): number {
    if (product?.contract_value) {
      const parsed = parseFloat(String(product.contract_value));
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    const upper = (symbol || '').toUpperCase();
    if (upper.startsWith('BTC')) return 0.001;
    if (upper.startsWith('ETH')) return 0.01;
    if (upper.startsWith('SOL')) return 0.1;
    return 1;
  }

  /**
   * Pre-trade risk & position sizing gate:
   * - Risk per trade: Strategy A = 1% equity, Strategy B = 0.5% equity (configurable)
   * - PositionSizeBase = (Equity * risk%) / |Entry - Stop|
   * - Converts to Delta contracts using product.contract_value, lot step & min order size
   * - Leverage capped at maxLeverageCap (default 3x), margin checked against equity/balance
   * - Max open trades (default 5), max portfolio risk (default 5%), daily loss limit (default 3%)
   */
  public validateTrade(
    setup: FutureSetup,
    config: ExchangeConfig,
    activeTrades: TradeRecord[],
    currentDailyLoss: number,
    availableBalance: number,
    maxInstrumentLeverage = 100,
    product?: DeltaProduct | null,
    isManual = false
  ): RiskValidationResult {
    const baseEquity =
      availableBalance > 0
        ? config.tradingCapital > 0
          ? Math.min(availableBalance, config.tradingCapital)
          : availableBalance
        : config.tradingCapital || 10000;

    // 1. Daily Loss Circuit Breaker (3% equity default AND optional fixed $ cap)
    const maxDailyLossPct = config.maxDailyLossPercent ?? 3.0;
    const dailyLossPctUsd = baseEquity * (maxDailyLossPct / 100);
    const effectiveDailyLossUsd =
      config.maxDailyLoss && config.maxDailyLoss > 0
        ? Math.min(dailyLossPctUsd, config.maxDailyLoss)
        : dailyLossPctUsd;

    if (currentDailyLoss >= effectiveDailyLossUsd && effectiveDailyLossUsd > 0) {
      return {
        allowed: false,
        blockReason: `MAX DAILY LOSS REACHED ($${currentDailyLoss.toFixed(2)} >= $${effectiveDailyLossUsd.toFixed(2)} / ${maxDailyLossPct}% equity). New entries halted for today.`,
        calculatedLeverage: 1,
        calculatedQuantity: 0,
        calculatedBaseQty: 0,
        calculatedCapitalRequired: 0,
        calculatedRiskUsd: 0,
        effectiveRiskReward: setup.riskReward,
        contractValue: this.resolveContractValue(setup.coin, product),
        tickSize: product?.tick_size || setup.tickSize,
      };
    }

    // 2. Max Open Trades Guard (default 5)
    const openTrades = activeTrades.filter((t) => t.status === 'OPEN');
    const maxOpenTrades = config.maxOpenTrades ?? 5;
    if (openTrades.length >= maxOpenTrades) {
      return {
        allowed: false,
        blockReason: `MAX OPEN TRADES REACHED (${openTrades.length}/${maxOpenTrades}). Order blocked until an existing position closes.`,
        calculatedLeverage: 1,
        calculatedQuantity: 0,
        calculatedBaseQty: 0,
        calculatedCapitalRequired: 0,
        calculatedRiskUsd: 0,
        effectiveRiskReward: setup.riskReward,
        contractValue: this.resolveContractValue(setup.coin, product),
        tickSize: product?.tick_size || setup.tickSize,
      };
    }

    // 3. Duplicate Open Trade Prevention per Coin
    const existingSameCoin = openTrades.find((t) => t.coin === setup.coin);
    if (existingSameCoin && !isManual) {
      return {
        allowed: false,
        blockReason: `An active trade for ${setup.coin} is already OPEN. Duplicate position prevented.`,
        calculatedLeverage: 1,
        calculatedQuantity: 0,
        calculatedBaseQty: 0,
        calculatedCapitalRequired: 0,
        calculatedRiskUsd: 0,
        effectiveRiskReward: setup.riskReward,
        contractValue: this.resolveContractValue(setup.coin, product),
        tickSize: product?.tick_size || setup.tickSize,
      };
    }

    // 4. Strategy B Mandatory Reward/Risk >= 1 check
    if (setup.strategyType === 'MEAN_REV_B' && setup.riskReward < 1 && !isManual) {
      return {
        allowed: false,
        blockReason: `Strategy B R:R violation (${setup.riskReward}:1 < 1.0:1 minimum).`,
        calculatedLeverage: 1,
        calculatedQuantity: 0,
        calculatedBaseQty: 0,
        calculatedCapitalRequired: 0,
        calculatedRiskUsd: 0,
        effectiveRiskReward: setup.riskReward,
        contractValue: this.resolveContractValue(setup.coin, product),
        tickSize: product?.tick_size || setup.tickSize,
      };
    }

    // 5. Portfolio Total Risk Cap (default 5% of equity across all open trades)
    const maxPortfolioRiskPct = config.maxPortfolioRiskPercent ?? 5.0;
    const isStrategyB = setup.strategyType === 'MEAN_REV_B';
    const tradeRiskPct = isStrategyB
      ? config.strategyBRiskPercent ?? 0.5
      : config.strategyARiskPercent ?? 1.0;

    const currentOpenRiskUsd = openTrades.reduce((sum, t) => {
      if (t.riskUsd && t.riskUsd > 0) return sum + t.riskUsd;
      const cv = t.contractValue || this.resolveContractValue(t.coin, null);
      const entry = t.actualFillPrice || t.entryPrice;
      const slDist = Math.abs(entry - t.sl);
      return sum + (slDist > 0 ? slDist * t.quantity * cv : (t.capitalUsed || 0) * 0.1);
    }, 0);

    const maxPortfolioRiskUsd = baseEquity * (maxPortfolioRiskPct / 100);
    const targetRiskUsd = baseEquity * (tradeRiskPct / 100);

    if (currentOpenRiskUsd + targetRiskUsd > maxPortfolioRiskUsd * 1.001 && !isManual) {
      return {
        allowed: false,
        blockReason: `MAX PORTFOLIO RISK REACHED (Open Risk $${currentOpenRiskUsd.toFixed(2)} + New $${targetRiskUsd.toFixed(2)} > ${maxPortfolioRiskPct}% cap $${maxPortfolioRiskUsd.toFixed(2)}).`,
        calculatedLeverage: 1,
        calculatedQuantity: 0,
        calculatedBaseQty: 0,
        calculatedCapitalRequired: 0,
        calculatedRiskUsd: 0,
        effectiveRiskReward: setup.riskReward,
        contractValue: this.resolveContractValue(setup.coin, product),
        tickSize: product?.tick_size || setup.tickSize,
      };
    }

    // 6. Position Sizing Math:
    // PositionSizeBase = (Equity * risk%) / |Entry - Stop|
    const tickSize = product?.tick_size || setup.tickSize;
    const entryPrice = roundToTickSize(setup.entryPrice, tickSize) || setup.entryPrice;
    const stopPrice = roundToTickSize(setup.sl, tickSize) || setup.sl;
    const stopDistance = Math.abs(entryPrice - stopPrice);

    if (entryPrice <= 0 || stopDistance <= 0) {
      return {
        allowed: false,
        blockReason: `Invalid Entry ($${entryPrice}) or Stop ($${stopPrice}) distance for position sizing.`,
        calculatedLeverage: 1,
        calculatedQuantity: 0,
        calculatedBaseQty: 0,
        calculatedCapitalRequired: 0,
        calculatedRiskUsd: 0,
        effectiveRiskReward: setup.riskReward,
        contractValue: this.resolveContractValue(setup.coin, product),
        tickSize,
      };
    }

    const contractValue = this.resolveContractValue(setup.coin, product);
    const positionSizeBase = targetRiskUsd / stopDistance;

    // Delta contract size is integer lots (step 1 contract, min_size 1)
    const lotStep = 1;
    const minOrderSize = 1;
    const configuredLotSize = Number(config.lotSize);
    let contracts: number;

    if (Number.isFinite(configuredLotSize) && configuredLotSize > 0) {
      // Strictly honor the user's Exchange Settings Lot Size across EVERY coin
      contracts = Math.max(minOrderSize, Math.round(configuredLotSize));
    } else {
      contracts = Math.floor(positionSizeBase / contractValue / lotStep) * lotStep;
      if (contracts < minOrderSize) {
        const minContractRiskUsd = minOrderSize * contractValue * stopDistance;
        if (minContractRiskUsd <= targetRiskUsd * 1.5 || isManual) {
          contracts = minOrderSize;
        } else {
          return {
            allowed: false,
            blockReason: `Calculated position size (${(positionSizeBase / contractValue).toFixed(2)} contracts) is below min_size=${minOrderSize} and 1 contract risks $${minContractRiskUsd.toFixed(2)} (> 1.5x $${targetRiskUsd.toFixed(2)} budget).`,
            calculatedLeverage: 1,
            calculatedQuantity: 0,
            calculatedBaseQty: 0,
            calculatedCapitalRequired: 0,
            calculatedRiskUsd: minContractRiskUsd,
            effectiveRiskReward: setup.riskReward,
            contractValue,
            tickSize,
          };
        }
      }
    }

    // 7. Leverage Resolution:
    // - MANUAL mode uses user's exact manualLeverage (bounded only by exchange instrument limit)
    // - AUTOMATIC mode respects maxLeverageCap (default 3x)
    const maxLevCap = Math.max(1, config.maxLeverageCap ?? 3);
    const requestedLev = config.manualLeverage && config.manualLeverage > 0 ? config.manualLeverage : maxLevCap;
    const finalLeverage =
      config.leverageMode === 'MANUAL'
        ? Math.max(1, Math.min(requestedLev, maxInstrumentLeverage))
        : Math.max(1, Math.min(requestedLev, maxLevCap, maxInstrumentLeverage));

    let notionalUsd = contracts * contractValue * entryPrice;
    let requiredMargin = notionalUsd / finalLeverage;

    const openMarginUsed = openTrades.reduce((sum, t) => sum + (t.capitalUsed || t.margin || 0), 0);
    const freeMargin = Math.max(0, baseEquity - openMarginUsed);

    if (requiredMargin > freeMargin && !isManual) {
      if (Number.isFinite(configuredLotSize) && configuredLotSize > 0) {
        return {
          allowed: false,
          blockReason: `INSUFFICIENT MARGIN for configured lotSize=${contracts}: Required $${requiredMargin.toFixed(2)} at ${finalLeverage}x leverage, free margin $${freeMargin.toFixed(2)}.`,
          calculatedLeverage: finalLeverage,
          calculatedQuantity: 0,
          calculatedBaseQty: 0,
          calculatedCapitalRequired: requiredMargin,
          calculatedRiskUsd: contracts * contractValue * stopDistance,
          effectiveRiskReward: setup.riskReward,
          contractValue,
          tickSize,
        };
      }
      const maxAffordableContracts = Math.floor((freeMargin * finalLeverage) / (contractValue * entryPrice));
      if (maxAffordableContracts < minOrderSize) {
        return {
          allowed: false,
          blockReason: `INSUFFICIENT MARGIN: Required $${requiredMargin.toFixed(2)} at ${finalLeverage}x leverage, free margin $${freeMargin.toFixed(2)}.`,
          calculatedLeverage: finalLeverage,
          calculatedQuantity: 0,
          calculatedBaseQty: 0,
          calculatedCapitalRequired: requiredMargin,
          calculatedRiskUsd: contracts * contractValue * stopDistance,
          effectiveRiskReward: setup.riskReward,
          contractValue,
          tickSize,
        };
      }
      contracts = maxAffordableContracts;
      notionalUsd = contracts * contractValue * entryPrice;
      requiredMargin = notionalUsd / finalLeverage;
    }

    const actualBaseQty = contracts * contractValue;
    const actualRiskUsd = Math.round(actualBaseQty * stopDistance * 100) / 100;

    return {
      allowed: true,
      calculatedLeverage: finalLeverage,
      calculatedQuantity: contracts,
      calculatedBaseQty: Math.round(actualBaseQty * 1000000) / 1000000,
      calculatedCapitalRequired: Math.round(requiredMargin * 10000) / 10000,
      calculatedRiskUsd: actualRiskUsd,
      effectiveRiskReward: setup.riskReward,
      contractValue,
      tickSize,
    };
  }
}
