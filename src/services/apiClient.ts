import type {
  AIAnalysisResult,
  AppSettings,
  AppStatePayload,
  AssetChartRange,
  AssetIntelligenceReport,
  ChartPoint,
  MarketSentiment,
  MarketSnapshot,
  PortfolioHistoryPoint,
  PortfolioHolding,
  PortfolioSummary,
  PortfolioTransaction,
  PriceTrigger,
  SignalAction,
  SignalAlert,
  StudyCycleSummary,
  TelegramSettings,
  TopMarketCoin,
  TopMarketResponse,
  TransactionType,
  TriggerActionHint,
  TriggerConditionType,
  TriggerRepeatMode,
  WatchlistAsset,
  WhatsAppSettings,
} from '../types/crypto.ts';
import {
  calculateBollingerArray,
  calculateEMAArray,
  calculateRSIArray,
  computeTechnicalIndicators,
} from '../utils/indicators.ts';
import {
  formatCallMeBotError,
  isCallMeBotBodyError,
  looksLikePhoneInsteadOfCallMeBotKey,
  normalizeWhatsAppPhone,
} from '../utils/whatsappFormat.ts';
import {
  loadAlertChannelCache,
  saveTelegramCache,
  saveWhatsAppCache,
} from '../utils/alertChannelStorage.ts';
import { applyPortfolioProtectionPolicy } from '../utils/verdictPolicy.ts';

export class BackendUnavailableError extends Error {
  constructor(message = 'Servidor de API indisponível neste ambiente') {
    super(message);
    this.name = 'BackendUnavailableError';
  }
}

export type ClientBackendMode = 'server' | 'local';

let currentMode: ClientBackendMode = 'server';
let whatsAppRelayAvailable: boolean | null = null;

export function getBackendMode(): ClientBackendMode {
  return currentMode;
}

async function safeFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { cache: 'no-store', ...init });
  } catch {
    throw new BackendUnavailableError('Falha de rede ao acessar a API');
  }

  const text = await res.text();
  const trimmed = text.trim();

  if (!trimmed) {
    if (res.status === 404 || res.status >= 502) {
      throw new BackendUnavailableError(`HTTP ${res.status}`);
    }
    throw new Error('Resposta vazia do servidor.');
  }

  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // HTML / plain text errors such as "The page could not be found"
    throw new BackendUnavailableError('Resposta não-JSON do servidor');
  }

  if (!res.ok) {
    if (res.status === 404 && trimmed.includes('Endpoint de API não encontrado')) {
      throw new BackendUnavailableError('Rota ausente');
    }
    throw new Error(parsed?.error || `Erro HTTP ${res.status}`);
  }

  return parsed as T;
}

// ============================================================================
// Client-side Local Live Engine (used automatically if static publish has no /api)
// ============================================================================

const LOCAL_STORAGE_KEY = 'sinalcripto_local_store_v1';

interface LocalStore {
  watchlist: WatchlistAsset[];
  analyses: Record<string, AIAnalysisResult>;
  alerts: SignalAlert[];
  priceTriggers: PriceTrigger[];
  studyHistory: StudyCycleSummary[];
  settings: AppSettings;
  portfolioName: string;
  transactions: PortfolioTransaction[];
}

const DEFAULT_LOCAL_WHATSAPP: WhatsAppSettings = {
  enabled: false,
  provider: 'callmebot',
  phoneNumber: '',
  callMeBotApiKey: '',
  customWebhookUrl: '',
  customWebhookToken: '',
  metaPhoneNumberId: '',
  metaAccessToken: '',
  forwardAiSignals: true,
};

const DEFAULT_LOCAL_TELEGRAM: TelegramSettings = {
  enabled: false,
  botToken: '',
  chatId: '',
  forwardAiSignals: true,
};

const DEFAULT_LOCAL_SETTINGS: AppSettings = {
  autoStudyEnabled: true,
  intervalMinutes: 5,
  currency: 'BRL',
  minConfidenceForAlert: 65,
  webhookUrl: '',
  whatsapp: DEFAULT_LOCAL_WHATSAPP,
  telegram: DEFAULT_LOCAL_TELEGRAM,
};

function loadLocalStore(): LocalStore {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LocalStore>;
      return {
        watchlist: Array.isArray(parsed.watchlist) ? parsed.watchlist : [],
        analyses: parsed.analyses ?? {},
        alerts: Array.isArray(parsed.alerts) ? parsed.alerts : [],
        priceTriggers: Array.isArray(parsed.priceTriggers) ? parsed.priceTriggers : [],
        studyHistory: Array.isArray(parsed.studyHistory) ? parsed.studyHistory : [],
        settings: {
          ...DEFAULT_LOCAL_SETTINGS,
          ...(parsed.settings ?? {}),
          whatsapp: {
            ...DEFAULT_LOCAL_WHATSAPP,
            ...(parsed.settings?.whatsapp ?? {}),
          },
          telegram: {
            ...DEFAULT_LOCAL_TELEGRAM,
            ...(parsed.settings?.telegram ?? {}),
          },
        },
        portfolioName: parsed.portfolioName || 'MINHA CARTEIRA',
        transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
      };
    }
  } catch {
    // ignore corrupted local storage
  }
  return {
    watchlist: [],
    analyses: {},
    alerts: [],
    priceTriggers: [],
    studyHistory: [],
    settings: { ...DEFAULT_LOCAL_SETTINGS },
    portfolioName: 'MINHA CARTEIRA',
    transactions: [],
  };
}

function saveLocalStore(store: LocalStore): void {
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
}

interface CachedSeries {
  timestamps: number[];
  opens?: number[];
  highs?: number[];
  lows?: number[];
  closes: number[];
  volumes: number[];
  fetchedAt: number;
}

const localSeriesCache = new Map<string, CachedSeries>();
const localSnapshotCache = new Map<string, { data: MarketSnapshot; fetchedAt: number }>();
let localUsdBrl = { rate: 5.94, fetchedAt: 0 };
const LOCAL_USD_BRL_TTL_MS = 5_000;
let inFlightLocalUsdBrl: Promise<number> | null = null;

async function fetchLocalUsdBrl(forceRefresh = false): Promise<number> {
  if (!forceRefresh && localUsdBrl.fetchedAt > 0 && Date.now() - localUsdBrl.fetchedAt < LOCAL_USD_BRL_TTL_MS) {
    return localUsdBrl.rate;
  }

  if (inFlightLocalUsdBrl) {
    return inFlightLocalUsdBrl;
  }

  inFlightLocalUsdBrl = (async () => {
    // 1. Coinbase live USD->BRL exchange rate (CORS-enabled & real-time)
    try {
      const res = await fetch(`https://api.coinbase.com/v2/exchange-rates?currency=USD&_t=${Date.now()}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) {
        const json = (await res.json()) as { data?: { rates?: { BRL?: string } } };
        const p = Number(json?.data?.rates?.BRL);
        if (Number.isFinite(p) && p > 1) {
          localUsdBrl = { rate: p, fetchedAt: Date.now() };
          return p;
        }
      }
    } catch {
      // fallback
    }

    // 2. AwesomeAPI live USD-BRL
    try {
      const res = await fetch('https://economia.awesomeapi.com.br/json/last/USD-BRL', {
        cache: 'no-store',
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as { USDBRL?: { bid?: string } };
        const p = Number(json?.USDBRL?.bid);
        if (Number.isFinite(p) && p > 1) {
          localUsdBrl = { rate: p, fetchedAt: Date.now() };
          return p;
        }
      }
    } catch {
      // fallback
    }

    // 3. Frankfurter (ECB reference)
    try {
      const res = await fetch('https://api.frankfurter.app/latest?from=USD&to=BRL', {
        cache: 'no-store',
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as { rates?: { BRL?: number } };
        const p = Number(json?.rates?.BRL);
        if (Number.isFinite(p) && p > 1) {
          localUsdBrl = { rate: p, fetchedAt: Date.now() };
          return p;
        }
      }
    } catch {
      // fallback
    }

    // 4. Open ER API (daily fallback)
    try {
      const res = await fetch('https://open.er-api.com/v6/latest/USD', {
        cache: 'no-store',
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) {
        const json = (await res.json()) as { rates?: { BRL?: number } };
        const p = Number(json?.rates?.BRL);
        if (Number.isFinite(p) && p > 1) {
          localUsdBrl = { rate: p, fetchedAt: Date.now() };
          return p;
        }
      }
    } catch {
      // keep cached
    }

    return localUsdBrl.rate;
  })().finally(() => {
    inFlightLocalUsdBrl = null;
  });

  return inFlightLocalUsdBrl;
}

async function fetchLocalBinance24hr(symbols: string[]): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  const valid = Array.from(new Set(symbols.filter(Boolean)));
  if (valid.length === 0) return map;

  try {
    const url = `https://data-api.binance.vision/api/v3/ticker/24hr?symbols=${encodeURIComponent(
      JSON.stringify(valid)
    )}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5500) });
    if (res.ok) {
      const data = (await res.json()) as any[];
      if (Array.isArray(data)) {
        for (const item of data) {
          if (item?.symbol) map.set(item.symbol, item);
        }
        return map;
      }
    }
  } catch {
    // fallback per symbol
  }

  await Promise.all(
    valid.map(async (sym) => {
      try {
        const res = await fetch(
          `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(sym)}`,
          { signal: AbortSignal.timeout(4500) }
        );
        if (!res.ok) return;
        const item = (await res.json()) as any;
        if (item?.symbol) map.set(item.symbol, item);
      } catch {
        // ignore
      }
    })
  );

  return map;
}

async function fetchLocalKlines(
  binanceSymbol: string,
  interval = '1h',
  limit = 168
): Promise<CachedSeries | null> {
  try {
    const url = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(
      binanceSymbol
    )}&interval=${interval}&limit=${limit}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!Array.isArray(rows) || rows.length < 10) return null;

    const timestamps: number[] = [];
    const opens: number[] = [];
    const highs: number[] = [];
    const lows: number[] = [];
    const closes: number[] = [];
    const volumes: number[] = [];
    for (const row of rows) {
      timestamps.push(Number(row[0]));
      opens.push(Number(row[1]));
      highs.push(Number(row[2]));
      lows.push(Number(row[3]));
      closes.push(Number(row[4]));
      volumes.push(Number(row[5]));
    }
    return { timestamps, opens, highs, lows, closes, volumes, fetchedAt: Date.now() };
  } catch {
    return null;
  }
}

async function fetchLocalSeriesForAsset(
  asset: WatchlistAsset,
  range: AssetChartRange = '7d'
): Promise<CachedSeries | null> {
  const key = `${asset.id}:${range}`;
  const cached = localSeriesCache.get(key);
  const ttl =
    range === 'live'
      ? 5_000
      : range === '15m' || range === '1h'
      ? 15_000
      : range === '24h' || range === '4h'
      ? 30_000
      : 60_000;
  if (cached && Date.now() - cached.fetchedAt < ttl) {
    return cached;
  }

  const pair = asset.binanceSymbol || `${asset.symbol.toUpperCase()}USDT`;
  let series: CachedSeries | null = null;
  if (range === 'live') series = await fetchLocalKlines(pair, '1m', 120);
  else if (range === '15m') series = await fetchLocalKlines(pair, '15m', 140);
  else if (range === '1h') series = await fetchLocalKlines(pair, '1h', 140);
  else if (range === '4h') series = await fetchLocalKlines(pair, '4h', 140);
  else if (range === '24h') series = await fetchLocalKlines(pair, '15m', 96);
  else if (range === '7d') series = await fetchLocalKlines(pair, '1h', 168);
  else if (range === '30d') series = await fetchLocalKlines(pair, '4h', 180);
  else if (range === '90d') series = await fetchLocalKlines(pair, '12h', 180);
  else if (range === '1y') series = await fetchLocalKlines(pair, '1d', 365);
  else {
    try {
      const res = await fetch(
        `https://min-api.cryptocompare.com/data/v2/histoday?fsym=${encodeURIComponent(
          asset.symbol.toUpperCase()
        )}&tsym=USD&allData=true`,
        { signal: AbortSignal.timeout(7000) }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          Data?: {
            Data?: Array<{
              time: number;
              open?: number;
              high?: number;
              low?: number;
              close: number;
              volumeto: number;
            }>;
          };
        };
        const rows = (json?.Data?.Data ?? []).filter((r) => Number.isFinite(r.close) && r.close > 0);
        if (rows.length >= 10) {
          series = {
            timestamps: rows.map((r) => r.time * 1000),
            opens: rows.map((r) => (Number.isFinite(r.open) && Number(r.open) > 0 ? Number(r.open) : r.close)),
            highs: rows.map((r) => (Number.isFinite(r.high) && Number(r.high) > 0 ? Number(r.high) : r.close)),
            lows: rows.map((r) => (Number.isFinite(r.low) && Number(r.low) > 0 ? Number(r.low) : r.close)),
            closes: rows.map((r) => r.close),
            volumes: rows.map((r) => r.volumeto ?? 0),
            fetchedAt: Date.now(),
          };
        }
      }
    } catch {
      // fallback to Binance 1w
    }
    if (!series) {
      series = await fetchLocalKlines(pair, '1w', 1000);
    }
  }

  if (!series) {
    try {
      const days =
        range === 'live' || range === '15m' || range === '24h'
          ? 1
          : range === '1h' || range === '7d'
          ? 7
          : range === '4h' || range === '30d'
          ? 30
          : range === '90d'
          ? 90
          : 365;
      const res = await fetch(
        `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(
          asset.id
        )}/market_chart?vs_currency=usd&days=${days}`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          prices?: [number, number][];
          total_volumes?: [number, number][];
        };
        if (Array.isArray(json.prices) && json.prices.length >= 10) {
          series = {
            timestamps: json.prices.map((p) => p[0]),
            closes: json.prices.map((p) => p[1]),
            volumes: Array.isArray(json.total_volumes)
              ? json.total_volumes.map((v) => v[1])
              : json.prices.map(() => 1),
            fetchedAt: Date.now(),
          };
        }
      }
    } catch {
      // ignore
    }
  }

  if (series) {
    if (series.closes.length > 380) {
      const maxPoints = 380;
      const bucketSize = series.closes.length / maxPoints;
      const timestamps: number[] = [];
      const opens: number[] = [];
      const highs: number[] = [];
      const lows: number[] = [];
      const closes: number[] = [];
      const volumes: number[] = [];
      for (let i = 0; i < maxPoints; i++) {
        const startIdx = Math.floor(i * bucketSize);
        const endIdx = Math.min(
          series.closes.length - 1,
          Math.max(startIdx, Math.floor((i + 1) * bucketSize) - 1)
        );
        const firstOpen = series.opens?.[startIdx] ?? series.closes[startIdx];
        const lastClose = series.closes[endIdx];
        let hi = series.highs?.[startIdx] ?? series.closes[startIdx];
        let lo = series.lows?.[startIdx] ?? series.closes[startIdx];
        let vol = 0;
        for (let j = startIdx; j <= endIdx; j++) {
          const ch = series.highs?.[j] ?? series.closes[j];
          const cl = series.lows?.[j] ?? series.closes[j];
          if (ch > hi) hi = ch;
          if (cl < lo) lo = cl;
          vol += series.volumes[j] ?? 0;
        }
        timestamps.push(series.timestamps[endIdx]);
        opens.push(firstOpen);
        highs.push(Math.max(hi, firstOpen, lastClose));
        lows.push(Math.min(lo, firstOpen, lastClose));
        closes.push(lastClose);
        volumes.push(vol);
      }
      series = { timestamps, opens, highs, lows, closes, volumes, fetchedAt: series.fetchedAt };
    }
    localSeriesCache.set(key, series);
    return series;
  }
  return cached ?? null;
}

