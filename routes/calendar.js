// /api/calendar — latest actual macroeconomic observations from Alpha Vantage.
// This endpoint is NOT an event calendar: Alpha Vantage's economic indicators do
// not provide consensus forecasts or a reliable schedule of future releases.
const express = require('express');
const fetch = require('node-fetch');
const router = express.Router();

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const INDICATORS = {
  CPI: { label: 'CPI', fn: 'CPI', interval: 'monthly' },
  INFLATION: { label: 'Inflation', fn: 'INFLATION', interval: 'annual' },
  FEDERAL_FUNDS_RATE: { label: 'Federal Funds Rate', fn: 'FEDERAL_FUNDS_RATE', interval: 'monthly' },
  UNEMPLOYMENT: { label: 'Unemployment', fn: 'UNEMPLOYMENT', interval: 'monthly' },
  NONFARM_PAYROLL: { label: 'Nonfarm Payroll', fn: 'NONFARM_PAYROLL', interval: 'monthly' }
};
let cache = { data: null, fetchedAt: 0 };
let refreshPromise = null;

function jalaliDate(dateString) {
  if (!dateString) return null;
  const d = new Date(`${dateString}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  try { return new Intl.DateTimeFormat('fa-IR-u-ca-persian', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC' }).format(d); }
  catch (_) { return null; }
}

async function fetchIndicator(apiKey, key, spec) {
  const url = `https://www.alphavantage.co/query?function=${encodeURIComponent(spec.fn)}&interval=${encodeURIComponent(spec.interval)}&apikey=${encodeURIComponent(apiKey)}`;
  const response = await fetch(url, { timeout: 10000 });
  if (!response.ok) throw new Error(`provider-http-${response.status}`);
  const body = await response.json();
  if (body.Note || body.Information || body['Error Message']) throw new Error(body.Note || body.Information || body['Error Message']);
  const rows = Array.isArray(body.data) ? body.data.filter(x => x && x.value != null && x.value !== '.' && Number.isFinite(Number(x.value))) : [];
  if (!rows.length) return { status: 'UNAVAILABLE', label: spec.label, actual: null, previous: null, forecast: null };
  const latest = rows[0], previous = rows[1] || null;
  return {
    status: 'LIVE', label: spec.label,
    actual: Number(latest.value), actualDate: latest.date, actualJalaliDate: jalaliDate(latest.date),
    previous: previous ? Number(previous.value) : null,
    previousDate: previous?.date || null,
    forecast: null,
    change: previous ? Number((Number(latest.value) - Number(previous.value)).toFixed(4)) : null,
    source: 'Alpha Vantage'
  };
}

async function refresh(apiKey) {
  const entries = await Promise.all(Object.entries(INDICATORS).map(async ([key, spec]) => {
    try { return [key, await fetchIndicator(apiKey, key, spec)]; }
    catch (error) { return [key, { status: 'UNAVAILABLE', label: spec.label, actual: null, previous: null, forecast: null, error: 'provider-unavailable' }]; }
  }));
  const indicators = Object.fromEntries(entries);
  const liveCount = Object.values(indicators).filter(x => x.status === 'LIVE').length;
  if (!liveCount) {
    if (cache.data) return { ...cache.data, stale: true, warning: 'refresh-failed-using-last-successful-data' };
    return { status: 'UNAVAILABLE', source: 'Alpha Vantage', fetchedAt: null, stale: false, indicators, events: [], warning: 'no-indicator-data-available' };
  }
  const data = {
    status: liveCount === Object.keys(INDICATORS).length ? 'LIVE' : 'PARTIAL',
    source: 'Alpha Vantage', fetchedAt: new Date().toISOString(), stale: false,
    note: 'این خروجی آخرین مقادیر منتشرشده است، نه تقویم رویدادهای آینده؛ Forecast در این منبع ارائه نمی‌شود.',
    indicators,
    events: Object.entries(indicators).filter(([, v]) => v.status === 'LIVE').map(([key, v]) => ({
      indicator: key, name: v.label, date: v.actualDate, jalaliDate: v.actualJalaliDate,
      actual: v.actual, previous: v.previous, forecast: null, source: v.source
    }))
  };
  cache = { data, fetchedAt: Date.now() };
  return data;
}

router.get('/', async (req, res) => {
  const apiKey = process.env.ECONOMIC_CALENDAR_API_KEY || process.env.ALPHAVANTAGE_API_KEY;
  if (!apiKey) return res.json({ status: 'UNAVAILABLE', error: 'no-api-key-configured', source: 'Alpha Vantage', indicators: {}, events: [] });
  if (cache.data && Date.now() - cache.fetchedAt < CACHE_TTL_MS) return res.json({ ...cache.data, cached: true });
  try {
    if (!refreshPromise) refreshPromise = refresh(apiKey).finally(() => { refreshPromise = null; });
    const data = await refreshPromise;
    return res.json({ ...data, cached: false });
  } catch (_) {
    if (cache.data) return res.json({ ...cache.data, stale: true, warning: 'refresh-failed-using-last-successful-data' });
    return res.status(503).json({ status: 'UNAVAILABLE', error: 'calendar-provider-unavailable', indicators: {}, events: [] });
  }
});

module.exports = router;
