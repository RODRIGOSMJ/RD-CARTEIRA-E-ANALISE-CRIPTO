import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  RefreshCw,
  Search,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiGetMarketSentiment, apiGetTopMarketCoins } from '../services/apiClient.ts';
import type { MarketSentiment, TopMarketCoin } from '../types/crypto.ts';
import {
  formatCompactSupply,
  formatCompactVolume,
  formatPercent,
  formatPrice,
} from '../utils/format.ts';
import { CryptoLogo } from './CryptoLogo.tsx';
import { Sparkline } from './Sparkline.tsx';

interface Top100MarketViewProps {
  currency: 'USD' | 'BRL';
  usdBrlRate: number;
  onInspectAsset: (asset: { coinId: string; symbol: string; name: string }) => void;
}

type ViewFilter = 'top100' | 'top50' | 'top25' | 'gainers' | 'losers';
type SortKey = 'rank' | 'price' | 'change1h' | 'change24h' | 'change7d' | 'marketCap' | 'volume';
type SortDir = 'asc' | 'desc';

interface LivePoolCoin extends TopMarketCoin {
  basePriceUsd: number;
  baseMarketCapUsd: number;
  liveRank: number;
  rankDelta: number; // positive = moved up (e.g. 101 -> 100 is +1)
  isNewEntry: boolean;
  flash: 'up' | 'down' | null;
}

interface RankSwapNotice {
  enteredSymbol: string;
  enteredName: string;
  newRank: number;
  at: string;
}

interface PendingTick {
  priceUsd: number;
  change24hPct: number | null;
}

const POOL_SIZE = 115;
const DISPLAY_LIMIT = 100;
const REFRESH_INTERVAL_MS = 35_000;
const TICK_FLUSH_MS = 1_200;
const STABLE_SYMBOLS = new Set([
  'USDT',
  'USDC',
  'DAI',
  'FDUSD',
  'TUSD',
  'USDP',
  'USDD',
  'PYUSD',
  'USDE',
  'BSC-USD',
]);

const CoinAvatar = memo(function CoinAvatar({
  image,
  symbol,
  coinId,
  name,
}: {
  image?: string;
  symbol: string;
  coinId: string;
  name: string;
}) {
  const [failed, setFailed] = useState(false);

  if (!image || failed) {
    return <CryptoLogo symbol={symbol} coinId={coinId} name={name} size="sm" />;
  }

  return (
    <img
      src={image}
      alt={name}
      width={28}
      height={28}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="w-7 h-7 rounded-full object-cover shrink-0 bg-slate-100 dark:bg-white/[0.06]"
    />
  );
});

function PctCell({ value }: { value: number | null }) {
  if (value === null || !Number.isFinite(value)) {
    return <span className="text-slate-400 dark:text-slate-600 font-mono tabular-nums">—</span>;
  }
  const positive = value > 0.004;
  const negative = value < -0.004;
  return (
    <span
      className={`font-mono tabular-nums font-medium ${
        positive
          ? 'text-emerald-700 dark:text-emerald-400'
          : negative
          ? 'text-rose-700 dark:text-rose-400'
          : 'text-slate-600 dark:text-slate-400'
      }`}
    >
      {formatPercent(value)}
    </span>
  );
}

const FNG_SEGMENTS: Array<{ from: number; to: number; color: string }> = [
  { from: 0, to: 17.5, color: '#EA3943' },
  { from: 21, to: 38, color: '#EA8C00' },
  { from: 41.5, to: 58.5, color: '#F3D42F' },
  { from: 62, to: 79, color: '#93D900' },
  { from: 82.5, to: 100, color: '#16C784' },
];

function arcPoint(val: number, cx: number, cy: number, r: number) {
  const clamped = Math.max(0, Math.min(100, val));
  const rad = Math.PI * (1 - clamped / 100);
  return {
    x: cx + r * Math.cos(rad),
    y: cy - r * Math.sin(rad),
  };
}