async function fetchLocalCoinbaseSpot(symbol: string): Promise<number | null> {
  try {
    const res = await fetch(
      `https://api.coinbase.com/v2/prices/${encodeURIComponent(symbol.toUpperCase())}-USD/spot`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (res.ok) {
      const json = (await res.json()) as { data?: { amount?: string } };
      const p = Number(json?.data?.amount);
      if (Number.isFinite(p) && p > 0) return p;
    }
  } catch {
    // ignore
  }
  return null;
}

async function fetchLocalCoinGeckoSimplePrices(
  ids: string[]
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const validIds = Array.from(new Set(ids.filter(Boolean)));
  if (validIds.length === 0) return map;
  try {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(
        validIds.join(',')
      )}&vs_currencies=usd`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (res.ok) {
      const json = (await res.json()) as Record<string, { usd?: number }>;
      for (const id of validIds) {
        const p = Number(json?.[id]?.usd);
        if (Number.isFinite(p) && p > 0) map.set(id, p);
      }
    }
  } catch {
    // ignore
  }
  return map;
}

function getLocalTrackedAssets(store: LocalStore): WatchlistAsset[] {
  const map = new Map<string, WatchlistAsset>();
  for (const w of store.watchlist) map.set(w.id, w);
  for (const tx of store.transactions) {
    if (!map.has(tx.coinId)) {
      map.set(tx.coinId, {
        id: tx.coinId,
        symbol: tx.symbol.toUpperCase(),
        name: tx.name,
        binanceSymbol: `${tx.symbol.toUpperCase()}USDT`,
        addedAt: tx.timestamp,
      });
    }
  }
  for (const trig of store.priceTriggers) {
    if (!map.has(trig.coinId)) {
      map.set(trig.coinId, {
        id: trig.coinId,
        symbol: trig.symbol.toUpperCase(),
        name: trig.name,
        binanceSymbol: `${trig.symbol.toUpperCase()}USDT`,
        addedAt: trig.createdAt,
      });
    }
  }
  return Array.from(map.values());
}

async function fetchLocalMarketSnapshots(
  assets: WatchlistAsset[],
  forceRefresh = false
): Promise<Record<string, MarketSnapshot>> {
  const now = Date.now();
  const result: Record<string, MarketSnapshot> = {};
  if (assets.length === 0) return result;

  if (!forceRefresh) {
    let allFresh = true;
    for (const a of assets) {
      const c = localSnapshotCache.get(a.id);
      if (c && now - c.fetchedAt < 4_500) {
        result[a.id] = c.data;
      } else {
        allFresh = false;
      }
    }
    if (allFresh && Object.keys(result).length === assets.length) {
      return result;
    }
  }

  const pairs = assets.map((a) => a.binanceSymbol || `${a.symbol.toUpperCase()}USDT`);
  const binanceMap = await fetchLocalBinance24hr(pairs);
  const missingCgIds = assets
    .filter((a) => {
      const pair = a.binanceSymbol || `${a.symbol.toUpperCase()}USDT`;
      const bData = binanceMap.get(pair);
      return !bData || !Number(bData.lastPrice);
    })
    .map((a) => a.id);
  const cgSimpleMap =
    missingCgIds.length > 0 ? await fetchLocalCoinGeckoSimplePrices(missingCgIds) : new Map<string, number>();

  await Promise.all(
    assets.map(async (asset) => {
      const pair = asset.binanceSymbol || `${asset.symbol.toUpperCase()}USDT`;
      const bData = binanceMap.get(pair);
      const series = await fetchLocalSeriesForAsset(asset, '7d');

      let priceUsd = bData ? Number(bData.lastPrice) : 0;
      let dataSource = bData ? 'Binance Spot' : 'Coinbase Spot';
      if (!priceUsd || !Number.isFinite(priceUsd)) {
        const cb = await fetchLocalCoinbaseSpot(asset.symbol);
        if (cb) {
          priceUsd = cb;
          dataSource = 'Coinbase Spot';
        }
      }
      if (!priceUsd || !Number.isFinite(priceUsd)) {
        const cg = cgSimpleMap.get(asset.id);
        if (cg) {
          priceUsd = cg;
          dataSource = 'CoinGecko';
        }
      }
      if ((!priceUsd || !Number.isFinite(priceUsd)) && series?.closes.length) {
        priceUsd = series.closes[series.closes.length - 1];
      }

      const prevCached = localSnapshotCache.get(asset.id)?.data;
      if (!priceUsd && prevCached) {
        result[asset.id] = prevCached;
        return;
      }

      const closes = series ? [...series.closes] : priceUsd ? [priceUsd] : [];
      if (priceUsd > 0 && closes.length > 0) closes[closes.length - 1] = priceUsd;

      const indicators = computeTechnicalIndicators(closes, series?.volumes);
      const first7d = closes[0] ?? priceUsd;
      const computed7dPct =
        first7d > 0 && priceUsd > 0 ? ((priceUsd - first7d) / first7d) * 100 : 0;
      const prev1hPrice = closes.length >= 2 ? closes[closes.length - 2] : priceUsd;
      const computed1hPct =
        prev1hPrice > 0 && priceUsd > 0 ? ((priceUsd - prev1hPrice) / prev1hPrice) * 100 : 0;

      const change24hPct = bData ? Number(bData.priceChangePercent) : 0;
      const snap: MarketSnapshot = {
        id: asset.id,
        symbol: asset.symbol,
        name: asset.name,
        priceUsd: priceUsd || 0,
        change1hPct: Number(computed1hPct.toFixed(2)),
        change24hPct: Number(change24hPct.toFixed(2)),
        change7dPct: Number(computed7dPct.toFixed(2)),
        high24hUsd: bData ? Number(bData.highPrice) : priceUsd * 1.02,
        low24hUsd: bData ? Number(bData.lowPrice) : priceUsd * 0.98,
        volume24hUsd: bData ? Number(bData.quoteVolume) : 0,
        marketCapUsd: 0,
        sparkline7d: closes.slice(-42),
        indicators,
        updatedAt: new Date().toISOString(),
        dataSource,
      };

      localSnapshotCache.set(asset.id, { data: snap, fetchedAt: now });
      result[asset.id] = snap;
    })
  );

  return result;
}

function computeLocalPortfolioSummary(
  store: LocalStore,
  snapshots: Record<string, MarketSnapshot>
): PortfolioSummary {
  const chronological = [...store.transactions].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );

  const byCoin = new Map<
    string,
    {
      coinId: string;
      symbol: string;
      name: string;
      quantity: number;
      remainingCostBasisUsd: number;
      realizedPnlUsd: number;
      totalInvestedUsd: number;
      totalBoughtQty: number;
      totalSoldQty: number;
      totalGainedQty: number;
      lastTxPriceUsd: number;
    }
  >();

  for (const tx of chronological) {
    let acc = byCoin.get(tx.coinId);
    if (!acc) {
      acc = {
        coinId: tx.coinId,
        symbol: tx.symbol,
        name: tx.name,
        quantity: 0,
        remainingCostBasisUsd: 0,
        realizedPnlUsd: 0,
        totalInvestedUsd: 0,
        totalBoughtQty: 0,
        totalSoldQty: 0,
        totalGainedQty: 0,
        lastTxPriceUsd: 0,
      };
      byCoin.set(tx.coinId, acc);
    }

    const qty = Math.max(0, Number(tx.quantity) || 0);
    const price = Math.max(0, Number(tx.pricePerCoinUsd) || 0);
    const fee = Math.max(0, Number(tx.feeUsd) || 0);

    if (tx.type !== 'ganho' && price > 0) {
      acc.lastTxPriceUsd = price;
    }

    if (tx.type === 'compra') {
      const cost = qty * price + fee;
      acc.quantity += qty;
      acc.remainingCostBasisUsd += cost;
      acc.totalInvestedUsd += cost;
      acc.totalBoughtQty += qty;
    } else if (tx.type === 'ganho') {
      acc.quantity += qty;
      acc.totalGainedQty += qty;
    } else if (tx.type === 'venda') {
      const soldQty = Math.min(qty, acc.quantity > 0 ? acc.quantity : qty);
      const avgCost = acc.quantity > 0 ? acc.remainingCostBasisUsd / acc.quantity : 0;
      const costRemoved = avgCost * soldQty;
      const proceeds = soldQty * price - fee;
      acc.realizedPnlUsd += proceeds - costRemoved;
      acc.quantity = Math.max(0, acc.quantity - soldQty);
      acc.remainingCostBasisUsd = Math.max(0, acc.remainingCostBasisUsd - costRemoved);
      acc.totalSoldQty += soldQty;
    }
  }

  let totalValueUsd = 0;
  let totalCostBasisUsd = 0;
  let totalRealizedPnlUsd = 0;
  let prev24hPortfolioValueUsd = 0;
  const rawHoldings: PortfolioHolding[] = [];

  for (const acc of byCoin.values()) {
    const snap = snapshots[acc.coinId];
    const currentPriceUsd =
      snap?.priceUsd && snap.priceUsd > 0 ? snap.priceUsd : acc.lastTxPriceUsd;
    const currentValueUsd = acc.quantity * currentPriceUsd;
    const avgBuyPriceUsd =
      acc.quantity > 0 ? acc.remainingCostBasisUsd / acc.quantity : 0;
    const unrealizedPnlUsd = currentValueUsd - acc.remainingCostBasisUsd;
    const unrealizedPnlPct =
      acc.remainingCostBasisUsd > 0
        ? (unrealizedPnlUsd / acc.remainingCostBasisUsd) * 100
        : currentValueUsd > 0
        ? 100
        : 0;
    const totalPnlUsd = unrealizedPnlUsd + acc.realizedPnlUsd;
    const baseForTotalPct =
      acc.totalInvestedUsd > 0 ? acc.totalInvestedUsd : acc.remainingCostBasisUsd;
    const totalPnlPct =
      baseForTotalPct > 0
        ? (totalPnlUsd / baseForTotalPct) * 100
        : currentValueUsd > 0
        ? 100
        : 0;

    if (acc.quantity > 0) {
      totalValueUsd += currentValueUsd;
      totalCostBasisUsd += acc.remainingCostBasisUsd;
      const change24hRatio = (snap?.change24hPct ?? 0) / 100;
      const price24hAgo =
        change24hRatio > -0.99 ? currentPriceUsd / (1 + change24hRatio) : currentPriceUsd;
      prev24hPortfolioValueUsd += acc.quantity * price24hAgo;
    }
    totalRealizedPnlUsd += acc.realizedPnlUsd;

    if (acc.quantity > 0 || acc.totalSoldQty > 0) {
      rawHoldings.push({
        coinId: acc.coinId,
        symbol: acc.symbol,
        name: acc.name,
        quantity: acc.quantity,
        avgBuyPriceUsd,
        costBasisUsd: acc.remainingCostBasisUsd,
        currentPriceUsd,
        currentValueUsd,
        unrealizedPnlUsd,
        unrealizedPnlPct: Number(unrealizedPnlPct.toFixed(2)),
        realizedPnlUsd: acc.realizedPnlUsd,
        totalPnlUsd,
        totalPnlPct: Number(totalPnlPct.toFixed(2)),
        allocationPct: 0,
        totalBoughtQty: acc.totalBoughtQty,
        totalSoldQty: acc.totalSoldQty,
        totalGainedQty: acc.totalGainedQty,
      });
    }
  }

  const holdings = rawHoldings
    .map((h) => ({
      ...h,
      allocationPct:
        totalValueUsd > 0
          ? Number(((h.currentValueUsd / totalValueUsd) * 100).toFixed(2))
          : 0,
    }))
    .sort((a, b) => b.currentValueUsd - a.currentValueUsd);

  const activeHoldings = holdings.filter((h) => h.quantity > 0 || h.totalSoldQty > 0);
  const sortedByPnl = [...activeHoldings].sort((a, b) => b.totalPnlUsd - a.totalPnlUsd);
  const bestPerformer = sortedByPnl[0] ?? null;
  const worstPerformer =
    sortedByPnl.length > 1
      ? sortedByPnl[sortedByPnl.length - 1]
      : sortedByPnl[0] && sortedByPnl[0].totalPnlUsd < 0
      ? sortedByPnl[0]
      : null;

  const allTimeProfitUsd = totalValueUsd - totalCostBasisUsd + totalRealizedPnlUsd;
  const totalCapitalEverInvested = chronological
    .filter((t) => t.type === 'compra')
    .reduce((acc, t) => acc + t.quantity * t.pricePerCoinUsd + (t.feeUsd || 0), 0);

  const allTimeProfitPct =
    totalCapitalEverInvested > 0
      ? (allTimeProfitUsd / totalCapitalEverInvested) * 100
      : totalValueUsd > 0
      ? 100
      : 0;

  const change24hUsd = totalValueUsd - prev24hPortfolioValueUsd;
  const change24hPct =
    prev24hPortfolioValueUsd > 0 ? (change24hUsd / prev24hPortfolioValueUsd) * 100 : 0;

  return {
    name: store.portfolioName,
    totalValueUsd: Number(totalValueUsd.toFixed(2)),
    totalCostBasisUsd: Number(totalCostBasisUsd.toFixed(2)),
    allTimeProfitUsd: Number(allTimeProfitUsd.toFixed(2)),
    allTimeProfitPct: Number(allTimeProfitPct.toFixed(2)),
    change24hUsd: Number(change24hUsd.toFixed(2)),
    change24hPct: Number(change24hPct.toFixed(2)),
    holdings,
    transactions: [...store.transactions].sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    ),
    bestPerformer,
    worstPerformer,
  };
}

function evaluateLocalAlerts(store: LocalStore, snapshots: Record<string, MarketSnapshot>) {
  const nowIso = new Date().toISOString();
  let updated = false;
  for (const alert of store.alerts) {
    const snap = snapshots[alert.coinId];
    if (!snap || snap.priceUsd <= 0 || alert.priceAtSignalUsd <= 0) continue;
    const rawReturnPct =
      ((snap.priceUsd - alert.priceAtSignalUsd) / alert.priceAtSignalUsd) * 100;
    alert.evaluatedReturnPct = Number(rawReturnPct.toFixed(2));
    alert.evaluatedAt = nowIso;

    if (alert.action === 'COMPRAR') {
      if (rawReturnPct >= 1.2 || snap.priceUsd >= alert.targetPriceUsd) alert.outcome = 'acerto';
      else if (rawReturnPct <= -2.0 || snap.priceUsd <= alert.stopLossUsd) alert.outcome = 'erro';
      else alert.outcome = (Date.now() - new Date(alert.createdAt).getTime()) / 3600_000 > 12 ? 'neutro' : 'em_aberto';
      updated = true;
    } else if (alert.action === 'VENDER') {
      if (rawReturnPct <= -1.2 || snap.priceUsd <= alert.targetPriceUsd) alert.outcome = 'acerto';
      else if (rawReturnPct >= 2.0 || snap.priceUsd >= alert.stopLossUsd) alert.outcome = 'erro';
      else alert.outcome = (Date.now() - new Date(alert.createdAt).getTime()) / 3600_000 > 12 ? 'neutro' : 'em_aberto';
      updated = true;
    } else {
      const ageHours = (Date.now() - new Date(alert.createdAt).getTime()) / 3600_000;
      alert.outcome =
        ageHours >= 2 ? (Math.abs(rawReturnPct) <= 2.2 ? 'acerto' : 'neutro') : 'em_aberto';
      updated = true;
    }
  }
  if (updated) saveLocalStore(store);
}

export function computePortfolioSummaryFromData(
  portfolioName: string,
  transactions: PortfolioTransaction[],
  snapshots: Record<string, MarketSnapshot>
): PortfolioSummary {
  const storeLike = {
    portfolioName,
    transactions,
  } as LocalStore;
  return computeLocalPortfolioSummary(storeLike, snapshots);
}

export function getAccuracyStatsFromAlerts(alerts: SignalAlert[]) {
  const storeLike = { alerts } as LocalStore;
  return getLocalAccuracyStats(storeLike);
}

export function evaluateCloudAlertsAndTriggers(
  params: {
    alerts: SignalAlert[];
    triggers: PriceTrigger[];
    settings: AppSettings;
    snapshots: Record<string, MarketSnapshot>;
    usdBrlRate: number;
  }
): {
  updatedTriggers: PriceTrigger[];
  newAlerts: SignalAlert[];
  evaluatedAlerts: Array<{
    id: string;
    outcome: SignalAlert['outcome'];
    evaluatedReturnPct: number;
    evaluatedAt: string;
  }>;
  pendingWhatsApps: Array<{ triggerId: string; text: string; metadata: unknown }>;
  pendingTelegrams: Array<{ triggerId: string; text: string }>;
} {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const evaluatedAlerts: Array<{
    id: string;
    outcome: SignalAlert['outcome'];
    evaluatedReturnPct: number;
    evaluatedAt: string;
  }> = [];

  for (const alert of params.alerts) {
    const snap = params.snapshots[alert.coinId];
    if (!snap || snap.priceUsd <= 0 || alert.priceAtSignalUsd <= 0) continue;
    const rawReturnPct = Number(
      (((snap.priceUsd - alert.priceAtSignalUsd) / alert.priceAtSignalUsd) * 100).toFixed(2)
    );
    let nextOutcome: SignalAlert['outcome'] = alert.outcome;
    if (alert.action === 'COMPRAR') {
      if (rawReturnPct >= 1.2 || snap.priceUsd >= alert.targetPriceUsd) nextOutcome = 'acerto';
      else if (rawReturnPct <= -2.0 || snap.priceUsd <= alert.stopLossUsd) nextOutcome = 'erro';
      else nextOutcome = (nowMs - new Date(alert.createdAt).getTime()) / 3600_000 > 12 ? 'neutro' : 'em_aberto';
    } else if (alert.action === 'VENDER') {
      if (rawReturnPct <= -1.2 || snap.priceUsd <= alert.targetPriceUsd) nextOutcome = 'acerto';
      else if (rawReturnPct >= 2.0 || snap.priceUsd >= alert.stopLossUsd) nextOutcome = 'erro';
      else nextOutcome = (nowMs - new Date(alert.createdAt).getTime()) / 3600_000 > 12 ? 'neutro' : 'em_aberto';
    } else {
      const ageHours = (nowMs - new Date(alert.createdAt).getTime()) / 3600_000;
      nextOutcome =
        ageHours >= 2 ? (Math.abs(rawReturnPct) <= 2.2 ? 'acerto' : 'neutro') : 'em_aberto';
    }

    if (
      nextOutcome !== alert.outcome ||
      alert.evaluatedReturnPct === undefined ||
      Math.abs((alert.evaluatedReturnPct ?? 0) - rawReturnPct) >= 0.5
    ) {
      evaluatedAlerts.push({
        id: alert.id,
        outcome: nextOutcome,
        evaluatedReturnPct: rawReturnPct,
        evaluatedAt: nowIso,
      });
    }
  }

  const updatedTriggers: PriceTrigger[] = [];
  const newAlerts: SignalAlert[] = [];
  const pendingWhatsApps: Array<{ triggerId: string; text: string; metadata: unknown }> = [];
  const pendingTelegrams: Array<{ triggerId: string; text: string }> = [];

  for (const original of params.triggers) {
    const snap = params.snapshots[original.coinId];
    if (!snap || snap.priceUsd <= 0) continue;
    const price = snap.priceUsd;
    const trig = { ...original };
    let changed = false;

    if (
      (trig.conditionType === 'queda_pct' || trig.conditionType === 'alta_pct') &&
      trig.referencePriceUsd <= 0
    ) {
      trig.referencePriceUsd = price;
      changed = true;
    }

    if (trig.enabled) {
      let cooldownOk = true;
      if (trig.repeatMode === 'continuo' && trig.lastTriggeredAt) {
        const elapsedMin = (nowMs - new Date(trig.lastTriggeredAt).getTime()) / 60_000;
        if (elapsedMin < Math.max(1, trig.cooldownMinutes || 60)) {
          cooldownOk = false;
        }
      }

      if (cooldownOk) {
        let fired = false;
        let movePct: number | undefined;
        if (trig.conditionType === 'queda_pct' && trig.referencePriceUsd > 0) {
          const drop = ((trig.referencePriceUsd - price) / trig.referencePriceUsd) * 100;
          movePct = -drop;
          if (drop >= trig.targetValue) fired = true;
        } else if (trig.conditionType === 'alta_pct' && trig.referencePriceUsd > 0) {
          const rise = ((price - trig.referencePriceUsd) / trig.referencePriceUsd) * 100;
          movePct = rise;
          if (rise >= trig.targetValue) fired = true;
        } else if (trig.conditionType === 'abaixo_preco' && price <= trig.targetValue) {
          fired = true;
        } else if (trig.conditionType === 'acima_preco' && price >= trig.targetValue) {
          fired = true;
        }

        if (fired) {
          const prevRef = trig.referencePriceUsd;
          trig.lastTriggeredAt = nowIso;
          trig.lastTriggeredPriceUsd = price;
          trig.triggerCount = (trig.triggerCount || 0) + 1;
          if (trig.repeatMode === 'uma_vez') trig.enabled = false;
          else if (trig.conditionType === 'queda_pct' || trig.conditionType === 'alta_pct') {
            trig.referencePriceUsd = price;
          }
          const wantWhatsApp = Boolean(trig.sendWhatsApp);
          const wantTelegram = Boolean(trig.sendTelegram);
          const waReady = Boolean(params.settings.whatsapp?.enabled);
          const tgReady = Boolean(
            params.settings.telegram?.enabled &&
              params.settings.telegram?.botToken?.trim() &&
              params.settings.telegram?.chatId?.trim()
          );

          if ((wantWhatsApp && !waReady) && (!wantTelegram || !tgReady)) {
            trig.lastDeliveryStatus = wantTelegram && !wantWhatsApp ? 'sem_canal' : 'sem_whatsapp';
            trig.lastDeliveryError =
              wantTelegram && wantWhatsApp
                ? 'WhatsApp e Telegram não configurados'
                : wantTelegram
                ? 'Telegram não configurado'
                : 'WhatsApp não configurado';
          } else if (wantTelegram && !tgReady && !wantWhatsApp) {
            trig.lastDeliveryStatus = 'sem_canal';
            trig.lastDeliveryError = 'Telegram não configurado';
          }
          changed = true;

          const mappedAction: SignalAction =
            trig.actionHint === 'COMPRAR'
              ? 'COMPRAR'
              : trig.actionHint === 'VENDER'
              ? 'VENDER'
              : 'ESPERAR';

          newAlerts.push({
            id: `trig_al_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
            coinId: trig.coinId,
            symbol: trig.symbol,
            name: trig.name,
            action: mappedAction,
            confidence: 100,
            priceAtSignalUsd: price,
            targetPriceUsd: mappedAction === 'VENDER' ? price * 0.94 : price * 1.06,
            stopLossUsd: mappedAction === 'VENDER' ? price * 1.04 : price * 0.95,
            headline: `Gatilho atingido: ${trig.symbol} — ${trig.actionHint}`,
            reason:
              trig.note ||
              `Preço atingiu US$ ${price.toFixed(4)} (${
                movePct !== undefined
                  ? `${movePct.toFixed(2)}%`
                  : `ref. US$ ${prevRef.toFixed(4)}`
              }).`,
            createdAt: nowIso,
            read: false,
            outcome: 'em_aberto',
          });

          if (wantWhatsApp && waReady) {
            const msg = `*RD Crypto — Gatilho Disparado*\nAtivo: ${trig.name} (${trig.symbol})\nPreço: US$ ${price.toFixed(4)} (R$ ${(price * params.usdBrlRate).toFixed(2)})\nAção: ${trig.actionHint}${trig.note ? `\nObs: ${trig.note}` : ''}`;
            pendingWhatsApps.push({
              triggerId: trig.id,
              text: msg,
              metadata: { trig },
            });
          }

          if (wantTelegram && tgReady) {
            const msg = `*RD Crypto — Gatilho Disparado (24h)*\nAtivo: ${trig.name} (${trig.symbol})\nPreço atual: US$ ${price.toFixed(4)} (R$ ${(price * params.usdBrlRate).toFixed(2)})\nAção planejada: ${trig.actionHint}${trig.note ? `\nObservação: ${trig.note}` : ''}`;
            pendingTelegrams.push({
              triggerId: trig.id,
              text: msg,
            });
          }
        }
      }
    }

    if (changed) updatedTriggers.push(trig);
  }

  return {
    updatedTriggers,
    newAlerts,
    evaluatedAlerts,
    pendingWhatsApps,
    pendingTelegrams,
  };
}

