import type {
  AssetChartRange,
  AssetGroundingSource,
  AssetNewsItem,
  ChartPoint,
  MarketSnapshot,
  WatchlistAsset,
} from '../src/types/crypto.ts';
import {
  calculateBollingerArray,
  calculateEMAArray,
  calculateRSIArray,
  computeTechnicalIndicators,
} from './indicators.ts';

interface CachedSeries {
  timestamps: number[];
  opens?: number[];
  highs?: number[];
  lows?: number[];
  closes: number[];
  volumes: number[];
  fetchedAt: number;
}

const seriesCache = new Map<string, CachedSeries>();
const snapshotCache = new Map<string, { data: MarketSnapshot; fetchedAt: number }>();
let cachedUsdBrl = { rate: 5.75, fetchedAt: 0 };

const SNAPSHOT_TTL_MS = 4_500;
const SERIES_TTL_MS = 60_000;
const USD_BRL_TTL_MS = 5_000;
let inFlightUsdBrlPromise: Promise<number> | null = null;

export async function getUsdBrlRate(forceRefresh = false): Promise<number> {
  if (!forceRefresh && cachedUsdBrl.fetchedAt > 0 && Date.now() - cachedUsdBrl.fetchedAt < USD_BRL_TTL_MS) {
    return cachedUsdBrl.rate;
  }

  if (inFlightUsdBrlPromise) {
    return inFlightUsdBrlPromise;
  }

  inFlightUsdBrlPromise = (async () => {
    // 1. Yahoo Finance Real-Time FX (BRL=X) — tick-by-tick market rate
    try {
      const res = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/BRL=X?interval=1m&range=1d&_t=${Date.now()}`,
        {
          cache: 'no-store',
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(4000),
        }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          chart?: { result?: Array<{ meta?: { regularMarketPrice?: number } }> };
        };
        const parsed = Number(json?.chart?.result?.[0]?.meta?.regularMarketPrice);
        if (Number.isFinite(parsed) && parsed > 1) {
          cachedUsdBrl = { rate: parsed, fetchedAt: Date.now() };
          return parsed;
        }
      }
    } catch {
      // Fallback to Coinbase
    }

    // 2. Coinbase live exchange rates (USD -> BRL)
    try {
      const res = await fetch(`https://api.coinbase.com/v2/exchange-rates?currency=USD&_t=${Date.now()}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as { data?: { rates?: { BRL?: string } } };
        const parsed = Number(json?.data?.rates?.BRL);
        if (Number.isFinite(parsed) && parsed > 1) {
          cachedUsdBrl = { rate: parsed, fetchedAt: Date.now() };
          return parsed;
        }
      }
    } catch {
      // Fallback to AwesomeAPI
    }

    // 3. AwesomeAPI USD-BRL (live commercial dollar)
    try {
      const res = await fetch('https://economia.awesomeapi.com.br/json/last/USD-BRL', {
        cache: 'no-store',
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as { USDBRL?: { bid?: string } };
        const parsed = Number(json?.USDBRL?.bid);
        if (Number.isFinite(parsed) && parsed > 1) {
          cachedUsdBrl = { rate: parsed, fetchedAt: Date.now() };
          return parsed;
        }
      }
    } catch {
      // Fallback to Frankfurter / Open ER API
    }

    // 4. Frankfurter (ECB reference)
    try {
      const res = await fetch('https://api.frankfurter.app/latest?from=USD&to=BRL', {
        cache: 'no-store',
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as { rates?: { BRL?: number } };
        const parsed = Number(json?.rates?.BRL);
        if (Number.isFinite(parsed) && parsed > 1) {
          cachedUsdBrl = { rate: parsed, fetchedAt: Date.now() };
          return parsed;
        }
      }
    } catch {
      // Fallback to Open ER API
    }

    // 5. Open ER API (last resort)
    try {
      const res = await fetch('https://open.er-api.com/v6/latest/USD', {
        cache: 'no-store',
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as { rates?: { BRL?: number } };
        const parsed = Number(json?.rates?.BRL);
        if (Number.isFinite(parsed) && parsed > 1) {
          cachedUsdBrl = { rate: parsed, fetchedAt: Date.now() };
          return parsed;
        }
      }
    } catch {
      // keep cached
    }

    return cachedUsdBrl.rate;
  })().finally(() => {
    inFlightUsdBrlPromise = null;
  });

  return inFlightUsdBrlPromise;
}

async function fetchBinance24hr(symbols: string[]): Promise<Map<string, any>> {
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
    // fallback to individual requests below
  }

  // If one symbol is invalid on Binance Spot (causing batch 400), query individually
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
        // ignore missing symbol
      }
    })
  );

  return map;
}

