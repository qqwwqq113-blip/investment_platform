import { staticAsset } from './assets.js';
const enc = new TextEncoder();
const b64 = value => btoa(String.fromCharCode(...new Uint8Array(value))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const unb64 = value => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4)), char => char.charCodeAt(0));
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const STRATEGY_DEFAULTS = Object.freeze({ targetQQQ: 10, targetQLD: 70, targetSGOV: 20, qqqTrigger1: -20, qqqTrigger1SgovPct: 50, qqqTrigger2: -30, qqqTrigger2RemainingPct: 100, qldRebalanceTrigger: 85 });
const REASONS = new Set(['REGULAR_BUY', 'QQQ_DRAWDOWN_1', 'QQQ_DRAWDOWN_2', 'QLD_REBALANCE', 'NEW_CAPITAL', 'OTHER']);
const marketCache = new Map();
const treasuryPending = new Map();
// Verified U.S. Treasury daily par-yield observations, captured 2026-12-06.
// Used only when both the live Treasury feed and FRED are unavailable.
const TREASURY_SNAPSHOT = Object.freeze([
  ['2026-11-04', 4.58, 4.90], ['2026-11-05', 4.46, 4.84], ['2026-11-06', 4.51, 4.86],
  ['2026-11-09', 4.56, 4.88], ['2026-11-10', 4.73, 4.98], ['2026-11-12', 4.86, 5.10],
  ['2026-11-13', 4.88, 5.15], ['2026-11-16', 4.83, 5.12], ['2026-11-17', 4.80, 5.10],
  ['2026-11-18', 4.80, 5.07], ['2026-11-19', 4.76, 5.04], ['2026-11-20', 4.63, 4.92],
  ['2026-11-23', 4.63, 4.92], ['2026-11-24', 4.63, 4.91], ['2026-11-25', 4.61, 4.85],
  ['2026-11-27', 4.69, 4.94], ['2026-11-30', 4.74, 4.93], ['2026-12-01', 4.84, 5.06],
  ['2026-12-02', 4.86, 5.07], ['2026-12-03', 4.86, 5.08],
].map(([date, y2, y10]) => Object.freeze({ date, y2, y10 })));
export const MACRO_SERIES = Object.freeze([
  { id: 'us2y', fredId: 'DGS2', label: '미국 국채 2년', shortLabel: '2Y', unit: '%', cadence: '일간', changeUnit: 'bp', color: '#2563eb' },
  { id: 'us10y', fredId: 'DGS10', label: '미국 국채 10년', shortLabel: '10Y', unit: '%', cadence: '일간', changeUnit: 'bp', color: '#0891b2' },
  { id: 'yield_spread', fredId: 'T10Y2Y', label: '10Y-2Y 스프레드', shortLabel: '10Y-2Y', unit: '%p', cadence: '일간', changeUnit: 'bp', color: '#7c3aed' },
  { id: 'vix', fredId: 'VIXCLS', label: 'VIX', shortLabel: 'VIX', unit: 'pt', cadence: '일간', changeUnit: 'pt', color: '#dc2626' },
  { id: 'm2', fredId: 'M2SL', label: 'M2 통화량', shortLabel: 'M2', unit: '십억 달러', cadence: '월간', changeUnit: '%', color: '#059669' },
  { id: 'fed_rate', fredId: 'DFEDTARU', lowerFredId: 'DFEDTARL', label: '연준 기준금리', shortLabel: 'Fed 상단', unit: '%', cadence: '일간', changeUnit: 'bp', color: '#ea580c' },
  { id: 'fed_assets', fredId: 'WALCL', label: '연준 총자산', shortLabel: 'Fed 자산', unit: '백만 달러', cadence: '주간', changeUnit: '%', color: '#0f766e' },
  { id: 'cpi', fredId: 'CPIAUCSL', label: 'CPI', shortLabel: 'CPI', unit: '지수', cadence: '월간', changeUnit: '%', color: '#9333ea' },
  { id: 'core_pce', fredId: 'PCEPILFE', label: 'Core PCE', shortLabel: 'Core PCE', unit: '지수', cadence: '월간', changeUnit: '%', color: '#c026d3' },
  { id: 'unemployment', fredId: 'UNRATE', label: '실업률', shortLabel: '실업률', unit: '%', cadence: '월간', changeUnit: '%p', color: '#ca8a04' },
  { id: 'hy_spread', fredId: 'BAMLH0A0HYM2', label: '하이일드 신용스프레드', shortLabel: 'HY 스프레드', unit: '%p', cadence: '일간', changeUnit: 'bp', color: '#be123c' },
  { id: 'sp500', fredId: 'SP500', label: 'S&P 500', shortLabel: 'S&P 500', unit: 'pt', cadence: '일간', changeUnit: '%', color: '#16a34a' },
  { id: 'nasdaq100', fredId: 'NASDAQ100', label: 'Nasdaq 100', shortLabel: 'Nasdaq 100', unit: 'pt', cadence: '일간', changeUnit: '%', color: '#0284c7' },
]);
const macroDefinition = id => MACRO_SERIES.find(item => item.id === id);