function getLocalAccuracyStats(store: LocalStore) {
  const evaluated = store.alerts.filter((a) => a.outcome !== 'em_aberto');
  const hits = evaluated.filter((a) => a.outcome === 'acerto').length;
  const neutrals = evaluated.filter((a) => a.outcome === 'neutro').length;
  const misses = evaluated.filter((a) => a.outcome === 'erro').length;
  const decisive = hits + misses;
  return {
    totalEvaluated: evaluated.length,
    hits,
    neutrals,
    misses,
    accuracyPct: decisive > 0 ? Math.round((hits / decisive) * 100) : null,
  };
}

function analyzeAssetLocally(
  asset: WatchlistAsset,
  snap: MarketSnapshot,
  cycleId: string,
  holding?: PortfolioHolding
): AIAnalysisResult {
  const ind = snap.indicators;
  const price = snap.priceUsd || 1;
  const chg7d = snap.change7dPct ?? 0;
  let score = 0;

  if (ind.rsi14 <= 35) score += 2.2;
  else if (ind.rsi14 <= 45) score += 1.2;
  else if (ind.rsi14 > 70) score -= 2.2;

  if (ind.emaTrend === 'alta' && chg7d > 3) score += 1.5;
  else if (ind.emaTrend === 'alta') score += 0.75;

  if (ind.macdTrend === 'bullish') score += 1;

  if (ind.bollingerPercentB <= 25) score += 1;
  else if (ind.bollingerPercentB >= 88 && ind.rsi14 > 70) score -= 1;

  let rawAction: SignalAction = 'ESPERAR';
  if (score >= 1.5) rawAction = 'COMPRAR';
  else if (ind.rsi14 > 70 && ind.emaTrend === 'alta' && chg7d > 3 && score <= -1.0) {
    rawAction = 'VENDER';
  }

  const rawHeadline =
    rawAction === 'COMPRAR'
      ? `${asset.symbol} em região favorável de acumulação / preço médio`
      : rawAction === 'VENDER'
      ? `${asset.symbol} em forte alta sobrecomprada (RSI ${ind.rsi14.toFixed(1)}) — venda parcial`
      : `${asset.symbol} em consolidação — manter posição (HODL)`;

  const rawThesis = `Leitura quantitativa ao vivo indica variação de 7d em ${chg7d.toFixed(
    1
  )}%, RSI(14) em ${ind.rsi14.toFixed(1)}, tendência EMA de ${ind.emaTrend} e MACD ${
    ind.macdTrend === 'bullish'
      ? 'positivo'
      : ind.macdTrend === 'bearish'
      ? 'negativo'
      : 'neutro'
  }, com banda de Bollinger em ${ind.bollingerPercentB.toFixed(0)}%.`;

  let rawPortfolioAdvice =
    'Você ainda não possui posição aberta neste ativo. Considere aportes fracionados apenas em zonas de suporte ou sobrevenda.';
  if (holding && holding.quantity > 0) {
    if (holding.unrealizedPnlPct >= 8 && rawAction === 'VENDER') {
      rawPortfolioAdvice = `Sua posição tem lucro de ${holding.unrealizedPnlPct.toFixed(
        1
      )}% sobre o preço médio com RSI acima de 70. Momento favorável para realizar lucro parcial e proteger ganhos.`;
    } else if (ind.rsi14 <= 45) {
      rawPortfolioAdvice = `RSI em ${ind.rsi14.toFixed(1)} (${holding.unrealizedPnlPct.toFixed(
        1
      )}% vs preço médio). Política HODL bloqueia venda na baixa e favorece acumulação gradual para reduzir o preço médio.`;
    } else {
      rawPortfolioAdvice = `Você detém ${holding.quantity.toLocaleString('pt-BR', {
        maximumFractionDigits: 6,
      })} ${holding.symbol} (${holding.unrealizedPnlPct >= 0 ? '+' : ''}${holding.unrealizedPnlPct.toFixed(
        1
      )}%). Mantenha a posição (HODL) e evite realizar prejuízo durante oscilações.`;
    }
  }

  const protectedVerdict = applyPortfolioProtectionPolicy({
    rawAction,
    snap,
    holding,
    headline: rawHeadline,
    thesis: rawThesis,
    portfolioAdvice: rawPortfolioAdvice,
  });

  const action = protectedVerdict.action;
  const confidence = Math.min(92, Math.max(56, Math.round(60 + Math.abs(score) * 7)));
  const entryLow = Math.min(price * 0.992, Math.max(ind.supportLevel, price * 0.96));
  const entryHigh = Math.max(entryLow, price * 1.005);
  const targetPriceUsd =
    action === 'VENDER'
      ? Math.min(price * 0.95, Math.max(ind.supportLevel, price * 0.91))
      : Math.max(price * 1.045, ind.resistanceLevel);
  const stopLossUsd =
    action === 'VENDER' ? price * 1.035 : Math.min(price * 0.955, ind.supportLevel * 0.985);

  return {
    coinId: asset.id,
    symbol: asset.symbol,
    action,
    confidence,
    horizon: 'curto_prazo',
    riskLevel: ind.volatilityPct > 3.5 ? 'elevado' : ind.volatilityPct < 1.5 ? 'baixo' : 'moderado',
    headline: protectedVerdict.headline,
    thesis: protectedVerdict.thesis,
    entryZoneLowUsd: entryLow,
    entryZoneHighUsd: entryHigh,
    targetPriceUsd,
    stopLossUsd,
    technicalFactors: [
      `RSI (14) medido em ${ind.rsi14.toFixed(1)}`,
      `Tendência EMA9/EMA21 classificada como ${ind.emaTrend} (7d: ${chg7d.toFixed(2)}%)`,
      `Bollinger %B em ${ind.bollingerPercentB.toFixed(1)}% com volatilidade de ${ind.volatilityPct.toFixed(2)}%`,
    ],
    riskFactors: [
      `Perda do suporte em US$ ${ind.supportLevel.toFixed(4)} requer gestão de aportes graduais`,
      `Mudanças bruscas de liquidez no Bitcoin podem impactar ${asset.symbol}`,
    ],
    selfLearningNote:
      'Análise quantitativa contínua executada com política HODL de proteção ao patrimônio (vendas bloqueadas em quedas/sobrevenda).',
    portfolioAdvice: protectedVerdict.portfolioAdvice,
    analyzedAt: new Date().toISOString(),
    priceAtAnalysisUsd: price,
    cycleId,
  };
}

