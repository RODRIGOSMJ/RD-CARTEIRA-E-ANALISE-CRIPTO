export interface TopMarketCoinRecord {
  id: string;
  symbol: string;
  name: string;
  image?: string;
  marketCapRank: number;
  priceUsd: number;
  marketCapUsd: number;
  volume24hUsd: number;
  circulatingSupply: number;
  change1hPct: number | null;
  change24hPct: number;
  change7dPct: number | null;
  sparkline7d: number[];
  high24hUsd: number | null;
  low24hUsd: number | null;
  lastUpdated: string;
}

export interface TopMarketPayload {
  coins: TopMarketCoinRecord[];
  source: string;
  updatedAt: string;
}

const CACHE_TTL_MS = 25_000;
let cachedPayload: TopMarketPayload | null = null;
let cachedAt = 0;

function downsampleSparkline(values: unknown, targetLen = 28): number[] {
  if (!Array.isArray(values) || values.length < 2) return [];
  const nums = values
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (nums.length <= targetLen) return nums;
  const out: number[] = [];
  for (let i = 0; i < targetLen; i++) {
    const idx = Math.round((i / (targetLen - 1)) * (nums.length - 1));
    out.push(nums[idx]);
  }
  return out;
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 9000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'RDCrypto/1.0',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFromCoinGecko(limit: number): Promise<TopMarketPayload> {
  const url =
    `https://api.coingecko.com/api/v3/coins/markets` +
    `?vs_currency=usd&order=market_cap_desc&per_page=${limit}&page=1` +
    `&sparkline=true&price_change_percentage=1h,24h,7d`;
  const data = await fetchJsonWithTimeout(url, 9500);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('CoinGecko retornou lista vazia.');
  }
  const nowIso = new Date().toISOString();
  const coins: TopMarketCoinRecord[] = data
    .filter((row) => row && Number(row.market_cap) > 0 && Number(row.current_price) > 0)
    .map((row, idx) => ({
      id: String(row.id || '').toLowerCase(),
      symbol: String(row.symbol || '').toUpperCase(),
      name: String(row.name || row.symbol || ''),
      image: typeof row.image === 'string' ? row.image : undefined,
      marketCapRank: Number(row.market_cap_rank) || idx + 1,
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
      sparkline7d: downsampleSparkline(row.sparkline_in_7d?.price, 28),
      high24hUsd: Number.isFinite(Number(row.high_24h)) ? Number(row.high_24h) : null,
      low24hUsd: Number.isFinite(Number(row.low_24h)) ? Number(row.low_24h) : null,
      lastUpdated: typeof row.last_updated === 'string' ? row.last_updated : nowIso,
    }))
    .sort((a, b) => b.marketCapUsd - a.marketCapUsd)
    .slice(0, limit)
    .map((c, idx) => ({ ...c, marketCapRank: idx + 1 }));

  if (coins.length === 0) {
    throw new Error('Nenhum ativo válido retornado pela CoinGecko.');
  }

  return { coins, source: 'CoinGecko', updatedAt: nowIso };
}

async function fetchFromCoinPaprika(limit: number): Promise<TopMarketPayload> {
  const data = await fetchJsonWithTimeout('https://api.coinpaprika.com/v1/tickers?quotes=USD', 9500);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('CoinPaprika retornou lista vazia.');
  }
  const nowIso = new Date().toISOString();
  const coins: TopMarketCoinRecord[] = data
    .filter((row) => row && row.rank > 0 && Number(row.quotes?.USD?.market_cap) > 0)
    .sort((a, b) => Number(b.quotes.USD.market_cap) - Number(a.quotes.USD.market_cap))
    .slice(0, limit)
    .map((row, idx) => {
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

async function fetchFromCoinCap(limit: number): Promise<TopMarketPayload> {
  const json = await fetchJsonWithTimeout(`https://api.coincap.io/v2/assets?limit=${limit}`, 9000);
  const rows = json?.data;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('CoinCap retornou lista vazia.');
  }
  const nowIso = new Date().toISOString();
  const coins: TopMarketCoinRecord[] = rows
    .filter((row) => row && Number(row.marketCapUsd) > 0 && Number(row.priceUsd) > 0)
    .sort((a, b) => Number(b.marketCapUsd) - Number(a.marketCapUsd))
    .slice(0, limit)
    .map((row, idx) => ({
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

  return { coins, source: 'CoinCap', updatedAt: nowIso };
}

export async function fetchTopMarketCoins(
  limit = 115,
  forceRefresh = false
): Promise<TopMarketPayload> {
  const safeLimit = Math.max(20, Math.min(150, Math.round(limit)));
  const now = Date.now();
  if (!forceRefresh && cachedPayload && now - cachedAt < CACHE_TTL_MS) {
    return {
      ...cachedPayload,
      coins: cachedPayload.coins.slice(0, safeLimit),
    };
  }

  const providers = [
    () => fetchFromCoinGecko(safeLimit),
    () => fetchFromCoinPaprika(safeLimit),
    () => fetchFromCoinCap(safeLimit),
  ];

  let lastError: unknown = null;
  for (const provider of providers) {
    try {
      const payload = await provider();
      if (payload.coins.length >= 20) {
        cachedPayload = payload;
        cachedAt = Date.now();
        return payload;
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (cachedPayload) {
    return {
      ...cachedPayload,
      coins: cachedPayload.coins.slice(0, safeLimit),
    };
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Não foi possível carregar o ranking Top 100 no momento.');
}

export default async function handler(req: any, res: any) {
  try {
    const force = req?.query?.refresh === '1';
    const rawLimit = Number(req?.query?.limit ?? 115);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 115;
    const payload = await fetchTopMarketCoins(limit, force);
    res.setHeader('Cache-Control', 's-maxage=20, stale-while-revalidate=40');
    res.status(200).json(payload);
  } catch (err: any) {
    res.status(502).json({
      error: err?.message || 'Erro ao buscar ranking Top 100 de criptomoedas.',
    });
  }
}
