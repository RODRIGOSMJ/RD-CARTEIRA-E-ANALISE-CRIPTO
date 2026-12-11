export interface FearGreedData {
  value: number; // 0-100
  previousValue: number | null;
  labelPt: string;
  updatedAt: string;
}

export interface AltcoinSeasonData {
  value: number; // 0-100
  outperformingCount: number;
  totalEvaluated: number;
  btcChangePct: number;
  periodLabel: '30d' | '7d';
  labelPt: string;
}

export interface MarketSentimentPayload {
  fearGreed: FearGreedData | null;
  altcoinSeason: AltcoinSeasonData | null;
  updatedAt: string;
}

const EXCLUDED_ALT_SYMBOLS = new Set([
  'BTC',
  'USDT',
  'USDC',
  'DAI',
  'FDUSD',
  'TUSD',
  'USDP',
  'USDD',
  'PYUSD',
  'USDE',
  'USD1',
  'RLUSD',
  'BUSD',
  'FRAX',
  'SUSDE',
  'SUSDS',
  'USDS',
  'BSC-USD',
  'USDT0',
  'USDG',
  'WBTC',
  'WETH',
  'STETH',
  'WSTETH',
  'WEETH',
  'CBETH',
  'CBBTC',
  'BTCB',
  'RETH',
  'BETH',
  'METH',
  'FBTC',
  'TBTC',
  'SOLVBTC',
  'LBTC',
  'JITOSOL',
  'BNSOL',
  'MSOL',
  'EZETH',
  'RSETH',
  'PAXG',
  'XAUT',
  'WBNB',
]);

const CACHE_TTL_MS = 5 * 60_000;
let cached: MarketSentimentPayload | null = null;
let cachedAt = 0;

export function classifyFearGreedPt(value: number): string {
  if (value <= 24) return 'Medo extremo';
  if (value <= 44) return 'Medo';
  if (value <= 55) return 'Neutro';
  if (value <= 74) return 'Ganância';
  return 'Ganância extrema';
}

export function classifyAltcoinSeasonPt(value: number): string {
  if (value <= 25) return 'Temporada BTC';
  if (value >= 75) return 'Altcoin Season';
  return 'Neutro';
}

async function fetchJson(url: string, timeoutMs = 8000): Promise<any> {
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
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFearGreed(): Promise<FearGreedData | null> {
  try {
    const json = await fetchJson('https://api.alternative.me/fng/?limit=2', 7000);
    const list = Array.isArray(json?.data) ? json.data : [];
    const latest = list[0];
    if (!latest) return null;
    const rawVal = Number(latest.value);
    if (!Number.isFinite(rawVal)) return null;
    const value = Math.max(0, Math.min(100, Math.round(rawVal)));
    const prevRaw = list[1] ? Number(list[1].value) : NaN;
    const previousValue = Number.isFinite(prevRaw)
      ? Math.max(0, Math.min(100, Math.round(prevRaw)))
      : null;
    const tsSec = Number(latest.timestamp);
    const updatedAt =
      Number.isFinite(tsSec) && tsSec > 0
        ? new Date(tsSec * 1000).toISOString()
        : new Date().toISOString();
    return {
      value,
      previousValue,
      labelPt: classifyFearGreedPt(value),
      updatedAt,
    };
  } catch {
    return null;
  }
}

async function fetchAltcoinSeason(): Promise<AltcoinSeasonData | null> {
  try {
    const data = await fetchJson('https://api.coinpaprika.com/v1/tickers?quotes=USD', 9000);
    if (!Array.isArray(data) || data.length < 30) return null;
    const btc = data.find(
      (c) => String(c?.symbol || '').toUpperCase() === 'BTC' && Number(c?.rank) === 1
    );
    const btcChange30d = Number(btc?.quotes?.USD?.percent_change_30d);
    if (!Number.isFinite(btcChange30d)) return null;

    const alts = data
      .filter((c) => {
        if (!c || !(Number(c.rank) > 0)) return false;
        const sym = String(c.symbol || '').toUpperCase();
        if (!sym || EXCLUDED_ALT_SYMBOLS.has(sym)) return false;
        const cap = Number(c.quotes?.USD?.market_cap);
        const chg = Number(c.quotes?.USD?.percent_change_30d);
        return Number.isFinite(cap) && cap > 0 && Number.isFinite(chg);
      })
      .sort((a, b) => Number(b.quotes.USD.market_cap) - Number(a.quotes.USD.market_cap))
      .slice(0, 90);

    if (alts.length < 20) return null;
    const outperformingCount = alts.filter(
      (c) => Number(c.quotes.USD.percent_change_30d) > btcChange30d
    ).length;
    const value = Math.max(0, Math.min(100, Math.round((outperformingCount / alts.length) * 100)));

    return {
      value,
      outperformingCount,
      totalEvaluated: alts.length,
      btcChangePct: btcChange30d,
      periodLabel: '30d',
      labelPt: classifyAltcoinSeasonPt(value),
    };
  } catch {
    return null;
  }
}

export async function fetchMarketSentiment(forceRefresh = false): Promise<MarketSentimentPayload> {
  const now = Date.now();
  if (!forceRefresh && cached && now - cachedAt < CACHE_TTL_MS) {
    return cached;
  }

  const [fearGreed, altcoinSeason] = await Promise.all([
    fetchFearGreed(),
    fetchAltcoinSeason(),
  ]);

  const payload: MarketSentimentPayload = {
    fearGreed: fearGreed ?? cached?.fearGreed ?? null,
    altcoinSeason: altcoinSeason ?? cached?.altcoinSeason ?? null,
    updatedAt: new Date().toISOString(),
  };

  if (payload.fearGreed || payload.altcoinSeason) {
    cached = payload;
    cachedAt = now;
  }

  return payload;
}

export default async function handler(req: any, res: any) {
  try {
    const force = req?.query?.refresh === '1';
    const payload = await fetchMarketSentiment(force);
    res.setHeader('Cache-Control', 's-maxage=180, stale-while-revalidate=300');
    res.status(200).json(payload);
  } catch (err: any) {
    res.status(502).json({
      error: err?.message || 'Erro ao carregar sentimento de mercado.',
    });
  }
}