let localNextStudyAt: string | null = null;

function ensureLocalNextStudyAt(settings: AppSettings, reset = false): string | null {
  if (!settings.autoStudyEnabled) {
    localNextStudyAt = null;
    return null;
  }
  if (reset || !localNextStudyAt || new Date(localNextStudyAt).getTime() <= Date.now()) {
    localNextStudyAt = new Date(
      Date.now() + Math.max(1, settings.intervalMinutes) * 60_000
    ).toISOString();
  }
  return localNextStudyAt;
}

async function sendLocalWhatsAppMessage(
  whatsapp: WhatsAppSettings,
  text: string,
  metadata?: unknown
): Promise<{ ok: boolean; error?: string; opaqueStatic?: boolean }> {
  const phoneDigits = normalizeWhatsAppPhone(whatsapp.phoneNumber).digits;
  if (whatsapp.provider === 'callmebot') {
    const apiKey = whatsapp.callMeBotApiKey.trim();
    if (phoneDigits.length < 11 || !apiKey) {
      return {
        ok: false,
        error: 'Configure o número com DDI + DDD (ex: +5538991292495) e a API Key do CallMeBot.',
      };
    }
    if (looksLikePhoneInsteadOfCallMeBotKey(whatsapp.phoneNumber, apiKey)) {
      return {
        ok: false,
        error:
          'O campo "CallMeBot API Key" contém um número de telefone, não a API Key. Envie "I allow callmebot to send me messages" para +34 644 71 81 99 no WhatsApp e cole aqui o código curto recebido.',
      };
    }

    const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(
      phoneDigits
    )}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(apiKey)}`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const body = await res.text().catch(() => '');
      if (!res.ok || isCallMeBotBodyError(body)) {
        return { ok: false, error: formatCallMeBotError(body, res.status) };
      }
      return { ok: true };
    } catch {
      // Browser CORS blocks reading CallMeBot response on pure static hosts without /api serverless relay.
      // Dispatch via no-cors GET so CallMeBot still receives the delivery request over HTTPS.
      try {
        await fetch(url, { mode: 'no-cors', signal: AbortSignal.timeout(8000) });
        return { ok: true, opaqueStatic: true };
      } catch {
        return {
          ok: false,
          error:
            'Não foi possível conectar ao CallMeBot pelo navegador. Verifique sua conexão ou use um gateway REST.',
        };
      }
    }
  }

  if (whatsapp.provider === 'webhook_rest') {
    if (!whatsapp.customWebhookUrl.trim().startsWith('http')) {
      return { ok: false, error: 'Informe uma URL válida para o gateway WhatsApp.' };
    }
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const token = whatsapp.customWebhookToken.trim();
      if (token) {
        headers['apikey'] = token;
        headers['Authorization'] = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
      }
      const res = await fetch(whatsapp.customWebhookUrl.trim(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          number: phoneDigits || undefined,
          phone: phoneDigits || undefined,
          text,
          message: text,
          source: 'RD Crypto',
          metadata,
        }),
      });
      return res.ok ? { ok: true } : { ok: false, error: `Gateway HTTP ${res.status}` };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Erro de rede ao enviar para gateway.' };
    }
  }

  if (whatsapp.provider === 'meta_cloud') {
    if (
      phoneDigits.length < 10 ||
      !whatsapp.metaPhoneNumberId.trim() ||
      !whatsapp.metaAccessToken.trim()
    ) {
      return { ok: false, error: 'Preencha número, Phone Number ID e Access Token da Meta.' };
    }
    try {
      const res = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(
          whatsapp.metaPhoneNumberId.trim()
        )}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${whatsapp.metaAccessToken.trim()}`,
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: phoneDigits,
            type: 'text',
            text: { body: text },
          }),
        }
      );
      return res.ok ? { ok: true } : { ok: false, error: `Meta HTTP ${res.status}` };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Erro ao conectar na Meta Cloud API.' };
    }
  }

  return { ok: false, error: 'Provedor inválido.' };
}

async function evaluateLocalPriceTriggers(
  store: LocalStore,
  snapshots: Record<string, MarketSnapshot>,
  usdBrlRate: number
) {
  if (!store.priceTriggers || store.priceTriggers.length === 0) return;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let updated = false;

  for (const trig of store.priceTriggers) {
    const snap = snapshots[trig.coinId];
    if (!snap || snap.priceUsd <= 0) continue;
    const price = snap.priceUsd;

    if (
      (trig.conditionType === 'queda_pct' || trig.conditionType === 'alta_pct') &&
      trig.referencePriceUsd <= 0
    ) {
      trig.referencePriceUsd = price;
      updated = true;
    }

    if (!trig.enabled) continue;

    if (trig.repeatMode === 'continuo' && trig.lastTriggeredAt) {
      const elapsedMin = (nowMs - new Date(trig.lastTriggeredAt).getTime()) / 60_000;
      if (elapsedMin < Math.max(1, trig.cooldownMinutes || 60)) continue;
    }

    let fired = false;
    let movePct: number | undefined;
    if (trig.conditionType === 'queda_pct' && trig.referencePriceUsd > 0) {
      const drop = ((trig.referencePriceUsd - price) / trig.referencePriceUsd) * 100;
      movePct = -drop;
      if (drop >= trig.targetValue) fired = true;
    } else if (trig.conditionType === 'alta_pct' && trig.referencePriceUsd > 0) {
      const rise = ((price - trig.referencePriceUsd) / trig.referencePriceUsd) * 100;
      movePct = rise;
      if (rise >= trig.targetValue) fired = true;
    } else if (trig.conditionType === 'abaixo_preco' && price <= trig.targetValue) {
      fired = true;
    } else if (trig.conditionType === 'acima_preco' && price >= trig.targetValue) {
      fired = true;
    }

    if (!fired) continue;

    const prevRef = trig.referencePriceUsd;
    trig.lastTriggeredAt = nowIso;
    trig.lastTriggeredPriceUsd = price;
    trig.triggerCount = (trig.triggerCount || 0) + 1;
    if (trig.repeatMode === 'uma_vez') trig.enabled = false;
    else if (trig.conditionType === 'queda_pct' || trig.conditionType === 'alta_pct') {
      trig.referencePriceUsd = price;
    }

    const mappedAction: SignalAction =
      trig.actionHint === 'COMPRAR'
        ? 'COMPRAR'
        : trig.actionHint === 'VENDER'
        ? 'VENDER'
        : 'ESPERAR';

    store.alerts.unshift({
      id: `trig_al_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
      coinId: trig.coinId,
      symbol: trig.symbol,
      name: trig.name,
      action: mappedAction,
      confidence: 100,
      priceAtSignalUsd: price,
      targetPriceUsd: mappedAction === 'VENDER' ? price * 0.94 : price * 1.06,
      stopLossUsd: mappedAction === 'VENDER' ? price * 1.04 : price * 0.95,
      headline: `Gatilho atingido: ${trig.symbol} — ${trig.actionHint}`,
      reason:
        trig.note ||
        `Preço atingiu US$ ${price.toFixed(4)} (${
          movePct !== undefined ? `${movePct.toFixed(2)}%` : `ref. US$ ${prevRef.toFixed(4)}`
        }).`,
      createdAt: nowIso,
      read: false,
      outcome: 'em_aberto',
    });
    store.alerts = store.alerts.slice(0, 120);
    updated = true;

    if (trig.sendWhatsApp || trig.sendTelegram) {
      const sentChannels: string[] = [];
      const errors: string[] = [];
      if (trig.sendWhatsApp && store.settings.whatsapp.enabled) {
        const msg = `*RD Crypto — Gatilho Disparado*\nAtivo: ${trig.name} (${trig.symbol})\nPreço: US$ ${price.toFixed(4)} (R$ ${(price * usdBrlRate).toFixed(2)})\nAção: ${trig.actionHint}${trig.note ? `\nObs: ${trig.note}` : ''}`;
        const r = await sendLocalWhatsAppMessage(store.settings.whatsapp, msg, { trig });
        if (r.ok) sentChannels.push('WhatsApp');
        else errors.push(`WhatsApp: ${r.error || 'Falha'}`);
      }
      if (trig.sendTelegram && store.settings.telegram?.enabled) {
        const tgMsg = `*RD Crypto — Gatilho Disparado (24h)*\nAtivo: ${trig.name} (${trig.symbol})\nPreço atual: US$ ${price.toFixed(4)} (R$ ${(price * usdBrlRate).toFixed(2)})\nAção planejada: ${trig.actionHint}${trig.note ? `\nObservação: ${trig.note}` : ''}`;
        const tr = await sendLocalTelegramMessage(store.settings.telegram, tgMsg);
        if (tr.ok) sentChannels.push('Telegram');
        else errors.push(`Telegram: ${tr.error || 'Falha'}`);
      }
      if (sentChannels.length > 0) {
        trig.lastDeliveryStatus = 'enviado';
        trig.lastDeliveryError =
          errors.length > 0
            ? `${sentChannels.join(' + ')} enviado (${errors.join('; ')})`
            : `Enviado via ${sentChannels.join(' e ')}`;
      } else if (errors.length > 0) {
        trig.lastDeliveryStatus = 'falha';
        trig.lastDeliveryError = errors.join(' | ');
      }
    }
  }
  if (updated) saveLocalStore(store);
}

async function buildLocalStatePayload(forceRefresh = false): Promise<AppStatePayload> {
  const store = loadLocalStore();
  const tracked = getLocalTrackedAssets(store);
  const [snapshots, usdBrlRate] = await Promise.all([
    fetchLocalMarketSnapshots(tracked, forceRefresh),
    fetchLocalUsdBrl(forceRefresh),
  ]);
  evaluateLocalAlerts(store, snapshots);
  if (forceRefresh) {
    await evaluateLocalPriceTriggers(store, snapshots, usdBrlRate);
  }

  return {
    watchlist: store.watchlist,
    snapshots,
    analyses: store.analyses,
    alerts: store.alerts,
    triggers: store.priceTriggers,
    studyHistory: store.studyHistory,
    settings: store.settings,
    portfolio: computeLocalPortfolioSummary(store, snapshots),
    usdBrlRate,
    isStudying: false,
    nextStudyAt: ensureLocalNextStudyAt(store.settings, false),
    accuracyStats: getLocalAccuracyStats(store),
  };
}

function runLocalStudy(
  assets?: WatchlistAsset[],
  trigger: 'automatico' | 'manual' | 'novo_ativo' = 'manual',
  snapshots?: Record<string, MarketSnapshot>
): { cycle: StudyCycleSummary; newAlerts: SignalAlert[]; store: LocalStore } {
  const store = loadLocalStore();
  const targetAssets = assets && assets.length > 0 ? assets : store.watchlist;
  const activeSnaps = snapshots ?? {};
  const portfolio = computeLocalPortfolioSummary(store, activeSnaps);
  const newAlerts: SignalAlert[] = [];

  const cycleId = `cyc_${Date.now()}`;
  let buySignals = 0;
  let sellSignals = 0;
  let holdSignals = 0;

  for (const asset of targetAssets) {
    const snap = activeSnaps[asset.id];
    if (!snap) continue;
    const holding = portfolio.holdings.find((h) => h.coinId === asset.id);
    const analysis = analyzeAssetLocally(asset, snap, cycleId, holding);
    const prev = store.analyses[asset.id];
    store.analyses[asset.id] = analysis;

    if (analysis.action === 'COMPRAR') buySignals++;
    else if (analysis.action === 'VENDER') sellSignals++;
    else holdSignals++;

    const actionChanged = !prev || prev.action !== analysis.action;
    if (
      analysis.action !== 'ESPERAR' &&
      analysis.confidence >= store.settings.minConfidenceForAlert &&
      (actionChanged || trigger === 'manual' || trigger === 'novo_ativo')
    ) {
      const alert: SignalAlert = {
        id: `al_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        coinId: asset.id,
        symbol: asset.symbol,
        name: asset.name,
        action: analysis.action,
        confidence: analysis.confidence,
        priceAtSignalUsd: snap.priceUsd,
        targetPriceUsd: analysis.targetPriceUsd,
        stopLossUsd: analysis.stopLossUsd,
        headline: analysis.headline,
        reason: analysis.thesis,
        createdAt: new Date().toISOString(),
        read: false,
        outcome: 'em_aberto',
      };
      store.alerts.unshift(alert);
      newAlerts.push(alert);
    }
  }

  store.alerts = store.alerts.slice(0, 80);
  const stats = getLocalAccuracyStats(store);
  const cycle: StudyCycleSummary = {
    id: cycleId,
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    trigger,
    assetsStudied: targetAssets.length,
    buySignals,
    sellSignals,
    holdSignals,
    alertsEmitted: newAlerts.length,
    marketSummary: `Ciclo concluído para ${targetAssets.length} ativo(s): ${buySignals} compra, ${sellSignals} venda e ${holdSignals} espera.`,
    evaluatedAccuracyPct: stats.accuracyPct,
  };
  store.studyHistory.unshift(cycle);
  store.studyHistory = store.studyHistory.slice(0, 30);
  saveLocalStore(store);
  ensureLocalNextStudyAt(store.settings, true);
  return { cycle, newAlerts, store };
}