async function fetchBinanceKlines(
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

async function fetchCoinGeckoMarkets(ids: string[]): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  if (ids.length === 0) return map;
  try {
    const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${encodeURIComponent(
      ids.join(',')
    )}&sparkline=true&price_change_percentage=24h,7d`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return map;
    const data = (await res.json()) as any[];
    if (Array.isArray(data)) {
      for (const item of data) {
        if (item?.id) map.set(item.id, item);
      }
    }
  } catch {
    // ignore
  }
  return map;
}

async function fetchCoinGeckoSeries(
  coinId: string,
  days = 7
): Promise<CachedSeries | null> {
  try {
    const url = `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(
      coinId
    )}/market_chart?vs_currency=usd&days=${days}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      prices?: [number, number][];
      total_volumes?: [number, number][];
    };
    if (!Array.isArray(json.prices) || json.prices.length < 10) return null;

    const timestamps = json.prices.map((p) => p[0]);
    const closes = json.prices.map((p) => p[1]);
    const volumes = Array.isArray(json.total_volumes)
      ? json.total_volumes.map((v) => v[1])
      : closes.map(() => 1);
    return { timestamps, closes, volumes, fetchedAt: Date.now() };
  } catch {
    return null;
  }
}

async function fetchCryptoComparePrice(symbol: string): Promise<number | null> {
  try {
    const res = await fetch(
      `https://api.coinbase.com/v2/prices/${encodeURIComponent(
        symbol.toUpperCase()
      )}-USD/spot`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (res.ok) {
      const json = (await res.json()) as { data?: { amount?: string } };
      const parsed = Number(json?.data?.amount);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

async function fetchCryptoCompareSeries(
  symbol: string,
  limit = 168,
  mode: 'hour' | 'day' | 'allDay' = 'hour'
): Promise<CachedSeries | null> {
  try {
    const endpoint =
      mode === 'hour'
        ? `https://min-api.cryptocompare.com/data/v2/histohour?fsym=${encodeURIComponent(
            symbol.toUpperCase()
          )}&tsym=USD&limit=${limit}`
        : mode === 'allDay'
        ? `https://min-api.cryptocompare.com/data/v2/histoday?fsym=${encodeURIComponent(
            symbol.toUpperCase()
          )}&tsym=USD&allData=true`
        : `https://min-api.cryptocompare.com/data/v2/histoday?fsym=${encodeURIComponent(
            symbol.toUpperCase()
          )}&tsym=USD&limit=${limit}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(7000) });
    if (!res.ok) return null;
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
    if (rows.length < 10) return null;
    return {
      timestamps: rows.map((r) => r.time * 1000),
      opens: rows.map((r) => (Number.isFinite(r.open) && Number(r.open) > 0 ? Number(r.open) : r.close)),
      highs: rows.map((r) => (Number.isFinite(r.high) && Number(r.high) > 0 ? Number(r.high) : r.close)),
      lows: rows.map((r) => (Number.isFinite(r.low) && Number(r.low) > 0 ? Number(r.low) : r.close)),
      closes: rows.map((r) => r.close),
      volumes: rows.map((r) => r.volumeto ?? 0),
      fetchedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

function downsampleSeries(series: CachedSeries, maxPoints = 360): CachedSeries {
  if (series.closes.length <= maxPoints) return series;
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
  return { timestamps, opens, highs, lows, closes, volumes, fetchedAt: series.fetchedAt };
}

export async function getSeriesForAsset(
  asset: WatchlistAsset,
  range: AssetChartRange = '7d'
): Promise<CachedSeries | null> {
  const cacheKey = `${asset.id}:${range}`;
  const cached = seriesCache.get(cacheKey);
  const ttl =
    range === 'live'
      ? 5_000
      : range === '15m' || range === '1h'
      ? 15_000
      : range === '24h' || range === '4h'
      ? 30_000
      : SERIES_TTL_MS;
  if (cached && Date.now() - cached.fetchedAt < ttl) {
    return cached;
  }

  let series: CachedSeries | null = null;
  const binancePair = asset.binanceSymbol || `${asset.symbol.toUpperCase()}USDT`;

  if (range === 'live') {
    series = await fetchBinanceKlines(binancePair, '1m', 120);
  } else if (range === '15m') {
    series = await fetchBinanceKlines(binancePair, '15m', 140);
  } else if (range === '1h') {
    series = await fetchBinanceKlines(binancePair, '1h', 140);
  } else if (range === '4h') {
    series = await fetchBinanceKlines(binancePair, '4h', 140);
  } else if (range === '24h') {
    series = await fetchBinanceKlines(binancePair, '15m', 96);
  } else if (range === '7d') {
    series = await fetchBinanceKlines(binancePair, '1h', 168);
  } else if (range === '30d') {
    series = await fetchBinanceKlines(binancePair, '4h', 180);
  } else if (range === '90d') {
    series = await fetchBinanceKlines(binancePair, '12h', 180);
  } else if (range === '1y') {
    series = await fetchBinanceKlines(binancePair, '1d', 365);
  } else {
    // 'all': fetch complete inception-to-today series
    series = await fetchCryptoCompareSeries(asset.symbol, 2000, 'allDay');
    if (!series) {
      series = await fetchBinanceKlines(binancePair, '1w', 1000);
    }
  }

  if (!series) {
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
    series = await fetchCoinGeckoSeries(asset.id, days);
  }

  if (!series) {
    if (range === '1y' || range === 'all') {
      series = await fetchCryptoCompareSeries(
        asset.symbol,
        range === 'all' ? 2000 : 365,
        range === 'all' ? 'allDay' : 'day'
      );
    } else {
      const limit =
        range === 'live' || range === '15m' || range === '24h'
          ? 48
          : range === '1h' || range === '7d'
          ? 168
          : 300;
      series = await fetchCryptoCompareSeries(asset.symbol, limit, 'hour');
    }
  }

  if (series) {
    const normalized = downsampleSeries(series, 380);
    seriesCache.set(cacheKey, normalized);
    return normalized;
  }

  return cached ?? null;
}

export async function fetchMarketSnapshots(
  assets: WatchlistAsset[],
  forceRefresh = false
): Promise<Record<string, MarketSnapshot>> {
  const now = Date.now();
  const result: Record<string, MarketSnapshot> = {};

  if (!forceRefresh) {
    let allFresh = true;
    for (const asset of assets) {
      const cached = snapshotCache.get(asset.id);
      if (cached && now - cached.fetchedAt < SNAPSHOT_TTL_MS) {
        result[asset.id] = cached.data;
      } else {
        allFresh = false;
      }
    }
    if (allFresh && Object.keys(result).length === assets.length) {
      return result;
    }
  }

  const binancePairs = assets.map((a) => a.binanceSymbol || `${a.symbol.toUpperCase()}USDT`);
  const [binanceMap, cgMap] = await Promise.all([
    fetchBinance24hr(binancePairs),
    fetchCoinGeckoMarkets(assets.map((a) => a.id)),
  ]);

  await Promise.all(
    assets.map(async (asset) => {
      const pair = asset.binanceSymbol || `${asset.symbol.toUpperCase()}USDT`;
      const bData = binanceMap.get(pair);
      const cgData = cgMap.get(asset.id);

      let series = await getSeriesForAsset(asset, '7d');
      if (!series && cgData?.sparkline_in_7d?.price?.length > 10) {
        const prices = cgData.sparkline_in_7d.price as number[];
        const step = (7 * 24 * 3600 * 1000) / prices.length;
        const start = now - 7 * 24 * 3600 * 1000;
        series = {
          timestamps: prices.map((_, idx) => Math.round(start + idx * step)),
          closes: prices,
          volumes: prices.map(() => 1),
          fetchedAt: now,
        };
      }

      let priceUsd = bData ? Number(bData.lastPrice) : cgData ? Number(cgData.current_price) : 0;
      if (!priceUsd || !Number.isFinite(priceUsd)) {
        const ccPrice = await fetchCryptoComparePrice(asset.symbol);
        if (ccPrice) priceUsd = ccPrice;
      }

      const prevCached = snapshotCache.get(asset.id)?.data;
      if (!priceUsd && prevCached) {
        result[asset.id] = prevCached;
        return;
      }

      const closes = series?.closes ?? (priceUsd ? [priceUsd] : []);
      const volumes = series?.volumes;

      if (priceUsd > 0 && closes.length > 0) {
        closes[closes.length - 1] = priceUsd;
      }

      const indicators = computeTechnicalIndicators(closes, volumes);
      const first7d = closes[0] ?? priceUsd;
      const computed7dPct =
        first7d > 0 && priceUsd > 0 ? ((priceUsd - first7d) / first7d) * 100 : 0;

      // Compute 1h change from the previous hourly candle
      const prev1hPrice = closes.length >= 2 ? closes[closes.length - 2] : priceUsd;
      const computed1hPct =
        prev1hPrice > 0 && priceUsd > 0 ? ((priceUsd - prev1hPrice) / prev1hPrice) * 100 : 0;

      const change24hPct = bData
        ? Number(bData.priceChangePercent)
        : cgData?.price_change_percentage_24h ?? 0;

      const change7dPct =
        typeof cgData?.price_change_percentage_7d_in_currency === 'number'
          ? cgData.price_change_percentage_7d_in_currency
          : computed7dPct;

      const high24hUsd = bData
        ? Number(bData.highPrice)
        : cgData?.high_24h ?? priceUsd * 1.02;
      const low24hUsd = bData
        ? Number(bData.lowPrice)
        : cgData?.low_24h ?? priceUsd * 0.98;
      const volume24hUsd = bData
        ? Number(bData.quoteVolume)
        : cgData?.total_volume ?? 0;
      const marketCapUsd = cgData?.market_cap ?? 0;

      const sparklineRaw = closes.slice(-42);
      const sourceLabel = bData
        ? 'Binance Spot'
        : cgData
        ? 'CoinGecko'
        : 'CryptoCompare';

      const snapshot: MarketSnapshot = {
        id: asset.id,
        symbol: asset.symbol,
        name: asset.name,
        priceUsd: priceUsd || closes[closes.length - 1] || 0,
        change1hPct: Number(computed1hPct.toFixed(2)),
        change24hPct: Number(change24hPct.toFixed(2)),
        change7dPct: Number(change7dPct.toFixed(2)),
        high24hUsd,
        low24hUsd,
        volume24hUsd,
        marketCapUsd,
        sparkline7d: sparklineRaw,
        indicators,
        updatedAt: new Date().toISOString(),
        dataSource: sourceLabel,
      };

      snapshotCache.set(asset.id, { data: snapshot, fetchedAt: now });
      result[asset.id] = snapshot;
    })
  );

  return result;
}

export async function getAssetChartSeries(
  asset: WatchlistAsset,
  range: AssetChartRange
): Promise<ChartPoint[]> {
  const series = await getSeriesForAsset(asset, range);
  if (!series || series.closes.length === 0) return [];

  const ema9 = calculateEMAArray(series.closes, 9);
  const ema21 = calculateEMAArray(series.closes, 21);
  const bb = calculateBollingerArray(series.closes, 20, 2);
  const rsi = calculateRSIArray(series.closes, 14);

  return series.closes.map((price, idx) => {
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
  });
}

export async function getPortfolioHistorySeries(
  holdings: Array<{
    coinId: string;
    symbol: string;
    name: string;
    quantity: number;
    costBasisUsd: number;
  }>,
  totalCostBasisUsd: number,
  range: '24h' | '7d' | '30d' | '90d' | 'all'
) {
  const btcAsset: WatchlistAsset = {
    id: 'bitcoin',
    symbol: 'BTC',
    name: 'Bitcoin',
    binanceSymbol: 'BTCUSDT',
    addedAt: '',
  };

  const btcSeries = await getSeriesForAsset(btcAsset, range);
  if (!btcSeries || btcSeries.timestamps.length < 2) {
    return [];
  }

  // Fetch historical series for each held coin in parallel
  const coinSeriesMap = new Map<string, CachedSeries>();
  await Promise.all(
    holdings.map(async (h) => {
      if (h.coinId === 'bitcoin') {
        coinSeriesMap.set(h.coinId, btcSeries);
        return;
      }
      const s = await getSeriesForAsset(
        {
          id: h.coinId,
          symbol: h.symbol,
          name: h.name,
          binanceSymbol: `${h.symbol.toUpperCase()}USDT`,
          addedAt: '',
        },
        range
      );
      if (s && s.closes.length > 0) {
        coinSeriesMap.set(h.coinId, s);
      }
    })
  );

  const btcFirst = btcSeries.closes[0] || 1;
  const pointCount = btcSeries.timestamps.length;

  const findPriceAt = (series: CachedSeries, targetTs: number) => {
    // Binary/nearest lookup by ratio for aligned candle lengths
    if (series.closes.length === 0) return 0;
    let bestIdx = 0;
    let minDiff = Math.abs(series.timestamps[0] - targetTs);
    for (let i = 1; i < series.timestamps.length; i++) {
      const diff = Math.abs(series.timestamps[i] - targetTs);
      if (diff <= minDiff) {
        minDiff = diff;
        bestIdx = i;
      } else {
        break;
      }
    }
    return series.closes[bestIdx] ?? 0;
  };

  const points = [];
  for (let i = 0; i < pointCount; i++) {
    const ts = btcSeries.timestamps[i];
    const btcPrice = btcSeries.closes[i];
    const btcTrendPct = ((btcPrice - btcFirst) / btcFirst) * 100;

    let totalValueUsd = 0;
    for (const h of holdings) {
      if (h.quantity <= 0) continue;
      const s = coinSeriesMap.get(h.coinId);
      if (s) {
        totalValueUsd += h.quantity * findPriceAt(s, ts);
      }
    }

    const profitPct =
      totalCostBasisUsd > 0
        ? ((totalValueUsd - totalCostBasisUsd) / totalCostBasisUsd) * 100
        : 0;

    points.push({
      timestamp: ts,
      totalValueUsd: Number(totalValueUsd.toFixed(2)),
      costBasisUsd: Number(totalCostBasisUsd.toFixed(2)),
      profitPct: Number(profitPct.toFixed(2)),
      btcTrendPct: Number(btcTrendPct.toFixed(2)),
    });
  }

  return points;
}

export async function fetchSingleCoinPriceUsd(
  coinId: string,
  symbol: string
): Promise<number | null> {
  const pair = `${symbol.toUpperCase()}USDT`;
  try {
    const res = await fetch(
      `https://data-api.binance.vision/api/v3/ticker/price?symbol=${encodeURIComponent(pair)}`,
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

  const cbPrice = await fetchCryptoComparePrice(symbol);
  if (cbPrice) return cbPrice;

  try {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(
        coinId
      )}&vs_currencies=usd`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (res.ok) {
      const json = (await res.json()) as Record<string, { usd?: number }>;
      const p = Number(json[coinId]?.usd);
      if (Number.isFinite(p) && p > 0) return p;
    }
  } catch {
    // fallback
  }

  return null;
}

const searchCache = new Map<
  string,
  { results: Array<{ id: string; symbol: string; name: string; marketCapRank: number | null }>; fetchedAt: number }
>();

export async function searchCryptos(
  query: string
): Promise<Array<{ id: string; symbol: string; name: string; marketCapRank: number | null }>> {
  const q = query.trim().toLowerCase();
  if (!q) return [];

  const cached = searchCache.get(q);
  if (cached && Date.now() - cached.fetchedAt < 5 * 60_000) {
    return cached.results;
  }

  try {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(q)}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (res.ok) {
      const json = (await res.json()) as {
        coins?: Array<{ id: string; symbol: string; name: string; market_cap_rank: number | null }>;
      };
      const results = (json.coins ?? []).slice(0, 10).map((c) => ({
        id: c.id,
        symbol: c.symbol.toUpperCase(),
        name: c.name,
        marketCapRank: c.market_cap_rank,
      }));
      if (results.length > 0) {
        searchCache.set(q, { results, fetchedAt: Date.now() });
        return results;
      }
    }
  } catch {
    // fallback to CoinPaprika search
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
      const results = (json.currencies ?? []).slice(0, 10).map((c) => ({
        id: c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        symbol: c.symbol.toUpperCase(),
        name: c.name,
        marketCapRank: c.rank && c.rank > 0 ? c.rank : null,
      }));
      if (results.length > 0) {
        searchCache.set(q, { results, fetchedAt: Date.now() });
        return results;
      }
    }
  } catch {
    // ignore
  }

  return [];
}

export interface CoinFactualProfileAndNews {
  originYear: string;
  startedAt: string | null;
  foundersOrOrigin: string;
  consensusAndNetwork: string;
  description: string;
  rank: number | null;
  marketCapUsd: number | null;
  athPriceUsd: number | null;
  athDate: string | null;
  percentFromAth: number | null;
  totalSupply: number | null;
  maxSupply: number | null;
  websiteUrl: string | null;
  news: AssetNewsItem[];
  sources: AssetGroundingSource[];
}

const KNOWN_PAPRIKA_IDS: Record<string, string> = {
  bitcoin: 'btc-bitcoin',
  ethereum: 'eth-ethereum',
  solana: 'sol-solana',
  binancecoin: 'bnb-binance-coin',
  ripple: 'xrp-xrp',
  cardano: 'ada-cardano',
  dogecoin: 'doge-dogecoin',
  avalanche: 'avax-avalanche',
  'avalanche-2': 'avax-avalanche',
  chainlink: 'link-chainlink',
  polkadot: 'dot-polkadot',
  tron: 'trx-tron',
  toncoin: 'ton-toncoin',
  'the-open-network': 'ton-toncoin',
  sui: 'sui-sui',
  near: 'near-near-protocol',
  litecoin: 'ltc-litecoin',
  uniswap: 'uni-uniswap',
  polygon: 'matic-polygon',
  'matic-network': 'matic-polygon',
  'polygon-ecosystem-token': 'pol-polygon-ecosystem-token',
  arbitrum: 'arb-arbitrum',
  optimism: 'op-optimism',
  aptos: 'apt-aptos',
  'shiba-inu': 'shib-shiba-inu',
  pepe: 'pepe-pepe',
  stellar: 'xlm-stellar',
  cosmos: 'atom-cosmos',
  aave: 'aave-aave',
  injective: 'inj-injective-protocol',
  'injective-protocol': 'inj-injective-protocol',
  render: 'rndr-render-token',
  'render-token': 'rndr-render-token',
};

const factualProfileCache = new Map<
  string,
  { data: Omit<CoinFactualProfileAndNews, 'news' | 'sources'>; fetchedAt: number }
>();
const liveNewsCache = new Map<
  string,
  { news: AssetNewsItem[]; sources: AssetGroundingSource[]; fetchedAt: number }
>();

function stripXmlHtml(input: string): string {
  return input
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
  const match = block.match(re);
  return match ? stripXmlHtml(match[1]) : '';
}

function parseRssItems(xml: string, defaultSource: string): Array<{
  title: string;
  summary: string;
  url: string;
  source: string;
  timestampMs: number;
}> {
  const items: Array<{
    title: string;
    summary: string;
    url: string;
    source: string;
    timestampMs: number;
  }> = [];
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  for (const raw of itemMatches.slice(0, 25)) {
    const title = parseRssTag(raw, 'title');
    const url = parseRssTag(raw, 'link');
    const desc = parseRssTag(raw, 'description');
    const pubDate = parseRssTag(raw, 'pubDate');
    const parsedTime = pubDate ? Date.parse(pubDate) : NaN;
    if (title && url.startsWith('http')) {
      items.push({
        title,
        summary: desc.slice(0, 240),
        url,
        source: defaultSource,
        timestampMs: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
      });
    }
  }
  return items;
}

async function resolveCoinPaprikaId(
  coinId: string,
  symbol: string,
  name: string
): Promise<string | null> {
  const lowerId = coinId.toLowerCase();
  if (KNOWN_PAPRIKA_IDS[lowerId]) return KNOWN_PAPRIKA_IDS[lowerId];
  const symLower = symbol.toLowerCase();
  if (/^[a-z0-9]+-[a-z0-9-]+$/.test(lowerId) && lowerId.startsWith(`${symLower}-`)) {
    return lowerId;
  }

  try {
    const res = await fetch(
      `https://api.coinpaprika.com/v1/search?q=${encodeURIComponent(symbol)}&c=currencies&limit=8`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (res.ok) {
      const json = (await res.json()) as {
        currencies?: Array<{ id: string; symbol: string; name: string; rank: number }>;
      };
      const list = json.currencies ?? [];
      const exactBoth = list.find(
        (c) =>
          c.symbol.toUpperCase() === symbol.toUpperCase() &&
          c.name.toLowerCase() === name.toLowerCase()
      );
      if (exactBoth) return exactBoth.id;
      const exactSym = list
        .filter((c) => c.symbol.toUpperCase() === symbol.toUpperCase() && c.rank > 0)
        .sort((a, b) => a.rank - b.rank)[0];
      if (exactSym) return exactSym.id;
      if (list[0]?.id) return list[0].id;
    }
  } catch {
    // ignore
  }
  return null;
}

export async function fetchCoinFactualProfileAndNews(params: {
  coinId: string;
  symbol: string;
  name: string;
  forceRefresh?: boolean;
}): Promise<CoinFactualProfileAndNews> {
  const { coinId, symbol, name, forceRefresh = false } = params;
  const cacheKey = `${coinId.toLowerCase()}_${symbol.toUpperCase()}`;

  let profileData = factualProfileCache.get(cacheKey);
  if (!profileData || Date.now() - profileData.fetchedAt > 30 * 60_000) {
    let originYear = '—';
    let startedAt: string | null = null;
    let foundersOrOrigin = 'Ecossistema descentralizado';
    let consensusAndNetwork = 'Blockchain pública';
    let description = '';
    let rank: number | null = null;
    let marketCapUsd: number | null = null;
    let athPriceUsd: number | null = null;
    let athDate: string | null = null;
    let percentFromAth: number | null = null;
    let totalSupply: number | null = null;
    let maxSupply: number | null = null;
    let websiteUrl: string | null = null;

    const paprikaId = await resolveCoinPaprikaId(coinId, symbol, name);
    if (paprikaId) {
      const [coinRes, tickerRes] = await Promise.allSettled([
        fetch(`https://api.coinpaprika.com/v1/coins/${encodeURIComponent(paprikaId)}`, {
          signal: AbortSignal.timeout(4500),
        }),
        fetch(`https://api.coinpaprika.com/v1/tickers/${encodeURIComponent(paprikaId)}`, {
          signal: AbortSignal.timeout(4500),
        }),
      ]);

      if (coinRes.status === 'fulfilled' && coinRes.value.ok) {
        const coinJson = (await coinRes.value.json()) as any;
        const startRaw = coinJson?.started_at || coinJson?.first_data_at;
        if (startRaw && typeof startRaw === 'string') {
          const dt = new Date(startRaw);
          if (!Number.isNaN(dt.getTime())) {
            startedAt = dt.toISOString();
            originYear = String(dt.getUTCFullYear());
          }
        }
        const teamList: Array<{ name?: string; position?: string }> = Array.isArray(coinJson?.team)
          ? coinJson.team
          : [];
        if (teamList.length > 0) {
          foundersOrOrigin = teamList
            .slice(0, 3)
            .map((t) => (t.position ? `${t.name} (${t.position})` : t.name))
            .filter(Boolean)
            .join(', ');
        } else if (coinJson?.org_structure) {
          foundersOrOrigin = String(coinJson.org_structure);
        }
        const proof = coinJson?.proof_type ? String(coinJson.proof_type) : '';
        const algo = coinJson?.hash_algorithm ? String(coinJson.hash_algorithm) : '';
        if (proof && algo && proof !== 'None') {
          consensusAndNetwork = `${proof} (${algo})`;
        } else if (proof && proof !== 'None') {
          consensusAndNetwork = proof;
        }
        if (typeof coinJson?.description === 'string') {
          description = coinJson.description.trim();
        }
        if (typeof coinJson?.rank === 'number' && coinJson.rank > 0) {
          rank = coinJson.rank;
        }
        const site = coinJson?.links?.website?.[0];
        if (typeof site === 'string' && site.startsWith('http')) {
          websiteUrl = site;
        }
      }

      if (tickerRes.status === 'fulfilled' && tickerRes.value.ok) {
        const tickerJson = (await tickerRes.value.json()) as any;
        const usdQuote = tickerJson?.quotes?.USD;
        if (typeof tickerJson?.rank === 'number' && tickerJson.rank > 0) {
          rank = tickerJson.rank;
        }
        if (typeof usdQuote?.market_cap === 'number') marketCapUsd = usdQuote.market_cap;
        if (typeof usdQuote?.ath_price === 'number') athPriceUsd = usdQuote.ath_price;
        if (typeof usdQuote?.ath_date === 'string') athDate = usdQuote.ath_date;
        if (typeof usdQuote?.percent_from_price_ath === 'number') {
          percentFromAth = usdQuote.percent_from_price_ath;
        }
        if (typeof tickerJson?.total_supply === 'number') totalSupply = tickerJson.total_supply;
        if (typeof tickerJson?.max_supply === 'number') maxSupply = tickerJson.max_supply;
      }
    }

    profileData = {
      data: {
        originYear,
        startedAt,
        foundersOrOrigin,
        consensusAndNetwork,
        description,
        rank,
        marketCapUsd,
        athPriceUsd,
        athDate,
        percentFromAth,
        totalSupply,
        maxSupply,
        websiteUrl,
      },
      fetchedAt: Date.now(),
    };
    factualProfileCache.set(cacheKey, profileData);
  }

  let newsEntry = liveNewsCache.get(cacheKey);
  if (forceRefresh || !newsEntry || Date.now() - newsEntry.fetchedAt > 5 * 60_000) {
    const collected: Array<{
      title: string;
      summary: string;
      url: string;
      source: string;
      timestampMs: number;
      relevant: boolean;
    }> = [];

    const nameRegex = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const symRegex = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const isRelevant = (text: string) => nameRegex.test(text) || symRegex.test(text);

    const [yahooRes, livecoinsRes, cointelegraphRes] = await Promise.allSettled([
      fetch(
        `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(
          `${name} crypto`
        )}&newsCount=6`,
        {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(4500),
        }
      ),
      fetch('https://livecoins.com.br/feed/', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(4500),
      }),
      fetch('https://cointelegraph.com/rss', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(4500),
      }),
    ]);

    if (yahooRes.status === 'fulfilled' && yahooRes.value.ok) {
      try {
        const yJson = (await yahooRes.value.json()) as { news?: any[] };
        for (const n of yJson.news ?? []) {
          if (n?.title && n?.link) {
            const title = String(n.title);
            collected.push({
              title,
              summary: '',
              url: String(n.link),
              source: String(n.publisher || 'Yahoo Finance'),
              timestampMs:
                typeof n.providerPublishTime === 'number'
                  ? n.providerPublishTime * 1000
                  : Date.now(),
              relevant: isRelevant(title),
            });
          }
        }
      } catch {
        // ignore parse error
      }
    }

    if (livecoinsRes.status === 'fulfilled' && livecoinsRes.value.ok) {
      try {
        const xml = await livecoinsRes.value.text();
        for (const item of parseRssItems(xml, 'Livecoins (PT-BR)')) {
          collected.push({
            ...item,
            relevant: isRelevant(`${item.title} ${item.summary}`),
          });
        }
      } catch {
        // ignore parse error
      }
    }

    if (cointelegraphRes.status === 'fulfilled' && cointelegraphRes.value.ok) {
      try {
        const xml = await cointelegraphRes.value.text();
        for (const item of parseRssItems(xml, 'Cointelegraph')) {
          collected.push({
            ...item,
            relevant: isRelevant(`${item.title} ${item.summary}`),
          });
        }
      } catch {
        // ignore parse error
      }
    }

    const seenLinks = new Set<string>();
    const deduped = collected.filter((c) => {
      const key = c.title.toLowerCase();
      if (seenLinks.has(c.url) || seenLinks.has(key)) return false;
      seenLinks.add(c.url);
      seenLinks.add(key);
      return true;
    });

    const relevantItems = deduped
      .filter((c) => c.relevant)
      .sort((a, b) => b.timestampMs - a.timestampMs);
    const marketFallback = deduped
      .filter((c) => !c.relevant)
      .sort((a, b) => b.timestampMs - a.timestampMs);

    const chosen = [...relevantItems, ...marketFallback].slice(0, 6);
    const news: AssetNewsItem[] = chosen.map((item) => ({
      title: item.title,
      summary:
        item.summary ||
        (item.relevant
          ? `Notícia relacionada a ${name} (${symbol.toUpperCase()}) publicada em ${item.source}.`
          : `Destaque atual do mercado cripto geral publicado em ${item.source}.`),
      impact: 'neutro',
      source: item.source,
      publishedAt: new Date(item.timestampMs).toLocaleDateString('pt-BR', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      }),
      url: item.url,
    }));

    const sources: AssetGroundingSource[] = chosen.slice(0, 5).map((item) => ({
      title: `${item.source}: ${item.title.slice(0, 55)}`,
      url: item.url,
    }));
    if (profileData.data.websiteUrl) {
      sources.unshift({
        title: `Site Oficial — ${name}`,
        url: profileData.data.websiteUrl,
      });
    }

    newsEntry = { news, sources, fetchedAt: Date.now() };
    liveNewsCache.set(cacheKey, newsEntry);
  }

  return {
    ...profileData.data,
    news: newsEntry.news,
    sources: newsEntry.sources,
  };
}
