import {
  Activity,
  BellRing,
  BrainCircuit,
  Calendar,
  ExternalLink,
  History,
  Newspaper,
  Plus,
  RefreshCw,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiGetAssetChart, apiGetAssetIntelligence } from '../services/apiClient.ts';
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
  onCreateTrigger: (coinId: string) => void;
  onOpenInMainPanel: (coinId: string) => void;
}

const CHART_RANGES: Array<{ id: AssetChartRange; label: string }> = [
  { id: 'live', label: 'Ao Vivo' },
  { id: '24h', label: '24H' },
  { id: '7d', label: '7D' },
  { id: '30d', label: '30D' },
  { id: '90d', label: '90D' },
  { id: '1y', label: '1A' },
  { id: 'all', label: 'Início' },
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
  const [points, setPoints] = useState<ChartPoint[]>([]);
  const [chartLoading, setChartLoading] = useState(true);
  const [chartError, setChartError] = useState<string | null>(null);
  const [showEma, setShowEma] = useState(true);
  const [showBollinger, setShowBollinger] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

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

  // Fetch initial chart & refresh every 12s while in 'live' mode
  const loadChart = useCallback(
    async (silent = false) => {
      if (!open || !coinId) return;
      if (!silent) {
        setChartLoading(true);
        setChartError(null);
        setHoverIdx(null);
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
    if (!open || (range !== 'live' && range !== '24h')) return;
    const timer = setInterval(() => {
      void loadChart(true);
    }, 12_000);
    return () => clearInterval(timer);
  }, [open, range, loadChart]);

  // Live 5-second tick synchronization: append/update the rightmost point with live snapshot price
  const liveMergedPoints = useMemo(() => {
    if (points.length === 0) return points;
    if (!snapshot || !Number.isFinite(snapshot.priceUsd) || snapshot.priceUsd <= 0) {
      return points;
    }
    const last = points[points.length - 1];
    const snapTs = snapshot.updatedAt ? new Date(snapshot.updatedAt).getTime() : Date.now();
    const next = [...points];
    if (snapTs - last.timestamp > 10_000 && range === 'live') {
      next.push({
        timestamp: snapTs,
        price: snapshot.priceUsd,
        ema9: last.ema9,
        ema21: last.ema21,
        bollingerUpper: last.bollingerUpper,
        bollingerLower: last.bollingerLower,
        rsi: snapshot.indicators?.rsi14 ?? last.rsi,
      });
      if (next.length > 140) next.shift();
    } else {
      next[next.length - 1] = {
        ...last,
        timestamp: Math.max(last.timestamp, snapTs),
        price: snapshot.priceUsd,
        rsi: snapshot.indicators?.rsi14 ?? last.rsi,
      };
    }
    return next;
  }, [points, snapshot?.priceUsd, snapshot?.updatedAt, snapshot?.indicators?.rsi14, range]);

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
        setIntelError(
          err?.message || 'Erro ao consultar dados históricos e notícias do dia com a IA.'
        );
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

  // Chart SVG Geometry
  const width = 820;
  const height = 280;
  const padLeft = 14;
  const padRight = 68;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const geometry = useMemo(() => {
    if (liveMergedPoints.length < 2) return null;

    const values: number[] = [];
    for (const p of liveMergedPoints) {
      values.push(p.price);
      if (showEma && p.ema9) values.push(p.ema9);
      if (showEma && p.ema21) values.push(p.ema21);
      if (showBollinger && p.bollingerUpper) values.push(p.bollingerUpper);
      if (showBollinger && p.bollingerLower) values.push(p.bollingerLower);
    }

    const minVal = Math.min(...values);
    const maxVal = Math.max(...values);
    const span = maxVal - minVal || minVal * 0.02 || 1;
    const paddedMin = Math.max(0, minVal - span * 0.08);
    const paddedMax = maxVal + span * 0.08;
    const paddedSpan = paddedMax - paddedMin || 1;

    const toX = (idx: number) =>
      padLeft + (idx / (liveMergedPoints.length - 1)) * plotW;
    const toY = (val: number) =>
      padTop + plotH - ((val - paddedMin) / paddedSpan) * plotH;

    const buildPath = (extractor: (p: ChartPoint) => number | null) => {
      let d = '';
      liveMergedPoints.forEach((p, i) => {
        const v = extractor(p);
        if (v === null || !Number.isFinite(v)) return;
        const x = toX(i).toFixed(1);
        const y = toY(v).toFixed(1);
        d += d === '' ? `M ${x} ${y}` : ` L ${x} ${y}`;
      });
      return d;
    };

    const pricePath = buildPath((p) => p.price);
    const areaPath = `${pricePath} L ${toX(liveMergedPoints.length - 1).toFixed(1)} ${(
      padTop + plotH
    ).toFixed(1)} L ${toX(0).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

    const ema9Path = showEma ? buildPath((p) => p.ema9) : '';
    const ema21Path = showEma ? buildPath((p) => p.ema21) : '';
    const bbUpperPath = showBollinger ? buildPath((p) => p.bollingerUpper) : '';
    const bbLowerPath = showBollinger ? buildPath((p) => p.bollingerLower) : '';

    const firstPrice = liveMergedPoints[0].price;
    const lastPrice = liveMergedPoints[liveMergedPoints.length - 1].price;
    const periodDeltaPct =
      firstPrice > 0 ? ((lastPrice - firstPrice) / firstPrice) * 100 : 0;
    const isUp = lastPrice >= firstPrice;

    const xTickIndices = [0, 0.2, 0.4, 0.6, 0.8, 1].map((r) =>
      Math.round(r * (liveMergedPoints.length - 1))
    );

    return {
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
      periodDeltaPct,
      xTickIndices,
    };
  }, [liveMergedPoints, showEma, showBollinger]);

  if (!open) return null;

  const strokeColor = geometry?.isUp ? '#16C784' : '#EA3943';
  const hoveredPoint =
    hoverIdx !== null && liveMergedPoints[hoverIdx] ? liveMergedPoints[hoverIdx] : null;
  const activePoint = hoveredPoint ?? liveMergedPoints[liveMergedPoints.length - 1] ?? null;

  const formatXAxisLabel = (ts: number) => {
    const d = new Date(ts);
    if (range === 'live' || range === '24h') {
      return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    }
    if (range === '1y' || range === 'all') {
      return d.toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' });
    }
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  };

  const updateHoverFromClientX = (clientX: number, rect: DOMRect) => {
    if (liveMergedPoints.length < 2 || rect.width <= 0) return;
    const relX = ((clientX - rect.left) / rect.width) * width;
    const ratio = Math.max(0, Math.min(1, (relX - padLeft) / plotW));
    setHoverIdx(Math.round(ratio * (liveMergedPoints.length - 1)));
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
                <span className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white">
                  {snapshot
                    ? formatPrice(snapshot.priceUsd, currency, usdBrlRate)
                    : activePoint
                    ? formatPrice(activePoint.price, currency, usdBrlRate)
                    : '—'}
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
            <button
              type="button"
              onClick={() => onCreateTrigger(coinId)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-emerald-300 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 hover:bg-emerald-100 dark:hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 transition-colors"
            >
              <BellRing className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Gatilho</span>
            </button>
            <button
              type="button"
              onClick={() => onAddTransaction(coinId)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-white/10 bg-white dark:bg-white/[0.04] hover:bg-slate-100 dark:hover:bg-white/[0.08] text-slate-700 dark:text-slate-200 transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Lançar</span>
            </button>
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

          {/* LIVE + FULL HISTORY CHART CARD */}
          <section className="rounded-xl border border-slate-200 dark:border-white/[0.08] bg-slate-50/70 dark:bg-[#111827] p-4 sm:p-5 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5 text-xs">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  Gráfico em Tempo Real & Histórico
                </span>
                {geometry && (
                  <span
                    className={`font-mono font-semibold px-2 py-0.5 rounded tabular-nums ${
                      geometry.periodDeltaPct >= 0
                        ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                        : 'bg-rose-500/10 text-rose-700 dark:text-rose-400'
                    }`}
                  >
                    {formatPercent(geometry.periodDeltaPct)} no período
                  </span>
                )}
                {snapshot?.updatedAt && (
                  <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                    Atualizado {formatRelativeTime(snapshot.updatedAt)}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1 rounded-lg bg-slate-200/70 dark:bg-[#0B0F17] p-0.5 border border-slate-200 dark:border-white/[0.07]">
                  <button
                    type="button"
                    onClick={() => setShowEma((v) => !v)}
                    className={`px-2 py-1 text-[11px] font-medium rounded-md transition-colors ${
                      showEma
                        ? 'bg-white dark:bg-slate-800 text-sky-700 dark:text-sky-300 shadow-xs dark:shadow-none'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    EMAs
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowBollinger((v) => !v)}
                    className={`px-2 py-1 text-[11px] font-medium rounded-md transition-colors ${
                      showBollinger
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-200 shadow-xs dark:shadow-none'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Bollinger
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-200/70 dark:bg-[#0B0F17] p-0.5 border border-slate-200 dark:border-white/[0.07]">
                  {CHART_RANGES.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => setRange(r.id)}
                      className={`px-2.5 py-1 text-[11px] font-mono font-medium rounded-md transition-colors whitespace-nowrap ${
                        range === r.id
                          ? 'bg-sky-600 text-white'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {r.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Interactive SVG Chart with Floating Tooltip */}
            <div className="relative h-[260px] sm:h-[290px] rounded-xl border border-slate-200 dark:border-white/[0.07] bg-white dark:bg-[#0B0F17] overflow-hidden">
              {chartLoading ? (
                <div className="w-full h-full animate-pulse bg-slate-200/60 dark:bg-slate-900/50 flex items-center justify-center text-xs text-slate-500">
                  Carregando série ao vivo de {symbol}...
                </div>
              ) : chartError || !geometry ? (
                <div className="w-full h-full flex items-center justify-center text-xs text-slate-600 dark:text-slate-400 px-4 text-center">
                  {chartError || 'Série histórica indisponível no momento.'}
                </div>
              ) : (
                <>
                  <svg
                    viewBox={`0 0 ${width} ${height}`}
                    className="w-full h-full select-none touch-pan-y"
                    onMouseLeave={() => setHoverIdx(null)}
                    onMouseMove={(e) =>
                      updateHoverFromClientX(e.clientX, e.currentTarget.getBoundingClientRect())
                    }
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
                        <stop offset="0%" stopColor={strokeColor} stopOpacity="0.26" />
                        <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
                      </linearGradient>
                    </defs>

                    {/* Horizontal Grid + Right Y-Axis */}
                    {[0.15, 0.38, 0.62, 0.85].map((ratio) => {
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
                            stroke="var(--chart-grid)"
                            strokeDasharray="3 4"
                          />
                          <text
                            x={width - 6}
                            y={y + 3}
                            textAnchor="end"
                            fill="var(--chart-axis)"
                            fontSize="10"
                            fontFamily="JetBrains Mono, monospace"
                          >
                            {formatPrice(val, currency, usdBrlRate)}
                          </text>
                        </g>
                      );
                    })}

                    {/* X-Axis Labels */}
                    {geometry.xTickIndices.map((idx, i) => {
                      const pt = liveMergedPoints[idx];
                      if (!pt) return null;
                      return (
                        <text
                          key={`${idx}-${i}`}
                          x={geometry.toX(idx)}
                          y={height - 8}
                          textAnchor={
                            i === 0
                              ? 'start'
                              : i === geometry.xTickIndices.length - 1
                              ? 'end'
                              : 'middle'
                          }
                          fill="var(--chart-axis)"
                          fontSize="10"
                          fontFamily="JetBrains Mono, monospace"
                        >
                          {formatXAxisLabel(pt.timestamp)}
                        </text>
                      );
                    })}

                    {showBollinger && geometry.bbUpperPath && (
                      <path
                        d={geometry.bbUpperPath}
                        fill="none"
                        stroke="var(--chart-bb)"
                        strokeWidth="1"
                        strokeDasharray="2 3"
                      />
                    )}
                    {showBollinger && geometry.bbLowerPath && (
                      <path
                        d={geometry.bbLowerPath}
                        fill="none"
                        stroke="var(--chart-bb)"
                        strokeWidth="1"
                        strokeDasharray="2 3"
                      />
                    )}

                    <path d={geometry.areaPath} fill={`url(#live-grad-${coinId})`} />
                    <path
                      d={geometry.pricePath}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth="2.2"
                      strokeLinejoin="round"
                    />

                    {showEma && geometry.ema9Path && (
                      <path
                        d={geometry.ema9Path}
                        fill="none"
                        stroke="var(--chart-ema9)"
                        strokeWidth="1.25"
                        strokeOpacity="0.9"
                      />
                    )}
                    {showEma && geometry.ema21Path && (
                      <path
                        d={geometry.ema21Path}
                        fill="none"
                        stroke="var(--chart-ema21)"
                        strokeWidth="1.25"
                        strokeOpacity="0.85"
                      />
                    )}

                    {/* Hover Crosshair (vertical + horizontal dashed lines + active dot) */}
                    {hoverIdx !== null && hoveredPoint && (
                      <g>
                        <line
                          x1={padLeft}
                          y1={geometry.toY(hoveredPoint.price)}
                          x2={padLeft + plotW}
                          y2={geometry.toY(hoveredPoint.price)}
                          stroke="var(--chart-crosshair)"
                          strokeDasharray="3 3"
                          strokeWidth="1"
                        />
                        <line
                          x1={geometry.toX(hoverIdx)}
                          y1={padTop}
                          x2={geometry.toX(hoverIdx)}
                          y2={padTop + plotH}
                          stroke="var(--chart-crosshair)"
                          strokeDasharray="3 3"
                          strokeWidth="1"
                        />
                        <circle
                          cx={geometry.toX(hoverIdx)}
                          cy={geometry.toY(hoveredPoint.price)}
                          r="5"
                          fill={strokeColor}
                          stroke="var(--chart-dot-stroke)"
                          strokeWidth="2"
                        />
                      </g>
                    )}
                  </svg>

                  {/* Floating Tooltip Card on hover/touch */}
                  {hoverIdx !== null && hoveredPoint && (() => {
                    const xPct = (geometry.toX(hoverIdx) / width) * 100;
                    const yPct = (geometry.toY(hoveredPoint.price) / height) * 100;
                    const placeLeft = xPct > 56;
                    return (
                      <div
                        className="pointer-events-none absolute z-20 rounded-xl border border-slate-200 dark:border-white/15 bg-white/95 dark:bg-[#171F2E]/95 shadow-xl backdrop-blur-md px-3.5 py-2.5 text-xs min-w-[195px]"
                        style={{
                          left: placeLeft ? undefined : `calc(${Math.min(68, xPct)}% + 12px)`,
                          right: placeLeft ? `calc(${Math.max(8, 100 - xPct)}% + 12px)` : undefined,
                          top: `${Math.max(10, Math.min(58, yPct - 10))}%`,
                        }}
                      >
                        <div className="flex items-center justify-between gap-3 text-[11px]">
                          <span className="font-semibold text-slate-900 dark:text-white">
                            {new Date(hoveredPoint.timestamp).toLocaleDateString('pt-BR', {
                              day: '2-digit',
                              month: 'short',
                              year: 'numeric',
                            })}
                          </span>
                          <span className="font-mono text-slate-500 dark:text-slate-400">
                            {new Date(hoveredPoint.timestamp).toLocaleTimeString('pt-BR', {
                              hour: '2-digit',
                              minute: '2-digit',
                              second: range === 'live' ? '2-digit' : undefined,
                            })}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-2">
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: strokeColor }}
                          />
                          <span className="text-slate-600 dark:text-slate-400">Preço:</span>
                          <span className="font-mono font-bold text-slate-900 dark:text-white tabular-nums">
                            {formatPrice(hoveredPoint.price, currency, usdBrlRate)}
                          </span>
                        </div>
                        {hoveredPoint.rsi !== null && (
                          <div className="mt-1 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                            RSI(14): {hoveredPoint.rsi.toFixed(1)}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </>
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

                    <div className="space-y-1.5">
                      <h4 className="text-xs font-semibold text-sky-700 dark:text-sky-400 uppercase tracking-wide flex items-center gap-1.5">
                        <History className="w-3.5 h-3.5" />
                        História Completa (Do Início até Hoje)
                      </h4>
                      <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        {report.corePurpose}
                      </p>
                      <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed pt-1">
                        {report.fullHistorySummary}
                      </p>
                    </div>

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
                          Mínima Histórica (ATL)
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

                    <div className="rounded-lg border border-sky-200 dark:border-sky-500/25 bg-sky-50/80 dark:bg-sky-500/[0.06] p-3.5 space-y-1.5 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-sky-800 dark:text-sky-300">
                        <Sparkles className="w-3.5 h-3.5" />
                        Leitura Atual & Estratégia da IA
                      </span>
                      <p className="text-slate-700 dark:text-slate-200 leading-relaxed">
                        {report.currentMarketStatus}
                      </p>
                      <p className="text-slate-700 dark:text-slate-300 leading-relaxed font-medium">
                        {report.aiOutlook}
                      </p>
                    </div>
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
                          Fontes verificadas pela IA na web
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
            ) : null}
          </section>
        </div>
      </div>
    </div>
  );
}