// ============================================================================
// Unified API Functions (Auto-fallback to Client Live Mode when needed)
// ============================================================================

async function withFallback<T>(
  serverCall: () => Promise<T>,
  localCall: () => Promise<T>
): Promise<T> {
  if (currentMode === 'local') {
    return localCall();
  }
  try {
    return await serverCall();
  } catch (err) {
    if (err instanceof BackendUnavailableError) {
      currentMode = 'local';
      return localCall();
    }
    throw err;
  }
}

function mergeSettingsWithLocalCache(settings: AppSettings): AppSettings {
  const cache = loadAlertChannelCache();
  const baseTelegram: TelegramSettings = {
    ...DEFAULT_LOCAL_TELEGRAM,
    ...(settings.telegram ?? {}),
  };
  const hydratedTelegram: TelegramSettings = {
    ...baseTelegram,
    botToken: baseTelegram.botToken || cache.telegram.botToken || '',
    chatId: baseTelegram.chatId || cache.telegram.chatId || '',
    enabled: baseTelegram.enabled || (Boolean(!baseTelegram.botToken && cache.telegram.enabled)),
  };
  const baseWa: WhatsAppSettings = {
    ...DEFAULT_LOCAL_WHATSAPP,
    ...(settings.whatsapp ?? {}),
  };
  const hydratedWa: WhatsAppSettings = {
    ...baseWa,
    phoneNumber: baseWa.phoneNumber || cache.whatsapp.phoneNumber || '',
    callMeBotApiKey: baseWa.callMeBotApiKey || cache.whatsapp.callMeBotApiKey || '',
  };
  return {
    ...settings,
    telegram: hydratedTelegram,
    whatsapp: hydratedWa,
  };
}

export async function apiGetState(forceRefresh = false): Promise<AppStatePayload> {
  const payload = await withFallback(
    () => safeFetchJson<AppStatePayload>(`/api/state${forceRefresh ? '?refresh=1' : ''}`),
    () => buildLocalStatePayload(forceRefresh)
  );
  return {
    ...payload,
    settings: mergeSettingsWithLocalCache(payload.settings),
  };
}

export async function apiGetUsdBrlRate(forceRefresh = false): Promise<number> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ usdBrlRate: number }>(
        `/api/market/usd-brl${forceRefresh ? '?refresh=1' : ''}`,
        { cache: 'no-store' }
      );
      return Number(res.usdBrlRate) || localUsdBrl.rate;
    },
    () => fetchLocalUsdBrl(forceRefresh)
  );
}

export async function apiFetchSnapshotsForAssets(
  assets: WatchlistAsset[],
  forceRefresh = false
): Promise<{ snapshots: Record<string, MarketSnapshot>; usdBrlRate: number }> {
  return withFallback(
    () =>
      safeFetchJson<{ snapshots: Record<string, MarketSnapshot>; usdBrlRate: number }>(
        '/api/market/snapshots',
        {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assets, forceRefresh }),
        }
      ),
    async () => {
      const [snapshots, usdBrlRate] = await Promise.all([
        fetchLocalMarketSnapshots(assets, forceRefresh),
        fetchLocalUsdBrl(forceRefresh),
      ]);
      return { snapshots, usdBrlRate };
    }
  );
}

export async function apiSyncServer24h(payload: {
  watchlist: WatchlistAsset[];
  priceTriggers: PriceTrigger[];
  settings: AppSettings;
}): Promise<void> {
  if (currentMode === 'local') return;
  try {
    await safeFetchJson<{ ok: boolean }>('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, clientActiveMs: 30_000 }),
    });
  } catch {
    // non-fatal best-effort sync for background 24h daemon
  }
}

export async function apiDispatchWhatsApp(
  whatsapp: WhatsAppSettings,
  text: string,
  metadata?: unknown
): Promise<{ ok: boolean; error?: string; opaqueStatic?: boolean }> {
  if (whatsAppRelayAvailable !== false) {
    try {
      await safeFetchJson<{ ok: boolean }>('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ whatsapp, text, metadata }),
      });
      whatsAppRelayAvailable = true;
      return { ok: true };
    } catch (err: any) {
      if (!(err instanceof BackendUnavailableError)) {
        whatsAppRelayAvailable = true;
        return { ok: false, error: err?.message || 'Falha ao enviar WhatsApp.' };
      }
      whatsAppRelayAvailable = false;
    }
  }
  return sendLocalWhatsAppMessage(whatsapp, text, metadata);
}

function escapeLocalTelegramHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatLocalTelegramHtml(raw: string): string {
  return escapeLocalTelegramHtml(raw).replace(/\*([^*\n]+)\*/g, '<b>$1</b>');
}

async function sendLocalTelegramMessage(
  telegram: TelegramSettings,
  text: string,
  isPreformattedHtml = false
): Promise<{ ok: boolean; error?: string }> {
  const token = String(telegram.botToken || '').trim();
  const chatId = String(telegram.chatId || '').trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    return {
      ok: false,
      error: 'Bot Token do Telegram inválido. Copie o token completo do @BotFather.',
    };
  }
  if (!chatId) {
    return {
      ok: false,
      error: 'Informe o Chat ID do Telegram ou clique em "Detectar Chat ID".',
    };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: isPreformattedHtml ? text : formatLocalTelegramHtml(text),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
    };
    if (!res.ok || !data.ok) {
      return {
        ok: false,
        error: data.description || `Erro do Telegram HTTP ${res.status}`,
      };
    }
    return { ok: true };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'Erro ao conectar à API do Telegram.',
    };
  }
}

export async function apiDispatchTelegram(
  telegram: TelegramSettings,
  text: string,
  isPreformattedHtml = false
): Promise<{ ok: boolean; error?: string }> {
  try {
    await safeFetchJson<{ ok: boolean }>('/api/telegram/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ telegram, text, isPreformattedHtml }),
    });
    return { ok: true };
  } catch (err: any) {
    if (!(err instanceof BackendUnavailableError)) {
      return { ok: false, error: err?.message || 'Falha ao enviar Telegram.' };
    }
  }
  return sendLocalTelegramMessage(telegram, text, isPreformattedHtml);
}

export async function apiTestTelegram(telegram: TelegramSettings): Promise<void> {
  try {
    await safeFetchJson<{ ok: boolean }>('/api/telegram/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ telegram }),
    });
    return;
  } catch (err: any) {
    if (!(err instanceof BackendUnavailableError)) {
      throw err;
    }
  }
  const r = await sendLocalTelegramMessage(
    telegram,
    '*RD Crypto — Teste de Conexão 24h*\n\nSeu Telegram está conectado e pronto para receber automaticamente seus gatilhos e sinais da IA.'
  );
  if (!r.ok) {
    throw new Error(r.error || 'Falha ao enviar teste no Telegram.');
  }
}

export async function apiDetectTelegramChatId(
  botToken: string
): Promise<{ chatId: string; chatLabel: string }> {
  try {
    const res = await safeFetchJson<{ ok: boolean; chatId: string; chatLabel: string }>(
      '/api/telegram/detect-chat',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botToken }),
      }
    );
    return { chatId: res.chatId, chatLabel: res.chatLabel };
  } catch (err: any) {
    if (!(err instanceof BackendUnavailableError)) {
      throw err;
    }
  }

  const token = botToken.trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw new Error('Informe primeiro um Bot Token válido do @BotFather.');
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?limit=25`, {
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    description?: string;
    result?: Array<Record<string, any>>;
  };
  if (!res.ok || !data.ok) {
    throw new Error(data.description || 'Bot Token do Telegram inválido.');
  }
  const updates = Array.isArray(data.result) ? data.result : [];
  for (let i = updates.length - 1; i >= 0; i--) {
    const u = updates[i];
    const chat =
      u?.message?.chat ||
      u?.edited_message?.chat ||
      u?.channel_post?.chat ||
      u?.my_chat_member?.chat;
    if (chat && chat.id !== undefined && chat.id !== null) {
      const label =
        chat.title ||
        [chat.first_name, chat.last_name].filter(Boolean).join(' ') ||
        (chat.username ? `@${chat.username}` : String(chat.id));
      return { chatId: String(chat.id), chatLabel: label };
    }
  }
  throw new Error(
    'Nenhuma mensagem recente encontrada no bot. Envie /start para o seu bot no Telegram e tente novamente.'
  );
}

export async function apiRunCloudStudy(params: {
  assetsToStudy: WatchlistAsset[];
  allTrackedAssets: WatchlistAsset[];
  previousAnalyses: Record<string, AIAnalysisResult>;
  recentAlerts: SignalAlert[];
  portfolioSummary: PortfolioSummary;
  settings: AppSettings;
  accuracyStats: {
    totalEvaluated: number;
    hits: number;
    neutrals: number;
    misses: number;
    accuracyPct: number | null;
  };
  trigger?: 'automatico' | 'manual' | 'novo_ativo';
}): Promise<{
  cycle: StudyCycleSummary;
  newAlerts: SignalAlert[];
  returnedAnalysesList: AIAnalysisResult[];
  snapshots: Record<string, MarketSnapshot>;
}> {
  return withFallback(
    () =>
      safeFetchJson('/api/study/cloud-run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      }),
    async () => {
      const snapshots = await fetchLocalMarketSnapshots(params.allTrackedAssets, true);
      const cycleId = `cyc_${Date.now()}`;
      const newAlerts: SignalAlert[] = [];
      const returnedAnalysesList: AIAnalysisResult[] = [];
      let buySignals = 0;
      let sellSignals = 0;
      let holdSignals = 0;

      for (const asset of params.assetsToStudy) {
        const snap = snapshots[asset.id];
        if (!snap) continue;
        const holding = params.portfolioSummary.holdings.find((h) => h.coinId === asset.id);
        const analysis = analyzeAssetLocally(asset, snap, cycleId, holding);
        returnedAnalysesList.push(analysis);

        if (analysis.action === 'COMPRAR') buySignals++;
        else if (analysis.action === 'VENDER') sellSignals++;
        else holdSignals++;

        const prev = params.previousAnalyses[asset.id];
        const actionChanged = !prev || prev.action !== analysis.action;
        if (
          analysis.action !== 'ESPERAR' &&
          analysis.confidence >= params.settings.minConfidenceForAlert &&
          (actionChanged || params.trigger === 'manual' || params.trigger === 'novo_ativo')
        ) {
          newAlerts.push({
            id: `al_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            coinId: asset.id,
            symbol: asset.symbol,
            name: asset.name,
            action: analysis.action,
            previousAction: prev?.action,
            confidence: analysis.confidence,
            priceAtSignalUsd: snap.priceUsd,
            targetPriceUsd: analysis.targetPriceUsd,
            stopLossUsd: analysis.stopLossUsd,
            headline: analysis.headline,
            reason: analysis.thesis,
            createdAt: new Date().toISOString(),
            read: false,
            outcome: 'em_aberto',
          });
        }
      }

      const cycle: StudyCycleSummary = {
        id: cycleId,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        trigger: params.trigger ?? 'manual',
        assetsStudied: returnedAnalysesList.length,
        buySignals,
        sellSignals,
        holdSignals,
        alertsEmitted: newAlerts.length,
        marketSummary: `Ciclo concluído para ${returnedAnalysesList.length} ativo(s): ${buySignals} compra, ${sellSignals} venda e ${holdSignals} espera.`,
        evaluatedAccuracyPct: params.accuracyStats.accuracyPct,
      };
      return { cycle, newAlerts, returnedAnalysesList, snapshots };
    }
  );
}

