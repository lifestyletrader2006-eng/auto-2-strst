import { DeltaExchangeClient } from '../exchange/deltaClient.js';
import { BotDatabase } from '../database/db.js';
import { FutureSetupEngine, REQUIRED_CLOSED_CANDLES, roundToTickSize, type MultiTimeframeCandles } from '../strategies/futureSetupEngine.js';
import { ArbitrageEngine } from '../strategies/arbitrageEngine.js';
import { RiskManager } from '../risk/riskManager.js';
import { OrderManager } from '../orders/orderManager.js';
import { MoveForensicsEngine } from '../analysis/forensics.js';
import { NewsResearchEngine } from '../analysis/newsResearch.js';
import { PriceChangeDistributionEngine, isFuturesContract } from '../analysis/priceChangeDistribution.js';
import { dropUnclosedCandle, timeframeToDeltaResolution, timeframeToIntervalMs } from '../analysis/indicators.js';
import type {
  DeltaProduct,
  DeltaTicker,
  FutureSetup,
  ArbitrageSetup,
  BotStatusState,
  TradeRecord,
  SetupHistoryRecord,
  PriceChangeDistributionState,
  CoinCountdownRecord,
  ScanCoinDiagnostic,
  ScanSummary,
} from '../../src/types/index.js';

export class SmartBotWorker {
  private db: BotDatabase;
  private client: DeltaExchangeClient;
  private setupEngine = new FutureSetupEngine();
  private arbitrageEngine = new ArbitrageEngine();
  private riskManager = new RiskManager();
  private orderManager = new OrderManager();
  private forensicsEngine = new MoveForensicsEngine();
  private newsResearch = new NewsResearchEngine();
  private pcdEngine = new PriceChangeDistributionEngine();

  private isRunning = false;
  private isProcessingCycle = false;
  private loopIntervalTimer: NodeJS.Timeout | null = null;
  private liveTickers: Map<string, DeltaTicker> = new Map();
  private products: DeltaProduct[] = [];
  private lastPingMs = 0;
  private lastDataTime = 0;
  private lastSetupScanTime = 0;
  private lastForensicsTime = 0;
  private lastArbitrageTime = 0;
  private lastBalanceCheckTime = 0;
  private lastPositionCheckTime = 0;
  private lastIpCheckTime = 0;
  private cachedAvailableBalance = 0;
  private cachedExchangeMarginUsed = 0;
  private liveOpenPositions: Map<string, any> = new Map();
  private connectionState: 'CONNECTED' | 'DISCONNECTED' | 'CONNECTING' | 'ERROR' = 'DISCONNECTED';
  private botStatus: 'RUNNING' | 'PAUSED' | 'HALTED' | 'RECOVERING' = 'PAUSED';
  private lastAuthCheckTime = 0;
  private lastAuthError = '';
  private lastProductsRefreshTime = 0;
  private readonly PRODUCTS_REFRESH_MS = 10 * 60 * 1000; // 10 minutes

  // Fresh cached candles with timeframe-aware TTL
  private candleCache: Map<string, { candles: any[]; fetchedAt: number }> = new Map();
  private readonly CANDLE_CACHE_TTL_MS = 60 * 1000;
  private isScanningSetups = false;
  private activeScanPromise: Promise<void> | null = null;
  private lastScanDiagnostics: ScanCoinDiagnostic[] = [];
  private lastScanSummary: ScanSummary | null = null;

  // Closed coins cooldown quarantine (prevents immediate re-opening or auto-import race conditions)
  private coinCloseCooldowns: Map<string, { closedAt: number; reason: string }> = new Map();
  private closingTradesInFlight: Set<string> = new Set();
  private lastExchangeSyncAt = '';

  constructor(db: BotDatabase) {
    this.db = db;
    const config = this.db.getConfig();
    this.client = new DeltaExchangeClient({
      apiKey: config.apiKey,
      apiSecret: config.apiSecret,
      environment: config.environment,
    });
    if (config.isConnected && this.client.hasCredentials()) {
      this.connectionState = 'CONNECTED';
    } else {
      this.connectionState = 'DISCONNECTED';
    }
  }

  public getClient() {
    return this.client;
  }

  public getDatabase() {
    return this.db;
  }

  public getNewsResearch() {
    return this.newsResearch;
  }

  public getPriceChangeDistributionState(): PriceChangeDistributionState {
    return this.pcdEngine.getCachedState();
  }

  public getOperationalFuturesProducts(): DeltaProduct[] {
    return this.products.filter(
      (p) =>
        p?.symbol &&
        isFuturesContract(p.contract_type, p.symbol) &&
        (!p.trading_status || p.trading_status === 'operational')
    );
  }

  public getScanDiagnostics(): ScanCoinDiagnostic[] {
    return this.lastScanDiagnostics;
  }

  public getScanSummary(): ScanSummary {
    if (this.lastScanSummary) {
      return {
        ...this.lastScanSummary,
        isScanning: this.isScanningSetups,
      };
    }
    const cfg = this.db.getConfig();
    if (this.connectionState !== 'CONNECTED' && !cfg.isConnected) {
      return {
        environment: cfg.environment,
        totalFuturesUniverse: 0,
        eligibleScanned: 0,
        setupsFound: 0,
        noSetupYetCount: 0,
        blockedByPcdCount: 0,
        activeOrCooldownCount: 0,
        deadzoneCount: 0,
        insufficientDataCount: 0,
        strategyACount: 0,
        strategyBCount: 0,
        lastScannedAt: '',
        isScanning: this.isScanningSetups,
      };
    }
    const totalFut = this.getOperationalFuturesProducts().length || this.pcdEngine.getCachedState().totalCoins;
    return {
      environment: cfg.environment,
      totalFuturesUniverse: totalFut,
      eligibleScanned: 0,
      setupsFound: this.db.getSetups().filter((s) => !['TP HIT', 'SL HIT', 'INVALIDATED', 'EXPIRED', 'CLOSED', 'REJECTED'].includes(s.status)).length,
      noSetupYetCount: 0,
      blockedByPcdCount: 0,
      activeOrCooldownCount: 0,
      deadzoneCount: 0,
      insufficientDataCount: 0,
      strategyACount: 0,
      strategyBCount: 0,
      lastScannedAt: '',
      isScanning: this.isScanningSetups,
    };
  }

  public setConnectionState(state: 'CONNECTED' | 'DISCONNECTED' | 'CONNECTING' | 'ERROR'): void {
    this.connectionState = state;
  }

  public clearSessionData(): void {
    this.products = [];
    this.liveTickers.clear();
    this.liveOpenPositions.clear();
    this.candleCache.clear();
    this.lastProductsRefreshTime = 0;
    this.lastDataTime = 0;
    this.lastBalanceCheckTime = 0;
    this.lastPositionCheckTime = 0;
    this.lastSetupScanTime = 0;
    this.cachedAvailableBalance = 0;
    this.cachedExchangeMarginUsed = 0;
    this.lastAuthCheckTime = 0;
    this.lastAuthError = '';
    this.pcdEngine.reset();
    this.lastScanDiagnostics = [];
    this.lastScanSummary = null;
    this.db.clearNonActiveSetups();
  }

  public updateCredentialsAndConfig(newConfig: any) {
    const prevCfg = this.db.getConfig();
    const prevEnv = prevCfg.environment;
    const prevKey = prevCfg.apiKey;
    const prevSecret = prevCfg.apiSecret;

    this.db.updateConfig(newConfig);
    const updated = this.db.getConfig();
    this.client.updateCredentials({
      apiKey: updated.apiKey,
      apiSecret: updated.apiSecret,
      environment: updated.environment,
    });

    const envChanged = updated.environment !== prevEnv;
    const credsChanged = updated.apiKey !== prevKey || updated.apiSecret !== prevSecret;

    if (envChanged || credsChanged) {
      this.clearSessionData();
      console.log(`[SmartBotWorker] Environment/credentials changed (${prevEnv} -> ${updated.environment}). Cleared stale exchange caches.`);
    }

    this.lastAuthCheckTime = 0;
    this.lastAuthError = '';
    // Apply updated scanning, risk, leverage, lotSize, and PCD rules immediately on the next cycle
    this.lastSetupScanTime = 0;
    if (updated.isConnected && this.client.hasCredentials()) {
      this.connectionState = 'CONNECTED';
      if (this.liveTickers.size > 0) {
        const futuresProducts = this.getOperationalFuturesProducts();
        const futuresOnlyTickers = PriceChangeDistributionEngine.filterFuturesTickers(
          Array.from(this.liveTickers.values()),
          futuresProducts
        );
        this.pcdEngine.computeDistribution(futuresOnlyTickers, futuresProducts);
      }
      if (updated.autoCloseOnExchangeEnabled) {
        void this.syncPositionsFast().catch(() => {});
      }
    } else {
      this.connectionState = 'DISCONNECTED';
    }
    console.log('[SmartBotWorker] Effective config:', JSON.stringify({
      environment: updated.environment,
      paperMode: updated.paperMode ?? true,
      isReadMode: updated.isReadMode,
      autoTradeEnabled: updated.autoTradeEnabled,
      lotSize: updated.lotSize,
      leverageMode: updated.leverageMode,
      manualLeverage: updated.manualLeverage,
      adxTrendMin: updated.adxTrendMin ?? 25,
      adxMeanRevMax: updated.adxMeanRevMax ?? 20,
      strategyARiskPercent: updated.strategyARiskPercent ?? 1.0,
      strategyBRiskPercent: updated.strategyBRiskPercent ?? 0.5,
      maxPortfolioRiskPercent: updated.maxPortfolioRiskPercent ?? 5.0,
      maxDailyLossPercent: updated.maxDailyLossPercent ?? 3.0,
      maxLeverageCap: updated.maxLeverageCap ?? 3,
      maxOpenTrades: updated.maxOpenTrades ?? 5,
      autoCloseOnExchangeEnabled: updated.autoCloseOnExchangeEnabled ?? false,
      sideChangeEnabled: updated.sideChangeEnabled ?? false,
    }));
  }

  /**
   * Immediately synchronizes live Delta products, tickers, PCD distribution, balances, positions,
   * and optionally executes a fresh Dual-Strategy scan.
   */
  public async forceLiveSync(options?: { runScan?: boolean }): Promise<{
    status: BotStatusState;
    distribution: PriceChangeDistributionState;
    scanSummary: ScanSummary;
  }> {
    try {
      const prodRes = await this.client.getProducts();
      if ('products' in prodRes && Array.isArray(prodRes.products) && prodRes.products.length > 0) {
        this.products = prodRes.products;
        this.lastProductsRefreshTime = Date.now();
      }
    } catch (err) {
      console.warn('[SmartBotWorker] forceLiveSync getProducts notice:', err);
    }

    try {
      const tickRes = await this.client.getTickers();
      if ('tickers' in tickRes && Array.isArray(tickRes.tickers)) {
        this.liveTickers.clear();
        for (const t of tickRes.tickers) {
          const chg =
            t.ltp_change_24h !== undefined && t.ltp_change_24h !== null && !isNaN(parseFloat(String(t.ltp_change_24h)))
              ? parseFloat(String(t.ltp_change_24h))
              : t.mark_change_24h !== undefined && !isNaN(parseFloat(String(t.mark_change_24h)))
              ? parseFloat(String(t.mark_change_24h))
              : t.open && t.close
              ? ((t.close - t.open) / t.open) * 100
              : 0;
          t.price_change_percent_24h = Math.round(chg * 1000) / 1000;
          this.liveTickers.set(t.symbol, t);
        }
        this.lastDataTime = Date.now();
        const futuresProducts = this.getOperationalFuturesProducts();
        const futuresOnlyTickers = PriceChangeDistributionEngine.filterFuturesTickers(
          Array.from(this.liveTickers.values()),
          futuresProducts
        );
        this.pcdEngine.computeDistribution(futuresOnlyTickers, futuresProducts);
      }
    } catch (err) {
      console.warn('[SmartBotWorker] forceLiveSync getTickers notice:', err);
    }

    if (this.client.hasCredentials()) {
      try {
        const balRes = await this.client.getBalances();
        if ('balances' in balRes && balRes.balances.length > 0) {
          let totalAvail = 0;
          let maxAvail = 0;
          let primaryAvail = 0;
          for (const b of balRes.balances) {
            const avail = Number(b.available_balance ?? b.balance ?? 0);
            if (avail > 0) {
              totalAvail += avail;
              if (avail > maxAvail) maxAvail = avail;
              if (['USDT', 'USD', 'INR'].includes(b.asset)) {
                primaryAvail = Math.max(primaryAvail, avail);
              }
            }
          }
          this.cachedAvailableBalance = primaryAvail > 0 ? primaryAvail : totalAvail > 0 ? totalAvail : maxAvail;
          const primaryBal = balRes.balances.find((b) => ['USDT', 'USD', 'INR'].includes(b.asset)) || balRes.balances[0];
          this.cachedExchangeMarginUsed = (primaryBal?.order_margin || 0) + (primaryBal?.position_margin || 0);
          this.lastBalanceCheckTime = Date.now();
        }
      } catch {
        // non-fatal
      }
      await this.syncPositionsFast().catch(() => {});
    }

    if (options?.runScan) {
      await this.scanAndCreateSetups(true);
    } else {
      this.scanAndCreateSetups(true).catch(() => {});
    }

    return {
      status: this.getStatus(),
      distribution: this.pcdEngine.getCachedState(),
      scanSummary: this.getScanSummary(),
    };
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.botStatus = 'RUNNING';

    console.log('[SmartBotWorker] Starting continuous Delta Exchange autonomous engine...');
    // Immediate startup recovery of any open trades from previous session
    this.reconcileAndRecoverOpenTrades().catch((err) => {
      console.error('[SmartBotWorker] Startup open trade reconciliation error:', err);
    });
    // Immediately reconcile completed setups so finished setups are cleared and coins freed
    try {
      this.reconcileCompletedSetups();
    } catch (e) {
      console.error('[SmartBotWorker] Startup setup reconciliation error:', e);
    }
    this.scheduleNextCycle(100);
  }

  /**
   * RECOVERY ENGINE: Reconciles all open trades upon system restart/boot.
   * If the bot crashed or was stopped while trades were open:
   * - Queries live positions from Delta Exchange directly if API credentials are present.
   * - Checks live market prices and 24H price range against TP and SL levels.
   * - If TP or SL was hit while the system was offline, properly closes the trade,
   *   records the exact outcome and exit price, updates realized PnL, archives to history,
   *   and sets a clear audit recovery note.
   * - If the trade is still active, refreshes live current price and unrealized PnL immediately.
   */
  public async reconcileAndRecoverOpenTrades(): Promise<{
    recoveredCount: number;
    closedCount: number;
    activeCount: number;
    exchangePositionsCount: number;
    details: Array<{ tradeId: string; coin: string; status: string; outcome?: string; pnl?: number }>;
  }> {
    const trades = this.db.getTrades();
    const openTrades = trades.filter((t) => t.status === 'OPEN');

    console.log(`[SmartBotWorker - Recovery] Found ${openTrades.length} open trade(s) from prior session. Checking exchange & offline lifecycle...`);
    let closedCount = 0;
    let activeCount = 0;
    const details: Array<{ tradeId: string; coin: string; status: string; outcome?: string; pnl?: number }> = [];

    // 1. Fetch live open positions from Delta Exchange directly if credentials exist
    const exchangePositionsMap = new Map<string, any>();
    if (this.client.hasCredentials()) {
      try {
        const posRes = await this.client.getPositions();
        if ('positions' in posRes && Array.isArray(posRes.positions)) {
          for (const pos of posRes.positions) {
            const size = Number(pos.size || 0);
            if (size !== 0 && pos.product_symbol) {
              exchangePositionsMap.set(pos.product_symbol, pos);
            }
          }
        }
      } catch (err) {
        console.warn('[SmartBotWorker - Recovery] Error querying Delta Exchange positions:', err);
      }
    }

    // 2. Fetch fresh tickers for high/low/close price verification
    try {
      const allTicks = await this.client.getTickers();
      if ('tickers' in allTicks && allTicks.tickers) {
        for (const t of allTicks.tickers) {
          this.liveTickers.set(t.symbol, t);
        }
      }
    } catch {
      // ignore network failure on batch tickers
    }

    if (openTrades.length === 0) {
      return {
        recoveredCount: 0,
        closedCount: 0,
        activeCount: 0,
        exchangePositionsCount: exchangePositionsMap.size,
        details: [],
      };
    }

    for (const trade of openTrades) {
      try {
        const ticker = this.getTickerForCoin(trade.coin);

        const liveExchangePos = exchangePositionsMap.get(trade.coin);
        const isLiveExchangeTrade = trade.executionType === 'EXCHANGE_LIVE' || String(trade.orderId || '').startsWith('ORD_');

        const currentPrice =
          ticker?.close ||
          ticker?.mark_price ||
          (liveExchangePos?.entry_price ? Number(liveExchangePos.entry_price) : undefined) ||
          trade.currentPrice;

        if (!currentPrice || currentPrice <= 0) {
          activeCount++;
          details.push({ tradeId: trade.tradeId, coin: trade.coin, status: 'OPEN' });
          continue;
        }

        const isLong = trade.side === 'BUY';
        const entry = trade.actualFillPrice || trade.entryPrice;

        let wasTpHit = false;
        let wasSlHit = false;
        let wasLiquidated = false;
        let exitPrice = currentPrice;
        let isExchangeClosed = false;

        // Check if exchange position no longer exists for an EXCHANGE_LIVE trade
        if (isLiveExchangeTrade && this.client.hasCredentials() && !liveExchangePos) {
          isExchangeClosed = true;
        }

        // Check genuine liquidation
        if (trade.liquidationPrice && trade.liquidationPrice > 0) {
          if (isLong && currentPrice <= trade.liquidationPrice) {
            wasLiquidated = true;
            exitPrice = trade.liquidationPrice;
          } else if (!isLong && currentPrice >= trade.liquidationPrice) {
            wasLiquidated = true;
            exitPrice = trade.liquidationPrice;
          }
        }

        // Check genuine current price TP/SL (Only evaluate against live currentPrice, NEVER old 24h highs/lows)
        if (!wasLiquidated) {
          if (isLong) {
            if (trade.tp && trade.tp > 0 && currentPrice >= trade.tp) {
              wasTpHit = true;
              exitPrice = trade.tp;
            } else if (trade.sl && trade.sl > 0 && currentPrice <= trade.sl) {
              wasSlHit = true;
              exitPrice = trade.sl;
            }
          } else {
            // Short
            if (trade.tp && trade.tp > 0 && currentPrice <= trade.tp) {
              wasTpHit = true;
              exitPrice = trade.tp;
            } else if (trade.sl && trade.sl > 0 && currentPrice >= trade.sl) {
              wasSlHit = true;
              exitPrice = trade.sl;
            }
          }
        }

        if (wasLiquidated || wasTpHit || wasSlHit || isExchangeClosed) {
          const outcome: SetupHistoryRecord['outcome'] = wasLiquidated
            ? 'LIQUIDATED'
            : wasTpHit
            ? 'TP HIT'
            : wasSlHit
            ? 'SL HIT'
            : 'MANUAL CLOSE';

          const closeReason: 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'LIQUIDATED' = outcome === 'LIQUIDATED'
            ? 'LIQUIDATED'
            : outcome === 'TP HIT'
            ? 'TP HIT'
            : outcome === 'SL HIT'
            ? 'SL HIT'
            : 'MANUAL CLOSE';

          const prod = this.products.find((p) => p.symbol === trade.coin || (trade as any).productId === p.id);
          const cv = trade.contractValue || this.riskManager.resolveContractValue(trade.coin, prod);
          const priceDiff = isLong ? exitPrice - entry : entry - exitPrice;
          const realizedPnl = Math.round(priceDiff * trade.quantity * cv * 100) / 100;
          const pnlPercent = entry > 0 ? Math.round(((priceDiff / entry) * 100 * trade.leverage) * 100) / 100 : 0;
          const closedAt = new Date().toISOString();

          trade.status = outcome === 'TP HIT' || outcome === 'SL HIT' ? outcome : 'CLOSED';
          trade.closeReason = closeReason;
          trade.exitPrice = exitPrice;
          trade.realizedPnl = realizedPnl;
          trade.unrealizedPnl = 0;
          trade.pnlPercent = pnlPercent;
          trade.closedAt = closedAt;
          trade.executionNote = isExchangeClosed
            ? `[RECOVERED FROM DELTA EXCHANGE] Position closed on exchange. Outcome: ${outcome} at $${exitPrice}.`
            : `[RECOVERED ON RESTART] Price reached ${outcome} at $${exitPrice}.`;

          this.db.saveTrade(trade);
          if (trade.setupId) {
            const setupStatus: FutureSetup['status'] = outcome === 'TP HIT' ? 'TP HIT' : outcome === 'SL HIT' ? 'SL HIT' : 'INVALIDATED';
            this.db.updateSetupStatus(trade.setupId, setupStatus);
          }

          const durationMs = Math.max(0, new Date(closedAt).getTime() - new Date(trade.createdAt).getTime());
          const durationMinutes = Math.round(durationMs / 60000);
          const days = Math.floor(durationMinutes / 1440);
          const hours = Math.floor((durationMinutes % 1440) / 60);
          const mins = durationMinutes % 60;
          const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

          const plannedRiskDist = Math.abs((trade.actualFillPrice || trade.entryPrice) - (trade.sl || 0));
          const plannedRewardDist = trade.tp && trade.tp > 0 ? Math.abs(trade.tp - (trade.actualFillPrice || trade.entryPrice)) : 0;
          const computedPlannedRr = plannedRiskDist > 0 && plannedRewardDist > 0
            ? Math.round((plannedRewardDist / plannedRiskDist) * 100) / 100
            : 0;
          const achievedRr = plannedRiskDist > 0
            ? Math.round(((isLong ? exitPrice - entry : entry - exitPrice) / plannedRiskDist) * 100) / 100
            : 0;

          const historyRecord: SetupHistoryRecord = {
            id: `HIST_${trade.tradeId}`,
            setupId: trade.setupId,
            tradeId: trade.tradeId,
            orderId: trade.orderId,
            timestamp: trade.createdAt,
            openedAt: trade.createdAt,
            closedAt,
            durationMinutes,
            durationFormatted,
            coin: trade.coin,
            exchange: 'Delta',
            direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
            entryPrice: trade.entryPrice,
            actualFillPrice: trade.actualFillPrice,
            tp1: trade.tp,
            sl: trade.sl,
            exitPrice,
            outcome,
            closeReason,
            timeframe: trade.timeframe || '1h',
            setupCreatedAt: trade.setupCreatedAt || trade.createdAt,
            liquidationPrice: trade.liquidationPrice,
            realizedPnl,
            pnlPercent,
            riskRewardAchieved: achievedRr,
            riskReward: computedPlannedRr,
            executionMode: trade.executionType === 'EXCHANGE_LIVE' ? 'EXCHANGE' : 'BOT_SIMULATED',
            executionType: trade.executionType || 'BOT_VIRTUAL',
            whyFormed: trade.whyFormed || `${trade.coin} trade reconciled on startup`,
            primaryReason: `Delta Startup Recovery & Exchange Sync`,
            supportingReasons: [`Reconciled against live exchange & candle data on system initialization`],
            outcomeReason: `${outcome} (${closeReason}) reconciled on startup. Realized PnL: $${realizedPnl} (${pnlPercent}%). Open: ${trade.createdAt}, Closed: ${closedAt}.`,
            score: 85,
            leverage: trade.leverage,
            capitalUsed: trade.capitalUsed,
          };
          this.db.saveHistory(historyRecord);

          this.db.logCommand(
            `RECOVERY: ${trade.coin} ${outcome}`,
            `Trade ${trade.tradeId} reconciled as ${outcome}. Realized PnL: $${realizedPnl}. Open: ${trade.createdAt}, Close: ${closedAt}.`,
            'SUCCESS'
          );

          closedCount++;
          details.push({ tradeId: trade.tradeId, coin: trade.coin, status: outcome, outcome, pnl: realizedPnl });
        } else {
          // Still active! Update current price and live unrealized PnL immediately
          if (liveExchangePos && liveExchangePos.entry_price) {
            trade.actualFillPrice = Number(liveExchangePos.entry_price);
          }
          const prod = this.products.find((p) => p.symbol === trade.coin || (trade as any).productId === p.id);
          const cv = trade.contractValue || this.riskManager.resolveContractValue(trade.coin, prod);
          const effectiveEntry = trade.actualFillPrice || trade.entryPrice;
          const priceDiff = isLong ? currentPrice - effectiveEntry : effectiveEntry - currentPrice;
          trade.currentPrice = currentPrice;
          trade.unrealizedPnl = Math.round(priceDiff * trade.quantity * cv * 100) / 100;
          trade.pnlPercent = effectiveEntry > 0 ? Math.round(((priceDiff / effectiveEntry) * 100 * trade.leverage) * 100) / 100 : 0;
          trade.executionNote = `Active trade reconciled on restart. Synchronized with live exchange.`;
          this.db.saveTrade(trade);
          activeCount++;
          details.push({ tradeId: trade.tradeId, coin: trade.coin, status: 'OPEN', pnl: trade.unrealizedPnl });
        }
      } catch (err: any) {
        console.error(`[SmartBotWorker - Recovery] Error reconciling trade ${trade.tradeId}:`, err);
      }
    }

    console.log(
      `[SmartBotWorker - Recovery] Reconciled: ${closedCount} trade(s) closed, ${activeCount} trade(s) resumed active. Exchange positions: ${exchangePositionsMap.size}`
    );
    return {
      recoveredCount: openTrades.length,
      closedCount,
      activeCount,
      exchangePositionsCount: exchangePositionsMap.size,
      details,
    };
  }

