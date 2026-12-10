import {
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  BellRing,
  ChevronUp,
  Download,
  Eye,
  EyeOff,
  History,
  Pencil,
  PieChart,
  Plus,
  Trash2,
  Wallet,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { apiGetPortfolioHistory } from '../services/apiClient.ts';
import type {
  AIAnalysisResult,
  MarketSnapshot,
  PortfolioHistoryPoint,
  PortfolioSummary,
  PortfolioTransaction,
} from '../types/crypto.ts';
import {
  formatCurrencyValue,
  formatPercent,
  formatPrice,
  formatSignedCurrency,
} from '../utils/format.ts';
import { CryptoLogo } from './CryptoLogo.tsx';
import { SignalBadge } from './SignalBadge.tsx';

interface PortfolioViewProps {
  portfolio: PortfolioSummary;
  snapshots: Record<string, MarketSnapshot>;
  analyses: Record<string, AIAnalysisResult>;
  currency: 'USD' | 'BRL';
  usdBrlRate: number;
  onOpenAddTransaction: (coinId?: string) => void;
  onEditTransaction: (tx: PortfolioTransaction) => void;
  onDeleteTransaction: (txId: string) => Promise<void>;
  onDeleteCoinHistory: (coinId: string) => Promise<void>;
  onClearTransactions: () => Promise<void>;
  onRenamePortfolio: (name: string) => Promise<void>;
  onSelectAssetForAI: (coinId: string) => void;
  onInspectAsset?: (asset: { coinId: string; symbol: string; name: string }) => void;
  onOpenCreateTrigger: (coinId: string) => void;
  viewMode?: 'wallet' | 'history';
  initialTxCoinFilter?: string;
  onOpenHistoryPage?: (coinFilter?: string) => void;
}

const ALLOCATION_COLORS = [
  '#4669FA',
  '#16C784',
  '#EEB477',
  '#F97057',
  '#00A6C0',
  '#8B5CF6',
  '#2563EB',
  '#EC4899',
  '#84CC16',
  '#F59E0B',
  '#14B8A6',
  '#6366F1',
];

export function PortfolioView({
  portfolio,
  snapshots,
  analyses,
  currency,
  usdBrlRate,
  onOpenAddTransaction,
  onEditTransaction,
  onDeleteTransaction,
  onDeleteCoinHistory,
  onClearTransactions,
  onRenamePortfolio,
  onSelectAssetForAI,
  onInspectAsset,
  onOpenCreateTrigger,
  viewMode = 'wallet',
  initialTxCoinFilter = 'ALL',
  onOpenHistoryPage,
}: PortfolioViewProps) {
  const [hideBalances, setHideBalances] = useState(false);
  const [chartRange, setChartRange] = useState<'24h' | '7d' | '30d' | '90d' | 'all'>('7d');
  const [chartMode, setChartMode] = useState<'history' | 'allocation'>('history');
  const [txCoinFilter, setTxCoinFilter] = useState<string>(initialTxCoinFilter || 'ALL');
  const [historyPoints, setHistoryPoints] = useState<PortfolioHistoryPoint[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [perfHoverIdx, setPerfHoverIdx] = useState<number | null>(null);
  const [hoveredAllocCoinId, setHoveredAllocCoinId] = useState<string | null>(null);
  const [selectedAllocCoinId, setSelectedAllocCoinId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(portfolio.name);
  const [showHoldingsChart, setShowHoldingsChart] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('rd_crypto_show_holdings_chart_v1');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });
  const [showPerformanceChart, setShowPerformanceChart] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('rd_crypto_show_perf_chart_v1');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });
  const historySectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem('rd_crypto_show_holdings_chart_v1', String(showHoldingsChart));
    } catch {
      // ignore storage errors
    }
  }, [showHoldingsChart]);

  useEffect(() => {
    try {
      window.localStorage.setItem('rd_crypto_show_perf_chart_v1', String(showPerformanceChart));
    } catch {
      // ignore storage errors
    }
  }, [showPerformanceChart]);

  useEffect(() => {
    setTxCoinFilter(initialTxCoinFilter || 'ALL');
  }, [initialTxCoinFilter]);

  useEffect(() => {
    setNameDraft(portfolio.name);
  }, [portfolio.name]);

  useEffect(() => {
    if (portfolio.holdings.filter((h) => h.quantity > 0).length === 0) {
      setHistoryPoints([]);
      return;
    }

    let active = true;
    setHistoryLoading(true);
    apiGetPortfolioHistory(chartRange, {
      holdings: portfolio.holdings,
      totalCostBasisUsd: portfolio.totalCostBasisUsd,
    })
      .then((data) => {
        if (!active) return;
        setHistoryPoints(data.points ?? []);
        setHistoryLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setHistoryLoading(false);
      });

    return () => {
      active = false;
    };
  }, [
    chartRange,
    portfolio.holdings.length,
    portfolio.transactions.length,
    portfolio.totalCostBasisUsd,
  ]);

  const maskValue = (val: string) => (hideBalances ? '••••••' : val);

  function handleExportCsv() {
    const header = [
      'Data',
      'Tipo',
      'Simbolo',
      'Ativo',
      'Quantidade',
      'Preco_Unitario_USD',
      'Taxa_USD',
      'Total_USD',
      'Nota',
    ];
    const rows = portfolio.transactions.map((tx) => {
      const total = tx.type === 'ganho' ? 0 : tx.quantity * tx.pricePerCoinUsd + tx.feeUsd;
      return [
        tx.timestamp,
        tx.type,
        tx.symbol,
        tx.name,
        tx.quantity,
        tx.pricePerCoinUsd,
        tx.feeUsd,
        total.toFixed(2),
        (tx.note || '').replace(/"/g, '""'),
      ]
        .map((c) => `"${c}"`)
        .join(',');
    });
    const csv = [header.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${portfolio.name.toLowerCase().replace(/\s+/g, '_')}_transacoes.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function savePortfolioName() {
    const trimmed = nameDraft.trim();
    setEditingName(false);
    if (trimmed && trimmed !== portfolio.name) {
      await onRenamePortfolio(trimmed);
    }
  }

  // Sync tail point of historical chart with live real-time portfolio value
  const liveHistoryPoints = useMemo(() => {
    if (historyPoints.length === 0) return historyPoints;
    if (!Number.isFinite(portfolio.totalValueUsd) || portfolio.totalValueUsd <= 0) {
      return historyPoints;
    }
    const next = [...historyPoints];
    const last = next[next.length - 1];
    next[next.length - 1] = {
      ...last,
      totalValueUsd: Number(portfolio.totalValueUsd.toFixed(2)),
      profitPct: Number(portfolio.allTimeProfitPct.toFixed(2)),
    };
    return next;
  }, [historyPoints, portfolio.totalValueUsd, portfolio.allTimeProfitPct]);

  // Holdings SVG Chart Geometry
  const holdingsGeo = useMemo(() => {
    if (liveHistoryPoints.length < 2) return null;
    const w = 680;
    const h = 250;
    const padX = 12;
    const padRight = 64;
    const padY = 18;
    const padBottom = 28;
    const plotW = w - padX - padRight;
    const plotH = h - padY - padBottom;

    const vals = liveHistoryPoints.map((p) => p.totalValueUsd);
    const minVal = Math.min(...vals);
    const maxVal = Math.max(...vals);
    const span = maxVal - minVal || maxVal * 0.05 || 1;
    const pMin = Math.max(0, minVal - span * 0.08);
    const pMax = maxVal + span * 0.08;
    const pSpan = pMax - pMin || 1;

    const toX = (i: number) => padX + (i / (liveHistoryPoints.length - 1)) * plotW;
    const toY = (v: number) => padY + plotH - ((v - pMin) / pSpan) * plotH;

    const linePath = liveHistoryPoints
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${toX(i).toFixed(1)} ${toY(p.totalValueUsd).toFixed(1)}`)
      .join(' ');
    const areaPath = `${linePath} L ${toX(liveHistoryPoints.length - 1).toFixed(1)} ${(
      padY + plotH
    ).toFixed(1)} L ${toX(0).toFixed(1)} ${(padY + plotH).toFixed(1)} Z`;

    const isPositive =
      liveHistoryPoints[liveHistoryPoints.length - 1].totalValueUsd >=
      liveHistoryPoints[0].totalValueUsd;

    const xTickIndices = [0, 0.2, 0.4, 0.6, 0.8, 1].map((r) =>
      Math.round(r * (liveHistoryPoints.length - 1))
    );

    return {
      w,
      h,
      padX,
      padRight,
      padY,
      padBottom,
      plotW,
      plotH,
      pMin,
      pMax,
      toX,
      toY,
      linePath,
      areaPath,
      isPositive,
      xTickIndices,
    };
  }, [liveHistoryPoints]);

  // Performance (Profit % vs BTC Trend %) SVG Geometry
  const perfGeo = useMemo(() => {
    if (liveHistoryPoints.length < 2) return null;
    const w = 420;
    const h = 250;
    const padX = 10;
    const padY = 18;
    const padBottom = 26;
    const plotW = w - padX * 2;
    const plotH = h - padY - padBottom;

    const allPcts = liveHistoryPoints.flatMap((p) => [p.profitPct, p.btcTrendPct]);
    const minVal = Math.min(0, ...allPcts);
    const maxVal = Math.max(0, ...allPcts);
    const span = maxVal - minVal || 10;
    const pMin = minVal - span * 0.08;
    const pMax = maxVal + span * 0.08;
    const pSpan = pMax - pMin || 1;

    const toX = (i: number) => padX + (i / (liveHistoryPoints.length - 1)) * plotW;
    const toY = (v: number) => padY + plotH - ((v - pMin) / pSpan) * plotH;

    const profitPath = liveHistoryPoints
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${toX(i).toFixed(1)} ${toY(p.profitPct).toFixed(1)}`)
      .join(' ');
    const btcPath = liveHistoryPoints
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${toX(i).toFixed(1)} ${toY(p.btcTrendPct).toFixed(1)}`)
      .join(' ');
    const zeroY = toY(0);

    return { w, h, padX, padY, plotW, plotH, pMin, pMax, zeroY, toX, toY, profitPath, btcPath };
  }, [liveHistoryPoints]);

  const activeHoldings = portfolio.holdings.filter((h) => h.quantity > 0);
  const hasAnyHistory = portfolio.transactions.length > 0;

  const allocationSlices = useMemo(() => {
    const positive = activeHoldings.filter((h) => h.currentValueUsd > 0);
    const totalUsd = positive.reduce((sum, h) => sum + h.currentValueUsd, 0);
    const radius = 74;
    const circumference = 2 * Math.PI * radius;
    let cumulative = 0;

    return [...positive]
      .sort((a, b) => b.currentValueUsd - a.currentValueUsd)
      .map((h, idx) => {
        const fraction = totalUsd > 0 ? h.currentValueUsd / totalUsd : 0;
        const pct = fraction * 100;
        const dashLength = fraction * circumference;
        const dashOffset = -cumulative;
        cumulative += dashLength;
        return {
          ...h,
          pct,
          color: ALLOCATION_COLORS[idx % ALLOCATION_COLORS.length],
          radius,
          circumference,
          dashLength,
          dashOffset,
        };
      });
  }, [activeHoldings]);

  const focusedAllocCoinId = hoveredAllocCoinId ?? selectedAllocCoinId;
  const focusedAllocSlice =
    allocationSlices.find((s) => s.coinId === focusedAllocCoinId) ?? null;

  // Mini sparkline paths for Hero & Profit KPI cards (mirrors reference visual)
  const miniProfitSparkPath = useMemo(() => {
    const src =
      liveHistoryPoints.length >= 2
        ? liveHistoryPoints.map((p) => p.totalValueUsd)
        : [100, 102, 99, 104, 106];
    const min = Math.min(...src);
    const max = Math.max(...src);
    const span = max - min || 1;
    const w = 96;
    const h = 34;
    const line = src
      .map((v, i) => {
        const x = (i / Math.max(1, src.length - 1)) * w;
        const y = h - 4 - ((v - min) / span) * (h - 8);
        return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join(' ');
    const area = `${line} L ${w} ${h} L 0 ${h} Z`;
    return { line, area, w, h };
  }, [liveHistoryPoints]);

  const portfolioIsPositive = portfolio.allTimeProfitUsd >= 0;
  const anyChartVisible = showHoldingsChart || showPerformanceChart;

  function handleToggleAllCharts() {
    if (anyChartVisible) {
      setShowHoldingsChart(false);
      setShowPerformanceChart(false);
    } else {
      setShowHoldingsChart(true);
      setShowPerformanceChart(true);
    }
  }

  return (
    <div className="space-y-6">
      {viewMode === 'wallet' && (
        <>
          {/* Portfolio Header mirroring Reference Layout */}
      <section className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            {editingName ? (
              <input
                type="text"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={savePortfolioName}
                onKeyDown={(e) => e.key === 'Enter' && savePortfolioName()}
                autoFocus
                className="px-2 py-0.5 text-xs font-semibold rounded border border-sky-500 bg-white dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100 focus:outline-none"
              />
            ) : (
              <button
                type="button"
                onClick={() => setEditingName(true)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-slate-700 dark:text-slate-200 hover:text-slate-950 dark:hover:text-white transition-colors"
                title="Clique para renomear a carteira"
              >
                <span>{portfolio.name}</span>
                <Pencil className="w-3 h-3 text-slate-400 dark:text-slate-500" />
              </button>
            )}
            <span className="text-xs text-slate-400 dark:text-slate-500" aria-hidden="true">
              ·
            </span>
            <span className="text-xs text-slate-600 dark:text-slate-400">Carteira principal</span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 sm:gap-3.5">
            <span className="text-3xl sm:text-4xl font-mono font-bold tracking-tight text-slate-900 dark:text-white tabular-nums">
              {maskValue(formatCurrencyValue(portfolio.totalValueUsd, currency, usdBrlRate))}
            </span>
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs sm:text-sm font-mono font-semibold tabular-nums border ${
                portfolio.change24hPct >= 0
                  ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                  : 'bg-rose-500/15 border-rose-500/30 text-rose-700 dark:text-rose-300'
              }`}
            >
              {portfolio.change24hPct >= 0 ? (
                <ArrowUpRight className="w-3.5 h-3.5" />
              ) : (
                <ArrowDownRight className="w-3.5 h-3.5" />
              )}
              {formatPercent(portfolio.change24hPct)} (24h)
            </span>

            {/* Mini Hero Sparkline next to 24h Badge */}
            {hasAnyHistory && (
              <svg
                viewBox={`0 0 ${miniProfitSparkPath.w} ${miniProfitSparkPath.h}`}
                className="hidden sm:block w-20 h-7 overflow-visible"
                aria-hidden="true"
              >
                <path
                  d={miniProfitSparkPath.line}
                  fill="none"
                  stroke={portfolio.change24hPct >= 0 ? '#10B981' : '#F43F5E'}
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{
                    filter: `drop-shadow(0 0 6px ${
                      portfolio.change24hPct >= 0 ? 'rgba(16,185,129,0.55)' : 'rgba(244,63,94,0.55)'
                    })`,
                  }}
                />
              </svg>
            )}

            <button
              type="button"
              onClick={() => setHideBalances((v) => !v)}
              className="p-1.5 rounded-md text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-white/5 transition-colors"
              aria-label={hideBalances ? 'Mostrar saldos' : 'Ocultar saldos'}
            >
              {hideBalances ? (
                <EyeOff className="w-4 h-4" />
              ) : (
                <Eye className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
          {hasAnyHistory && (
            <button
              type="button"
              onClick={handleToggleAllCharts}
              title={
                anyChartVisible
                  ? 'Ocultar gráficos de Patrimônio e Desempenho para resumir a tela'
                  : 'Mostrar gráficos de Patrimônio e Desempenho'
              }
              aria-expanded={anyChartVisible}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                anyChartVisible
                  ? 'rd-card-ambient hover:bg-slate-100 dark:hover:bg-white/[0.06] text-slate-700 dark:text-slate-200'
                  : 'border-sky-400/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-cyan-300'
              }`}
            >
              {anyChartVisible ? (
                <>
                  <ChevronUp className="w-3.5 h-3.5" />
                  <span>Ocultar gráficos</span>
                </>
              ) : (
                <>
                  <BarChart3 className="w-3.5 h-3.5" />
                  <span>Mostrar gráficos</span>
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => onOpenAddTransaction()}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-gradient-to-r from-sky-500 via-cyan-500 to-teal-500 hover:from-sky-400 hover:via-cyan-400 hover:to-teal-400 text-white transition-all shadow-md shadow-cyan-500/20 whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Adicionar transação
          </button>

          {hasAnyHistory && (
            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border rd-card-ambient hover:bg-slate-100 dark:hover:bg-white/[0.06] text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Exportar
            </button>
          )}
        </div>
      </section>

      {!hasAnyHistory ? (
        <section className="rounded-xl border rd-card-ambient shadow-xs dark:shadow-none p-10 text-center space-y-4">
          <Wallet className="w-8 h-8 text-sky-600 dark:text-sky-400 mx-auto" />
          <div className="max-w-md mx-auto space-y-1.5">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Monte sua carteira para o robô estudar junto com você
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Adicione suas compras, vendas ou ganhos de staking/airdrop. O RD Crypto calculará seu preço médio, lucro real e passará a indicar quando realizar lucro ou segurar com base na sua posição.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenAddTransaction()}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold rounded-lg bg-gradient-to-r from-sky-500 to-cyan-500 hover:from-sky-400 hover:to-cyan-400 text-white transition-all shadow-md shadow-cyan-500/20"
          >
            <Plus className="w-4 h-4" />
            Adicionar primeira transação
          </button>
        </section>
      ) : (
        <>
          {/* 2-Card Chart Row: Holdings + Performance vs BTC (collapsible individually or together) */}
          {anyChartVisible && (
            <section className="grid grid-cols-1 xl:grid-cols-12 gap-6">
              {/* Holdings Card */}
              {showHoldingsChart && (
                <div
                  className={`${
                    showPerformanceChart ? 'xl:col-span-8' : 'xl:col-span-12'
                  } rounded-xl border rd-card-ambient shadow-xs dark:shadow-[0_16px_45px_-22px_var(--mood-glow-accent)] p-5 space-y-4 transition-all`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Patrimônio</h2>
                      {!showPerformanceChart && (
                        <button
                          type="button"
                          onClick={() => setShowPerformanceChart(true)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md border border-sky-400/35 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-cyan-300 transition-colors"
                          title="Mostrar gráfico de Desempenho"
                        >
                          <BarChart3 className="w-3 h-3" />
                          <span>+ Desempenho</span>
                        </button>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {chartMode === 'history' && (
                        <div className="flex items-center gap-1 rounded-lg bg-slate-100/90 dark:bg-[#090E17]/90 p-0.5 border border-slate-200 dark:border-white/[0.08]">
                          {(['24h', '7d', '30d', '90d', 'all'] as const).map((r) => (
                            <button
                              key={r}
                              type="button"
                              onClick={() => setChartRange(r)}
                              className={`px-2.5 py-1 text-[11px] font-mono font-medium rounded-md transition-colors whitespace-nowrap ${
                                chartRange === r
                                  ? 'bg-white text-slate-900 shadow-xs dark:shadow-none dark:bg-slate-800 dark:text-slate-100'
                                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                              }`}
                            >
                              {r === 'all' ? 'Tudo' : r.toUpperCase()}
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-[#0B0F17] p-0.5 border border-slate-200 dark:border-white/[0.07]">
                        <button
                          type="button"
                          onClick={() => setChartMode('history')}
                          className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap ${
                            chartMode === 'history'
                              ? 'bg-sky-600 text-white'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          Histórico
                        </button>
                        <button
                          type="button"
                          onClick={() => setChartMode('allocation')}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap ${
                            chartMode === 'allocation'
                              ? 'bg-sky-600 text-white'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          <PieChart className="w-3 h-3" />
                          Alocação
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={() => setShowHoldingsChart(false)}
                        title="Ocultar gráfico de Patrimônio"
                        aria-label="Ocultar gráfico de Patrimônio"
                        className="p-1.5 rounded-lg border border-slate-200 dark:border-white/[0.08] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/[0.06] transition-colors"
                      >
                        <ChevronUp className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

              {chartMode === 'allocation' ? (
                <div className="min-h-[250px] flex items-center justify-center py-2">
                  {allocationSlices.length === 0 ? (
                    <p className="text-xs text-slate-600 dark:text-slate-400 py-8 text-center">
                      Nenhum saldo positivo em carteira no momento.
                    </p>
                  ) : (
                    <div className="w-full flex flex-col sm:flex-row items-center justify-around gap-6 px-1 sm:px-4">
                      {/* Donut / Pizza Chart */}
                      <div className="relative w-52 h-52 sm:w-56 sm:h-56 shrink-0 flex items-center justify-center">
                        <svg
                          viewBox="0 0 200 200"
                          className="w-full h-full -rotate-90 select-none overflow-visible"
                          role="img"
                          aria-label="Gráfico de alocação da carteira em formato pizza"
                        >
                          <circle
                            cx="100"
                            cy="100"
                            r="74"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="22"
                            className="text-slate-100 dark:text-white/[0.05]"
                          />
                          {allocationSlices.map((slice) => {
                            const isFocused = focusedAllocCoinId === slice.coinId;
                            const isDimmed =
                              focusedAllocCoinId !== null &&
                              focusedAllocCoinId !== slice.coinId;
                            return (
                              <circle
                                key={slice.coinId}
                                cx="100"
                                cy="100"
                                r={slice.radius}
                                fill="none"
                                stroke={slice.color}
                                strokeWidth={isFocused ? 26 : 22}
                                strokeDasharray={
                                  allocationSlices.length === 1
                                    ? `${slice.circumference} 0`
                                    : `${slice.dashLength} ${slice.circumference}`
                                }
                                strokeDashoffset={slice.dashOffset}
                                strokeLinecap="butt"
                                className="cursor-pointer transition-all duration-200"
                                style={{
                                  opacity: isDimmed ? 0.35 : 1,
                                }}
                                onMouseEnter={() => setHoveredAllocCoinId(slice.coinId)}
                                onMouseLeave={() => setHoveredAllocCoinId(null)}
                                onClick={() =>
                                  setSelectedAllocCoinId((prev) =>
                                    prev === slice.coinId ? null : slice.coinId
                                  )
                                }
                              >
                                <title>
                                  {slice.name} ({slice.symbol}): {slice.pct.toFixed(2)}%
                                </title>
                              </circle>
                            );
                          })}
                        </svg>

                        {/* Center Readout */}
                        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center px-6">
                          {focusedAllocSlice ? (
                            <>
                              <div className="flex items-center gap-1.5">
                                <span
                                  className="w-2 h-2 rounded-full shrink-0"
                                  style={{ backgroundColor: focusedAllocSlice.color }}
                                />
                                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 truncate max-w-[100px]">
                                  {focusedAllocSlice.symbol}
                                </span>
                              </div>
                              <span className="mt-0.5 text-xl font-mono font-bold text-slate-900 dark:text-white tabular-nums">
                                {focusedAllocSlice.pct.toFixed(2)}%
                              </span>
                              <span className="mt-0.5 text-[11px] font-mono text-slate-500 dark:text-slate-400 tabular-nums">
                                {maskValue(
                                  formatCurrencyValue(
                                    focusedAllocSlice.currentValueUsd,
                                    currency,
                                    usdBrlRate
                                  )
                                )}
                              </span>
                            </>
                          ) : (
                            <>
                              <span className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                Alocação
                              </span>
                              <span className="mt-0.5 text-base font-mono font-bold text-slate-900 dark:text-white tabular-nums">
                                {maskValue(
                                  formatCurrencyValue(
                                    portfolio.totalValueUsd,
                                    currency,
                                    usdBrlRate
                                  )
                                )}
                              </span>
                              <span className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                                {allocationSlices.length}{' '}
                                {allocationSlices.length === 1 ? 'ativo' : 'ativos'}
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Right Legend matching CoinMarketCap style */}
                      <div className="w-full sm:w-64 md:w-72 max-h-[225px] overflow-y-auto space-y-1 pr-1">
                        {allocationSlices.map((slice) => {
                          const isFocused = focusedAllocCoinId === slice.coinId;
                          const isDimmed =
                            focusedAllocCoinId !== null &&
                            focusedAllocCoinId !== slice.coinId;
                          return (
                            <button
                              key={slice.coinId}
                              type="button"
                              onMouseEnter={() => setHoveredAllocCoinId(slice.coinId)}
                              onMouseLeave={() => setHoveredAllocCoinId(null)}
                              onClick={() =>
                                setSelectedAllocCoinId((prev) =>
                                  prev === slice.coinId ? null : slice.coinId
                                )
                              }
                              className={`w-full flex items-center justify-between gap-3 px-2.5 py-1.5 rounded-lg text-left transition-all ${
                                isFocused
                                  ? 'bg-slate-100 dark:bg-white/[0.08]'
                                  : 'hover:bg-slate-50 dark:hover:bg-white/[0.04]'
                              }`}
                              style={{ opacity: isDimmed ? 0.5 : 1 }}
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span
                                  className="w-2.5 h-2.5 rounded-full shrink-0"
                                  style={{ backgroundColor: slice.color }}
                                />
                                <CryptoLogo
                                  symbol={slice.symbol}
                                  coinId={slice.coinId}
                                  name={slice.name}
                                  size="xs"
                                />
                                <span className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">
                                  {slice.name}
                                </span>
                              </div>
                              <span className="text-xs font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums shrink-0">
                                {slice.pct.toFixed(2)}%
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              ) : historyLoading ? (
                <div className="h-[250px] rounded-lg bg-slate-200/70 dark:bg-[#0B0F17] animate-pulse" />
              ) : holdingsGeo ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    <span>
                      {hoverIdx !== null && liveHistoryPoints[hoverIdx]
                        ? new Date(liveHistoryPoints[hoverIdx].timestamp).toLocaleString(
                            'pt-BR',
                            {
                              day: '2-digit',
                              month: '2-digit',
                              year: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            }
                          )
                        : 'Passe o mouse ou arraste no gráfico para detalhes'}
                    </span>
                    <span className="text-slate-900 dark:text-slate-100 font-semibold">
                      {hoverIdx !== null && liveHistoryPoints[hoverIdx]
                        ? maskValue(
                            formatPrice(
                              liveHistoryPoints[hoverIdx].totalValueUsd,
                              currency,
                              usdBrlRate
                            )
                          )
                        : maskValue(
                            formatPrice(portfolio.totalValueUsd, currency, usdBrlRate)
                          )}
                    </span>
                  </div>

                  <div className="relative h-[250px] rounded-lg border border-slate-200/80 dark:border-white/[0.07] bg-slate-50/70 dark:bg-[#080C14]/85 overflow-hidden">
                    <svg
                      viewBox={`0 0 ${holdingsGeo.w} ${holdingsGeo.h}`}
                      className="w-full h-full select-none touch-pan-y"
                      onMouseLeave={() => setHoverIdx(null)}
                      onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const relX =
                          ((e.clientX - rect.left) / rect.width) * holdingsGeo.w;
                        const ratio = Math.max(
                          0,
                          Math.min(1, (relX - holdingsGeo.padX) / holdingsGeo.plotW)
                        );
                        setHoverIdx(Math.round(ratio * (liveHistoryPoints.length - 1)));
                      }}
                      onTouchStart={(e) => {
                        if (!e.touches[0]) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const relX =
                          ((e.touches[0].clientX - rect.left) / rect.width) * holdingsGeo.w;
                        const ratio = Math.max(
                          0,
                          Math.min(1, (relX - holdingsGeo.padX) / holdingsGeo.plotW)
                        );
                        setHoverIdx(Math.round(ratio * (liveHistoryPoints.length - 1)));
                      }}
                      onTouchMove={(e) => {
                        if (!e.touches[0]) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const relX =
                          ((e.touches[0].clientX - rect.left) / rect.width) * holdingsGeo.w;
                        const ratio = Math.max(
                          0,
                          Math.min(1, (relX - holdingsGeo.padX) / holdingsGeo.plotW)
                        );
                        setHoverIdx(Math.round(ratio * (liveHistoryPoints.length - 1)));
                      }}
                    >
                      <defs>
                        <linearGradient id="portfolioArea" x1="0" y1="0" x2="0" y2="1">
                          <stop
                            offset="0%"
                            stopColor={portfolioIsPositive ? '#10B981' : '#F43F5E'}
                            stopOpacity="0.34"
                          />
                          <stop
                            offset="100%"
                            stopColor={portfolioIsPositive ? '#10B981' : '#F43F5E'}
                            stopOpacity="0"
                          />
                        </linearGradient>
                      </defs>

                      {/* Horizontal Gridlines & Right Y-Axis */}
                      {[0.12, 0.37, 0.62, 0.87].map((ratio) => {
                        const y = holdingsGeo.padY + holdingsGeo.plotH * ratio;
                        const val =
                          holdingsGeo.pMax -
                          (holdingsGeo.pMax - holdingsGeo.pMin) * ratio;
                        return (
                          <g key={ratio}>
                            <line
                              x1={holdingsGeo.padX}
                              y1={y}
                              x2={holdingsGeo.padX + holdingsGeo.plotW}
                              y2={y}
                              stroke="var(--chart-grid)"
                              strokeDasharray="3 4"
                            />
                            <text
                              x={holdingsGeo.w - 6}
                              y={y + 3}
                              textAnchor="end"
                              fill="var(--chart-axis)"
                              fontSize="10"
                              fontFamily="JetBrains Mono, monospace"
                            >
                              {hideBalances
                                ? '••••'
                                : formatPrice(val, currency, usdBrlRate)}
                            </text>
                          </g>
                        );
                      })}

                      {/* Bottom X-Axis Labels */}
                      {holdingsGeo.xTickIndices.map((idx, i) => {
                        const pt = liveHistoryPoints[idx];
                        if (!pt) return null;
                        const d = new Date(pt.timestamp);
                        const label =
                          chartRange === '24h'
                            ? i === 0
                              ? d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' })
                              : d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
                            : d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
                        return (
                          <text
                            key={`${idx}-${i}`}
                            x={holdingsGeo.toX(idx)}
                            y={holdingsGeo.h - 8}
                            textAnchor={
                              i === 0
                                ? 'start'
                                : i === holdingsGeo.xTickIndices.length - 1
                                ? 'end'
                                : 'middle'
                            }
                            fill="var(--chart-axis)"
                            fontSize="10"
                            fontFamily="JetBrains Mono, monospace"
                          >
                            {label}
                          </text>
                        );
                      })}

                      <path d={holdingsGeo.areaPath} fill="url(#portfolioArea)" />
                      <path
                        d={holdingsGeo.linePath}
                        fill="none"
                        stroke={portfolioIsPositive ? '#10B981' : '#F43F5E'}
                        strokeWidth="2.3"
                        strokeLinejoin="round"
                        style={{
                          filter: `drop-shadow(0 0 6px ${
                            portfolioIsPositive ? 'rgba(16,185,129,0.42)' : 'rgba(244,63,94,0.42)'
                          })`,
                        }}
                      />

                      {hoverIdx !== null && liveHistoryPoints[hoverIdx] && (
                        <g>
                          <line
                            x1={holdingsGeo.padX}
                            y1={holdingsGeo.toY(liveHistoryPoints[hoverIdx].totalValueUsd)}
                            x2={holdingsGeo.padX + holdingsGeo.plotW}
                            y2={holdingsGeo.toY(liveHistoryPoints[hoverIdx].totalValueUsd)}
                            stroke="var(--chart-crosshair)"
                            strokeDasharray="3 3"
                          />
                          <line
                            x1={holdingsGeo.toX(hoverIdx)}
                            y1={holdingsGeo.padY}
                            x2={holdingsGeo.toX(hoverIdx)}
                            y2={holdingsGeo.padY + holdingsGeo.plotH}
                            stroke="var(--chart-crosshair)"
                            strokeDasharray="3 3"
                          />
                          <circle
                            cx={holdingsGeo.toX(hoverIdx)}
                            cy={holdingsGeo.toY(liveHistoryPoints[hoverIdx].totalValueUsd)}
                            r="5"
                            fill={portfolioIsPositive ? '#10B981' : '#F43F5E'}
                            stroke="var(--chart-dot-stroke)"
                            strokeWidth="2"
                          />
                        </g>
                      )}
                    </svg>

                    {/* Floating CoinMarketCap-style Hover Tooltip */}
                    {hoverIdx !== null &&
                      liveHistoryPoints[hoverIdx] &&
                      (() => {
                        const pt = liveHistoryPoints[hoverIdx];
                        const xPct = (holdingsGeo.toX(hoverIdx) / holdingsGeo.w) * 100;
                        const yPct = (holdingsGeo.toY(pt.totalValueUsd) / holdingsGeo.h) * 100;
                        const placeLeft = xPct > 54;
                        const dotColor = pt.profitPct >= 0 ? '#10B981' : '#F43F5E';
                        return (
                          <div
                            className="pointer-events-none absolute z-20 rounded-xl border border-slate-200 dark:border-white/15 bg-white/95 dark:bg-[#19202E]/95 shadow-xl backdrop-blur-md px-3.5 py-2.5 text-xs min-w-[205px]"
                            style={{
                              left: placeLeft
                                ? undefined
                                : `calc(${Math.min(64, xPct)}% + 12px)`,
                              right: placeLeft
                                ? `calc(${Math.max(10, 100 - xPct)}% + 12px)`
                                : undefined,
                              top: `${Math.max(8, Math.min(54, yPct - 8))}%`,
                            }}
                          >
                            <div className="flex items-center justify-between gap-3 text-[11px]">
                              <span className="font-semibold text-slate-900 dark:text-white">
                                {new Date(pt.timestamp).toLocaleDateString('pt-BR', {
                                  day: '2-digit',
                                  month: 'short',
                                  year: 'numeric',
                                })}
                              </span>
                              <span className="font-mono text-slate-500 dark:text-slate-400">
                                {new Date(pt.timestamp).toLocaleTimeString('pt-BR', {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                  second: '2-digit',
                                })}
                              </span>
                            </div>
                            <div className="mt-1.5 flex items-center gap-2">
                              <span
                                className="w-2.5 h-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: dotColor }}
                              />
                              <span className="text-slate-600 dark:text-slate-400">
                                Valor Total:
                              </span>
                              <span className="font-mono font-bold text-slate-900 dark:text-white tabular-nums">
                                {maskValue(
                                  formatCurrencyValue(pt.totalValueUsd, currency, usdBrlRate)
                                )}
                              </span>
                            </div>
                            <div className="mt-1 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                              <span>Rentabilidade:</span>
                              <span
                                className={
                                  pt.profitPct >= 0
                                    ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                    : 'text-rose-600 dark:text-rose-400 font-semibold'
                                }
                              >
                                {formatPercent(pt.profitPct)}
                              </span>
                            </div>
                          </div>
                        );
                      })()}
                  </div>
                </div>
              ) : (
                <div className="h-[250px] rounded-lg border border-slate-200 dark:border-white/[0.06] bg-slate-50 dark:bg-[#0B0F17] flex items-center justify-center text-xs text-slate-600 dark:text-slate-400">
                  Histórico em processamento para os ativos da carteira.
                </div>
              )}
              </div>
              )}

              {/* Performance vs BTC Card */}
              {showPerformanceChart && (
                <div
                  className={`${
                    showHoldingsChart ? 'xl:col-span-4' : 'xl:col-span-12'
                  } rounded-xl border rd-card-ambient shadow-xs dark:shadow-none p-5 space-y-4 transition-all`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Desempenho</h2>
                      {!showHoldingsChart && (
                        <button
                          type="button"
                          onClick={() => setShowHoldingsChart(true)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md border border-sky-400/35 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-cyan-300 transition-colors"
                          title="Mostrar gráfico de Patrimônio"
                        >
                          <BarChart3 className="w-3 h-3" />
                          <span>+ Patrimônio</span>
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-2.5 text-[11px] text-slate-600 dark:text-slate-400">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-sky-600 dark:bg-sky-400" />
                        Sua carteira
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-amber-600 dark:bg-amber-400" />
                        BTC
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowPerformanceChart(false)}
                        title="Ocultar gráfico de Desempenho"
                        aria-label="Ocultar gráfico de Desempenho"
                        className="p-1 rounded-lg border border-slate-200 dark:border-white/[0.08] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/[0.06] transition-colors"
                      >
                        <ChevronUp className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

              {perfGeo ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                    <span className="text-sky-700 dark:text-sky-400">
                      Carteira:{' '}
                      {formatPercent(
                        perfHoverIdx !== null && liveHistoryPoints[perfHoverIdx]
                          ? liveHistoryPoints[perfHoverIdx].profitPct
                          : portfolio.allTimeProfitPct
                      )}
                    </span>
                    <span className="text-amber-700 dark:text-amber-400">
                      BTC:{' '}
                      {formatPercent(
                        perfHoverIdx !== null && liveHistoryPoints[perfHoverIdx]
                          ? liveHistoryPoints[perfHoverIdx].btcTrendPct
                          : liveHistoryPoints[liveHistoryPoints.length - 1]?.btcTrendPct ?? 0
                      )}
                    </span>
                  </div>

                  <div className="relative h-[250px] rounded-lg border border-slate-200/80 dark:border-white/[0.07] bg-slate-50/70 dark:bg-[#080C14]/85 overflow-hidden">
                    <svg
                      viewBox={`0 0 ${perfGeo.w} ${perfGeo.h}`}
                      className="w-full h-full select-none touch-pan-y"
                      onMouseLeave={() => setPerfHoverIdx(null)}
                      onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const relX = ((e.clientX - rect.left) / rect.width) * perfGeo.w;
                        const ratio = Math.max(
                          0,
                          Math.min(1, (relX - perfGeo.padX) / perfGeo.plotW)
                        );
                        setPerfHoverIdx(Math.round(ratio * (liveHistoryPoints.length - 1)));
                      }}
                      onTouchStart={(e) => {
                        if (!e.touches[0]) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const relX = ((e.touches[0].clientX - rect.left) / rect.width) * perfGeo.w;
                        const ratio = Math.max(
                          0,
                          Math.min(1, (relX - perfGeo.padX) / perfGeo.plotW)
                        );
                        setPerfHoverIdx(Math.round(ratio * (liveHistoryPoints.length - 1)));
                      }}
                      onTouchMove={(e) => {
                        if (!e.touches[0]) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const relX = ((e.touches[0].clientX - rect.left) / rect.width) * perfGeo.w;
                        const ratio = Math.max(
                          0,
                          Math.min(1, (relX - perfGeo.padX) / perfGeo.plotW)
                        );
                        setPerfHoverIdx(Math.round(ratio * (liveHistoryPoints.length - 1)));
                      }}
                    >
                      <line
                        x1={perfGeo.padX}
                        y1={perfGeo.zeroY}
                        x2={perfGeo.w - perfGeo.padX}
                        y2={perfGeo.zeroY}
                        stroke="var(--chart-zero)"
                        strokeDasharray="3 3"
                      />
                      <text
                        x={perfGeo.w - perfGeo.padX - 4}
                        y={perfGeo.zeroY - 4}
                        textAnchor="end"
                        fill="var(--chart-axis)"
                        fontSize="10"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        0%
                      </text>

                      <path
                        d={perfGeo.btcPath}
                        fill="none"
                        stroke="var(--chart-ema21)"
                        strokeWidth="1.75"
                      />
                      <path
                        d={perfGeo.profitPath}
                        fill="none"
                        stroke="var(--chart-ema9)"
                        strokeWidth="2"
                      />

                      {perfHoverIdx !== null && liveHistoryPoints[perfHoverIdx] && (
                        <g>
                          <line
                            x1={perfGeo.toX(perfHoverIdx)}
                            y1={perfGeo.padY}
                            x2={perfGeo.toX(perfHoverIdx)}
                            y2={perfGeo.padY + perfGeo.plotH}
                            stroke="var(--chart-crosshair)"
                            strokeDasharray="3 3"
                          />
                          <circle
                            cx={perfGeo.toX(perfHoverIdx)}
                            cy={perfGeo.toY(liveHistoryPoints[perfHoverIdx].profitPct)}
                            r="4"
                            fill="var(--chart-ema9)"
                            stroke="var(--chart-dot-stroke)"
                            strokeWidth="1.5"
                          />
                        </g>
                      )}
                    </svg>
                  </div>
                </div>
              ) : (
                <div className="h-[250px] rounded-lg border border-slate-200 dark:border-white/[0.06] bg-slate-50 dark:bg-[#0B0F17] flex items-center justify-center text-xs text-slate-600 dark:text-slate-400">
                  Comparativo disponível após carregamento do histórico.
                  </div>
                )}
              </div>
              )}
            </section>
          )}

          {/* 3-Card Mood-Reactive KPI Strip mirroring Reference Screenshot */}
          <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Card 1: Total Profit / Loss with ambient crimson/emerald reflection + sparkline */}
            <div
              className={`rounded-xl border shadow-xs dark:shadow-none p-5 flex items-center justify-between gap-4 transition-all ${
                portfolioIsPositive ? 'rd-card-positive' : 'rd-card-negative'
              }`}
            >
              <div className="min-w-0">
                <span className="block text-xs text-slate-600 dark:text-slate-300">
                  Lucro total acumulado
                </span>
                <div
                  className={`mt-2 text-2xl font-mono font-bold tabular-nums ${
                    portfolioIsPositive
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-rose-700 dark:text-rose-400'
                  }`}
                >
                  {maskValue(
                    formatSignedCurrency(portfolio.allTimeProfitUsd, currency, usdBrlRate)
                  )}
                </div>
                <span
                  className={`mt-1 inline-block text-xs font-mono font-semibold tabular-nums ${
                    portfolio.allTimeProfitPct >= 0
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-rose-700 dark:text-rose-400'
                  }`}
                >
                  {formatPercent(portfolio.allTimeProfitPct)}
                </span>
              </div>

              <svg
                viewBox={`0 0 ${miniProfitSparkPath.w} ${miniProfitSparkPath.h}`}
                className="w-24 h-11 shrink-0 overflow-visible"
                aria-hidden="true"
              >
                <defs>
                  <linearGradient id="kpiProfitSparkArea" x1="0" y1="0" x2="0" y2="1">
                    <stop
                      offset="0%"
                      stopColor={portfolioIsPositive ? '#10B981' : '#F43F5E'}
                      stopOpacity="0.32"
                    />
                    <stop
                      offset="100%"
                      stopColor={portfolioIsPositive ? '#10B981' : '#F43F5E'}
                      stopOpacity="0"
                    />
                  </linearGradient>
                </defs>
                <path d={miniProfitSparkPath.area} fill="url(#kpiProfitSparkArea)" />
                <path
                  d={miniProfitSparkPath.line}
                  fill="none"
                  stroke={portfolioIsPositive ? '#10B981' : '#F43F5E'}
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>

            {/* Card 2: Cost Basis with cyan reflection & accent bar */}
            <div className="rounded-xl border rd-card-cyan shadow-xs dark:shadow-none p-5 flex items-center justify-between gap-4 transition-all">
              <div className="min-w-0">
                <span className="block text-xs text-slate-600 dark:text-slate-300">
                  Custo base investido
                </span>
                <div className="mt-2 text-2xl font-mono font-bold text-slate-900 dark:text-white tabular-nums">
                  {maskValue(formatCurrencyValue(portfolio.totalCostBasisUsd, currency, usdBrlRate))}
                </div>
                <span className="mt-1 inline-block text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                  {portfolio.transactions.length} transações registradas
                </span>
              </div>

              <div
                className="hidden sm:flex w-20 h-9 rounded-md border border-sky-400/20 bg-sky-500/[0.07] items-center px-2 shrink-0"
                aria-hidden="true"
              >
                <div className="w-full h-0.5 rounded-full bg-gradient-to-r from-sky-400/60 via-cyan-300 to-teal-300 shadow-[0_0_8px_rgba(56,189,248,0.8)]" />
              </div>
            </div>

            {/* Card 3: Split Best & Worst Performer with dual emerald / crimson reflection washes */}
            <div className="rounded-xl border rd-card-ambient shadow-xs dark:shadow-none overflow-hidden grid grid-cols-2">
              <div
                className={`p-5 min-w-0 transition-colors ${
                  (portfolio.bestPerformer?.totalPnlUsd ?? 0) >= 0
                    ? 'bg-gradient-to-br from-emerald-500/[0.14] via-emerald-500/[0.04] to-transparent'
                    : 'bg-gradient-to-br from-rose-500/[0.14] via-rose-500/[0.04] to-transparent'
                }`}
              >
                <span className="block text-xs text-slate-600 dark:text-slate-300">
                  Melhor desempenho
                </span>
                {portfolio.bestPerformer ? (
                  <button
                    type="button"
                    onClick={() =>
                      onInspectAsset
                        ? onInspectAsset({
                            coinId: portfolio.bestPerformer!.coinId,
                            symbol: portfolio.bestPerformer!.symbol,
                            name: portfolio.bestPerformer!.name,
                          })
                        : onSelectAssetForAI(portfolio.bestPerformer!.coinId)
                    }
                    className="mt-2 space-y-1 text-left group w-full"
                    title={`Abrir gráfico ao vivo, histórico e notícias de ${portfolio.bestPerformer.name}`}
                  >
                    <div className="flex items-center gap-2 font-mono font-bold text-base text-slate-900 dark:text-white group-hover:text-sky-600 dark:group-hover:text-sky-400 transition-colors truncate">
                      <CryptoLogo
                        symbol={portfolio.bestPerformer.symbol}
                        coinId={portfolio.bestPerformer.coinId}
                        name={portfolio.bestPerformer.name}
                        size="sm"
                      />
                      {portfolio.bestPerformer.symbol}
                    </div>
                    <div
                      className={`text-xs font-mono font-semibold tabular-nums ${
                        portfolio.bestPerformer.totalPnlUsd >= 0
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }`}
                    >
                      {maskValue(
                        formatSignedCurrency(
                          portfolio.bestPerformer.totalPnlUsd,
                          currency,
                          usdBrlRate
                        )
                      )}{' '}
                      ({formatPercent(portfolio.bestPerformer.totalPnlPct)})
                    </div>
                  </button>
                ) : (
                  <span className="mt-2 block text-xs text-slate-500">—</span>
                )}
              </div>

              <div
                className={`p-5 min-w-0 border-l border-slate-200/80 dark:border-white/[0.08] transition-colors ${
                  (portfolio.worstPerformer?.totalPnlUsd ?? -1) < 0
                    ? 'bg-gradient-to-br from-rose-500/[0.15] via-rose-500/[0.05] to-transparent'
                    : 'bg-gradient-to-br from-emerald-500/[0.12] via-emerald-500/[0.04] to-transparent'
                }`}
              >
                <span className="block text-xs text-slate-600 dark:text-slate-300">
                  Pior desempenho
                </span>
                {portfolio.worstPerformer ? (
                  <button
                    type="button"
                    onClick={() =>
                      onInspectAsset
                        ? onInspectAsset({
                            coinId: portfolio.worstPerformer!.coinId,
                            symbol: portfolio.worstPerformer!.symbol,
                            name: portfolio.worstPerformer!.name,
                          })
                        : onSelectAssetForAI(portfolio.worstPerformer!.coinId)
                    }
                    className="mt-2 space-y-1 text-left group w-full"
                    title={`Abrir gráfico ao vivo, histórico e notícias de ${portfolio.worstPerformer.name}`}
                  >
                    <div className="flex items-center gap-2 font-mono font-bold text-base text-slate-900 dark:text-white group-hover:text-sky-600 dark:group-hover:text-sky-400 transition-colors truncate">
                      <CryptoLogo
                        symbol={portfolio.worstPerformer.symbol}
                        coinId={portfolio.worstPerformer.coinId}
                        name={portfolio.worstPerformer.name}
                        size="sm"
                      />
                      {portfolio.worstPerformer.symbol}
                    </div>
                    <div
                      className={`text-xs font-mono font-semibold tabular-nums ${
                        portfolio.worstPerformer.totalPnlUsd >= 0
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }`}
                    >
                      {maskValue(
                        formatSignedCurrency(
                          portfolio.worstPerformer.totalPnlUsd,
                          currency,
                          usdBrlRate
                        )
                      )}{' '}
                      ({formatPercent(portfolio.worstPerformer.totalPnlPct)})
                    </div>
                  </button>
                ) : (
                  <span className="mt-2 block text-xs text-slate-500">—</span>
                )}
              </div>
            </div>
          </section>

          {/* SECTION 1: ATIVOS NA CARTEIRA */}
          <section className="rounded-xl border rd-card-ambient shadow-xs dark:shadow-none overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-white/[0.07] flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Seus Ativos na Carteira ({portfolio.holdings.length})
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Posição consolidada por criptomoeda. Clique em qualquer ativo para abrir o gráfico ao vivo, histórico e notícias do dia.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {onOpenHistoryPage && (
                  <button
                    type="button"
                    onClick={() => onOpenHistoryPage('ALL')}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/[0.06] text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
                  >
                    <History className="w-3.5 h-3.5 text-sky-600 dark:text-cyan-400" />
                    Ver histórico ({portfolio.transactions.length})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenAddTransaction()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-gradient-to-r from-sky-500 via-cyan-500 to-teal-500 hover:from-sky-400 hover:via-cyan-400 hover:to-teal-400 text-white transition-all whitespace-nowrap shadow-md shadow-cyan-500/20"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Registrar compra / ativo
                </button>
              </div>
            </div>

              {/* Mobile stacked cards (< sm) */}
              <div className="sm:hidden divide-y divide-slate-200 dark:divide-white/[0.06]">
                {portfolio.holdings.map((h) => {
                  const snap = snapshots[h.coinId];
                  const analysis = analyses[h.coinId];
                  const coinTxs = portfolio.transactions.filter((t) => t.coinId === h.coinId);
                  const latestTx = coinTxs[0];
                  return (
                    <div key={h.coinId} className="p-4 space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            onInspectAsset
                              ? onInspectAsset({ coinId: h.coinId, symbol: h.symbol, name: h.name })
                              : onSelectAssetForAI(h.coinId)
                          }
                          className="flex items-center gap-2.5 text-left min-w-0 group"
                        >
                          <CryptoLogo
                            symbol={h.symbol}
                            coinId={h.coinId}
                            name={h.name}
                            size="sm"
                          />
                          <div className="min-w-0">
                            <div className="font-semibold text-sm text-slate-900 dark:text-slate-100 group-hover:text-sky-600 dark:group-hover:text-sky-400 transition-colors truncate">
                              {h.name}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                              {h.symbol} · {formatPrice(h.currentPriceUsd, currency, usdBrlRate)}
                            </div>
                          </div>
                        </button>
                        <div className="text-right font-mono tabular-nums shrink-0">
                          <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                            {maskValue(formatCurrencyValue(h.currentValueUsd, currency, usdBrlRate))}
                          </div>
                          <div
                            className={`text-[11px] font-semibold ${
                              h.totalPnlUsd >= 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-rose-700 dark:text-rose-400'
                            }`}
                          >
                            {maskValue(formatSignedCurrency(h.totalPnlUsd, currency, usdBrlRate))} ({formatPercent(h.totalPnlPct)})
                          </div>
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-2 text-[11px] font-mono tabular-nums rounded-lg bg-slate-50 dark:bg-[#0B0F17] border border-slate-200/80 dark:border-white/[0.06] px-3 py-2">
                        <div>
                          <span className="block text-[10px] text-slate-500 dark:text-slate-400">Saldo</span>
                          <span className="text-slate-900 dark:text-slate-200">
                            {hideBalances
                              ? '••••'
                              : h.quantity.toLocaleString('pt-BR', { maximumFractionDigits: 4 })}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[10px] text-slate-500 dark:text-slate-400">Preço Médio</span>
                          <span className="text-slate-900 dark:text-slate-200">
                            {h.avgBuyPriceUsd > 0
                              ? formatPrice(h.avgBuyPriceUsd, currency, usdBrlRate)
                              : 'Ganho'}
                          </span>
                        </div>
                        <div className="text-right">
                          <span className="block text-[10px] text-slate-500 dark:text-slate-400">24h / 7d</span>
                          <span
                            className={
                              (snap?.change24hPct ?? 0) >= 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-rose-700 dark:text-rose-400'
                            }
                          >
                            {snap ? formatPercent(snap.change24hPct) : '—'}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            onInspectAsset
                              ? onInspectAsset({ coinId: h.coinId, symbol: h.symbol, name: h.name })
                              : onSelectAssetForAI(h.coinId)
                          }
                          title="Abrir gráfico ao vivo, histórico e notícias do dia"
                        >
                          <SignalBadge
                            action={analysis?.action}
                            rsi14={snap?.indicators.rsi14}
                            change7dPct={snap?.change7dPct}
                            headline={analysis?.headline}
                            compact
                          />
                        </button>

                        <div className="inline-flex flex-wrap items-center gap-1.5">
                          {latestTx && (
                            <button
                              type="button"
                              onClick={() => onEditTransaction(latestTx)}
                              title={`Editar último lançamento de ${h.symbol}`}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-md border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 text-sky-700 dark:text-sky-300"
                            >
                              <Pencil className="w-3 h-3" />
                              Editar
                            </button>
                          )}
                          {coinTxs.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                if (onOpenHistoryPage) {
                                  onOpenHistoryPage(h.coinId);
                                } else {
                                  setTxCoinFilter(h.coinId);
                                }
                              }}
                              title={`Ver histórico de ${h.symbol} (${coinTxs.length})`}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded-md border border-slate-300 dark:border-white/10 text-slate-700 dark:text-slate-300"
                            >
                              <History className="w-3 h-3" />
                              {coinTxs.length}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onOpenCreateTrigger(h.coinId)}
                            title={`Criar gatilho 24h em ${h.symbol}`}
                            className="p-1.5 rounded-md border border-emerald-300 dark:border-emerald-500/25 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                          >
                            <BellRing className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenAddTransaction(h.coinId)}
                            title={`Nova transação em ${h.symbol}`}
                            className="p-1.5 rounded-md border border-slate-300 dark:border-white/10 text-slate-700 dark:text-slate-200"
                          >
                            <Plus className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void onDeleteCoinHistory(h.coinId)}
                            aria-label={`Excluir histórico de ${h.symbol}`}
                            className="p-1.5 rounded-md border border-slate-300 dark:border-white/10 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Tablet & desktop table (>= sm) */}
              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-white/[0.06] text-[11px] font-medium text-slate-600 dark:text-slate-400">
                      <th className="py-3 px-4 lg:px-5">Nome</th>
                      <th className="py-3 px-3 text-right">Preço</th>
                      <th className="py-3 px-3 text-right hidden md:table-cell">1h%</th>
                      <th className="py-3 px-3 text-right">24h%</th>
                      <th className="py-3 px-3 text-right hidden lg:table-cell">7d%</th>
                      <th className="py-3 px-3 text-right">Saldo (Holdings)</th>
                      <th className="py-3 px-3 text-right hidden md:table-cell">Preço Médio</th>
                      <th className="py-3 px-3 text-right">Lucro / Prejuízo</th>
                      <th className="py-3 px-3">Sinal IA</th>
                      <th className="py-3 px-4 lg:px-5 text-right">Ações</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/80 dark:divide-white/[0.05] text-xs">
                    {portfolio.holdings.map((h) => {
                      const snap = snapshots[h.coinId];
                      const analysis = analyses[h.coinId];
                      const coinTxs = portfolio.transactions.filter((t) => t.coinId === h.coinId);
                      const latestTx = coinTxs[0];
                      return (
                        <tr
                          key={h.coinId}
                          className="hover:bg-slate-50 dark:hover:bg-white/[0.025] transition-colors"
                        >
                          <td className="py-3.5 px-4 lg:px-5">
                            <button
                              type="button"
                              onClick={() =>
                                onInspectAsset
                                  ? onInspectAsset({ coinId: h.coinId, symbol: h.symbol, name: h.name })
                                  : onSelectAssetForAI(h.coinId)
                              }
                              title={`Clique para abrir gráfico ao vivo, história completa e notícias de ${h.name}`}
                              className="text-left group"
                            >
                              <div className="flex items-center gap-2.5">
                                <CryptoLogo
                                  symbol={h.symbol}
                                  coinId={h.coinId}
                                  name={h.name}
                                  size="sm"
                                />
                                <span className="font-semibold text-slate-900 dark:text-slate-100 group-hover:text-sky-700 dark:group-hover:text-sky-400 underline-offset-2 group-hover:underline transition-colors">
                                  {h.name}
                                </span>
                                <span className="font-mono text-slate-500 dark:text-slate-400">
                                  {h.symbol}
                                </span>
                              </div>
                            </button>
                          </td>

                          <td className="py-3.5 px-3 text-right font-mono text-slate-900 dark:text-slate-100 tabular-nums whitespace-nowrap">
                            {formatPrice(h.currentPriceUsd, currency, usdBrlRate)}
                          </td>

                          <td
                            className={`py-3.5 px-3 text-right font-mono tabular-nums hidden md:table-cell whitespace-nowrap ${
                              (snap?.change1hPct ?? 0) >= 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-rose-700 dark:text-rose-400'
                            }`}
                          >
                            {snap?.change1hPct !== undefined
                              ? formatPercent(snap.change1hPct)
                              : '—'}
                          </td>

                          <td
                            className={`py-3.5 px-3 text-right font-mono tabular-nums whitespace-nowrap ${
                              (snap?.change24hPct ?? 0) >= 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-rose-700 dark:text-rose-400'
                            }`}
                          >
                            {snap ? formatPercent(snap.change24hPct) : '—'}
                          </td>

                          <td
                            className={`py-3.5 px-3 text-right font-mono tabular-nums hidden lg:table-cell whitespace-nowrap ${
                              (snap?.change7dPct ?? 0) >= 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-rose-700 dark:text-rose-400'
                            }`}
                          >
                            {snap ? formatPercent(snap.change7dPct) : '—'}
                          </td>

                          <td className="py-3.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            <div className="font-semibold text-slate-900 dark:text-slate-100">
                              {maskValue(
                                formatCurrencyValue(h.currentValueUsd, currency, usdBrlRate)
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {hideBalances
                                ? '••••'
                                : `${h.quantity.toLocaleString('pt-BR', {
                                    maximumFractionDigits: 6,
                                  })} ${h.symbol}`}
                            </div>
                          </td>

                          <td className="py-3.5 px-3 text-right font-mono text-slate-700 dark:text-slate-300 tabular-nums hidden md:table-cell whitespace-nowrap">
                            {h.avgBuyPriceUsd > 0
                              ? formatPrice(h.avgBuyPriceUsd, currency, usdBrlRate)
                              : 'Ganho (R$ 0)'}
                          </td>

                          <td className="py-3.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            <div
                              className={`font-semibold ${
                                h.totalPnlUsd >= 0
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-rose-700 dark:text-rose-400'
                              }`}
                            >
                              {maskValue(
                                formatSignedCurrency(
                                  h.totalPnlUsd,
                                  currency,
                                  usdBrlRate
                                )
                              )}
                            </div>
                            <div
                              className={`text-[11px] ${
                                h.totalPnlPct >= 0
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-rose-700 dark:text-rose-400'
                              }`}
                            >
                              {formatPercent(h.totalPnlPct)}
                            </div>
                          </td>

                          <td className="py-3.5 px-3">
                            <button
                              type="button"
                              onClick={() =>
                                onInspectAsset
                                  ? onInspectAsset({ coinId: h.coinId, symbol: h.symbol, name: h.name })
                                  : onSelectAssetForAI(h.coinId)
                              }
                              title={analysis?.portfolioAdvice || 'Ver gráfico ao vivo e notícias pela IA'}
                            >
                              <SignalBadge
                                action={analysis?.action}
                                rsi14={snap?.indicators.rsi14}
                                change7dPct={snap?.change7dPct}
                                headline={analysis?.headline}
                                compact
                              />
                            </button>
                          </td>

                          <td className="py-3.5 px-4 lg:px-5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {latestTx && (
                                <button
                                  type="button"
                                  onClick={() => onEditTransaction(latestTx)}
                                  title={`Editar lançamento de ${h.symbol}`}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-md border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 hover:bg-sky-100 dark:hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 transition-colors"
                                >
                                  <Pencil className="w-3 h-3" />
                                  Editar
                                </button>
                              )}
                              {coinTxs.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (onOpenHistoryPage) {
                                      onOpenHistoryPage(h.coinId);
                                    } else {
                                      setTxCoinFilter(h.coinId);
                                    }
                                  }}
                                  title={`Filtrar histórico de ${h.symbol} (${coinTxs.length} lançamento(s))`}
                                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded-md border border-slate-300 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 transition-colors"
                                >
                                  <History className="w-3 h-3" />
                                  Histórico ({coinTxs.length})
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => onOpenCreateTrigger(h.coinId)}
                                title={`Criar gatilho 24h em ${h.symbol}`}
                                className="p-1.5 rounded-md border border-emerald-300 dark:border-emerald-500/25 bg-emerald-50 dark:bg-emerald-500/10 hover:bg-emerald-100 dark:hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 transition-colors"
                              >
                                <BellRing className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => onOpenAddTransaction(h.coinId)}
                                title={`Nova transação em ${h.symbol}`}
                                className="p-1.5 rounded-md border border-slate-300 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-colors"
                              >
                                <Plus className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  onInspectAsset
                                    ? onInspectAsset({ coinId: h.coinId, symbol: h.symbol, name: h.name })
                                    : onSelectAssetForAI(h.coinId)
                                }
                                className="px-2.5 py-1 text-[11px] font-medium rounded-md border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 hover:bg-sky-100 dark:hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 transition-colors"
                              >
                                Ao Vivo & IA
                              </button>
                              <button
                                type="button"
                                onClick={() => void onDeleteCoinHistory(h.coinId)}
                                title={`Excluir ${h.symbol} e todo o histórico da carteira`}
                                aria-label={`Excluir histórico de ${h.symbol}`}
                                className="p-1.5 rounded-md border border-slate-300 dark:border-white/10 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:border-rose-300 dark:hover:border-rose-500/30 transition-colors"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
          </section>
        </>
      )}
        </>
      )}

      {/* STANDALONE HISTORY PAGE (activeTab === 'historico') */}
      {viewMode === 'history' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100">
                Histórico de Criptos na Carteira
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {portfolio.transactions.length} lançamento(s) registrado(s) em compras, vendas e ganhos
              </p>
            </div>
            {hasAnyHistory && (
              <button
                type="button"
                onClick={handleExportCsv}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border rd-card-ambient hover:bg-slate-100 dark:hover:bg-white/[0.06] text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                Exportar CSV
              </button>
            )}
          </div>

          <section
            ref={historySectionRef}
            className="rounded-xl border rd-card-ambient shadow-xs dark:shadow-none overflow-hidden"
          >
              <div className="px-5 py-4 border-b border-slate-200 dark:border-white/[0.07] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 inline-flex items-center gap-2">
                      <History className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                      Histórico de Criptos na Carteira ({portfolio.transactions.length})
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Registro de todas as compras, vendas e ganhos enviados para a carteira. Clique em{' '}
                      <span className="font-semibold text-sky-700 dark:text-sky-400">Editar</span> para alterar quantidade, preço, data, tipo ou nota de qualquer ativo.
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        onOpenAddTransaction(txCoinFilter !== 'ALL' ? txCoinFilter : undefined)
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 hover:bg-sky-100 dark:hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 transition-colors whitespace-nowrap"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Novo lançamento
                    </button>
                    {portfolio.transactions.length > 0 && (
                      <button
                        type="button"
                        onClick={() => void onClearTransactions()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-rose-300 dark:border-rose-500/25 bg-rose-50 dark:bg-rose-500/10 hover:bg-rose-100 dark:hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 transition-colors whitespace-nowrap"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Limpar histórico
                      </button>
                    )}
                  </div>
                </div>

                {/* Filter by crypto pills */}
                {portfolio.transactions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <button
                      type="button"
                      onClick={() => setTxCoinFilter('ALL')}
                      className={`px-2.5 py-1 text-[11px] font-medium rounded-md border transition-colors ${
                        txCoinFilter === 'ALL'
                          ? 'border-sky-500 bg-sky-600 text-white'
                          : 'border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-[#0B0F17] text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      Todas ({portfolio.transactions.length})
                    </button>
                    {Array.from(
                      new Map<string, { coinId: string; symbol: string; name: string; count: number }>(
                        portfolio.transactions.map((tx) => [
                          tx.coinId,
                          {
                            coinId: tx.coinId,
                            symbol: tx.symbol,
                            name: tx.name,
                            count: portfolio.transactions.filter((item) => item.coinId === tx.coinId)
                              .length,
                          },
                        ])
                      ).values()
                    ).map((c) => (
                      <button
                        key={c.coinId}
                        type="button"
                        onClick={() => setTxCoinFilter(c.coinId)}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono font-medium rounded-md border transition-colors ${
                          txCoinFilter === c.coinId
                            ? 'border-sky-500 bg-sky-600 text-white'
                            : 'border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-[#0B0F17] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/[0.04]'
                        }`}
                      >
                        <CryptoLogo symbol={c.symbol} coinId={c.coinId} name={c.name} size="xs" />
                        <span>{c.symbol}</span>
                        <span className="opacity-75">({c.count})</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {(() => {
                const filteredTxs =
                  txCoinFilter === 'ALL'
                    ? portfolio.transactions
                    : portfolio.transactions.filter((tx) => tx.coinId === txCoinFilter);

                if (filteredTxs.length === 0) {
                  return (
                    <div className="p-8 text-center space-y-2">
                      <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        Nenhum lançamento encontrado neste filtro.
                      </p>
                      {txCoinFilter !== 'ALL' && (
                        <button
                          type="button"
                          onClick={() => setTxCoinFilter('ALL')}
                          className="text-xs font-semibold text-sky-600 dark:text-sky-400 hover:underline"
                        >
                          Ver todas as criptos ({portfolio.transactions.length})
                        </button>
                      )}
                    </div>
                  );
                }

                return (
                  <>
                    {/* Mobile stacked transactions (< sm) */}
                    <div className="sm:hidden divide-y divide-slate-200 dark:divide-white/[0.06]">
                      {filteredTxs.map((tx) => {
                        const totalUsd =
                          tx.type === 'ganho'
                            ? 0
                            : tx.quantity * tx.pricePerCoinUsd + tx.feeUsd;
                        return (
                          <div key={tx.id} className="p-4 space-y-2.5 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  onInspectAsset
                                    ? onInspectAsset({
                                        coinId: tx.coinId,
                                        symbol: tx.symbol,
                                        name: tx.name,
                                      })
                                    : onSelectAssetForAI(tx.coinId)
                                }
                                title={`Abrir gráfico ao vivo e dossiê de ${tx.name}`}
                                className="flex items-center gap-2 min-w-0 text-left group"
                              >
                                <CryptoLogo
                                  symbol={tx.symbol}
                                  coinId={tx.coinId}
                                  name={tx.name}
                                  size="xs"
                                />
                                <span
                                  className={`font-mono font-semibold uppercase text-[11px] ${
                                    tx.type === 'compra'
                                      ? 'text-emerald-700 dark:text-emerald-400'
                                      : tx.type === 'venda'
                                      ? 'text-rose-700 dark:text-rose-400'
                                      : 'text-sky-700 dark:text-sky-400'
                                  }`}
                                >
                                  {tx.type}
                                </span>
                                <span className="font-mono font-bold text-slate-900 dark:text-slate-100 group-hover:text-sky-600 dark:group-hover:text-sky-400 transition-colors">
                                  {tx.symbol}
                                </span>
                                <span className="text-slate-500 dark:text-slate-400 truncate group-hover:text-slate-700 dark:group-hover:text-slate-200 transition-colors">
                                  {tx.name}
                                </span>
                              </button>
                              <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
                                {new Date(tx.timestamp).toLocaleString('pt-BR', {
                                  day: '2-digit',
                                  month: '2-digit',
                                  year: '2-digit',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </span>
                            </div>

                            <div className="grid grid-cols-3 gap-2 font-mono tabular-nums text-[11px] rounded-lg bg-slate-50 dark:bg-[#0B0F17] border border-slate-200/80 dark:border-white/[0.06] px-3 py-2">
                              <div>
                                <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                                  Quantidade
                                </span>
                                <span className="text-slate-900 dark:text-slate-100 font-semibold">
                                  {hideBalances
                                    ? '••••'
                                    : tx.quantity.toLocaleString('pt-BR', {
                                        maximumFractionDigits: 6,
                                      })}
                                </span>
                              </div>
                              <div>
                                <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                                  Preço Unit.
                                </span>
                                <span className="text-slate-800 dark:text-slate-200">
                                  {tx.type === 'ganho'
                                    ? 'Ganho'
                                    : formatPrice(tx.pricePerCoinUsd, currency, usdBrlRate)}
                                </span>
                              </div>
                              <div className="text-right">
                                <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                                  Total
                                </span>
                                <span className="font-semibold text-slate-900 dark:text-slate-100">
                                  {maskValue(formatCurrencyValue(totalUsd, currency, usdBrlRate))}
                                </span>
                              </div>
                            </div>

                            <div className="flex items-center justify-between gap-2 pt-0.5">
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                {tx.note ? `Nota: ${tx.note}` : 'Sem observação'}
                              </p>
                              <div className="inline-flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => onEditTransaction(tx)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-md border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 text-sky-700 dark:text-sky-300"
                                >
                                  <Pencil className="w-3 h-3" />
                                  Editar
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onDeleteTransaction(tx.id)}
                                  className="p-1.5 rounded-md border border-slate-300 dark:border-white/10 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400"
                                  aria-label="Excluir transação"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Tablet & desktop transactions table (>= sm) */}
                    <div className="hidden sm:block overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200 dark:border-white/[0.06] text-[11px] font-medium text-slate-600 dark:text-slate-400">
                            <th className="py-3 px-4 lg:px-5">Data / Hora</th>
                            <th className="py-3 px-3">Operação</th>
                            <th className="py-3 px-3">Cripto</th>
                            <th className="py-3 px-3 text-right">Quantidade</th>
                            <th className="py-3 px-3 text-right">Preço Unitário</th>
                            <th className="py-3 px-3 text-right">Total</th>
                            <th className="py-3 px-3 hidden md:table-cell">Nota</th>
                            <th className="py-3 px-4 lg:px-5 text-right">Ações</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200/80 dark:divide-white/[0.05] text-xs">
                          {filteredTxs.map((tx) => {
                            const totalUsd =
                              tx.type === 'ganho'
                                ? 0
                                : tx.quantity * tx.pricePerCoinUsd + tx.feeUsd;
                            return (
                              <tr key={tx.id} className="hover:bg-slate-50 dark:hover:bg-white/[0.02]">
                                <td className="py-3 px-4 lg:px-5 font-mono text-slate-600 dark:text-slate-400 tabular-nums whitespace-nowrap">
                                  {new Date(tx.timestamp).toLocaleString('pt-BR', {
                                    day: '2-digit',
                                    month: '2-digit',
                                    year: '2-digit',
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })}
                                </td>
                                <td className="py-3 px-3">
                                  <span
                                    className={`font-mono font-semibold uppercase text-[11px] ${
                                      tx.type === 'compra'
                                        ? 'text-emerald-700 dark:text-emerald-400'
                                        : tx.type === 'venda'
                                        ? 'text-rose-700 dark:text-rose-400'
                                        : 'text-sky-700 dark:text-sky-400'
                                    }`}
                                  >
                                    {tx.type}
                                  </span>
                                </td>
                                <td className="py-3 px-3 font-medium text-slate-900 dark:text-slate-200">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onInspectAsset
                                        ? onInspectAsset({
                                            coinId: tx.coinId,
                                            symbol: tx.symbol,
                                            name: tx.name,
                                          })
                                        : onSelectAssetForAI(tx.coinId)
                                    }
                                    title={`Abrir gráfico ao vivo e dossiê de ${tx.name}`}
                                    className="flex items-center gap-2 text-left group"
                                  >
                                    <CryptoLogo
                                      symbol={tx.symbol}
                                      coinId={tx.coinId}
                                      name={tx.name}
                                      size="xs"
                                    />
                                    <span className="font-mono font-bold group-hover:text-sky-600 dark:group-hover:text-sky-400 transition-colors">
                                      {tx.symbol}
                                    </span>
                                    <span className="text-slate-600 dark:text-slate-400 hidden lg:inline group-hover:text-slate-900 dark:group-hover:text-slate-200 transition-colors">
                                      {tx.name}
                                    </span>
                                  </button>
                                </td>
                                <td className="py-3 px-3 text-right font-mono text-slate-900 dark:text-slate-200 tabular-nums">
                                  {hideBalances
                                    ? '••••'
                                    : tx.quantity.toLocaleString('pt-BR', {
                                        maximumFractionDigits: 6,
                                      })}
                                </td>
                                <td className="py-3 px-3 text-right font-mono text-slate-700 dark:text-slate-300 tabular-nums">
                                  {tx.type === 'ganho'
                                    ? 'Ganho'
                                    : formatPrice(tx.pricePerCoinUsd, currency, usdBrlRate)}
                                </td>
                                <td className="py-3 px-3 text-right font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                                  {maskValue(formatCurrencyValue(totalUsd, currency, usdBrlRate))}
                                </td>
                                <td className="py-3 px-3 text-slate-600 dark:text-slate-400 max-w-[160px] truncate hidden md:table-cell">
                                  {tx.note || '—'}
                                </td>
                                <td className="py-3 px-4 lg:px-5 text-right whitespace-nowrap">
                                  <div className="inline-flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => onEditTransaction(tx)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-md border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 hover:bg-sky-100 dark:hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 transition-colors"
                                      title="Editar este lançamento"
                                    >
                                      <Pencil className="w-3 h-3" />
                                      Editar
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => onDeleteTransaction(tx.id)}
                                      className="p-1.5 rounded-md border border-slate-300 dark:border-white/10 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:border-rose-300 dark:hover:border-rose-500/30 transition-colors"
                                      aria-label="Excluir transação"
                                      title="Excluir transação"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                );
              })()}
            </section>
        </div>
      )}
    </div>
  );
}