export async function apiGetAssetChart(
  coinId: string,
  range: AssetChartRange,
  symbol?: string
): Promise<{ points: ChartPoint[] }> {
  return withFallback(
    () =>
      safeFetchJson<{ points: ChartPoint[] }>(
        `/api/chart/${encodeURIComponent(coinId)}?range=${range}${
          symbol ? `&symbol=${encodeURIComponent(symbol)}` : ''
        }`
      ),
    async () => {
      const store = loadLocalStore();
      const asset = store.watchlist.find((w) => w.id === coinId) ?? {
        id: coinId,
        symbol: (symbol || coinId).toUpperCase(),
        name: coinId,
        binanceSymbol: `${(symbol || coinId).toUpperCase()}USDT`,
        addedAt: '',
      };
      const series = await fetchLocalSeriesForAsset(asset, range);
      if (!series || series.closes.length === 0) return { points: [] };

      const ema9 = calculateEMAArray(series.closes, 9);
      const ema21 = calculateEMAArray(series.closes, 21);
      const bb = calculateBollingerArray(series.closes, 20, 2);
      const rsi = calculateRSIArray(series.closes, 14);
      return {
        points: series.closes.map((price, idx) => {
          const prevPrice = idx > 0 ? series.closes[idx - 1] : price;
          const open = series.opens?.[idx] ?? prevPrice;
          const high = series.highs?.[idx] ?? Math.max(open, price);
          const low = series.lows?.[idx] ?? Math.min(open, price);
          return {
            timestamp: series.timestamps[idx],
            price,
            open,
            high,
            low,
            close: price,
            volume: series.volumes[idx] ?? 0,
            ema9: ema9[idx],
            ema21: ema21[idx],
            bollingerUpper: bb.upper[idx],
            bollingerLower: bb.lower[idx],
            rsi: rsi[idx],
          };
        }),
      };
    }
  );
}

async function buildLocalAssetIntelligenceReport(params: {
  coinId: string;
  symbol: string;
  name: string;
  snapshot?: MarketSnapshot;
  holding?: PortfolioHolding | null;
}): Promise<AssetIntelligenceReport> {
  const upperSym = params.symbol.toUpperCase();
  const todayPtBr = new Date().toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });

  // 1. CoinPaprika public search + profile + ATH ticker
  let cpId = '';
  try {
    const q = encodeURIComponent(upperSym || params.name || params.coinId);
    const sRes = await fetch(
      `https://api.coinpaprika.com/v1/search?q=${q}&c=currencies&limit=8`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (sRes.ok) {
      const sJson = (await sRes.json()) as {
        currencies?: Array<{ id: string; name: string; symbol: string }>;
      };
      const match =
        (sJson.currencies ?? []).find(
          (c) =>
            c.symbol?.toUpperCase() === upperSym &&
            c.name?.toLowerCase() === params.name.toLowerCase()
        ) ?? (sJson.currencies ?? []).find((c) => c.symbol?.toUpperCase() === upperSym);
      cpId = match?.id ?? '';
    }
  } catch {
    // ignore search failure
  }

  let originYear = '—';
  let foundersOrOrigin = 'Comunidade / Organização do projeto';
  let consensusAndNetwork = 'Rede blockchain descentralizada';
  let description = '';
  let rank: number | null = null;
  let marketCapUsd: number | null = null;
  let athPriceUsd: number | null = null;
  let athDate = '';
  let percentFromAth: number | null = null;
  let startedAt = '';

  if (cpId) {
    const [coinRes, tickerRes] = await Promise.allSettled([
      fetch(`https://api.coinpaprika.com/v1/coins/${encodeURIComponent(cpId)}`, {
        signal: AbortSignal.timeout(4500),
      }),
      fetch(`https://api.coinpaprika.com/v1/tickers/${encodeURIComponent(cpId)}`, {
        signal: AbortSignal.timeout(4500),
      }),
    ]);

    if (coinRes.status === 'fulfilled' && coinRes.value.ok) {
      const c = (await coinRes.value.json()) as any;
      if (c?.started_at) {
        startedAt = String(c.started_at);
        const y = new Date(startedAt).getFullYear();
        if (y > 2005) originYear = String(y);
      }
      if (Array.isArray(c?.team) && c.team.length > 0) {
        foundersOrOrigin = c.team
          .slice(0, 4)
          .map((t: any) => (t?.position ? `${t.name} (${t.position})` : t?.name))
          .filter(Boolean)
          .join(', ');
      }
      const parts = [c?.proof_type, c?.hash_algorithm, c?.org_structure].filter(Boolean);
      if (parts.length > 0) consensusAndNetwork = parts.join(' · ');
      if (c?.description) description = String(c.description).slice(0, 700);
      if (typeof c?.rank === 'number') rank = c.rank;
    }

    if (tickerRes.status === 'fulfilled' && tickerRes.value.ok) {
      const t = (await tickerRes.value.json()) as any;
      const usd = t?.quotes?.USD;
      if (usd) {
        if (typeof usd.market_cap === 'number') marketCapUsd = usd.market_cap;
        if (typeof usd.ath_price === 'number') athPriceUsd = usd.ath_price;
        if (usd.ath_date) athDate = String(usd.ath_date);
        if (typeof usd.percent_from_price_ath === 'number') {
          percentFromAth = usd.percent_from_price_ath;
        }
      }
    }
  }

  // 2. Real all-time historical series for chronological milestones
  const allSeries = await fetchLocalSeriesForAsset(
    {
      id: params.coinId,
      symbol: upperSym,
      name: params.name,
      binanceSymbol: `${upperSym}USDT`,
      addedAt: '',
    },
    'all'
  ).catch(() => null);

  const milestones: Array<{ period: string; title: string; description: string }> = [];
  if (startedAt || originYear !== '—') {
    milestones.push({
      period: startedAt ? startedAt.slice(0, 10) : originYear,
      title: `Lançamento de ${params.name}`,
      description: `Início oficial do projeto (${consensusAndNetwork}).`,
    });
  }
  if (allSeries && allSeries.closes.length >= 2) {
    const firstPrice = allSeries.closes[0];
    const firstDate = new Date(allSeries.timestamps[0]).toLocaleDateString('pt-BR', {
      month: 'short',
      year: 'numeric',
    });
    let lowVal = allSeries.closes[0];
    let lowTs = allSeries.timestamps[0];
    for (let i = 1; i < allSeries.closes.length; i++) {
      if (allSeries.closes[i] < lowVal) {
        lowVal = allSeries.closes[i];
        lowTs = allSeries.timestamps[i];
      }
    }
    milestones.push({
      period: firstDate,
      title: 'Primeiros registros de negociação',
      description: `Cotação inicial registrada em US$ ${firstPrice.toLocaleString('en-US', {
        maximumFractionDigits: 4,
      })} nas séries históricas.`,
    });
    milestones.push({
      period: new Date(lowTs).toLocaleDateString('pt-BR', { month: 'short', year: 'numeric' }),
      title: 'Fundo histórico do ciclo',
      description: `Suporte mínimo observado em US$ ${lowVal.toLocaleString('en-US', {
        maximumFractionDigits: 4,
      })} antes de movimentos de recuperação.`,
    });
  }
  if (athPriceUsd) {
    milestones.push({
      period: athDate
        ? new Date(athDate).toLocaleDateString('pt-BR', { month: 'short', year: 'numeric' })
        : 'Topo Histórico',
      title: 'Máxima Histórica (ATH)',
      description: `Pico registrado em US$ ${athPriceUsd.toLocaleString('en-US', {
        maximumFractionDigits: 4,
      })}${percentFromAth !== null ? ` (${percentFromAth.toFixed(1)}% da máxima atual)` : ''}.`,
    });
  }

  // 3. Live real news from RSS feeds (Livecoins PT-BR + Cointelegraph)
  const news: AssetIntelligenceReport['dailyNews'] = [];
  const sources: AssetIntelligenceReport['groundingSources'] = [];
  if (cpId) {
    sources.push({
      title: `CoinPaprika — ${params.name}`,
      url: `https://coinpaprika.com/coin/${cpId}/`,
    });
  }

  const [lcRes, ctRes] = await Promise.allSettled([
    fetch(
      `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(
        'https://livecoins.com.br/feed/'
      )}`,
      { signal: AbortSignal.timeout(4500) }
    ),
    fetch(
      `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(
        'https://cointelegraph.com/rss'
      )}`,
      { signal: AbortSignal.timeout(4500) }
    ),
  ]);

  const kwName = params.name.toLowerCase();
  const kwSym = upperSym.toLowerCase();

  const collectFeed = async (resPromise: PromiseSettledResult<Response>, sourceLabel: string) => {
    if (resPromise.status !== 'fulfilled' || !resPromise.value.ok) return;
    const json = (await resPromise.value.json()) as {
      status?: string;
      items?: Array<{
        title?: string;
        description?: string;
        pubDate?: string;
        link?: string;
      }>;
    };
    const rawItems = json?.items ?? [];
    const mapped = rawItems
      .filter((it) => Boolean(it?.title))
      .map((it) => {
        const cleanDesc = String(it.description || '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 210);
        const dt = it.pubDate ? new Date(it.pubDate) : null;
        return {
          title: String(it.title),
          summary: cleanDesc,
          impact: 'neutro' as const,
          source: sourceLabel,
          publishedAt:
            dt && !Number.isNaN(dt.getTime())
              ? dt.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
              : 'Hoje',
          url: it.link?.startsWith('http') ? it.link : undefined,
        };
      });

    const specific = mapped.filter(
      (i) => i.title.toLowerCase().includes(kwName) || i.title.toLowerCase().includes(kwSym)
    );
    const chosen = (specific.length > 0 ? specific : mapped).slice(0, 4);
    for (const item of chosen) {
      if (news.length >= 6) break;
      news.push(item);
      if (item.url) {
        sources.push({
          title: `${sourceLabel}: ${item.title.slice(0, 42)}`,
          url: item.url,
        });
      }
    }
  };

  await collectFeed(lcRes, 'Livecoins');
  await collectFeed(ctRes, 'Cointelegraph');

  const snap = params.snapshot;
  const currentMarketStatus = snap
    ? `Preço ao vivo em US$ ${snap.priceUsd.toLocaleString('en-US', {
        maximumFractionDigits: 4,
      })}, variação de ${snap.change24hPct >= 0 ? '+' : ''}${snap.change24hPct.toFixed(2)}% em 24h, RSI(14) em ${snap.indicators.rsi14.toFixed(1)} e tendência EMA ${snap.indicators.emaTrend}.`
    : `Dados de mercado atualizados em ${todayPtBr}.`;

  const athContext = athPriceUsd
    ? `US$ ${athPriceUsd.toLocaleString('en-US', { maximumFractionDigits: 4 })}${
        athDate ? ` em ${new Date(athDate).toLocaleDateString('pt-BR')}` : ''
      }${percentFromAth !== null ? ` (${percentFromAth.toFixed(1)}% da máxima)` : ''}`
    : 'Consulte o gráfico histórico completo acima para acompanhar picos anteriores.';

  const rankContext = rank
    ? `Ranking global #${rank}${
        marketCapUsd ? ` · Market Cap US$ ${(marketCapUsd / 1e9).toFixed(2)}B` : ''
      }`
    : 'Ativo monitorado em tempo real nas principais corretoras.';

  const holdingAdviceLine =
    params.holding && params.holding.quantity > 0
      ? `Posição atual: ${params.holding.quantity.toLocaleString('pt-BR', {
          maximumFractionDigits: 6,
        })} ${upperSym} com preço médio em US$ ${params.holding.avgBuyPriceUsd.toFixed(
          4
        )} (${params.holding.totalPnlPct >= 0 ? '+' : ''}${params.holding.totalPnlPct.toFixed(2)}%).`
      : 'Acompanhe o rompimento de resistência e o comportamento do RSI antes de novos aportes.';

  return {
    coinId: params.coinId,
    symbol: upperSym,
    name: params.name,
    generatedAt: new Date().toISOString(),
    aiGenerated: true,
    originYear,
    foundersOrOrigin,
    consensusAndNetwork,
    corePurpose:
      description ||
      `${params.name} (${upperSym}) é um ativo digital monitorado em tempo real no RD Crypto.`,
    fullHistorySummary:
      description ||
      `Desde ${originYear !== '—' ? originYear : 'seu lançamento'}, ${params.name} (${upperSym}) opera com arquitetura ${consensusAndNetwork}, atravessando ciclos de valorização e consolidação até a cotação atual em ${todayPtBr}.`,
    milestones,
    allTimeHighContext: athContext,
    allTimeLowContext: rankContext,
    currentMarketStatus,
    aiOutlook: holdingAdviceLine,
    dailyNews: news,
    groundingSources: sources.slice(0, 6),
  };
}

export async function apiGetAssetIntelligence(params: {
  coinId: string;
  symbol: string;
  name: string;
  snapshot?: MarketSnapshot;
  holding?: PortfolioHolding | null;
  forceRefresh?: boolean;
}): Promise<AssetIntelligenceReport> {
  try {
    const data = await safeFetchJson<{ report: AssetIntelligenceReport }>(
      `/api/asset/${encodeURIComponent(params.coinId)}/intelligence`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: params.symbol,
          name: params.name,
          snapshot: params.snapshot,
          holding: params.holding,
          forceRefresh: Boolean(params.forceRefresh),
        }),
      }
    );
    if (data?.report) {
      return data.report;
    }
    return buildLocalAssetIntelligenceReport(params);
  } catch {
    return buildLocalAssetIntelligenceReport(params);
  }
}