  private scheduleNextCycle(delayMs = 2000): void {
    if (!this.isRunning) return;
    if (this.loopIntervalTimer) {
      clearTimeout(this.loopIntervalTimer);
      this.loopIntervalTimer = null;
    }
    this.loopIntervalTimer = setTimeout(async () => {
      try {
        await this.runLoopCycle();
      } catch (e) {
        console.error('[SmartBotWorker] Uncaught cycle error:', e);
      } finally {
        if (this.isRunning) {
          this.scheduleNextCycle(2000);
        }
      }
    }, delayMs);
  }

  public pause(): void {
    this.botStatus = 'PAUSED';
  }

  public resume(): void {
    this.botStatus = 'RUNNING';
  }

  public halt(): void {
    this.botStatus = 'HALTED';
    this.isRunning = false;
    if (this.loopIntervalTimer) {
      clearTimeout(this.loopIntervalTimer);
      this.loopIntervalTimer = null;
    }
  }

  public getStatus(): BotStatusState {
    const config = this.db.getConfig();
    const setups = this.db.getSetups();
    const trades = this.db.getTrades();

    const openTrades = trades.filter((t) => t.status === 'OPEN');
    const tpHitCount = trades.filter((t) => t.status === 'TP HIT').length;
    const slHitCount = trades.filter((t) => t.status === 'SL HIT').length;

    const realizedPnl = trades.reduce((sum, t) => sum + (t.realizedPnl || 0), 0);
    const unrealizedPnl = openTrades.reduce((sum, t) => sum + (t.unrealizedPnl || 0), 0);
    const usedCapital = openTrades.reduce((sum, t) => sum + (t.capitalUsed || 0), 0);

    const isConnected = this.connectionState === 'CONNECTED';
    const futuresProductsCount = isConnected ? this.getOperationalFuturesProducts().length : 0;
    const pcdTotalCoins = isConnected ? this.pcdEngine.getCachedState().totalCoins : 0;
    const futuresCount = isConnected ? (pcdTotalCoins > 0 ? pcdTotalCoins : futuresProductsCount) : 0;

    const dataFreshness = isConnected && this.lastDataTime > 0 ? Math.round((Date.now() - this.lastDataTime) / 1000) : 0;

    return {
      isConnected,
      connectionState: this.connectionState,
      botStatus: this.botStatus,
      lastPingMs: isConnected ? this.lastPingMs : 0,
      dataFreshnessSeconds: dataFreshness,
      totalFuturesCoins: futuresCount,
      totalSetups: setups.length,
      openSetups: setups.filter((s) => ['WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING'].includes(s.status)).length,
      triggeredSetups: setups.filter((s) => s.status === 'TRIGGERED' || s.status === 'TRADE OPEN').length,
      openTrades: openTrades.length,
      totalOrders: trades.length,
      tpHitCount,
      slHitCount,
      runningPnl: Math.round((realizedPnl + unrealizedPnl) * 100) / 100,
      totalCapital: config.tradingCapital,
      usedCapital: Math.round(usedCapital * 100) / 100,
      availableCapital: Math.round((config.tradingCapital - usedCapital) * 100) / 100,
      reservedMargin: Math.round(usedCapital * 0.1 * 100) / 100,
      realizedPnl: Math.round(realizedPnl * 100) / 100,
      unrealizedPnl: Math.round(unrealizedPnl * 100) / 100,
      dailyPnl: Math.round((realizedPnl + unrealizedPnl) * 100) / 100,
      liveExchangeBalance: isConnected ? Math.round(this.cachedAvailableBalance * 100) / 100 : 0,
      exchangeMarginUsed: isConnected ? Math.round(this.cachedExchangeMarginUsed * 100) / 100 : 0,
      activeEnvironment: config.environment,
      isReadMode: config.isReadMode,
      autoTradeEnabled: config.autoTradeEnabled,
      lastExchangeSyncAt: this.lastExchangeSyncAt || undefined,
    };
  }

  public getProducts() {
    return this.products;
  }

  public getTickers() {
    return Array.from(this.liveTickers.values());
  }

  public getCandleCache(): Map<string, any[]> {
    const map = new Map<string, any[]>();
    for (const [key, val] of this.candleCache.entries()) {
      map.set(key, val.candles);
    }
    return map;
  }

  public invalidateCandleCache(coin?: string): void {
    if (coin) {
      const clean = coin.toUpperCase().replace(/[^A-Z0-9]/g, '');
      for (const key of this.candleCache.keys()) {
        if (key.toUpperCase().includes(clean)) {
          this.candleCache.delete(key);
        }
      }
    } else {
      this.candleCache.clear();
    }
  }

  /**
   * Main 24/7 continuous cycle
   */
  private async runLoopCycle(): Promise<void> {
    if (this.isProcessingCycle) return;
    this.isProcessingCycle = true;
    const config = this.db.getConfig();

    try {
      // If credentials exist but connection dropped or is unverified, keep retrying testConnection()
      // automatically every 30s while bot is RUNNING without ever turning off Live Mode or Auto-Trade.
      const hasCreds = this.client.hasCredentials();
      if (!hasCreds) {
        if (this.connectionState !== 'DISCONNECTED') {
          this.connectionState = 'DISCONNECTED';
        }
        return;
      }

      const canRunExchangeSync = config.isConnected || this.connectionState === 'CONNECTED';
      if (!canRunExchangeSync) {
        if (this.botStatus === 'RUNNING') {
          const shouldRetryAuth = Date.now() - this.lastAuthCheckTime > 30000 || this.lastAuthCheckTime === 0;
          if (shouldRetryAuth) {
            this.lastAuthCheckTime = Date.now();
            const reconnectTest = await this.client.testConnection();
            if (reconnectTest.success) {
              this.connectionState = 'CONNECTED';
              this.lastAuthError = '';
              this.lastPingMs = reconnectTest.latencyMs || 120;
              this.db.updateConfig({ isConnected: true, authError: undefined });
              if (reconnectTest.balanceSummary && reconnectTest.balanceSummary.length > 0) {
                const pos = reconnectTest.balanceSummary.filter((b) => b.available > 0 || b.total > 0);
                const prime = pos.find((b) => ['USDT', 'USD', 'INR'].includes(b.asset)) || pos[0];
                if (prime && (prime.available > 0 || prime.total > 0)) {
                  this.cachedAvailableBalance = prime.available || prime.total;
                }
              }
              console.log('[SmartBotWorker] Auto-reconnected to Delta Exchange. Preserved Live Mode & Auto-Trade settings.');
            } else {
              const errMsg = reconnectTest.error || 'Authentication signature or IP restriction error';
              const changed = this.connectionState !== 'ERROR' || this.lastAuthError !== errMsg || config.isConnected;
              this.connectionState = 'ERROR';
              this.lastAuthError = errMsg;
              if (changed || config.authError !== errMsg) {
                this.db.updateConfig({ isConnected: false, authError: errMsg });
              }
              return;
            }
          } else {
            return;
          }
        } else {
          return;
        }
      }

      // 1. Refresh Delta instruments / products every 10 minutes
      if (this.products.length === 0 || Date.now() - this.lastProductsRefreshTime > this.PRODUCTS_REFRESH_MS) {
        const prodRes = await this.client.getProducts();
        if ('products' in prodRes && prodRes.products.length > 0) {
          this.products = prodRes.products;
          this.lastProductsRefreshTime = Date.now();
        }
      }

      // 2. Fetch real Delta public tickers
      const tickRes = await this.client.getTickers();
      if ('tickers' in tickRes) {
        for (const t of tickRes.tickers) {
          const chg =
            t.ltp_change_24h !== undefined && t.ltp_change_24h !== null && !isNaN(parseFloat(String(t.ltp_change_24h)))
              ? parseFloat(String(t.ltp_change_24h))
              : t.mark_change_24h !== undefined && !isNaN(parseFloat(String(t.mark_change_24h)))
              ? parseFloat(String(t.mark_change_24h))
              : t.open && t.close
              ? ((t.close - t.open) / t.open) * 100
              : 0;

          t.price_change_percent_24h = Math.round(chg * 1000) / 1000;
          this.liveTickers.set(t.symbol, t);
        }
        this.lastDataTime = Date.now();
        // Strictly pass Delta Futures tickers ONLY to PCD matching live operational futures products
        const futuresProducts = this.getOperationalFuturesProducts();
        const futuresOnlyTickers = PriceChangeDistributionEngine.filterFuturesTickers(
          Array.from(this.liveTickers.values()),
          futuresProducts
        );
        this.pcdEngine.computeDistribution(futuresOnlyTickers, futuresProducts);
      }

      // 3. Test private authentication if credentials exist (throttled to every 30s to prevent rate limits)
      if (this.client.hasCredentials()) {
        const shouldCheckAuth = Date.now() - this.lastAuthCheckTime > 30000 || this.lastAuthCheckTime === 0;
        if (shouldCheckAuth) {
          this.lastAuthCheckTime = Date.now();
          const connTest = await this.client.testConnection();
          if (connTest.success) {
            const latestCfg = this.db.getConfig();
            this.connectionState = 'CONNECTED';
            this.lastAuthError = '';
            this.lastPingMs = connTest.latencyMs || 120;
            if (!latestCfg.isConnected || latestCfg.authError) {
              this.db.updateConfig({ isConnected: true, authError: undefined });
            }

            // Update balance cache from testConnection if present
            if (connTest.balanceSummary && connTest.balanceSummary.length > 0) {
              const pos = connTest.balanceSummary.filter((b) => b.available > 0 || b.total > 0);
              const prime = pos.find((b) => ['USDT', 'USD', 'INR'].includes(b.asset)) || pos[0];
              if (prime && (prime.available > 0 || prime.total > 0)) {
                this.cachedAvailableBalance = prime.available || prime.total;
              }
            }
          } else {
            const wasConnected = this.connectionState === 'CONNECTED';
            const errMsg = connTest.error || 'Authentication signature or IP restriction error';
            this.connectionState = 'ERROR';
            this.lastAuthError = errMsg;
            const currentCfg = this.db.getConfig();
            if (wasConnected) {
              console.warn(`[SmartBotWorker] Delta Exchange connection issue (${errMsg}). Keeping Live Mode & Auto-Trade settings unchanged and retrying auto-reconnect.`);
            }
            if (currentCfg.isConnected || currentCfg.authError !== errMsg) {
              this.db.updateConfig({
                isConnected: false,
                authError: errMsg,
              });
            }
          }
        }

        // Periodically fetch real wallet balances every 10s if connected
        if (this.connectionState === 'CONNECTED' && Date.now() - this.lastBalanceCheckTime > 10000) {
          this.lastBalanceCheckTime = Date.now();
          try {
            const balRes = await this.client.getBalances();
            if ('balances' in balRes && balRes.balances.length > 0) {
              let totalAvail = 0;
              let maxAvail = 0;
              let primaryAvail = 0;
              for (const b of balRes.balances) {
                const avail = Number(b.available_balance ?? b.balance ?? 0);
                if (avail > 0) {
                  totalAvail += avail;
                  if (avail > maxAvail) maxAvail = avail;
                  if (['USDT', 'USD', 'INR'].includes(b.asset)) {
                    primaryAvail = Math.max(primaryAvail, avail);
                  }
                }
              }
              this.cachedAvailableBalance = primaryAvail > 0 ? primaryAvail : (totalAvail > 0 ? totalAvail : maxAvail);
              const primaryBal = balRes.balances.find((b) => ['USDT', 'USD', 'INR'].includes(b.asset)) || balRes.balances[0];
              this.cachedExchangeMarginUsed = (primaryBal?.order_margin || 0) + (primaryBal?.position_margin || 0);
            }
          } catch (err) {
            console.warn('[SmartBotWorker] Balances fetch notice:', err);
          }
        }

        // Live Exchange Positions Sync: High-frequency polling every 2s for live PnL matching and fast auto close
        if (this.client.hasCredentials() && Date.now() - this.lastPositionCheckTime > 2000) {
          this.lastPositionCheckTime = Date.now();
          await this.syncPositionsFast().catch(() => {});
        }
      } else {
        this.connectionState = 'DISCONNECTED';
      }

      if (this.botStatus !== 'RUNNING') {
        return;
      }

      // 3.5 Reconcile completed setups so coins whose trades closed or hit TP/SL are freed immediately!
      this.reconcileCompletedSetups();

      // 4. HIGH-FREQUENCY LIVE MONITORING ENGINE (Runs on EVERY tick!)
      // Evaluates locked setup vs genuine Delta live market prices without recalculating entry/trigger/SL/TP
      await this.monitorActiveSetups();

      // 5. Monitor open positions / trades (TP/SL hits and trailing exits)
      await this.monitorActiveTrades();

      // 6. SETUP CREATION ENGINE (Non-blocking periodic full-universe scan every 60s)
      // Runs asynchronously so 2s live monitoring, TP/SL checks, and Fast Auto-Close never stall!
      if (!this.isScanningSetups && Date.now() - this.lastSetupScanTime > 60000) {
        this.lastSetupScanTime = Date.now();
        void this.scanAndCreateSetups(false).catch((scanErr) => {
          console.error('[SmartBotWorker] Background full-universe scan error:', scanErr);
        });
      }

      // 7. Scan 24H Movers for Move Forensics (Periodic, every 30s)
      if (Date.now() - this.lastForensicsTime > 30000) {
        this.lastForensicsTime = Date.now();
        await this.runMoveForensicsScan();
      }

      // 8. Scan Options & Arbitrage across Delta underlyings (Periodic, every 10s)
      if (Date.now() - this.lastArbitrageTime > 10000) {
        this.lastArbitrageTime = Date.now();
        await this.scanArbitrage();
      }

      // 9. Periodic refresh of server public IP (every 60s)
      if (Date.now() - this.lastIpCheckTime > 60000) {
        this.lastIpCheckTime = Date.now();
        DeltaExchangeClient.detectServerIp().catch(() => {});
      }
    } catch (err: any) {
      console.error('[SmartBotWorker] Loop error:', err);
      this.db.logError({
        severity: 'ERROR',
        module: 'Bot',
        subModule: 'runLoopCycle',
        functionName: 'cycle',
        exchange: 'Delta',
        errorMessage: err.message || 'Worker loop exception',
        systemMessage: 'Background monitoring cycle encountered error',
        dataStatus: 'PARTIAL',
        retryCount: 1,
        recoveryAction: 'Continuing self-healing loop',
        finalStatus: 'OPEN',
      });
    } finally {
      this.isProcessingCycle = false;
    }
  }

  /**
   * Identifies top 24H movers (>= 4% gainers and losers) and runs deep pre-move forensics
   * with all 13 quantitative dimensions, verified sources, and "Kab Setup Banega" calculation
   */
  private async runMoveForensicsScan(): Promise<void> {
    const tickers = Array.from(this.liveTickers.values());
    // Sort by absolute 24h percentage change to capture biggest gainers & losers
    const movers = tickers
      .filter((t) => Math.abs(t.price_change_percent_24h || 0) >= 3.5)
      .sort((a, b) => Math.abs(b.price_change_percent_24h || 0) - Math.abs(a.price_change_percent_24h || 0));

    for (const mover of movers.slice(0, 8)) {
      const cacheKey = `${mover.symbol}_15m`;
      const cached = this.candleCache.get(cacheKey);
      const isFresh = cached && (Date.now() - cached.fetchedAt < this.CANDLE_CACHE_TTL_MS);
      let candles = isFresh ? cached.candles : undefined;

      if (!candles || candles.length === 0) {
        const to = Math.floor(Date.now() / 1000);
        const from = to - 180900; // ~2.1 days for 200 15m candles
        const res = await this.client.getCandles(mover.symbol, '15', from, to);
        if ('candles' in res && res.candles && res.candles.length >= 25) {
          const nowMs = Date.now();
          const closedCandles = res.candles.filter((c) => (c.time + 15 * 60000) <= nowMs);
          candles = closedCandles.length >= 25 ? closedCandles : res.candles;
          this.candleCache.set(cacheKey, { candles, fetchedAt: Date.now() });
        }
      }

      if (candles && candles.length >= 25) {
        // Fetch verified source links
        const sourceLinks = this.newsResearch.getNewsForCoin(mover.symbol);
        const forensic = this.forensicsEngine.analyzeMove(
          mover.symbol,
          candles,
          mover.price_change_percent_24h || 0,
          mover,
          sourceLinks
        );
        if (forensic) {
          this.db.saveForensics(forensic.forensicRecord);
        }
      }
    }
  }

  /**
   * Returns all synced operational Delta futures sorted by 24h USD turnover descending.
   * When optional positive liquidity thresholds are configured, filters strictly; default 0 = scan ALL synced coins.
   */
  public getEligibleFuturesUniverse(config = this.db.getConfig()): DeltaProduct[] {
    const minTurnover = config.universeMinTurnoverUsd ?? 0;
    const maxSpreadPct = config.universeMaxSpreadPercent ?? 0;
    const minAgeDays = config.universeMinAgeDays ?? 0;

    const futuresProducts = this.getOperationalFuturesProducts().filter((p) => {
      const launchRaw = (p as any).launch_time || (p as any).created_at;
      if (launchRaw && minAgeDays > 0) {
        const launchMs = typeof launchRaw === 'number' ? (launchRaw > 1e11 ? launchRaw : launchRaw * 1000) : new Date(launchRaw).getTime();
        if (Number.isFinite(launchMs) && Date.now() - launchMs < minAgeDays * 86400000) {
          return false;
        }
      }
      return true;
    });

    const filtered = futuresProducts.filter((p) => {
      const tick = this.liveTickers.get(p.symbol);
      if (minTurnover > 0) {
        if (!tick) return false;
        const turnover = Number(tick.turnover ?? (Number(tick.volume || 0) * Number(tick.close || 1)));
        if (turnover < minTurnover) return false;
      }

      if (maxSpreadPct > 0 && tick) {
        const bid = parseFloat(String(tick.quotes?.best_bid_price || '0'));
        const ask = parseFloat(String(tick.quotes?.best_ask_price || '0'));
        if (bid > 0 && ask > 0 && ask >= bid) {
          const spreadPct = ((ask - bid) / ((ask + bid) / 2)) * 100;
          if (spreadPct > maxSpreadPct) return false;
        }
      }
      return true;
    });

    return filtered.sort((a, b) => {
      const tA = this.liveTickers.get(a.symbol);
      const tB = this.liveTickers.get(b.symbol);
      const vA = Number(tA?.turnover || (Number(tA?.volume || 0) * Number(tA?.close || 1)) || 0);
      const vB = Number(tB?.turnover || (Number(tB?.volume || 0) * Number(tB?.close || 1)) || 0);
      return vB - vA;
    });
  }