function describeArcSegment(from: number, to: number, cx: number, cy: number, r: number) {
  const start = arcPoint(from, cx, cy, r);
  const end = arcPoint(to, cx, cy, r);
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 0 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

function fearGreedTextColor(value: number): string {
  if (value <= 24) return 'text-rose-600 dark:text-rose-400';
  if (value <= 44) return 'text-amber-600 dark:text-amber-400';
  if (value <= 55) return 'text-yellow-600 dark:text-yellow-300';
  if (value <= 74) return 'text-lime-600 dark:text-lime-400';
  return 'text-emerald-600 dark:text-emerald-400';
}

function FearGreedGauge({ value }: { value: number }) {
  const cx = 60;
  const cy = 54;
  const r = 42;
  const dot = arcPoint(value, cx, cy, r);
  return (
    <svg
      viewBox="0 0 120 62"
      className="w-[88px] h-[46px] shrink-0 overflow-visible"
      aria-hidden="true"
    >
      {FNG_SEGMENTS.map((seg) => (
        <path
          key={seg.from}
          d={describeArcSegment(seg.from, seg.to, cx, cy, r)}
          fill="none"
          stroke={seg.color}
          strokeWidth="6.5"
          strokeLinecap="round"
        />
      ))}
      <circle
        cx={dot.x}
        cy={dot.y}
        r="5.2"
        className="fill-white stroke-slate-900 dark:stroke-[#0D131E]"
        strokeWidth="2.2"
      />
      <text
        x={cx}
        y={cy - 4}
        textAnchor="middle"
        className="fill-slate-900 dark:fill-white font-mono font-bold text-[19px]"
      >
        {value}
      </text>
    </svg>
  );
}

function AltcoinSeasonBar({ value }: { value: number }) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div className="relative flex-1 flex items-center h-4 min-w-[96px]" aria-hidden="true">
      <div className="w-full h-2 rounded-full overflow-hidden flex">
        <span className="h-full w-1/4 bg-[#F7931A]" />
        <span className="h-full w-1/4 bg-[#FAD2A7]" />
        <span className="h-full w-1/4 bg-[#B7CCF9]" />
        <span className="h-full w-1/4 bg-[#2563EB]" />
      </div>
      <span
        className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white ring-2 ring-slate-900/90 dark:ring-[#0D131E] shadow-sm transition-transform duration-300"
        style={{ left: `clamp(6px, ${clamped}%, calc(100% - 6px))` }}
      />
    </div>
  );
}

