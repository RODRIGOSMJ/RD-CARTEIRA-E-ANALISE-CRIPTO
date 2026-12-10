import { GoogleGenAI, ThinkingLevel } from '@google/genai';

interface NewsItem {
  title: string;
  summary: string;
  impact: 'positivo' | 'negativo' | 'neutro';
  source: string;
  publishedAt: string;
  url?: string;
}

interface GroundingSource {
  title: string;
  url: string;
}

function decodeHtmlEntities(raw: string): string {
  return String(raw || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xml: string, defaultSource: string): NewsItem[] {
  const items: NewsItem[] = [];
  const itemMatches = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? [];
  for (const block of itemMatches.slice(0, 12)) {
    const titleRaw = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
    const linkRaw = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? '';
    const descRaw = block.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? '';
    const pubDateRaw = block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] ?? '';
    const sourceRaw = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1] ?? defaultSource;

    const title = decodeHtmlEntities(titleRaw);
    const url = decodeHtmlEntities(linkRaw);
    const summary = decodeHtmlEntities(descRaw).slice(0, 220);
    if (!title) continue;

    let publishedAt = 'Hoje';
    if (pubDateRaw) {
      const d = new Date(pubDateRaw);
      if (!Number.isNaN(d.getTime())) {
        publishedAt = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
      }
    }

    items.push({
      title,
      summary,
      impact: 'neutro',
      source: decodeHtmlEntities(sourceRaw) || defaultSource,
      publishedAt,
      url: url.startsWith('http') ? url : undefined,
    });
  }
  return items;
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

