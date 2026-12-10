import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  AIAnalysisResult,
  AppSettings,
  AssetGroundingSource,
  AssetIntelligenceReport,
  MarketSnapshot,
  PortfolioHolding,
  PortfolioSummary,
  SignalAction,
  SignalAlert,
  StudyCycleSummary,
  WatchlistAsset,
} from '../src/types/crypto.ts';
import {
  computePortfolioSummary,
  evaluatePastAlerts,
  getAccuracyStats,
  getStore,
  saveStore,
} from './store.ts';
import { fetchCoinFactualProfileAndNews, getUsdBrlRate } from './marketData.ts';
import {
  formatAiAlertsWhatsAppText,
  isWhatsAppConfigured,
  sendWhatsAppMessage,
} from './whatsapp.ts';
import {
  formatAiAlertsTelegramHtml,
  isTelegramConfigured,
  sendTelegramMessage,
} from './telegram.ts';
import { applyPortfolioProtectionPolicy } from '../src/utils/verdictPolicy.ts';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY não configurada no ambiente do servidor.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function extractGeminiErrorInfo(err: any): { code: number; friendlyMessage: string } {
  let code = Number(err?.status ?? err?.code ?? 0);
  const rawMessage = String(err?.message ?? err ?? '');
  let parsedStatus = '';
  let parsedMessage = rawMessage;

  if (rawMessage.trim().startsWith('{')) {
    try {
      const json = JSON.parse(rawMessage);
      const inner = json?.error ?? json;
      if (!code && inner?.code) code = Number(inner.code);
      if (inner?.status) parsedStatus = String(inner.status);
      if (inner?.message) parsedMessage = String(inner.message);
    } catch {
      // ignore json parse error
    }
  }

  const combined = `${parsedStatus} ${parsedMessage}`.toUpperCase();
  if (code === 429 || combined.includes('RESOURCE_EXHAUSTED') || combined.includes('QUOTA')) {
    return {
      code: 429,
      friendlyMessage:
        'A cota da API Gemini foi atingida no momento (erro 429). Aguarde alguns instantes, reduza a frequência do estudo automático ou selecione uma chave com faturamento ativo em Configurações > Segredos (Settings > Secrets) para ampliar seu limite.',
    };
  }
  if (
    code === 403 ||
    code === 401 ||
    code === 400 ||
    combined.includes('PERMISSION_DENIED') ||
    combined.includes('API_KEY_INVALID')
  ) {
    return {
      code: code || 403,
      friendlyMessage:
        'Chave da API Gemini inválida ou sem permissão para este modelo. Verifique a chave configurada em Configurações > Segredos (Settings > Secrets).',
    };
  }
  if (code === 404 || combined.includes('NOT_FOUND')) {
    return {
      code: 404,
      friendlyMessage: 'Modelo de IA temporariamente indisponível nesta região.',
    };
  }

  return {
    code: code || 500,
    friendlyMessage:
      parsedMessage && !parsedMessage.trim().startsWith('{')
        ? parsedMessage.slice(0, 260)
        : 'Falha temporária de comunicação com o serviço de inteligência artificial.',
  };
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 1): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      const { code } = extractGeminiErrorInfo(err);
      // Do not retry auth, invalid model, or quota/rate-limit errors on the same model
      if (code === 400 || code === 401 || code === 403 || code === 404 || code === 429) {
        throw err;
      }
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 900 * 2 ** attempt));
      }
    }
  }
  throw lastError;
}

