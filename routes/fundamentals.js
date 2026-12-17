// /api/fundamentals — latest actual macro data from FRED.
// This is an observations feed, not a consensus calendar: FRED does not supply
// market forecasts for these series.
const express = require('express');
const { fetchJson } = require('../lib/market-cache');
const engine = require('../lib/engine');
const router = express.Router();

const SERIES = {
  fedFundsRate: { id: 'FEDFUNDS', label: 'نرخ بهره فدرال رزرو', unit: '%' },
  unemploymentRate: { id: 'UNRATE', label: 'نرخ بیکاری', unit: '%' },
  cpi: { id: 'CPIAUCSL', label: 'CPI (شاخص)', unit: 'index', yoy: true },
  coreCpi: { id: 'CPILFESL', label: 'Core CPI (شاخص)', unit: 'index', yoy: true },
  pce: { id: 'PCEPI', label: 'PCE (شاخص)', unit: 'index', yoy: true },
  corePce: { id: 'PCEPILFE', label: 'Core PCE (شاخص)', unit: 'index', yoy: true },
  ppi: { id: 'PPIACO', label: 'PPI (شاخص)', unit: 'index', yoy: true },
  corePpi: { id: 'WPSFD4', label: 'Core PPI / Final Demand less Food & Energy', unit: 'index', yoy: true },
  nonfarmPayroll: { id: 'PAYEMS', label: 'اشتغال غیرکشاورزی', unit: 'thousand' },
  tenYearYield: { id: 'DGS10', label: 'بازده اوراق ۱۰ ساله آمریکا', unit: '%' },
  broadDollarIndex: { id: 'DTWEXBGS', label: 'شاخص گسترده دلار آمریکا (جایگزین DXY، نه خود DXY)', unit: 'index' },
  brent: { id: 'DCOILBRENTEU', label: 'نفت برنت', unit: 'USD/barrel' },
  wageGrowth: { id: 'CES0500000003', label: 'Average Hourly Earnings (Private)', unit: 'USD/hour', yoy: true }
};

async function fetchSeries(spec) {
  const key = process.env.FRED_API_KEY;
  const limit = spec.yoy ? 14 : 8;
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${spec.id}&api_key=${key}&file_type=json&sort_order=desc&limit=${limit}`;
  const result = await fetchJson(`fred:${spec.id}:${limit}`, url, 60 * 60 * 1000, 10000);
  const observations = result.data?.observations;
  return Array.isArray(observations) ? observations.filter(o => o.value !== '.' && Number.isFinite(Number(o.value))) : [];
}

function yearOverYear(obs) {
  if (!obs || obs.length < 14) return null;
  const baseNow = Number(obs[12].value), basePrev = Number(obs[13].value);
  if (!(baseNow > 0) || !(basePrev > 0)) return null;
  return {
    current: Number(((Number(obs[0].value) / baseNow - 1) * 100).toFixed(3)),
    previous: Number(((Number(obs[1].value) / basePrev - 1) * 100).toFixed(3))
  };
}

router.get('/', async (req, res) => {
  if (!process.env.FRED_API_KEY) return res.json({ status: 'UNAVAILABLE', error: 'no-api-key-configured', indicators: {}, fundamental: null });
  try {
    const keys = Object.keys(SERIES);
    const results = await Promise.all(keys.map(async key => {
      try { return await fetchSeries(SERIES[key]); }
      catch (_) { return []; }
    }));
    const indicators = {};
    let anySuccess = false;
    keys.forEach((key, i) => {
      const spec = SERIES[key], obs = results[i];
      if (!obs.length) { indicators[key] = { status: 'UNAVAILABLE', label: spec.label }; return; }
      anySuccess = true;
      const latest = Number(obs[0].value), previous = obs[1] ? Number(obs[1].value) : null;
      indicators[key] = {
        status: 'LIVE', label: spec.label, unit: spec.unit,
        value: latest, date: obs[0].date,
        previousValue: previous, previousDate: obs[1]?.date || null,
        change: previous != null ? Number((latest - previous).toFixed(4)) : null,
        ...(spec.yoy ? { yoy: yearOverYear(obs) } : {})
      };
    });
    if (!anySuccess) return res.json({ status: 'UNAVAILABLE', error: 'all-series-failed', indicators, fundamental: null });
    const fundamental = await engine.fetchFundamental();
    return res.json({ status: 'LIVE', source: 'FRED', fetchedAt: new Date().toISOString(), forecastAvailable: false, indicators, fundamental });
  } catch (_) {
    return res.json({ status: 'UNAVAILABLE', error: 'proxy-exception', indicators: {}, fundamental: null });
  }
});

module.exports = router;
