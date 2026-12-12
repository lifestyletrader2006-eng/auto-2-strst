import { GoogleGenAI } from '@google/genai';
import type { DeltaTicker, FutureSetup, VerifiedSourceLink } from '../../src/types/index.js';

export class NewsResearchEngine {
  private cachedArticles: VerifiedSourceLink[] = [];
  private lastFetchTime = 0;
  private isFetching = false;
  private setupResearchCache = new Map<
    string,
    { timestamp: number; summary?: string; links: VerifiedSourceLink[] }
  >();

  constructor() {
    // Initial non-blocking fetch on launch
    this.refreshNews().catch(() => {});
  }

  private extractBaseAsset(symbol: string): string {
    const cleanSym = (symbol || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    return cleanSym
      .replace(/USD.*$/, '')
      .replace(/USDT.*$/, '')
      .replace(/PERP.*$/, '');
  }

  private getCoinAliases(baseAsset: string): string[] {
    const aliasMap: Record<string, string[]> = {
      BTC: ['BTC', 'BITCOIN'],
      ETH: ['ETH', 'ETHEREUM'],
      SOL: ['SOL', 'SOLANA'],
      XRP: ['XRP', 'RIPPLE'],
      DOGE: ['DOGE', 'DOGECOIN'],
      ADA: ['ADA', 'CARDANO'],
      AVAX: ['AVAX', 'AVALANCHE'],
      DOT: ['DOT', 'POLKADOT'],
      LINK: ['LINK', 'CHAINLINK'],
      BNB: ['BNB', 'BINANCE'],
      SUI: ['SUI'],
      TON: ['TON', 'TONCOIN'],
      ARB: ['ARB', 'ARBITRUM'],
      OP: ['OP', 'OPTIMISM'],
      NEAR: ['NEAR'],
      LTC: ['LTC', 'LITECOIN'],
      BCH: ['BCH', 'BITCOIN CASH'],
    };
    return aliasMap[baseAsset] || [baseAsset];
  }

  /**
   * Fetches real, verified news and market intelligence from public RSS feeds and CryptoCompare API.
   * NEVER generates fake links or hallucinates sources.
   */
  public async refreshNews(): Promise<VerifiedSourceLink[]> {
    if (this.isFetching) return this.cachedArticles;
    this.isFetching = true;

    const newArticles: VerifiedSourceLink[] = [];

    // 1. Fetch from CoinDesk Outbound RSS
    try {
      const res = await fetch('https://www.coindesk.com/arc/outboundfeeds/rss/', {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DeltaCryptoBot/1.0)' },
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const xml = await res.text();
        const items = this.parseRssItems(xml, 'CoinDesk Market Intelligence', 'Primary');
        newArticles.push(...items);
      }
    } catch (err: any) {
      console.warn('[NewsResearch] CoinDesk RSS fetch error:', err.message);
    }

    // 2. Fetch from CoinTelegraph RSS
    try {
      const res = await fetch('https://cointelegraph.com/rss', {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DeltaCryptoBot/1.0)' },
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const xml = await res.text();
        const items = this.parseRssItems(xml, 'CoinTelegraph News', 'Primary');
        newArticles.push(...items);
      }
    } catch (err: any) {
      console.warn('[NewsResearch] CoinTelegraph RSS fetch error:', err.message);
    }

    // 3. Fetch real crypto headlines from CryptoCompare public news API
    try {
      const res = await fetch('https://min-api.cryptocompare.com/data/v2/news/?lang=EN', {
        headers: { 'User-Agent': 'DeltaCryptoBot/1.0' },
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const json = (await res.json()) as any;
        const articles = Array.isArray(json?.Data) ? json.Data.slice(0, 25) : [];
        for (const a of articles) {
          if (a?.title && a?.url && String(a.url).startsWith('http')) {
            newArticles.push({
              sourceName: a.source_info?.name || a.source || 'CryptoCompare News',
              title: String(a.title).trim(),
              publishedAt: a.published_on ? new Date(Number(a.published_on) * 1000).toISOString() : new Date().toISOString(),
              url: String(a.url).trim(),
              sourceType: 'Primary',
              evidence: String(a.body || a.title).slice(0, 220).trim(),
            });
          }
        }
      }
    } catch {
      // Optional feed; keep RSS articles
    }

    // 4. Official Delta Exchange Documentation Reference (strictly labeled Official reference, never fake article)
    newArticles.push({
      sourceName: 'Delta Exchange Docs & Specs',
      title: 'Delta Exchange Perpetual Futures Margin, Funding & Settlement Rules',
      publishedAt: new Date().toISOString(),
      url: 'https://support.delta.exchange/hc/en-us/categories/360001097231-Announcements',
      sourceType: 'Official',
      evidence: 'Exchange margin schedule, 8h funding mechanism, and contract specification reference.',
    });

    if (newArticles.length > 0) {
      const seen = new Set<string>();
      this.cachedArticles = newArticles.filter((a) => {
        if (!a.url || seen.has(a.url)) return false;
        seen.add(a.url);
        return true;
      });
      this.lastFetchTime = Date.now();
    }

    this.isFetching = false;
    return this.cachedArticles;
  }

  /**
   * Coin-specific public news fetch via CryptoCompare category filter
   */
  private async fetchCoinSpecificHeadlines(baseAsset: string): Promise<VerifiedSourceLink[]> {
    if (!baseAsset) return [];
    try {
      const res = await fetch(
        `https://min-api.cryptocompare.com/data/v2/news/?lang=EN&categories=${encodeURIComponent(baseAsset)}`,
        {
          headers: { 'User-Agent': 'DeltaCryptoBot/1.0' },
          signal: AbortSignal.timeout(4500),
        }
      );
      if (!res.ok) return [];
      const json = (await res.json()) as any;
      const raw = Array.isArray(json?.Data) ? json.Data : [];
      const aliases = this.getCoinAliases(baseAsset);
      const matches: VerifiedSourceLink[] = [];

      for (const a of raw.slice(0, 20)) {
        if (!a?.url || !a?.title || !String(a.url).startsWith('http')) continue;
        const textUpper = `${a.title} ${a.categories || ''} ${a.tags || ''}`.toUpperCase();
        const matchesCoin = aliases.some((alias) => new RegExp(`\\b${alias}\\b`).test(textUpper));
        if (matchesCoin) {
          matches.push({
            sourceName: a.source_info?.name || a.source || 'CryptoCompare News',
            title: String(a.title).trim(),
            publishedAt: a.published_on ? new Date(Number(a.published_on) * 1000).toISOString() : new Date().toISOString(),
            url: String(a.url).trim(),
            sourceType: 'Primary',
            evidence: String(a.body || a.title).slice(0, 220).trim(),
          });
        }
      }
      return matches.slice(0, 3);
    } catch {
      return [];
    }
  }

  /**
   * Optional server-side Gemini Google Search Grounding for live catalyst & risk check when setup forms.
   * Uses ONLY real URLs returned in groundingChunks (NEVER invents URLs).
   */
  private async fetchGeminiGroundedCatalyst(
    setup: FutureSetup,
    baseAsset: string
  ): Promise<{ summary?: string; links: VerifiedSourceLink[] }> {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return { links: [] };
    }

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const prompt = [
        `Analyze the latest market news and catalyst for ${baseAsset} (${setup.coin}) as of today.`,
        `Setup context: ${setup.direction} ${setup.strategy || setup.strategyType || 'Future Setup'} on ${setup.timeframe} timeframe near $${setup.entryPrice}.`,
        `Summarize in 2 concise sentences any verified recent news catalysts, protocol updates, macro drivers, or derivatives risks affecting ${baseAsset}.`,
      ].join(' ');

      const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000));
      const genPromise = ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          tools: [{ googleSearch: {} }],
        },
      });

      const response = await Promise.race([genPromise, timeoutPromise]);
      if (!response) return { links: [] };

      const summary = (response.text || '').trim().slice(0, 360);
      const chunks = (response as any)?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const links: VerifiedSourceLink[] = [];
      const seenUrls = new Set<string>();

      for (const chunk of chunks) {
        const uri = chunk?.web?.uri;
        const title = chunk?.web?.title;
        if (uri && typeof uri === 'string' && uri.startsWith('http') && !seenUrls.has(uri)) {
          seenUrls.add(uri);
          links.push({
            sourceName: 'Google Search Grounded News',
            title: title || `${baseAsset} Market Catalyst Source`,
            publishedAt: new Date().toISOString(),
            url: uri,
            sourceType: 'Primary',
            evidence: summary || `Verified search result for ${baseAsset}`,
          });
        }
        if (links.length >= 3) break;
      }

      return { summary: summary || undefined, links };
    } catch (err: any) {
      console.warn(`[NewsResearch] Gemini grounded lookup skipped for ${setup.coin}:`, err?.message || err);
      return { links: [] };
    }
  }

  /**
   * Setup-time automatic live research triggered whenever a new setup is formed.
   * Performs coin-specific RSS/API check + Gemini Search Grounding (if configured) + Delta derivatives telemetry check.
   */
  public async researchSetup(setup: FutureSetup, ticker?: DeltaTicker): Promise<FutureSetup> {
    const baseAsset = this.extractBaseAsset(setup.coin);
    const cacheKey = `${baseAsset}_${setup.direction}_${setup.timeframe || '1h'}`;
    const cached = this.setupResearchCache.get(cacheKey);
    const now = Date.now();

    let links: VerifiedSourceLink[] = [];
    let aiCatalystSummary: string | undefined;

    if (cached && now - cached.timestamp < 15 * 60 * 1000) {
      links = [...cached.links];
      aiCatalystSummary = cached.summary;
    } else {
      if (now - this.lastFetchTime > 10 * 60 * 1000 || this.cachedArticles.length === 0) {
        await this.refreshNews().catch(() => {});
      }

      const [coinApiNews, geminiRes] = await Promise.all([
        this.fetchCoinSpecificHeadlines(baseAsset),
        this.fetchGeminiGroundedCatalyst(setup, baseAsset),
      ]);

      const rssMatches = this.getCoinMatchedCache(baseAsset);
      const merged = [...geminiRes.links, ...coinApiNews, ...rssMatches];
      const seenUrls = new Set<string>();
      for (const l of merged) {
        if (l.url && !seenUrls.has(l.url)) {
          seenUrls.add(l.url);
          links.push(l);
        }
      }

      // If no coin-specific news exists, append strictly labeled macro & official Delta link
      if (links.length === 0) {
        const fallbackLinks = this.getNewsForCoin(setup.coin);
        links.push(...fallbackLinks);
      }

      links = links.slice(0, 4);
      aiCatalystSummary = geminiRes.summary;
      this.setupResearchCache.set(cacheKey, {
        timestamp: now,
        summary: aiCatalystSummary,
        links,
      });
    }

    // Build live Delta derivatives check line
    const oi = Number(ticker?.open_interest || 0);
    const turnover = Number(ticker?.turnover || 0);
    const change24h = Number(ticker?.price_change_percent_24h || 0);
    const telemetryLine = `Live Check (${setup.coin}): 24h=${change24h >= 0 ? '+' : ''}${change24h.toFixed(2)}% | Turnover=$${Math.round(turnover).toLocaleString()} | OI=${oi > 0 ? oi.toLocaleString() : 'N/A'} | Links Verified=${links.length}`;

    const reasons = Array.isArray(setup.supportingReasons) ? [...setup.supportingReasons] : [];
    if (!reasons.some((r) => r.startsWith('Live Check ('))) {
      reasons.push(telemetryLine);
    }
    if (aiCatalystSummary && !reasons.some((r) => r.startsWith('News Catalyst:'))) {
      reasons.push(`News Catalyst: ${aiCatalystSummary}`);
    } else if (links.length > 0 && !reasons.some((r) => r.startsWith('News Scan:'))) {
      reasons.push(`News Scan: ${links[0].title} (${links[0].sourceName})`);
    }

    return {
      ...setup,
      sourceLinks: links,
      supportingReasons: reasons,
      whyFormed: aiCatalystSummary ? `${setup.whyFormed} | Catalyst: ${aiCatalystSummary}` : setup.whyFormed,
    };
  }

  /**
   * Helper to parse XML RSS into verified links
   */
  private parseRssItems(
    xml: string,
    sourceName: string,
    sourceType: 'Official' | 'Primary' | 'Secondary'
  ): VerifiedSourceLink[] {
    const list: VerifiedSourceLink[] = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    let match;

    while ((match = itemRegex.exec(xml)) !== null && list.length < 15) {
      const block = match[1];
      const titleRaw =
        block.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/)?.[1] ||
        block.match(/<title>(.*?)<\/title>/)?.[1];
      let linkRaw =
        block.match(/<link><!\[CDATA\[(.*?)\]\]><\/link>/)?.[1] ||
        block.match(/<link>(.*?)<\/link>/)?.[1];
      const pubDate = block.match(/<pubDate>(.*?)<\/pubDate>/)?.[1] || new Date().toISOString();
      const descRaw =
        block.match(/<description><!\[CDATA\[(.*?)\]\]><\/description>/)?.[1] ||
        block.match(/<description>(.*?)<\/description>/)?.[1];

      if (titleRaw && linkRaw) {
        linkRaw = linkRaw.replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim();
        const cleanTitle = titleRaw.replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim();
        const cleanDesc = (descRaw || '')
          .replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1')
          .replace(/<[^>]+>/g, '')
          .slice(0, 220)
          .trim();

        list.push({
          sourceName,
          title: cleanTitle,
          publishedAt: pubDate,
          url: linkRaw,
          sourceType,
          evidence: cleanDesc || cleanTitle,
        });
      }
    }

    return list;
  }

  private getCoinMatchedCache(baseAsset: string): VerifiedSourceLink[] {
    if (!baseAsset) return [];
    const aliases = this.getCoinAliases(baseAsset);
    return this.cachedArticles.filter((art) => {
      const text = `${art.title} ${art.evidence}`.toUpperCase();
      return aliases.some((alias) => new RegExp(`\\b${alias}\\b`).test(text));
    });
  }

  /**
   * Returns relevant verified source links matching a coin or market macro context.
   * Only labels coin-specific articles when genuinely matched; otherwise labels macro context.
   */
  public getNewsForCoin(symbol: string): VerifiedSourceLink[] {
    if (Date.now() - this.lastFetchTime > 600000) {
      this.refreshNews().catch(() => {});
    }

    const baseAsset = this.extractBaseAsset(symbol);
    const relevant = this.getCoinMatchedCache(baseAsset);

    if (relevant.length > 0) {
      const deltaOfficial = this.cachedArticles.find((a) => a.sourceType === 'Official');
      if (deltaOfficial && !relevant.some((r) => r.url === deltaOfficial.url)) {
        return [...relevant.slice(0, 2), deltaOfficial];
      }
      return relevant.slice(0, 3);
    }

    // No coin-specific news matched: label macro/exchange context transparently
    return this.cachedArticles.slice(0, 2).map((a) => ({
      ...a,
      sourceName: a.sourceType === 'Official' ? a.sourceName : `${a.sourceName} (Macro Context)`,
    }));
  }

  public getAllArticles(): VerifiedSourceLink[] {
    return [...this.cachedArticles];
  }
}