export async function apiGetPortfolioHistory(
  range: '24h' | '7d' | '30d' | '90d' | 'all',
  cloudOverride?: { holdings: PortfolioHolding[]; totalCostBasisUsd: number }
): Promise<{ points: PortfolioHistoryPoint[] }> {
  return withFallback(
    () =>
      cloudOverride
        ? safeFetchJson<{ points: PortfolioHistoryPoint[] }>('/api/portfolio/history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              range,
              holdings: cloudOverride.holdings,
              totalCostBasisUsd: cloudOverride.totalCostBasisUsd,
            }),
          })
        : safeFetchJson<{ points: PortfolioHistoryPoint[] }>(
            `/api/portfolio/history?range=${range}`
          ),
    async () => {
      let activeHoldings: PortfolioHolding[];
      let costBasisUsd: number;
      if (cloudOverride) {
        activeHoldings = cloudOverride.holdings.filter((h) => h.quantity > 0);
        costBasisUsd = cloudOverride.totalCostBasisUsd;
      } else {
        const store = loadLocalStore();
        const tracked = getLocalTrackedAssets(store);
        const snapshots = await fetchLocalMarketSnapshots(tracked, false);
        const portfolio = computeLocalPortfolioSummary(store, snapshots);
        activeHoldings = portfolio.holdings.filter((h) => h.quantity > 0);
        costBasisUsd = portfolio.totalCostBasisUsd;
      }
      if (activeHoldings.length === 0) return { points: [] };

      const btcSeries = await fetchLocalSeriesForAsset(
        {
          id: 'bitcoin',
          symbol: 'BTC',
          name: 'Bitcoin',
          binanceSymbol: 'BTCUSDT',
          addedAt: '',
        },
        range
      );
      if (!btcSeries || btcSeries.timestamps.length < 2) return { points: [] };

      const coinSeriesMap = new Map<string, CachedSeries>();
      await Promise.all(
        activeHoldings.map(async (h) => {
          if (h.coinId === 'bitcoin') {
            coinSeriesMap.set(h.coinId, btcSeries);
            return;
          }
          const s = await fetchLocalSeriesForAsset(
            {
              id: h.coinId,
              symbol: h.symbol,
              name: h.name,
              binanceSymbol: `${h.symbol.toUpperCase()}USDT`,
              addedAt: '',
            },
            range
          );
          if (s && s.closes.length > 0) coinSeriesMap.set(h.coinId, s);
        })
      );

      const btcFirst = btcSeries.closes[0] || 1;
      const findPriceAt = (series: CachedSeries, targetTs: number) => {
        let bestIdx = 0;
        let minDiff = Math.abs(series.timestamps[0] - targetTs);
        for (let i = 1; i < series.timestamps.length; i++) {
          const diff = Math.abs(series.timestamps[i] - targetTs);
          if (diff <= minDiff) {
            minDiff = diff;
            bestIdx = i;
          } else break;
        }
        return series.closes[bestIdx] ?? 0;
      };

      const points: PortfolioHistoryPoint[] = btcSeries.timestamps.map((ts, i) => {
        const btcTrendPct = ((btcSeries.closes[i] - btcFirst) / btcFirst) * 100;
        let totalValueUsd = 0;
        for (const h of activeHoldings) {
          const s = coinSeriesMap.get(h.coinId);
          if (s) totalValueUsd += h.quantity * findPriceAt(s, ts);
        }
        const profitPct =
          costBasisUsd > 0
            ? ((totalValueUsd - costBasisUsd) / costBasisUsd) * 100
            : 0;
        return {
          timestamp: ts,
          totalValueUsd: Number(totalValueUsd.toFixed(2)),
          costBasisUsd: Number(costBasisUsd.toFixed(2)),
          profitPct: Number(profitPct.toFixed(2)),
          btcTrendPct: Number(btcTrendPct.toFixed(2)),
        };
      });

      return { points };
    }
  );
}

export async function apiSearchCryptos(
  query: string
): Promise<Array<{ id: string; symbol: string; name: string; marketCapRank: number | null }>> {
  const q = query.trim();
  if (q.length < 2) return [];

  return withFallback(
    async () => {
      const json = await safeFetchJson<{
        results?: Array<{ id: string; symbol: string; name: string; marketCapRank: number | null }>;
      }>(`/api/search?q=${encodeURIComponent(q)}`);
      return json.results ?? [];
    },
    async () => {
      try {
        const res = await fetch(
          `https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(q)}`,
          { signal: AbortSignal.timeout(5000) }
        );
        if (res.ok) {
          const json = (await res.json()) as {
            coins?: Array<{
              id: string;
              symbol: string;
              name: string;
              market_cap_rank: number | null;
            }>;
          };
          const list = (json.coins ?? []).slice(0, 10).map((c) => ({
            id: c.id,
            symbol: c.symbol.toUpperCase(),
            name: c.name,
            marketCapRank: c.market_cap_rank,
          }));
          if (list.length > 0) return list;
        }
      } catch {
        // fallback to CoinPaprika
      }

      try {
        const res = await fetch(
          `https://api.coinpaprika.com/v1/search?q=${encodeURIComponent(q)}&c=currencies&limit=10`,
          { signal: AbortSignal.timeout(5000) }
        );
        if (res.ok) {
          const json = (await res.json()) as {
            currencies?: Array<{ id: string; symbol: string; name: string; rank: number | null }>;
          };
          return (json.currencies ?? []).slice(0, 10).map((c) => ({
            id: c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            symbol: c.symbol.toUpperCase(),
            name: c.name,
            marketCapRank: c.rank && c.rank > 0 ? c.rank : null,
          }));
        }
      } catch {
        // ignore
      }
      return [];
    }
  );
}

export async function apiGetCoinPrice(
  coinId: string,
  symbol: string
): Promise<number | null> {
  return withFallback(
    async () => {
      const json = await safeFetchJson<{ priceUsd?: number | null }>(
        `/api/price?coinId=${encodeURIComponent(coinId)}&symbol=${encodeURIComponent(symbol)}`
      );
      return json.priceUsd ?? null;
    },
    async () => {
      try {
        const res = await fetch(
          `https://data-api.binance.vision/api/v3/ticker/price?symbol=${encodeURIComponent(
            `${symbol.toUpperCase()}USDT`
          )}`,
          { signal: AbortSignal.timeout(4000) }
        );
        if (res.ok) {
          const json = (await res.json()) as { price?: string };
          const p = Number(json.price);
          if (Number.isFinite(p) && p > 0) return p;
        }
      } catch {
        // fallback
      }
      return fetchLocalCoinbaseSpot(symbol);
    }
  );
}

export async function apiRunStudy(
  coinId?: string
): Promise<{ state: AppStatePayload; newAlerts: SignalAlert[] }> {
  return withFallback(
    () =>
      safeFetchJson<{ state: AppStatePayload; newAlerts: SignalAlert[] }>('/api/study/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(coinId ? { coinId } : {}),
      }),
    async () => {
      const store = loadLocalStore();
      const targets = coinId
        ? store.watchlist.filter((w) => w.id === coinId)
        : store.watchlist;
      if (targets.length === 0) throw new Error('Nenhum ativo cadastrado para estudar.');
      const tracked = getLocalTrackedAssets(store);
      const snapshots = await fetchLocalMarketSnapshots(tracked, true);
      const { newAlerts } = runLocalStudy(targets, 'manual', snapshots);
      const state = await buildLocalStatePayload(false);
      return { state, newAlerts };
    }
  );
}

export async function apiAddWatchlist(coin: {
  id: string;
  symbol: string;
  name: string;
}): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>('/api/watchlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(coin),
      });
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      if (store.watchlist.some((w) => w.id === coin.id)) {
        throw new Error(`${coin.symbol} já está na lista de monitoramento.`);
      }
      const newAsset: WatchlistAsset = {
        id: coin.id,
        symbol: coin.symbol.toUpperCase(),
        name: coin.name,
        binanceSymbol: `${coin.symbol.toUpperCase()}USDT`,
        addedAt: new Date().toISOString(),
      };
      store.watchlist.push(newAsset);
      saveLocalStore(store);

      const snapshots = await fetchLocalMarketSnapshots(getLocalTrackedAssets(store), true);
      runLocalStudy([newAsset], 'novo_ativo', snapshots);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiRemoveWatchlist(coinId: string): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        `/api/watchlist/${encodeURIComponent(coinId)}`,
        { method: 'DELETE' }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.watchlist = store.watchlist.filter((a) => a.id !== coinId);
      delete store.analyses[coinId];
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiUpdateSettings(
  patch: Partial<AppSettings>
): Promise<AppStatePayload> {
  if (patch.telegram) {
    saveTelegramCache(patch.telegram);
  }
  if (patch.whatsapp) {
    saveWhatsAppCache(patch.whatsapp);
  }

  // Always mirror settings locally so credentials persist in browser localStorage
  const mirrorLocal = () => {
    const store = loadLocalStore();
    store.settings = {
      ...store.settings,
      ...patch,
      whatsapp: patch.whatsapp
        ? { ...store.settings.whatsapp, ...patch.whatsapp }
        : store.settings.whatsapp,
      telegram: patch.telegram
        ? {
            ...(store.settings.telegram ?? DEFAULT_LOCAL_TELEGRAM),
            ...patch.telegram,
          }
        : store.settings.telegram ?? DEFAULT_LOCAL_TELEGRAM,
    };
    saveLocalStore(store);
    return store.settings;
  };

  return withFallback(
    async () => {
      mirrorLocal();
      const res = await safeFetchJson<{ state: AppStatePayload }>('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      return res.state;
    },
    async () => {
      const updatedSettings = mirrorLocal();
      ensureLocalNextStudyAt(updatedSettings, true);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiTestWhatsApp(
  whatsapp: WhatsAppSettings
): Promise<{ opaqueStatic?: boolean }> {
  if (whatsAppRelayAvailable !== false) {
    try {
      await safeFetchJson<{ ok: boolean }>('/api/whatsapp/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ whatsapp }),
      });
      whatsAppRelayAvailable = true;
      return {};
    } catch (err: any) {
      if (!(err instanceof BackendUnavailableError)) {
        whatsAppRelayAvailable = true;
        throw err;
      }
      whatsAppRelayAvailable = false;
    }
  }

  const r = await sendLocalWhatsAppMessage(
    whatsapp,
    '*RD Crypto — Teste de Conexão 24h*\n\nSeu WhatsApp está conectado e pronto para receber automaticamente seus gatilhos e sinais da IA.'
  );
  if (!r.ok) {
    throw new Error(r.error || 'Falha ao enviar teste para o WhatsApp.');
  }
  return { opaqueStatic: r.opaqueStatic };
}

export async function apiTestWebhook(webhookUrl: string): Promise<void> {
  return withFallback(
    async () => {
      await safeFetchJson<{ ok: boolean }>('/api/settings/test-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhookUrl }),
      });
    },
    async () => {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: '**RD Crypto** — Teste de integração de alertas automáticos.',
        }),
      });
      if (!res.ok) {
        throw new Error('O servidor de destino rejeitou ou bloqueou o webhook.');
      }
    }
  );
}

export async function apiMarkAlertsRead(): Promise<void> {
  return withFallback(
    async () => {
      await safeFetchJson('/api/alerts/mark-read', { method: 'POST' });
    },
    async () => {
      const store = loadLocalStore();
      for (const a of store.alerts) a.read = true;
      saveLocalStore(store);
    }
  );
}

export async function apiDeleteAlert(alertId: string): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        `/api/alerts/${encodeURIComponent(alertId)}`,
        { method: 'DELETE' }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.alerts = store.alerts.filter((a) => a.id !== alertId);
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiClearAlerts(): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>('/api/alerts', {
        method: 'DELETE',
      });
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.alerts = [];
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiDeleteStudyCycle(cycleId: string): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        `/api/study-history/${encodeURIComponent(cycleId)}`,
        { method: 'DELETE' }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.studyHistory = store.studyHistory.filter((c) => c.id !== cycleId);
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiClearStudyHistory(): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>('/api/study-history', {
        method: 'DELETE',
      });
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.studyHistory = [];
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiRenamePortfolio(name: string): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>('/api/portfolio/meta', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.portfolioName = name.slice(0, 40);
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiAddTransaction(payload: {
  coinId: string;
  symbol: string;
  name: string;
  type: TransactionType;
  quantity: number;
  pricePerCoinUsd: number;
  feeUsd: number;
  timestamp: string;
  note?: string;
}): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        '/api/portfolio/transactions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      const upperSym = payload.symbol.toUpperCase();
      let addedNewAsset: WatchlistAsset | null = null;
      if (!store.watchlist.some((w) => w.id === payload.coinId)) {
        addedNewAsset = {
          id: payload.coinId,
          symbol: upperSym,
          name: payload.name,
          binanceSymbol: `${upperSym}USDT`,
          addedAt: new Date().toISOString(),
        };
        store.watchlist.push(addedNewAsset);
      }

      const tx: PortfolioTransaction = {
        id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        coinId: payload.coinId,
        symbol: upperSym,
        name: payload.name,
        type: payload.type,
        quantity: payload.quantity,
        pricePerCoinUsd: payload.pricePerCoinUsd,
        feeUsd: payload.feeUsd,
        timestamp: payload.timestamp,
        note: payload.note,
      };
      store.transactions.push(tx);
      saveLocalStore(store);

      const snapshots = await fetchLocalMarketSnapshots(getLocalTrackedAssets(store), true);
      if (addedNewAsset) {
        runLocalStudy([addedNewAsset], 'novo_ativo', snapshots);
      }
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiUpdateTransaction(
  txId: string,
  payload: {
    coinId: string;
    symbol: string;
    name: string;
    type: TransactionType;
    quantity: number;
    pricePerCoinUsd: number;
    feeUsd: number;
    timestamp: string;
    note?: string;
  }
): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        `/api/portfolio/transactions/${encodeURIComponent(txId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      const idx = store.transactions.findIndex((t) => t.id === txId);
      if (idx === -1) {
        throw new Error('Transação não encontrada.');
      }
      const upperSym = payload.symbol.toUpperCase();
      let addedNewAsset: WatchlistAsset | null = null;
      if (!store.watchlist.some((w) => w.id === payload.coinId)) {
        addedNewAsset = {
          id: payload.coinId,
          symbol: upperSym,
          name: payload.name,
          binanceSymbol: `${upperSym}USDT`,
          addedAt: new Date().toISOString(),
        };
        store.watchlist.push(addedNewAsset);
      }

      store.transactions[idx] = {
        ...store.transactions[idx],
        coinId: payload.coinId,
        symbol: upperSym,
        name: payload.name,
        type: payload.type,
        quantity: payload.quantity,
        pricePerCoinUsd: payload.type === 'ganho' ? 0 : payload.pricePerCoinUsd,
        feeUsd: Math.max(0, payload.feeUsd || 0),
        timestamp: payload.timestamp,
        note: payload.note?.trim() || undefined,
      };
      saveLocalStore(store);

      const snapshots = await fetchLocalMarketSnapshots(getLocalTrackedAssets(store), true);
      if (addedNewAsset) {
        runLocalStudy([addedNewAsset], 'novo_ativo', snapshots);
      }
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiDeleteTransaction(txId: string): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        `/api/portfolio/transactions/${encodeURIComponent(txId)}`,
        { method: 'DELETE' }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.transactions = store.transactions.filter((t) => t.id !== txId);
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiClearTransactions(): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        '/api/portfolio/transactions',
        { method: 'DELETE' }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.transactions = [];
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiDeletePortfolioAsset(coinId: string): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        `/api/portfolio/assets/${encodeURIComponent(coinId)}`,
        { method: 'DELETE' }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.transactions = store.transactions.filter((t) => t.coinId !== coinId);
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiCreateTrigger(payload: {
  coinId: string;
  symbol: string;
  name: string;
  conditionType: TriggerConditionType;
  targetValue: number;
  referencePriceUsd?: number;
  actionHint: TriggerActionHint;
  repeatMode: TriggerRepeatMode;
  cooldownMinutes?: number;
  sendWhatsApp?: boolean;
  sendTelegram?: boolean;
  note?: string;
}): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>('/api/triggers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      let refUsd = Number(payload.referencePriceUsd) || 0;
      if (refUsd <= 0) {
        const fetched = await apiGetCoinPrice(payload.coinId, payload.symbol);
        if (fetched && fetched > 0) refUsd = fetched;
      }
      const newTrig: PriceTrigger = {
        id: `trig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        coinId: payload.coinId,
        symbol: payload.symbol.toUpperCase(),
        name: payload.name,
        conditionType: payload.conditionType,
        targetValue: payload.targetValue,
        referencePriceUsd: refUsd,
        actionHint: payload.actionHint,
        repeatMode: payload.repeatMode,
        cooldownMinutes: payload.cooldownMinutes ?? 60,
        enabled: true,
        sendWhatsApp: payload.sendWhatsApp ?? true,
        sendTelegram: payload.sendTelegram ?? false,
        note: payload.note?.trim() || undefined,
        createdAt: new Date().toISOString(),
        triggerCount: 0,
      };
      store.priceTriggers.unshift(newTrig);
      saveLocalStore(store);
      return buildLocalStatePayload(true);
    }
  );
}