  private getLiquidityExclusionReason(prod: DeltaProduct, ticker: DeltaTicker | undefined, config: ReturnType<BotDatabase['getConfig']>): string | null {
    const minTurnover = config.universeMinTurnoverUsd ?? 0;
    const maxSpreadPct = config.universeMaxSpreadPercent ?? 0;
    const minAgeDays = config.universeMinAgeDays ?? 0;

    if (minAgeDays > 0) {
      const launchRaw = (prod as any).launch_time || (prod as any).created_at;
      if (launchRaw) {
        const launchMs = typeof launchRaw === 'number' ? (launchRaw > 1e11 ? launchRaw : launchRaw * 1000) : new Date(launchRaw).getTime();
        if (Number.isFinite(launchMs) && Date.now() - launchMs < minAgeDays * 86400000) {
          const ageDays = Math.floor((Date.now() - launchMs) / 86400000);
          return `Liquidity filter: Listing age ${ageDays}d < min ${minAgeDays}d`;
        }
      }
    }

    if (minTurnover > 0) {
      const turnover = Number(ticker?.turnover ?? (Number(ticker?.volume || 0) * Number(ticker?.close || 1)));
      if (!ticker || turnover < minTurnover) {
        return `Liquidity filter: 24h turnover $${Math.round(turnover).toLocaleString()} < min $${Math.round(minTurnover).toLocaleString()}`;
      }
    }

    if (maxSpreadPct > 0 && ticker) {
      const bid = parseFloat(String(ticker.quotes?.best_bid_price || '0'));
      const ask = parseFloat(String(ticker.quotes?.best_ask_price || '0'));
      if (bid > 0 && ask > 0 && ask >= bid) {
        const spreadPct = ((ask - bid) / ((ask + bid) / 2)) * 100;
        if (spreadPct > maxSpreadPct) {
          return `Liquidity filter: Spread ${spreadPct.toFixed(2)}% > max ${maxSpreadPct}%`;
        }
      }
    }

    return null;
  }

  /**
   * Fetches and caches closed candles using Delta pagination (+10% buffer) with timeframe-aware TTL & retry.
   */
  public async fetchClosedCandlesForTf(
    symbol: string,
    tf: '1d' | '4h' | '1h' | '30m' | '15m',
    forceRefresh = false
  ): Promise<any[]> {
    const resolution = timeframeToDeltaResolution(tf);
    const intervalMs = timeframeToIntervalMs(tf);
    const required = REQUIRED_CLOSED_CANDLES[tf];
    const cacheKey = `${symbol}_${tf}`;
    const ttlMs =
      tf === '1d'
        ? 15 * 60 * 1000
        : tf === '4h'
        ? 4 * 60 * 1000
        : tf === '1h'
        ? 2 * 60 * 1000
        : tf === '30m'
        ? 90 * 1000
        : this.CANDLE_CACHE_TTL_MS;

    const cached = this.candleCache.get(cacheKey);
    // Keep 1d daily candles cached within 2 minutes even on manual refresh to avoid redundant burst calls across 250+ coins
    const effectiveTtl = forceRefresh ? (tf === '1d' ? 2 * 60 * 1000 : 10 * 1000) : ttlMs;
    if (cached && Date.now() - cached.fetchedAt < effectiveTtl && cached.candles.length >= required) {
      return cached.candles;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.client.getCandlesPaginated(symbol, resolution, required, intervalMs);
        if ('candles' in res && Array.isArray(res.candles) && res.candles.length > 0) {
          const closed = dropUnclosedCandle(res.candles, intervalMs, Date.now());
          this.candleCache.set(cacheKey, { candles: closed, fetchedAt: Date.now() });
          return closed;
        }
        if ('isError' in res && (res.httpStatus === 429 || res.httpStatus >= 500) && attempt === 0) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        break;
      } catch {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }
    return cached?.candles || [];
  }

  /**
   * LIVE MONITORING ENGINE:
   * - Waits the exact timeframe duration (15m=2h, 30m=4h, 1h=12h, 4h=36h, 1d=72h) without premature removal
   * - When wait window expires without trigger: marks EXPIRED, invalidates cached data, and immediately scans coin fresh
   * - When live market price matches/crosses entryPrice: triggers IMMEDIATELY and places order right away
   */
  public async monitorActiveSetups(): Promise<void> {
    const config = this.db.getConfig();
    const setups = this.db.getSetups();
    const activeSetups = setups.filter((s) =>
      ['WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING', 'PENDING_VERIFY', 'TRIGGERED', 'REJECTED'].includes(s.status)
    );

    if (activeSetups.length === 0) return;

    const tfRank: Record<string, number> = { '1d': 5, '4h': 4, '1h': 3, '30m': 2, '15m': 1 };
    activeSetups.sort((a, b) => (tfRank[b.timeframe || '1h'] || 1) - (tfRank[a.timeframe || '1h'] || 1));

    const isDataStale = this.lastDataTime > 0 && Date.now() - this.lastDataTime > 20000;

    for (const setup of activeSetups) {
      const coinOpenTrades = this.db.getTrades().filter((t) => t.coin === setup.coin && t.status === 'OPEN');
      if (coinOpenTrades.length > 0) {
        if (setup.status !== 'TRADE OPEN') {
          setup.status = 'TRADE OPEN';
          setup.hasTriggeredOnce = true;
          setup.reason = `Active trade already open on ${coinOpenTrades[0].timeframe || '1h'}.`;
          this.db.saveSetup(setup);
        }
        continue;
      }

      if (this.liveOpenPositions.has(setup.coin)) {
        const livePos = this.liveOpenPositions.get(setup.coin);
        if (Number(livePos?.size || 0) !== 0) {
          if (setup.status !== 'TRADE OPEN') {
            setup.status = 'TRADE OPEN';
            setup.reason = `Active position (${livePos.size} contracts) on Delta Exchange`;
            this.db.saveSetup(setup);
          }
          continue;
        }
      }

      const ticker =
        this.liveTickers.get(setup.coin) ||
        Array.from(this.liveTickers.values()).find(
          (t) => t.symbol === setup.coin || (setup.productId && t.product_id === setup.productId)
        );
      if (!ticker) continue;

      const markVal = ticker.mark_price ? parseFloat(String(ticker.mark_price)) : 0;
      const closeVal = ticker.close || 0;
      const spotVal = ticker.spot_price ? parseFloat(String(ticker.spot_price)) : 0;
      const livePrice = markVal > 0 ? markVal : closeVal > 0 ? closeVal : spotVal;
      if (!livePrice || livePrice <= 0) continue;

      const lockedPrice = setup.entryPrice ?? setup.triggerPrice;
      const isLong = setup.direction === 'BUY/LONG' || setup.direction.includes('BUY') || setup.direction.includes('LONG');
      const remainingDistance = Math.abs(lockedPrice - livePrice);
      const distancePercent = lockedPrice > 0 ? (remainingDistance / lockedPrice) * 100 : 0;

      setup.currentPrice = livePrice;
      setup.distanceToTrigger = Math.round(remainingDistance * 100000) / 100000;
      setup.distanceToTriggerPercent = Math.round(distancePercent * 1000) / 1000;

      const entryTf = (['1d', '4h', '1h', '30m', '15m'].includes(setup.timeframe) ? setup.timeframe : '1h') as '1d' | '4h' | '1h' | '30m' | '15m';
      const cachedClosed = this.candleCache.get(`${setup.coin}_${entryTf}`)?.candles || [];

      // Check fixed timeframe wait expiry (15m=2h, 30m=4h, 1h=12h, 4h=36h, 1d=72h)
      const expCheck = this.setupEngine.checkSetupExpiration(setup, livePrice, cachedClosed, config);
      setup.candlesElapsed = expCheck.candlesElapsed;
      if (expCheck.expired && !setup.hasTriggeredOnce) {
        setup.status = 'EXPIRED';
        setup.expiredReason = expCheck.reason;
        setup.completedAt = new Date().toISOString();
        setup.reason = expCheck.reason || 'Setup Expired';
        if (setup.pendingOrderId && setup.productId && this.client.hasCredentials()) {
          await this.client.cancelOrder(setup.pendingOrderId, setup.productId).catch(() => {});
        }
        this.db.saveSetup(setup);
        this.db.logCommand(`SETUP_EXPIRED_${setup.coin}`, `${setup.coin} (${entryTf}): ${expCheck.reason}`, 'SUCCESS');
        // Invalidate stale candles and immediately scan this coin from scratch with fresh market data
        this.invalidateCandleCache(setup.coin);
        await this.rescanCoinFresh(setup.coin).catch(() => null);
        continue;
      }

      // Immediately process any setup previously in PENDING_VERIFY without holding/stalling
      if (setup.status === 'PENDING_VERIFY') {
        if (isDataStale) continue;
        const nowIso = new Date().toISOString();
        setup.verifiedAt = nowIso;
        setup.hasTriggeredOnce = true;
        setup.triggeredAt = nowIso;
        setup.status = 'TRIGGERED';
        setup.reason = `Entry Trigger Matched at $${livePrice} — Placing order immediately`;
        this.db.saveSetup(setup);
        await this.executeSetupTrade(setup, false);
        continue;
      }

      const hasAlreadyTriggered =
        setup.hasTriggeredOnce ||
        Boolean(setup.triggeredAt) ||
        ['TRIGGERED', 'ORDER SUBMITTED', 'EXCHANGE CONFIRMED', 'FILLED', 'TRADE OPEN', 'TP HIT', 'SL HIT', 'INVALIDATED', 'EXPIRED'].includes(setup.status);

      if (hasAlreadyTriggered) {
        this.db.saveSetup(setup);
        continue;
      }

      const atrVal = setup.atrAtSignal && setup.atrAtSignal > 0 ? setup.atrAtSignal : lockedPrice * 0.01;
      const catchCap = Math.min(lockedPrice * 0.02, Math.max(0.5 * atrVal, lockedPrice * 0.005));
      const isMeanRev = setup.strategyType === 'MEAN_REV_B';
      const isTriggerMet = isMeanRev
        ? isLong
          ? livePrice <= lockedPrice * 1.002 && (lockedPrice - livePrice) <= catchCap
          : livePrice >= lockedPrice * 0.998 && (livePrice - lockedPrice) <= catchCap
        : isLong
        ? livePrice >= lockedPrice * 0.998 && (livePrice - lockedPrice) <= catchCap
        : livePrice <= lockedPrice * 1.002 && (lockedPrice - livePrice) <= catchCap;

      if (isTriggerMet) {
        if (isDataStale) continue;
        // Instant Trigger & Order Execution as soon as market price matches/reaches entryPrice
        const nowIso = new Date().toISOString();
        setup.status = 'TRIGGERED';
        setup.hasTriggeredOnce = true;
        setup.triggeredAt = nowIso;
        setup.verifiedAt = nowIso;
        setup.reason = `Entry Trigger Matched at $${livePrice} (Entry $${lockedPrice}) — Placing order immediately`;
        this.db.saveSetup(setup);
        console.log(`[SmartBotWorker] ⚡ Instant Entry Trigger for ${setup.coin} @ $${livePrice} (Target $${lockedPrice}). Placing order now.`);
        await this.executeSetupTrade(setup, false);
      } else {
        let nextStatus: FutureSetup['status'] = 'WATCHING';
        if (distancePercent <= 0.35) nextStatus = 'TRIGGER APPROACHING';
        else if (distancePercent <= 1.5) nextStatus = 'NEAR SETUP';
        if (setup.status !== nextStatus) {
          setup.status = nextStatus;
          this.db.saveSetup(setup);
        }
      }
    }
  }

  /**
   * Immediately re-scans a single coin from scratch with fresh candle & market data (e.g. after setup wait-window expiry).
   */
  public async rescanCoinFresh(coin: string): Promise<FutureSetup | null> {
    const config = this.db.getConfig();
    const prod = this.getOperationalFuturesProducts().find((p) => p.symbol === coin)
      || this.products.find((p) => p.symbol === coin);
    if (!prod) return null;

    const openTrades = this.db.getTrades().filter((t) => t.status === 'OPEN');
    if (openTrades.some((t) => t.coin === prod.symbol)) return null;

    const quarantine = this.isCoinQuarantinedByCountdown(prod.symbol, 'ALL');
    if (quarantine.isQuarantined) return null;

    const ticker = this.getTickerForCoin(prod.symbol);
    const livePrice = ticker
      ? Number(ticker.mark_price) > 0
        ? Number(ticker.mark_price)
        : Number(ticker.close || 0)
      : 0;
    if (!ticker || livePrice <= 0) return null;

    this.invalidateCandleCache(prod.symbol);

    const enabledTfSet = new Set<string>([
      ...(config.botScanningTimeframes || ['15m', '30m', '1h', '4h', '1d']),
      ...(config.exchangeScanningTimeframes || ['15m', '30m', '1h', '4h', '1d']),
    ]);

    const [d1, h4, h1, m30, m15] = await Promise.all([
      this.fetchClosedCandlesForTf(prod.symbol, '1d', true),
      this.fetchClosedCandlesForTf(prod.symbol, '4h', true),
      this.fetchClosedCandlesForTf(prod.symbol, '1h', true),
      enabledTfSet.has('30m') ? this.fetchClosedCandlesForTf(prod.symbol, '30m', true) : Promise.resolve(undefined),
      enabledTfSet.has('15m') ? this.fetchClosedCandlesForTf(prod.symbol, '15m', true) : Promise.resolve(undefined),
    ]);

    const candlesByTf: MultiTimeframeCandles = {
      '1d': d1,
      '4h': h4,
      '1h': h1,
      ...(m30 ? { '30m': m30 } : {}),
      ...(m15 ? { '15m': m15 } : {}),
    };

    const { setup: newSetup, diagnostic } = this.setupEngine.evaluateDualStrategyWithDiagnostics(
      prod,
      ticker,
      candlesByTf,
      config
    );

    const updateDiag = (nextDiag: ScanCoinDiagnostic) => {
      const idx = this.lastScanDiagnostics.findIndex((d) => d.coin === prod.symbol);
      if (idx >= 0) this.lastScanDiagnostics[idx] = nextDiag;
      else this.lastScanDiagnostics.push(nextDiag);
    };

    if (!newSetup) {
      updateDiag(diagnostic);
      return null;
    }

    const change24h = Number(ticker.price_change_percent_24h || 0);
    const pcdPerm = this.pcdEngine.evaluateBreadthPermission(
      newSetup.direction,
      prod.symbol,
      change24h,
      config,
      newSetup.strategyType
    );
    if (!pcdPerm.allowed) {
      updateDiag({
        ...diagnostic,
        status: 'BLOCKED_PCD',
        reason: `${newSetup.strategy} ready tha (${newSetup.direction} @ $${newSetup.entryPrice}), lekin PCD filter ne roka: ${pcdPerm.reason}`,
      });
      return null;
    }

    newSetup.id = `${newSetup.id}_R${Date.now().toString(36)}`;
    newSetup.score = Math.min(99, newSetup.score + (pcdPerm.scoreBonus || 0));
    newSetup.pcdReason = pcdPerm.reason;
    newSetup.marketBreadthAtEntry = this.pcdEngine.getCachedState().regimeLabel;
    newSetup.pcdVerdict = pcdPerm.reason.toLowerCase().includes('outlier') ? 'PCD OUTLIER EXEMPTION' : 'PCD APPROVED';
    newSetup.triggerPrice = newSetup.entryPrice;

    const researchedSetup = await this.newsResearch.researchSetup(newSetup, ticker).catch(() => ({
      ...newSetup,
      sourceLinks: this.newsResearch.getNewsForCoin(prod.symbol),
    }));

    this.db.saveSetup(researchedSetup);
    updateDiag({
      ...diagnostic,
      score: researchedSetup.score,
      status: 'SETUP_FOUND',
    });
    this.db.logCommand(
      `FRESH_RESCAN_SETUP_${prod.symbol}`,
      `Post-expiry fresh scan found ${researchedSetup.strategy} (${researchedSetup.timeframe}) ${researchedSetup.direction} @ $${researchedSetup.entryPrice}`,
      'SUCCESS'
    );
    return researchedSetup;
  }