function macroStart(period = '3Y') {
  const years = { '1Y': 1, '3Y': 3, '5Y': 5, '10Y': 10 }[period] || 3;
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date.toISOString().slice(0, 10);
}
function parseFredCsv(csv) {
  return csv.trim().split(/\r?\n/).slice(1).map(line => {
    const [date, raw] = line.split(',');
    const value = Number(raw);
    return { date, value };
  }).filter(point => /^\d{4}-\d{2}-\d{2}$/.test(point.date || '') && Number.isFinite(point.value));
}
async function treasuryYieldSeries(fredId, start) {
  const key = `TREASURY:${start}`;
  let points = marketCache.get(key)?.value;
  if (!points) {
    if (!treasuryPending.has(key)) treasuryPending.set(key, (async () => {
      const endYear = new Date().getUTCFullYear(), rows = [];
      // The current calendar year is enough for the latest card and short-range chart.
      // Longer history continues to come from FRED or the durable Supabase cache.
      for (const year of [endYear]) {
        try {
          const endpoint = `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${year}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${year}&page&_format=csv`;
          let response;
          try { response = await fetch(endpoint, { headers: { accept: 'text/csv' } }); } catch { /* retry through a read-only transport proxy */ }
          if (!response?.ok) {
            await response?.body?.cancel();
            response = await fetch(`https://r.jina.ai/http://${endpoint.slice('https://'.length)}`, { headers: { accept: 'text/plain' } });
          }
          if (!response.ok) { await response.body?.cancel(); continue; }
          const lines = (await response.text()).trim().split(/\r?\n/).slice(1);
          for (const line of lines) {
            const cells = line.split(',').map(cell => cell.replace(/^"|"$/g, '').trim());
            const [month, day, rowYear] = (cells[0] || '').split('/');
            const date = rowYear && month && day ? `${rowYear}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` : '';
            rows.push({ date, y2: Number(cells[7]), y10: Number(cells[11]) });
          }
        } catch { /* retain successful years when Treasury throttles an older yearly file */ }
      }
      const live = rows.filter(point => point.date >= start && Number.isFinite(point.y2) && Number.isFinite(point.y10));
      const value = (live.length ? live : TREASURY_SNAPSHOT.filter(point => point.date >= start)).sort((a, b) => a.date.localeCompare(b.date));
      if (value.length) marketCache.set(key, { expires: Date.now() + 21600000, value });
      return value;
    })().finally(() => treasuryPending.delete(key)));
    points = await treasuryPending.get(key);
  }
  const field = fredId === 'DGS2' ? 'y2' : fredId === 'DGS10' ? 'y10' : null;
  return points.map(point => ({ date: point.date, value: field ? point[field] : point.y10 - point.y2 })).filter(point => Number.isFinite(point.value));
}
async function starwellSeries(fredId, start) {
  const response = await fetch(`https://starwell.dev/api/starwell/v1/sources/fred/series/${encodeURIComponent(fredId)}/observations?start=${start}`);
  if (!response.ok) return [];
  const data = (await response.json())?.data || [];
  return data.map(point => ({ date: String(point.period).length === 7 ? `${point.period}-01` : point.period, value: Number(point.value) })).filter(point => point.date >= start && Number.isFinite(point.value));
}
async function federalFundsTargetSeries(fredId, start) {
  const key = 'FEDERAL_RESERVE:TARGET_RANGES';
  let ranges = marketCache.get(key)?.value;
  if (!ranges) {
    const response = await fetch('https://www.federalreserve.gov/monetarypolicy/openmarket.htm');
    if (!response.ok) return [];
    const html = await response.text();
    ranges = [...html.matchAll(/<a id="(\d{4})"[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/gi)].flatMap(yearMatch => {
      const year = Number(yearMatch[1]);
      return [...yearMatch[2].matchAll(/<tr>([\s\S]*?)<\/tr>/gi)].map(rowMatch => {
        const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(cell => cell[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim());
        const range = cells[3]?.match(/([\d.]+)\s*-\s*([\d.]+)/);
        const timestamp = Date.parse(`${cells[0]}, ${year} UTC`);
        return range && Number.isFinite(timestamp) ? { date: new Date(timestamp).toISOString().slice(0, 10), lower: Number(range[1]), upper: Number(range[2]) } : null;
      }).filter(Boolean);
    }).sort((a, b) => a.date.localeCompare(b.date));
    marketCache.set(key, { expires: Date.now() + 21600000, value: ranges });
  }
  const field = fredId === 'DFEDTARL' ? 'lower' : 'upper';
  return ranges.filter(point => point.date >= start).map(point => ({ date: point.date, value: point[field] }));
}
async function corePceSeries(start) {
  const response = await fetch('https://api.db.nomics.world/v22/series/BEA/NIPA-T20804/DPCCRG-M?observations=1');
  if (!response.ok) return [];
  const doc = (await response.json())?.series?.docs?.[0];
  return (doc?.period || []).map((period, index) => ({ date: `${period}-01`, value: Number(doc.value?.[index]) })).filter(point => point.date >= start && Number.isFinite(point.value));
}
async function federalAssetsSeries(start) {
  const response = await fetch('https://www.federalreserve.gov/datadownload/Preview.aspx?pi=400&preview=H41%2FH41%2FRESPPA_N.WW&rel=H41');
  if (!response.ok) return [];
  const html = await response.text();
  return [...html.matchAll(/<tr[^>]*>[\s\S]*?<td[^>]*>H41\/H41\/RESPPA_N\.WW<\/td>[\s\S]*?<td[^>]*>(\d{4}-\d{2}-\d{2})<\/td>[\s\S]*?<td[^>]*>([\d,.]+)<\/td>[\s\S]*?<\/tr>/gi)]
    .map(match => ({ date: match[1], value: Number(match[2].replaceAll(',', '')) }))
    .filter(point => point.date >= start && Number.isFinite(point.value))
    .sort((a, b) => a.date.localeCompare(b.date));
}
async function yahooIndexSeries(ticker, start) {
  const history = await marketHistory(ticker);
  return history.filter(point => point.date >= start).map(point => ({ date: point.date, value: Number(point.adjusted || point.close) })).filter(point => Number.isFinite(point.value));
}
async function nasdaq100Series(start) {
  return yahooIndexSeries('^NDX', start);
}
function alternativeMetadata(fredId) {
  if (['DGS2', 'DGS10', 'T10Y2Y'].includes(fredId)) return { source: 'U.S. Treasury', sourceUrl: 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates' };
  if (['DFEDTARU', 'DFEDTARL'].includes(fredId)) return { source: 'Federal Reserve', sourceUrl: 'https://www.federalreserve.gov/monetarypolicy/openmarket.htm' };
  if (fredId === 'WALCL') return { source: 'Federal Reserve H.4.1', sourceUrl: 'https://www.federalreserve.gov/releases/h41/' };
  if (fredId === 'PCEPILFE') return { source: 'BEA via DBnomics', sourceUrl: 'https://db.nomics.world/BEA/NIPA-T20804/DPCCRG-M' };
  if (fredId === 'SP500') return { source: 'Yahoo Finance', sourceUrl: 'https://finance.yahoo.com/quote/%5EGSPC/history/' };
  if (fredId === 'NASDAQ100') return { source: 'Yahoo Finance', sourceUrl: 'https://finance.yahoo.com/quote/%5ENDX/history/' };
  return { source: 'FRED via Starwell', sourceUrl: `https://fred.stlouisfed.org/series/${fredId}` };
}
async function alternativeMacroSeries(fredId, start) {
  const metadata = alternativeMetadata(fredId);
  let points = [];
  if (['DGS2', 'DGS10', 'T10Y2Y'].includes(fredId)) points = await treasuryYieldSeries(fredId, start);
  else if (['M2SL', 'CPIAUCSL', 'UNRATE'].includes(fredId)) points = await starwellSeries(fredId, start);
  else if (['DFEDTARU', 'DFEDTARL'].includes(fredId)) points = await federalFundsTargetSeries(fredId, start);
  else if (fredId === 'WALCL') points = await federalAssetsSeries(start);
  else if (fredId === 'PCEPILFE') points = await corePceSeries(start);
  else if (fredId === 'SP500') points = await yahooIndexSeries('^GSPC', start);
  else if (fredId === 'NASDAQ100') points = await nasdaq100Series(start);
  return { ...metadata, points };
}
async function cachedMacroFromSupabase(env, fredId, start) {
  try {
    const response = await db(env, `/rest/v1/market_observations?select=observed_on,value&series_id=eq.${encodeURIComponent(fredId)}&observed_on=gte.${start}&order=observed_on.asc`);
    if (!response.ok) return [];
    return (await response.json()).map(row => ({ date: row.observed_on, value: Number(row.value) })).filter(point => Number.isFinite(point.value));
  } catch { return []; }
}
async function persistMacroToSupabase(env, fredId, points, source = 'FRED') {
  if (!points.length) return;
  try {
    const recent = points.slice(-3000);
    for (let index = 0; index < recent.length; index += 500) {
      const response = await db(env, '/rest/v1/market_observations?on_conflict=series_id,observed_on', {
        method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(recent.slice(index, index + 500).map(point => ({ series_id: fredId, observed_on: point.date, value: point.value, source }))),
      });
      if (!response.ok) return;
    }
    await db(env, '/rest/v1/market_series_status?on_conflict=series_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ series_id: fredId, source, last_success_at: new Date().toISOString(), latest_observation_date: points.at(-1).date, last_error: null }) });
  } catch { /* the live API remains available before the optional cache migration is applied */ }
}
async function fredSeries(env, fredId, start) {
  const key = `FRED:${fredId}:${start}`;
  const cached = marketCache.get(key);
  if (cached?.value && cached.expires > Date.now()) return { points: cached.value, cache: 'memory', source: cached.source || 'FRED', sourceUrl: cached.sourceUrl || `https://fred.stlouisfed.org/series/${fredId}` };
  try {
    const endpoint = new URL('https://fred.stlouisfed.org/graph/fredgraph.csv');
    endpoint.searchParams.set('id', fredId);
    endpoint.searchParams.set('cosd', start);
    const requestOptions = { headers: { accept: 'text/csv', 'user-agent': 'Mozilla/5.0 Investment-Intelligence-Platform/1.0' } };
    let response = await fetch(endpoint, requestOptions);
    if (!response.ok) {
      // FRED's graph CDN can cache transient 520 responses for individual series.
      // A six-hour retry key requests the same official CSV without fabricating data.
      await response.body?.cancel();
      endpoint.searchParams.set('_', String(Math.floor(Date.now() / 21600000)));
      response = await fetch(endpoint, requestOptions);
    }
    if (!response.ok) { const status = response.status; await response.body?.cancel(); throw new Error(`FRED ${fredId} ${status}`); }
    const points = parseFredCsv(await response.text());
    if (!points.length) throw new Error(`FRED ${fredId} has no observations`);
    marketCache.set(key, { expires: Date.now() + 21600000, value: points, source: 'FRED', sourceUrl: `https://fred.stlouisfed.org/series/${fredId}` });
    await persistMacroToSupabase(env, fredId, points);
    return { points, cache: 'fred', source: 'FRED', sourceUrl: `https://fred.stlouisfed.org/series/${fredId}` };
  } catch (error) {
    if (['DGS2', 'DGS10', 'T10Y2Y'].includes(fredId)) {
      const cached = await cachedMacroFromSupabase(env, fredId, start);
      if (cached.length) return { ...alternativeMetadata(fredId), points: cached, cache: 'supabase-stale', warning: error.message };
    }
    try {
      const alternative = await alternativeMacroSeries(fredId, start);
      if (alternative.points.length) {
        marketCache.set(key, { expires: Date.now() + 21600000, value: alternative.points, source: alternative.source, sourceUrl: alternative.sourceUrl });
        await persistMacroToSupabase(env, fredId, alternative.points, alternative.source);
        return { ...alternative, cache: 'official-fallback', warning: error.message };
      }
    } catch { /* continue to durable cache */ }
    const points = await cachedMacroFromSupabase(env, fredId, start);
    const metadata = alternativeMetadata(fredId);
    if (points.length) return { ...metadata, points, cache: 'supabase-stale', warning: error.message };
    return { ...metadata, points: [], cache: 'unavailable', warning: error.message };
  }
}
function macroChange(definition, points) {
  if (points.length < 2) return null;
  const current = points.at(-1).value;
  const previous = ['m2', 'cpi', 'core_pce'].includes(definition.id) && points.length > 12 ? points.at(-13).value : points.at(-2).value;
  if (['us2y', 'us10y', 'yield_spread', 'fed_rate', 'hy_spread'].includes(definition.id)) return (current - previous) * 100;
  if (definition.id === 'unemployment' || definition.id === 'vix') return current - previous;
  return previous ? (current / previous - 1) * 100 : null;
}
async function macroOverview(env) {
  const start = macroStart('3Y');
  const rows = [];
  // Keep outbound FRED + Supabase connections below the Worker connection ceiling.
  // The Fed target range uses two source series, so batches of two peak at three source requests.
  for (let index = 0; index < MACRO_SERIES.length; index += 2) {
    const batch = await Promise.all(MACRO_SERIES.slice(index, index + 2).map(async definition => {
      const [main, lower] = await Promise.all([fredSeries(env, definition.fredId, start), definition.lowerFredId ? fredSeries(env, definition.lowerFredId, start) : Promise.resolve(null)]);
      const latest = main.points.at(-1), lowerLatest = lower?.points.at(-1);
      return { ...definition, latest: latest?.value ?? null, lower: lowerLatest?.value ?? null, observationDate: latest?.date || null, change: macroChange(definition, main.points), available: Boolean(latest), cache: main.cache, warning: main.warning || null, source: main.source || 'FRED', sourceUrl: main.sourceUrl || `https://fred.stlouisfed.org/series/${definition.fredId}` };
    }));
    rows.push(...batch);
  }
  return { fetchedAt: new Date().toISOString(), source: 'Federal Reserve Bank of St. Louis · FRED', indicators: rows };
}
async function macroSeries(env, ids, period) {
  const start = macroStart(period);
  const selected = ids.map(macroDefinition).filter(Boolean).slice(0, 3);
  const series = await Promise.all(selected.map(async definition => {
    const result = await fredSeries(env, definition.fredId, start);
    return { id: definition.id, label: definition.shortLabel, fullLabel: definition.label, unit: definition.unit, color: definition.color, cadence: definition.cadence, source: result.source || 'FRED', sourceUrl: result.sourceUrl || `https://fred.stlouisfed.org/series/${definition.fredId}`, cache: result.cache, warning: result.warning || null, points: result.points };
  }));
  return { period, start, fetchedAt: new Date().toISOString(), series };
}

async function sign(value, secret) { return b64(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), enc.encode(value))); }
async function session(env) { const payload = b64(enc.encode(JSON.stringify({ exp: Date.now() + 2592e6 }))); return `${payload}.${await sign(payload, env.SESSION_SECRET)}`; }
async function allowed(request, env) {
  const value = request.headers.get('x-portfolio-session') || request.headers.get('cookie')?.match(/(?:^|;\s*)portfolio_session=([^;]+)/)?.[1];
  if (!value) return false;
  const [payload, signature] = value.split('.');
  if (!payload || !signature) return false;
  const expected = await sign(payload, env.SESSION_SECRET);
  if (signature.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < signature.length; index += 1) difference |= signature.charCodeAt(index) ^ expected.charCodeAt(index);
  if (difference) return false;
  try { return JSON.parse(new TextDecoder().decode(unb64(payload))).exp > Date.now(); } catch { return false; }
}
const cookie = token => `portfolio_session=${token}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=None`;
const clear = 'portfolio_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None';
function db(env, path, options = {}) { return fetch(`${env.SUPABASE_URL}${path}`, { ...options, headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'content-type': 'application/json', ...options.headers } }); }
async function snapshot(env, payload = {}) { try { return (await db(env, '/functions/v1/portfolio-snapshot', { method: 'POST', body: JSON.stringify(payload) })).ok; } catch { return false; } }
async function body(request) { try { if ((request.headers.get('content-type') || '').includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(await request.text())); return await request.json(); } catch { return null; } }
function valid(row) {
  if (!row || !['BUY', 'SELL', 'DEPOSIT', 'WITHDRAW'].includes(row.trade_type) || typeof row.ticker !== 'string' || typeof row.traded_at !== 'string') return false;
  if (row.ticker.length > 15 || String(row.memo || '').length > 500 || !/^([A-Z.]{1,15}|CASH)$/i.test(row.ticker)) return false;
  if (![row.quantity, row.price, row.amount, row.fee].every(value => Number.isFinite(Number(value)) && Number(value) >= 0)) return false;
  if (row.reason && !REASONS.has(row.reason)) return false;
  if (!['BUY', 'SELL'].includes(row.trade_type) && row.reason) return false;
  if (['BUY', 'SELL'].includes(row.trade_type)) return Number(row.quantity) > 0 && Number(row.price) > 0;
  return Number(row.amount) > 0 && row.ticker.toUpperCase() === 'CASH';
}
export function settlementBalance(rows, excludedId) {
  return rows.filter(row => !excludedId || row.id !== excludedId).reduce((cash, row) => {
    if (row.trade_type === 'ADJUSTMENT') return cash + Number(row.adjustment_amount);
    if (row.trade_type === 'DEPOSIT') return cash + Number(row.amount);
    if (row.trade_type === 'WITHDRAW') return cash - Number(row.amount);
    if (row.trade_type === 'BUY') return cash - Number(row.amount);
    if (row.trade_type === 'SELL') return cash + Number(row.amount);
    return cash;
  }, 0);
}

const adjustmentRow = row => ({ ...row, trade_type: 'ADJUSTMENT', traded_at: row.adjusted_at });
const adjustmentReasons = new Set(['FEES_FX', 'MISSING_FLOW', 'DIVIDEND_INTEREST', 'EXECUTION_ROUNDING', 'OTHER']);
const contributionDelta = (reason, amount) => reason === 'DIVIDEND_INTEREST' || reason === 'EXECUTION_ROUNDING' ? 0 : amount;
async function adjustments(env) {
  const response = await db(env, `/rest/v1/settlement_adjustments?select=*&user_id=eq.${env.PORTFOLIO_USER_ID}&order=adjusted_at.asc`);
  return response.ok ? response.json() : null;
}
async function ledgerRows(env) {
  const [transactionRows, adjustmentRows] = await Promise.all([transactions(env), adjustments(env)]);
  if (!transactionRows || !adjustmentRows) return null;
  return [...transactionRows, ...adjustmentRows.map(adjustmentRow)];
}

const settingsFromRow = row => row ? ({
  targetQQQ: Number(row.target_qqq), targetQLD: Number(row.target_qld), targetSGOV: Number(row.target_sgov),
  qqqTrigger1: Number(row.qqq_trigger_1), qqqTrigger1SgovPct: Number(row.qqq_trigger_1_sgov_pct),
  qqqTrigger2: Number(row.qqq_trigger_2), qqqTrigger2RemainingPct: Number(row.qqq_trigger_2_remaining_pct),
  qldRebalanceTrigger: Number(row.qld_rebalance_trigger),
}) : null;
const settingsToRow = value => ({
  target_qqq: Number(value.targetQQQ), target_qld: Number(value.targetQLD), target_sgov: Number(value.targetSGOV),
  qqq_trigger_1: Number(value.qqqTrigger1), qqq_trigger_1_sgov_pct: Number(value.qqqTrigger1SgovPct),
  qqq_trigger_2: Number(value.qqqTrigger2), qqq_trigger_2_remaining_pct: Number(value.qqqTrigger2RemainingPct),
  qld_rebalance_trigger: Number(value.qldRebalanceTrigger),
});
export function validSettings(input) {
  if (!input || Object.keys(STRATEGY_DEFAULTS).some(key => !Number.isFinite(Number(input[key])))) return false;
  const value = Object.fromEntries(Object.keys(STRATEGY_DEFAULTS).map(key => [key, Number(input[key])]));
  return [value.targetQQQ, value.targetQLD, value.targetSGOV].every(item => item >= 0 && item <= 100)
    && Math.abs(value.targetQQQ + value.targetQLD + value.targetSGOV - 100) < 1e-7
    && value.qqqTrigger1 > -100 && value.qqqTrigger1 < 0
    && value.qqqTrigger2 > -100 && value.qqqTrigger2 < value.qqqTrigger1
    && [value.qqqTrigger1SgovPct, value.qqqTrigger2RemainingPct, value.qldRebalanceTrigger].every(item => item >= 0 && item <= 100);
}
async function strategySettings(env) {
  const response = await db(env, `/rest/v1/portfolio_strategy_settings?select=*&user_id=eq.${env.PORTFOLIO_USER_ID}&limit=1`);
  if (!response.ok) throw new Error('전략 설정을 읽지 못했습니다.');
  return settingsFromRow((await response.json())[0]);
}
async function transactions(env) {
  const response = await db(env, `/rest/v1/transactions?select=*&user_id=eq.${env.PORTFOLIO_USER_ID}&order=traded_at.asc`);
  return response.ok ? response.json() : null;
}
function quantityAvailable(rows, ticker, excludedId) {
  return rows.filter(row => row.id !== excludedId && row.ticker === ticker).reduce((quantity, row) => row.trade_type === 'BUY' ? quantity + Number(row.quantity) : row.trade_type === 'SELL' ? quantity - Number(row.quantity) : quantity, 0);
}
async function validateAgainstLedger(env, input, excludedId) {
  if (input.trade_type !== 'SELL' && !(input.trade_type === 'BUY' && input.funding_source === 'SETTLEMENT')) return null;
  const rows = await ledgerRows(env);
  if (!rows) return '보유 수량을 확인하지 못했습니다.';
  if (input.trade_type === 'SELL') return Number(input.quantity) > quantityAvailable(rows, input.ticker.toUpperCase(), excludedId) + 1e-7 ? '보유 수량보다 많이 매도할 수 없습니다.' : null;
  return Number(input.amount) > settlementBalance(rows, excludedId) + 0.005 ? '기존 매도대금 잔액보다 많이 매수할 수 없습니다.' : null;
}
async function marketHistory(ticker) {
  const cached = marketCache.get(ticker);
  if (cached?.value && cached.expires > Date.now()) return cached.value;
  const response = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=max&interval=1d&events=div%2Csplits`, { headers: { 'user-agent': 'Mozilla/5.0 portfolio-dashboard' } });
  if (!response.ok) throw new Error(`${ticker} 가격 이력을 불러오지 못했습니다.`);
  const result = (await response.json())?.chart?.result?.[0];
  const timestamps = result?.timestamp || [], closes = result?.indicators?.quote?.[0]?.close || [], adjusted = result?.indicators?.adjclose?.[0]?.adjclose || [];
  const points = timestamps.map((timestamp, index) => ({ date: new Date(timestamp * 1000).toISOString().slice(0, 10), close: Number(closes[index]), adjusted: Number(adjusted[index]) }))
    .filter(point => Number.isFinite(point.close) && point.close > 0);
  if (!points.length) throw new Error(`${ticker} 가격 이력이 없습니다.`);
  marketCache.set(ticker, { expires: Date.now() + 3600000, value: points });
  return points;
}
async function qqqDailyHistory() {
  const cacheKey = 'QQQ:full-daily';
  const cached = marketCache.get(cacheKey);
  if (cached?.value && cached.expires > Date.now()) return cached.value;
  const start = Date.UTC(1999, 2, 10);
  const end = Date.now() + 86400000;
  const chunkMilliseconds = 8 * 365 * 86400000;
  const ranges = [];
  for (let from = start; from < end; from += chunkMilliseconds) ranges.push([from, Math.min(from + chunkMilliseconds, end)]);
  const chunks = [];
  for (const [from, to] of ranges) {
    const period1 = Math.floor(from / 1000), period2 = Math.floor(to / 1000);
    const response = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/QQQ?period1=${period1}&period2=${period2}&interval=1d&events=div%2Csplits`, { headers: { 'user-agent': 'Mozilla/5.0 portfolio-dashboard' } });
    if (!response.ok) throw new Error('QQQ 전체 일봉 이력을 불러오지 못했습니다.');
    const result = (await response.json())?.chart?.result?.[0];
    const timestamps = result?.timestamp || [], quote = result?.indicators?.quote?.[0] || {};
    const rawPoints = timestamps.map((timestamp, index) => ({
      date: new Date(timestamp * 1000).toISOString().slice(0, 10),
      close: Number(quote.close?.[index]),
      high: Number(quote.high?.[index]),
    }));
    const currentPrice = Number(result?.meta?.regularMarketPrice);
    const currentTimestamp = Number(result?.meta?.regularMarketTime);
    const currentDate = Number.isFinite(currentTimestamp) ? new Date(currentTimestamp * 1000).toISOString().slice(0, 10) : null;
    const currentDay = currentDate ? rawPoints.find(point => point.date === currentDate) : null;
    chunks.push({
      points: rawPoints.filter(point => Number.isFinite(point.close) && point.close > 0 && Number.isFinite(point.high) && point.high > 0),
      current: currentDate && Number.isFinite(currentPrice) && currentPrice > 0
        ? { date: currentDate, close: currentPrice, high: Number.isFinite(currentDay?.high) && currentDay.high > 0 ? currentDay.high : currentPrice }
        : null,
    });
  }
  const byDate = new Map(chunks.flatMap(chunk => chunk.points).map(point => [point.date, point]));
  const current = chunks.map(chunk => chunk.current).filter(Boolean).sort((a, b) => a.date.localeCompare(b.date)).at(-1);
  if (current) byDate.set(current.date, current);
  const points = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (!points.length) throw new Error('QQQ 전체 일봉 이력이 없습니다.');
  marketCache.set(cacheKey, { expires: Date.now() + 3600000, value: points });
  return points;
}
export function calculateMarketDrawdown(history, settings = STRATEGY_DEFAULTS) {
  const points = [...history]
    .map(point => ({ date: String(point.date), close: Number(point.close), high: Number(point.high ?? point.close) }))
    .filter(point => point.date && Number.isFinite(point.close) && point.close > 0 && Number.isFinite(point.high) && point.high > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!points.length) return null;
  let peak = -Infinity, peakIndex = 0;
  points.forEach((point, index) => { if (point.high >= peak) { peak = point.high; peakIndex = index; } });
  let minimum = 0, first20 = null, first30 = null;
  for (const point of points.slice(peakIndex)) {
    const drawdown = point.close / peak - 1;
    minimum = Math.min(minimum, drawdown);
    if (!first20 && drawdown <= Number(settings.qqqTrigger1) / 100 + 1e-10) first20 = point.date;
    if (!first30 && drawdown <= Number(settings.qqqTrigger2) / 100 + 1e-10) first30 = point.date;
  }
  const latest = points.at(-1);
  return { peak, peakDate: points[peakIndex].date, current: latest.close / peak - 1, cycleMinimum: minimum, stage: first30 ? 2 : first20 ? 1 : 0, first20, first30, latestPrice: latest.close, latestDate: latest.date, cycleId: `QQQ:${points[peakIndex].date}`, historyStart: points[0].date, historyEnd: latest.date, observations: points.length, peakScope: 'all_available_daily_history', peakBasis: 'daily_high' };
}
export function marketDrawdownTimeline(history, calendarDays = 730) {
  const points = [...history]
    .map(point => ({ date: String(point.date), close: Number(point.close), high: Number(point.high ?? point.close) }))
    .filter(point => point.date && Number.isFinite(point.close) && point.close > 0 && Number.isFinite(point.high) && point.high > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!points.length) return [];
  let peak = -Infinity;
  const timeline = points.map(point => {
    peak = Math.max(peak, point.high);
    return { date: point.date, drawdown: point.close / peak - 1, peak };
  });
  const end = new Date(`${timeline.at(-1).date}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() - calendarDays);
  const cutoff = end.toISOString().slice(0, 10);
  return timeline.filter(point => point.date >= cutoff);
}
async function qqqStrategy(settings = STRATEGY_DEFAULTS) {
  const points = await qqqDailyHistory();
  return { drawdown: calculateMarketDrawdown(points, settings), drawdownHistory: marketDrawdownTimeline(points) };
}
async function linkedStrategyFields(env, input, previous = null) {
  const reason = input.reason || null;
  if (!reason || !['BUY', 'SELL'].includes(input.trade_type)) return { reason, strategy_cycle_id: null, strategy_trigger: null };
  if (previous?.reason === reason && previous.strategy_cycle_id) return { reason, strategy_cycle_id: previous.strategy_cycle_id, strategy_trigger: previous.strategy_trigger };
  if (reason === 'QQQ_DRAWDOWN_1' || reason === 'QQQ_DRAWDOWN_2') {
    const settings = await strategySettings(env) || STRATEGY_DEFAULTS;
    const { drawdown } = await qqqStrategy(settings);
    const required = reason === 'QQQ_DRAWDOWN_1' ? 1 : 2;
    if (drawdown.stage < required) throw new Error('현재 QQQ Drawdown 조건과 거래 사유가 일치하지 않습니다.');
    return { reason, strategy_cycle_id: drawdown.cycleId, strategy_trigger: required === 1 ? 'QQQ_20' : 'QQQ_30' };
  }
  if (reason === 'QLD_REBALANCE') {
    const requestedCycle = typeof input.strategy_cycle_id === 'string' && /^QLD:\d{4}-\d{2}-\d{2}$/.test(input.strategy_cycle_id) ? input.strategy_cycle_id : null;
    return { reason, strategy_cycle_id: requestedCycle || `QLD:${String(input.traded_at).slice(0, 10)}`, strategy_trigger: 'QLD_85' };
  }
  return { reason, strategy_cycle_id: null, strategy_trigger: null };
}

async function api(request, env, url) {
  if (url.pathname === '/api/session') {
    if (request.method === 'GET') return json({ authenticated: await allowed(request, env) });
    if (request.method === 'DELETE') return json({ ok: true }, 200, { 'set-cookie': clear });
    if (request.method !== 'POST') return json({ error: '허용되지 않은 요청입니다.' }, 405);
    const input = await body(request), given = enc.encode(input?.password || ''), expected = enc.encode(env.DASHBOARD_PASSWORD);
    let difference = given.length ^ expected.length;
    for (let index = 0; index < Math.max(given.length, expected.length); index += 1) difference |= (given[index] || 0) ^ (expected[index] || 0);
    if (difference) return json({ error: '비밀번호가 올바르지 않습니다.' }, 401);
    const token = await session(env), headers = { 'set-cookie': cookie(token) };
    return (request.headers.get('accept') || '').includes('text/html') ? new Response(null, { status: 303, headers: { ...headers, location: `/#session=${encodeURIComponent(token)}` } }) : json({ ok: true }, 200, headers);
  }
  if (!await allowed(request, env)) return json({ error: '접근 권한이 없습니다.' }, 401);
  if (url.pathname === '/api/macro/overview' && request.method === 'GET') {
    try { return json(await macroOverview(env), 200, { 'cache-control': 'private, max-age=300' }); }
    catch { return json({ error: '거시경제 지표를 불러오지 못했습니다.' }, 502); }
  }
  if (url.pathname === '/api/macro/series' && request.method === 'GET') {
    const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean);
    const period = url.searchParams.get('period') || '3Y';
    if (!ids.length || ids.length > 3 || ids.some(id => !macroDefinition(id)) || !['1Y', '3Y', '5Y', '10Y'].includes(period)) return json({ error: '비교 지표 또는 기간을 확인하세요.' }, 400);
    try { return json(await macroSeries(env, ids, period), 200, { 'cache-control': 'private, max-age=300' }); }
    catch { return json({ error: '비교 시계열을 불러오지 못했습니다.' }, 502); }
  }
  if (url.pathname === '/api/data' && request.method === 'GET') {
    const [transactionResponse, snapshotResponse, adjustmentResponse] = await Promise.all([
      db(env, `/rest/v1/transactions?select=*&user_id=eq.${env.PORTFOLIO_USER_ID}&order=traded_at.desc`),
      db(env, `/rest/v1/daily_snapshots?select=snapshot_date,total_equity,total_cost,net_contributions,cash_balance,holdings,twr_daily_return,twr_coverage_start&user_id=eq.${env.PORTFOLIO_USER_ID}&order=snapshot_date.asc`),
      db(env, `/rest/v1/settlement_adjustments?select=*&user_id=eq.${env.PORTFOLIO_USER_ID}&order=adjusted_at.desc`),
    ]);
    if (!transactionResponse.ok || !snapshotResponse.ok || !adjustmentResponse.ok) return json({ error: '데이터를 읽지 못했습니다.' }, 502);
    return json({ transactions: await transactionResponse.json(), snapshots: await snapshotResponse.json(), adjustments: await adjustmentResponse.json() });
  }
  if (url.pathname === '/api/settlement-adjustments' && request.method === 'POST') {
    const input = await body(request);
    const expected = Number(input?.expectedBalance), actual = Number(input?.actualBalance);
    if (!Number.isFinite(expected) || !Number.isFinite(actual) || actual < 0 || !adjustmentReasons.has(input?.reason) || String(input?.memo || '').length > 500 || !input?.adjustedAt) return json({ error: '잔액 보정 입력값을 확인하세요.' }, 400);
    const rows = await ledgerRows(env);
    if (!rows) return json({ error: '현재 정산 잔액을 확인하지 못했습니다.' }, 502);
    const current = settlementBalance(rows), amount = actual - current;
    if (Math.abs(current - expected) > 0.005) return json({ error: '입력 중 잔액이 변경되었습니다. 새로고침 후 다시 확인하세요.', currentBalance: current }, 409);
    if (Math.abs(amount) < 0.01) return json({ error: '보정할 차이가 없습니다.' }, 400);
    const flow = contributionDelta(input.reason, amount);
    if (flow) await snapshot(env, { action: 'cash-flow-boundary', cashFlow: flow, occurredAt: input.adjustedAt });
    const response = await db(env, '/rest/v1/rpc/create_settlement_adjustment', { method: 'POST', body: JSON.stringify({ p_user_id: env.PORTFOLIO_USER_ID, p_expected_balance: expected, p_actual_balance: actual, p_adjusted_at: input.adjustedAt, p_reason: input.reason, p_memo: String(input.memo || '') }) });
    if (response.status === 409 || response.status === 400) return json({ error: '입력 중 잔액이 변경되었습니다. 새로고침 후 다시 확인하세요.' }, 409);
    if (!response.ok) return json({ error: '잔액 보정을 저장하지 못했습니다.' }, 502);
    const saved = await response.json();
    await snapshot(env, { action: 'rebuild', from: input.adjustedAt });
    await snapshot(env);
    return json(saved, 201);
  }
  const adjustmentMatch = url.pathname.match(/^\/api\/settlement-adjustments\/([0-9a-f-]{36})\/reverse$/i);
  if (adjustmentMatch && request.method === 'POST') {
    const input = await body(request);
    const response = await db(env, '/rest/v1/rpc/reverse_settlement_adjustment', { method: 'POST', body: JSON.stringify({ p_user_id: env.PORTFOLIO_USER_ID, p_adjustment_id: adjustmentMatch[1], p_adjusted_at: input?.adjustedAt || new Date().toISOString() }) });
    if (response.status === 409 || response.status === 400) return json({ error: '이미 취소되었거나 취소할 수 없는 보정입니다.' }, 409);
    if (!response.ok) return json({ error: '잔액 보정을 취소하지 못했습니다.' }, 502);
    const saved = await response.json();
    await snapshot(env, { action: 'rebuild', from: saved?.adjusted_at || input?.adjustedAt });
    await snapshot(env);
    return json(saved, 201);
  }
  if (url.pathname === '/api/settings' && request.method === 'GET') {
    try { return json({ settings: await strategySettings(env) }); } catch (error) { return json({ error: error.message }, 502); }
  }
  if (url.pathname === '/api/settings' && request.method === 'PUT') {
    const input = await body(request);
    if (!validSettings(input)) return json({ error: '투자전략 설정값을 확인하세요.' }, 400);
    const createOnly = input.createOnly === true;
    const response = await db(env, '/rest/v1/portfolio_strategy_settings?on_conflict=user_id', {
      method: 'POST', headers: { Prefer: `${createOnly ? 'resolution=ignore-duplicates' : 'resolution=merge-duplicates'},return=representation` },
      body: JSON.stringify({ user_id: env.PORTFOLIO_USER_ID, ...settingsToRow(input), updated_at: new Date().toISOString() }),
    });
    if (!response.ok) return json({ error: '투자전략을 저장하지 못했습니다.' }, 502);
    const saved = settingsFromRow((await response.json())[0]);
    if (saved) return json({ settings: saved });
    try { return json({ settings: await strategySettings(env) }); } catch { return json({ error: '투자전략을 확인하지 못했습니다.' }, 502); }
  }
  if (url.pathname === '/api/strategy' && request.method === 'GET') {
    try { return json(await qqqStrategy(await strategySettings(env) || STRATEGY_DEFAULTS)); } catch { return json({ drawdown: null }); }
  }
  if (url.pathname === '/api/benchmark' && request.method === 'GET') {
    try {
      const history = await marketHistory('QQQ');
      const adjustedAvailable = history.some(point => Number.isFinite(point.adjusted) && point.adjusted > 0);
      return json({
        basis: adjustedAvailable ? 'adjusted_close' : 'close',
        points: history.filter(point => !adjustedAvailable || (Number.isFinite(point.adjusted) && point.adjusted > 0))
          .map(point => ({ date: point.date, value: adjustedAvailable ? point.adjusted : point.close })),
      });
    } catch { return json({ basis: null, points: [], error: 'QQQ 벤치마크를 불러오지 못했습니다.' }, 502); }
  }
  if (url.pathname === '/api/market-history' && request.method === 'POST') {
    const input = await body(request);
    const tickers = [...new Set(Array.isArray(input?.tickers) ? input.tickers.filter(ticker => ['QQQ', 'QLD', 'SGOV'].includes(ticker)) : [])].slice(0, 3);
    if (!tickers.length) return json({ error: '지원되는 ETF를 선택하세요.' }, 400);
    try {
      const entries = await Promise.all(tickers.map(async ticker => {
        const history = await marketHistory(ticker);
        const adjusted = history.some(point => Number.isFinite(point.adjusted) && point.adjusted > 0);
        return [ticker, history.filter(point => !adjusted || (Number.isFinite(point.adjusted) && point.adjusted > 0)).map(point => ({ date: point.date, value: adjusted ? point.adjusted : point.close }))];
      }));
      return json({ histories: Object.fromEntries(entries), source: 'Yahoo Finance', fetchedAt: new Date().toISOString(), adjustedPrices: true });
    } catch (error) { return json({ error: error.message }, 502); }
  }
  if (url.pathname === '/api/quotes' && request.method === 'POST') {
    const input = await body(request), tickers = [...new Set(Array.isArray(input?.tickers) ? input.tickers.filter(ticker => typeof ticker === 'string' && /^[A-Z.]{1,15}$/i.test(ticker)).map(ticker => ticker.toUpperCase()) : [])];
    if (!tickers.length) return json({ quotes: [], fetchedAt: new Date().toISOString() });
    const response = await db(env, '/functions/v1/market-quotes', { method: 'POST', body: JSON.stringify({ tickers }) });
    if (!response.ok) return json({ error: '시세를 불러오지 못했습니다.' }, 502);
    return new Response(await response.text(), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
  if (url.pathname === '/api/transactions' && request.method === 'POST') {
    const input = await body(request);
    if (!valid(input)) return json({ error: '거래 입력값을 확인하세요.' }, 400);
    input.ticker = input.ticker.toUpperCase();
    if (input.trade_type === 'BUY' && !['NEW_CAPITAL', 'SETTLEMENT'].includes(input.funding_source)) return json({ error: '매수 자금 구분을 확인하세요.' }, 400);
    const ledgerError = await validateAgainstLedger(env, input);
    if (ledgerError) return json({ error: ledgerError }, 400);
    let strategyFields;
    try { strategyFields = await linkedStrategyFields(env, input); } catch (error) { return json({ error: error.message }, 400); }
    const isNewCapital = input.trade_type === 'BUY' && input.funding_source === 'NEW_CAPITAL';
    if (isNewCapital) await snapshot(env, { action: 'cash-flow-boundary', cashFlow: Number(input.amount), occurredAt: input.traded_at });
    const buyId = crypto.randomUUID();
    const transaction = { ...input, ...strategyFields, id: buyId, user_id: env.PORTFOLIO_USER_ID, fee: 0, memo: String(input.memo || '') };
    delete transaction.funding_source;
    const records = isNewCapital ? [{
      id: crypto.randomUUID(), user_id: env.PORTFOLIO_USER_ID, traded_at: input.traded_at, trade_type: 'DEPOSIT', ticker: 'CASH',
      quantity: 0, price: Number(input.amount), amount: Number(input.amount), fee: 0, reason: null, strategy_cycle_id: null, strategy_trigger: null,
      memo: `AUTO_FUND:${buyId}`,
    }, transaction] : [transaction];
    const response = await db(env, '/rest/v1/transactions', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(records) });
    if (!response.ok) return json({ error: '거래를 저장하지 못했습니다.' }, 502);
    const saved = await response.json(), snapshotUpdated = await snapshot(env);
    return json(Array.isArray(saved) ? saved.find(row => row.id === buyId) || saved.at(-1) : saved, 201, { 'x-snapshot-updated': String(snapshotUpdated) });
  }
  const match = url.pathname.match(/^\/api\/transactions\/([0-9a-f-]{36})$/i);
  if (match && request.method === 'PATCH') {
    const input = await body(request);
    if (!valid(input)) return json({ error: '거래 입력값을 확인하세요.' }, 400);
    input.ticker = input.ticker.toUpperCase();
    const ledgerError = await validateAgainstLedger(env, input, match[1]);
    if (ledgerError) return json({ error: ledgerError }, 400);
    const existing = await db(env, `/rest/v1/transactions?select=traded_at,reason,strategy_cycle_id,strategy_trigger&id=eq.${match[1]}&user_id=eq.${env.PORTFOLIO_USER_ID}&limit=1`);
    const previous = existing.ok ? (await existing.json())[0] : null;
    let strategyFields;
    try { strategyFields = await linkedStrategyFields(env, input, previous); } catch (error) { return json({ error: error.message }, 400); }
    const response = await db(env, `/rest/v1/transactions?id=eq.${match[1]}&user_id=eq.${env.PORTFOLIO_USER_ID}`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ ...input, ...strategyFields, memo: String(input.memo || '') }) });
    if (!response.ok) return json({ error: '거래를 수정하지 못했습니다.' }, 502);
    const autoFundPath = `/rest/v1/transactions?user_id=eq.${env.PORTFOLIO_USER_ID}&memo=eq.${encodeURIComponent(`AUTO_FUND:${match[1]}`)}`;
    if (input.trade_type === 'BUY') await db(env, autoFundPath, { method: 'PATCH', body: JSON.stringify({ traded_at: input.traded_at, price: Number(input.amount), amount: Number(input.amount), fee: 0 }) });
    else await db(env, autoFundPath, { method: 'DELETE' });
    await snapshot(env, { action: 'rebuild', from: [previous?.traded_at, input.traded_at].filter(Boolean).sort()[0] });
    return new Response(await response.text(), { headers: { 'content-type': 'application/json' } });
  }
  if (match && request.method === 'DELETE') {
    const existing = await db(env, `/rest/v1/transactions?select=traded_at&id=eq.${match[1]}&user_id=eq.${env.PORTFOLIO_USER_ID}&limit=1`);
    const previous = existing.ok ? (await existing.json())[0] : null;
    const response = await db(env, `/rest/v1/transactions?id=eq.${match[1]}&user_id=eq.${env.PORTFOLIO_USER_ID}`, { method: 'DELETE' });
    if (!response.ok) return json({ error: '거래를 삭제하지 못했습니다.' }, 502);
    await db(env, `/rest/v1/transactions?user_id=eq.${env.PORTFOLIO_USER_ID}&memo=eq.${encodeURIComponent(`AUTO_FUND:${match[1]}`)}`, { method: 'DELETE' });
    await snapshot(env, { action: 'rebuild', from: previous?.traded_at });
    return new Response(null, { status: 204 });
  }
  return json({ error: '찾을 수 없는 요청입니다.' }, 404);
}

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/__health') return new Response('ok', { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
    if (url.pathname.startsWith('/api/')) return api(request, env, url);
    return staticAsset(url.pathname) || new Response('찾을 수 없습니다.', { status: 404 });
  },
};
