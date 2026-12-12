import crypto from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import type { DeltaEnvironment, DeltaProduct, DeltaTicker } from '../../src/types/index.js';

// Enforce IPv4 lookup priority to prevent CloudFront IPv6 DNS resolution timeouts & IPv6 whitelist mismatches
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Ignored if unsupported in certain Node runtimes
}

const ipv4HttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 20,
});

export interface DeltaApiCredentials {
  apiKey: string;
  apiSecret: string;
  environment: DeltaEnvironment;
}

export interface DeltaApiError {
  isError: true;
  httpStatus: number;
  deltaCode?: string | number;
  message: string;
  sanitizedDetails: string;
}

export class DeltaExchangeClient {
  private apiKey: string;
  private apiSecret: string;
  private environment: DeltaEnvironment;
  private baseUrl: string;
  private static cachedPublicIp: string = '';

  constructor(credentials?: DeltaApiCredentials) {
    this.apiKey = credentials?.apiKey?.trim() || '';
    this.apiSecret = credentials?.apiSecret?.trim() || '';
    this.environment = credentials?.environment || 'production';
    this.baseUrl = this.resolveBaseUrl(this.environment);
  }

  private resolveBaseUrl(env: DeltaEnvironment): string {
    if (env === 'india') {
      return 'https://api.india.delta.exchange';
    }
    if (env === 'testnet') {
      return 'https://testnet-api.delta.exchange';
    }
    return 'https://api.delta.exchange';
  }

  public getWebSocketUrl(): string {
    if (this.environment === 'india') {
      return 'wss://socket.india.delta.exchange';
    }
    if (this.environment === 'testnet') {
      return 'wss://testnet-socket.delta.exchange';
    }
    return 'wss://socket.delta.exchange';
  }

  public updateCredentials(credentials: DeltaApiCredentials) {
    this.apiKey = credentials.apiKey?.trim() || '';
    this.apiSecret = credentials.apiSecret?.trim() || '';
    this.environment = credentials.environment || 'production';
    this.baseUrl = this.resolveBaseUrl(this.environment);
  }

  public hasCredentials(): boolean {
    return Boolean(this.apiKey && this.apiSecret);
  }