export async function dispatchWebhookNotification(
  webhookUrl: string,
  alerts: SignalAlert[]
): Promise<boolean> {
  if (!webhookUrl || alerts.length === 0) return false;
  try {
    const lines = alerts.map(
      (a) =>
        `• **${a.symbol} (${a.name})**: **${a.action}** (Confiança ${a.confidence}%) @ US$ ${a.priceAtSignalUsd.toLocaleString('en-US', { maximumFractionDigits: 6 })} — ${a.headline}`
    );
    const content = `**RD Crypto — Novas Sugestões Automáticas**\n${lines.join('\n')}`;

    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content,
        text: content,
        source: 'RD Crypto',
        alerts,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface StatelessStudyContext {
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
}

export async function runAutonomousStudyCycle(
  assetsToStudy: WatchlistAsset[],
  snapshots: Record<string, MarketSnapshot>,
  trigger: 'automatico' | 'manual' | 'novo_ativo' = 'automatico',
  onProgress?: (event: { type: string; message: string }) => void,
  statelessContext?: StatelessStudyContext
): Promise<{
  cycle: StudyCycleSummary;
  newAlerts: SignalAlert[];
  analyses: Record<string, AIAnalysisResult>;
  returnedAnalysesList: AIAnalysisResult[];
}> {
  const store = getStore();
  const startedAt = new Date().toISOString();
  const cycleId = `cycle_${Date.now()}`;

  // 1. Self-evaluation: measure how previous signals performed before studying again
  if (!statelessContext) {
    evaluatePastAlerts(snapshots);
  }
  const accuracyStats = statelessContext ? statelessContext.accuracyStats : getAccuracyStats();
  const portfolioSummary = statelessContext
    ? statelessContext.portfolioSummary
    : computePortfolioSummary(snapshots);
  const activeAnalyses = statelessContext ? statelessContext.previousAnalyses : store.analyses;
  const activeAlerts = statelessContext ? statelessContext.recentAlerts : store.alerts;
  const activeSettings = statelessContext ? statelessContext.settings : store.settings;

  const holdingsByCoin = new Map<string, PortfolioHolding>(
    portfolioSummary.holdings.map((h) => [h.coinId, h])
  );

  onProgress?.({
    type: 'study_progress',
    message: `Avaliando histórico de acertos, sua carteira e indicadores de ${assetsToStudy.length} criptoativos...`,
  });

  const ai = getGeminiClient();

  // Process in batches of up to 8 assets per Gemini call for speed and cross-market context
  const batchSize = 8;
  const allReturnedAnalyses: AIAnalysisResult[] = [];
  let overallMarketSummary = '';

  for (let i = 0; i < assetsToStudy.length; i += batchSize) {
    const batch = assetsToStudy.slice(i, i + batchSize);
    const contextPayload = batch
      .map((asset) => {
        const snap = snapshots[asset.id];
        if (!snap || snap.priceUsd <= 0) return null;

        const prevAnalysis = activeAnalyses[asset.id];
        const holding = holdingsByCoin.get(asset.id);
        const recentAlerts = activeAlerts
          .filter((a) => a.coinId === asset.id)
          .slice(0, 3)
          .map((a) => ({
            action: a.action,
            priceAtSignalUsd: a.priceAtSignalUsd,
            outcome: a.outcome,
            returnPct: a.evaluatedReturnPct ?? null,
            date: a.createdAt,
          }));

        return {
          coinId: asset.id,
          symbol: asset.symbol,
          name: asset.name,
          priceUsd: snap.priceUsd,
          change1hPct: snap.change1hPct ?? 0,
          change24hPct: snap.change24hPct,
          change7dPct: snap.change7dPct,
          high24hUsd: snap.high24hUsd,
          low24hUsd: snap.low24hUsd,
          volume24hUsd: Math.round(snap.volume24hUsd),
          userPortfolioPosition: holding && holding.quantity > 0
            ? {
                quantityHeld: holding.quantity,
                avgBuyPriceUsd: Number(holding.avgBuyPriceUsd.toFixed(6)),
                costBasisUsd: Number(holding.costBasisUsd.toFixed(2)),
                currentValueUsd: Number(holding.currentValueUsd.toFixed(2)),
                unrealizedPnlUsd: Number(holding.unrealizedPnlUsd.toFixed(2)),
                unrealizedPnlPct: holding.unrealizedPnlPct,
                allocationPct: holding.allocationPct,
                realizedPnlUsd: Number(holding.realizedPnlUsd.toFixed(2)),
              }
            : null,
          indicators: {
            rsi14: snap.indicators.rsi14,
            ema9: snap.indicators.ema9,
            ema21: snap.indicators.ema21,
            ema50: snap.indicators.ema50,
            emaTrend: snap.indicators.emaTrend,
            macdLine: Number(snap.indicators.macdLine.toFixed(6)),
            macdSignal: Number(snap.indicators.macdSignal.toFixed(6)),
            macdHistogram: Number(snap.indicators.macdHistogram.toFixed(6)),
            macdTrend: snap.indicators.macdTrend,
            bollingerUpper: snap.indicators.bollingerUpper,
            bollingerMiddle: snap.indicators.bollingerMiddle,
            bollingerLower: snap.indicators.bollingerLower,
            bollingerPercentB: snap.indicators.bollingerPercentB,
            volatilityPct: snap.indicators.volatilityPct,
            supportLevel: snap.indicators.supportLevel,
            resistanceLevel: snap.indicators.resistanceLevel,
            volumeMomentumPct: snap.indicators.volumeMomentumPct,
          },
          previousPrediction: prevAnalysis
            ? {
                action: prevAnalysis.action,
                confidence: prevAnalysis.confidence,
                priceAtAnalysisUsd: prevAnalysis.priceAtAnalysisUsd,
                priceDeltaSinceLastStudyPct: Number(
                  (
                    ((snap.priceUsd - prevAnalysis.priceAtAnalysisUsd) /
                      prevAnalysis.priceAtAnalysisUsd) *
                    100
                  ).toFixed(2)
                ),
                analyzedAt: prevAnalysis.analyzedAt,
              }
            : null,
          recentTrackRecord: recentAlerts,
        };
      })
      .filter(Boolean);

    if (contextPayload.length === 0) continue;

    const portfolioOverviewText =
      portfolioSummary.holdings.length > 0
        ? `Carteira real do usuário ("${portfolioSummary.name}"):
- Valor total atual: US$ ${portfolioSummary.totalValueUsd.toFixed(2)} (Custo base: US$ ${portfolioSummary.totalCostBasisUsd.toFixed(2)})
- Lucro/Prejuízo acumulado: US$ ${portfolioSummary.allTimeProfitUsd.toFixed(2)} (${portfolioSummary.allTimeProfitPct.toFixed(2)}%)
- Ativos em posse: ${portfolioSummary.holdings
            .filter((h) => h.quantity > 0)
            .map(
              (h) =>
                `${h.symbol} (${h.quantity} un., PM US$ ${h.avgBuyPriceUsd.toFixed(4)}, P&L ${h.unrealizedPnlPct.toFixed(1)}%, peso ${h.allocationPct.toFixed(1)}%)`
            )
            .join('; ')}`
        : 'Carteira do usuário ainda sem transações registradas.';

    const prompt = `
Você é um analista quantitativo autônomo de criptomoedas com capacidade de autoaprendizado contínuo e leitura direta da carteira do usuário.
Analise os dados reais de mercado, indicadores técnicos e a posição real do usuário em carteira (se houver) para decidir para cada criptoativo se é hora de COMPRAR, VENDER ou ESPERAR.

Contexto de autoavaliação global da IA até agora:
- Sinais avaliados: ${accuracyStats.totalEvaluated} (Acertos: ${accuracyStats.hits}, Erros: ${accuracyStats.misses}, Neutros: ${accuracyStats.neutrals})
- Taxa de acerto histórica: ${accuracyStats.accuracyPct !== null ? `${accuracyStats.accuracyPct}%` : 'Ciclo inicial'}

${portfolioOverviewText}

Regras analíticas rigorosas de PROTEÇÃO AO PATRIMÔNIO (HODL e Carteira):
1. NUNCA recomende "VENDER" durante quedas fortes, mercado sangrando, variação de 7 dias fortemente negativa ou quando o RSI indicar sobrevenda/pânico — isso faria o usuário vender no prejuízo!
2. Em cenários de queda generalizada (change7dPct negativa ou queda forte 24h):
   - Se o RSI(14) estiver abaixo de 40/45, recomende "COMPRAR" explicando no headline e no portfolioAdvice que é oportunidade de "COMPRAR (Preço Médio)" / "ACUMULAR" para baratear o preço médio.
   - Se o mercado estiver apenas consolidando ou sem direção clara (RSI entre 45 e 70), recomende "ESPERAR" explicando no headline "ESPERAR / MANTER (HODL)".
3. O veredito "VENDER" (ou Venda Parcial para realizar lucros) SÓ deve ser acionado estritamente quando o ativo estiver em forte tendência de alta prolongada (change7dPct positiva e EMA em alta) COM RSI(14) acima de 70 (sobrecomprado), garantindo realização de lucro (nunca venda no prejuízo se userPortfolioPosition tiver unrealizedPnlPct <= 0).
4. Baseie cada decisão na confluência técnica real dos números fornecidos (RSI 14, cruzamento EMA 9/21/50, MACD, Bandas de Bollinger %B, suporte/resistência e variação 1h/24h/7d).
5. Integração com a Carteira ("userPortfolioPosition"):
   - Considere o Preço Médio (avgBuyPriceUsd), Lucro/Prejuízo atual (unrealizedPnlPct) e peso na carteira (allocationPct).
   - Preencha "portfolioAdvice" com recomendação prática em PT-BR (HODL, Preço Médio ou Venda Parcial apenas com lucro e RSI > 70).
6. Em "selfLearningNote", compare o sinal anterior com o movimento real desde o último estudo.
7. Escreva tudo em Português do Brasil (PT-BR) claro e objetivo e garanta entryZoneLowUsd <= entryZoneHighUsd.

Dados de mercado e posição na carteira:
${JSON.stringify(contextPayload, null, 2)}
`;

    const buildStudySchema = () => ({
      type: Type.OBJECT,
      properties: {
        marketSummary: {
          type: Type.STRING,
          description: 'Resumo macro curto do mercado cripto e da carteira neste ciclo em PT-BR (máx 2 frases).',
        },
        assets: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              coinId: { type: Type.STRING },
              symbol: { type: Type.STRING },
              action: {
                type: Type.STRING,
                description: 'Exatamente COMPRAR, VENDER ou ESPERAR',
              },
              confidence: {
                type: Type.INTEGER,
                description: 'Confiança de 0 a 100',
              },
              horizon: {
                type: Type.STRING,
                description: 'curto_prazo, medio_prazo ou swing',
              },
              entryZoneLowUsd: { type: Type.NUMBER },
              entryZoneHighUsd: { type: Type.NUMBER },
              targetPriceUsd: { type: Type.NUMBER },
              stopLossUsd: { type: Type.NUMBER },
              riskLevel: {
                type: Type.STRING,
                description: 'baixo, moderado ou elevado',
              },
              headline: {
                type: Type.STRING,
                description: 'Título curto da recomendação (até 75 caracteres)',
              },
              thesis: {
                type: Type.STRING,
                description: 'Explicação clara da tese técnica e recomendação em 2-3 frases.',
              },
              portfolioAdvice: {
                type: Type.STRING,
                description: 'Recomendação específica considerando a posição atual do usuário na carteira (preço médio, lucro/prejuízo e momento de vender ou segurar).',
              },
              technicalFactors: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '3 pontos objetivos dos indicadores que embasam a decisão.',
              },
              riskFactors: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '2 riscos ou condições que invalidam o cenário.',
              },
              selfLearningNote: {
                type: Type.STRING,
                description: 'Reflexão de autoaprendizado comparando o sinal anterior.',
              },
            },
            required: [
              'coinId',
              'symbol',
              'action',
              'confidence',
              'horizon',
              'entryZoneLowUsd',
              'entryZoneHighUsd',
              'targetPriceUsd',
              'stopLossUsd',
              'riskLevel',
              'headline',
              'thesis',
              'portfolioAdvice',
              'technicalFactors',
              'riskFactors',
              'selfLearningNote',
            ],
          },
        },
      },
      required: ['marketSummary', 'assets'],
    });

    let response;
    try {
      response = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: prompt,
          config: {
            systemInstruction:
              'Você é o motor analítico autônomo do RD Crypto. Responda exclusivamente em JSON válido seguindo o schema, em Português (PT-BR). Nunca invente preços fora da escala do ativo analisado.',
            thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
            responseMimeType: 'application/json',
            responseSchema: buildStudySchema(),
          },
        })
      );
    } catch (primaryErr: any) {
      const info = extractGeminiErrorInfo(primaryErr);
      if (info.code === 429) {
        try {
          response = await withRetry(() =>
            ai.models.generateContent({
              model: 'gemini-3.5-flash-lite',
              contents: prompt,
              config: {
                systemInstruction:
                  'Você é o motor analítico autônomo do RD Crypto. Responda exclusivamente em JSON válido seguindo o schema, em Português (PT-BR). Nunca invente preços fora da escala do ativo analisado.',
                responseMimeType: 'application/json',
                responseSchema: buildStudySchema(),
              },
            })
          );
        } catch (fallbackErr: any) {
          const fallbackInfo = extractGeminiErrorInfo(fallbackErr);
          const wrapped: any = new Error(fallbackInfo.friendlyMessage);
          wrapped.status = fallbackInfo.code;
          throw wrapped;
        }
      } else {
        const wrapped: any = new Error(info.friendlyMessage);
        wrapped.status = info.code;
        throw wrapped;
      }
    }

    const parsed = JSON.parse((response.text ?? '{}').trim()) as {
      marketSummary?: string;
      assets?: any[];
    };

    if (parsed.marketSummary && !overallMarketSummary) {
      overallMarketSummary = parsed.marketSummary;
    }

    const nowIso = new Date().toISOString();
    for (const item of parsed.assets ?? []) {
      const snap = snapshots[item.coinId];
      if (!snap) continue;

      const rawAction: SignalAction =
        item.action === 'COMPRAR' || item.action === 'VENDER' || item.action === 'ESPERAR'
          ? item.action
          : 'ESPERAR';

      const holding = holdingsByCoin.get(item.coinId);
      const protectedVerdict = applyPortfolioProtectionPolicy({
        rawAction,
        snap,
        holding,
        headline: String(item.headline || ''),
        thesis: String(item.thesis || ''),
        portfolioAdvice: String(item.portfolioAdvice || ''),
      });
      const normalizedAction = protectedVerdict.action;

      const normalizedHorizon =
        item.horizon === 'curto_prazo' || item.horizon === 'medio_prazo' || item.horizon === 'swing'
          ? item.horizon
          : 'swing';

      const normalizedRisk =
        item.riskLevel === 'baixo' || item.riskLevel === 'moderado' || item.riskLevel === 'elevado'
          ? item.riskLevel
          : 'moderado';

      const analysis: AIAnalysisResult = {
        coinId: item.coinId,
        symbol: snap.symbol,
        action: normalizedAction,
        confidence: Math.max(15, Math.min(98, Math.round(Number(item.confidence) || 60))),
        horizon: normalizedHorizon,
        entryZoneLowUsd: Number(item.entryZoneLowUsd) || snap.priceUsd * 0.98,
        entryZoneHighUsd: Number(item.entryZoneHighUsd) || snap.priceUsd * 1.01,
        targetPriceUsd: Number(item.targetPriceUsd) || snap.priceUsd * 1.05,
        stopLossUsd: Number(item.stopLossUsd) || snap.priceUsd * 0.96,
        riskLevel: normalizedRisk,
        headline: protectedVerdict.headline || `${snap.symbol}: ${normalizedAction}`,
        thesis: protectedVerdict.thesis,
        portfolioAdvice: protectedVerdict.portfolioAdvice,
        technicalFactors: Array.isArray(item.technicalFactors)
          ? item.technicalFactors.slice(0, 4).map(String)
          : [],
        riskFactors: Array.isArray(item.riskFactors)
          ? item.riskFactors.slice(0, 3).map(String)
          : [],
        selfLearningNote: String(item.selfLearningNote || ''),
        priceAtAnalysisUsd: snap.priceUsd,
        analyzedAt: nowIso,
        cycleId,
      };

      allReturnedAnalyses.push(analysis);
    }
  }

  // 2. Compare with previous analyses & emit automatic suggestions/alerts
  const newAlerts: SignalAlert[] = [];
  let buySignals = 0;
  let sellSignals = 0;
  let holdSignals = 0;

  const nextAnalysesMap: Record<string, AIAnalysisResult> = { ...activeAnalyses };

  for (const analysis of allReturnedAnalyses) {
    if (analysis.action === 'COMPRAR') buySignals++;
    else if (analysis.action === 'VENDER') sellSignals++;
    else holdSignals++;

    const prev = activeAnalyses[analysis.coinId];
    const actionChanged = !prev || prev.action !== analysis.action;
    const isActionableHighConviction =
      (analysis.action === 'COMPRAR' || analysis.action === 'VENDER') &&
      analysis.confidence >= activeSettings.minConfidenceForAlert;

    const latestAlertForCoin = activeAlerts.find((a) => a.coinId === analysis.coinId);
    const hoursSinceLastAlert = latestAlertForCoin
      ? (Date.now() - new Date(latestAlertForCoin.createdAt).getTime()) / 3600_000
      : 999;

    const shouldEmitAlert =
      actionChanged || (isActionableHighConviction && hoursSinceLastAlert >= 1.5);

    if (shouldEmitAlert) {
      const snap = snapshots[analysis.coinId];
      const alert: SignalAlert = {
        id: `alert_${analysis.coinId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        coinId: analysis.coinId,
        symbol: analysis.symbol,
        name: snap?.name ?? analysis.symbol,
        action: analysis.action,
        previousAction: prev?.action,
        confidence: analysis.confidence,
        priceAtSignalUsd: analysis.priceAtAnalysisUsd,
        targetPriceUsd: analysis.targetPriceUsd,
        stopLossUsd: analysis.stopLossUsd,
        headline: analysis.headline,
        reason: analysis.thesis,
        createdAt: analysis.analyzedAt,
        read: false,
        outcome: 'em_aberto',
      };
      newAlerts.push(alert);
    }

    nextAnalysesMap[analysis.coinId] = analysis;
    if (!statelessContext) {
      store.analyses[analysis.coinId] = analysis;
    }
  }

  if (!statelessContext && newAlerts.length > 0) {
    store.alerts = [...newAlerts, ...store.alerts].slice(0, 120);
  }

  const cycle: StudyCycleSummary = {
    id: cycleId,
    startedAt,
    completedAt: new Date().toISOString(),
    assetsStudied: allReturnedAnalyses.length,
    buySignals,
    sellSignals,
    holdSignals,
    alertsEmitted: newAlerts.length,
    evaluatedAccuracyPct: accuracyStats.accuracyPct,
    trigger,
    marketSummary:
      overallMarketSummary ||
      `Ciclo concluído em ${allReturnedAnalyses.length} criptoativos (${buySignals} compras, ${sellSignals} vendas, ${holdSignals} aguardando).`,
  };

  if (!statelessContext) {
    store.studyHistory = [cycle, ...store.studyHistory].slice(0, 40);
    saveStore();
  }

  if (activeSettings.webhookUrl && newAlerts.length > 0) {
    void dispatchWebhookNotification(activeSettings.webhookUrl, newAlerts);
  }

  if (
    activeSettings.whatsapp?.forwardAiSignals &&
    isWhatsAppConfigured(activeSettings.whatsapp) &&
    newAlerts.length > 0
  ) {
    const actionable = newAlerts.filter(
      (a) => a.action === 'COMPRAR' || a.action === 'VENDER'
    );
    if (actionable.length > 0) {
      void getUsdBrlRate().then((rate) => {
        const text = formatAiAlertsWhatsAppText(actionable, rate);
        return sendWhatsAppMessage(activeSettings.whatsapp, text, {
          type: 'ai_signals',
          alerts: actionable,
        });
      });
    }
  }

  if (
    activeSettings.telegram?.forwardAiSignals &&
    isTelegramConfigured(activeSettings.telegram) &&
    newAlerts.length > 0
  ) {
    const actionable = newAlerts.filter(
      (a) => a.action === 'COMPRAR' || a.action === 'VENDER'
    );
    if (actionable.length > 0) {
      void getUsdBrlRate().then((rate) => {
        const html = formatAiAlertsTelegramHtml(actionable, rate);
        return sendTelegramMessage(activeSettings.telegram!, html, {
          isPreformattedHtml: true,
        });
      });
    }
  }

  return {
    cycle,
    newAlerts,
    analyses: statelessContext ? nextAnalysesMap : store.analyses,
    returnedAnalysesList: allReturnedAnalyses,
  };
}

const assetIntelligenceCache = new Map<
  string,
  { report: AssetIntelligenceReport; fetchedAt: number }
>();
const inFlightIntelligenceRequests = new Map<string, Promise<AssetIntelligenceReport>>();
const ASSET_INTEL_TTL_MS = 45 * 60_000;
const INTEL_CACHE_FILE = path.resolve(process.cwd(), '.data', 'asset-intel-cache.json');
let diskCacheLoaded = false;

function loadIntelDiskCache(): void {
  if (diskCacheLoaded) return;
  diskCacheLoaded = true;
  try {
    if (!fs.existsSync(INTEL_CACHE_FILE)) return;
    const raw = fs.readFileSync(INTEL_CACHE_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as Record<
      string,
      { report: AssetIntelligenceReport; fetchedAt: number }
    >;
    for (const [k, v] of Object.entries(parsed)) {
      if (v?.report?.aiGenerated && Date.now() - Number(v.fetchedAt || 0) < ASSET_INTEL_TTL_MS) {
        assetIntelligenceCache.set(k, v);
      }
    }
  } catch {
    // ignore corrupt cache file
  }
}

function saveIntelDiskCache(): void {
  try {
    const dir = path.dirname(INTEL_CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const obj: Record<string, { report: AssetIntelligenceReport; fetchedAt: number }> = {};
    for (const [k, v] of assetIntelligenceCache.entries()) {
      if (v.report.aiGenerated) {
        obj[k] = v;
      }
    }
    fs.writeFileSync(INTEL_CACHE_FILE, JSON.stringify(obj), 'utf-8');
  } catch {
    // ignore disk cache write errors
  }
}

function extractJsonObject(rawText: string): any | null {
  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function generateAssetIntelligenceReport(params: {
  coinId: string;
  symbol: string;
  name: string;
  snapshot?: MarketSnapshot;
  holding?: PortfolioHolding | null;
  forceRefresh?: boolean;
}): Promise<AssetIntelligenceReport> {
  loadIntelDiskCache();
  const { coinId, symbol, name, snapshot, holding, forceRefresh = false } = params;
  const cacheKey = coinId.toLowerCase();

  const cached = assetIntelligenceCache.get(cacheKey);
  if (
    !forceRefresh &&
    cached &&
    cached.report.aiGenerated &&
    Date.now() - cached.fetchedAt < ASSET_INTEL_TTL_MS
  ) {
    return cached.report;
  }

  const existingInFlight = inFlightIntelligenceRequests.get(cacheKey);
  if (existingInFlight && !forceRefresh) {
    return existingInFlight;
  }

  const workPromise = (async (): Promise<AssetIntelligenceReport> => {
    const todayPtBr = new Date().toLocaleDateString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });

    // Always gather real factual profile (CoinPaprika) + live real-time news (Yahoo Finance / Livecoins / Cointelegraph)
    const factual = await fetchCoinFactualProfileAndNews({
      coinId,
      symbol,
      name,
      forceRefresh,
    });

    const liveSnapshotContext = snapshot
      ? `Preço atual ao vivo: US$ ${snapshot.priceUsd} | 24h: ${snapshot.change24hPct.toFixed(2)}% | 7d: ${snapshot.change7dPct.toFixed(2)}% | RSI(14): ${snapshot.indicators.rsi14.toFixed(1)} | Tendência EMA: ${snapshot.indicators.emaTrend} | Suporte: US$ ${snapshot.indicators.supportLevel} | Resistência: US$ ${snapshot.indicators.resistanceLevel}.`
      : 'Cotação ao vivo em consulta.';

    const holdingContext =
      holding && holding.quantity > 0
        ? `Posição do usuário na carteira: ${holding.quantity} ${symbol}, Preço Médio US$ ${holding.avgBuyPriceUsd.toFixed(4)}, Lucro/Prejuízo atual ${holding.unrealizedPnlPct.toFixed(2)}%.`
        : 'Usuário ainda consultando detalhes da carteira.';

    const factualAthText = factual.athPriceUsd
      ? `US$ ${factual.athPriceUsd.toLocaleString('en-US', { maximumFractionDigits: 4 })}${
          factual.athDate
            ? ` em ${new Date(factual.athDate).toLocaleDateString('pt-BR')}`
            : ''
        }${
          factual.percentFromAth !== null
            ? ` (${factual.percentFromAth.toFixed(1)}% abaixo da máxima)`
            : ''
        }`
      : 'Dados históricos em consulta.';

    const factualLiveFeedSummary =
      factual.news.length > 0
        ? factual.news
            .map(
              (n, i) =>
                `${i + 1}. [${n.source} - ${n.publishedAt}] ${n.title}${n.url ? ` (${n.url})` : ''}`
            )
            .join('\n')
        : 'Nenhuma manchete RSS em cache no momento.';

    const prompt = `
Pesquise os dados mais recentes de HOJE (${todayPtBr}) e o histórico completo da criptomoeda "${name}" (${symbol.toUpperCase()} / coinId: ${coinId}) desde a sua criação/lançamento até hoje (${todayPtBr}).

Contexto técnico ao vivo no RD Crypto:
${liveSnapshotContext}
${holdingContext}

Fatos verificados de mercado (CoinPaprika):
- Ano/data de lançamento: ${factual.startedAt ? `${factual.originYear} (${factual.startedAt.slice(0, 10)})` : factual.originYear}
- Consenso/Rede: ${factual.consensusAndNetwork}
- Ranking Market Cap: ${factual.rank ? `#${factual.rank}` : 'N/D'}
- Máxima Histórica (ATH) real: ${factualAthText}
- Descrição base: ${factual.description || 'N/D'}

Manchetes reais recentes coletadas agora em feeds de notícias:
${factualLiveFeedSummary}

Responda EXCLUSIVAMENTE com um objeto JSON válido (sem texto antes ou depois) em Português do Brasil (PT-BR) seguindo exatamente esta estrutura:
{
  "originYear": "Ano de criação/lançamento (ex: 2020)",
  "foundersOrOrigin": "Nome dos fundadores, organização ou origem do projeto",
  "consensusAndNetwork": "Mecanismo de consenso e arquitetura da rede (ex: Proof of History + Proof of Stake, Layer 1)",
  "corePurpose": "Resumo objetivo do propósito e caso de uso principal da criptomoeda",
  "fullHistorySummary": "Narrativa completa e detalhada desde a criação/origem, passando pelos principais ciclos de alta e queda, evoluções tecnológicas e adoção institucional até o cenário atual de hoje (${todayPtBr}). (3 a 5 frases ricas e claras)",
  "milestones": [
    { "period": "Ano ou Mês/Ano", "title": "Marco histórico curto", "description": "Explicação concisa do impacto deste marco" }
  ],
  "allTimeHighContext": "Máxima histórica (ATH) aproximada em USD, data e contexto",
  "allTimeLowContext": "Mínima histórica (ATL) ou valor inicial aproximado e contexto",
  "currentMarketStatus": "Leitura atual de preço, sentimento, liquidez e momento técnico de hoje",
  "aiOutlook": "Visão estratégica da IA considerando a tendência atual, proteção ao patrimônio (HODL) e os indicadores do ativo",
  "dailyNews": [
    {
      "title": "Manchete real recente / de hoje sobre ${name} (${symbol}) em PT-BR",
      "summary": "Resumo objetivo em 1-2 frases em PT-BR explicando o impacto no preço ou ecossistema",
      "impact": "positivo | negativo | neutro",
      "source": "Nome do veículo/fonte",
      "publishedAt": "Hoje / data recente encontrada",
      "url": "URL da notícia encontrada ou string vazia"
    }
  ]
}

Regras:
- Inclua de 4 a 6 marcos em "milestones" em ordem cronológica (do início até hoje).
- Inclua de 3 a 5 notícias REAIS e atuais sobre ${name} (${symbol}) ou mercado cripto em "dailyNews" traduzindo títulos/resumos para PT-BR quando necessário.
- Escreva tudo em Português do Brasil (PT-BR).
`;

    let response: any = null;
    let modelUsed = '';
    let lastError: unknown = null;

    const systemInstruction =
      'Você é um especialista em criptoativos e pesquisa financeira em tempo real do RD Crypto. Retorne apenas um objeto JSON válido em Português do Brasil (PT-BR).';

    if (process.env.GEMINI_API_KEY) {
      const ai = getGeminiClient();
      const attempts: Array<{
        model: string;
        useSearch: boolean;
        thinkingLevel?: ThinkingLevel;
      }> = [
        { model: 'gemini-4-hydrogen', useSearch: true, thinkingLevel: ThinkingLevel.LOW },
        { model: 'gemini-3.5-flash-lite', useSearch: true },
        { model: 'gemini-3.5-flash-lite', useSearch: false },
      ];

      for (const attempt of attempts) {
        try {
          const config: Record<string, any> = {
            systemInstruction,
          };
          if (attempt.thinkingLevel) {
            config.thinkingConfig = { thinkingLevel: attempt.thinkingLevel };
          }
          if (attempt.useSearch) {
            config.tools = [{ googleSearch: {} }];
          } else {
            config.responseMimeType = 'application/json';
          }

          response = await withRetry(
            () =>
              ai.models.generateContent({
                model: attempt.model,
                contents: prompt,
                config,
              }),
            0
          );
          modelUsed = attempt.model;
          break;
        } catch (err: any) {
          lastError = err;
          const info = extractGeminiErrorInfo(err);
          // For auth / invalid key errors (400/401/403), fail immediately without burning extra attempts
          if (info.code === 400 || info.code === 401 || info.code === 403) {
            break;
          }
        }
      }
    } else {
      lastError = new Error('GEMINI_API_KEY não configurada no ambiente do servidor.');
    }

    const normalizeImpact = (val: unknown): 'positivo' | 'negativo' | 'neutro' => {
      const s = String(val ?? '').toLowerCase();
      if (s.includes('pos')) return 'positivo';
      if (s.includes('neg')) return 'negativo';
      return 'neutro';
    };

    // If Gemini failed on all tiers (e.g. 429 quota exhausted across the key), NEVER fabricate AI text:
    // Surface the clear friendly Gemini error AND return genuine real-time CoinPaprika + live news facts.
    if (!response) {
      const errInfo = extractGeminiErrorInfo(lastError);
      const report: AssetIntelligenceReport = {
        coinId,
        symbol: symbol.toUpperCase(),
        name,
        generatedAt: new Date().toISOString(),
        aiGenerated: false,
        aiError: errInfo.friendlyMessage,
        aiErrorCode: errInfo.code,
        originYear: factual.originYear,
        foundersOrOrigin: factual.foundersOrOrigin,
        consensusAndNetwork: factual.consensusAndNetwork,
        corePurpose: factual.description || '',
        fullHistorySummary: '',
        milestones: [],
        allTimeHighContext: factualAthText,
        allTimeLowContext: factual.rank
          ? `Ranking global #${factual.rank}${
              factual.marketCapUsd
                ? ` · Market Cap US$ ${(factual.marketCapUsd / 1e9).toFixed(2)}B`
                : ''
            }`
          : 'Dados iniciais via CoinPaprika indisponíveis no momento.',
        currentMarketStatus: liveSnapshotContext,
        aiOutlook: '',
        dailyNews: factual.news,
        groundingSources: factual.sources,
      };
      return report;
    }

    const rawText = (response.text ?? '').trim();
    const parsed = extractJsonObject(rawText);

    const groundingChunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const seenUrls = new Set<string>();
    const groundingSources: AssetGroundingSource[] = [];
    for (const chunk of groundingChunks) {
      const uri = chunk?.web?.uri;
      const title = chunk?.web?.title;
      if (uri && !seenUrls.has(uri)) {
        seenUrls.add(uri);
        groundingSources.push({
          title: String(title || uri),
          url: String(uri),
        });
      }
    }
    for (const src of factual.sources) {
      if (src.url && !seenUrls.has(src.url)) {
        seenUrls.add(src.url);
        groundingSources.push(src);
      }
    }

    const aiNews = Array.isArray(parsed?.dailyNews)
      ? parsed.dailyNews.slice(0, 6).map((n: any, idx: number) => ({
          title: String(n?.title || `Atualização de mercado — ${symbol.toUpperCase()}`),
          summary: String(n?.summary || ''),
          impact: normalizeImpact(n?.impact),
          source: String(n?.source || 'Mercado Cripto'),
          publishedAt: String(n?.publishedAt || todayPtBr),
          url:
            typeof n?.url === 'string' && n.url.startsWith('http')
              ? n.url
              : factual.news[idx]?.url,
        }))
      : [];

    const report: AssetIntelligenceReport = {
      coinId,
      symbol: symbol.toUpperCase(),
      name,
      generatedAt: new Date().toISOString(),
      aiGenerated: true,
      aiModelUsed: modelUsed,
      originYear: String(parsed?.originYear || factual.originYear || '—'),
      foundersOrOrigin: String(parsed?.foundersOrOrigin || factual.foundersOrOrigin),
      consensusAndNetwork: String(parsed?.consensusAndNetwork || factual.consensusAndNetwork),
      corePurpose: String(
        parsed?.corePurpose ||
          factual.description ||
          `${name} (${symbol.toUpperCase()}) é um criptoativo negociado globalmente no mercado digital.`
      ),
      fullHistorySummary: String(
        parsed?.fullHistorySummary ||
          (rawText && !parsed
            ? rawText.slice(0, 1200)
            : `Histórico completo de ${name} até ${todayPtBr}.`)
      ),
      milestones: Array.isArray(parsed?.milestones)
        ? parsed.milestones.slice(0, 7).map((m: any) => ({
            period: String(m?.period || ''),
            title: String(m?.title || ''),
            description: String(m?.description || ''),
          }))
        : [],
      allTimeHighContext: String(parsed?.allTimeHighContext || factualAthText),
      allTimeLowContext: String(parsed?.allTimeLowContext || 'Dados iniciais em consolidação.'),
      currentMarketStatus: String(parsed?.currentMarketStatus || liveSnapshotContext),
      aiOutlook: String(
        parsed?.aiOutlook ||
          'Acompanhe suporte, resistência e RSI antes de realizar novos aportes ou vendas parciais.'
      ),
      dailyNews: aiNews.length > 0 ? aiNews : factual.news,
      groundingSources: groundingSources.slice(0, 8),
    };

    assetIntelligenceCache.set(cacheKey, { report, fetchedAt: Date.now() });
    saveIntelDiskCache();
    return report;
  })().finally(() => {
    inFlightIntelligenceRequests.delete(cacheKey);
  });

  inFlightIntelligenceRequests.set(cacheKey, workPromise);
  return workPromise;
}

