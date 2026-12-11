import {
  Activity,
  BellRing,
  BrainCircuit,
  Calendar,
  CandlestickChart,
  ExternalLink,
  History,
  LineChart,
  Newspaper,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Wallet,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  apiGetAssetChart,
  apiGetAssetIntelligence,
  apiGetCoinPrice,
} from '../services/apiClient.ts';
import type {
  AIAnalysisResult,
  AssetChartRange,
  AssetIntelligenceReport,
  ChartPoint,
  MarketSnapshot,
  PortfolioHolding,
} from '../types/crypto.ts';
import {
  formatCompactVolume,
  formatPercent,
  formatPrice,
  formatRelativeTime,
  formatSignedCurrency,
} from '../utils/format.ts';
import { CryptoLogo } from './CryptoLogo.tsx';
import { SignalBadge } from './SignalBadge.tsx';

interface AssetLiveIntelligenceModalProps {
  open: boolean;
  coinId: string;
  symbol: string;
  name: string;
  snapshot?: MarketSnapshot;
  analysis?: AIAnalysisResult;
  holding?: PortfolioHolding;
  currency: 'USD' | 'BRL';
  usdBrlRate: number;
  onClose: () => void;
  onAddTransaction: (coinId: string) => void;
  onCreateTrigger?: (coinId: string) => void;
  onOpenInMainPanel?: (coinId: string) => void;
}

const CHART_RANGES: Array<{ id: AssetChartRange; label: string; intervalMs: number }> = [
  { id: 'live', label: '1m', intervalMs: 60_000 },
  { id: '15m', label: '15m', intervalMs: 900_000 },
  { id: '1h', label: '1h', intervalMs: 3_600_000 },
  { id: '4h', label: '4h', intervalMs: 14_400_000 },
  { id: '24h', label: '24h', intervalMs: 900_000 },
  { id: '7d', label: '1S', intervalMs: 3_600_000 },
  { id: '30d', label: '1M', intervalMs: 14_400_000 },
  { id: '1y', label: '1A', intervalMs: 86_400_000 },
  { id: 'all', label: 'Início', intervalMs: 7 * 86_400_000 },
];

