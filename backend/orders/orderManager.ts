import type { DeltaExchangeClient } from '../exchange/deltaClient.js';
import type { FutureSetup, TradeRecord, BotErrorRecord, ExchangeConfig, DeltaProduct } from '../../src/types/index.js';

export function formatCleanPrice(price: number | string | undefined | null, tickSize?: string): string {
  if (price === undefined || price === null || price === '') return '';
  const num = typeof price === 'string' ? parseFloat(price) : price;
  if (!Number.isFinite(num) || num <= 0) return '';
  if (tickSize) {
    const tick = parseFloat(tickSize);
    if (!isNaN(tick) && tick > 0) {
      const decimals = Math.max(0, Math.min(8, (tickSize.split('.')[1] || '').length));
      const rounded = Math.round(num / tick) * tick;
      return rounded.toFixed(decimals);
    }
  }
  return parseFloat(num.toFixed(6)).toString();
}

export class OrderManager {
  private inFlightOrders = new Set<string>();

  private resolveProductId(trade: TradeRecord, products: DeltaProduct[] = []): number | undefined {
    if ((trade as any).productId) return (trade as any).productId;
    const cleanCoin = (trade.coin || '').replace(/[-_/]/g, '').toUpperCase();
    const match = products.find(
      (p) =>
        p.symbol === trade.coin ||
        p.symbol.replace(/[-_/]/g, '').toUpperCase() === cleanCoin ||
        p.underlying_asset?.symbol === cleanCoin
    );
    return match?.id;
  }