async function fetchCoinPaprikaFacts(coinId: string, symbol: string, name: string) {
  let cpId = '';
  try {
    const q = encodeURIComponent(symbol || name || coinId);
    const sRes = await fetch(
      `https://api.coinpaprika.com/v1/search?q=${q}&c=currencies&limit=8`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (sRes.ok) {
      const sJson = (await sRes.json()) as {
        currencies?: Array<{ id: string; name: string; symbol: string }>;
      };
      const upper = symbol.toUpperCase();
      const match =
        (sJson.currencies ?? []).find(
          (c) => c.symbol?.toUpperCase() === upper && c.name?.toLowerCase() === name.toLowerCase()
        ) ?? (sJson.currencies ?? []).find((c) => c.symbol?.toUpperCase() === upper);
      cpId = match?.id ?? '';
    }
  } catch {
    // ignore
  }

  let originYear = '—';
  let foundersOrOrigin = 'Comunidade / Fundação do projeto';
  let consensusAndNetwork = 'Blockchain descentralizada';
  let description = '';
  let rank: number | null = null;
  let athPriceUsd: number | null = null;
  let athDate = '';
  let percentFromAth: number | null = null;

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
        const y = new Date(c.started_at).getFullYear();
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
      if (c?.description) description = String(c.description).slice(0, 750);
      if (typeof c?.rank === 'number') rank = c.rank;
    }

    if (tickerRes.status === 'fulfilled' && tickerRes.value.ok) {
      const t = (await tickerRes.value.json()) as any;
      const usd = t?.quotes?.USD;
      if (usd) {
        if (typeof usd.ath_price === 'number') athPriceUsd = usd.ath_price;
        if (usd.ath_date) athDate = String(usd.ath_date);
        if (typeof usd.percent_from_price_ath === 'number') percentFromAth = usd.percent_from_price_ath;
      }
    }
  }

  // Live news feeds
  const news: NewsItem[] = [];
  const sources: GroundingSource[] = [];
  if (cpId) {
    sources.push({
      title: `CoinPaprika — ${name}`,
      url: `https://coinpaprika.com/coin/${cpId}/`,
    });
  }

  const [yahooRes, livecoinsRes] = await Promise.allSettled([
    fetch(
      `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(`${symbol}-USD`)}&quotesCount=1&newsCount=6`,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(4500) }
    ),
    fetch('https://livecoins.com.br/feed/', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(4500),
    }),
  ]);

  if (yahooRes.status === 'fulfilled' && yahooRes.value.ok) {
    const yJson = (await yahooRes.value.json()) as { news?: any[] };
    for (const n of (yJson?.news ?? []).slice(0, 5)) {
      if (!n?.title) continue;
      news.push({
        title: String(n.title),
        summary: `Cobertura em tempo real via ${n.publisher || 'Yahoo Finance'}.`,
        impact: 'neutro',
        source: String(n.publisher || 'Yahoo Finance'),
        publishedAt: n.providerPublishTime
          ? new Date(n.providerPublishTime * 1000).toLocaleDateString('pt-BR', {
              day: '2-digit',
              month: '2-digit',
            })
          : 'Hoje',
        url: n.link,
      });
      if (n.link) sources.push({ title: String(n.publisher || n.title).slice(0, 48), url: n.link });
    }
  }

  if (livecoinsRes.status === 'fulfilled' && livecoinsRes.value.ok) {
    const xml = await livecoinsRes.value.text();
    const lcItems = parseRssItems(xml, 'Livecoins');
    const kwName = name.toLowerCase();
    const kwSym = symbol.toLowerCase();
    const matched = lcItems.filter(
      (i) => i.title.toLowerCase().includes(kwName) || i.title.toLowerCase().includes(kwSym)
    );
    const chosen = (matched.length > 0 ? matched : lcItems).slice(0, 4);
    for (const item of chosen) {
      if (news.length >= 6) break;
      news.push(item);
      if (item.url) sources.push({ title: `Livecoins: ${item.title.slice(0, 38)}`, url: item.url });
    }
  }

  return {
    originYear,
    foundersOrOrigin,
    consensusAndNetwork,
    description,
    rank,
    athPriceUsd,
    athDate,
    percentFromAth,
    news,
    sources: sources.slice(0, 6),
  };
}

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
    const coinId = String(req.query?.coinId || body.coinId || '').trim() || 'bitcoin';
    const symbol = String(body.symbol || '').trim().toUpperCase();
    const name = String(body.name || coinId).trim();
    const snapshot = body.snapshot ?? null;
    const holding = body.holding ?? null;

    if (!symbol) {
      return res.status(400).json({ error: 'Informe o símbolo do criptoativo.' });
    }

    const todayPtBr = new Date().toLocaleDateString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });

    const factual = await fetchCoinPaprikaFacts(coinId, symbol, name);
    const factualAthText = factual.athPriceUsd
      ? `US$ ${factual.athPriceUsd.toLocaleString('en-US', { maximumFractionDigits: 4 })}${
          factual.athDate ? ` em ${new Date(factual.athDate).toLocaleDateString('pt-BR')}` : ''
        }${factual.percentFromAth !== null ? ` (${factual.percentFromAth.toFixed(1)}% da máxima)` : ''}`
      : 'Máxima histórica em consolidação.';

    const liveSnapshotContext = snapshot
      ? `Preço ao vivo: US$ ${snapshot.priceUsd} | 24h: ${Number(snapshot.change24hPct || 0).toFixed(2)}% | RSI(14): ${Number(snapshot.indicators?.rsi14 || 50).toFixed(1)}.`
      : 'Cotação ao vivo sincronizada.';

    const apiKey = process.env.GEMINI_API_KEY;
    let aiResponse: any = null;
    let modelUsed = '';
    let aiErrorMsg = '';

    if (apiKey) {
      const ai = new GoogleGenAI({ apiKey });
      const prompt = `
Pesquise os dados de HOJE (${todayPtBr}) e o histórico completo da criptomoeda "${name}" (${symbol}) desde a criação até hoje (${todayPtBr}).
Contexto ao vivo: ${liveSnapshotContext}
${holding && holding.quantity > 0 ? `Posição do usuário: ${holding.quantity} ${symbol}, PM US$ ${Number(holding.avgBuyPriceUsd || 0).toFixed(4)}.` : ''}
Fatos base: Lançamento ${factual.originYear} | Rede: ${factual.consensusAndNetwork} | ATH: ${factualAthText}
Manchetes recentes: ${factual.news.map((n) => n.title).join(' ; ') || 'Consulte web'}

Retorne EXCLUSIVAMENTE um JSON válido em PT-BR com:
{
  "originYear": "...",
  "foundersOrOrigin": "...",
  "consensusAndNetwork": "...",
  "corePurpose": "...",
  "fullHistorySummary": "...",
  "milestones": [{ "period": "...", "title": "...", "description": "..." }],
  "allTimeHighContext": "...",
  "allTimeLowContext": "...",
  "currentMarketStatus": "...",
  "aiOutlook": "...",
  "dailyNews": [{ "title": "...", "summary": "...", "impact": "positivo|negativo|neutro", "source": "...", "publishedAt": "...", "url": "..." }]
}`;

      const attempts = [
        { model: 'gemini-4-hydrogen', useSearch: true, thinkingLevel: ThinkingLevel.LOW },
        { model: 'gemini-3.5-flash-lite', useSearch: true },
        { model: 'gemini-3.5-flash-lite', useSearch: false },
      ];

      for (const att of attempts) {
        try {
          const cfg: Record<string, any> = {
            systemInstruction:
              'Você é um analista de criptomoedas do RD Crypto. Responda apenas JSON válido em PT-BR.',
          };
          if (att.thinkingLevel) cfg.thinkingConfig = { thinkingLevel: att.thinkingLevel };
          if (att.useSearch) cfg.tools = [{ googleSearch: {} }];
          else cfg.responseMimeType = 'application/json';

          aiResponse = await ai.models.generateContent({
            model: att.model,
            contents: prompt,
            config: cfg,
          });
          modelUsed = att.model;
          break;
        } catch (err: any) {
          aiErrorMsg = String(err?.message || 'Limite temporário da IA');
          if (aiErrorMsg.includes('429') || aiErrorMsg.includes('RESOURCE_EXHAUSTED')) {
            aiErrorMsg = 'Cota temporária da API Gemini atingida no momento.';
          }
        }
      }
    } else {
      aiErrorMsg = 'Chave de IA do servidor não configurada neste ambiente.';
    }

    if (!aiResponse) {
      return res.status(200).json({
        report: {
          coinId,
          symbol,
          name,
          generatedAt: new Date().toISOString(),
          aiGenerated: false,
          aiError: aiErrorMsg,
          originYear: factual.originYear,
          foundersOrOrigin: factual.foundersOrOrigin,
          consensusAndNetwork: factual.consensusAndNetwork,
          corePurpose: factual.description,
          fullHistorySummary: '',
          milestones: [],
          allTimeHighContext: factualAthText,
          allTimeLowContext: factual.rank ? `Ranking global #${factual.rank}` : 'Mercado global',
          currentMarketStatus: liveSnapshotContext,
          aiOutlook: '',
          dailyNews: factual.news,
          groundingSources: factual.sources,
        },
      });
    }

    const parsed = extractJsonObject((aiResponse.text ?? '').trim());
    return res.status(200).json({
      report: {
        coinId,
        symbol,
        name,
        generatedAt: new Date().toISOString(),
        aiGenerated: true,
        aiModelUsed: modelUsed,
        originYear: String(parsed?.originYear || factual.originYear),
        foundersOrOrigin: String(parsed?.foundersOrOrigin || factual.foundersOrOrigin),
        consensusAndNetwork: String(parsed?.consensusAndNetwork || factual.consensusAndNetwork),
        corePurpose: String(parsed?.corePurpose || factual.description || `${name} (${symbol})`),
        fullHistorySummary: String(parsed?.fullHistorySummary || ''),
        milestones: Array.isArray(parsed?.milestones) ? parsed.milestones.slice(0, 6) : [],
        allTimeHighContext: String(parsed?.allTimeHighContext || factualAthText),
        allTimeLowContext: String(parsed?.allTimeLowContext || 'Dados iniciais em consolidação.'),
        currentMarketStatus: String(parsed?.currentMarketStatus || liveSnapshotContext),
        aiOutlook: String(parsed?.aiOutlook || ''),
        dailyNews:
          Array.isArray(parsed?.dailyNews) && parsed.dailyNews.length > 0
            ? parsed.dailyNews
            : factual.news,
        groundingSources: factual.sources,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Erro ao gerar relatório do ativo.' });
  }
}