  public getEnvironment(): DeltaEnvironment {
    return this.environment;
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * Resilient outbound IPv4 server IP detection across multiple providers.
   * Forces IPv4 socket so the detected IP matches Delta API IP whitelisting.
   */
  public static async detectServerIp(): Promise<string> {
    const ipServices = [
      'https://api.ipify.org?format=json',
      'https://ipv4.icanhazip.com',
      'https://checkip.amazonaws.com',
    ];

    for (const service of ipServices) {
      try {
        const result = await DeltaExchangeClient.performIpv4Request(service, 'GET', {}, undefined, 2500);
        if (result.status >= 200 && result.status < 300) {
          if (service.includes('json')) {
            const json = JSON.parse(result.body);
            const ip = json?.ip || json?.ip_addr;
            if (ip && typeof ip === 'string') {
              DeltaExchangeClient.cachedPublicIp = ip.trim();
              return DeltaExchangeClient.cachedPublicIp;
            }
          } else {
            const text = result.body.trim();
            if (text && text.length >= 7 && text.length <= 45) {
              DeltaExchangeClient.cachedPublicIp = text;
              return DeltaExchangeClient.cachedPublicIp;
            }
          }
        }
      } catch {
        // try next endpoint
      }
    }
    return DeltaExchangeClient.cachedPublicIp || 'Detecting...';
  }

  private static performIpv4Request(
    fullUrl: string,
    method: string,
    headers: Record<string, string>,
    body?: string,
    timeoutMs = 12000
  ): Promise<{ status: number; statusMessage: string; body: string; retryAfterHeader?: string }> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(fullUrl);
      const reqHeaders: Record<string, string | number> = { ...headers };
      if (body) {
        reqHeaders['Content-Length'] = Buffer.byteLength(body, 'utf8');
      }

      const req = https.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers: reqHeaders,
          agent: ipv4HttpsAgent,
          family: 4, // Strictly force IPv4 socket so Delta sees IPv4, never shifting IPv6
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on('end', () => {
            const retryAfter = res.headers['retry-after'];
            resolve({
              status: res.statusCode || 500,
              statusMessage: res.statusMessage || '',
              body: Buffer.concat(chunks).toString('utf8'),
              retryAfterHeader: Array.isArray(retryAfter) ? retryAfter[0] : retryAfter,
            });
          });
        }
      );

      req.on('timeout', () => {
        const err = new Error('Delta API request timed out (12s limit exceeded)');
        err.name = 'AbortError';
        req.destroy(err);
      });
      req.on('error', (err) => reject(err));

      if (body) {
        req.write(body);
      }
      req.end();
    });
  }

  public static getCachedServerIp(): string {
    return DeltaExchangeClient.cachedPublicIp || 'Detecting...';
  }

  /**
   * Generates Delta Exchange HMAC-SHA256 signature
   * signature = HMAC_SHA256(secret, method + timestamp + path + query + body)
   */
  private generateSignature(
    method: string,
    timestamp: string,
    path: string,
    queryString = '',
    bodyString = ''
  ): string {
    const payload = `${method.toUpperCase()}${timestamp}${path}${queryString}${bodyString}`;
    return crypto.createHmac('sha256', this.apiSecret).update(payload).digest('hex');
  }

  private sanitizeUrlForLogging(url: string): string {
    return url.replace(/api-key=[^&]+/gi, 'api-key=***');
  }

  public sanitizeErrorMessage(msg: unknown): string {
    if (!msg) return 'Unknown Delta Exchange Error';
    let clean = '';

    if (typeof msg === 'string') {
      clean = msg;
    } else if (typeof msg === 'object') {
      try {
        const obj = msg as Record<string, any>;
        if (typeof obj.message === 'string') {
          clean = obj.message;
        } else if (obj.code) {
          clean = `Delta error code: ${obj.code}${obj.context ? ` (${JSON.stringify(obj.context)})` : ''}`;
        } else {
          clean = JSON.stringify(msg);
        }
      } catch {
        clean = String(msg);
      }
    } else {
      clean = String(msg);
    }

    if (this.apiKey && typeof clean === 'string' && this.apiKey.length > 3) {
      clean = clean.split(this.apiKey).join('***MASKED_KEY***');
    }
    if (this.apiSecret && typeof clean === 'string' && this.apiSecret.length > 3) {
      clean = clean.split(this.apiSecret).join('***MASKED_SECRET***');
    }
    return clean;
  }

  /**
   * Core request dispatcher with authentication, rate limit guard, and sanitized telemetry
   */
  public async request<T = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    endpoint: string,
    params?: Record<string, string | number | boolean | undefined>,
    body?: Record<string, unknown>,
    isPrivate = false
  ): Promise<{ data: T; latencyMs: number } | DeltaApiError> {
    const startTime = Date.now();
    let path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    let queryString = '';

    if (params) {
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
          searchParams.append(key, String(value));
        }
      }
      const qs = searchParams.toString();
      if (qs) {
        queryString = `?${qs}`;
      }
    }

    const fullUrl = `${this.baseUrl}${path}${queryString}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'DeltaSmartTradingBot/1.0',
    };

    let bodyString = '';
    if (body && (method === 'POST' || method === 'PUT')) {
      bodyString = JSON.stringify(body);
    }

    const maxAttempts = isPrivate && method !== 'GET' ? 1 : 3;
    let lastError: DeltaApiError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Re-sign timestamp on retries so signature stays within Delta window
      if (isPrivate) {
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const signature = this.generateSignature(method, timestamp, path, queryString, bodyString);
        headers['api-key'] = this.apiKey;
        headers['timestamp'] = timestamp;
        headers['signature'] = signature;
      }

      try {
        const response = await DeltaExchangeClient.performIpv4Request(
          fullUrl,
          method,
          headers,
          bodyString || undefined,
          12000
        );
        const latencyMs = Date.now() - startTime;
        const rawText = response.body;
        let parsedJson: any = null;

        try {
          parsedJson = rawText ? JSON.parse(rawText) : {};
        } catch {
          parsedJson = { raw: rawText };
        }

        // Handle rate-limit (429) & transient gateway errors (502/503/504) with jittered backoff
        if ((response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) && attempt < maxAttempts) {
          const retryAfterSec = Number(response.retryAfterHeader || 0);
          const backoffMs = retryAfterSec > 0
            ? Math.min(4000, retryAfterSec * 1000)
            : 350 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 150);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }

        if (response.status < 200 || response.status >= 300) {
          const deltaErrorCode = parsedJson?.error?.code || parsedJson?.code;
          let errorMsg = '';

          if (deltaErrorCode === 'invalid_api_key') {
            errorMsg = `Delta Authentication Failed: Invalid API Key or Secret. Please verify your credentials and ensure the correct platform is selected (Delta India vs Global). For uninterrupted 24/7 cloud operation, set API Key IP Access to 'Unrestricted' in Delta settings.`;
          } else if (
            deltaErrorCode === 'ip_not_whitelisted_for_api_key' ||
            deltaErrorCode === 'ip_restricted' ||
            deltaErrorCode === 'ip_not_whitelisted' ||
            String(deltaErrorCode).includes('ip_not_whitelisted')
          ) {
            const clientIpFromDelta = parsedJson?.error?.context?.client_ip || parsedJson?.context?.client_ip || parsedJson?.client_ip;
            if (clientIpFromDelta && typeof clientIpFromDelta === 'string') {
              DeltaExchangeClient.cachedPublicIp = clientIpFromDelta.trim();
            }
            const currentIp = DeltaExchangeClient.cachedPublicIp || clientIpFromDelta || 'Server IP';
            errorMsg = `Delta IP Restriction Blocked: Delta Exchange rejected the request because your API Key has IP restriction enabled (Delta detected server IP: ${currentIp}). RECOMMENDED FOR 24/7 CLOUD BOT: Go to Delta Exchange -> API Management, edit your API key, and set IP Access Restriction to 'Unrestricted' (Allow all IPs). Or whitelist IP: ${currentIp}.`;
          } else if (typeof parsedJson?.error?.message === 'string') {
            errorMsg = parsedJson.error.message;
          } else if (typeof parsedJson?.message === 'string') {
            errorMsg = parsedJson.message;
          } else if (typeof parsedJson?.error === 'string') {
            errorMsg = parsedJson.error;
          } else if (deltaErrorCode) {
            errorMsg = `Delta Error: [${deltaErrorCode}]${parsedJson?.error?.context ? ` - ${JSON.stringify(parsedJson.error.context)}` : ''}`;
          } else {
            errorMsg = `HTTP ${response.status}: ${response.statusMessage || 'Exchange Request Rejected'}`;
          }

          return {
            isError: true,
            httpStatus: response.status,
            deltaCode: deltaErrorCode,
            message: this.sanitizeErrorMessage(errorMsg),
            sanitizedDetails: this.sanitizeErrorMessage(
              typeof parsedJson === 'object' ? JSON.stringify(parsedJson) : String(parsedJson)
            ),
          };
        }

        // Delta v2 standard response wrapper: { success: true, result: ... } or direct array
        const resultData = parsedJson?.result !== undefined ? parsedJson.result : parsedJson;
        return { data: resultData as T, latencyMs };
      } catch (err: any) {
        const isAbort = err.name === 'AbortError';
        const cleanMsg = isAbort
          ? 'Delta API request timed out (12s limit exceeded)'
          : this.sanitizeErrorMessage(err?.message || String(err));

        lastError = {
          isError: true,
          httpStatus: isAbort ? 408 : 503,
          message: cleanMsg,
          sanitizedDetails: `Network transport failure to ${this.sanitizeUrlForLogging(fullUrl)}`,
        };

        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 300 * attempt));
          continue;
        }
      }
    }

    return lastError || {
      isError: true,
      httpStatus: 503,
      message: 'Delta API request failed',
      sanitizedDetails: `Network transport failure to ${this.sanitizeUrlForLogging(fullUrl)}`,
    };
  }

  /**
   * Test connection against Delta Exchange authenticated balance endpoint.
   * NEVER returns connected merely because credentials were typed in.
   */
  public async testConnection(): Promise<{
    success: boolean;
    balanceSummary?: { asset: string; available: number; total: number }[];
    error?: string;
    latencyMs?: number;
  }> {
    if (!this.hasCredentials()) {
      return { success: false, error: 'API Key or Secret is empty' };
    }

    const res = await this.request<any[]>('GET', '/v2/wallet/balances', undefined, undefined, true);

    if ('isError' in res) {
      return {
        success: false,
        error: `${res.message} (HTTP ${res.httpStatus})`,
      };
    }

    const balances = Array.isArray(res.data) ? res.data : [];
    const formatted = balances.map((b) => ({
      asset: b.asset_symbol || b.asset?.symbol || 'USDT',
      available: Number(b.available_balance || b.balance || 0),
      total: Number(b.balance || 0),
    }));

    return {
      success: true,
      balanceSummary: formatted,
      latencyMs: res.latencyMs,
    };
  }

  /**
   * Fetch all active Delta products (futures, perpetuals, options)
   */
  public async getProducts(): Promise<{ products: DeltaProduct[]; latencyMs: number } | DeltaApiError> {
    const res = await this.request<DeltaProduct[]>('GET', '/v2/products', undefined, undefined, false);
    if ('isError' in res) return res;

    const list = Array.isArray(res.data) ? res.data : [];
    return { products: list, latencyMs: res.latencyMs };
  }

  /**
   * Fetch all 24h tickers from Delta
   */
  public async getTickers(): Promise<{ tickers: DeltaTicker[]; latencyMs: number } | DeltaApiError> {
    const res = await this.request<DeltaTicker[]>('GET', '/v2/tickers', undefined, undefined, false);
    if ('isError' in res) return res;

    const list = Array.isArray(res.data) ? res.data : [];
    return { tickers: list, latencyMs: res.latencyMs };
  }

  /**
   * Fetch orderbook depth for executable arbitrage & slippage verification
   */
  public async getOrderbook(symbol: string): Promise<
    | {
        buy: { price: number; size: number }[];
        sell: { price: number; size: number }[];
        latencyMs: number;
      }
    | DeltaApiError
  > {
    const res = await this.request<any>('GET', `/v2/l2orderbook/${symbol}`, undefined, undefined, false);
    if ('isError' in res) return res;

    const buy = Array.isArray(res.data?.buy)
      ? res.data.buy.map((b: any) => ({ price: Number(b.price || b[0]), size: Number(b.size || b[1]) }))
      : [];
    const sell = Array.isArray(res.data?.sell)
      ? res.data.sell.map((s: any) => ({ price: Number(s.price || s[0]), size: Number(s.size || s[1]) }))
      : [];

    return { buy, sell, latencyMs: res.latencyMs };
  }

  private normalizeChartResolution(resolution: string | number): string {
    const raw = String(resolution || '60').trim();
    const lower = raw.toLowerCase();
    if (lower === '1m' || lower === '1') return '1';
    if (lower === '5m' || lower === '5') return '5';
    if (lower === '15m' || lower === '15') return '15';
    if (lower === '30m' || lower === '30') return '30';
    if (lower === '1h' || lower === '60') return '60';
    if (lower === '4h' || lower === '240') return '240';
    if (lower === '1d' || lower === 'd' || lower === '1440') return 'D';
    return raw;
  }

  /**
   * Fetch real historical candles from Delta Exchange chart history
   */
  public async getCandles(
    symbol: string,
    resolution: string | number = '15',
    fromSeconds: number,
    toSeconds: number
  ): Promise<
    | {
        candles: Array<{
          time: number;
          open: number;
          high: number;
          low: number;
          close: number;
          volume: number;
        }>;
        latencyMs: number;
      }
    | DeltaApiError
  > {
    const chartResolution = this.normalizeChartResolution(resolution);
    const res = await this.request<any>(
      'GET',
      '/v2/chart/history',
      {
        symbol,
        resolution: chartResolution,
        from: fromSeconds,
        to: toSeconds,
      },
      undefined,
      false
    );

    if ('isError' in res) return res;

    const data = res.data;
    if (!data || !Array.isArray(data.t)) {
      return { candles: [], latencyMs: res.latencyMs };
    }

    const candles = data.t.map((t: number, i: number) => ({
      time: t * 1000,
      open: Number(data.o[i]),
      high: Number(data.h[i]),
      low: Number(data.l[i]),
      close: Number(data.c[i]),
      volume: Number(data.v[i] || 0),
    }));

    return { candles, latencyMs: res.latencyMs };
  }

  /**
   * Fetch paginated historical candles from Delta Exchange with 10%+ buffer,
   * backward chunking so full 250-330+ candles are collected reliably per timeframe.
   */
  public async getCandlesPaginated(
    symbol: string,
    resolution: string,
    requiredClosedCount: number,
    candleIntervalMs: number
  ): Promise<{
    candles: Array<{
      time: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>;
    latencyMs: number;
  } | DeltaApiError> {
    const targetFetchCount = Math.ceil(requiredClosedCount * 1.15) + 5; // >= 10% extra buffer
    const maxCandlesPerChunk = 1500; // Safe Delta Exchange per-request limit
    const intervalSec = Math.max(60, Math.floor(candleIntervalMs / 1000));
    const chunkSpanSec = maxCandlesPerChunk * intervalSec;

    let toSec = Math.floor(Date.now() / 1000);
    const totalNeededSec = targetFetchCount * intervalSec;
    const minFromSec = toSec - totalNeededSec - intervalSec * 10;

    const mergedMap = new Map<
      number,
      { time: number; open: number; high: number; low: number; close: number; volume: number }
    >();
    let lastLatency = 0;
    let attempts = 0;

    while (mergedMap.size < targetFetchCount && toSec > minFromSec && attempts < 6) {
      attempts++;
      const fromSec = Math.max(minFromSec, toSec - chunkSpanSec);
      const res = await this.getCandles(symbol, resolution, fromSec, toSec);
      if ('isError' in res) {
        if (mergedMap.size > 0) break;
        return res;
      }
      lastLatency = res.latencyMs;
      if (!res.candles || res.candles.length === 0) {
        break;
      }
      for (const c of res.candles) {
        if (c && Number.isFinite(c.time) && Number.isFinite(c.close) && c.close > 0) {
          mergedMap.set(c.time, c);
        }
      }
      if (fromSec <= minFromSec) break;
      const earliestMs = Math.min(...res.candles.map((c) => c.time));
      toSec = Math.floor(earliestMs / 1000) - 1;
    }

    const sorted = Array.from(mergedMap.values()).sort((a, b) => a.time - b.time);
    return { candles: sorted, latencyMs: lastLatency };
  }

  /**
   * Authenticated: Fetch real user wallet balances
   */
  public async getBalances(): Promise<
    | {
        balances: Array<{
          asset: string;
          balance: number;
          available_balance: number;
          order_margin: number;
          position_margin: number;
        }>;
        latencyMs: number;
      }
    | DeltaApiError
  > {
    const res = await this.request<any[]>('GET', '/v2/wallet/balances', undefined, undefined, true);
    if ('isError' in res) return res;

    const list = Array.isArray(res.data) ? res.data : [];
    const formatted = list.map((b) => ({
      asset: b.asset_symbol || b.asset?.symbol || 'USDT',
      balance: Number(b.balance || 0),
      available_balance: Number(b.available_balance || b.balance || 0),
      order_margin: Number(b.order_margin || 0),
      position_margin: Number(b.position_margin || 0),
    }));

    return { balances: formatted, latencyMs: res.latencyMs };
  }

  /**
   * Authenticated: Fetch real open positions
   */
  public async getPositions(): Promise<
    | {
        positions: any[];
        latencyMs: number;
      }
    | DeltaApiError
  > {
    const res = await this.request<any[]>('GET', '/v2/positions/margined', undefined, undefined, true);
    if ('isError' in res) return res;

    const list = Array.isArray(res.data) ? res.data : [];
    return { positions: list, latencyMs: res.latencyMs };
  }

  /**
   * Authenticated: Fetch real open orders
   */
  public async getOrders(state = 'open'): Promise<
    | {
        orders: any[];
        latencyMs: number;
      }
    | DeltaApiError
  > {
    const res = await this.request<any[]>('GET', '/v2/orders', { state }, undefined, true);
    if ('isError' in res) return res;

    const list = Array.isArray(res.data) ? res.data : [];
    return { orders: list, latencyMs: res.latencyMs };
  }

  /**
   * Authenticated: Fetch a specific order by ID to verify limit-order fill state
   */
  public async getOrder(orderId: string | number): Promise<{ order: any; latencyMs: number } | DeltaApiError> {
    const res = await this.request<any>('GET', `/v2/orders/${orderId}`, undefined, undefined, true);
    if ('isError' in res) return res;
    return { order: res.data, latencyMs: res.latencyMs };
  }

  /**
   * Authenticated: Place real Delta order
   */
  public async placeOrder(orderPayload: {
    product_id: number;
    size: number;
    side: 'buy' | 'sell';
    order_type: 'market_order' | 'limit_order';
    limit_price?: string;
    stop_loss_order?: {
      stop_price: string;
      order_type: 'market_order';
    };
    take_profit_order?: {
      stop_price: string;
      order_type: 'market_order';
    };
    client_order_id?: string;
    reduce_only?: boolean;
  }): Promise<{ order: any; latencyMs: number } | DeltaApiError> {
    const res = await this.request<any>('POST', '/v2/orders', undefined, orderPayload, true);
    if ('isError' in res) return res;

    return { order: res.data, latencyMs: res.latencyMs };
  }

  /**
   * Authenticated: Update order / TP / SL
   */
  public async updateOrder(
    orderId: string | number,
    updatePayload: {
      product_id: number;
      limit_price?: string;
      size?: number;
      stop_price?: string;
    }
  ): Promise<{ order: any; latencyMs: number } | DeltaApiError> {
    const res = await this.request<any>('PUT', '/v2/orders', undefined, { id: orderId, ...updatePayload }, true);
    if ('isError' in res) return res;

    return { order: res.data, latencyMs: res.latencyMs };
  }

  /**
   * Authenticated: Cancel open order
   */
  public async cancelOrder(orderId: string | number, productId: number): Promise<{ success: boolean } | DeltaApiError> {
    const res = await this.request<any>('DELETE', '/v2/orders', undefined, { id: orderId, product_id: productId }, true);
    if ('isError' in res) return res;

    return { success: true };
  }

  /**
   * Authenticated: Cancel all open/conditional/bracket orders for a specific product
   */
  public async cancelAllOrdersForProduct(productId: number): Promise<{ success: boolean } | DeltaApiError> {
    try {
      const res = await this.request<any>('DELETE', '/v2/orders/all', undefined, { product_id: productId }, true);
      if ('isError' in res) return res;
      return { success: true };
    } catch {
      return {
        isError: true,
        httpStatus: 500,
        message: 'Failed to cancel orders',
        sanitizedDetails: 'Exception in cancelAllOrdersForProduct',
      };
    }
  }

  /**
   * Authenticated: Set instrument leverage on Delta (sets both order leverage and position leverage)
   */
  public async changeLeverage(productId: number, leverage: number): Promise<{ success: boolean } | DeltaApiError> {
    const levVal = Math.round(leverage);
    const levStr = String(levVal);

    // 1. Try Order Leverage endpoint
    try {
      await this.request<any>(
        'POST',
        `/v2/products/${productId}/orders/leverage`,
        undefined,
        { leverage: levVal },
        true
      );
    } catch {
      // ignore
    }

    // 2. Try Position Leverage endpoint
    const res = await this.request<any>(
      'POST',
      '/v2/positions/change_leverage',
      undefined,
      { product_id: productId, leverage: levStr },
      true
    );
    if ('isError' in res) return res;

    return { success: true };
  }

  /**
   * Authenticated: Attach bracket order (Take Profit & Stop Loss) for an open position on Delta Exchange
   */
  public async placeBracketOrder(
    productId: number,
    stopLossPrice?: number | string,
    takeProfitPrice?: number | string
  ): Promise<{ success: boolean; data?: any; latencyMs?: number } | DeltaApiError> {
    const payload: any = {
      product_id: productId,
    };
    if (stopLossPrice && Number(stopLossPrice) > 0) {
      payload.stop_loss_order = {
        stop_price: String(stopLossPrice),
        order_type: 'market_order',
      };
    }
    if (takeProfitPrice && Number(takeProfitPrice) > 0) {
      payload.take_profit_order = {
        stop_price: String(takeProfitPrice),
        order_type: 'market_order',
      };
    }
    const res = await this.request<any>('POST', '/v2/orders/bracket', undefined, payload, true);
    if ('isError' in res) {
      return res;
    }
    return { success: true, data: res.data, latencyMs: res.latencyMs };
  }
}