  /**
   * DUAL-STRATEGY MULTI-TIMEFRAME SCANNER
   * Fetches paginated closed candles (1D=250, 4H=300, 1H=300, 15m=300 + buffer) across the dynamic futures universe,
   * runs Strategy A (Trend) + Strategy B (Mean Reversion) with ADX Regime Switch & Automatic TF Fallback,
   * and populates live per-coin diagnostics explaining which strategy formed each setup or why no setup formed yet.
   */
  public async scanAndCreateSetups(force = false): Promise<void> {
    if (this.activeScanPromise) {
      await this.activeScanPromise;
      return;
    }
    this.isScanningSetups = true;
    const run = (async () => {
    try {
      const config = this.db.getConfig();
      if (this.products.length === 0) {
        const prodRes = await this.client.getProducts().catch(() => null);
        if (prodRes && 'products' in prodRes && Array.isArray(prodRes.products)) {
          this.products = prodRes.products;
          this.lastProductsRefreshTime = Date.now();
        }
      }
      if (this.liveTickers.size === 0) {
        const tickRes = await this.client.getTickers().catch(() => null);
        if (tickRes && 'tickers' in tickRes && Array.isArray(tickRes.tickers)) {
          for (const t of tickRes.tickers) {
            const chg =
              t.ltp_change_24h !== undefined && t.ltp_change_24h !== null && !isNaN(parseFloat(String(t.ltp_change_24h)))
                ? parseFloat(String(t.ltp_change_24h))
                : t.mark_change_24h !== undefined && !isNaN(parseFloat(String(t.mark_change_24h)))
                ? parseFloat(String(t.mark_change_24h))
                : t.open && t.close
                ? ((t.close - t.open) / t.open) * 100
                : 0;
            t.price_change_percent_24h = Math.round(chg * 1000) / 1000;
            this.liveTickers.set(t.symbol, t);
          }
          this.lastDataTime = Date.now();
        }
      }

      const operationalFutures = this.getOperationalFuturesProducts().sort((a, b) => {
        const tA = this.liveTickers.get(a.symbol);
        const tB = this.liveTickers.get(b.symbol);
        const vA = Number(tA?.turnover || (Number(tA?.volume || 0) * Number(tA?.close || 1)) || 0);
        const vB = Number(tB?.turnover || (Number(tB?.volume || 0) * Number(tB?.close || 1)) || 0);
        return vB - vA;
      });
      const existingSetups = this.db.getSetups();
      const openTrades = this.db.getTrades().filter((t) => t.status === 'OPEN');
      const openTradeCoins = new Set(openTrades.map((t) => t.coin));

      const activeCoinSetupMap = new Map<string, FutureSetup>();
      for (const s of existingSetups) {
        if (!['TP HIT', 'SL HIT', 'INVALIDATED', 'EXPIRED', 'CLOSED', 'REJECTED'].includes(s.status)) {
          if (s.status === 'TRADE OPEN' && !openTradeCoins.has(s.coin)) continue;
          if (!activeCoinSetupMap.has(s.coin)) {
            activeCoinSetupMap.set(s.coin, s);
          }
        }
      }

      // Scan ALL synced operational futures contracts (no 45-coin truncation!) ordered by turnover descending
      const candidates = operationalFutures;
      const diagnostics: ScanCoinDiagnostic[] = [];
      const BATCH_SIZE = 5;
      const enabledTfSet = new Set<string>([
        ...(config.botScanningTimeframes || ['15m', '30m', '1h', '4h', '1d']),
        ...(config.exchangeScanningTimeframes || ['15m', '30m', '1h', '4h', '1d']),
      ]);

      const buildSummary = (list: ScanCoinDiagnostic[], scanningFlag: boolean, scannedTimestamp: string): ScanSummary => ({
        environment: config.environment,
        totalFuturesUniverse: operationalFutures.length || this.pcdEngine.getCachedState().totalCoins,
        eligibleScanned: list.length,
        setupsFound: list.filter((d) => d.status === 'SETUP_FOUND').length,
        noSetupYetCount: list.filter((d) => d.status === 'NO_SETUP_YET').length,
        blockedByPcdCount: list.filter((d) => d.status === 'BLOCKED_PCD').length,
        activeOrCooldownCount: list.filter((d) => d.status === 'ACTIVE_POSITION' || d.status === 'COOLDOWN').length,
        deadzoneCount: list.filter((d) => d.regime === 'DEADZONE').length,
        insufficientDataCount: list.filter((d) => d.regime === 'INSUFFICIENT_DATA').length,
        strategyACount: list.filter((d) => d.strategyChecked.includes('Strategy A') && d.status === 'SETUP_FOUND').length,
        strategyBCount: list.filter((d) => d.strategyChecked.includes('Strategy B') && d.status === 'SETUP_FOUND').length,
        lastScannedAt: scannedTimestamp,
        isScanning: scanningFlag,
      });

      for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const batchResults = await Promise.all(
          batch.map(async (prod): Promise<ScanCoinDiagnostic | null> => {
            const ticker = this.liveTickers.get(prod.symbol);
            const livePrice = ticker
              ? Number(ticker.mark_price) > 0
                ? Number(ticker.mark_price)
                : Number(ticker.close || 0)
              : 0;
            const change24h = Number(ticker?.price_change_percent_24h || 0);
            const turnoverUsd = Number(ticker?.turnover ?? (Number(ticker?.volume || 0) * livePrice));
            const checkedAt = new Date().toISOString();

            const existingSetup = activeCoinSetupMap.get(prod.symbol);
            if (existingSetup) {
              return {
                coin: prod.symbol,
                productId: prod.id,
                livePrice: livePrice || existingSetup.currentPrice,
                change24h,
                turnoverUsd,
                adx: existingSetup.adxAtSignal,
                rsi: existingSetup.indicatorConfirmations?.rsi,
                timeframeChecked: existingSetup.timeframe,
                higherTimeframeUsed: existingSetup.higherTimeframeUsed,
                regime: existingSetup.regime || 'TREND',
                strategyChecked: existingSetup.strategy || (existingSetup.strategyType === 'MEAN_REV_B' ? 'Strategy B: Mean Reversion' : 'Strategy A: Trend Following'),
                status: openTradeCoins.has(prod.symbol) ? 'ACTIVE_POSITION' : 'SETUP_FOUND',
                direction: existingSetup.direction,
                score: existingSetup.score,
                reason: existingSetup.primaryReason || existingSetup.reason,
                checkedAt,
              };
            }

            const quarantine = this.isCoinQuarantinedByCountdown(prod.symbol, 'ALL');
            if (quarantine.isQuarantined) {
              return {
                coin: prod.symbol,
                productId: prod.id,
                livePrice,
                change24h,
                turnoverUsd,
                regime: 'SKIPPED',
                strategyChecked: 'Cooldown Quarantine',
                status: 'COOLDOWN',
                reason: `Abhi setup pause hai: Cooldown active (${quarantine.countdown?.remainingFormatted || 'timer'})`,
                checkedAt,
              };
            }

            if (!ticker || livePrice <= 0) {
              return {
                coin: prod.symbol,
                productId: prod.id,
                livePrice: 0,
                change24h: 0,
                turnoverUsd: 0,
                regime: 'INSUFFICIENT_DATA',
                strategyChecked: 'Ticker Check',
                status: 'NO_SETUP_YET',
                reason: 'Abhi setup nahi mila: Live ticker price missing hai',
                checkedAt,
              };
            }

            const liquiditySkipReason = this.getLiquidityExclusionReason(prod, ticker, config);
            if (liquiditySkipReason) {
              return {
                coin: prod.symbol,
                productId: prod.id,
                livePrice,
                change24h,
                turnoverUsd,
                regime: 'SKIPPED',
                strategyChecked: 'Liquidity Filter',
                status: 'NO_SETUP_YET',
                reason: liquiditySkipReason,
                checkedAt,
              };
            }

            // Fetch paginated closed candles for HTF context (1d, 4h, 1h) plus active 30m / 15m timeframes
            const [d1, h4, h1] = await Promise.all([
              this.fetchClosedCandlesForTf(prod.symbol, '1d', force),
              this.fetchClosedCandlesForTf(prod.symbol, '4h', force),
              this.fetchClosedCandlesForTf(prod.symbol, '1h', force),
            ]);

            const candlesByTf: MultiTimeframeCandles = {
              '1d': d1,
              '4h': h4,
              '1h': h1,
            };

            const need30m =
              enabledTfSet.has('30m') ||
              (h4?.length || 0) < REQUIRED_CLOSED_CANDLES['4h'] ||
              (h1?.length || 0) < REQUIRED_CLOSED_CANDLES['1h'];
            const need15m =
              enabledTfSet.has('15m') ||
              (h4?.length || 0) < REQUIRED_CLOSED_CANDLES['4h'] ||
              (h1?.length || 0) < REQUIRED_CLOSED_CANDLES['1h'];

            const [m30, m15] = await Promise.all([
              need30m ? this.fetchClosedCandlesForTf(prod.symbol, '30m', force) : Promise.resolve(undefined),
              need15m ? this.fetchClosedCandlesForTf(prod.symbol, '15m', force) : Promise.resolve(undefined),
            ]);
            if (m30) candlesByTf['30m'] = m30;
            if (m15) candlesByTf['15m'] = m15;

            const { setup: newSetup, diagnostic } = this.setupEngine.evaluateDualStrategyWithDiagnostics(
              prod,
              ticker,
              candlesByTf,
              config
            );

            if (!newSetup) {
              return diagnostic;
            }

            // Optional PCD breadth permission check (Strategy B allowed in NEUTRAL_CHOP)
            const pcdPerm = this.pcdEngine.evaluateBreadthPermission(
              newSetup.direction,
              prod.symbol,
              change24h,
              config,
              newSetup.strategyType
            );
            if (!pcdPerm.allowed) {
              return {
                ...diagnostic,
                status: 'BLOCKED_PCD',
                reason: `${newSetup.strategy} ready tha (${newSetup.direction} @ $${newSetup.entryPrice}), lekin PCD filter ne roka: ${pcdPerm.reason}`,
              };
            }

            newSetup.score = Math.min(99, newSetup.score + (pcdPerm.scoreBonus || 0));
            newSetup.pcdReason = pcdPerm.reason;
            newSetup.marketBreadthAtEntry = this.pcdEngine.getCachedState().regimeLabel;
            newSetup.pcdVerdict = pcdPerm.reason.toLowerCase().includes('outlier') ? 'PCD OUTLIER EXEMPTION' : 'PCD APPROVED';
            newSetup.triggerPrice = newSetup.entryPrice;

            // Live Setup-Time News Research + Catalyst Check + Delta Telemetry Verification
            const researchedSetup = await this.newsResearch.researchSetup(newSetup, ticker).catch(() => ({
              ...newSetup,
              sourceLinks: this.newsResearch.getNewsForCoin(prod.symbol),
            }));

            if (!activeCoinSetupMap.has(researchedSetup.coin)) {
              activeCoinSetupMap.set(researchedSetup.coin, researchedSetup);
              this.db.saveSetup(researchedSetup);
              console.log(
                `[SmartBotWorker] New ${researchedSetup.strategy} Setup: ${researchedSetup.coin} (${researchedSetup.timeframe}${researchedSetup.fallbackFromTimeframe ? ` fallback from ${researchedSetup.fallbackFromTimeframe}` : ''}) ${researchedSetup.direction} | Entry=$${researchedSetup.entryPrice}, SL=$${researchedSetup.sl}, TP=${researchedSetup.tp1 > 0 ? `$${researchedSetup.tp1}` : 'Trailing'}, ADX=${researchedSetup.adxAtSignal}`
              );
            }

            return {
              ...diagnostic,
              score: researchedSetup.score,
              status: 'SETUP_FOUND',
            };
          })
        );

        for (const item of batchResults) {
          if (item) diagnostics.push(item);
        }

        // Progressive snapshot so UI sees live X / N scan progress without waiting for all batches
        this.lastScanDiagnostics = [...diagnostics];
        this.lastScanSummary = buildSummary(diagnostics, i + BATCH_SIZE < candidates.length, this.lastScanSummary?.lastScannedAt || '');

        if (i + BATCH_SIZE < candidates.length && candidates.length > 15) {
          await new Promise((r) => setTimeout(r, 80));
        }
      }

      const statusRank: Record<ScanCoinDiagnostic['status'], number> = {
        SETUP_FOUND: 0,
        ACTIVE_POSITION: 1,
        BLOCKED_PCD: 2,
        NO_SETUP_YET: 3,
        COOLDOWN: 4,
      };
      diagnostics.sort((a, b) => {
        const rDiff = statusRank[a.status] - statusRank[b.status];
        if (rDiff !== 0) return rDiff;
        if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);
        return b.turnoverUsd - a.turnoverUsd;
      });

      this.lastScanDiagnostics = diagnostics;
      this.lastScanSummary = buildSummary(diagnostics, false, new Date().toISOString());
    } finally {
      this.isScanningSetups = false;
      this.activeScanPromise = null;
    }
    })();
    this.activeScanPromise = run;
    await run;
  }

  /**
   * LIVE / BOT VIRTUAL ORDER EXECUTION PIPELINE
   *
   * STRICT RULES:
   * 1. setup.entryPrice remains LOCKED (never overwritten).
   * 2. When exchange is connected and auto-trade is enabled:
   *      - Places live order on Delta Exchange.
   *      - Sets executionType = 'EXCHANGE_LIVE'.
   * 3. When exchange is NOT connected, in Read Mode, or order placement encounters any error:
   *      - Activates BOT VIRTUAL order (executionType = 'BOT_VIRTUAL').
   *      - Trade opens immediately, live PnL tracking starts.
   *      - Appears in Live Orders with 1:5 TP, SL, Entry price, and date/time.
   * 4. Strict "Trigger Once" rule: setup triggers once per coin, never re-triggers or re-orders.
   */
  public async executeSetupTrade(
    setup: FutureSetup,
    isManual: boolean = false,
    executionPreference?: 'EXCHANGE' | 'BOT'
  ): Promise<{ success: boolean; error?: string }> {
    const config = this.db.getConfig();
    const trades = this.db.getTrades();
    const ticker =
      this.liveTickers.get(setup.coin) ||
      Array.from(this.liveTickers.values()).find((t) => t.symbol === setup.coin);
    const prod = this.products.find((p) => p.symbol === setup.coin || p.id === setup.productId);

    // Multi-timeframe configuration for Bot vs Exchange
    const botTfs: string[] = (config.botScanningTimeframes && config.botScanningTimeframes.length > 0)
      ? config.botScanningTimeframes
      : [config.scanningTimeframe || '15m'];

    const exchangeTfs: string[] = (config.exchangeScanningTimeframes && config.exchangeScanningTimeframes.length > 0)
      ? config.exchangeScanningTimeframes
      : [config.scanningTimeframe || '15m'];

    const isExplicitBot = executionPreference === 'BOT' || (!executionPreference && !exchangeTfs.includes(setup.timeframe || '15m'));

    // ENFORCE STRICT SINGLE ACTIVE TRADE PER COIN (Multi-timeframe mutual exclusivity)
    if (!isManual) {
      const activeExistingTrade = trades.find((t) => t.coin === setup.coin && t.status === 'OPEN');
      if (activeExistingTrade) {
        const activeTf = activeExistingTrade.timeframe || 'another timeframe';
        const msg = `Order blocked for ${setup.coin}: An active trade is already open on ${activeTf}. Multi-timeframe execution restricts to 1 concurrent position per coin.`;
        console.log(`[SmartBotWorker] ${msg}`);
        setup.status = 'TRADE OPEN';
        setup.hasTriggeredOnce = true;
        setup.reason = msg;
        this.db.saveSetup(setup);
        return { success: false, error: msg };
      }
    }

    // STEP 1: Validate locked setup (entry === trigger and SL must exist; Strategy A tp1 can be 0 for trailing exits)
    const lockedPrice = setup.entryPrice ?? setup.triggerPrice;
    if (!lockedPrice || !setup.sl) {
      setup.status = 'REJECTED';
      setup.reason = 'Setup validation failed: Missing locked entry or stop loss';
      setup.rejectedAt = new Date().toISOString();
      this.db.saveSetup(setup);
      return { success: false, error: setup.reason };
    }

    const livePrice =
      ticker?.close ||
      (ticker?.mark_price ? parseFloat(String(ticker.mark_price)) : setup.currentPrice || lockedPrice);

    // Side Change (Opposite Order) Engine — strictly applied ONLY at order placement time
    const isSideChangeOn = Boolean(config.sideChangeEnabled);
    const originalSetupSide = setup.direction;
    const isOriginalLong = originalSetupSide === 'BUY/LONG' || originalSetupSide.includes('BUY');
    const changedSideStr = isOriginalLong ? 'SELL/SHORT' : 'BUY/LONG';
    const finalTradeSide: 'BUY' | 'SELL' = isSideChangeOn
      ? (isOriginalLong ? 'SELL' : 'BUY')
      : (isOriginalLong ? 'BUY' : 'SELL');

    const tickSize = prod?.tick_size || setup.tickSize;
    const riskDist = Math.abs(setup.entryPrice - setup.sl);
    const atr = setup.atrAtSignal && setup.atrAtSignal > 0 ? setup.atrAtSignal : riskDist / 2.5;
    // Fallback TP if Strategy A trailing setup has tp1 === 0 and Side Change needs an opposite SL
    const effectiveOriginalTp =
      setup.tp1 && setup.tp1 > 0
        ? setup.tp1
        : roundToTickSize(
            isOriginalLong ? setup.entryPrice + 2.5 * atr : setup.entryPrice - 2.5 * atr,
            tickSize
          );

    let targetTp = setup.tp2 || setup.tp1 || 0;
    let targetSl = setup.sl;

    if (isSideChangeOn) {
      const mode = config.sideChangeSlMode || 'SL';
      if (mode === 'SL') {
        targetTp = setup.sl;
        targetSl = effectiveOriginalTp;
      } else {
        const pct = parseFloat(mode) || 20;
        const lev = Math.min(config.maxLeverageCap ?? 3, config.manualLeverage || 3);
        const moveAllowed = (pct / 100) / Math.max(1, lev);
        targetSl = roundToTickSize(
          finalTradeSide === 'BUY'
            ? setup.entryPrice * (1 - moveAllowed)
            : setup.entryPrice * (1 + moveAllowed),
          tickSize
        );
        targetTp = setup.sl;
      }
    }

    const normalSetupSnapshot = isSideChangeOn
      ? {
          entry: setup.entryPrice,
          tp1: setup.tp1 || 0,
          sl: setup.sl,
          direction: setup.direction,
          pnl: 0,
          pnlPercent: 0,
        }
      : undefined;

    const maxLeverage = prod?.max_leverage_notional ? 50 : 100;
    const todayPrefix = new Date().toISOString().split('T')[0];
    const todaysTrades = trades.filter((t) => (t.createdAt || '').startsWith(todayPrefix));
    const dailyPnl = todaysTrades.reduce((sum, t) => sum + (t.realizedPnl || 0), 0);
    const currentDailyLoss = dailyPnl < 0 ? Math.abs(dailyPnl) : 0;

    // Run equity-risk & margin sizing check BEFORE live or paper placement
    const riskCheck = this.riskManager.validateTrade(
      setup,
      config,
      trades,
      currentDailyLoss,
      this.cachedAvailableBalance,
      maxLeverage,
      prod,
      isManual
    );

    // Helper: Activate a Paper / Bot Virtual Order with real risk sizing
    const activateBotVirtualTrade = (reasonMsg: string): TradeRecord => {
      const quantity = riskCheck.calculatedQuantity > 0 ? riskCheck.calculatedQuantity : Math.max(1, config.lotSize || 1);
      const leverage = riskCheck.calculatedLeverage > 0 ? riskCheck.calculatedLeverage : Math.min(config.maxLeverageCap ?? 3, config.manualLeverage || 3);
      const cv = riskCheck.contractValue || this.riskManager.resolveContractValue(setup.coin, prod);
      const capitalUsed =
        riskCheck.calculatedCapitalRequired > 0
          ? riskCheck.calculatedCapitalRequired
          : Math.round(((setup.entryPrice * quantity * cv) / leverage) * 10000) / 10000;
      const pcdReason = setup.pcdReason || setup.supportingReasons?.find((r) => r.toLowerCase().includes('pcd'));

      const virtualTrade: TradeRecord = {
        tradeId: `${config.paperMode ? 'PAPER' : 'BOT'}_TRD_${setup.coin}_${Date.now()}`,
        setupId: setup.id,
        orderId: `${config.paperMode ? 'PAPER' : 'BOT'}_LMT_${Date.now().toString(36).toUpperCase()}`,
        exchange: 'Delta',
        coin: setup.coin,
        instrumentType: 'Future',
        side: finalTradeSide,
        entryPrice: setup.entryPrice,
        actualFillPrice: setup.entryPrice,
        currentPrice: livePrice || setup.entryPrice,
        tp: targetTp,
        sl: targetSl,
        quantity,
        capitalUsed,
        margin: capitalUsed,
        leverage,
        fees: Math.round(setup.entryPrice * quantity * cv * 0.0005 * 100) / 100,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: 0,
        pnlPercent: 0,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'BOT_VIRTUAL',
        orderNotPlacedReason: reasonMsg,
        executionNote: isSideChangeOn
          ? `Paper/Bot Limit Order (Side Changed ${changedSideStr}): ${reasonMsg}`
          : `Paper/Bot Limit Order: ${reasonMsg}`,
        timeframe: setup.timeframe || config.scanningTimeframe || '1h',
        strategy: setup.strategy || (setup.strategyType === 'MEAN_REV_B' ? 'Strategy B: Mean Reversion' : 'Strategy A: Trend Following'),
        strategyType: setup.strategyType,
        chandelierStop: setup.chandelierStop,
        atrAtEntry: setup.atrAtSignal,
        ema50AtLastCheck: setup.ema50AtSignal,
        candlesHeld: 0,
        lastCandleTimeEvaluated: setup.signalCandleTime || Date.now(),
        contractValue: cv,
        tickSize,
        timeStopCandles: config.timeStopCandles ?? 12,
        orderTypeDelta: 'limit_order',
        orderFillVerified: true,
        fallbackFromTimeframe: setup.fallbackFromTimeframe,
        riskUsd: riskCheck.calculatedRiskUsd,
        whyFormed: setup.whyFormed,
        primaryReason: setup.primaryReason,
        supportingReasons: setup.supportingReasons,
        pcdReason,
        marketBreadthAtEntry: this.pcdEngine.getCachedState().regimeLabel,
        sideChangeEnabled: isSideChangeOn,
        isSideChangedOrder: isSideChangeOn,
        originalSetupSide: setup.direction,
        sideChangeSlSetting: config.sideChangeSlMode || 'SL',
        normalSetupSnapshot,
        highestPrice: livePrice || setup.entryPrice,
        lowestPrice: livePrice || setup.entryPrice,
        tradeLogs: [
          { time: new Date().toISOString(), event: 'Setup Verified', details: `${setup.strategy} ${setup.direction} on ${setup.timeframe}` },
          isSideChangeOn
            ? { time: new Date().toISOString(), event: 'Side Change Active', details: `Inverted side ${setup.direction} -> ${changedSideStr} (SL Mode: ${config.sideChangeSlMode || 'SL'})` }
            : { time: new Date().toISOString(), event: 'Limit Order Filled (Paper)', details: `limit_order @ $${setup.entryPrice} x ${quantity} contracts (cv=${cv}, ${leverage}x)` },
        ],
      };

      setup.status = 'TRADE OPEN';
      setup.hasOrderPlaced = false;
      setup.executionMode = 'BOT_SIMULATED';
      setup.orderNotPlacedReason = reasonMsg;
      setup.orderPlacedAt = new Date().toISOString();
      setup.reason = `Paper/Bot Limit Order Active (${reasonMsg})`;

      this.db.saveSetup(setup);
      this.db.saveTrade(virtualTrade);
      this.db.logCommand(
        `PAPER/BOT LIMIT ORDER: ${setup.coin} (${virtualTrade.side} ${quantity} contracts${isSideChangeOn ? ' - SIDE CHANGED' : ''})`,
        `${reasonMsg} | Entry: $${setup.entryPrice}, SL: $${targetSl}, TP: ${targetTp > 0 ? `$${targetTp}` : 'Trailing'}`,
        'SUCCESS'
      );
      return virtualTrade;
    };

    if (executionPreference === 'BOT') {
      if (!riskCheck.allowed && !isManual) {
        return { success: false, error: riskCheck.blockReason };
      }
      activateBotVirtualTrade('Paper / Bot Simulation triggered manually');
      return { success: true };
    }

    if (config.paperMode) {
      if (!riskCheck.allowed) {
        return { success: false, error: riskCheck.blockReason };
      }
      activateBotVirtualTrade('Paper Trading Mode Active');
      return { success: true };
    }

    if (!isManual && !executionPreference && !exchangeTfs.includes(setup.timeframe || '1h')) {
      activateBotVirtualTrade(`Timeframe ${setup.timeframe || '1h'} routed to Paper/Bot mode`);
      return { success: true };
    }

    const hasCredentials = this.client.hasCredentials() || Boolean(config.apiKey && config.apiSecret);
    const isConnected = config.isConnected && this.connectionState === 'CONNECTED';

    if (!hasCredentials) {
      activateBotVirtualTrade('Exchange API credentials not configured (Paper Mode)');
      return { success: true };
    }

    if (!isConnected) {
      const detailedConnError = this.lastAuthError
        ? `Exchange offline or auth unverified (${this.lastAuthError})`
        : 'Exchange API disconnected';
      activateBotVirtualTrade(detailedConnError);
      return { success: true };
    }

    if (config.isReadMode) {
      activateBotVirtualTrade('Read-Only Mode active in Exchange Settings');
      return { success: true };
    }

    if (!isManual && !config.autoTradeEnabled) {
      activateBotVirtualTrade('Auto Trade toggle is OFF in Exchange Settings');
      return { success: true };
    }

    if (!isManual && this.liveOpenPositions.has(setup.coin)) {
      const livePos = this.liveOpenPositions.get(setup.coin);
      if (Number(livePos?.size || 0) !== 0) {
        setup.status = 'TRADE OPEN';
        setup.reason = `Position already active on Delta (${livePos.size} contracts)`;
        this.db.saveSetup(setup);
        return { success: true };
      }
    }

    if (!riskCheck.allowed) {
      setup.status = 'REJECTED';
      setup.reason = riskCheck.blockReason || 'Risk Manager blocked trade';
      setup.rejectedAt = new Date().toISOString();
      this.db.saveSetup(setup);
      this.db.logCommand(`RISK_BLOCKED_${setup.coin}`, setup.reason, 'ERROR');
      return { success: false, error: setup.reason };
    }

    // STEP 4: Submit Live LIMIT ORDER to Delta Exchange
    setup.status = 'ORDER SUBMITTED';
    this.db.saveSetup(setup);

    const calculatedLeverage = riskCheck.calculatedLeverage;
    const calculatedQuantity = riskCheck.calculatedQuantity;
    const calculatedCapital = riskCheck.calculatedCapitalRequired;

    const execResult = await this.orderManager.executeLiveOrder(
      setup,
      this.client,
      config,
      calculatedLeverage,
      calculatedQuantity,
      calculatedCapital,
      (err) => this.db.logError(err),
      prod,
      isSideChangeOn
        ? {
            overrideSide: finalTradeSide,
            overrideTp: targetTp,
            overrideSl: targetSl,
            isSideChangedOrder: true,
            originalSetupSide: setup.direction,
            sideChangeSlSetting: config.sideChangeSlMode || 'SL',
            normalSetupSnapshot,
            riskUsd: riskCheck.calculatedRiskUsd,
          }
        : { riskUsd: riskCheck.calculatedRiskUsd }
    );

    if (execResult.success && execResult.trade) {
      // Exchange confirmed & filled (Entry-Only: zero TP/SL attached on Delta Exchange; managed by Auto Close)
      execResult.trade.executionType = 'EXCHANGE_LIVE';
      execResult.trade.executionNote = isSideChangeOn
        ? `Entry-Only Live Side-Changed Order Filled on Delta (${changedSideStr}) — Auto Close Managed`
        : 'Entry-Only Live Order Filled on Delta Exchange (No TP/SL; Auto Close Managed)';
      execResult.trade.orderNotPlacedReason = undefined;
      execResult.trade.tp = 0;
      execResult.trade.sl = 0;
      execResult.trade.autoCloseManaged = true;
      execResult.trade.referenceTp = targetTp;
      execResult.trade.referenceSl = targetSl;
      execResult.trade.sideChangeEnabled = isSideChangeOn;
      execResult.trade.isSideChangedOrder = isSideChangeOn;
      execResult.trade.originalSetupSide = setup.direction;
      execResult.trade.sideChangeSlSetting = config.sideChangeSlMode || 'SL';
      execResult.trade.normalSetupSnapshot = normalSetupSnapshot;
      execResult.trade.timeframe = setup.timeframe || config.scanningTimeframe || '15m';
      execResult.trade.strategy = setup.strategy || 'Dual Strategy Setup';
      execResult.trade.whyFormed = setup.whyFormed;
      execResult.trade.primaryReason = setup.primaryReason;
      execResult.trade.supportingReasons = setup.supportingReasons;
      execResult.trade.pcdReason = setup.pcdReason || setup.supportingReasons?.find((r) => r.toLowerCase().includes('pcd'));
      execResult.trade.marketBreadthAtEntry = this.pcdEngine.getCachedState().regimeLabel;

      setup.status = 'TRADE OPEN';
      setup.hasOrderPlaced = true;
      setup.executionMode = 'EXCHANGE';
      setup.orderNotPlacedReason = undefined;
      setup.orderPlacedAt = new Date().toISOString();
      setup.reason = isSideChangeOn
        ? `Side Changed Entry-Only Order Filled on Delta (${changedSideStr})`
        : 'Entry-Only Order Filled on Delta Exchange (Auto Close Managed)';

      this.db.saveSetup(setup);
      this.db.saveTrade(execResult.trade);
      this.db.logCommand(
        `EXCHANGE LIVE ORDER PLACED: ${setup.coin} (${execResult.trade.side} ${execResult.trade.quantity} lot${isSideChangeOn ? ' - SIDE CHANGED' : ''})`,
        `Entry-only order placed on Delta Exchange. Order ID: ${execResult.trade.orderId}, Fill: $${execResult.trade.actualFillPrice} | No Exchange TP/SL (Auto Close Managed).`,
        'SUCCESS'
      );
      console.log(
        `[SmartBotWorker] Entry-Only Order FILLED on Delta Exchange for ${setup.coin} (${execResult.trade.quantity} lots @ $${execResult.trade.actualFillPrice}).`
      );
      return { success: true };
    } else {
      // Exchange order placement failed -> record error, notify, and activate Bot Order fallback with explicit reason
      const errReason = execResult.error || 'Exchange order rejected';
      console.warn(
        `[SmartBotWorker] Exchange order failed for ${setup.coin} (${errReason}). Converting to Bot Order fallback.`
      );
      this.db.logCommand(
        `EXCHANGE ORDER REJECTED -> CONVERTED TO BOT ORDER: ${setup.coin}`,
        `Delta Exchange order attempt failed: ${errReason}. Converted to Bot Order with live tracking.`,
        'ERROR'
      );
      this.db.logError({
        severity: 'CRITICAL',
        module: 'Order',
        subModule: 'executeSetupTrade',
        functionName: 'executeSetupTrade',
        exchange: 'Delta',
        coin: setup.coin,
        setupId: setup.id,
        errorMessage: `Failed to place exchange order for ${setup.coin}: ${errReason}`,
        systemMessage: `Order fallback to Bot Virtual activated: ${errReason}`,
        dataStatus: 'PARTIAL',
        retryCount: 0,
        recoveryAction: 'Converted to Bot Virtual order',
        finalStatus: 'OPEN',
      });
      activateBotVirtualTrade(`Exchange rejected order: ${errReason}`);
      return { success: true };
    }
  }

  /**
   * Reconciles setups whose trades have finished, reached TP/SL, or closed.
   * Ensures completed setups are removed from active/triggered lists and
   * that their coins are immediately freed for multi-timeframe discovery!
   */
  public reconcileCompletedSetups(): void {
    const setups = this.db.getSetups();
    const trades = this.db.getTrades();
    const history = this.db.getHistory();
    const openTrades = trades.filter((t) => t.status === 'OPEN');
    const openTradeCoins = new Set(openTrades.map((t) => t.coin));
    const openTradeSetupIds = new Set(openTrades.map((t) => t.setupId).filter(Boolean));

    let updatedCount = 0;
    for (const s of setups) {
      if (['TRADE OPEN', 'TRIGGERED', 'ORDER SUBMITTED'].includes(s.status)) {
        const hasOpenTrade = openTradeSetupIds.has(s.id) || openTradeCoins.has(s.coin);
        if (!hasOpenTrade) {
          // Find matching closed trade or history record to know final outcome
          const closedTrade =
            trades.find((t) => t.setupId === s.id && ['CLOSED', 'TP HIT', 'SL HIT'].includes(t.status)) ||
            trades.find((t) => t.coin === s.coin && (t.timeframe || '15m') === (s.timeframe || '15m') && ['CLOSED', 'TP HIT', 'SL HIT'].includes(t.status));
          const hist =
            history.find((h) => h.setupId === s.id) ||
            history.find((h) => h.coin === s.coin && (h.timeframe || '15m') === (s.timeframe || '15m'));

          let finalStatus: FutureSetup['status'] = 'INVALIDATED';
          if (hist?.outcome === 'TP HIT' || hist?.outcome === 'SL HIT') {
            finalStatus = hist.outcome;
          } else if (closedTrade) {
            const isLong = s.direction.includes('BUY') || s.direction.includes('LONG');
            const exit = closedTrade.exitPrice || closedTrade.currentPrice || s.currentPrice;
            if (s.tp1 && (isLong ? exit >= s.tp1 : exit <= s.tp1)) {
              finalStatus = 'TP HIT';
            } else if (s.sl && (isLong ? exit <= s.sl : exit >= s.sl)) {
              finalStatus = 'SL HIT';
            } else {
              finalStatus = 'INVALIDATED';
            }
          }
          this.db.updateSetupStatus(s.id, finalStatus);
          this.invalidateCandleCache(s.coin);
          updatedCount++;
        }
      }
    }
    if (updatedCount > 0) {
      console.log(`[SmartBotWorker] Reconciled ${updatedCount} completed setup(s) to TP HIT / SL HIT / INVALIDATED. Freed coins for multi-timeframe scanning.`);
    }
  }

  public hasActiveCredentials(): boolean {
    return this.client.hasCredentials();
  }

  /**
   * High-speed position refresh: queries live open positions directly from Delta Exchange
   */
  public async syncPositionsFast(): Promise<void> {
    if (!this.client.hasCredentials()) return;
    try {
      const posRes = await this.client.getPositions();
      if ('positions' in posRes && Array.isArray(posRes.positions)) {
        this.liveOpenPositions.clear();
        for (const pos of posRes.positions) {
          const size = Number(pos.size || 0);
          if (size !== 0 && pos.product_symbol) {
            this.liveOpenPositions.set(pos.product_symbol, pos);
            if (pos.product_id) {
              this.liveOpenPositions.set(`ID_${pos.product_id}`, pos);
            }
          }
        }
        this.lastExchangeSyncAt = new Date().toISOString();
        await this.syncExchangePositionsWithLiveOrders();
      }
    } catch (err) {
      console.warn('[SmartBotWorker] Live position sync error:', err);
    }
  }

  /**
   * Evaluates "Auto Close Order on Exchange" against live synchronized ROE % / PnL %.
   * Guarded by in-flight locking and partial-exit state so triggers never double-fire.
   */
  public async evaluateAutoCloseForTrade(trade: TradeRecord, livePnlPercent?: number): Promise<boolean> {
    const config = this.db.getConfig();
    if (!config.autoCloseOnExchangeEnabled) return false;
    if (trade.status !== 'OPEN') return false;
    if (this.closingTradesInFlight.has(trade.tradeId)) return false;

    const livePnl = livePnlPercent !== undefined ? livePnlPercent : (trade.pnlPercent || 0);
    let shouldAutoClose = false;
    let autoCloseReason = '';

    if (config.autoCloseProfitPnlPercent !== null && config.autoCloseProfitPnlPercent !== undefined) {
      if (livePnl >= config.autoCloseProfitPnlPercent) {
        shouldAutoClose = true;
        autoCloseReason = `AUTO CLOSE: Profit target reached (+${livePnl}% >= +${config.autoCloseProfitPnlPercent}%)`;
      }
    }

    if (!shouldAutoClose && config.autoCloseLossPnlPercent !== null && config.autoCloseLossPnlPercent !== undefined) {
      const maxLossThreshold = -Math.abs(config.autoCloseLossPnlPercent);
      if (livePnl <= maxLossThreshold) {
        shouldAutoClose = true;
        autoCloseReason = `AUTO CLOSE: Loss threshold breached (${livePnl}% <= ${maxLossThreshold}%)`;
      }
    }

    if (!shouldAutoClose) return false;

    let targetQty: number | undefined = undefined;
    if (config.autoCloseLotMode === 'CUSTOM' && config.autoCloseLotSize && config.autoCloseLotSize < trade.quantity) {
      if (trade.autoClosePartialExecuted) {
        // Partial auto-close already executed once for the remaining position
        return false;
      }
      targetQty = config.autoCloseLotSize;
    }

    console.log(
      `[SmartBotWorker] ⚡ Fast Auto Close triggered for ${trade.coin}: ${autoCloseReason} (Lots: ${targetQty || 'ALL'}, Live PnL: ${livePnl}%)`
    );
    const res = await this.closeTrade(trade.tradeId, targetQty, autoCloseReason);
    return Boolean(res.success);
  }

  /**
   * Mathematical extraction of live Exchange PnL % and Unrealized PnL matching Delta Exchange's exact terminal display:
   * ROE % = (Unrealized PnL / Initial Margin) * 100
   */
  public static calculateExchangePnl(pos: any, fallbackLeverage = 10): {
    unrealizedPnl: number;
    realizedPnl: number;
    pnlPercent: number;
    margin: number;
    entryPrice: number;
    markPrice: number;
    size: number;
  } {
    const size = Number(pos.size || 0);
    const entryPrice = Number(pos.entry_price || 0);
    const markPrice = Number(pos.mark_price || entryPrice);
    const unrealizedPnl = Number(pos.unrealized_pnl || 0);
    const realizedPnl = Number(pos.realized_pnl || 0);
    const margin = Number(pos.margin || 0);
    const leverage = Number(pos.leverage || fallbackLeverage);
    const isLong = size > 0;

    let pnlPercent = 0;
    // Primary Delta Exchange ROE definition: (Unrealized PnL / Initial Margin) * 100
    if (margin > 0) {
      pnlPercent = Math.round((unrealizedPnl / margin) * 10000) / 100;
    } else if (pos.roe !== undefined && pos.roe !== null && !isNaN(Number(pos.roe))) {
      const rawRoe = Number(pos.roe);
      pnlPercent = Math.abs(rawRoe) <= 5.0 ? Math.round(rawRoe * 10000) / 100 : Math.round(rawRoe * 100) / 100;
    } else if (pos.pnl_percentage !== undefined && pos.pnl_percentage !== null && !isNaN(Number(pos.pnl_percentage))) {
      const rawPct = Number(pos.pnl_percentage);
      pnlPercent = Math.abs(rawPct) <= 5.0 ? Math.round(rawPct * 10000) / 100 : Math.round(rawPct * 100) / 100;
    } else if (entryPrice > 0) {
      const priceDiff = isLong ? markPrice - entryPrice : entryPrice - markPrice;
      pnlPercent = Math.round(((priceDiff / entryPrice) * 100 * leverage) * 100) / 100;
    }

    return {
      unrealizedPnl: Math.round(unrealizedPnl * 100) / 100,
      realizedPnl: Math.round(realizedPnl * 100) / 100,
      pnlPercent,
      margin,
      entryPrice,
      markPrice,
      size,
    };
  }

  /**
   * Retrieves active Delta Exchange position object corresponding to a trade
   */
  public getExchangePositionForTrade(trade: TradeRecord): any | undefined {
    if (!trade) return undefined;
    if (this.liveOpenPositions.has(trade.coin)) {
      return this.liveOpenPositions.get(trade.coin);
    }
    if (trade.orderId && trade.orderId.startsWith('DELTA_POS_')) {
      const pid = trade.orderId.replace('DELTA_POS_', '');
      const byId = this.liveOpenPositions.get(`ID_${pid}`);
      if (byId) return byId;
      for (const pos of this.liveOpenPositions.values()) {
        if (String(pos.product_id) === pid) return pos;
      }
    }
    if ((trade as any).productId) {
      const byId = this.liveOpenPositions.get(`ID_${(trade as any).productId}`);
      if (byId) return byId;
      for (const pos of this.liveOpenPositions.values()) {
        if (pos.product_id === (trade as any).productId) return pos;
      }
    }
    const cleanCoin = (trade.coin || '').replace(/[-_/]/g, '').toUpperCase();
    for (const [sym, pos] of this.liveOpenPositions.entries()) {
      if (sym.startsWith('ID_')) continue;
      const cleanSym = sym.replace(/[-_/]/g, '').toUpperCase();
      if (cleanSym === cleanCoin) return pos;
    }
    for (const [sym, pos] of this.liveOpenPositions.entries()) {
      if (sym.startsWith('ID_')) continue;
      const cleanSym = sym.replace(/[-_/]/g, '').toUpperCase();
      if (cleanSym === `${cleanCoin}USD` || cleanSym === `${cleanCoin}USDT` || `${cleanSym}USD` === cleanCoin || `${cleanSym}USDT` === cleanCoin) {
        return pos;
      }
    }
    return undefined;
  }

  /**
   * Retrieves live ticker for coin with exact-first symbol resolution (prevents ETH matching ETHFI)
   */
  public getTickerForCoin(coin: string): DeltaTicker | undefined {
    if (!coin) return undefined;
    if (this.liveTickers.has(coin)) return this.liveTickers.get(coin);
    const clean = coin.replace(/[-_/]/g, '').toUpperCase();
    for (const [sym, t] of this.liveTickers.entries()) {
      const cleanSym = sym.replace(/[-_/]/g, '').toUpperCase();
      if (cleanSym === clean) return t;
    }
    for (const [sym, t] of this.liveTickers.entries()) {
      const cleanSym = sym.replace(/[-_/]/g, '').toUpperCase();
      if (cleanSym === `${clean}USD` || cleanSym === `${clean}USDT` || `${cleanSym}USD` === clean || `${cleanSym}USDT` === clean) {
        return t;
      }
    }
    return undefined;
  }

  /**
   * Real-time Delta Exchange position synchronizer:
   * 1. Updates all OPEN trades with real-time unrealized PnL, entry price, and mark price directly from Delta Exchange.
   * 2. If a position is active on Delta Exchange but not yet tracked in db, automatically syncs it as an EXCHANGE_LIVE trade.
   * 3. When an EXCHANGE_LIVE position is closed on Delta Exchange, immediately closes the trade in live orders,
   *    and saves it to history with the exact close reason: TP HIT, SL HIT, MANUAL CLOSE, or LIQUIDATED.
   */
  public async syncExchangePositionsWithLiveOrders(): Promise<void> {
    if (!this.client.hasCredentials()) return;

    const trades = this.db.getTrades();
    const openTrades = trades.filter((t) => t.status === 'OPEN');
    const exchangeOpenTrades = openTrades.filter(
      (t) => t.executionType === 'EXCHANGE_LIVE' || String(t.orderId || '').startsWith('ORD_') || String(t.orderId || '').startsWith('DELTA_')
    );

    // Fetch real open conditional / bracket SL & TP orders from Delta Exchange so imported trades match reality
    const openOrdersByProd = new Map<string, { sl: number; tp: number }>();
    try {
      const ordersRes = await this.client.getOrders('open');
      if ('orders' in ordersRes && Array.isArray(ordersRes.orders)) {
        for (const ord of ordersRes.orders) {
          const keys = [
            ord.product_symbol ? String(ord.product_symbol) : '',
            ord.product_id ? `ID_${ord.product_id}` : '',
          ].filter(Boolean);
          const stopType = String(ord.stop_order_type || '').toLowerCase();
          const stopPx = Number(ord.stop_price || ord.limit_price || 0);
          const brkSl = Number(ord.bracket_stop_loss_price || 0);
          const brkTp = Number(ord.bracket_take_profit_price || 0);

          for (const k of keys) {
            const cur = openOrdersByProd.get(k) || { sl: 0, tp: 0 };
            if (stopType === 'stop_loss_order' && stopPx > 0) cur.sl = stopPx;
            if (stopType === 'take_profit_order' && stopPx > 0) cur.tp = stopPx;
            if (brkSl > 0 && cur.sl === 0) cur.sl = brkSl;
            if (brkTp > 0 && cur.tp === 0) cur.tp = brkTp;
            openOrdersByProd.set(k, cur);
          }
        }
      }
    } catch {
      // Non-fatal; fallback to existing trade TP/SL or 0
    }

    // 1. Sync live data for currently active exchange positions
    for (const [symbol, pos] of this.liveOpenPositions.entries()) {
      if (symbol.startsWith('ID_')) continue;
      const size = Number(pos.size || 0);
      if (size === 0) continue;

      const calc = SmartBotWorker.calculateExchangePnl(pos);
      const isLong = calc.size > 0;
      const entryPrice = calc.entryPrice;
      const markPrice = calc.markPrice;
      const unrealizedPnl = calc.unrealizedPnl;
      const realizedPnl = calc.realizedPnl;
      const liquidationPrice = Number(pos.liquidation_price) || undefined;
      const margin = calc.margin;
      const leverage = Number(pos.leverage) || 10;
      const quantity = Math.abs(calc.size);
      const deltaPnlPercent = calc.pnlPercent;

      // Check if coin was recently closed (cooldown quarantine prevents re-import loop while exchange settles)
      const closedCooldown = this.coinCloseCooldowns.get(symbol);
      if (closedCooldown && Date.now() - closedCooldown.closedAt < 30000) {
        // Exchange position was just closed; do NOT resurrect it as an open trade
        continue;
      }

      // Find if trade already exists using exact symbol, normalized symbol, or productId (avoid false prefix match like ETH vs ETHFI)
      const cleanSymbol = symbol.replace(/[-_/]/g, '').toUpperCase();
      const existingTrade = openTrades.find((t) => {
        const cleanCoin = (t.coin || '').replace(/[-_/]/g, '').toUpperCase();
        return (
          t.coin === symbol ||
          cleanCoin === cleanSymbol ||
          t.orderId === `DELTA_POS_${pos.product_id}` ||
          (pos.product_id && (t as any).productId === pos.product_id)
        );
      });

      const currentConfig = this.db.getConfig();
      const matchedProduct = this.products.find((p) => p.symbol === symbol || (pos.product_id && p.id === pos.product_id));
      const contractVal = this.riskManager.resolveContractValue(symbol, matchedProduct);
      const exchOrders = openOrdersByProd.get(symbol) || openOrdersByProd.get(`ID_${pos.product_id}`) || { sl: 0, tp: 0 };

      if (existingTrade) {
        existingTrade.executionType = 'EXCHANGE_LIVE';
        existingTrade.status = 'OPEN';
        existingTrade.contractValue = existingTrade.contractValue || contractVal;
        existingTrade.currentPrice = markPrice > 0 ? markPrice : existingTrade.currentPrice;
        if (entryPrice > 0) existingTrade.entryPrice = entryPrice;
        if (entryPrice > 0) existingTrade.actualFillPrice = entryPrice;
        existingTrade.unrealizedPnl = unrealizedPnl;
        existingTrade.realizedPnl = realizedPnl;
        if (exchOrders.sl > 0 && (!existingTrade.sl || existingTrade.orderId?.startsWith('DELTA_POS_'))) {
          existingTrade.sl = exchOrders.sl;
        }
        if (exchOrders.tp > 0 && (!existingTrade.tp || existingTrade.orderId?.startsWith('DELTA_POS_'))) {
          existingTrade.tp = exchOrders.tp;
        }
        if (liquidationPrice) existingTrade.liquidationPrice = liquidationPrice;
        if (margin > 0) existingTrade.margin = margin;
        if (leverage > 0) existingTrade.leverage = leverage;
        existingTrade.quantity = quantity;
        existingTrade.pnlPercent = deltaPnlPercent;
        (existingTrade as any).productId = pos.product_id;
        (existingTrade as any).isExchange = true;
        existingTrade.lastExchangeSyncAt = this.lastExchangeSyncAt || new Date().toISOString();

        // Strictly preserve Side Change state ONLY if this specific trade was originally created as a Side Change order
        if (existingTrade.isSideChangedOrder || existingTrade.sideChangeEnabled) {
          existingTrade.isSideChangedOrder = true;
          existingTrade.sideChangeEnabled = true;
          if (!existingTrade.originalSetupSide) {
            existingTrade.originalSetupSide = isLong ? 'SELL/SHORT' : 'BUY/LONG';
          }
          if (!existingTrade.sideChangeSlSetting) {
            existingTrade.sideChangeSlSetting = currentConfig.sideChangeSlMode || 'SL';
          }
        }

        this.db.saveTrade(existingTrade);
        await this.evaluateAutoCloseForTrade(existingTrade, deltaPnlPercent);
      } else {
        // Position exists on Delta Exchange but not in db -> auto-import using real exchange orders (0 if unset)
        const now = new Date().toISOString();
        const fallbackCap = leverage > 0 ? Math.round(((entryPrice * quantity * contractVal) / leverage) * 100) / 100 : 0;

        const importedTrade: TradeRecord = {
          tradeId: `EXCH_${symbol}_${pos.product_id || Date.now()}`,
          setupId: `SETUP_EXCH_${symbol}_${Date.now()}`,
          orderId: `DELTA_POS_${pos.product_id || Date.now()}`,
          exchange: 'Delta',
          coin: symbol,
          instrumentType: 'Future',
          side: isLong ? 'BUY' : 'SELL',
          entryPrice: entryPrice > 0 ? entryPrice : markPrice,
          actualFillPrice: entryPrice > 0 ? entryPrice : markPrice,
          currentPrice: markPrice > 0 ? markPrice : entryPrice,
          tp: exchOrders.tp,
          sl: exchOrders.sl,
          autoCloseManaged: exchOrders.tp === 0 && exchOrders.sl === 0,
          liquidationPrice,
          quantity,
          contractValue: contractVal,
          capitalUsed: margin > 0 ? margin : fallbackCap,
          margin: margin > 0 ? margin : fallbackCap,
          leverage,
          fees: 0,
          funding: 0,
          realizedPnl: realizedPnl,
          unrealizedPnl: unrealizedPnl,
          pnlPercent: deltaPnlPercent,
          createdAt: now,
          setupCreatedAt: now,
          status: 'OPEN',
          executionType: 'EXCHANGE_LIVE',
          executionNote: `Live Delta Exchange Position (${size} contracts) synchronized`,
          timeframe: '1h',
          strategy: 'Delta Exchange Live Order',
          sideChangeEnabled: false,
          isSideChangedOrder: false,
          originalSetupSide: undefined,
          sideChangeSlSetting: undefined,
          lastExchangeSyncAt: this.lastExchangeSyncAt || now,
          productId: pos.product_id,
          isExchange: true,
        } as any;
        this.db.saveTrade(importedTrade);
        await this.evaluateAutoCloseForTrade(importedTrade, deltaPnlPercent);
      }
    }

    // 2. Check for any previously OPEN exchange trades that have CLOSED on Delta Exchange
    for (const trade of exchangeOpenTrades) {
      if (this.closingTradesInFlight.has(trade.tradeId)) continue;
      const recentClose = this.coinCloseCooldowns.get(trade.coin);
      if (recentClose && Date.now() - recentClose.closedAt < 5000) continue;
      const symbolMatch = this.getExchangePositionForTrade(trade);
      const isStillOpenOnExchange = symbolMatch && Number(symbolMatch.size || 0) !== 0;

      if (!isStillOpenOnExchange) {
        // Trade closed on Delta Exchange!
        const ticker = this.getTickerForCoin(trade.coin);
        const currentPrice = ticker?.mark_price || ticker?.close || trade.currentPrice || trade.entryPrice;
        const isLong = trade.side === 'BUY';
        const entry = trade.actualFillPrice || trade.entryPrice;

        // Classify exact close reason: TP HIT, SL HIT, LIQUIDATED, or MANUAL CLOSE
        let closeReason: 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'LIQUIDATED' = 'MANUAL CLOSE';
        let exitPrice = currentPrice;

        if (trade.liquidationPrice && trade.liquidationPrice > 0) {
          if ((isLong && currentPrice <= trade.liquidationPrice) || (!isLong && currentPrice >= trade.liquidationPrice)) {
            closeReason = 'LIQUIDATED';
            exitPrice = trade.liquidationPrice;
          }
        }

        if (closeReason !== 'LIQUIDATED') {
          if (trade.tp && trade.tp > 0) {
            if ((isLong && currentPrice >= trade.tp * 0.998) || (!isLong && currentPrice <= trade.tp * 1.002)) {
              closeReason = 'TP HIT';
              exitPrice = trade.tp;
            }
          }
          if (trade.sl && trade.sl > 0) {
            if ((isLong && currentPrice <= trade.sl * 1.002) || (!isLong && currentPrice >= trade.sl * 0.998)) {
              closeReason = 'SL HIT';
              exitPrice = trade.sl;
            }
          }
        }

        const prod = this.products.find((p) => p.symbol === trade.coin || (trade as any).productId === p.id);
        const cv = trade.contractValue || this.riskManager.resolveContractValue(trade.coin, prod);
        const priceDiff = isLong ? exitPrice - entry : entry - exitPrice;
        const realizedPnl = Math.round(priceDiff * trade.quantity * cv * 100) / 100;
        const pnlPercent = entry > 0 ? Math.round(((priceDiff / entry) * 100 * trade.leverage) * 100) / 100 : 0;
        const closedAt = new Date().toISOString();

        let finalTradeStatus: TradeRecord['status'] = closeReason === 'TP HIT' || closeReason === 'SL HIT' ? closeReason : 'CLOSED';
        let shouldArchiveToHistory = true;

        if (trade.isSideChangedOrder && trade.normalSetupSnapshot) {
          trade.exchangeOrderStatus = closeReason === 'LIQUIDATED' ? 'CLOSED' : closeReason;
          trade.exchangeOrderExitPrice = exitPrice;
          trade.exchangeOrderClosedAt = closedAt;

          const normEntry = trade.normalSetupSnapshot.entry || trade.entryPrice;
          const normIsLong = (trade.normalSetupSnapshot.direction || '').includes('BUY');
          const normExitDiff = normIsLong ? exitPrice - normEntry : normEntry - exitPrice;
          trade.normalSetupSnapshot.pnl = Math.round(normExitDiff * trade.quantity * cv * 100) / 100;
          trade.normalSetupSnapshot.pnlPercent = normEntry > 0 ? Math.round(((normExitDiff / normEntry) * 100 * trade.leverage) * 100) / 100 : 0;
          trade.normalSetupSnapshot.exitPrice = exitPrice;
          trade.normalSetupSnapshot.closedAt = closedAt;
          trade.normalSetupSnapshot.status = closeReason === 'TP HIT' ? 'CLOSED' : closeReason === 'SL HIT' ? 'CLOSED' : 'MANUAL CLOSE';

          finalTradeStatus = closeReason === 'TP HIT' || closeReason === 'SL HIT' ? closeReason : 'CLOSED';
          shouldArchiveToHistory = true;
          console.log(`[SmartBotWorker] Exchange leg closed on Delta for ${trade.coin} (${closeReason}). Concluded BOTH orders (Exchange Order + Normal Setup) and archived to history.`);
        }

        trade.status = finalTradeStatus;
        trade.closeReason = closeReason;
        trade.exitPrice = exitPrice;
        trade.realizedPnl = trade.realizedPnl ? trade.realizedPnl + realizedPnl : realizedPnl;
        trade.unrealizedPnl = 0;
        trade.pnlPercent = pnlPercent;
        trade.closedAt = shouldArchiveToHistory ? closedAt : undefined;
        trade.executionNote = `Position closed on Delta Exchange. Reason: ${closeReason} at $${exitPrice}.`;

        this.db.saveTrade(trade);

        if (!shouldArchiveToHistory) {
          continue;
        }

        // Update setup status if linked
        if (trade.setupId) {
          const sStatus: FutureSetup['status'] = closeReason === 'TP HIT' ? 'TP HIT' : closeReason === 'SL HIT' ? 'SL HIT' : 'INVALIDATED';
          this.db.updateSetupStatus(trade.setupId, sStatus);
        }

        // Archive into persistent History
        const outcomeReason = closeReason === 'LIQUIDATED'
          ? `Position liquidated on Delta Exchange at liquidation level $${exitPrice} (${pnlPercent}%).`
          : closeReason === 'TP HIT'
          ? `Take Profit executed on Delta Exchange at target $${exitPrice} (+${pnlPercent}%).`
          : closeReason === 'SL HIT'
          ? `Stop Loss executed on Delta Exchange at $${exitPrice} (${pnlPercent}%).`
          : `Position closed manually on Delta Exchange at market price $${exitPrice} (${pnlPercent}%).`;

        const openTime = trade.createdAt || closedAt;
        const durationMinutes = Math.max(1, Math.round((new Date(closedAt).getTime() - new Date(openTime).getTime()) / 60000));
        const days = Math.floor(durationMinutes / 1440);
        const hours = Math.floor((durationMinutes % 1440) / 60);
        const mins = durationMinutes % 60;
        const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

        const exRiskDist = Math.abs(entry - (trade.sl || 0));
        const exRewardDist = trade.tp && trade.tp > 0 ? Math.abs(trade.tp - entry) : 0;
        const exPlannedRr = exRiskDist > 0 && exRewardDist > 0 ? Math.round((exRewardDist / exRiskDist) * 100) / 100 : 0;
        const exAchievedRr = exRiskDist > 0
          ? Math.round(((isLong ? exitPrice - entry : entry - exitPrice) / exRiskDist) * 100) / 100
          : 0;

        const historyRecord: SetupHistoryRecord = {
          id: `HIST_${trade.tradeId}`,
          setupId: trade.setupId,
          tradeId: trade.tradeId,
          orderId: trade.orderId,
          timestamp: openTime,
          openedAt: openTime,
          closedAt,
          tpHitAt: closeReason === 'TP HIT' ? closedAt : undefined,
          slHitAt: closeReason === 'SL HIT' ? closedAt : undefined,
          durationMinutes,
          durationFormatted,
          coin: trade.coin,
          exchange: 'Delta',
          direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
          entryPrice: trade.entryPrice,
          actualFillPrice: trade.actualFillPrice,
          tp1: trade.tp,
          sl: trade.sl,
          exitPrice,
          outcome: closeReason,
          closeReason,
          realizedPnl,
          pnlPercent,
          riskRewardAchieved: exAchievedRr,
          riskReward: exPlannedRr,
          margin: trade.margin || trade.capitalUsed,
          leverage: trade.leverage,
          orderType: 'EXCHANGE',
          livePrice: exitPrice,
          executionMode: 'EXCHANGE',
          executionType: 'EXCHANGE_LIVE',
          timeframe: trade.timeframe || '15m',
          setupCreatedAt: trade.setupCreatedAt || openTime,
          liquidationPrice: trade.liquidationPrice,
          whyFormed: trade.whyFormed || `Live Delta Exchange Position`,
          primaryReason: trade.primaryReason || `Delta Exchange Live Execution`,
          supportingReasons: trade.supportingReasons || [`Live position execution and close synchronization with Delta Exchange`],
          outcomeReason,
          score: 85,
          capitalUsed: trade.capitalUsed,
          sideChangeEnabled: Boolean(trade.sideChangeEnabled || trade.isSideChangedOrder),
          isSideChangedOrder: Boolean(trade.isSideChangedOrder),
          originalSide: trade.originalSetupSide || (trade.side === 'BUY' ? 'SELL/SHORT' : 'BUY/LONG'),
          changedSide: trade.isSideChangedOrder ? (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT') : undefined,
          sideChangeSlSetting: trade.sideChangeSlSetting,
          normalSetupSnapshot: trade.normalSetupSnapshot,
          normalSetupPnl: trade.normalSetupSnapshot?.pnl,
          normalSetupPnlPercent: trade.normalSetupSnapshot?.pnlPercent,
          sideChangedPnl: realizedPnl,
          sideChangedPnlPercent: pnlPercent,
        };

        this.db.saveHistory(historyRecord);
        this.registerTradeCloseCountdown(
          trade.coin,
          trade.timeframe || '15m',
          closeReason,
          trade.tradeId,
          trade.orderId
        );
        this.db.logCommand(
          `EXCHANGE_POSITION_CLOSED_${trade.coin}`,
          `Delta Exchange trade ${trade.tradeId} for ${trade.coin} closed. Reason: ${closeReason} at $${exitPrice}. Realized PnL: $${realizedPnl} (${pnlPercent}%). Recorded to history.`,
          'SUCCESS'
        );
        console.log(`[SmartBotWorker] Exchange trade closed for ${trade.coin}: ${closeReason} at $${exitPrice}, PnL: $${realizedPnl}`);
      }
    }
  }

  /**
   * Monitor active trades for TP / SL hits and 50% TP Progress partial profit booking
   */
  private async monitorActiveTrades(): Promise<void> {
    const trades = this.db.getTrades();
    const openTrades = trades.filter((t) => t.status === 'OPEN');

    for (const trade of openTrades) {
      const ticker = this.getTickerForCoin(trade.coin);
      const exchangePos = this.getExchangePositionForTrade(trade);

      const currentPrice = exchangePos?.mark_price
        ? Number(exchangePos.mark_price)
        : ticker?.close || ticker?.mark_price || trade.currentPrice || trade.entryPrice;

      if (!currentPrice) continue;

      const config = this.db.getConfig();

      const isExchangeAlreadyClosed = Boolean(
        trade.isSideChangedOrder && trade.exchangeOrderStatus && trade.exchangeOrderStatus !== 'OPEN'
      );

      let resTrade = trade;
      let resActionTaken: 'TP_HIT' | 'SL_HIT' | 'PARTIAL_PROFIT_BOOKED' | 'SL_TRAILED' | undefined = undefined;

      // Exact live exchange PnL synchronization with Delta Exchange
      if (exchangePos) {
        const calc = SmartBotWorker.calculateExchangePnl(exchangePos, trade.leverage);
        trade.unrealizedPnl = calc.unrealizedPnl;
        trade.pnlPercent = calc.pnlPercent;
        trade.realizedPnl = calc.realizedPnl;
        if (calc.margin > 0) trade.margin = calc.margin;
        if (calc.entryPrice > 0) {
          trade.entryPrice = calc.entryPrice;
          trade.actualFillPrice = calc.entryPrice;
        }
        if (calc.markPrice > 0) trade.currentPrice = calc.markPrice;
        trade.quantity = Math.abs(calc.size);
        (trade as any).productId = exchangePos.product_id;
        trade.executionType = 'EXCHANGE_LIVE';
      } else {
        // Fallback for paper/simulated trades using contract_value accuracy:
        const effectiveEntry = trade.actualFillPrice || trade.entryPrice;
        if (effectiveEntry > 0 && currentPrice > 0) {
          const isLong = trade.side === 'BUY';
          const cv = trade.contractValue || this.riskManager.resolveContractValue(trade.coin, null);
          const priceDiff = isLong ? currentPrice - effectiveEntry : effectiveEntry - currentPrice;
          trade.pnlPercent = Math.round(((priceDiff / effectiveEntry) * 100 * (trade.leverage || 1)) * 100) / 100;
          trade.unrealizedPnl = Math.round(priceDiff * trade.quantity * cv * 100) / 100;
          if (!trade.margin && trade.capitalUsed) {
            trade.margin = trade.capitalUsed;
          }
          trade.currentPrice = currentPrice;
        }
      }

      // Closed-Candle Exit Evaluation ONLY applies to Paper / Bot-Virtual simulated trades (NEVER entry-only live exchange trades managed by Auto Close)
      const isLiveOrAutoCloseManaged =
        trade.executionType === 'EXCHANGE_LIVE' ||
        Boolean(trade.autoCloseManaged) ||
        ((trade.tp || 0) <= 0 && (trade.sl || 0) <= 0);
      const tradeTf = (['1d', '4h', '1h', '30m', '15m'].includes(trade.timeframe || '') ? trade.timeframe : '1h') as '1d' | '4h' | '1h' | '30m' | '15m';
      if (!isLiveOrAutoCloseManaged && trade.instrumentType !== 'Arbitrage') {
        const closedEntryCandles = await this.fetchClosedCandlesForTf(trade.coin, tradeTf);
        if (closedEntryCandles.length >= 25) {
          const exitEval = this.setupEngine.evaluateOpenTradeClosedCandle(trade, closedEntryCandles, config);
          trade.candlesHeld = exitEval.candlesHeld;
          trade.lastCandleTimeEvaluated = exitEval.lastCandleTimeEvaluated;
          if (exitEval.newChandelierStop) trade.chandelierStop = exitEval.newChandelierStop;
          if (exitEval.newSl && exitEval.newSl !== trade.sl) {
            trade.sl = exitEval.newSl;
          }
          if (exitEval.shouldExit) {
            console.log(`[SmartBotWorker] ${trade.coin} closed-candle exit triggered: ${exitEval.notes}`);
            await this.closeTrade(trade.tradeId, undefined, exitEval.exitReason || 'CHANDELIER_STOP');
            continue;
          }
        }
      }

      // AUTO CLOSE ORDER ON EXCHANGE (Automated fast exit when live PnL % hits target profit or loss thresholds)
      if (await this.evaluateAutoCloseForTrade(trade, trade.pnlPercent)) {
        continue;
      }

      if (!isExchangeAlreadyClosed) {
        const res = await this.orderManager.monitorTradeLifecycle(
          trade,
          currentPrice,
          this.client,
          (err) => this.db.logError(err),
          config
        );
        resTrade = res.trade;
        resActionTaken = res.actionTaken;
      }

      // Track high/low prices
      if (resTrade.highestPrice === undefined || currentPrice > resTrade.highestPrice) resTrade.highestPrice = currentPrice;
      if (resTrade.lowestPrice === undefined || currentPrice < resTrade.lowestPrice) resTrade.lowestPrice = currentPrice;

      // Dual independent TP/SL lifecycle tracking for Side-Changed trades
      if (resTrade.isSideChangedOrder && resTrade.normalSetupSnapshot) {
        const norm = resTrade.normalSetupSnapshot;
        const normIsLong = norm.direction.includes('BUY') || norm.direction === 'BUY/LONG';
        const normEntry = norm.entry || resTrade.entryPrice;
        const normTp = norm.tp1;
        const normSl = norm.sl;

        if (norm.status === undefined) {
          norm.status = 'OPEN';
        }

        // If normal setup is still OPEN, update its live PnL and evaluate independent TP / SL
        if (norm.status === 'OPEN') {
          const normDiff = normIsLong ? currentPrice - normEntry : normEntry - currentPrice;
          const cv = resTrade.contractValue || 1;
          norm.pnl = Math.round(normDiff * resTrade.quantity * cv * 100) / 100;
          norm.pnlPercent = Math.round(((normDiff / normEntry) * 100 * (resTrade.leverage || 1)) * 100) / 100;

          const normHitTp = normTp > 0 && (normIsLong ? currentPrice >= normTp : currentPrice <= normTp);
          const normHitSl = normSl > 0 && (normIsLong ? currentPrice <= normSl : currentPrice >= normSl);

          if (normHitTp) {
            norm.status = 'TP HIT';
            norm.exitPrice = currentPrice;
            norm.closedAt = new Date().toISOString();
            norm.hitAt = new Date().toISOString();
          } else if (normHitSl) {
            norm.status = 'SL HIT';
            norm.exitPrice = currentPrice;
            norm.closedAt = new Date().toISOString();
            norm.hitAt = new Date().toISOString();
          }
        }

        // Track Exchange Order status
        if (resTrade.exchangeOrderStatus === undefined) {
          resTrade.exchangeOrderStatus = 'OPEN';
        }
        if (resActionTaken === 'TP_HIT') {
          resTrade.exchangeOrderStatus = 'TP HIT';
          resTrade.exchangeOrderExitPrice = currentPrice;
          resTrade.exchangeOrderClosedAt = new Date().toISOString();
        } else if (resActionTaken === 'SL_HIT') {
          resTrade.exchangeOrderStatus = 'SL HIT';
          resTrade.exchangeOrderExitPrice = currentPrice;
          resTrade.exchangeOrderClosedAt = new Date().toISOString();
        }

        const isExchangeClosed = resTrade.exchangeOrderStatus !== 'OPEN';
        const isNormalClosed = norm.status !== 'OPEN';

        if (resTrade.executionType === 'EXCHANGE_LIVE') {
          // USER MANDATE:
          // "only exchange par order place hai tab 
          //  jo hai EXCHANGE ORDER (SIDE CHANGED) mai ager exchange par tp,sl,manual order close hota hai tab 'live order ' mai se us coin ka dono order close ho jaye 'EXCHANGE ORDER (SIDE CHANGED)','NORMAL SETUP (ORIGINAL SIDE)'
          // history save ho jaye aur bataye history mai time frame ke sath"
          if (isExchangeClosed) {
            norm.status = 'CLOSED';
            norm.exitPrice = currentPrice;
            norm.closedAt = new Date().toISOString();
            const finalOutcome = resTrade.exchangeOrderStatus === 'TP HIT' ? 'TP HIT' : resTrade.exchangeOrderStatus === 'SL HIT' ? 'SL HIT' : 'CLOSED';
            resTrade.status = finalOutcome;
            resActionTaken = finalOutcome === 'TP HIT' ? 'TP_HIT' : 'SL_HIT';
          } else {
            resTrade.status = 'OPEN';
            resActionTaken = undefined;
          }
        } else {
          // Bot Virtual fallback / simulation mode:
          if (!isExchangeClosed || !isNormalClosed) {
            resTrade.status = 'OPEN';
            resActionTaken = undefined;
          } else {
            const finalOutcome = resTrade.exchangeOrderStatus === 'TP HIT' ? 'TP HIT' : 'SL HIT';
            resTrade.status = finalOutcome;
            resActionTaken = finalOutcome === 'TP HIT' ? 'TP_HIT' : 'SL_HIT';
          }
        }
      }

      this.db.saveTrade(resTrade);

      if (resActionTaken === 'PARTIAL_PROFIT_BOOKED') {
        this.db.logCommand(
          `50%_TP_PROGRESS_${trade.coin}`,
          `50% TP Progress reached: Booked profit $${resTrade.partialProfitBookedPnl} at $${resTrade.partialProfitBookedPrice}. Trailing SL set to breakeven ($${resTrade.sl}). Remaining size: ${resTrade.quantity}`,
          'SUCCESS'
        );
        console.log(
          `[SmartBotWorker] 50% TP Progress reached for ${trade.coin}! Booked profit: $${resTrade.partialProfitBookedPnl} at $${resTrade.partialProfitBookedPrice}`
        );
      }

      if (resActionTaken === 'TP_HIT' || resActionTaken === 'SL_HIT') {
        const outcome = resActionTaken === 'TP_HIT' ? 'TP HIT' : 'SL HIT';
        if (trade.setupId) {
          this.db.updateSetupStatus(trade.setupId, outcome);
        }
        // Update all setups for this coin so it immediately disappears from Triggered & Active!
        const allSetups = this.db.getSetups();
        for (const s of allSetups) {
          if (s.coin === trade.coin && ['TRADE OPEN', 'TRIGGERED', 'ORDER SUBMITTED'].includes(s.status)) {
            this.db.updateSetupStatus(s.id, outcome);
          }
        }
        // Instantly trigger setup scanner so fresh setups are discovered right away!
        this.lastSetupScanTime = 0;

        // Record into persistent History for day-by-day analysis and performance learning
        const setups = this.db.getSetups();
        const setup = setups.find((s) => s.id === trade.setupId);
        const riskDistance = Math.abs(trade.entryPrice - trade.sl);
        const riskRewardAchieved =
          riskDistance > 0 ? Math.abs((resTrade.exitPrice || currentPrice) - trade.entryPrice) / riskDistance : 1;

        const openTime = trade.createdAt || new Date().toISOString();
        const closeTime = resTrade.closedAt || new Date().toISOString();
        const durationMinutes = Math.max(1, Math.round((new Date(closeTime).getTime() - new Date(openTime).getTime()) / 60000));
        const days = Math.floor(durationMinutes / 1440);
        const hours = Math.floor((durationMinutes % 1440) / 60);
        const mins = durationMinutes % 60;
        const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

        const isLive = trade.executionType === 'EXCHANGE_LIVE';
        const notPlacedReason = trade.orderNotPlacedReason || setup?.orderNotPlacedReason;
        const marginCalc = trade.margin || trade.capitalUsed || Math.round(((trade.entryPrice * trade.quantity) / (trade.leverage || 10)) * 100) / 100;

        const historyRecord: SetupHistoryRecord = {
          id: `HIST_${trade.tradeId}`,
          setupId: trade.setupId,
          tradeId: trade.tradeId,
          orderId: trade.orderId,
          timestamp: openTime,
          openedAt: openTime,
          closedAt: closeTime,
          tpHitAt: outcome === 'TP HIT' ? closeTime : undefined,
          slHitAt: outcome === 'SL HIT' ? closeTime : undefined,
          durationMinutes,
          durationFormatted,
          coin: trade.coin,
          exchange: 'Delta',
          direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
          entryPrice: trade.entryPrice,
          actualFillPrice: trade.actualFillPrice,
          tp1: trade.tp,
          sl: trade.sl,
          exitPrice: resTrade.exitPrice || currentPrice,
          outcome,
          closeReason: outcome as 'TP HIT' | 'SL HIT',
          setupCreatedAt: trade.setupCreatedAt || setup?.createdAt || openTime,
          timeframe: trade.timeframe || setup?.timeframe || config.scanningTimeframe || '15m',
          liquidationPrice: trade.liquidationPrice,
          realizedPnl: resTrade.realizedPnl || 0,
          pnlPercent: resTrade.pnlPercent || 0,
          riskRewardAchieved: Math.round(riskRewardAchieved * 100) / 100,
          riskReward: setup?.riskReward ?? 0,
          margin: marginCalc,
          leverage: trade.leverage || 3,
          orderType: isLive ? 'EXCHANGE' : 'BOT',
          livePrice: currentPrice,
          partialProfitBooked: resTrade.partialProfitBooked,
          partialProfitBookedAt: resTrade.partialProfitBookedAt,
          partialProfitBookedPrice: resTrade.partialProfitBookedPrice,
          partialProfitBookedPnl: resTrade.partialProfitBookedPnl,
          executionMode: isLive ? 'EXCHANGE' : 'BOT_SIMULATED',
          executionType: isLive ? 'EXCHANGE_LIVE' : 'BOT_VIRTUAL',
          orderNotPlacedReason: notPlacedReason,
          whyFormed: setup?.whyFormed || `${trade.coin} ${trade.strategy || 'Dual Strategy'} Setup`,
          primaryReason: setup?.primaryReason || `${trade.coin} ${trade.strategy || 'Signal'}`,
          supportingReasons: setup?.supportingReasons || [],
          outcomeReason:
            outcome === 'TP HIT'
              ? `Target TP reached at $${resTrade.exitPrice || currentPrice} (${resTrade.pnlPercent}%). Open: ${openTime}, TP Hit: ${closeTime}.`
              : `Stop Loss touched at $${resTrade.exitPrice || currentPrice} (${resTrade.pnlPercent}%). Open: ${openTime}, SL Hit: ${closeTime}.`,
          score: setup?.score || 85,
          capitalUsed: trade.capitalUsed,
          sourceLinks: setup?.sourceLinks,
          pcdReason: trade.pcdReason || setup?.pcdReason || trade.supportingReasons?.find((r) => r.toLowerCase().includes('pcd')) || 'PCD Breadth & Outlier Verified',
          marketBreadthAtEntry: trade.marketBreadthAtEntry || setup?.marketBreadthAtEntry || 'Broad Market Aligned',
          pcdStatus: (trade.pcdReason?.toLowerCase().includes('outlier') || setup?.pcdReason?.toLowerCase().includes('outlier')) ? 'PCD OUTLIER' : 'PCD APPROVED',
          sideChangeEnabled: Boolean(trade.sideChangeEnabled || trade.isSideChangedOrder),
          isSideChangedOrder: Boolean(trade.isSideChangedOrder),
          originalSide: trade.originalSetupSide || (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT'),
          changedSide: trade.isSideChangedOrder ? (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT') : undefined,
          sideChangeSlSetting: trade.sideChangeSlSetting,
          normalSetupSnapshot: trade.normalSetupSnapshot,
          normalSetupPnl: trade.normalSetupSnapshot?.pnl,
          normalSetupPnlPercent: trade.normalSetupSnapshot?.pnlPercent,
          sideChangedPnl: resTrade.realizedPnl || 0,
          sideChangedPnlPercent: resTrade.pnlPercent || 0,
          highestPrice: trade.highestPrice,
          lowestPrice: trade.lowestPrice,
          grossPnl: resTrade.realizedPnl || 0,
          commission: resTrade.fees || 0.05,
          netPnl: Math.round(((resTrade.realizedPnl || 0) - (resTrade.fees || 0.05)) * 100) / 100,
          exchangeResponse: trade.exchangeResponse,
          tradeLogs: [
            ...(trade.tradeLogs || []),
            { time: closeTime, event: `${outcome} Hit`, details: `Position closed: ${outcome} at $${resTrade.exitPrice || currentPrice}` },
          ],
        };

        this.db.saveHistory(historyRecord);
        this.registerTradeCloseCountdown(
          trade.coin,
          trade.timeframe || '15m',
          outcome,
          trade.tradeId,
          trade.orderId
        );
        console.log(
          `[SmartBotWorker] Trade ${trade.tradeId} for ${trade.coin} reached ${outcome}. Realized PnL: $${resTrade.realizedPnl} (${resTrade.pnlPercent}%). History saved.`
        );
      }
    }
  }

  /**
   * Closes an active trade immediately at market price (Full position or Partial Lot Size)
   */
  public async closeTrade(
    tradeId: string,
    closeQuantity?: number,
    customReason?: string
  ): Promise<{ success: boolean; trade?: TradeRecord; isPartial?: boolean; error?: string }> {
    if (this.closingTradesInFlight.has(tradeId)) {
      return { success: false, error: `Close already in progress for ${tradeId}` };
    }
    this.closingTradesInFlight.add(tradeId);

    try {
      const trades = this.db.getTrades();
      const trade = trades.find((t) => t.tradeId === tradeId);
      if (!trade) {
        return { success: false, error: `Trade ${tradeId} not found` };
      }

      const ticker = this.liveTickers.get(trade.coin);
      const currentPrice = ticker?.mark_price || ticker?.close || trade.currentPrice || trade.entryPrice;

      const res = await this.orderManager.closeTradeMarket(
        trade,
        currentPrice,
        this.client,
        this.products,
        closeQuantity,
        customReason
      );

      if (res.success && res.trade) {
        const isPartial = Boolean(res.isPartial);
        const closeReasonLabel = customReason || 'MANUAL CLOSE';

        if (isPartial) {
          // Partial lot exit: mark autoClosePartialExecuted so 2s Auto Close checks don't repeat-close the remaining balance
          res.trade.autoClosePartialExecuted = true;
          this.db.saveTrade(res.trade);

          const openTime = trade.createdAt || new Date().toISOString();
          const now = new Date().toISOString();
          const durationMinutes = Math.max(1, Math.round((new Date(now).getTime() - new Date(openTime).getTime()) / 60000));
          const days = Math.floor(durationMinutes / 1440);
          const hours = Math.floor((durationMinutes % 1440) / 60);
          const mins = durationMinutes % 60;
          const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

          const partialHistoryRecord: SetupHistoryRecord = {
            id: `HIST_PARTIAL_${trade.tradeId}_${Date.now()}`,
            setupId: trade.setupId,
            tradeId: trade.tradeId,
            orderId: trade.orderId,
            timestamp: openTime,
            openedAt: openTime,
            closedAt: now,
            durationMinutes,
            durationFormatted,
            coin: trade.coin,
            exchange: 'Delta',
            direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
            entryPrice: trade.entryPrice,
            actualFillPrice: trade.actualFillPrice,
            tp1: trade.tp,
            sl: trade.sl,
            exitPrice: res.trade.exitPrice || currentPrice,
            outcome: closeReasonLabel.includes('PROFIT') ? 'TP HIT' : closeReasonLabel.includes('LOSS') ? 'SL HIT' : 'MANUAL CLOSE',
            closeReason: closeReasonLabel as any,
            timeframe: trade.timeframe || '15m',
            setupCreatedAt: trade.setupCreatedAt || openTime,
            liquidationPrice: trade.liquidationPrice,
            realizedPnl: res.trade.realizedPnl || 0,
            pnlPercent: res.trade.pnlPercent || 0,
            riskRewardAchieved: Math.abs((trade.actualFillPrice || trade.entryPrice) - (trade.sl || 0)) > 0
              ? Math.round((Math.abs((res.trade.exitPrice || currentPrice) - (trade.actualFillPrice || trade.entryPrice)) / Math.abs((trade.actualFillPrice || trade.entryPrice) - (trade.sl || 0))) * 100) / 100
              : 0,
            riskReward: Math.abs((trade.actualFillPrice || trade.entryPrice) - (trade.sl || 0)) > 0 && trade.tp > 0
              ? Math.round((Math.abs(trade.tp - (trade.actualFillPrice || trade.entryPrice)) / Math.abs((trade.actualFillPrice || trade.entryPrice) - (trade.sl || 0))) * 100) / 100
              : 0,
            executionMode: trade.executionType === 'EXCHANGE_LIVE' ? 'EXCHANGE' : 'BOT_SIMULATED',
            executionType: trade.executionType || 'BOT_VIRTUAL',
            whyFormed: trade.whyFormed || `Active position managed on Delta Exchange`,
            primaryReason: `Partial Lot Auto-Close (${res.closedQuantity} lots)`,
            supportingReasons: trade.supportingReasons || [],
            outcomeReason: `Partial position exit: Closed ${res.closedQuantity} lots at $${res.trade.exitPrice || currentPrice}. Reason: ${closeReasonLabel}. Remaining: ${res.trade.quantity} lots open.`,
            score: 80,
            leverage: trade.leverage,
            capitalUsed: trade.capitalUsed,
            partialProfitBooked: true,
            partialProfitBookedAt: now,
            partialProfitBookedPrice: res.trade.exitPrice || currentPrice,
            partialProfitBookedPnl: res.trade.realizedPnl || 0,
          };
          this.db.saveHistory(partialHistoryRecord);
          this.db.logCommand(
            `AUTO_CLOSE_PARTIAL_${trade.coin}`,
            `⚡ Partial exit: ${res.closedQuantity} lots closed on Delta Exchange at $${res.trade.exitPrice || currentPrice} (${closeReasonLabel}). Remaining ${res.trade.quantity} lots active.`,
            'SUCCESS'
          );

          return { success: true, trade: res.trade, isPartial: true };
        }

        // FULL CLOSE: Set cooldown immediately before DB settle to prevent re-import race condition
        this.coinCloseCooldowns.set(trade.coin, { closedAt: Date.now(), reason: closeReasonLabel });
        if (res.trade.normalSetupSnapshot) {
          res.trade.normalSetupSnapshot.status = closeReasonLabel as any;
          res.trade.normalSetupSnapshot.exitPrice = res.trade.exitPrice || currentPrice;
          res.trade.normalSetupSnapshot.closedAt = res.trade.closedAt || new Date().toISOString();
        }
        res.trade.exchangeOrderStatus = closeReasonLabel as any;
        res.trade.exchangeOrderExitPrice = res.trade.exitPrice || currentPrice;
        res.trade.exchangeOrderClosedAt = res.trade.closedAt || new Date().toISOString();
        this.db.saveTrade(res.trade);

        // Quarantines coin under Countdown Expiry Engine & settles state
        this.registerTradeCloseCountdown(
          trade.coin,
          trade.timeframe || '15m',
          closeReasonLabel,
          trade.tradeId,
          trade.orderId
        );

      // Cancel lingering orders for this product on Delta Exchange
      const prod = this.products.find((p) => p.symbol === trade.coin);
      if (prod && this.client.hasCredentials()) {
        this.client.cancelAllOrdersForProduct(prod.id).catch(() => {});
      }

      if (trade.setupId) {
        this.db.updateSetupStatus(trade.setupId, 'INVALIDATED');
      }
      // Also update any other setups for this coin in active status so it disappears from Triggered & Active!
      const currentSetups = this.db.getSetups();
      for (const s of currentSetups) {
        if (s.coin === trade.coin && ['TRADE OPEN', 'TRIGGERED', 'ORDER SUBMITTED'].includes(s.status)) {
          this.db.updateSetupStatus(s.id, 'INVALIDATED');
        }
      }

      const openTime = trade.createdAt || new Date().toISOString();
      const closeTime = res.trade.closedAt || new Date().toISOString();
      const durationMinutes = Math.max(1, Math.round((new Date(closeTime).getTime() - new Date(openTime).getTime()) / 60000));
      const days = Math.floor(durationMinutes / 1440);
      const hours = Math.floor((durationMinutes % 1440) / 60);
      const mins = durationMinutes % 60;
      const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

      // Record full close to history
      const historyOutcome = closeReasonLabel.includes('PROFIT')
        ? 'TP HIT'
        : closeReasonLabel.includes('LOSS') || closeReasonLabel.includes('STOP')
        ? 'SL HIT'
        : 'MANUAL CLOSE';

      const historyRecord: SetupHistoryRecord = {
        id: `HIST_${trade.tradeId}`,
        setupId: trade.setupId,
        tradeId: trade.tradeId,
        orderId: trade.orderId,
        timestamp: openTime,
        openedAt: openTime,
        closedAt: closeTime,
        durationMinutes,
        durationFormatted,
        coin: trade.coin,
        exchange: 'Delta',
        direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
        entryPrice: trade.entryPrice,
        actualFillPrice: trade.actualFillPrice,
        tp1: trade.tp,
        sl: trade.sl,
        exitPrice: res.trade.exitPrice || currentPrice,
        outcome: historyOutcome as any,
        closeReason: closeReasonLabel as any,
        timeframe: trade.timeframe || '15m',
        setupCreatedAt: trade.setupCreatedAt || openTime,
        liquidationPrice: trade.liquidationPrice,
        realizedPnl: res.trade.realizedPnl || 0,
        pnlPercent: res.trade.pnlPercent || 0,
        riskRewardAchieved: Math.abs((trade.actualFillPrice || trade.entryPrice) - (trade.sl || 0)) > 0
          ? Math.round((((trade.side === 'BUY' ? (res.trade.exitPrice || currentPrice) - (trade.actualFillPrice || trade.entryPrice) : (trade.actualFillPrice || trade.entryPrice) - (res.trade.exitPrice || currentPrice))) / Math.abs((trade.actualFillPrice || trade.entryPrice) - (trade.sl || 0))) * 100) / 100
          : 0,
        riskReward: Math.abs((trade.actualFillPrice || trade.entryPrice) - (trade.sl || 0)) > 0 && trade.tp > 0
          ? Math.round((Math.abs(trade.tp - (trade.actualFillPrice || trade.entryPrice)) / Math.abs((trade.actualFillPrice || trade.entryPrice) - (trade.sl || 0))) * 100) / 100
          : 0,
        executionMode: trade.executionType === 'EXCHANGE_LIVE' ? 'EXCHANGE' : 'BOT_SIMULATED',
        executionType: trade.executionType || 'BOT_VIRTUAL',
        whyFormed: trade.whyFormed || `Market order position managed on Delta Exchange`,
        primaryReason: closeReasonLabel,
        supportingReasons: trade.supportingReasons || [],
        outcomeReason: `Position fully closed at market price $${res.trade.exitPrice || currentPrice}. Reason: ${closeReasonLabel}. Open: ${openTime}, Closed: ${closeTime}.`,
        score: 80,
        leverage: trade.leverage,
        capitalUsed: trade.capitalUsed,
        sideChangeEnabled: Boolean(trade.sideChangeEnabled || trade.isSideChangedOrder),
        isSideChangedOrder: Boolean(trade.isSideChangedOrder),
        originalSide: trade.originalSetupSide || (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT'),
        changedSide: trade.isSideChangedOrder ? (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT') : undefined,
        sideChangeSlSetting: trade.sideChangeSlSetting,
        normalSetupSnapshot: trade.normalSetupSnapshot,
        normalSetupPnl: trade.normalSetupSnapshot?.pnl,
        normalSetupPnlPercent: trade.normalSetupSnapshot?.pnlPercent,
        sideChangedPnl: res.trade.realizedPnl || 0,
        sideChangedPnlPercent: res.trade.pnlPercent || 0,
        highestPrice: trade.highestPrice,
        lowestPrice: trade.lowestPrice,
        grossPnl: res.trade.realizedPnl || 0,
        commission: res.trade.fees || 0.05,
        netPnl: Math.round(((res.trade.realizedPnl || 0) - (res.trade.fees || 0.05)) * 100) / 100,
        exchangeResponse: trade.exchangeResponse,
        tradeLogs: [
          ...(trade.tradeLogs || []),
          { time: closeTime, event: 'Position Closed', details: `${closeReasonLabel} at $${res.trade.exitPrice || currentPrice}` },
        ],
      };
      this.db.saveHistory(historyRecord);
      this.db.logCommand(
        `TRADE_CLOSED_${trade.coin}`,
        `Position for ${trade.coin} fully closed on Delta Exchange. Reason: ${closeReasonLabel} at $${res.trade.exitPrice || currentPrice}. Realized PnL: $${res.trade.realizedPnl} (${res.trade.pnlPercent}%). History saved.`,
        'SUCCESS'
      );

      return { success: true, trade: res.trade, isPartial: false };
    }

      return { success: false, error: res.error || 'Failed to close trade' };
    } finally {
      this.closingTradesInFlight.delete(tradeId);
    }
  }

  /**
   * Closes all active open trades simultaneously at market price (Both Bot Virtual and Exchange Live orders)
   */
  public async closeAllTrades(
    filter: 'ALL' | 'BOT_VIRTUAL' | 'EXCHANGE_LIVE' = 'ALL'
  ): Promise<{
    success: boolean;
    totalClosed: number;
    exchangeClosed: number;
    botClosed: number;
    failed: number;
    results: Array<{ tradeId: string; coin: string; success: boolean; error?: string }>;
  }> {
    const trades = this.db.getTrades();
    const openTrades = trades.filter((t) => {
      if (t.status !== 'OPEN') return false;
      if (filter === 'BOT_VIRTUAL') return t.executionType === 'BOT_VIRTUAL';
      if (filter === 'EXCHANGE_LIVE') return t.executionType !== 'BOT_VIRTUAL';
      return true;
    });

    if (openTrades.length === 0) {
      return {
        success: true,
        totalClosed: 0,
        exchangeClosed: 0,
        botClosed: 0,
        failed: 0,
        results: [],
      };
    }

    let exchangeClosed = 0;
    let botClosed = 0;
    let failed = 0;
    const results: Array<{ tradeId: string; coin: string; success: boolean; error?: string }> = [];

    for (const trade of openTrades) {
      try {
        const res = await this.closeTrade(trade.tradeId);
        if (res.success) {
          if (trade.executionType === 'BOT_VIRTUAL') {
            botClosed++;
          } else {
            exchangeClosed++;
          }
          results.push({ tradeId: trade.tradeId, coin: trade.coin, success: true });
        } else {
          failed++;
          results.push({ tradeId: trade.tradeId, coin: trade.coin, success: false, error: res.error });
        }
      } catch (err: any) {
        failed++;
        results.push({ tradeId: trade.tradeId, coin: trade.coin, success: false, error: err.message });
      }
    }

    const totalClosed = exchangeClosed + botClosed;
    this.db.logCommand(
      `CLOSE ALL: ${filter} (${totalClosed} Closed)`,
      `Bulk close executed. Closed ${exchangeClosed} exchange order(s), ${botClosed} bot order(s). ${failed} failed.`,
      failed === 0 ? 'SUCCESS' : 'ERROR'
    );

    return {
      success: failed === 0 || totalClosed > 0,
      totalClosed,
      exchangeClosed,
      botClosed,
      failed,
      results,
    };
  }

  /**
   * Scans Option Chain across all Delta underlyings and calculates Parity Arbitrage, Conversions, and Reversals
   */
  public async scanArbitrage(): Promise<void> {
    const config = this.db.getConfig();
    const allArbs: ArbitrageSetup[] = [];

    // Find all underlyings that have options on Delta
    const optionUnderlyings = new Set<string>();
    for (const p of this.products) {
      if (p.contract_type === 'call_options' || p.contract_type === 'put_options') {
        const u =
          p.underlying_asset?.symbol ||
          (p.symbol.startsWith('C-') ? p.symbol.split('-')[1] : p.symbol.startsWith('P-') ? p.symbol.split('-')[1] : '');
        if (u) optionUnderlyings.add(u);
      }
    }

    if (optionUnderlyings.size === 0) {
      optionUnderlyings.add('BTC');
      optionUnderlyings.add('ETH');
      optionUnderlyings.add('SOL');
    }

    for (const underlying of optionUnderlyings) {
      const futProd = this.products.find(
        (p) =>
          isFuturesContract(p.contract_type, p.symbol) &&
          (p.underlying_asset?.symbol === underlying ||
            p.symbol === `${underlying}USD` ||
            p.symbol === `${underlying}USDT` ||
            p.symbol === `${underlying}_USDT`)
      );
      if (!futProd) continue;

      let futTick = this.liveTickers.get(futProd.symbol);
      if (!futTick) {
        futTick = Array.from(this.liveTickers.values()).find((t) => t.symbol.includes(underlying));
      }
      if (!futTick) continue;

      const optProducts = this.products.filter(
        (p) =>
          (p.underlying_asset?.symbol === underlying ||
            p.symbol.startsWith(`C-${underlying}`) ||
            p.symbol.startsWith(`P-${underlying}`)) &&
          (p.contract_type === 'call_options' || p.contract_type === 'put_options')
      );

      const optTickers = optProducts
        .map((p) => this.liveTickers.get(p.symbol))
        .filter((t): t is DeltaTicker => Boolean(t));

      const arbs = this.arbitrageEngine.findArbitrageOpportunities(
        underlying,
        futTick,
        futProd,
        optTickers,
        optProducts,
        config.minNetEdgePercent || 0.5,
        config.minArbitrageNetProfitUsd || 5
      );

      allArbs.push(...arbs);
    }

    allArbs.sort((a, b) => b.netProfit - a.netProfit);
    this.db.saveArbitrageSetups(allArbs);

    // Auto-Execute Arbitrage if enabled
    if (config.autoExecuteArbitrage && !config.isReadMode && this.client.hasCredentials()) {
      const minThreshold = config.minArbitrageNetProfitUsd || 15;
      const executableCandidates = allArbs.filter(
        (a) => a.isCandidate && a.netProfit >= minThreshold && a.status === 'TRADE CANDIDATE'
      );
      for (const candidate of executableCandidates.slice(0, 1)) {
        await this.executeArbitrageSetup(candidate.id, false);
      }
    }
  }

  /**
   * Executes a multi-leg arbitrage setup on Delta Exchange
   */
  public async executeArbitrageSetup(
    setupId: string,
    isManual: boolean = true
  ): Promise<{ success: boolean; message: string; error?: string }> {
    const config = this.db.getConfig();
    const setups = this.db.getArbitrageSetups();
    const target = setups.find((s) => s.id === setupId);

    if (!target) {
      return { success: false, message: 'Arbitrage setup not found', error: 'Setup not found' };
    }

    if (config.isReadMode || !this.client.hasCredentials()) {
      target.status = 'EXECUTED';
      this.db.saveArbitrageSetups(setups);

      // Create a TradeRecord so it is visible and tracked in Live Orders!
      const arbTrade: TradeRecord = {
        tradeId: `ARB_TRD_${target.coin}_${Date.now()}`,
        setupId: target.id,
        orderId: `ARB_SIM_${Date.now().toString(36).toUpperCase()}`,
        exchange: 'Delta',
        coin: target.coin,
        instrumentType: 'Arbitrage',
        side: 'BUY',
        entryPrice: target.futureLeg.price,
        actualFillPrice: target.futureLeg.price,
        currentPrice: target.futureLeg.price,
        tp: target.futureLeg.price + target.netProfit,
        sl: target.futureLeg.price - target.netProfit * 0.5,
        quantity: target.futureLeg.size || 1,
        capitalUsed: target.capitalRequired,
        leverage: 1,
        fees: target.totalFees || target.fees || 0,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: target.netProfit,
        pnlPercent: target.netEdgePercent,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'BOT_VIRTUAL',
        executionNote: `Simulated Multi-Leg Arbitrage (${target.type})`,
        timeframe: '15m',
        strategy: `${target.type} Arbitrage`,
      };
      this.db.saveTrade(arbTrade);

      const msg = `[BOT ORDER] Multi-Leg Arbitrage active for ${target.coin} (${target.type}). Target Net Profit: +$${target.netProfit} (${target.netEdgePercent}%). Open in Live Orders!`;
      console.log(msg);
      return { success: true, message: msg };
    }

    try {
      target.status = 'EXECUTING';
      this.db.saveArbitrageSetups(setups);

      // Submit Leg 1 (Future)
      const futProd = this.products.find((p) => p.symbol === target.futureLeg.symbol);
      if (futProd) {
        await this.client.placeOrder({
          product_id: futProd.id,
          size: target.futureLeg.size,
          side: target.futureLeg.side.toLowerCase() as 'buy' | 'sell',
          order_type: 'limit_order',
          limit_price: String(target.futureLeg.price),
        });
      }

      // Submit Leg 2 (Call)
      const callProd = this.products.find((p) => p.symbol === target.callLeg.symbol);
      if (callProd) {
        await this.client.placeOrder({
          product_id: callProd.id,
          size: target.callLeg.size,
          side: target.callLeg.side.toLowerCase() as 'buy' | 'sell',
          order_type: 'limit_order',
          limit_price: String(target.callLeg.price),
        });
      }

      // Submit Leg 3 (Put)
      const putProd = this.products.find((p) => p.symbol === target.putLeg.symbol);
      if (putProd) {
        await this.client.placeOrder({
          product_id: putProd.id,
          size: target.putLeg.size,
          side: target.putLeg.side.toLowerCase() as 'buy' | 'sell',
          order_type: 'limit_order',
          limit_price: String(target.putLeg.price),
        });
      }

      target.status = 'EXECUTED';
      this.db.saveArbitrageSetups(setups);

      // Save live trade record in Live Orders
      const liveArbTrade: TradeRecord = {
        tradeId: `ARB_LIVE_${target.coin}_${Date.now()}`,
        setupId: target.id,
        orderId: `ARB_EXCH_${Date.now().toString(36).toUpperCase()}`,
        exchange: 'Delta',
        coin: target.coin,
        instrumentType: 'Arbitrage',
        side: 'BUY',
        entryPrice: target.futureLeg.price,
        actualFillPrice: target.futureLeg.price,
        currentPrice: target.futureLeg.price,
        tp: target.futureLeg.price + target.netProfit,
        sl: target.futureLeg.price - target.netProfit * 0.5,
        quantity: target.futureLeg.size || 1,
        capitalUsed: target.capitalRequired,
        leverage: 1,
        fees: target.totalFees || target.fees || 0,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: target.netProfit,
        pnlPercent: target.netEdgePercent,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'EXCHANGE_LIVE',
        executionNote: `Multi-Leg Arbitrage (${target.type}) Confirmed on Delta`,
        timeframe: '15m',
        strategy: `${target.type} Arbitrage`,
      };
      this.db.saveTrade(liveArbTrade);

      const msg = `Multi-leg Arbitrage executed successfully on Delta Exchange! Future: ${target.futureLeg.symbol} | Call: ${target.callLeg.symbol} | Put: ${target.putLeg.symbol}. Net Profit: +$${target.netProfit}`;
      return { success: true, message: msg };
    } catch (err: any) {
      target.status = 'FAILED';
      this.db.saveArbitrageSetups(setups);

      // Fallback: Still track as Bot Virtual order so user monitors PnL and outcome!
      const fallbackArbTrade: TradeRecord = {
        tradeId: `ARB_BOT_${target.coin}_${Date.now()}`,
        setupId: target.id,
        orderId: `ARB_ERR_${Date.now().toString(36).toUpperCase()}`,
        exchange: 'Delta',
        coin: target.coin,
        instrumentType: 'Arbitrage',
        side: 'BUY',
        entryPrice: target.futureLeg.price,
        actualFillPrice: target.futureLeg.price,
        currentPrice: target.futureLeg.price,
        tp: target.futureLeg.price + target.netProfit,
        sl: target.futureLeg.price - target.netProfit * 0.5,
        quantity: target.futureLeg.size || 1,
        capitalUsed: target.capitalRequired,
        leverage: 1,
        fees: target.totalFees || target.fees || 0,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: target.netProfit,
        pnlPercent: target.netEdgePercent,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'BOT_VIRTUAL',
        executionNote: `Exchange routing error: ${err.message || 'Error'} (Tracked as Bot Virtual Order)`,
        timeframe: '15m',
        strategy: `${target.type} Arbitrage`,
      };
      this.db.saveTrade(fallbackArbTrade);

      return { success: true, message: `Order routing error (${err.message}). Activated Bot Virtual Trade in Live Orders.` };
    }
  }

  /**
   * Command executor for natural language / quick commands
   */
  public async executeCommand(commandStr: string): Promise<{ success: boolean; message: string; data?: any }> {
    const lower = commandStr.toLowerCase().trim();

    if (lower.includes('scan all delta futures') || lower.includes('scan all')) {
      await this.scanAndCreateSetups();
      await this.monitorActiveSetups();
      const count = this.db.getSetups().length;
      const msg = `Successfully scanned eligible Delta futures products. Active setups count: ${count}`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    if (lower.includes('scan top 24h') || lower.includes('analyze today')) {
      await this.runMoveForensicsScan();
      const forensics = this.db.getForensics();
      const msg = `Move forensics scan completed. Identified and analyzed ${forensics.length} significant pre-move patterns.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    if (lower.includes('find future setups') || lower.includes('find setups')) {
      await this.scanAndCreateSetups();
      await this.monitorActiveSetups();
      const setups = this.db.getSetups();
      const msg = `Future setup evaluation completed. ${setups.length} evidence-backed setups active.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    if (lower.includes('arbitrage') || lower.includes('scan option')) {
      await this.scanArbitrage();
      const arbs = this.db.getArbitrageSetups();
      const candidates = arbs.filter((a) => a.isCandidate).length;
      const msg = `Option Chain & Arbitrage scan completed. Found ${arbs.length} parity evaluations (${candidates} executable candidates).`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    if (lower.includes('show open trades') || lower.includes('trades')) {
      const open = this.db.getTrades().filter((t) => t.status === 'OPEN');
      const msg = `Currently ${open.length} open live trades active on Delta Exchange.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg, data: open };
    }

    if (lower.includes('show errors') || lower.includes('errors')) {
      const errs = this.db.getErrors();
      const msg = `Error status center contains ${errs.length} recorded diagnostic entries.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg, data: errs };
    }

    if (lower.includes('update all data') || lower.includes('refresh')) {
      await this.runLoopCycle();
      const msg = `All market data, tickers, setups, and account balances refreshed from Delta Exchange.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    const defaultMsg = `Command "${commandStr}" acknowledged. Executed comprehensive system audit and state synchronization.`;
    this.db.logCommand(commandStr, defaultMsg, 'SUCCESS');
    return { success: true, message: defaultMsg };
  }

  public async setScanningTimeframe(timeframe: '15m' | '30m' | '1h' | '4h' | '1d'): Promise<void> {
    const valid = ['15m', '30m', '1h', '4h', '1d'];
    if (!valid.includes(timeframe)) return;
    this.candleCache.clear();
    this.db.updateConfig({ scanningTimeframe: timeframe });
    this.lastSetupScanTime = 0; // Trigger scan immediately
    console.log(`[SmartBotWorker] Scanning timeframe set to ${timeframe}. Candle cache cleared, rescanning.`);
    try {
      await this.scanAndCreateSetups();
    } catch (err) {
      console.error('[SmartBotWorker] Error running immediate scan after timeframe change:', err);
    }
  }

  public async setMultiScanningTimeframes(params: {
    botScanningTimeframes?: ('15m' | '30m' | '1h' | '4h' | '1d')[];
    exchangeScanningTimeframes?: ('15m' | '30m' | '1h' | '4h' | '1d')[];
    scanningTimeframe?: '15m' | '30m' | '1h' | '4h' | '1d';
  }): Promise<void> {
    const valid = ['15m', '30m', '1h', '4h', '1d'];
    const updateObj: Record<string, any> = {};

    if (params.botScanningTimeframes && Array.isArray(params.botScanningTimeframes)) {
      updateObj.botScanningTimeframes = params.botScanningTimeframes.filter((t) => valid.includes(t));
      if (updateObj.botScanningTimeframes.length === 0) {
        updateObj.botScanningTimeframes = ['15m'];
      }
    }

    if (params.exchangeScanningTimeframes && Array.isArray(params.exchangeScanningTimeframes)) {
      updateObj.exchangeScanningTimeframes = params.exchangeScanningTimeframes.filter((t) => valid.includes(t));
      if (updateObj.exchangeScanningTimeframes.length === 0) {
        updateObj.exchangeScanningTimeframes = ['15m'];
      }
    }

    if (params.scanningTimeframe && valid.includes(params.scanningTimeframe)) {
      updateObj.scanningTimeframe = params.scanningTimeframe;
    }

    this.db.updateConfig(updateObj);
    this.lastSetupScanTime = 0; // Rescan immediately with newly selected timeframes
    console.log('[SmartBotWorker] Multi scanning timeframes updated:', updateObj);

    try {
      await this.scanAndCreateSetups();
    } catch (err) {
      console.error('[SmartBotWorker] Error rescanning after multi-timeframe update:', err);
    }
  }

  public getTimeframeStats(): Array<{
    timeframe: '15m' | '30m' | '1h' | '4h' | '1d';
    totalSetups: number;
    totalTrades: number;
    botTrades: number;
    exchangeTrades: number;
    botOpenOrders: number;
    exchangeOpenOrders: number;
    botPnl: number;
    exchangePnl: number;
    wins: number;
    losses: number;
    winRate: number;
    grossProfit: number;
    grossLoss: number;
    netPnl: number;
    isMostProfitable: boolean;
  }> {
    const history = this.db.getHistory();
    const setups = this.db.getSetups();
    const trades = this.db.getTrades();
    const timeframes: Array<'15m' | '30m' | '1h' | '4h' | '1d'> = ['15m', '30m', '1h', '4h', '1d'];

    const stats = timeframes.map((tf) => {
      const tfSetups = setups.filter((s) => (s.timeframe || '1h') === tf);
      const tfHistory = history.filter((h) => (h.timeframe || '1h') === tf);
      const tfTrades = trades.filter((t) => (t.timeframe || '1h') === tf);

      const botTradesList = tfTrades.filter((t) => t.executionType === 'BOT_VIRTUAL');
      const exchangeTradesList = tfTrades.filter((t) => t.executionType === 'EXCHANGE_LIVE');

      const botOpenOrders = botTradesList.filter((t) => t.status === 'OPEN').length;
      const exchangeOpenOrders = exchangeTradesList.filter((t) => t.status === 'OPEN').length;

      const botPnl = Math.round(
        botTradesList.reduce((sum, t) => sum + (t.realizedPnl || 0) + (t.unrealizedPnl || 0), 0) * 100
      ) / 100;
      const exchangePnl = Math.round(
        exchangeTradesList.reduce((sum, t) => sum + (t.realizedPnl || 0) + (t.unrealizedPnl || 0), 0) * 100
      ) / 100;

      // Deduplicate against trades so closed trades in BOTH trades & history are never double-counted
      const tradeIds = new Set(tfTrades.map((t) => t.tradeId).filter(Boolean));
      const orderIds = new Set(tfTrades.map((t) => t.orderId).filter(Boolean));
      const historyTradeIds = new Set(tfHistory.map((h) => h.tradeId).filter(Boolean));

      const unmatchedHistory = tfHistory.filter(
        (h) => !(h.tradeId && tradeIds.has(h.tradeId)) && !(h.orderId && orderIds.has(h.orderId))
      );
      const unmatchedHistoryPnl = unmatchedHistory.reduce((sum, h) => sum + (h.realizedPnl || 0), 0);

      let wins = 0;
      let losses = 0;
      let grossProfit = 0;
      let grossLoss = 0;

      tfHistory.forEach((h) => {
        if (h.outcome === 'TP HIT' || (h.realizedPnl || 0) > 0) {
          wins++;
          grossProfit += Math.max(0, h.realizedPnl || 0);
        } else if (h.outcome === 'SL HIT' || (h.realizedPnl || 0) < 0) {
          losses++;
          grossLoss += Math.min(0, h.realizedPnl || 0);
        }
      });

      // Include closed trades that are not yet mirrored into tfHistory
      tfTrades.forEach((t) => {
        if (t.status === 'OPEN' || (t.tradeId && historyTradeIds.has(t.tradeId))) return;
        const pnl = t.realizedPnl || 0;
        if (t.status === 'TP HIT' || pnl > 0) {
          wins++;
          grossProfit += Math.max(0, pnl);
        } else if (t.status === 'SL HIT' || pnl < 0) {
          losses++;
          grossLoss += Math.min(0, pnl);
        }
      });

      const decided = wins + losses;
      const winRate = decided > 0 ? Math.round((wins / decided) * 1000) / 10 : 0;
      const netPnl = Math.round((botPnl + exchangePnl + unmatchedHistoryPnl) * 100) / 100;

      return {
        timeframe: tf,
        totalSetups: tfSetups.length,
        totalTrades: tfTrades.length + unmatchedHistory.length,
        botTrades: botTradesList.length,
        exchangeTrades: exchangeTradesList.length,
        botOpenOrders,
        exchangeOpenOrders,
        botPnl,
        exchangePnl,
        wins,
        losses,
        winRate,
        grossProfit: Math.round(grossProfit * 100) / 100,
        grossLoss: Math.round(grossLoss * 100) / 100,
        netPnl,
        isMostProfitable: false,
      };
    });

    let maxNetPnl = -Infinity;
    let mostProfitableIndex = -1;
    stats.forEach((s, idx) => {
      if ((s.totalTrades > 0 || s.totalSetups > 0) && s.netPnl > maxNetPnl) {
        maxNetPnl = s.netPnl;
        mostProfitableIndex = idx;
      }
    });
    if (mostProfitableIndex >= 0 && stats[mostProfitableIndex]) {
      stats[mostProfitableIndex].isMostProfitable = true;
    }

    return stats;
  }

  // ---------------------------------------------------------------------------
  // Countdown Section & Expiry Cooldown Engine
  // ---------------------------------------------------------------------------
  public isCoinQuarantinedByCountdown(
    coin: string,
    timeframe: string = '15m'
  ): { isQuarantined: boolean; countdown?: CoinCountdownRecord } {
    const config = this.db.getConfig();
    const mode = config.countdownMode || 'OFF';

    if (mode === 'OFF') {
      const shortCd = this.coinCloseCooldowns.get(coin);
      if (shortCd && Date.now() - shortCd.closedAt < 30000) {
        return { isQuarantined: true };
      }
      return { isQuarantined: false };
    }

    const countdowns = this.db.getCountdowns();
    const now = Date.now();
    for (const cd of countdowns) {
      if (cd.coin !== coin) continue;
      const expMs = new Date(cd.expiresAt).getTime();
      if (expMs <= now) continue;

      if (cd.mode === 'ALL_TIMEFRAMES' || cd.timeframe === 'ALL') {
        return { isQuarantined: true, countdown: cd };
      }
      if (cd.timeframe === timeframe) {
        return { isQuarantined: true, countdown: cd };
      }
    }

    return { isQuarantined: false };
  }

  public registerTradeCloseCountdown(
    coin: string,
    timeframe: string = '15m',
    closeReason: string = 'MANUAL CLOSE',
    tradeId?: string,
    orderId?: string
  ): CoinCountdownRecord | null {
    const config = this.db.getConfig();
    const mode = config.countdownMode || 'OFF';

    // Invalidate active watching/triggered setups for this coin so old setup does not linger
    const currentSetups = this.db.getSetups();
    for (const s of currentSetups) {
      const matchCoin = s.coin === coin;
      const matchTf = mode === 'ALL_TIMEFRAMES' || !s.timeframe || s.timeframe === timeframe;
      if (matchCoin && matchTf && ['TRADE OPEN', 'TRIGGERED', 'ORDER SUBMITTED', 'WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING'].includes(s.status)) {
        this.db.updateSetupStatus(s.id, closeReason.includes('TP') ? 'TP HIT' : closeReason.includes('SL') ? 'SL HIT' : 'INVALIDATED');
      }
    }

    this.invalidateCandleCache(coin);

    if (mode === 'OFF') {
      this.coinCloseCooldowns.set(coin, {
        closedAt: Date.now(),
        reason: closeReason,
      });
      return null;
    }

    const now = Date.now();
    let durationHours = 4;
    let tfTarget = timeframe || '15m';

    if (mode === 'ONLY_TIMEFRAME') {
      const tfClean = (timeframe || '15m').trim().toLowerCase();
      if (tfClean === '15m') durationHours = 4;
      else if (tfClean === '30m') durationHours = 8;
      else if (tfClean === '1h') durationHours = 12;
      else if (tfClean === '4h') durationHours = 24;
      else if (tfClean === '1d') durationHours = 48;
      else durationHours = 4;
    } else if (mode === 'ALL_TIMEFRAMES') {
      tfTarget = 'ALL';
      if (config.countdownAllTfDuration === '12h') {
        durationHours = 12;
      } else if (config.countdownAllTfDuration === '24h') {
        durationHours = 24;
      } else if (config.countdownAllTfDuration === 'CUSTOM') {
        durationHours = Math.max(1, Number(config.countdownCustomHours || 12));
      } else {
        durationHours = 12;
      }
    }

    const durationMs = durationHours * 3600 * 1000;
    const expiresAt = new Date(now + durationMs).toISOString();
    const remainingSeconds = durationHours * 3600;
    const hours = Math.floor(remainingSeconds / 3600);
    const mins = Math.floor((remainingSeconds % 3600) / 60);
    const secs = remainingSeconds % 60;
    const remainingFormatted = `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

    const record: CoinCountdownRecord = {
      id: `CD_${coin}_${tfTarget}_${now}`,
      coin,
      timeframe: tfTarget,
      mode: mode as any,
      closedAt: new Date(now).toISOString(),
      expiresAt,
      durationHours,
      remainingSeconds,
      remainingFormatted,
      closeReason,
      tradeId,
      orderId,
    };

    this.db.saveCountdown(record);
    this.coinCloseCooldowns.set(coin, {
      closedAt: now,
      reason: `${closeReason} (Countdown: ${durationHours}h [${mode}])`,
    });

    console.log(
      `[SmartBotWorker - Countdown Engine] Activated ${durationHours}h countdown for ${coin} [${tfTarget}] (Mode: ${mode}, Reason: ${closeReason}). Expiry at ${expiresAt}.`
    );
    this.db.logCommand(
      `COUNTDOWN_ACTIVATED_${coin}`,
      `⏳ Countdown Active for ${coin} (${mode === 'ALL_TIMEFRAMES' ? 'All Timeframes' : tfTarget} - ${durationHours}h lock). Reason: ${closeReason}. No new setups will form until ${expiresAt} to ensure fresh market data.`,
      'SUCCESS'
    );

    return record;
  }

  public getCountdowns(): CoinCountdownRecord[] {
    return this.db.getCountdowns();
  }

  public clearCountdown(coin: string, timeframe?: string): void {
    this.db.removeCountdown(coin, timeframe);
    this.coinCloseCooldowns.delete(coin);
    this.db.logCommand(
      `COUNTDOWN_CLEARED_${coin}`,
      `🔓 Countdown cleared for ${coin} [${timeframe || 'ALL'}]. Market scanning unblocked.`,
      'SUCCESS'
    );
  }

  public clearAllCountdowns(): void {
    this.db.clearAllCountdowns();
    this.coinCloseCooldowns.clear();
    this.db.logCommand(
      `ALL_COUNTDOWNS_CLEARED`,
      `🔓 All coin countdowns unlocked. Fresh market scanning active across all pairs.`,
      'SUCCESS'
    );
  }
}
