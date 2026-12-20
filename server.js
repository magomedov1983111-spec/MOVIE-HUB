/**
 * MOVIE HUB AI — отдельный серверный прототип.
 * Архитектура: Координатор -> Кино-исследователь + Интернет-исследователь
 * -> Исследователь площадок -> Проверяющий ИИ -> База знаний + Планировщик.
 *
 * Важно: API-ключи берутся только из файла .env или переменных окружения.
 * Неизвестные факты не выдумываются и помечаются как "не подтверждено".
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

if (typeof fetch !== 'function') {
  console.error('Ошибка: требуется Node.js версии 18 или выше (нужен встроенный fetch).');
  process.exit(1);
}

// 1. Загрузка .env без сторонних пакетов
function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadEnvFile(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 3000);
const KB_PATH = path.join(__dirname, 'knowledge-base.json');
const INDEX_PATH = path.join(__dirname, 'index.html');
const AUTO_REFRESH_HOURS = Number(process.env.AUTO_REFRESH_HOURS || 168);

const COUNTRY_NAMES = {
  ru: 'Россия', ro: 'Румыния', us: 'США', gb: 'Великобритания',
  de: 'Германия', fr: 'Франция', es: 'Испания', it: 'Италия',
  pl: 'Польша', ua: 'Украина', jp: 'Япония'
};

function detectSearchProvider() {
  if (process.env.LANGSEARCH_API_KEY) return 'langsearch';
  if (process.env.FIRECRAWL_API_KEY) return 'firecrawl';
  if (process.env.TAVILY_API_KEY) return 'tavily';
  if (process.env.SERPER_API_KEY) return 'serper';
  if (process.env.BRAVE_API_KEY) return 'brave';
  return 'none';
}

function detectLlmProvider() {
  if (process.env.GROQ_API_KEY) return 'groq';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.OPENROUTER_API_KEY) return 'openrouter';
  if (process.env.OPENAI_API_KEY) return 'openai';
  return 'none';
}

// 2. База знаний (knowledge-base.json)
function loadKB() {
  try {
    if (fs.existsSync(KB_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(KB_PATH, 'utf8'));
      return { records: parsed.records || {}, history: parsed.history || [] };
    }
  } catch (err) {
    console.error('Ошибка чтения knowledge-base.json:', err.message);
  }
  return { records: {}, history: [] };
}

function saveKB(kb) {
  fs.writeFileSync(KB_PATH, JSON.stringify(kb, null, 2), 'utf8');
}

function makeKey(title, country) {
  return `${String(title || '').trim().toLowerCase()}::${String(country || 'ru').trim().toLowerCase()}`;
}

function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// 3. Кино-исследователь (открытые бесплатные каталоги без TMDB: TVmaze, Kitsu, Wikipedia)
async function filmResearcher(title, year, type) {
  const findings = { sources: [], summary: '', releaseDate: '', genres: [], studio: '' };
  const q = year ? `${title} ${year}` : title;

  const jobs = [];

  if (!type || type === 'series') {
    jobs.push(
      fetchWithTimeout('https://api.tvmaze.com/search/shows?q=' + encodeURIComponent(title))
        .then(r => (r.ok ? r.json() : []))
        .then(rows => {
          const hit = rows[0]?.show;
          if (!hit) return;
          findings.sources.push({
            title: `TVmaze: ${hit.name}`,
            url: hit.url,
            snippet: stripTags(hit.summary).slice(0, 300),
            fetchedOk: true
          });
          if (!findings.summary && hit.summary) findings.summary = stripTags(hit.summary);
          if (!findings.releaseDate && hit.premiered) findings.releaseDate = hit.premiered;
          if (hit.genres?.length) findings.genres.push(...hit.genres);
          if (!findings.studio && (hit.network?.name || hit.webChannel?.name)) {
            findings.studio = hit.network?.name || hit.webChannel?.name;
          }
        })
        .catch(() => {})
    );
  }

  if (!type || type === 'anime') {
    jobs.push(
      fetchWithTimeout('https://kitsu.io/api/edge/anime?filter[text]=' + encodeURIComponent(title) + '&page[limit]=1', {
        headers: { Accept: 'application/vnd.api+json' }
      })
        .then(r => (r.ok ? r.json() : null))
        .then(json => {
          const a = json?.data?.[0];
          if (!a) return;
          const at = a.attributes || {};
          findings.sources.push({
            title: `Kitsu: ${at.canonicalTitle || title}`,
            url: `https://kitsu.io/anime/${at.slug || a.id}`,
            snippet: String(at.synopsis || '').slice(0, 300),
            fetchedOk: true
          });
          if (!findings.summary && at.synopsis) findings.summary = at.synopsis;
          if (!findings.releaseDate && at.startDate) findings.releaseDate = at.startDate;
        })
        .catch(() => {})
    );
  }

  jobs.push(
    fetchWithTimeout(
      `https://ru.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q + ' фильм OR сериал OR аниме')}&utf8=&format=json&srlimit=1`,
      { headers: { 'User-Agent': 'MOVIE-HUB-Researcher/1.0' } }
    )
      .then(r => (r.ok ? r.json() : null))
      .then(json => {
        const hit = json?.query?.search?.[0];
        if (!hit) return;
        const pageUrl = 'https://ru.wikipedia.org/wiki/' + encodeURIComponent(hit.title.replace(/ /g, '_'));
        findings.sources.push({
          title: `Википедия: ${hit.title}`,
          url: pageUrl,
          snippet: stripTags(hit.snippet),
          fetchedOk: true
        });
      })
      .catch(() => {})
  );

  await Promise.allSettled(jobs);
  findings.genres = [...new Set(findings.genres)];
  return findings;
}

// 4. Интернет-исследователь (LangSearch / Firecrawl / Tavily / Serper / Brave)
async function webResearcher(title, year, country) {
  const provider = detectSearchProvider();
  if (provider === 'none') {
    return {
      ok: false,
      provider: 'none',
results: [],
warning: 'Поисковый API не настроен. Добавь LANGSEARCH_API_KEY, FIRECRAWL_API_KEY, TAVILY_API_KEY, SERPER_API_KEY или BRAVE_API_KEY в настройки сервера.'
    };
  }

  const countryName = COUNTRY_NAMES[country] || country;
  const yearPart = year ? ` ${year}` : '';
  const query =
    country === 'ru'
      ? `"${title}"${yearPart} смотреть онлайн легально Кинопоиск Иви Okko Wink START KION Premier подписка`
      : `"${title}"${yearPart} where to watch streaming ${countryName} Netflix Prime Disney Max Crunchyroll Plex Pluto YouTube`;

  try {
    if (provider === 'langsearch') {
      const res = await fetchWithTimeout('https://api.langsearch.com/v1/web-search', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.LANGSEARCH_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          query,
          count: 6,
          contents: { text: true }
        })
      }, 20000);

      if (!res.ok) throw Error('LangSearch HTTP ' + res.status);
      const data = await res.json();
      const results = (data.data?.webPages?.value || []).map(r => ({
        title: r.name || r.url,
        url: r.url,
        snippet: r.text || r.snippet || ''
      }));
      return { ok: true, provider, results };
    }

    if (provider === 'firecrawl') {
      const res = await fetchWithTimeout('https://api.firecrawl.dev/v2/search', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.FIRECRAWL_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ query, limit: 6 })
      }, 20000);

      if (!res.ok) throw Error('Firecrawl HTTP ' + res.status);
      const data = await res.json();
      const results = (data.data?.web || []).map(r => ({
        title: r.title || r.url,
        url: r.url,
        snippet: r.description || ''
      }));
      return { ok: true, provider, results };
    }

    if (provider === 'tavily') {
      const res = await fetchWithTimeout('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: process.env.TAVILY_API_KEY,
          query,
          search_depth: 'basic',
          max_results: 6
        })
      });
      if (!res.ok) throw Error('Tavily HTTP ' + res.status);
      const data = await res.json();
      const results = (data.results || []).map(r => ({
        title: r.title || r.url,
        url: r.url,
        snippet: r.content || ''
      }));
      return { ok: true, provider, results };
    }

    if (provider === 'serper') {
      const res = await fetchWithTimeout('https://google.serper.dev/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-KEY': process.env.SERPER_API_KEY
        },
        body: JSON.stringify({ q: query, gl: country, hl: 'ru', num: 6 })
      });
      if (!res.ok) throw Error('Serper HTTP ' + res.status);
      const data = await res.json();
      const results = (data.organic || []).map(r => ({
        title: r.title || r.link,
        url: r.link,
        snippet: r.snippet || ''
      }));
      return { ok: true, provider, results };
    }

    if (provider === 'brave') {
      const res = await fetchWithTimeout(
        'https://api.search.brave.com/res/v1/web/search?q=' + encodeURIComponent(query) + '&count=6',
        { headers: { 'X-Subscription-Token': process.env.BRAVE_API_KEY, Accept: 'application/json' } }
      );
      if (!res.ok) throw Error('Brave HTTP ' + res.status);
      const data = await res.json();
      const results = (data.web?.results || []).map(r => ({
        title: r.title || r.url,
        url: r.url,
        snippet: r.description || ''
      }));
      return { ok: true, provider, results };
    }
  } catch (err) {
    return {
      ok: false,
      provider,
      results: [],
      warning: `Ошибка поискового API (${provider}): ${err.message}`
    };
  }

  return { ok: false, provider: 'none', results: [] };
}

// 5. Исследователь площадок (деликатное чтение открытых страниц без обхода CAPTCHA/логина)
async function platformResearcher(searchResults) {
  const candidates = searchResults.slice(0, 4);
  const pages = await Promise.all(
    candidates.map(async item => {
      try {
        const res = await fetchWithTimeout(
          item.url,
          { headers: { 'User-Agent': 'MOVIE-HUB-Bot/1.0 (+public-metadata-check)', 'Accept-Language': 'ru,en;q=0.8' } },
          6000
        );
        if (!res.ok) {
          return { ...item, fetchedOk: false, note: `HTTP ${res.status} (доступ ограничен или требуется вход)` };
        }
        const ctype = res.headers.get('content-type') || '';
        if (!ctype.includes('text/html')) {
          return { ...item, fetchedOk: false, note: 'Не HTML-страница' };
        }
        const html = (await res.text()).slice(0, 180000);
        if (/captcha|cf-challenge|access denied|robot check/i.test(html)) {
          return { ...item, fetchedOk: false, note: 'Страница защищена проверкой (CAPTCHA), пропуск без обхода' };
        }
        const ldMatches = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
        const jsonLd = [];
        for (const m of ldMatches.slice(0, 3)) {
          try { jsonLd.push(JSON.parse(m[1])); } catch {}
        }
        const textExcerpt = stripTags(html).slice(0, 1800);
        return { ...item, fetchedOk: true, jsonLd, textExcerpt };
      } catch (err) {
        return { ...item, fetchedOk: false, note: `Не удалось открыть страницу: ${err.message}` };
      }
    })
  );
  return pages;
}

function parseJsonFromLlm(raw) {
  const cleaned = String(raw || '').trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
  return JSON.parse(cleaned);
}

async function callLlmJson(systemPrompt, userPrompt) {
  const provider = detectLlmProvider();
  if (provider === 'none') return null;

  if (provider === 'gemini') {
    const model = process.env.LLM_MODEL || 'gemini-2.0-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`;
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
      })
    }, 20000);
    if (!res.ok) throw Error('Gemini HTTP ' + res.status);
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    return parseJsonFromLlm(text);
  }

  const endpoints = {
    groq: { url: 'https://api.groq.com/openai/v1/chat/completions', key: process.env.GROQ_API_KEY, model: process.env.LLM_MODEL || 'llama-3.3-70b-versatile' },
    openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions', key: process.env.OPENROUTER_API_KEY, model: process.env.LLM_MODEL || 'meta-llama/llama-3.3-70b-instruct:free' },
    openai: { url: 'https://api.openai.com/v1/chat/completions', key: process.env.OPENAI_API_KEY, model: process.env.LLM_MODEL || 'gpt-4o-mini' }
  };
  const cfg = endpoints[provider];
  const res = await fetchWithTimeout(cfg.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0.1,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  }, 20000);
  if (!res.ok) throw Error(`${provider} HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content || '';
  return parseJsonFromLlm(text);
}

// 6. Проверяющий ИИ (строго запрещает выдумывать качество, озвучку, субтитры, цену)
function sanitizePlatforms(rawPlatforms, allowedUrls) {
  if (!Array.isArray(rawPlatforms)) return [];
  return rawPlatforms
    .filter(p => p && p.name)
    .map(p => {
      const validSrc = allowedUrls.has(p.sourceUrl) ? p.sourceUrl : (allowedUrls.has(p.url) ? p.url : '');
      const normalizeList = v => {
        if (Array.isArray(v)) {
          const clean = v.map(x => String(x || '').trim()).filter(Boolean);
          return clean.length ? clean : 'не подтверждено';
        }
        const s = String(v || '').trim();
        return s && s.toLowerCase() !== 'unknown' ? s : 'не подтверждено';
      };
      return {
        name: String(p.name).trim(),
        url: /^https?:\/\//i.test(String(p.url || '')) ? String(p.url).trim() : validSrc,
        available: typeof p.available === 'boolean' ? p.available : 'unknown',
        accessTypes: Array.isArray(p.accessTypes) ? p.accessTypes.filter(Boolean) : [],
        priceText: p.priceText && String(p.priceText).trim() ? String(p.priceText).trim() : 'не подтверждено',
        freeWatch: typeof p.freeWatch === 'boolean' ? p.freeWatch : 'unknown',
        quality: normalizeList(p.quality),
        audio: normalizeList(p.audio),
        subtitles: normalizeList(p.subtitles),
        sourceUrl: validSrc,
        evidence: String(p.evidence || '').slice(0, 220)
      };
    });
}

async function verifierAI({ title, year, type, country, filmMeta, webSearch, platformPages }) {
  const countryName = COUNTRY_NAMES[country] || country;
  const allSources = [...filmMeta.sources, ...platformPages.map(p => ({ title: p.title, url: p.url, snippet: p.snippet, fetchedOk: p.fetchedOk }))];
  const allowedUrls = new Set(allSources.map(s => s.url).filter(Boolean));
  const llmProvider = detectLlmProvider();
  const warnings = [];

  if (webSearch.warning) warnings.push(webSearch.warning);
  if (llmProvider === 'none') {
    warnings.push('ИИ-анализатор не подключён. Добавь GROQ_API_KEY, GEMINI_API_KEY или OPENROUTER_API_KEY в .env.');
    return {
      platforms: [],
      confidence: 'unverified',
      aiRecommendation: 'Нет подтверждённых данных о площадках: для автоматического анализа источников нужен ключ ИИ (и поисковый API) в настройках сервера.',
      warnings,
      sources: allSources
    };
  }

  if (!platformPages.length) {
    return {
      platforms: [],
      confidence: 'unverified',
      aiRecommendation: `Для страны «${countryName}» не получены веб-источники о площадках просмотра. Пока источники не найдены, площадки и характеристики не указываются.`,
      warnings,
      sources: allSources
    };
  }

  const systemPrompt = `Ты Проверяющий ИИ проекта MOVIE HUB.
Твоя задача — извлечь ТОЛЬКО строго подтверждённые факты о том, где смотреть "${title}" в стране "${countryName}" (${country}).
ЖЁСТКИЕ ПРАВИЛА:
1. Не выдумывай факты. Если качество (4K, Full HD, HD), аудиодорожки/озвучка, субтитры, цена или бесплатный просмотр прямо не указаны в переданных источниках, пиши "не подтверждено" (или unknown для boolean).
2. Отличай просто упоминание фильма на сайте от подтверждённой доступности просмотра (подписка / аренда / покупка / бесплатно с рекламой).
3. Пиши только те URL, которые есть в источниках.
4. Верни строго JSON формата:
{
  "platforms": [
    {
      "name": "Название сервиса",
      "url": "https://...",
      "available": true,
      "accessTypes": ["subscription", "rent", "buy", "free_with_ads"],
      "priceText": "цена или 'не подтверждено'",
      "freeWatch": false,
      "quality": ["4K", "Full HD"] или "не подтверждено",
      "audio": ["Русская", "Английская"] или "не подтверждено",
      "subtitles": ["Русские"] или "не подтверждено",
      "sourceUrl": "точная ссылка из источников",
      "evidence": "короткая цитата/основание"
    }
  ],
  "confidence": "high" | "medium" | "low",
  "aiRecommendation": "Короткий честный совет CINEMA AI на русском (только по подтверждённым фактам)."
}`;

  const userPayload = {
    title,
    year,
    type,
    country: countryName,
    filmMeta,
    sources: platformPages.map(p => ({
      title: p.title,
      url: p.url,
      snippet: p.snippet,
      fetchedOk: p.fetchedOk,
      note: p.note || '',
      jsonLd: p.jsonLd || [],
      textExcerpt: p.textExcerpt || ''
    }))
  };

  try {
    const ai = await callLlmJson(systemPrompt, JSON.stringify(userPayload).slice(0, 28000));
    const platforms = sanitizePlatforms(ai?.platforms, allowedUrls);
    return {
      platforms,
      confidence: ['high', 'medium', 'low'].includes(ai?.confidence) ? ai.confidence : (platforms.length ? 'medium' : 'low'),
      aiRecommendation: ai?.aiRecommendation || (platforms.length ? 'Выбирай площадку из подтверждённого списка выше.' : 'Подтверждённых вариантов просмотра в источниках не обнаружено.'),
      warnings,
      sources: allSources
    };
  } catch (err) {
    warnings.push(`Ошибка ИИ-анализатора (${llmProvider}): ${err.message}`);
    return {
      platforms: [],
      confidence: 'unverified',
      aiRecommendation: 'Не удалось завершить проверку через ИИ-модель. Попробуй позже.',
      warnings,
      sources: allSources
    };
  }
}

// 7. Главный ИИ-координатор
const inFlight = new Map();

async function coordinator({ title, year = null, type = 'movie', country = 'ru', save = false, forceRefresh = false }) {
  const key = makeKey(title, country);
  if (inFlight.has(key)) return inFlight.get(key);

  const task = (async () => {
    const kb = loadKB();
    const existing = kb.records[key];
    if (!forceRefresh && existing) {
      const ageHours = (Date.now() - new Date(existing.checkedAt).getTime()) / 3600000;
      if (ageHours < AUTO_REFRESH_HOURS && (existing.platforms?.length || detectSearchProvider() === 'none')) {
        return existing;
      }
    }

    const [filmMeta, webSearch] = await Promise.all([
      filmResearcher(title, year, type),
      webResearcher(title, year, country)
    ]);
    const platformPages = webSearch.results.length ? await platformResearcher(webSearch.results) : [];
    const verified = await verifierAI({ title, year, type, country, filmMeta, webSearch, platformPages });

    const record = {
      title,
      year,
      type,
      country,
      countryName: COUNTRY_NAMES[country] || country,
      metadata: {
        summary: filmMeta.summary || '',
        releaseDate: filmMeta.releaseDate || '',
        genres: filmMeta.genres || [],
        studio: filmMeta.studio || ''
      },
      platforms: verified.platforms,
      aiRecommendation: verified.aiRecommendation,
      confidence: verified.confidence,
      warnings: verified.warnings,
      sources: verified.sources,
      checkedAt: new Date().toISOString()
    };

    if (save) {
      kb.records[key] = record;
      kb.history.unshift({ key, checkedAt: record.checkedAt, confidence: record.confidence, count: record.platforms.length });
      kb.history = kb.history.slice(0, 200);
      saveKB(kb);
    }
    return record;
  })();

  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    inFlight.delete(key);
  }
}

// 8. Планировщик обновлений (перепроверяет устаревшие записи, если подключены ключи)
function startScheduler() {
  setInterval(async () => {
    if (detectSearchProvider() === 'none' || detectLlmProvider() === 'none') return;
    const kb = loadKB();
    const now = Date.now();
    const stale = Object.values(kb.records)
      .filter(r => (now - new Date(r.checkedAt).getTime()) / 3600000 >= AUTO_REFRESH_HOURS)
      .slice(0, 2);
    for (const r of stale) {
      try {
        await coordinator({ title: r.title, year: r.year, type: r.type, country: r.country, save: true, forceRefresh: true });
      } catch (err) {
        console.error('Ошибка планировщика:', err.message);
      }
    }
  }, 6 * 3600 * 1000).unref();
}

// 9. HTTP-сервер и API
function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGINS || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(Error('Слишком большой запрос'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(Error('Некорректный JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGINS || '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsedUrl.pathname;

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    if (!fs.existsSync(INDEX_PATH)) return sendJson(res, 404, { error: 'Файл index.html не найден рядом с server.js' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(INDEX_PATH).pipe(res);
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    const kb = loadKB();
    return sendJson(res, 200, {
      ok: true,
      service: 'MOVIE HUB AI',
      searchProvider: detectSearchProvider(),
      llmProvider: detectLlmProvider(),
      recordsCount: Object.keys(kb.records).length
    });
  }

  if (req.method === 'GET' && pathname === '/api/watch-all') {
    const kb = loadKB();
    return sendJson(res, 200, { records: kb.records });
  }

  if (req.method === 'GET' && pathname === '/api/watch') {
    const title = parsedUrl.searchParams.get('title') || '';
    const country = parsedUrl.searchParams.get('country') || 'ru';
    const kb = loadKB();
    const record = kb.records[makeKey(title, country)] || null;
    return sendJson(res, 200, { record });
  }

  if (req.method === 'POST' && pathname === '/api/research') {
    try {
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim();
      if (!title) return sendJson(res, 400, { error: 'Укажи название фильма или сериала' });
      const country = COUNTRY_NAMES[body.country] ? body.country : 'ru';
      const record = await coordinator({
        title,
        year: body.year ? Number(body.year) : null,
        type: body.type || 'movie',
        country,
        save: Boolean(body.save),
        forceRefresh: Boolean(body.forceRefresh)
      });
      return sendJson(res, 200, record);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/chat') {
    try {
      const body = await readJsonBody(req);
      const message = String(body.message || '').trim();
      const country = COUNTRY_NAMES[body.country] ? body.country : 'ru';
      if (!message) return sendJson(res, 400, { error: 'Пустое сообщение' });
      const kb = loadKB();
      const relevant = Object.values(kb.records).filter(r => r.country === country).slice(0, 12);
      const ai = await callLlmJson(
        'Ты CINEMA AI на сайте MOVIE HUB. Отвечай на русском дружелюбно и честно. Не выдумывай наличие фильмов на площадках, если их нет в базе знаний. Верни JSON: {"reply": "текст ответа"}',
        JSON.stringify({ message, country: COUNTRY_NAMES[country], knownRecords: relevant })
      );
      return sendJson(res, 200, { reply: ai?.reply || 'Не удалось сформировать ответ.' });
    } catch (err) {
      return sendJson(res, 200, { reply: 'Серверный ИИ сейчас недоступен (' + err.message + '), используй локальный поиск по каталогу.' });
    }
  }

  sendJson(res, 404, { error: 'Маршрут не найден' });
});

server.listen(PORT, () => {
  startScheduler();
  console.log(`MOVIE HUB AI запущен: http://localhost:${PORT}`);
  console.log(`Поиск: ${detectSearchProvider()} | ИИ: ${detectLlmProvider()}`);
});