export function Top100MarketView({
  currency,
  usdBrlRate,
  onInspectAsset,
}: Top100MarketViewProps) {
  const [pool, setPool] = useState<LivePoolCoin[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [sourceLabel, setSourceLabel] = useState<string>('');
  const [search, setSearch] = useState('');
  const [viewFilter, setViewFilter] = useState<ViewFilter>('top100');
  const [sortKey, setSortKey] = useState<SortKey>('rank');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [lastSwap, setLastSwap] = useState<RankSwapNotice | null>(null);
  const [sentiment, setSentiment] = useState<MarketSentiment | null>(null);

  const prevRankMapRef = useRef<Map<string, number>>(new Map());
  const newEntryUntilRef = useRef<Map<string, number>>(new Map());
  const pendingTicksRef = useRef<Map<string, PendingTick>>(new Map());
  const hasInitialSnapshotRef = useRef(false);

  const applyRankingWithTracking = useCallback((items: LivePoolCoin[]): LivePoolCoin[] => {
    const sorted = [...items].sort((a, b) => b.marketCapUsd - a.marketCapUsd);
    const now = Date.now();
    const prevMap = prevRankMapRef.current;
    const isInitialized = hasInitialSnapshotRef.current && prevMap.size > 0;
    let promoted: RankSwapNotice | null = null;

    const ranked = sorted.map((coin, index) => {
      const liveRank = index + 1;
      const prevRank = prevMap.get(coin.id);
      let rankDelta = 0;

      if (isInitialized && prevRank !== undefined) {
        rankDelta = prevRank - liveRank;
        // Detect automatic promotion into the Top 100 (e.g. #101 overtaking #100)
        if (prevRank > DISPLAY_LIMIT && liveRank <= DISPLAY_LIMIT) {
          newEntryUntilRef.current.set(coin.id, now + 45_000);
          promoted = {
            enteredSymbol: coin.symbol,
            enteredName: coin.name,
            newRank: liveRank,
            at: new Date().toLocaleTimeString('pt-BR', {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
          };
        }
      } else if (isInitialized && prevRank === undefined && liveRank <= DISPLAY_LIMIT) {
        newEntryUntilRef.current.set(coin.id, now + 45_000);
        promoted = {
          enteredSymbol: coin.symbol,
          enteredName: coin.name,
          newRank: liveRank,
          at: new Date().toLocaleTimeString('pt-BR', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          }),
        };
      }

      const newUntil = newEntryUntilRef.current.get(coin.id) ?? 0;
      const isNewEntry = newUntil > now;
      if (!isNewEntry && newUntil > 0) {
        newEntryUntilRef.current.delete(coin.id);
      }

      return {
        ...coin,
        marketCapRank: liveRank,
        liveRank,
        rankDelta,
        isNewEntry,
      };
    });

    const nextMap = new Map<string, number>();
    for (const c of ranked) {
      nextMap.set(c.id, c.liveRank);
    }
    prevRankMapRef.current = nextMap;
    hasInitialSnapshotRef.current = true;

    if (promoted) {
      setLastSwap(promoted);
    }

    return ranked;
  }, []);

  const loadTopMarket = useCallback(
    async (forceRefresh = false) => {
      if (forceRefresh) {
        setRefreshing(true);
      }
      try {
        const res = await apiGetTopMarketCoins(forceRefresh, POOL_SIZE);
        setPool((prev) => {
          const prevById = new Map<string, LivePoolCoin>();
          for (const item of prev) prevById.set(item.id, item);

          const merged: LivePoolCoin[] = res.coins.map((c) => {
            const old = prevById.get(c.id);
            const flash: 'up' | 'down' | null =
              old && c.priceUsd > old.priceUsd * 1.0001
                ? 'up'
                : old && c.priceUsd < old.priceUsd * 0.9999
                ? 'down'
                : null;
            return {
              ...c,
              sparkline7d: c.sparkline7d.length >= 2 ? c.sparkline7d : old?.sparkline7d ?? [],
              image: c.image || old?.image,
              basePriceUsd: c.priceUsd,
              baseMarketCapUsd: c.marketCapUsd,
              liveRank: c.marketCapRank,
              rankDelta: 0,
              isNewEntry: false,
              flash,
            };
          });

          return applyRankingWithTracking(merged);
        });
        setSourceLabel(res.source);
        setLastUpdatedAt(res.updatedAt || new Date().toISOString());
        setError(null);
      } catch (err: any) {
        setError(err?.message || 'Não foi possível carregar o ranking Top 100 agora.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [applyRankingWithTracking]
  );

  const loadSentiment = useCallback(async (forceRefresh = false) => {
    try {
      const data = await apiGetMarketSentiment(forceRefresh);
      setSentiment(data);
    } catch {
      // keep previous sentiment value if temporary error
    }
  }, []);

  // Initial fetch + periodic sentiment sync (every 5 minutes)
  useEffect(() => {
    void loadSentiment(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadSentiment(false);
      }
    }, 5 * 60_000);
    return () => window.clearInterval(timer);
  }, [loadSentiment]);

  // Initial fetch + periodic Market Cap ranking sync (pauses while tab is hidden)
  useEffect(() => {
    void loadTopMarket(false);

    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadTopMarket(false);
      }
    }, REFRESH_INTERVAL_MS);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void loadTopMarket(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [loadTopMarket]);

  // Real-time Binance USDT miniTicker stream to recalculate price & Market Cap between syncs
  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let endpointIdx = 0;
    const endpoints = [
      'wss://stream.binance.com:9443/ws/!miniTicker@arr',
      'wss://stream.binance.us:9443/ws/!miniTicker@arr',
    ];

    const connect = () => {
      if (closed) return;
      let receivedMessage = false;
      try {
        ws = new WebSocket(endpoints[endpointIdx % endpoints.length]);
      } catch {
        setWsConnected(false);
        return;
      }

      ws.onopen = () => {
        if (!closed) setWsConnected(true);
      };

      ws.onmessage = (event) => {
        receivedMessage = true;
        try {
          const rows = JSON.parse(String(event.data));
          if (!Array.isArray(rows)) return;
          const map = pendingTicksRef.current;
          for (const row of rows) {
            const pair = typeof row?.s === 'string' ? row.s : '';
            if (!pair.endsWith('USDT')) continue;
            const sym = pair.slice(0, -4);
            if (!sym || STABLE_SYMBOLS.has(sym)) continue;
            const closePrice = Number(row.c);
            const openPrice = Number(row.o);
            if (!Number.isFinite(closePrice) || closePrice <= 0) continue;
            const change24hPct =
              Number.isFinite(openPrice) && openPrice > 0
                ? ((closePrice - openPrice) / openPrice) * 100
                : null;
            map.set(sym, { priceUsd: closePrice, change24hPct });
          }
        } catch {
          // ignore malformed ticker frames
        }
      };

      ws.onerror = () => {
        ws?.close();
      };

      ws.onclose = () => {
        if (closed) return;
        setWsConnected(false);
        if (!receivedMessage) {
          endpointIdx += 1;
        }
        reconnectTimer = window.setTimeout(connect, 5_000);
      };
    };

    connect();

    // Flush buffered real-time ticks at a steady 1.2s cadence and re-sort Market Cap dynamically
    const flushTimer = window.setInterval(() => {
      const pending = pendingTicksRef.current;
      if (pending.size === 0) return;
      const batch = new Map(pending);
      pending.clear();

      setPool((prev) => {
        if (prev.length === 0) return prev;
        let changed = false;
        const next = prev.map((coin) => {
          if (STABLE_SYMBOLS.has(coin.symbol)) {
            return coin.flash ? { ...coin, flash: null } : coin;
          }
          const tick = batch.get(coin.symbol);
          if (!tick || coin.basePriceUsd <= 0) {
            return coin.flash ? { ...coin, flash: null } : coin;
          }
          // Sanity check ratio to guard against duplicate ticker symbols across unrelated projects
          const ratio = tick.priceUsd / coin.basePriceUsd;
          if (ratio < 0.65 || ratio > 1.5) {
            return coin.flash ? { ...coin, flash: null } : coin;
          }
          if (Math.abs(tick.priceUsd - coin.priceUsd) / coin.priceUsd < 1e-5) {
            return coin.flash ? { ...coin, flash: null } : coin;
          }
          changed = true;
          const flash: 'up' | 'down' = tick.priceUsd > coin.priceUsd ? 'up' : 'down';
          const liveMarketCapUsd = coin.baseMarketCapUsd * ratio;
          return {
            ...coin,
            priceUsd: tick.priceUsd,
            marketCapUsd: liveMarketCapUsd,
            change24hPct:
              tick.change24hPct !== null ? tick.change24hPct : coin.change24hPct,
            flash,
          };
        });

        if (!changed) return prev;
        setLastUpdatedAt(new Date().toISOString());
        return applyRankingWithTracking(next);
      });
    }, TICK_FLUSH_MS);

    return () => {
      closed = true;
      window.clearInterval(flushTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [applyRankingWithTracking]);

  // Strict live Top 100 slice (coins ranked 101..115 stay primed in `pool` for automatic swap-ins)
  const top100 = useMemo(() => pool.slice(0, DISPLAY_LIMIT), [pool]);

  const summary = useMemo(() => {
    if (top100.length === 0) return null;
    let totalCap = 0;
    let totalVol = 0;
    let weightedChangeSum = 0;
    let btcCap = 0;
    let ethCap = 0;
    let topGainer = top100[0];

    for (const c of top100) {
      totalCap += c.marketCapUsd;
      totalVol += c.volume24hUsd;
      weightedChangeSum += c.marketCapUsd * (c.change24hPct || 0);
      if (c.symbol === 'BTC') btcCap = c.marketCapUsd;
      if (c.symbol === 'ETH') ethCap = c.marketCapUsd;
      if ((c.change24hPct ?? -Infinity) > (topGainer.change24hPct ?? -Infinity)) {
        topGainer = c;
      }
    }

    return {
      totalCap,
      totalVol,
      avgChange24h: totalCap > 0 ? weightedChangeSum / totalCap : 0,
      btcDominance: totalCap > 0 ? (btcCap / totalCap) * 100 : 0,
      ethDominance: totalCap > 0 ? (ethCap / totalCap) * 100 : 0,
      topGainer,
    };
  }, [top100]);

  function handleSort(nextKey: SortKey) {
    if (sortKey === nextKey) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortKey(nextKey);
    setSortDir(nextKey === 'rank' ? 'asc' : 'desc');
  }

  const visibleCoins = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = top100;

    if (q) {
      const rankNum = Number(q.replace(/^#/, ''));
      list = list.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.symbol.toLowerCase().includes(q) ||
          (Number.isInteger(rankNum) && c.liveRank === rankNum)
      );
    } else if (viewFilter === 'top50') {
      list = list.slice(0, 50);
    } else if (viewFilter === 'top25') {
      list = list.slice(0, 25);
    } else if (viewFilter === 'gainers') {
      list = [...list].sort((a, b) => b.change24hPct - a.change24hPct);
    } else if (viewFilter === 'losers') {
      list = [...list].sort((a, b) => a.change24hPct - b.change24hPct);
    }

    if (q || (viewFilter !== 'gainers' && viewFilter !== 'losers') || sortKey !== 'rank') {
      const factor = sortDir === 'asc' ? 1 : -1;
      list = [...list].sort((a, b) => {
        switch (sortKey) {
          case 'price':
            return (a.priceUsd - b.priceUsd) * factor;
          case 'change1h':
            return ((a.change1hPct ?? -9999) - (b.change1hPct ?? -9999)) * factor;
          case 'change24h':
            return (a.change24hPct - b.change24hPct) * factor;
          case 'change7d':
            return ((a.change7dPct ?? -9999) - (b.change7dPct ?? -9999)) * factor;
          case 'marketCap':
            return (a.marketCapUsd - b.marketCapUsd) * factor;
          case 'volume':
            return (a.volume24hUsd - b.volume24hUsd) * factor;
          case 'rank':
          default:
            return (a.liveRank - b.liveRank) * factor;
        }
      });
    }

    return list;
  }, [top100, search, viewFilter, sortKey, sortDir]);

  const updatedClock = lastUpdatedAt
    ? new Date(lastUpdatedAt).toLocaleTimeString('pt-BR', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : null;

  const renderSortIcon = (key: SortKey) => {
    if (sortKey !== key) {
      return <ArrowUpDown className="w-3 h-3 opacity-40" />;
    }
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-600 dark:text-cyan-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-600 dark:text-cyan-400" />
    );
  };

  // Fallback Altcoin Season computed directly from loaded Top 100 (7d vs BTC) if sentiment endpoint is pending
  const effectiveAltcoinSeason = useMemo(() => {
    if (sentiment?.altcoinSeason) return sentiment.altcoinSeason;
    const btc = top100.find((c) => c.symbol === 'BTC');
    if (!btc || btc.change7dPct === null) return null;
    const btc7 = btc.change7dPct;
    const alts = top100.filter(
      (c) => c.symbol !== 'BTC' && !STABLE_SYMBOLS.has(c.symbol) && c.change7dPct !== null
    );
    if (alts.length < 15) return null;
    const beat = alts.filter((c) => (c.change7dPct ?? -Infinity) > btc7).length;
    const value = Math.max(0, Math.min(100, Math.round((beat / alts.length) * 100)));
    return {
      value,
      outperformingCount: beat,
      totalEvaluated: alts.length,
      btcChangePct: btc7,
      periodLabel: '7d' as const,
      labelPt: value <= 25 ? 'Temporada BTC' : value >= 75 ? 'Altcoin Season' : 'Neutro',
    };
  }, [sentiment, top100]);

  const fearGreed = sentiment?.fearGreed ?? null;

  return (
    <div className="space-y-5">
      {/* 5-Column Market Status Strip */}
      <section className="grid grid-cols-2 lg:grid-cols-5 gap-3.5 items-stretch">
        <div className="rounded-xl border rd-card-ambient p-4 flex flex-col justify-between">
          <span className="block text-xs text-slate-600 dark:text-slate-400">
            Market Cap (Top 100)
          </span>
          <div className="mt-2 flex flex-wrap items-baseline justify-between gap-1.5">
            <span className="text-lg sm:text-xl font-mono font-bold text-slate-900 dark:text-slate-100 tabular-nums">
              {summary
                ? formatCompactVolume(summary.totalCap, currency, usdBrlRate)
                : '—'}
            </span>
            {summary && (
              <span
                className={`text-xs font-mono font-semibold tabular-nums ${
                  summary.avgChange24h >= 0
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-rose-700 dark:text-rose-400'
                }`}
              >
                {formatPercent(summary.avgChange24h)}
              </span>
            )}
          </div>
        </div>

        <div className="rounded-xl border rd-card-ambient p-4 flex flex-col justify-between">
          <span className="block text-xs text-slate-600 dark:text-slate-400">
            Volume global (24h)
          </span>
          <div className="mt-2 flex flex-wrap items-baseline justify-between gap-1.5">
            <span className="text-lg sm:text-xl font-mono font-bold text-slate-900 dark:text-slate-100 tabular-nums">
              {summary
                ? formatCompactVolume(summary.totalVol, currency, usdBrlRate)
                : '—'}
            </span>
            <span className="text-xs font-mono text-slate-500 dark:text-slate-400 tabular-nums">
              100 ativos
            </span>
          </div>
        </div>

        <div className="rounded-xl border rd-card-ambient p-4 flex flex-col justify-between">
          <span className="block text-xs text-slate-600 dark:text-slate-400">
            Dominância BTC
          </span>
          <div className="mt-2 flex flex-wrap items-baseline justify-between gap-1.5">
            <span className="text-lg sm:text-xl font-mono font-bold text-slate-900 dark:text-slate-100 tabular-nums">
              {summary ? `${summary.btcDominance.toFixed(1)}%` : '—'}
            </span>
            <span className="text-xs font-mono text-slate-500 dark:text-slate-400 tabular-nums">
              {summary ? `ETH ${summary.ethDominance.toFixed(1)}%` : ''}
            </span>
          </div>
        </div>

        {/* Altcoin Season Index (replaces Maior alta 24h) */}
        <div
          className="rounded-xl border rd-card-ambient p-4 flex flex-col justify-between"
          title={
            effectiveAltcoinSeason
              ? `${effectiveAltcoinSeason.outperformingCount} de ${effectiveAltcoinSeason.totalEvaluated} altcoins superaram o Bitcoin (${effectiveAltcoinSeason.periodLabel}) · ≤25 Temporada BTC · ≥75 Altcoin Season`
              : 'Índice Altcoin Season (0 = Bitcoin · 100 = Altcoin)'
          }
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
              Altcoin Season
            </span>
            {effectiveAltcoinSeason && (
              <span
                className={`text-[11px] font-medium truncate ${
                  effectiveAltcoinSeason.value <= 25
                    ? 'text-amber-600 dark:text-amber-400'
                    : effectiveAltcoinSeason.value >= 75
                    ? 'text-blue-600 dark:text-sky-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {effectiveAltcoinSeason.value <= 25
                  ? 'Bitcoin'
                  : effectiveAltcoinSeason.value >= 75
                  ? 'Altcoin'
                  : 'Neutro'}
              </span>
            )}
          </div>
          {effectiveAltcoinSeason ? (
            <div className="mt-2 flex items-center gap-3">
              <span className="text-lg sm:text-xl font-mono font-bold text-slate-900 dark:text-white tabular-nums shrink-0">
                {effectiveAltcoinSeason.value}
              </span>
              <AltcoinSeasonBar value={effectiveAltcoinSeason.value} />
            </div>
          ) : (
            <div className="mt-2 h-6 rounded bg-slate-200/70 dark:bg-white/[0.06] animate-pulse" />
          )}
        </div>

        {/* Fear & Greed Index (Medo e Ganância) */}
        <div
          className="col-span-2 lg:col-span-1 rounded-xl border rd-card-ambient p-4 flex items-center justify-between gap-3"
          title={
            fearGreed
              ? `Índice Medo e Ganância: ${fearGreed.value}/100 (${fearGreed.labelPt})${
                  fearGreed.previousValue !== null ? ` · Ontem: ${fearGreed.previousValue}` : ''
                }`
              : 'Índice de sentimento Medo e Ganância do mercado cripto (0–100)'
          }
        >
          <div className="min-w-0 space-y-1">
            <span className="block text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
              Medo e Ganância
            </span>
            {fearGreed ? (
              <p className={`text-xs font-semibold truncate ${fearGreedTextColor(fearGreed.value)}`}>
                {fearGreed.labelPt}
              </p>
            ) : (
              <div className="w-20 h-3.5 rounded bg-slate-200/70 dark:bg-white/[0.06] animate-pulse" />
            )}
          </div>
          {fearGreed ? (
            <FearGreedGauge value={fearGreed.value} />
          ) : (
            <div className="w-[88px] h-[46px] rounded-t-full bg-slate-200/70 dark:bg-white/[0.06] animate-pulse shrink-0" />
          )}
        </div>
      </section>

      {/* Main Live Top 100 Table Container */}
      <section className="rounded-xl border rd-card-ambient overflow-hidden">
        {/* Toolbar */}
        <div className="px-4 sm:px-5 py-4 border-b border-slate-200 dark:border-white/[0.07] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5 min-w-0">
              <h2 className="text-base sm:text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
                Top 100 por Market Cap
              </h2>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-600 dark:text-slate-400">
                <span>
                  {wsConnected ? 'Cotações ao vivo' : 'Atualização automática ativa'}
                </span>
                <span aria-hidden="true">·</span>
                <span>Reclassificação automática #1–#100</span>
                {updatedClock && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">Atualizado às {updatedClock}</span>
                  </>
                )}
                {sourceLabel && (
                  <>
                    <span aria-hidden="true" className="hidden sm:inline">·</span>
                    <span className="hidden sm:inline">{sourceLabel}</span>
                  </>
                )}
              </div>
              {lastSwap && (
                <p className="text-xs text-emerald-700 dark:text-emerald-400 pt-0.5">
                  Última entrada no Top 100: {lastSwap.enteredName} ({lastSwap.enteredSymbol}) assumiu a posição #{lastSwap.newRank} às {lastSwap.at}.
                </p>
              )}
            </div>

            <button
              type="button"
              disabled={refreshing}
              onClick={() => {
                void loadTopMarket(true);
                void loadSentiment(true);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-white/10 bg-white dark:bg-white/[0.04] hover:bg-slate-100 dark:hover:bg-white/[0.08] text-slate-800 dark:text-slate-100 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>Atualizar</span>
            </button>
          </div>

          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            {/* Segmented Range / Leader Filter */}
            <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-[#0B0F17] border border-slate-200 dark:border-white/[0.07] max-w-full overflow-x-auto">
              {(
                [
                  { id: 'top100', label: 'Top 100' },
                  { id: 'top50', label: 'Top 50' },
                  { id: 'top25', label: 'Top 25' },
                  { id: 'gainers', label: 'Em alta' },
                  { id: 'losers', label: 'Em queda' },
                ] as const
              ).map((tab) => {
                const active = viewFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => {
                      setViewFilter(tab.id);
                      if (tab.id === 'gainers') {
                        setSortKey('change24h');
                        setSortDir('desc');
                      } else if (tab.id === 'losers') {
                        setSortKey('change24h');
                        setSortDir('asc');
                      } else {
                        setSortKey('rank');
                        setSortDir('asc');
                      }
                    }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-sky-600 text-white'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {/* Search Input */}
            <div className="relative w-full md:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar por nome, ticker ou posição..."
                aria-label="Buscar criptomoeda no Top 100"
                className="w-full pl-9 pr-8 py-2 text-xs rounded-lg border border-slate-300 dark:border-white/10 bg-white dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-sky-500/60"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="Limpar busca"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Content States */}
        {loading && top100.length === 0 ? (
          <div className="divide-y divide-slate-200/70 dark:divide-white/[0.05]">
            {Array.from({ length: 12 }).map((_, idx) => (
              <div
                key={idx}
                className="px-4 sm:px-5 h-14 flex items-center justify-between gap-4 animate-pulse"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-7 h-3.5 rounded bg-slate-200 dark:bg-white/[0.07]" />
                  <div className="w-7 h-7 rounded-full bg-slate-200 dark:bg-white/[0.07]" />
                  <div className="w-28 h-3.5 rounded bg-slate-200 dark:bg-white/[0.07]" />
                </div>
                <div className="flex items-center gap-6">
                  <div className="w-20 h-3.5 rounded bg-slate-200 dark:bg-white/[0.07]" />
                  <div className="hidden sm:block w-14 h-3.5 rounded bg-slate-200 dark:bg-white/[0.07]" />
                  <div className="hidden lg:block w-24 h-3.5 rounded bg-slate-200 dark:bg-white/[0.07]" />
                  <div className="hidden xl:block w-20 h-6 rounded bg-slate-200 dark:bg-white/[0.07]" />
                </div>
              </div>
            ))}
          </div>
        ) : error && top100.length === 0 ? (
          <div className="px-6 py-14 text-center space-y-3">
            <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
              {error}
            </p>
            <button
              type="button"
              onClick={() => void loadTopMarket(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-sky-600 hover:bg-sky-500 text-white transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Tentar novamente
            </button>
          </div>
        ) : visibleCoins.length === 0 ? (
          <div className="px-6 py-12 text-center space-y-3">
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Nenhuma criptomoeda encontrada para &ldquo;{search}&rdquo; entre as 100 maiores por Market Cap.
            </p>
            <button
              type="button"
              onClick={() => setSearch('')}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-white/10 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/[0.06] transition-colors"
            >
              Limpar busca
            </button>
          </div>
        ) : (
          <>
            {/* Mobile Compact List */}
            <div className="md:hidden divide-y divide-slate-200/80 dark:divide-white/[0.06]">
              {visibleCoins.map((coin) => {
                const isUp = coin.change24hPct >= 0;
                return (
                  <button
                    key={coin.id}
                    type="button"
                    onClick={() =>
                      onInspectAsset({
                        coinId: coin.id,
                        symbol: coin.symbol,
                        name: coin.name,
                      })
                    }
                    className={`w-full px-4 py-3 flex items-center justify-between gap-3 text-left transition-colors active:bg-slate-100 dark:active:bg-white/[0.06] ${
                      coin.isNewEntry ? 'bg-emerald-500/[0.08]' : ''
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-8 shrink-0 text-left">
                        <span className="text-xs font-mono font-semibold text-slate-500 dark:text-slate-400 tabular-nums">
                          {coin.liveRank}
                        </span>
                        {coin.rankDelta !== 0 && (
                          <span
                            className={`block text-[10px] font-mono leading-tight tabular-nums ${
                              coin.rankDelta > 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-rose-600 dark:text-rose-400'
                            }`}
                          >
                            {coin.rankDelta > 0 ? `▲${coin.rankDelta}` : `▼${Math.abs(coin.rankDelta)}`}
                          </span>
                        )}
                      </div>
                      <CoinAvatar
                        image={coin.image}
                        symbol={coin.symbol}
                        coinId={coin.id}
                        name={coin.name}
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                            {coin.symbol}
                          </span>
                          {coin.isNewEntry && (
                            <span className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                              Nova
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {formatCompactVolume(coin.marketCapUsd, currency, usdBrlRate)}
                        </p>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div
                        className={`text-sm font-mono font-semibold tabular-nums transition-colors duration-300 ${
                          coin.flash === 'up'
                            ? 'text-emerald-600 dark:text-emerald-300'
                            : coin.flash === 'down'
                            ? 'text-rose-600 dark:text-rose-300'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {formatPrice(coin.priceUsd, currency, usdBrlRate)}
                      </div>
                      <div className="inline-flex items-center justify-end gap-0.5 text-xs">
                        {isUp ? (
                          <TrendingUp className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <TrendingDown className="w-3 h-3 text-rose-600 dark:text-rose-400" />
                        )}
                        <PctCell value={coin.change24hPct} />
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Desktop High-Density Ranking Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-white/[0.07] text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="py-3 pl-5 pr-2 w-16 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleSort('rank')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors"
                      >
                        <span>#</span>
                        {renderSortIcon('rank')}
                      </button>
                    </th>
                    <th className="py-3 px-3 whitespace-nowrap">Criptomoeda</th>
                    <th className="py-3 px-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleSort('price')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors ml-auto"
                      >
                        <span>Preço</span>
                        {renderSortIcon('price')}
                      </button>
                    </th>
                    <th className="py-3 px-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleSort('change1h')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors ml-auto"
                      >
                        <span>1h %</span>
                        {renderSortIcon('change1h')}
                      </button>
                    </th>
                    <th className="py-3 px-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleSort('change24h')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors ml-auto"
                      >
                        <span>24h %</span>
                        {renderSortIcon('change24h')}
                      </button>
                    </th>
                    <th className="py-3 px-3 text-right whitespace-nowrap hidden lg:table-cell">
                      <button
                        type="button"
                        onClick={() => handleSort('change7d')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors ml-auto"
                      >
                        <span>7d %</span>
                        {renderSortIcon('change7d')}
                      </button>
                    </th>
                    <th className="py-3 px-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleSort('marketCap')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors ml-auto"
                      >
                        <span>Market Cap</span>
                        {renderSortIcon('marketCap')}
                      </button>
                    </th>
                    <th className="py-3 px-3 text-right whitespace-nowrap hidden lg:table-cell">
                      <button
                        type="button"
                        onClick={() => handleSort('volume')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors ml-auto"
                      >
                        <span>Volume (24h)</span>
                        {renderSortIcon('volume')}
                      </button>
                    </th>
                    <th className="py-3 px-3 text-right whitespace-nowrap hidden xl:table-cell">
                      Oferta circulante
                    </th>
                    <th className="py-3 pl-3 pr-5 text-right whitespace-nowrap hidden xl:table-cell">
                      Últimos 7d
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/70 dark:divide-white/[0.05] text-[13px]">
                  {visibleCoins.map((coin) => {
                    const sparkPositive =
                      coin.change7dPct !== null
                        ? coin.change7dPct >= 0
                        : coin.change24hPct >= 0;
                    return (
                      <tr
                        key={coin.id}
                        tabIndex={0}
                        onClick={() =>
                          onInspectAsset({
                            coinId: coin.id,
                            symbol: coin.symbol,
                            name: coin.name,
                          })
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onInspectAsset({
                              coinId: coin.id,
                              symbol: coin.symbol,
                              name: coin.name,
                            });
                          }
                        }}
                        title={`Abrir gráfico ao vivo de ${coin.name} (${coin.symbol})`}
                        className={`cursor-pointer transition-colors hover:bg-slate-50/90 dark:hover:bg-white/[0.035] focus-visible:outline-none focus-visible:bg-sky-50 dark:focus-visible:bg-sky-500/10 ${
                          coin.isNewEntry ? 'bg-emerald-500/[0.07]' : ''
                        }`}
                      >
                        <td className="py-3 pl-5 pr-2 font-mono tabular-nums whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className="text-slate-600 dark:text-slate-400 font-medium w-6">
                              {coin.liveRank}
                            </span>
                            {coin.rankDelta > 0 && (
                              <span
                                className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400"
                                title={`Subiu ${coin.rankDelta} posição(ões)`}
                              >
                                ▲{coin.rankDelta}
                              </span>
                            )}
                            {coin.rankDelta < 0 && (
                              <span
                                className="text-[10px] font-semibold text-rose-600 dark:text-rose-400"
                                title={`Caiu ${Math.abs(coin.rankDelta)} posição(ões)`}
                              >
                                ▼{Math.abs(coin.rankDelta)}
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="py-3 px-3 whitespace-nowrap">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <CoinAvatar
                              image={coin.image}
                              symbol={coin.symbol}
                              coinId={coin.id}
                              name={coin.name}
                            />
                            <div className="flex items-baseline gap-2 min-w-0">
                              <span className="font-semibold text-slate-900 dark:text-slate-100 truncate max-w-[170px]">
                                {coin.name}
                              </span>
                              <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                                {coin.symbol}
                              </span>
                              {coin.isNewEntry && (
                                <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                                  · Nova
                                </span>
                              )}
                            </div>
                          </div>
                        </td>

                        <td className="py-3 px-3 text-right whitespace-nowrap">
                          <span
                            className={`font-mono font-semibold tabular-nums transition-colors duration-300 ${
                              coin.flash === 'up'
                                ? 'text-emerald-600 dark:text-emerald-300'
                                : coin.flash === 'down'
                                ? 'text-rose-600 dark:text-rose-300'
                                : 'text-slate-900 dark:text-slate-100'
                            }`}
                          >
                            {formatPrice(coin.priceUsd, currency, usdBrlRate)}
                          </span>
                        </td>

                        <td className="py-3 px-3 text-right whitespace-nowrap text-xs">
                          <PctCell value={coin.change1hPct} />
                        </td>

                        <td className="py-3 px-3 text-right whitespace-nowrap text-xs">
                          <PctCell value={coin.change24hPct} />
                        </td>

                        <td className="py-3 px-3 text-right whitespace-nowrap text-xs hidden lg:table-cell">
                          <PctCell value={coin.change7dPct} />
                        </td>

                        <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                          {formatCompactVolume(coin.marketCapUsd, currency, usdBrlRate)}
                        </td>

                        <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap hidden lg:table-cell">
                          {formatCompactVolume(coin.volume24hUsd, currency, usdBrlRate)}
                        </td>

                        <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap hidden xl:table-cell">
                          {formatCompactSupply(coin.circulatingSupply, coin.symbol)}
                        </td>

                        <td className="py-3 pl-3 pr-5 text-right whitespace-nowrap hidden xl:table-cell">
                          <div className="inline-flex justify-end">
                            <Sparkline data={coin.sparkline7d} positive={sparkPositive} />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