  /**
   * Executes a confirmed Limit Order (at signal candle close price) on Delta Exchange or Paper Mode.
   */
  public async executeLiveOrder(
    setup: FutureSetup,
    client: DeltaExchangeClient,
    config: ExchangeConfig,
    calculatedLeverage: number,
    quantity: number,
    capitalRequired: number,
    logError: (err: Omit<BotErrorRecord, 'errorId' | 'timestamp'>) => void,
    prod?: DeltaProduct,
    orderOverrides?: {
      overrideSide?: 'BUY' | 'SELL';
      overrideTp?: number;
      overrideSl?: number;
      isSideChangedOrder?: boolean;
      originalSetupSide?: string;
      sideChangeSlSetting?: string;
      normalSetupSnapshot?: TradeRecord['normalSetupSnapshot'];
      riskUsd?: number;
    }
  ): Promise<{ success: boolean; trade?: TradeRecord; error?: string }> {
    const lockKey = `${setup.id}_${setup.coin}`;
    if (this.inFlightOrders.has(lockKey)) {
      return { success: false, error: 'Duplicate order prevented by in-flight lock' };
    }

    this.inFlightOrders.add(lockKey);

    try {
      const finalSide = orderOverrides?.overrideSide
        ? (orderOverrides.overrideSide.toLowerCase() as 'buy' | 'sell')
        : setup.direction === 'BUY/LONG'
        ? 'buy'
        : 'sell';

      const finalTp = orderOverrides?.overrideTp !== undefined ? orderOverrides.overrideTp : setup.tp1;
      const finalSl = orderOverrides?.overrideSl !== undefined ? orderOverrides.overrideSl : setup.sl;
      const contractValue =
        setup.contractValue ||
        (prod?.contract_value ? parseFloat(String(prod.contract_value)) : 1) ||
        1;
      const tickSize = prod?.tick_size || setup.tickSize;
      const limitPriceNum = parseFloat(formatCleanPrice(setup.entryPrice, tickSize)) || setup.entryPrice;

      // Paper / Virtual Mode when credentials absent OR paperMode explicitly ON
      if (config.paperMode || !client.hasCredentials()) {
        const fillPrice = limitPriceNum;
        const notional = fillPrice * quantity * contractValue;
        const fees = Math.round(notional * 0.0005 * 100) / 100;
        const tradeId = `PAPER_${setup.coin}_${Date.now()}`;
        const newTrade: TradeRecord = {
          tradeId,
          setupId: setup.id,
          orderId: `PAPER_LMT_${Date.now()}`,
          exchange: 'Delta',
          coin: setup.coin,
          instrumentType: setup.instrumentType,
          side: finalSide.toUpperCase() as 'BUY' | 'SELL',
          entryPrice: limitPriceNum,
          actualFillPrice: fillPrice,
          currentPrice: setup.currentPrice || fillPrice,
          tp: finalTp,
          sl: finalSl,
          quantity,
          capitalUsed: capitalRequired,
          margin: capitalRequired,
          leverage: calculatedLeverage,
          fees,
          funding: 0,
          realizedPnl: 0,
          unrealizedPnl: 0,
          pnlPercent: 0,
          createdAt: new Date().toISOString(),
          status: 'OPEN',
          executionType: 'BOT_VIRTUAL',
          executionNote: config.paperMode
            ? 'Paper Mode Limit Order (Simulated Fill)'
            : 'Paper Limit Order (Delta API credentials not configured)',
          timeframe: setup.timeframe || config.scanningTimeframe || '1h',
          strategy: setup.strategy || (setup.strategyType === 'MEAN_REV_B' ? 'Strategy B: Mean Reversion' : 'Strategy A: Trend Following'),
          strategyType: setup.strategyType,
          chandelierStop: setup.chandelierStop,
          atrAtEntry: setup.atrAtSignal,
          ema50AtLastCheck: setup.ema50AtSignal,
          candlesHeld: 0,
          lastCandleTimeEvaluated: setup.signalCandleTime || Date.now(),
          contractValue,
          tickSize,
          timeStopCandles: config.timeStopCandles ?? 12,
          orderTypeDelta: 'limit_order',
          orderFillVerified: true,
          fallbackFromTimeframe: setup.fallbackFromTimeframe,
          riskUsd: orderOverrides?.riskUsd,
          partialProfitBooked: false,
          sideChangeEnabled: Boolean(orderOverrides?.isSideChangedOrder),
          isSideChangedOrder: Boolean(orderOverrides?.isSideChangedOrder),
          originalSetupSide: orderOverrides?.originalSetupSide || setup.direction,
          sideChangeSlSetting: orderOverrides?.sideChangeSlSetting,
          normalSetupSnapshot: orderOverrides?.normalSetupSnapshot,
          highestPrice: fillPrice,
          lowestPrice: fillPrice,
          whyFormed: setup.whyFormed,
          primaryReason: setup.primaryReason,
          supportingReasons: setup.supportingReasons,
          pcdReason: setup.pcdReason,
          marketBreadthAtEntry: setup.marketBreadthAtEntry,
          tradeLogs: [
            {
              time: new Date().toISOString(),
              event: 'Setup Verified',
              details: `${setup.strategy || 'Dual Strategy'} ${setup.direction} verified on ${setup.timeframe}`,
            },
            orderOverrides?.isSideChangedOrder
              ? {
                  time: new Date().toISOString(),
                  event: 'Side Change Active',
                  details: `Inverted side ${orderOverrides.originalSetupSide} -> ${finalSide.toUpperCase()} (SL Mode: ${orderOverrides.sideChangeSlSetting})`,
                }
              : {
                  time: new Date().toISOString(),
                  event: 'Limit Order Placed (Paper)',
                  details: `limit_order at $${limitPriceNum} x ${quantity} contracts (cv=${contractValue}, ${calculatedLeverage}x)`,
                },
          ],
        };
        return { success: true, trade: newTrade };
      }

      // 1. Resolve Delta product ID
      let targetProductId = setup.productId || prod?.id;
      if (!targetProductId) {
        const prodsRes = await client.getProducts();
        if ('products' in prodsRes && Array.isArray(prodsRes.products)) {
          const cleanTarget = (setup.coin || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
          const match = prodsRes.products.find((p) => {
            if (p.symbol === setup.coin) return true;
            const cleanSym = (p.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
            return cleanSym === cleanTarget;
          });
          if (match) {
            targetProductId = match.id;
            setup.productId = match.id;
          }
        }
      }

      if (!targetProductId) {
        return {
          success: false,
          error: `Missing Delta product ID for ${setup.coin}. Order blocked.`,
        };
      }

      // 2. Enforce leverage cap on Delta Exchange
      const levRes = await client.changeLeverage(targetProductId, calculatedLeverage).catch((e) => ({
        isError: true,
        httpStatus: 500,
        message: e?.message || 'Leverage call failed',
      }));
      if (levRes && 'isError' in levRes) {
        console.warn(`[OrderManager] Leverage adjustment notice for ${setup.coin} (${calculatedLeverage}x): ${levRes.message}`);
      }

      // 3. Submit LIMIT ORDER at Entry (Signal Candle Close Price)
      const cleanCoin = (setup.coin || 'ORD').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
      const uniqueSuffix = `${Date.now().toString(36)}_${Math.floor(Math.random() * 1000)}`;
      const safeClientOrderId = `B_${cleanCoin}_${uniqueSuffix}`.slice(0, 32);
      const contractSize = Math.max(1, Math.round(quantity));

      const cleanLimitPrice = formatCleanPrice(limitPriceNum, tickSize);
      const cleanSl = finalSl && Number(finalSl) > 0 ? formatCleanPrice(finalSl, tickSize) : undefined;
      const cleanTp = finalTp && Number(finalTp) > 0 ? formatCleanPrice(finalTp, tickSize) : undefined;

      const deltaRes = await client.placeOrder({
        product_id: targetProductId,
        size: contractSize,
        side: finalSide,
        order_type: 'limit_order',
        limit_price: cleanLimitPrice,
        client_order_id: safeClientOrderId,
      });

      if ('isError' in deltaRes) {
        logError({
          severity: 'CRITICAL',
          module: 'Order',
          subModule: 'executeLiveOrder',
          functionName: 'placeOrder',
          exchange: 'Delta',
          coin: setup.coin,
          setupId: setup.id,
          httpStatus: deltaRes.httpStatus,
          deltaErrorCode: deltaRes.deltaCode,
          errorMessage: deltaRes.message,
          systemMessage: `Limit order rejected for ${setup.coin} (${finalSide.toUpperCase()} ${contractSize} @ $${cleanLimitPrice})`,
          dataStatus: 'REJECTED',
          retryCount: 0,
          recoveryAction: 'Review margin balance, tick size, and Delta instrument rules.',
          finalStatus: 'OPEN',
        });
        return {
          success: false,
          error: `Delta rejected limit order: ${deltaRes.message} (HTTP ${deltaRes.httpStatus})`,
        };
      }

      const orderData = deltaRes.order || {};
      const orderId = String(orderData.id || orderData.order_id || `ORD_${Date.now()}`);
      const orderState = String(orderData.state || '').toLowerCase();
      const fillVerified = orderState === 'closed' || orderState === 'filled' || Number(orderData.unfilled_size) === 0;
      const fillPrice = parseFloat(orderData.average_fill_price || orderData.limit_price || String(limitPriceNum));

      // 4. Attach SL / TP Bracket Order on Delta Exchange
      if (cleanSl || cleanTp) {
        try {
          const bracketRes = await client.placeBracketOrder(targetProductId, cleanSl, cleanTp);
          if ('isError' in bracketRes && bracketRes.deltaCode !== 'bracket_order_exists') {
            const exitSide = finalSide === 'buy' ? 'sell' : 'buy';
            if (cleanSl) {
              await client.placeOrder({
                product_id: targetProductId,
                size: contractSize,
                side: exitSide,
                order_type: 'market_order',
                stop_order_type: 'stop_loss_order',
                stop_price: cleanSl,
                reduce_only: true,
                client_order_id: `SL_${cleanCoin}_${Date.now().toString(36)}`.slice(0, 32),
              } as any);
            }
            if (cleanTp) {
              await client.placeOrder({
                product_id: targetProductId,
                size: contractSize,
                side: exitSide,
                order_type: 'market_order',
                stop_order_type: 'take_profit_order',
                stop_price: cleanTp,
                reduce_only: true,
                client_order_id: `TP_${cleanCoin}_${Date.now().toString(36)}`.slice(0, 32),
              } as any);
            }
          }
        } catch (bracketErr) {
          console.warn('[OrderManager] Bracket TP/SL attachment warning:', bracketErr);
        }
      }

      const tradeId = `TRD_${setup.coin}_${Date.now()}`;
      const notional = fillPrice * contractSize * contractValue;
      const newTrade: TradeRecord = {
        tradeId,
        setupId: setup.id,
        orderId,
        exchange: 'Delta',
        coin: setup.coin,
        instrumentType: setup.instrumentType,
        side: finalSide.toUpperCase() as 'BUY' | 'SELL',
        entryPrice: limitPriceNum,
        actualFillPrice: fillPrice,
        currentPrice: setup.currentPrice || fillPrice,
        tp: finalTp,
        sl: finalSl,
        quantity: contractSize,
        capitalUsed: capitalRequired,
        margin: capitalRequired,
        leverage: calculatedLeverage,
        fees: Math.round(notional * 0.0005 * 100) / 100,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: 0,
        pnlPercent: 0,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'EXCHANGE_LIVE',
        timeframe: setup.timeframe || config.scanningTimeframe || '1h',
        strategy: setup.strategy || (setup.strategyType === 'MEAN_REV_B' ? 'Strategy B: Mean Reversion' : 'Strategy A: Trend Following'),
        strategyType: setup.strategyType,
        chandelierStop: setup.chandelierStop,
        atrAtEntry: setup.atrAtSignal,
        ema50AtLastCheck: setup.ema50AtSignal,
        candlesHeld: 0,
        lastCandleTimeEvaluated: setup.signalCandleTime || Date.now(),
        contractValue,
        tickSize,
        timeStopCandles: config.timeStopCandles ?? 12,
        orderTypeDelta: 'limit_order',
        orderFillVerified: fillVerified,
        fallbackFromTimeframe: setup.fallbackFromTimeframe,
        riskUsd: orderOverrides?.riskUsd,
        partialProfitBooked: false,
        sideChangeEnabled: Boolean(orderOverrides?.isSideChangedOrder),
        isSideChangedOrder: Boolean(orderOverrides?.isSideChangedOrder),
        originalSetupSide: orderOverrides?.originalSetupSide || setup.direction,
        sideChangeSlSetting: orderOverrides?.sideChangeSlSetting,
        normalSetupSnapshot: orderOverrides?.normalSetupSnapshot,
        highestPrice: fillPrice,
        lowestPrice: fillPrice,
        whyFormed: setup.whyFormed,
        primaryReason: setup.primaryReason,
        supportingReasons: setup.supportingReasons,
        pcdReason: setup.pcdReason,
        marketBreadthAtEntry: setup.marketBreadthAtEntry,
        exchangeResponse: orderData,
        tradeLogs: [
          {
            time: new Date().toISOString(),
            event: 'Setup Verified',
            details: `${setup.strategy} ${setup.direction} verified on ${setup.timeframe}`,
          },
          orderOverrides?.isSideChangedOrder
            ? {
                time: new Date().toISOString(),
                event: 'Side Change Active',
                details: `Inverted side ${orderOverrides.originalSetupSide} -> ${finalSide.toUpperCase()} (SL Mode: ${orderOverrides.sideChangeSlSetting})`,
              }
            : {
                time: new Date().toISOString(),
                event: 'Limit Order Submitted',
                details: `Delta limit_order ${orderId} @ $${cleanLimitPrice} (${contractSize} contracts, ${calculatedLeverage}x)`,
              },
          {
            time: new Date().toISOString(),
            event: 'SL/TP Attached',
            details: `SL: $${cleanSl || finalSl} | TP: ${cleanTp ? `$${cleanTp}` : 'Trailing Chandelier + EMA50'}`,
          },
        ],
      };
      (newTrade as any).productId = targetProductId;

      return { success: true, trade: newTrade };
    } catch (err: any) {
      logError({
        severity: 'CRITICAL',
        module: 'Order',
        subModule: 'executeLiveOrder',
        functionName: 'exception',
        exchange: 'Delta',
        coin: setup.coin,
        setupId: setup.id,
        errorMessage: err.message || 'Order execution exception',
        systemMessage: 'Unexpected exception while submitting limit order',
        dataStatus: 'FAILED',
        retryCount: 0,
        recoveryAction: 'Reconcile open orders with Delta Exchange positions',
        finalStatus: 'OPEN',
      });
      return { success: false, error: err.message || 'Order execution error' };
    } finally {
      this.inFlightOrders.delete(lockKey);
    }
  }

  /**
   * Monitors OPEN trade lifecycle with contract_value PnL accuracy,
   * safe TP > 0 guard (Strategy A trailing has tp = 0), SL checks, and partial profit booking.
   */
  public async monitorTradeLifecycle(
    trade: TradeRecord,
    currentPrice: number,
    _client: DeltaExchangeClient,
    _logError: (err: Omit<BotErrorRecord, 'errorId' | 'timestamp'>) => void,
    config?: any
  ): Promise<{
    trade: TradeRecord;
    actionTaken?: 'TP_HIT' | 'SL_HIT' | 'PARTIAL_PROFIT_BOOKED' | 'SL_TRAILED';
  }> {
    if (trade.status !== 'OPEN' || !Number.isFinite(currentPrice) || currentPrice <= 0) {
      return { trade };
    }

    const updated = { ...trade, currentPrice };
    const isLong = trade.side === 'BUY';
    const entry = trade.actualFillPrice || trade.entryPrice;
    const cv = trade.contractValue || 1;

    const priceDiff = isLong ? currentPrice - entry : entry - currentPrice;
    const unrealizedPnl = priceDiff * trade.quantity * cv;
    const pnlPercent = entry > 0 ? (priceDiff / entry) * 100 * (trade.leverage || 1) : 0;

    updated.unrealizedPnl = Math.round(unrealizedPnl * 100) / 100;
    updated.pnlPercent = Math.round(pnlPercent * 100) / 100;
    if (!updated.margin && trade.capitalUsed) {
      updated.margin = trade.capitalUsed;
    }

    if (!updated.highestPrice || currentPrice > updated.highestPrice) updated.highestPrice = currentPrice;
    if (!updated.lowestPrice || currentPrice < updated.lowestPrice) updated.lowestPrice = currentPrice;

    // 1. Check Take Profit Hit ONLY if trade.tp > 0
    const hasFixedTp = Number.isFinite(trade.tp) && trade.tp > 0;
    const tpHit = hasFixedTp && (isLong ? currentPrice >= trade.tp : currentPrice <= trade.tp);
    if (tpHit) {
      updated.status = 'TP HIT';
      updated.closeReason = 'TP HIT';
      updated.closedAt = new Date().toISOString();
      updated.tpHitAt = updated.closedAt;
      updated.exitPrice = currentPrice;
      updated.realizedPnl = Math.round(((updated.realizedPnl || 0) + updated.unrealizedPnl) * 100) / 100;
      updated.unrealizedPnl = 0;
      return { trade: updated, actionTaken: 'TP_HIT' };
    }

    // 2. Check Stop Loss Hit
    const hasSl = Number.isFinite(trade.sl) && trade.sl > 0;
    const slHit = hasSl && (isLong ? currentPrice <= trade.sl : currentPrice >= trade.sl);
    if (slHit) {
      updated.status = 'SL HIT';
      updated.closeReason = 'SL HIT';
      updated.closedAt = new Date().toISOString();
      updated.slHitAt = updated.closedAt;
      updated.exitPrice = currentPrice;
      updated.realizedPnl = Math.round(((updated.realizedPnl || 0) + updated.unrealizedPnl) * 100) / 100;
      updated.unrealizedPnl = 0;
      return { trade: updated, actionTaken: 'SL_HIT' };
    }

    // 3. Partial Profit Booking at Configurable TP Progress (only when fixed TP exists)
    const tpProgressEnabled = config?.tpProgressEnabled !== false;
    const triggerRatio = ((config?.tpProgressTriggerPercent ?? 50) || 50) / 100;
    const bookRatio = ((config?.tpProgressBookPercent ?? 30) || 30) / 100;
    const bufferRatio = ((config?.tpProgressSlBufferPercent ?? 3) || 3) / 100;

    if (hasFixedTp && tpProgressEnabled && !trade.partialProfitBooked && trade.quantity >= 2) {
      const tpDistance = Math.abs(trade.tp - entry);
      const currentProgressDistance = Math.abs(currentPrice - entry);
      const isFavorableMove = isLong ? currentPrice > entry : currentPrice < entry;

      if (isFavorableMove && tpDistance > 0 && currentProgressDistance / tpDistance >= triggerRatio) {
        const closedQty = Math.floor(trade.quantity * bookRatio);
        const remainingQty = trade.quantity - closedQty;
        if (closedQty >= 1 && remainingQty >= 1) {
          const partialRealized = Math.round(priceDiff * closedQty * cv * 100) / 100;

          updated.realizedPnl = Math.round(((updated.realizedPnl || 0) + partialRealized) * 100) / 100;
          updated.quantity = remainingQty;
          updated.partialProfitBooked = true;
          updated.partialProfitBookedAt = new Date().toISOString();
          updated.partialProfitBookedPrice = currentPrice;
          updated.partialProfitBookedPnl = partialRealized;

          const buffer = entry * bufferRatio;
          const newSl = isLong ? entry + buffer : entry - buffer;
          updated.sl = Math.round(newSl * 10000) / 10000;
          return { trade: updated, actionTaken: 'PARTIAL_PROFIT_BOOKED' };
        }
      }
    }

    return { trade: updated };
  }

  public async updateTakeProfit(
    trade: TradeRecord,
    newTp: number,
    client: DeltaExchangeClient,
    products: DeltaProduct[] = []
  ): Promise<{ success: boolean; error?: string }> {
    if (trade.executionType !== 'BOT_VIRTUAL' && client.hasCredentials()) {
      const productId = this.resolveProductId(trade, products);
      if (!productId) {
        return { success: false, error: `Cannot update TP on Delta: missing productId for ${trade.coin}` };
      }
      const tickSize = trade.tickSize || products.find((p) => p.id === productId)?.tick_size;
      const cleanTp = formatCleanPrice(newTp, tickSize);
      const cleanSl = trade.sl > 0 ? formatCleanPrice(trade.sl, tickSize) : undefined;
      const res = await client.placeBracketOrder(productId, cleanSl, cleanTp);
      if ('isError' in res) {
        return { success: false, error: `TP UPDATE FAILED: ${res.message} (HTTP ${res.httpStatus})` };
      }
    }
    return { success: true };
  }

  public async updateStopLoss(
    trade: TradeRecord,
    newSl: number,
    client: DeltaExchangeClient,
    products: DeltaProduct[] = []
  ): Promise<{ success: boolean; error?: string }> {
    if (trade.executionType !== 'BOT_VIRTUAL' && client.hasCredentials()) {
      const productId = this.resolveProductId(trade, products);
      if (!productId) {
        return { success: false, error: `Cannot update SL on Delta: missing productId for ${trade.coin}` };
      }
      const tickSize = trade.tickSize || products.find((p) => p.id === productId)?.tick_size;
      const cleanSl = formatCleanPrice(newSl, tickSize);
      const cleanTp = trade.tp > 0 ? formatCleanPrice(trade.tp, tickSize) : undefined;
      const res = await client.placeBracketOrder(productId, cleanSl, cleanTp);
      if ('isError' in res) {
        return { success: false, error: `SL UPDATE FAILED: ${res.message} (HTTP ${res.httpStatus})` };
      }
    }
    return { success: true };
  }

  public async closeTradeMarket(
    trade: TradeRecord,
    currentPrice: number,
    client: DeltaExchangeClient,
    products: DeltaProduct[] = [],
    closeQuantity?: number,
    customCloseReason?: string
  ): Promise<{ success: boolean; trade: TradeRecord; isPartial?: boolean; closedQuantity?: number; error?: string }> {
    if (trade.status !== 'OPEN') {
      return {
        success: false,
        trade,
        error: `Trade ${trade.tradeId} is not OPEN (status: ${trade.status})`,
      };
    }

    const isLong = trade.side === 'BUY';
    const entry = trade.actualFillPrice || trade.entryPrice;
    const exitPrice = currentPrice > 0 ? currentPrice : entry;
    const cv = trade.contractValue || 1;

    const targetCloseQty =
      closeQuantity !== undefined && closeQuantity > 0 && closeQuantity < trade.quantity
        ? Math.round(closeQuantity * 100) / 100
        : trade.quantity;

    const isPartial = targetCloseQty < trade.quantity;
    const remainingQty = Math.max(0, Math.round((trade.quantity - targetCloseQty) * 100) / 100);

    const priceDiff = isLong ? exitPrice - entry : entry - exitPrice;
    const pnlPercent = entry > 0 ? Math.round(((priceDiff / entry) * 100 * (trade.leverage || 1)) * 100) / 100 : 0;
    const portionRealizedPnl =
      trade.margin && trade.margin > 0
        ? Math.round(trade.margin * (pnlPercent / 100) * (targetCloseQty / trade.quantity) * 100) / 100
        : Math.round(priceDiff * targetCloseQty * cv * 100) / 100;

    const isExchangeOrder =
      trade.executionType === 'EXCHANGE_LIVE' ||
      String(trade.orderId || '').startsWith('ORD_') ||
      String(trade.orderId || '').startsWith('DELTA_');

    if (isExchangeOrder && client.hasCredentials()) {
      let productId = this.resolveProductId(trade, products);
      if (!productId) {
        const prodRes = await client.getProducts();
        if ('products' in prodRes) {
          productId = this.resolveProductId(trade, prodRes.products);
        }
      }
      if (!productId) {
        return {
          success: false,
          trade,
          error: `Cannot close ${trade.coin} on Delta Exchange: product ID not found.`,
        };
      }

      const oppositeSide = isLong ? 'sell' : 'buy';
      const orderQty = Math.max(1, Math.round(targetCloseQty));
      let orderPlacedSuccessfully = false;
      let lastErrorMessage = '';

      try {
        const closeRes = await client.placeOrder({
          product_id: productId,
          size: orderQty,
          side: oppositeSide,
          order_type: 'market_order',
          reduce_only: true,
        });

        if (closeRes && !('isError' in closeRes)) {
          orderPlacedSuccessfully = true;
        } else {
          lastErrorMessage = (closeRes as any)?.message || 'Delta market close rejected';
          await client.cancelAllOrdersForProduct(productId).catch(() => {});
          const retryRes = await client.placeOrder({
            product_id: productId,
            size: orderQty,
            side: oppositeSide,
            order_type: 'market_order',
            reduce_only: true,
          });
          if (retryRes && !('isError' in retryRes)) {
            orderPlacedSuccessfully = true;
          } else {
            lastErrorMessage = (retryRes as any)?.message || lastErrorMessage;
          }
        }

        if (!isPartial && orderPlacedSuccessfully) {
          await client.cancelAllOrdersForProduct(productId).catch(() => {});
        }
      } catch (err: any) {
        lastErrorMessage = err.message || 'Network transport failure';
      }

      if (!orderPlacedSuccessfully) {
        return {
          success: false,
          trade,
          error: `Delta Exchange rejected closing order for ${trade.coin}: ${lastErrorMessage}`,
        };
      }
    }

    const now = new Date().toISOString();
    const updated: TradeRecord = {
      ...trade,
      quantity: isPartial ? remainingQty : trade.quantity,
      status: isPartial ? 'OPEN' : 'CLOSED',
      exitPrice,
      closedAt: isPartial ? undefined : now,
      realizedPnl: Math.round(((trade.realizedPnl || 0) + portionRealizedPnl) * 100) / 100,
      unrealizedPnl: isPartial ? Math.round(priceDiff * remainingQty * cv * 100) / 100 : 0,
      pnlPercent,
      closeReason: isPartial ? undefined : ((customCloseReason as any) || 'MANUAL CLOSE'),
      executionNote: isPartial
        ? `Partial close: ${targetCloseQty} contracts at $${exitPrice} (${customCloseReason || 'Auto Close'}). Remaining: ${remainingQty}.`
        : `Closed at $${exitPrice} (${customCloseReason || 'Market Exit'}). Realized PnL: $${portionRealizedPnl} (${pnlPercent}%).`,
    };

    return {
      success: true,
      trade: updated,
      isPartial,
      closedQuantity: targetCloseQty,
    };
  }
}