export function AssetLiveIntelligenceModal({
  open,
  coinId,
  symbol,
  name,
  snapshot,
  analysis,
  holding,
  currency,
  usdBrlRate,
  onClose,
  onAddTransaction,
  onCreateTrigger,
  onOpenInMainPanel,
}: AssetLiveIntelligenceModalProps) {
  const [range, setRange] = useState<AssetChartRange>('live');
  const [chartMode, setChartMode] = useState<'candles' | 'line'>('candles');
  const [points, setPoints] = useState<ChartPoint[]>([]);
  const [chartLoading, setChartLoading] = useState(true);
  const [chartError, setChartError] = useState<string | null>(null);
  const [showEma, setShowEma] = useState(false);
  const [showBollinger, setShowBollinger] = useState(false);
  const [showVolume, setShowVolume] = useState(true);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState<number>(72);
  const [panOffset, setPanOffset] = useState<number>(0);

  // Real-time cent-by-cent tick stream state
  const [liveTickPriceUsd, setLiveTickPriceUsd] = useState<number | null>(null);
  const [liveTickTimestamp, setLiveTickTimestamp] = useState<number>(0);
  const [tickDirection, setTickDirection] = useState<'up' | 'down' | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const prevTickPriceRef = useRef<number | null>(null);
  const lastWsTickAtRef = useRef<number>(0);
  const dragStateRef = useRef<{ active: boolean; startX: number; startPan: number }>({
    active: false,
    startX: 0,
    startPan: 0,
  });
  const chartViewportRef = useRef<HTMLDivElement | null>(null);
  const totalPointsRef = useRef<number>(0);

  const [report, setReport] = useState<AssetIntelligenceReport | null>(null);
  const [intelLoading, setIntelLoading] = useState(false);
  const [intelError, setIntelError] = useState<string | null>(null);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  // Reset tick / zoom state when opening another coin
  useEffect(() => {
    if (!open) return;
    setLiveTickPriceUsd(snapshot?.priceUsd ?? null);
    prevTickPriceRef.current = snapshot?.priceUsd ?? null;
    setLiveTickTimestamp(Date.now());
    setTickDirection(null);
    setPanOffset(0);
    setHoverIdx(null);
  }, [open, coinId]);

  const applyIncomingPrice = useCallback((nextPrice: number, ts = Date.now()) => {
    if (!Number.isFinite(nextPrice) || nextPrice <= 0) return;
    const prev = prevTickPriceRef.current;
    if (prev !== null && nextPrice !== prev) {
      setTickDirection(nextPrice > prev ? 'up' : 'down');
    }
    prevTickPriceRef.current = nextPrice;
    setLiveTickPriceUsd(nextPrice);
    setLiveTickTimestamp(ts);
  }, []);

  // Flash timeout reset for visual cent-tick pulse
  useEffect(() => {
    if (!tickDirection) return;
    const t = setTimeout(() => setTickDirection(null), 420);
    return () => clearTimeout(t);
  }, [tickDirection, liveTickPriceUsd]);

  // Real-time WebSocket stream (Binance Spot @trade) + fast 1.5s REST fallback
  useEffect(() => {
    if (!open || !symbol) return;
    let closed = false;
    let ws: WebSocket | null = null;
    let fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
    const pairLower = `${symbol.toLowerCase()}usdt`;
    const wsEndpoints = [
      `wss://data-stream.binance.vision/ws/${pairLower}@trade`,
      `wss://stream.binance.com:9443/ws/${pairLower}@trade`,
    ];
    let endpointIdx = 0;
    let throttleLastApply = 0;

    const connectWs = () => {
      if (closed || endpointIdx >= wsEndpoints.length) return;
      try {
        ws = new WebSocket(wsEndpoints[endpointIdx]);
        ws.onopen = () => {
          if (!closed) setWsConnected(true);
        };
        ws.onmessage = (evt) => {
          if (closed) return;
          try {
            const msg = JSON.parse(String(evt.data));
            const price = Number(msg?.p);
            const tradeTs = Number(msg?.T) || Date.now();
            if (Number.isFinite(price) && price > 0) {
              lastWsTickAtRef.current = Date.now();
              const now = Date.now();
              // Cap UI state update cadence at ~100ms for smooth ultra-responsive rendering
              if (now - throttleLastApply >= 100) {
                throttleLastApply = now;
                applyIncomingPrice(price, tradeTs);
              }
            }
          } catch {
            // ignore malformed frame
          }
        };
        ws.onerror = () => {
          if (!closed) setWsConnected(false);
        };
        ws.onclose = () => {
          if (closed) return;
          setWsConnected(false);
          if (Date.now() - lastWsTickAtRef.current < 10_000) {
            setTimeout(() => connectWs(), 1500);
          } else {
            endpointIdx += 1;
            if (endpointIdx < wsEndpoints.length) {
              setTimeout(() => connectWs(), 400);
            }
          }
        };
      } catch {
        setWsConnected(false);
      }
    };

    connectWs();

    // Fast REST fallback polling every 1.8s whenever WebSocket hasn't ticked recently
    fallbackPollTimer = setInterval(async () => {
      if (closed) return;
      if (Date.now() - lastWsTickAtRef.current < 2_500) return;
      try {
        const fetched = await apiGetCoinPrice(coinId, symbol);
        if (!closed && fetched && fetched > 0) {
          applyIncomingPrice(fetched, Date.now());
        }
      } catch {
        // ignore transient network errors
      }
    }, 1800);

    return () => {
      closed = true;
      setWsConnected(false);
      if (ws && ws.readyState < 2) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      if (fallbackPollTimer) clearInterval(fallbackPollTimer);
    };
  }, [open, coinId, symbol, applyIncomingPrice]);

  // Also absorb 5s SSE snapshot ticks if newer
  useEffect(() => {
    if (!open || !snapshot?.priceUsd) return;
    if (Date.now() - lastWsTickAtRef.current > 2_000) {
      const snapTs = snapshot.updatedAt ? new Date(snapshot.updatedAt).getTime() : Date.now();
      applyIncomingPrice(snapshot.priceUsd, snapTs);
    }
  }, [open, snapshot?.priceUsd, snapshot?.updatedAt, applyIncomingPrice]);

  // Fetch initial candles & periodic silent candle-history sync
  const loadChart = useCallback(
    async (silent = false) => {
      if (!open || !coinId) return;
      if (!silent) {
        setChartLoading(true);
        setChartError(null);
        setHoverIdx(null);
        setPanOffset(0);
      }
      try {
        const data = await apiGetAssetChart(coinId, range, symbol);
        setPoints(data.points ?? []);
        setChartError(null);
      } catch (err: any) {
        if (!silent) {
          setChartError(err?.message || 'Não foi possível carregar o gráfico.');
        }
      } finally {
        if (!silent) setChartLoading(false);
      }
    },
    [open, coinId, range, symbol]
  );

  useEffect(() => {
    void loadChart(false);
  }, [loadChart]);

  useEffect(() => {
    if (!open || (range !== 'live' && range !== '15m' && range !== '1h' && range !== '24h')) {
      return;
    }
    const timer = setInterval(() => {
      void loadChart(true);
    }, range === 'live' ? 15_000 : 30_000);
    return () => clearInterval(timer);
  }, [open, range, loadChart]);

  const activeIntervalMs = useMemo(
    () => CHART_RANGES.find((r) => r.id === range)?.intervalMs ?? 60_000,
    [range]
  );

  const effectiveLivePriceUsd = liveTickPriceUsd ?? snapshot?.priceUsd ?? null;

  // Real-time OHLC candle merging: updates the active rightmost candle with every cent tick
  const liveMergedPoints = useMemo(() => {
    if (points.length === 0) return points;
    if (!effectiveLivePriceUsd || !Number.isFinite(effectiveLivePriceUsd) || effectiveLivePriceUsd <= 0) {
      return points;
    }

    const next = [...points];
    const last = next[next.length - 1];
    const tickTs = Math.max(last.timestamp, liveTickTimestamp || Date.now());
    const lastOpen = last.open ?? last.price;
    const lastHigh = last.high ?? Math.max(lastOpen, last.price);
    const lastLow = last.low ?? Math.min(lastOpen, last.price);

    const bucketTs = Math.floor(tickTs / activeIntervalMs) * activeIntervalMs;
    const canRollCandle =
      range === 'live' || range === '15m' || range === '1h' || range === '4h' || range === '24h';

    if (canRollCandle && bucketTs >= last.timestamp + activeIntervalMs) {
      next.push({
        timestamp: bucketTs,
        price: effectiveLivePriceUsd,
        open: last.price,
        high: Math.max(last.price, effectiveLivePriceUsd),
        low: Math.min(last.price, effectiveLivePriceUsd),
        close: effectiveLivePriceUsd,
        volume: 0,
        ema9: last.ema9,
        ema21: last.ema21,
        bollingerUpper: last.bollingerUpper,
        bollingerLower: last.bollingerLower,
        rsi: snapshot?.indicators?.rsi14 ?? last.rsi,
      });
      if (next.length > 260) next.shift();
    } else {
      next[next.length - 1] = {
        ...last,
        price: effectiveLivePriceUsd,
        close: effectiveLivePriceUsd,
        open: lastOpen,
        high: Math.max(lastHigh, effectiveLivePriceUsd),
        low: Math.min(lastLow, effectiveLivePriceUsd),
        rsi: snapshot?.indicators?.rsi14 ?? last.rsi,
      };
    }
    return next;
  }, [
    points,
    effectiveLivePriceUsd,
    liveTickTimestamp,
    activeIntervalMs,
    range,
    snapshot?.indicators?.rsi14,
  ]);

  totalPointsRef.current = liveMergedPoints.length;

  useEffect(() => {
    if (!open) return;
    const el = chartViewportRef.current;
    if (!el) return;
    const onNativeWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= 0) return;
      e.preventDefault();
      const total = totalPointsRef.current;
      if (total <= 18) return;
      setVisibleCount((prev) => {
        const step = Math.max(4, Math.round(prev * 0.14));
        const next = e.deltaY < 0 ? prev - step : prev + step;
        return Math.max(18, Math.min(total, next));
      });
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => el.removeEventListener('wheel', onNativeWheel);
  }, [open]);

  // Visible slice for crisp TradingView zoom/pan
  const visibleSlice = useMemo(() => {
    const total = liveMergedPoints.length;
    if (total === 0) return { data: [] as ChartPoint[], startIndex: 0 };
    const count = Math.max(18, Math.min(total, visibleCount));
    const maxPan = Math.max(0, total - count);
    const clampedPan = Math.max(0, Math.min(maxPan, panOffset));
    const endIdx = total - clampedPan;
    const startIdx = Math.max(0, endIdx - count);
    return {
      data: liveMergedPoints.slice(startIdx, endIdx),
      startIndex: startIdx,
    };
  }, [liveMergedPoints, visibleCount, panOffset]);

  // Fetch AI Full History + Daily News
  const loadIntelligence = useCallback(
    async (forceRefresh = false) => {
      if (!open || !coinId || !symbol) return;
      setIntelLoading(true);
      setIntelError(null);
      try {
        const fetched = await apiGetAssetIntelligence({
          coinId,
          symbol,
          name,
          snapshot,
          holding,
          forceRefresh,
        });
        setReport(fetched);
      } catch (err: any) {
        const raw = String(err?.message || '');
        if (raw.includes('429') || raw.toUpperCase().includes('RESOURCE_EXHAUSTED')) {
          setIntelError(
            'A cota da API Gemini foi atingida no momento (erro 429). Aguarde alguns instantes ou selecione uma chave com faturamento ativo em Configurações > Segredos (Settings > Secrets).'
          );
        } else {
          setIntelError(
            raw && !raw.trim().startsWith('{')
              ? raw
              : 'Erro ao consultar dados históricos e notícias do dia com a IA.'
          );
        }
      } finally {
        setIntelLoading(false);
      }
    },
    [open, coinId, symbol, name]
  );

  useEffect(() => {
    if (!open) return;
    setReport(null);
    void loadIntelligence(false);
  }, [open, coinId, loadIntelligence]);

  // Chart SVG Geometry (TradingView proportion)
  const width = 900;
  const height = 350;
  const padLeft = 10;
  const padRight = 84;
  const padTop = 34;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const rightPaddingSlots = panOffset === 0 ? 4 : 1;

  const geometry = useMemo(() => {
    const data = visibleSlice.data;
    if (data.length < 2) return null;

    const values: number[] = [];
    let maxVol = 0;
    for (const p of data) {
      const hi = p.high ?? p.price;
      const lo = p.low ?? p.price;
      values.push(hi, lo);
      if (showEma && p.ema9) values.push(p.ema9);
      if (showEma && p.ema21) values.push(p.ema21);
      if (showBollinger && p.bollingerUpper) values.push(p.bollingerUpper);
      if (showBollinger && p.bollingerLower) values.push(p.bollingerLower);
      if ((p.volume ?? 0) > maxVol) maxVol = p.volume ?? 0;
    }

    const minVal = Math.min(...values);
    const maxVal = Math.max(...values);
    const span = maxVal - minVal || minVal * 0.005 || 1;
    const paddedMin = Math.max(0, minVal - span * 0.14);
    const paddedMax = maxVal + span * 0.12;
    const paddedSpan = paddedMax - paddedMin || 1;

    const totalSlots = data.length + rightPaddingSlots;
    const slotW = plotW / totalSlots;
    const candleWidth = Math.max(2.5, Math.min(14, slotW * 0.68));

    const toX = (idx: number) => padLeft + (idx + 0.5) * slotW;
    const toY = (val: number) =>
      padTop + plotH - ((val - paddedMin) / paddedSpan) * plotH;

    const buildLinePath = (extractor: (p: ChartPoint) => number | null) => {
      let d = '';
      data.forEach((p, i) => {
        const v = extractor(p);
        if (v === null || !Number.isFinite(v)) return;
        const x = toX(i).toFixed(1);
        const y = toY(v).toFixed(1);
        d += d === '' ? `M ${x} ${y}` : ` L ${x} ${y}`;
      });
      return d;
    };

    const pricePath = buildLinePath((p) => p.price);
    const areaPath = `${pricePath} L ${toX(data.length - 1).toFixed(1)} ${(
      padTop + plotH
    ).toFixed(1)} L ${toX(0).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

    const ema9Path = showEma ? buildLinePath((p) => p.ema9) : '';
    const ema21Path = showEma ? buildLinePath((p) => p.ema21) : '';
    const bbUpperPath = showBollinger ? buildLinePath((p) => p.bollingerUpper) : '';
    const bbLowerPath = showBollinger ? buildLinePath((p) => p.bollingerLower) : '';

    const firstOpen = data[0].open ?? data[0].price;
    const lastClose = data[data.length - 1].close ?? data[data.length - 1].price;
    const periodDeltaPct =
      firstOpen > 0 ? ((lastClose - firstOpen) / firstOpen) * 100 : 0;
    const isUp = lastClose >= firstOpen;

    const lastPoint = data[data.length - 1];
    const lastCandleOpen = lastPoint.open ?? lastPoint.price;
    const lastCandleClose = lastPoint.close ?? lastPoint.price;
    const isLastCandleBull = lastCandleClose >= lastCandleOpen;

    const xTickCount = Math.min(6, data.length);
    const xTickIndices = Array.from({ length: xTickCount }, (_, k) =>
      Math.round((k / Math.max(1, xTickCount - 1)) * (data.length - 1))
    );

    return {
      data,
      slotW,
      candleWidth,
      maxVol: maxVol || 1,
      paddedMin,
      paddedMax,
      toX,
      toY,
      pricePath,
      areaPath,
      ema9Path,
      ema21Path,
      bbUpperPath,
      bbLowerPath,
      isUp,
      isLastCandleBull,
      periodDeltaPct,
      xTickIndices,
      lastCandleClose,
    };
  }, [visibleSlice.data, showEma, showBollinger, rightPaddingSlots]);

  if (!open) return null;

  const displayedData = geometry?.data ?? [];
  const lineStrokeColor = geometry?.isUp ? '#089981' : '#F23645';
  const liveBadgeColor = geometry?.isLastCandleBull ? '#089981' : '#F23645';
  const hoveredPoint =
    hoverIdx !== null && displayedData[hoverIdx] ? displayedData[hoverIdx] : null;
  const activePoint = hoveredPoint ?? displayedData[displayedData.length - 1] ?? null;

  const activeOpen = activePoint ? activePoint.open ?? activePoint.price : 0;
  const activeHigh = activePoint ? activePoint.high ?? activePoint.price : 0;
  const activeLow = activePoint ? activePoint.low ?? activePoint.price : 0;
  const activeClose = activePoint ? activePoint.close ?? activePoint.price : 0;
  const activeDeltaAbs = activeClose - activeOpen;
  const activeDeltaPct = activeOpen > 0 ? (activeDeltaAbs / activeOpen) * 100 : 0;
  const activeBull = activeClose >= activeOpen;

  const formatXAxisLabel = (ts: number) => {
    const d = new Date(ts);
    if (range === 'live' || range === '15m' || range === '24h') {
      return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    }
    if (range === '1h' || range === '4h') {
      const hh = d.getHours();
      if (hh === 0) return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
      return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    }
    if (range === '1y' || range === 'all') {
      return d.toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' });
    }
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  };

  const updateHoverFromClientX = (clientX: number, rect: DOMRect) => {
    if (!geometry || displayedData.length < 2 || rect.width <= 0) return;
    const relX = ((clientX - rect.left) / rect.width) * width;
    const rawIdx = Math.floor((relX - padLeft) / geometry.slotW);
    const clampedIdx = Math.max(0, Math.min(displayedData.length - 1, rawIdx));
    setHoverIdx(clampedIdx);
  };

  const handleWheelZoom = (deltaY: number) => {
    const total = liveMergedPoints.length;
    if (total <= 18) return;
    setVisibleCount((prev) => {
      const step = Math.max(4, Math.round(prev * 0.14));
      const next = deltaY < 0 ? prev - step : prev + step;
      return Math.max(18, Math.min(total, next));
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/75 backdrop-blur-sm p-0 sm:p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-label={`Análise ao vivo e notícias de ${name}`}
      onClick={onClose}
    >
      <div
        className="w-full max-w-5xl max-h-[94dvh] sm:max-h-[90dvh] flex flex-col rounded-t-2xl sm:rounded-2xl border border-slate-200 dark:border-white/10 bg-white dark:bg-[#0E1525] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Modal Header */}
        <header className="px-4 sm:px-6 py-4 border-b border-slate-200 dark:border-white/[0.08] bg-gradient-to-r from-slate-50 via-sky-50/60 to-teal-50/40 dark:from-[#0B1220] dark:via-[#0F1B30] dark:to-[#0A1A28] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <CryptoLogo symbol={symbol} coinId={coinId} name={name} size="lg" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white truncate">
                  {name}
                </h2>
                <span className="text-xs font-mono font-semibold px-2 py-0.5 rounded bg-slate-200/80 dark:bg-white/10 text-slate-700 dark:text-slate-200">
                  {symbol.toUpperCase()}
                </span>
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  Ao vivo
                </span>
                {analysis && (
                  <SignalBadge
                    action={analysis.action}
                    rsi14={snapshot?.indicators?.rsi14}
                    change7dPct={snapshot?.change7dPct}
                    headline={analysis.headline}
                    compact
                  />
                )}
              </div>

              <div className="mt-1 flex flex-wrap items-baseline gap-2.5 text-xs font-mono tabular-nums">
                <span
                  className={`text-lg sm:text-xl font-bold px-1.5 py-0.5 rounded transition-colors duration-300 ${
                    tickDirection === 'up'
                      ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-300'
                      : tickDirection === 'down'
                      ? 'bg-rose-500/20 text-rose-600 dark:text-rose-300'
                      : 'text-slate-900 dark:text-white'
                  }`}
                >
                  {effectiveLivePriceUsd
                    ? formatPrice(effectiveLivePriceUsd, currency, usdBrlRate)
                    : activePoint
                    ? formatPrice(activePoint.price, currency, usdBrlRate)
                    : '—'}
                </span>
                <span className="text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                  {wsConnected ? 'Tick real-time' : 'Tempo real'}
                </span>
                {snapshot && (
                  <>
                    <span
                      className={
                        snapshot.change24hPct >= 0
                          ? 'text-emerald-700 dark:text-emerald-400 font-semibold'
                          : 'text-rose-700 dark:text-rose-400 font-semibold'
                      }
                    >
                      {formatPercent(snapshot.change24hPct)} (24h)
                    </span>
                    <span className="text-slate-400 dark:text-slate-500">·</span>
                    <span
                      className={
                        snapshot.change7dPct >= 0
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }
                    >
                      {formatPercent(snapshot.change7dPct)} (7d)
                    </span>
                    <span className="hidden md:inline text-slate-400 dark:text-slate-500">·</span>
                    <span className="hidden md:inline text-slate-500 dark:text-slate-400">
                      Vol 24h {formatCompactVolume(snapshot.volume24hUsd, currency, usdBrlRate)}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {onCreateTrigger && (
              <button
                type="button"
                onClick={() => onCreateTrigger(coinId)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-emerald-300 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 hover:bg-emerald-100 dark:hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 transition-colors"
              >
                <BellRing className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Gatilho</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onAddTransaction(coinId)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-white/10 bg-white dark:bg-white/[0.04] hover:bg-slate-100 dark:hover:bg-white/[0.08] text-slate-700 dark:text-slate-200 transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Lançar</span>
            </button>
            {onOpenInMainPanel && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenInMainPanel(coinId);
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 hover:bg-sky-100 dark:hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 transition-colors"
              >
                <Activity className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Painel IA</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Fechar janela"
              className="p-2 rounded-lg border border-slate-300 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/10 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
          {/* Portfolio Position Bar if user holds this asset */}
          {holding && holding.quantity > 0 && (
            <div className="rounded-xl border border-sky-300/70 dark:border-sky-500/25 bg-sky-50/70 dark:bg-sky-500/[0.06] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-1.5 font-semibold text-sky-700 dark:text-sky-400">
                  <Wallet className="w-3.5 h-3.5" />
                  Sua posição
                </span>
                <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                  {holding.quantity.toLocaleString('pt-BR', { maximumFractionDigits: 6 })}{' '}
                  {holding.symbol}
                </span>
                <span className="text-slate-400">·</span>
                <span className="font-mono text-slate-700 dark:text-slate-300 tabular-nums">
                  Valor: {formatPrice(holding.currentValueUsd, currency, usdBrlRate)} (
                  {holding.allocationPct.toFixed(1)}%)
                </span>
                <span className="text-slate-400">·</span>
                <span className="font-mono text-slate-700 dark:text-slate-300 tabular-nums">
                  Preço Médio:{' '}
                  {holding.avgBuyPriceUsd > 0
                    ? formatPrice(holding.avgBuyPriceUsd, currency, usdBrlRate)
                    : 'Ganho'}
                </span>
              </div>
              <div
                className={`font-mono font-bold tabular-nums ${
                  holding.totalPnlUsd >= 0
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-rose-700 dark:text-rose-400'
                }`}
              >
                {formatSignedCurrency(holding.totalPnlUsd, currency, usdBrlRate)} (
                {formatPercent(holding.totalPnlPct)})
              </div>
            </div>
          )}

          {/* LIVE TRADINGVIEW-STYLE CANDLESTICK CHART */}
          <section className="rounded-xl border border-slate-200 dark:border-white/[0.08] bg-[#131722] p-3 sm:p-4 space-y-3 text-slate-200 shadow-lg">
            {/* Top Chart Toolbar (matching TradingView layout) */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {/* Candles vs Line Switcher */}
                <div className="flex items-center gap-0.5 rounded-lg bg-[#1E222D] p-0.5 border border-white/10">
                  <button
                    type="button"
                    onClick={() => setChartMode('candles')}
                    title="Gráfico de Velas (TradingView)"
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold rounded-md transition-colors ${
                      chartMode === 'candles'
                        ? 'bg-[#2A2E39] text-white shadow-xs'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <CandlestickChart className="w-3.5 h-3.5 text-emerald-400" />
                    Velas
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartMode('line')}
                    title="Gráfico de Linha"
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold rounded-md transition-colors ${
                      chartMode === 'line'
                        ? 'bg-[#2A2E39] text-white shadow-xs'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <LineChart className="w-3.5 h-3.5 text-sky-400" />
                    Linha
                  </button>
                </div>

                {/* Indicators Pills */}
                <div className="flex items-center gap-1 rounded-lg bg-[#1E222D] p-0.5 border border-white/10">
                  <button
                    type="button"
                    onClick={() => setShowEma((v) => !v)}
                    className={`px-2 py-1 text-[11px] font-medium rounded-md transition-colors ${
                      showEma ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    EMAs
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowBollinger((v) => !v)}
                    className={`px-2 py-1 text-[11px] font-medium rounded-md transition-colors ${
                      showBollinger
                        ? 'bg-indigo-500/20 text-indigo-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Bollinger
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowVolume((v) => !v)}
                    className={`px-2 py-1 text-[11px] font-medium rounded-md transition-colors ${
                      showVolume
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Vol
                  </button>
                </div>

                {/* Zoom / Reset controls */}
                <div className="flex items-center gap-0.5 rounded-lg bg-[#1E222D] p-0.5 border border-white/10">
                  <button
                    type="button"
                    onClick={() => handleWheelZoom(-1)}
                    title="Aproximar velas (Zoom +)"
                    className="p-1 text-slate-400 hover:text-white rounded hover:bg-white/5"
                  >
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleWheelZoom(1)}
                    title="Afastar velas (Zoom -)"
                    className="p-1 text-slate-400 hover:text-white rounded hover:bg-white/5"
                  >
                    <ZoomOut className="w-3.5 h-3.5" />
                  </button>
                  {(panOffset > 0 || visibleCount !== 72) && (
                    <button
                      type="button"
                      onClick={() => {
                        setPanOffset(0);
                        setVisibleCount(72);
                      }}
                      title="Voltar ao momento ao vivo"
                      className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-emerald-400 hover:bg-emerald-500/10 rounded"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Ao vivo
                    </button>
                  )}
                </div>
              </div>

              {/* Timeframe Selector matching reference */}
              <div className="flex flex-wrap items-center gap-0.5 rounded-lg bg-[#1E222D] p-0.5 border border-white/10">
                {CHART_RANGES.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => setRange(r.id)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-mono font-semibold rounded-md transition-colors whitespace-nowrap ${
                      range === r.id
                        ? 'bg-[#2962FF] text-white'
                        : 'text-slate-400 hover:text-slate-100'
                    }`}
                  >
                    {r.id === 'live' && (
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                    )}
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Interactive TradingView Canvas / SVG */}
            <div
              ref={chartViewportRef}
              className="relative h-[320px] sm:h-[370px] rounded-lg border border-white/[0.08] bg-[#131722] overflow-hidden cursor-crosshair"
            >
              {/* Top-left OHLC live header strip */}
              {activePoint && (
                <div className="pointer-events-none absolute top-2 left-3 right-24 z-10 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono tabular-nums">
                  <span className="font-bold text-slate-200">
                    {symbol.toUpperCase()}/USD ·{' '}
                    {CHART_RANGES.find((r) => r.id === range)?.label ?? range}
                  </span>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                    <span className="text-slate-400">
                      O{' '}
                      <span className={activeBull ? 'text-[#089981]' : 'text-[#F23645]'}>
                        {formatPrice(activeOpen, currency, usdBrlRate)}
                      </span>
                    </span>
                    <span className="text-slate-400">
                      H{' '}
                      <span className={activeBull ? 'text-[#089981]' : 'text-[#F23645]'}>
                        {formatPrice(activeHigh, currency, usdBrlRate)}
                      </span>
                    </span>
                    <span className="text-slate-400">
                      L{' '}
                      <span className={activeBull ? 'text-[#089981]' : 'text-[#F23645]'}>
                        {formatPrice(activeLow, currency, usdBrlRate)}
                      </span>
                    </span>
                    <span className="text-slate-400">
                      C{' '}
                      <span className={activeBull ? 'text-[#089981]' : 'text-[#F23645]'}>
                        {formatPrice(activeClose, currency, usdBrlRate)}
                      </span>
                    </span>
                    <span
                      className={`font-semibold ${
                        activeBull ? 'text-[#089981]' : 'text-[#F23645]'
                      }`}
                    >
                      {activeDeltaAbs >= 0 ? '+' : ''}
                      {formatPercent(activeDeltaPct)}
                    </span>
                  </div>
                </div>
              )}

              {chartLoading ? (
                <div className="w-full h-full animate-pulse bg-[#131722] flex items-center justify-center text-xs text-slate-400">
                  Carregando velas ao vivo de {symbol}...
                </div>
              ) : chartError || !geometry ? (
                <div className="w-full h-full flex items-center justify-center text-xs text-slate-400 px-4 text-center">
                  {chartError || 'Série histórica indisponível no momento.'}
                </div>
              ) : (
                <svg
                  viewBox={`0 0 ${width} ${height}`}
                  className="w-full h-full select-none touch-pan-y"
                  onMouseDown={(e) => {
                    dragStateRef.current = {
                      active: true,
                      startX: e.clientX,
                      startPan: panOffset,
                    };
                  }}
                  onMouseUp={() => {
                    dragStateRef.current.active = false;
                  }}
                  onMouseLeave={() => {
                    dragStateRef.current.active = false;
                    setHoverIdx(null);
                  }}
                  onMouseMove={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    if (dragStateRef.current.active && rect.width > 0) {
                      const dx = e.clientX - dragStateRef.current.startX;
                      const pxPerCandle = Math.max(4, (rect.width * 0.85) / Math.max(18, displayedData.length));
                      const candleShift = Math.round(dx / pxPerCandle);
                      const maxPan = Math.max(0, liveMergedPoints.length - Math.min(liveMergedPoints.length, visibleCount));
                      setPanOffset(
                        Math.max(0, Math.min(maxPan, dragStateRef.current.startPan + candleShift))
                      );
                    }
                    updateHoverFromClientX(e.clientX, rect);
                  }}
                  onTouchStart={(e) => {
                    if (e.touches[0]) {
                      updateHoverFromClientX(
                        e.touches[0].clientX,
                        e.currentTarget.getBoundingClientRect()
                      );
                    }
                  }}
                  onTouchMove={(e) => {
                    if (e.touches[0]) {
                      updateHoverFromClientX(
                        e.touches[0].clientX,
                        e.currentTarget.getBoundingClientRect()
                      );
                    }
                  }}
                >
                  <defs>
                    <linearGradient id={`live-grad-${coinId}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={lineStrokeColor} stopOpacity="0.28" />
                      <stop offset="100%" stopColor={lineStrokeColor} stopOpacity="0.0" />
                    </linearGradient>
                  </defs>

                  {/* TradingView Horizontal Grid + Right Y-Axis */}
                  {[0.12, 0.31, 0.5, 0.69, 0.88].map((ratio) => {
                    const y = padTop + plotH * ratio;
                    const val =
                      geometry.paddedMax - (geometry.paddedMax - geometry.paddedMin) * ratio;
                    return (
                      <g key={ratio}>
                        <line
                          x1={padLeft}
                          y1={y}
                          x2={padLeft + plotW}
                          y2={y}
                          stroke="#1E2534"
                          strokeWidth="1"
                        />
                        <text
                          x={width - 8}
                          y={y + 3.5}
                          textAnchor="end"
                          fill="#787B86"
                          fontSize="10.5"
                          fontFamily="JetBrains Mono, monospace"
                        >
                          {formatPrice(val, currency, usdBrlRate)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Vertical Grid + X-Axis Labels */}
                  {geometry.xTickIndices.map((idx, i) => {
                    const pt = displayedData[idx];
                    if (!pt) return null;
                    const x = geometry.toX(idx);
                    return (
                      <g key={`${idx}-${i}`}>
                        <line
                          x1={x}
                          y1={padTop}
                          x2={x}
                          y2={padTop + plotH}
                          stroke="#1A202E"
                          strokeWidth="1"
                        />
                        <text
                          x={x}
                          y={height - 8}
                          textAnchor={
                            i === 0
                              ? 'start'
                              : i === geometry.xTickIndices.length - 1
                              ? 'end'
                              : 'middle'
                          }
                          fill="#787B86"
                          fontSize="10.5"
                          fontFamily="JetBrains Mono, monospace"
                        >
                          {formatXAxisLabel(pt.timestamp)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Right Y-Axis Separator Border */}
                  <line
                    x1={padLeft + plotW}
                    y1={padTop}
                    x2={padLeft + plotW}
                    y2={padTop + plotH}
                    stroke="#2A2E39"
                    strokeWidth="1"
                  />

                  {/* Subtle Volume Bars along bottom */}
                  {showVolume &&
                    displayedData.map((p, idx) => {
                      const vol = p.volume ?? 0;
                      if (vol <= 0) return null;
                      const barH = Math.max(1, (vol / geometry.maxVol) * (plotH * 0.16));
                      const open = p.open ?? p.price;
                      const close = p.close ?? p.price;
                      const bull = close >= open;
                      const cx = geometry.toX(idx);
                      return (
                        <rect
                          key={`vol-${idx}`}
                          x={cx - geometry.candleWidth / 2}
                          y={padTop + plotH - barH}
                          width={geometry.candleWidth}
                          height={barH}
                          fill={bull ? 'rgba(8, 153, 129, 0.25)' : 'rgba(242, 54, 69, 0.25)'}
                        />
                      );
                    })}

                  {/* Bollinger Overlays */}
                  {showBollinger && geometry.bbUpperPath && (
                    <path
                      d={geometry.bbUpperPath}
                      fill="none"
                      stroke="#6366F1"
                      strokeWidth="1"
                      strokeDasharray="2 3"
                      strokeOpacity="0.7"
                    />
                  )}
                  {showBollinger && geometry.bbLowerPath && (
                    <path
                      d={geometry.bbLowerPath}
                      fill="none"
                      stroke="#6366F1"
                      strokeWidth="1"
                      strokeDasharray="2 3"
                      strokeOpacity="0.7"
                    />
                  )}

                  {/* Candlesticks OR Line */}
                  {chartMode === 'candles' ? (
                    <g>
                      {displayedData.map((p, idx) => {
                        const open = p.open ?? p.price;
                        const close = p.close ?? p.price;
                        const high = Math.max(p.high ?? Math.max(open, close), open, close);
                        const low = Math.min(p.low ?? Math.min(open, close), open, close);
                        const bull = close >= open;
                        const color = bull ? '#089981' : '#F23645';
                        const cx = geometry.toX(idx);
                        const yHigh = geometry.toY(high);
                        const yLow = geometry.toY(low);
                        const yOpen = geometry.toY(open);
                        const yClose = geometry.toY(close);
                        const bodyTop = Math.min(yOpen, yClose);
                        const bodyH = Math.max(1.8, Math.abs(yClose - yOpen));
                        return (
                          <g key={`c-${p.timestamp}-${idx}`}>
                            <line
                              x1={cx}
                              y1={yHigh}
                              x2={cx}
                              y2={yLow}
                              stroke={color}
                              strokeWidth="1.25"
                            />
                            <rect
                              x={cx - geometry.candleWidth / 2}
                              y={bodyTop}
                              width={geometry.candleWidth}
                              height={bodyH}
                              rx="0.6"
                              fill={color}
                            />
                          </g>
                        );
                      })}
                    </g>
                  ) : (
                    <g>
                      <path d={geometry.areaPath} fill={`url(#live-grad-${coinId})`} />
                      <path
                        d={geometry.pricePath}
                        fill="none"
                        stroke={lineStrokeColor}
                        strokeWidth="2.2"
                        strokeLinejoin="round"
                      />
                    </g>
                  )}

                  {/* EMAs */}
                  {showEma && geometry.ema9Path && (
                    <path
                      d={geometry.ema9Path}
                      fill="none"
                      stroke="#38BDF8"
                      strokeWidth="1.2"
                      strokeOpacity="0.9"
                    />
                  )}
                  {showEma && geometry.ema21Path && (
                    <path
                      d={geometry.ema21Path}
                      fill="none"
                      stroke="#F59E0B"
                      strokeWidth="1.2"
                      strokeOpacity="0.85"
                    />
                  )}

                  {/* Live Dotted Current Price Line + Solid Colored Right Y-Axis Pill */}
                  {panOffset === 0 && (
                    <g>
                      <line
                        x1={padLeft}
                        y1={geometry.toY(geometry.lastCandleClose)}
                        x2={padLeft + plotW}
                        y2={geometry.toY(geometry.lastCandleClose)}
                        stroke={liveBadgeColor}
                        strokeWidth="1.1"
                        strokeDasharray="2 3"
                      />
                      <rect
                        x={padLeft + plotW + 2}
                        y={Math.max(
                          padTop,
                          Math.min(padTop + plotH - 18, geometry.toY(geometry.lastCandleClose) - 9)
                        )}
                        width={padRight - 6}
                        height={18}
                        rx="3"
                        fill={liveBadgeColor}
                      />
                      <text
                        x={width - 7}
                        y={
                          Math.max(
                            padTop,
                            Math.min(padTop + plotH - 18, geometry.toY(geometry.lastCandleClose) - 9)
                          ) + 12.5
                        }
                        textAnchor="end"
                        fill="#FFFFFF"
                        fontSize="10"
                        fontWeight="700"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        {formatPrice(geometry.lastCandleClose, currency, usdBrlRate)}
                      </text>
                    </g>
                  )}

                  {/* Hover Crosshair + Axis Tags */}
                  {hoverIdx !== null && hoveredPoint && (
                    <g>
                      <line
                        x1={padLeft}
                        y1={geometry.toY(hoveredPoint.close ?? hoveredPoint.price)}
                        x2={padLeft + plotW}
                        y2={geometry.toY(hoveredPoint.close ?? hoveredPoint.price)}
                        stroke="#787B86"
                        strokeDasharray="3 3"
                        strokeWidth="1"
                      />
                      <line
                        x1={geometry.toX(hoverIdx)}
                        y1={padTop}
                        x2={geometry.toX(hoverIdx)}
                        y2={padTop + plotH}
                        stroke="#787B86"
                        strokeDasharray="3 3"
                        strokeWidth="1"
                      />
                      {/* Hovered Price Badge on Y-axis */}
                      <rect
                        x={padLeft + plotW + 2}
                        y={Math.max(
                          padTop,
                          Math.min(
                            padTop + plotH - 18,
                            geometry.toY(hoveredPoint.close ?? hoveredPoint.price) - 9
                          )
                        )}
                        width={padRight - 6}
                        height={18}
                        rx="3"
                        fill="#2A2E39"
                      />
                      <text
                        x={width - 7}
                        y={
                          Math.max(
                            padTop,
                            Math.min(
                              padTop + plotH - 18,
                              geometry.toY(hoveredPoint.close ?? hoveredPoint.price) - 9
                            )
                          ) + 12.5
                        }
                        textAnchor="end"
                        fill="#E2E8F0"
                        fontSize="10"
                        fontWeight="600"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        {formatPrice(
                          hoveredPoint.close ?? hoveredPoint.price,
                          currency,
                          usdBrlRate
                        )}
                      </text>
                      {/* Hovered Timestamp Pill on X-axis */}
                      <rect
                        x={Math.max(padLeft, Math.min(padLeft + plotW - 104, geometry.toX(hoverIdx) - 52))}
                        y={height - 21}
                        width={104}
                        height={17}
                        rx="3"
                        fill="#2A2E39"
                      />
                      <text
                        x={Math.max(
                          padLeft + 52,
                          Math.min(padLeft + plotW - 52, geometry.toX(hoverIdx))
                        )}
                        y={height - 9}
                        textAnchor="middle"
                        fill="#E2E8F0"
                        fontSize="10"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        {new Date(hoveredPoint.timestamp).toLocaleString('pt-BR', {
                          day: '2-digit',
                          month: '2-digit',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </text>
                    </g>
                  )}
                </svg>
              )}
            </div>
          </section>

          {/* AI FULL HISTORY (INCEPTION TO TODAY) + DAILY NEWS */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <BrainCircuit className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Dossiê Completo pela IA (Do Início até Hoje) & Notícias de Hoje
                </h3>
              </div>

              <button
                type="button"
                disabled={intelLoading}
                onClick={() => void loadIntelligence(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 hover:bg-sky-100 dark:hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${intelLoading ? 'animate-spin' : ''}`} />
                {intelLoading ? 'Pesquisando IA...' : 'Atualizar notícias e IA'}
              </button>
            </div>

            {intelLoading && !report ? (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-white/[0.08] bg-slate-50 dark:bg-[#111827] p-5 space-y-3 animate-pulse">
                  <div className="h-4 w-48 rounded bg-slate-200 dark:bg-white/10" />
                  <div className="h-20 w-full rounded bg-slate-200 dark:bg-white/10" />
                  <div className="h-32 w-full rounded bg-slate-200 dark:bg-white/10" />
                </div>
                <div className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-white/[0.08] bg-slate-50 dark:bg-[#111827] p-5 space-y-3 animate-pulse">
                  <div className="h-4 w-40 rounded bg-slate-200 dark:bg-white/10" />
                  <div className="h-24 w-full rounded bg-slate-200 dark:bg-white/10" />
                  <div className="h-24 w-full rounded bg-slate-200 dark:bg-white/10" />
                </div>
              </div>
            ) : intelError && !report ? (
              <div className="rounded-xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/30 p-5 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <p className="text-xs font-semibold text-rose-800 dark:text-rose-200">
                    Não foi possível carregar o relatório completo com a IA agora.
                  </p>
                  <p className="text-xs text-rose-700 dark:text-rose-300">{intelError}</p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadIntelligence(true)}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-rose-600 hover:bg-rose-500 text-white"
                >
                  Tentar novamente
                </button>
              </div>
            ) : report ? (
              <div className="space-y-4">
                {report.aiGenerated === false && report.aiError && (
                  <div className="rounded-xl border border-amber-300/80 dark:border-amber-500/35 bg-amber-50/90 dark:bg-amber-950/30 px-4 py-3.5 flex flex-wrap items-center justify-between gap-3">
                    <div className="space-y-0.5 max-w-3xl">
                      <p className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                        Síntese detalhada pela IA indisponível no momento — exibindo dados reais de mercado e notícias ao vivo
                      </p>
                      <p className="text-xs text-amber-800 dark:text-amber-300/90 leading-relaxed">
                        {report.aiError}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={intelLoading}
                      onClick={() => void loadIntelligence(true)}
                      className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50 shrink-0"
                    >
                      Tentar IA novamente
                    </button>
                  </div>
                )}

                <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
                  {/* Left: Full History from Creation to Today */}
                  <div className="lg:col-span-7 space-y-4">
                    <div className="rounded-xl border border-slate-200 dark:border-white/[0.08] bg-slate-50/70 dark:bg-[#111827] p-5 space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                        <div className="rounded-lg border border-slate-200 dark:border-white/[0.07] bg-white dark:bg-[#0B0F17] p-3">
                          <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                            Criação / Lançamento
                          </span>
                          <span className="mt-1 block font-semibold text-slate-900 dark:text-slate-100">
                            {report.originYear}
                          </span>
                        </div>
                        <div className="rounded-lg border border-slate-200 dark:border-white/[0.07] bg-white dark:bg-[#0B0F17] p-3">
                          <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                            Fundadores / Origem
                          </span>
                          <span className="mt-1 block font-semibold text-slate-900 dark:text-slate-100 line-clamp-2">
                            {report.foundersOrOrigin}
                          </span>
                        </div>
                        <div className="rounded-lg border border-slate-200 dark:border-white/[0.07] bg-white dark:bg-[#0B0F17] p-3">
                          <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                            Rede & Consenso
                          </span>
                          <span className="mt-1 block font-semibold text-slate-900 dark:text-slate-100 line-clamp-2">
                            {report.consensusAndNetwork}
                          </span>
                        </div>
                      </div>

                      {(report.corePurpose || report.fullHistorySummary) && (
                        <div className="space-y-1.5">
                          <h4 className="text-xs font-semibold text-sky-700 dark:text-sky-400 uppercase tracking-wide flex items-center gap-1.5">
                            <History className="w-3.5 h-3.5" />
                            História Completa (Do Início até Hoje)
                          </h4>
                          {report.corePurpose && (
                            <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                              {report.corePurpose}
                            </p>
                          )}
                          {report.fullHistorySummary && (
                            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed pt-1">
                              {report.fullHistorySummary}
                            </p>
                          )}
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <div className="rounded-lg border border-emerald-200 dark:border-emerald-500/20 bg-emerald-50/60 dark:bg-emerald-500/[0.05] p-3">
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                            <TrendingUp className="w-3 h-3" />
                            Máxima Histórica (ATH)
                          </span>
                          <p className="mt-1 text-slate-700 dark:text-slate-200 leading-relaxed">
                            {report.allTimeHighContext}
                          </p>
                        </div>
                        <div className="rounded-lg border border-rose-200 dark:border-rose-500/20 bg-rose-50/60 dark:bg-rose-500/[0.05] p-3">
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-700 dark:text-rose-400">
                            <TrendingDown className="w-3 h-3" />
                            {report.aiGenerated === false ? 'Posição & Escala Global' : 'Mínima Histórica (ATL)'}
                          </span>
                          <p className="mt-1 text-slate-700 dark:text-slate-200 leading-relaxed">
                            {report.allTimeLowContext}
                          </p>
                        </div>
                      </div>

                      {report.milestones.length > 0 && (
                        <div className="space-y-2.5 pt-1">
                          <h4 className="text-xs font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                            <Calendar className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                            Linha do Tempo — Marcos Principais
                          </h4>
                          <div className="space-y-2 border-l-2 border-sky-500/30 pl-3.5">
                            {report.milestones.map((m, i) => (
                              <div key={i} className="text-xs">
                                <div className="flex flex-wrap items-baseline gap-2">
                                  <span className="font-mono font-bold text-sky-700 dark:text-sky-400">
                                    {m.period}
                                  </span>
                                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                                    {m.title}
                                  </span>
                                </div>
                                <p className="text-slate-600 dark:text-slate-400 leading-relaxed mt-0.5">
                                  {m.description}
                                </p>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {(report.currentMarketStatus || report.aiOutlook) && (
                        <div className="rounded-lg border border-sky-200 dark:border-sky-500/25 bg-sky-50/80 dark:bg-sky-500/[0.06] p-3.5 space-y-1.5 text-xs">
                          <span className="inline-flex items-center gap-1.5 font-semibold text-sky-800 dark:text-sky-300">
                            <Sparkles className="w-3.5 h-3.5" />
                            {report.aiOutlook
                              ? 'Leitura Atual & Estratégia da IA'
                              : 'Leitura Técnica Ao Vivo'}
                          </span>
                          {report.currentMarketStatus && (
                            <p className="text-slate-700 dark:text-slate-200 leading-relaxed">
                              {report.currentMarketStatus}
                            </p>
                          )}
                          {report.aiOutlook && (
                            <p className="text-slate-700 dark:text-slate-300 leading-relaxed font-medium">
                              {report.aiOutlook}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Right: Daily News of this Crypto */}
                  <div className="lg:col-span-5 space-y-4">
                    <div className="rounded-xl border border-slate-200 dark:border-white/[0.08] bg-slate-50/70 dark:bg-[#111827] p-5 space-y-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100 uppercase tracking-wide flex items-center gap-1.5">
                          <Newspaper className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                          Notícias do Dia — {symbol.toUpperCase()}
                        </h4>
                        <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                          {formatRelativeTime(report.generatedAt)}
                        </span>
                      </div>

                      {report.dailyNews.length === 0 ? (
                        <p className="text-xs text-slate-600 dark:text-slate-400 py-4">
                          Nenhuma notícia destacada encontrada no momento. Clique em &quot;Atualizar notícias e IA&quot; para consultar novamente.
                        </p>
                      ) : (
                        <div className="space-y-3">
                          {report.dailyNews.map((item, idx) => (
                            <article
                              key={idx}
                              className="rounded-lg border border-slate-200 dark:border-white/[0.07] bg-white dark:bg-[#0B0F17] p-3.5 space-y-1.5"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <h5 className="text-xs font-semibold text-slate-900 dark:text-slate-100 leading-snug">
                                  {item.title}
                                </h5>
                                <span
                                  className={`shrink-0 px-1.5 py-0.5 text-[10px] font-mono font-semibold uppercase rounded ${
                                    item.impact === 'positivo'
                                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                                      : item.impact === 'negativo'
                                      ? 'bg-rose-500/15 text-rose-700 dark:text-rose-400'
                                      : 'bg-slate-200 dark:bg-white/10 text-slate-700 dark:text-slate-300'
                                  }`}
                                >
                                  {item.impact}
                                </span>
                              </div>
                              {item.summary && (
                                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                                  {item.summary}
                                </p>
                              )}
                              <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-slate-500 dark:text-slate-400">
                                <span className="truncate">
                                  {item.source} · {item.publishedAt}
                                </span>
                                {item.url && (
                                  <a
                                    href={item.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-400 hover:underline shrink-0"
                                  >
                                    Ler
                                    <ExternalLink className="w-3 h-3" />
                                  </a>
                                )}
                              </div>
                            </article>
                          ))}
                        </div>
                      )}

                      {report.groundingSources.length > 0 && (
                        <div className="pt-2 border-t border-slate-200 dark:border-white/[0.07] space-y-2">
                          <span className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                            {report.aiGenerated === false
                              ? 'Fontes de dados e notícias ao vivo'
                              : 'Fontes verificadas pela IA na web'}
                          </span>
                        <div className="flex flex-wrap gap-1.5">
                          {report.groundingSources.map((src, i) => (
                            <a
                              key={i}
                              href={src.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 max-w-full px-2 py-1 text-[11px] rounded-md border border-slate-200 dark:border-white/10 bg-white dark:bg-[#0B0F17] text-sky-700 dark:text-sky-400 hover:bg-sky-50 dark:hover:bg-sky-500/10 transition-colors"
                            >
                              <span className="truncate max-w-[180px]">{src.title}</span>
                              <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                            </a>
                          ))}
                        </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      </div>
    </div>
  );
}