export async function apiUpdateTrigger(
  triggerId: string,
  patch: Partial<PriceTrigger> & { resetReference?: boolean }
): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        `/api/triggers/${encodeURIComponent(triggerId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      const trig = store.priceTriggers.find((t) => t.id === triggerId);
      if (trig) {
        if (typeof patch.enabled === 'boolean') trig.enabled = patch.enabled;
        if (typeof patch.sendWhatsApp === 'boolean') trig.sendWhatsApp = patch.sendWhatsApp;
        if (typeof patch.sendTelegram === 'boolean') trig.sendTelegram = patch.sendTelegram;
        if (patch.resetReference) {
          const live = await apiGetCoinPrice(trig.coinId, trig.symbol);
          if (live && live > 0) trig.referencePriceUsd = live;
        }
        saveLocalStore(store);
      }
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiDeleteTrigger(triggerId: string): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>(
        `/api/triggers/${encodeURIComponent(triggerId)}`,
        { method: 'DELETE' }
      );
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.priceTriggers = store.priceTriggers.filter((t) => t.id !== triggerId);
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

export async function apiClearTriggers(): Promise<AppStatePayload> {
  return withFallback(
    async () => {
      const res = await safeFetchJson<{ state: AppStatePayload }>('/api/triggers', {
        method: 'DELETE',
      });
      return res.state;
    },
    async () => {
      const store = loadLocalStore();
      store.priceTriggers = [];
      saveLocalStore(store);
      return buildLocalStatePayload(false);
    }
  );
}

function downsampleSparklineClient(values: unknown, targetLen = 28): number[] {
  if (!Array.isArray(values) || values.length < 2) return [];
  const nums = values.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);
  if (nums.length <= targetLen) return nums;
  const out: number[] = [];
  for (let i = 0; i < targetLen; i++) {
    const idx = Math.round((i / (targetLen - 1)) * (nums.length - 1));
    out.push(nums[idx]);
  }
  return out;
}

async function fetchTopMarketDirectBrowser(limit = 115): Promise<TopMarketResponse> {
  const nowIso = new Date().toISOString();

  // 1. CoinGecko direct
  try {
    const cgRes = await fetch(
      `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${limit}&page=1&sparkline=true&price_change_percentage=1h,24h,7d`
    );
    if (cgRes.ok) {
      const data = await cgRes.json();
      if (Array.isArray(data) && data.length >= 20) {
        const coins: TopMarketCoin[] = data
          .filter((row: any) => row && Number(row.market_cap) > 0 && Number(row.current_price) > 0)
          .sort((a: any, b: any) => Number(b.market_cap) - Number(a.market_cap))
          .slice(0, limit)
          .map((row: any, idx: number) => ({
            id: String(row.id || '').toLowerCase(),
            symbol: String(row.symbol || '').toUpperCase(),
            name: String(row.name || row.symbol || ''),
            image: typeof row.image === 'string' ? row.image : undefined,
            marketCapRank: idx + 1,
            priceUsd: Number(row.current_price) || 0,
            marketCapUsd: Number(row.market_cap) || 0,
            volume24hUsd: Number(row.total_volume) || 0,
            circulatingSupply: Number(row.circulating_supply) || 0,
            change1hPct: Number.isFinite(Number(row.price_change_percentage_1h_in_currency))
              ? Number(row.price_change_percentage_1h_in_currency)
              : null,
            change24hPct: Number.isFinite(Number(row.price_change_percentage_24h))
              ? Number(row.price_change_percentage_24h)
              : 0,
            change7dPct: Number.isFinite(Number(row.price_change_percentage_7d_in_currency))
              ? Number(row.price_change_percentage_7d_in_currency)
              : null,
            sparkline7d: downsampleSparklineClient(row.sparkline_in_7d?.price, 28),
            high24hUsd: Number.isFinite(Number(row.high_24h)) ? Number(row.high_24h) : null,
            low24hUsd: Number.isFinite(Number(row.low_24h)) ? Number(row.low_24h) : null,
            lastUpdated: typeof row.last_updated === 'string' ? row.last_updated : nowIso,
          }));
        return { coins, source: 'CoinGecko', updatedAt: nowIso };
      }
    }
  } catch {
    // continue to next provider
  }

  // 2. CoinPaprika direct
  try {
    const cpRes = await fetch('https://api.coinpaprika.com/v1/tickers?quotes=USD');
    if (cpRes.ok) {
      const data = await cpRes.json();
      if (Array.isArray(data) && data.length >= 20) {
        const coins: TopMarketCoin[] = data
          .filter((row: any) => row && row.rank > 0 && Number(row.quotes?.USD?.market_cap) > 0)
          .sort((a: any, b: any) => Number(b.quotes.USD.market_cap) - Number(a.quotes.USD.market_cap))
          .slice(0, limit)
          .map((row: any, idx: number) => {
            const q = row.quotes.USD;
            const slug = String(row.id || '');
            const cleanId = slug.includes('-') ? slug.split('-').slice(1).join('-') : slug;
            return {
              id: cleanId.toLowerCase(),
              symbol: String(row.symbol || '').toUpperCase(),
              name: String(row.name || row.symbol || ''),
              image: `https://static.coinpaprika.com/coin/${encodeURIComponent(slug)}/logo.png`,
              marketCapRank: idx + 1,
              priceUsd: Number(q.price) || 0,
              marketCapUsd: Number(q.market_cap) || 0,
              volume24hUsd: Number(q.volume_24h) || 0,
              circulatingSupply: Number(row.circulating_supply || row.total_supply) || 0,
              change1hPct: Number.isFinite(Number(q.percent_change_1h))
                ? Number(q.percent_change_1h)
                : null,
              change24hPct: Number.isFinite(Number(q.percent_change_24h))
                ? Number(q.percent_change_24h)
                : 0,
              change7dPct: Number.isFinite(Number(q.percent_change_7d))
                ? Number(q.percent_change_7d)
                : null,
              sparkline7d: [],
              high24hUsd: null,
              low24hUsd: null,
              lastUpdated: typeof row.last_updated === 'string' ? row.last_updated : nowIso,
            };
          });
        return { coins, source: 'CoinPaprika', updatedAt: nowIso };
      }
    }
  } catch {
    // continue to next provider
  }

  // 3. CoinCap direct
  const ccRes = await fetch(`https://api.coincap.io/v2/assets?limit=${limit}`);
  if (!ccRes.ok) {
    throw new Error('Não foi possível carregar as cotações do Top 100 agora.');
  }
  const ccJson = await ccRes.json();
  const rows = Array.isArray(ccJson?.data) ? ccJson.data : [];
  const coins: TopMarketCoin[] = rows
    .filter((row: any) => row && Number(row.marketCapUsd) > 0 && Number(row.priceUsd) > 0)
    .sort((a: any, b: any) => Number(b.marketCapUsd) - Number(a.marketCapUsd))
    .slice(0, limit)
    .map((row: any, idx: number) => ({
      id: String(row.id || '').toLowerCase(),
      symbol: String(row.symbol || '').toUpperCase(),
      name: String(row.name || row.symbol || ''),
      image: undefined,
      marketCapRank: idx + 1,
      priceUsd: Number(row.priceUsd) || 0,
      marketCapUsd: Number(row.marketCapUsd) || 0,
      volume24hUsd: Number(row.volumeUsd24Hr) || 0,
      circulatingSupply: Number(row.supply) || 0,
      change1hPct: null,
      change24hPct: Number.isFinite(Number(row.changePercent24Hr))
        ? Number(row.changePercent24Hr)
        : 0,
      change7dPct: null,
      sparkline7d: [],
      high24hUsd: null,
      low24hUsd: null,
      lastUpdated: nowIso,
    }));
  if (coins.length === 0) {
    throw new Error('Nenhum ativo encontrado no momento.');
  }
  return { coins, source: 'CoinCap', updatedAt: nowIso };
}

export async function apiGetTopMarketCoins(
  forceRefresh = false,
  limit = 115
): Promise<TopMarketResponse> {
  try {
    const query = `?limit=${limit}${forceRefresh ? '&refresh=1' : ''}`;
    const res = await fetch(`/api/market/top100${query}`, {
      headers: { Accept: 'application/json' },
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const json = (await res.json()) as TopMarketResponse;
      if (Array.isArray(json?.coins) && json.coins.length >= 20) {
        return json;
      }
    }
  } catch {
    // fallback directly to browser market APIs
  }
  return fetchTopMarketDirectBrowser(limit);
}

const EXCLUDED_ALT_SYMBOLS_CLIENT = new Set([
  'BTC', 'USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD', 'USDP', 'USDD', 'PYUSD', 'USDE',
  'USD1', 'RLUSD', 'BUSD', 'FRAX', 'SUSDE', 'SUSDS', 'USDS', 'BSC-USD', 'USDT0',
  'WBTC', 'WETH', 'STETH', 'WSTETH', 'WEETH', 'CBETH', 'CBBTC', 'BTCB', 'RETH',
  'BETH', 'METH', 'FBTC', 'TBTC', 'SOLVBTC', 'LBTC', 'JITOSOL', 'BNSOL', 'MSOL',
  'PAXG', 'XAUT', 'WBNB',
]);

function labelFearGreedPt(v: number): string {
  if (v <= 24) return 'Medo extremo';
  if (v <= 44) return 'Medo';
  if (v <= 55) return 'Neutro';
  if (v <= 74) return 'Ganância';
  return 'Ganância extrema';
}

function labelAltcoinSeasonPt(v: number): string {
  if (v <= 25) return 'Temporada BTC';
  if (v >= 75) return 'Altcoin Season';
  return 'Neutro';
}

export async function apiGetMarketSentiment(forceRefresh = false): Promise<MarketSentiment> {
  try {
    const res = await fetch(`/api/market/sentiment${forceRefresh ? '?refresh=1' : ''}`, {
      headers: { Accept: 'application/json' },
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const json = (await res.json()) as MarketSentiment;
      if (json && (json.fearGreed || json.altcoinSeason)) {
        return json;
      }
    }
  } catch {
    // fall through to direct browser requests
  }

  let fearGreed: MarketSentiment['fearGreed'] = null;
  let altcoinSeason: MarketSentiment['altcoinSeason'] = null;

  await Promise.all([
    (async () => {
      try {
        const res = await fetch('https://api.alternative.me/fng/?limit=2');
        if (!res.ok) return;
        const json = await res.json();
        const latest = json?.data?.[0];
        const raw = Number(latest?.value);
        if (!Number.isFinite(raw)) return;
        const value = Math.max(0, Math.min(100, Math.round(raw)));
        const prev = Number(json?.data?.[1]?.value);
        fearGreed = {
          value,
          previousValue: Number.isFinite(prev) ? Math.max(0, Math.min(100, Math.round(prev))) : null,
          labelPt: labelFearGreedPt(value),
          updatedAt: new Date().toISOString(),
        };
      } catch {
        // ignore
      }
    })(),
    (async () => {
      try {
        const res = await fetch('https://api.coinpaprika.com/v1/tickers?quotes=USD');
        if (!res.ok) return;
        const data = await res.json();
        if (!Array.isArray(data)) return;
        const btc = data.find(
          (c: any) => String(c?.symbol || '').toUpperCase() === 'BTC' && Number(c?.rank) === 1
        );
        const btc30 = Number(btc?.quotes?.USD?.percent_change_30d);
        if (!Number.isFinite(btc30)) return;
        const alts = data
          .filter((c: any) => {
            const sym = String(c?.symbol || '').toUpperCase();
            return (
              Number(c?.rank) > 0 &&
              sym &&
              !EXCLUDED_ALT_SYMBOLS_CLIENT.has(sym) &&
              Number(c?.quotes?.USD?.market_cap) > 0 &&
              Number.isFinite(Number(c?.quotes?.USD?.percent_change_30d))
            );
          })
          .sort((a: any, b: any) => Number(b.quotes.USD.market_cap) - Number(a.quotes.USD.market_cap))
          .slice(0, 90);
        if (alts.length < 20) return;
        const beat = alts.filter((c: any) => Number(c.quotes.USD.percent_change_30d) > btc30).length;
        const value = Math.max(0, Math.min(100, Math.round((beat / alts.length) * 100)));
        altcoinSeason = {
          value,
          outperformingCount: beat,
          totalEvaluated: alts.length,
          btcChangePct: btc30,
          periodLabel: '30d',
          labelPt: labelAltcoinSeasonPt(value),
        };
      } catch {
        // ignore
      }
    })(),
  ]);

  return {
    fearGreed,
    altcoinSeason,
    updatedAt: new Date().toISOString(),
  };
}


