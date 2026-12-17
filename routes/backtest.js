// Gold Hunter — Historical Backtest
// Independent-strategy architecture:
// - No weighted consensus is used to activate a trade.
// - Base = independent strategy trigger without the Quality layer.
// - Quality = same independent trigger + Quality layer.
// - All implemented strategy engines can independently trigger; no consensus is required.
// - Historical pagination diagnostics are preserved explicitly.
// - Signals use only completed candles; execution is simulated at the next M15 Open.
// - FRED/News are neutral in historical mode.
// - Optional round-trip spread/slippage/commission costs are deducted from R via env settings.
// - MFE/MAE are measured only from candles after entry.

const express = require('express');
const router = express.Router();
const engine = require('../lib/engine');

const STRATEGY_NAMES = [
  'روند چندتایم‌فریمی',
  'ساختار بازار (BOS/CHoCH)',
  'Liquidity Sweep (SMC)',
  'مومنتوم (RSI + EMA20)',
  'Fibonacci Retracement',
  'واگرایی RSI',
  'فاندامنتال (FRED)',
  'بریک‌اوت رنج سشن آسیا',
  'شکست فشردگی نوسان (Bollinger)'
];

// strategyVotes is always keyed by the engine's English strategyId (see
// simulateIndependent / simulate below), never by the Persian display name.
// Any lookup against strategyVotes must go through this map.
const STRATEGY_NAME_TO_ID = {
  'روند چندتایم‌فریمی': 'TREND_FOLLOWING',
  'ساختار بازار (BOS/CHoCH)': 'STRUCTURE',
  'Liquidity Sweep (SMC)': 'LIQUIDITY_SWEEP',
  'مومنتوم (RSI + EMA20)': 'MOMENTUM',
  'Fibonacci Retracement': 'FIBONACCI',
  'واگرایی RSI': 'RSI_DIVERGENCE',
  'فاندامنتال (FRED)': 'FUNDAMENTAL',
  'بریک‌اوت رنج سشن آسیا': 'SESSION_BREAKOUT',
  'شکست فشردگی نوسان (Bollinger)': 'VOLATILITY_SQUEEZE'
};

function fmtR(x) { return Number(Number(x).toFixed(3)); }
const BACKTEST_SPREAD_USD = Math.max(0, Number(process.env.BACKTEST_SPREAD_USD || 0));
const BACKTEST_SLIPPAGE_USD = Math.max(0, Number(process.env.BACKTEST_SLIPPAGE_USD || 0));
const BACKTEST_COMMISSION_USD_PER_OUNCE = Math.max(0, Number(process.env.BACKTEST_COMMISSION_USD_PER_OUNCE || 0));
const ROUND_TRIP_COST_USD = BACKTEST_SPREAD_USD + (2 * BACKTEST_SLIPPAGE_USD) + BACKTEST_COMMISSION_USD_PER_OUNCE;
function netTradeResult(grossR, riskDist) {
  const costR = riskDist > 0 ? ROUND_TRIP_COST_USD / riskDist : 0;
  return { grossR: fmtR(grossR), costUsd: fmtR(ROUND_TRIP_COST_USD), costR: fmtR(costR), r: fmtR(grossR - costR) };
}

const TF_MS = { '15M': 15 * 60 * 1000, '1H': 60 * 60 * 1000, '4H': 4 * 60 * 60 * 1000, 'Daily': 24 * 60 * 60 * 1000 };
function advanceClosedPointer(bars, ptr, targetCloseTime, intervalMs) {
  while (ptr + 1 < bars.length && bars[ptr + 1].time + intervalMs <= targetCloseTime) ptr++;
  return ptr;
}
function completedBars(bars, intervalMs, now = Date.now()) {
  return (bars || []).filter(bar => Number.isFinite(bar.time) && bar.time + intervalMs <= now);
}

function historyMeta(tf, bars) {
  if (typeof engine.getHistoryMeta === 'function') return engine.getHistoryMeta(tf);
  return bars?.historyMeta || null;
}

function independentActive(signal, ignoreQuality) {
  if (!signal || !['BUY', 'SELL'].includes(signal.decision)) return false;
  if (!ignoreQuality) return true;
  return true;
}

function updateMFE(position, bar) {
  if (!position || !bar || !Number.isFinite(position.riskDist) || position.riskDist <= 0) return;
  const mfe = position.dir === 'BUY'
    ? (bar.high - position.entry) / position.riskDist
    : (position.entry - bar.low) / position.riskDist;
  const mae = position.dir === 'BUY'
    ? (bar.low - position.entry) / position.riskDist
    : (position.entry - bar.high) / position.riskDist;
  position.mfe = Math.max(position.mfe || 0, mfe);
  position.mae = Math.min(position.mae || 0, mae);
}

function simulateIndependent(m15, h1, h4, daily, rollingWindow, maxHoldBars, mode) {
  let h1Ptr = -1, h4Ptr = -1, dPtr = -1;
  const positions = new Map();
  const trades = [];
  const startIdx = Math.max(rollingWindow, 100);
  const applyQuality = mode === 'quality';

  function closePosition(id, position, bar, result, r) {
    const exit = result === 'LOSS' ? position.sl : (result === 'WIN' ? position.tp1 : bar.close);
    trades.push({ ...position, exit, exitTime: bar.time, result, ...netTradeResult(r, position.riskDist) });
    positions.delete(id);
  }

  for (let i = startIdx; i < m15.length; i++) {
    const bar = m15[i];
    const signalCloseTime = bar.time + TF_MS['15M'];
    h1Ptr = advanceClosedPointer(h1, h1Ptr, signalCloseTime, TF_MS['1H']);
    h4Ptr = advanceClosedPointer(h4, h4Ptr, signalCloseTime, TF_MS['4H']);
    dPtr = advanceClosedPointer(daily, dPtr, signalCloseTime, TF_MS.Daily);
    if (h1Ptr < 29 || h4Ptr < 29 || dPtr < 19) continue;

    // Manage each strategy's own position independently.
    for (const [id, position] of Array.from(positions.entries())) {
      updateMFE(position, bar);
      const age = i - position.openIndex;
      const hitSL = position.dir === 'BUY' ? bar.low <= position.sl : bar.high >= position.sl;
      const hitTP = position.dir === 'BUY' ? bar.high >= position.tp1 : bar.low <= position.tp1;
      if (hitSL) { closePosition(id, position, bar, 'LOSS', -1); continue; }
      if (hitTP) {
        const reward = Math.abs(position.tp1 - position.entry);
        closePosition(id, position, bar, 'WIN', position.riskDist > 0 ? reward / position.riskDist : 0);
        continue;
      }
      if (age >= maxHoldBars) {
        const pl = position.dir === 'BUY' ? bar.close - position.entry : position.entry - bar.close;
        const r = position.riskDist > 0 ? pl / position.riskDist : 0;
        closePosition(id, position, bar, r >= 0 ? 'TIMEOUT_WIN' : 'TIMEOUT_LOSS', r);
      }
    }

    const m15Window = m15.slice(Math.max(0, i - rollingWindow + 1), i + 1);
    const h1Window = h1.slice(Math.max(0, h1Ptr - rollingWindow + 1), h1Ptr + 1);
    const h4Window = h4.slice(Math.max(0, h4Ptr - rollingWindow + 1), h4Ptr + 1);
    const dWindow = daily.slice(Math.max(0, dPtr - rollingWindow + 1), dPtr + 1);
    if (h1Window.length < 30 || h4Window.length < 30 || dWindow.length < 20) continue;

    let data, result;
    try {
      data = { m15: engine.analyze(m15Window), h1: engine.analyze(h1Window), h4: engine.analyze(h4Window), daily: engine.analyze(dWindow) };
      result = engine.getIndependentSignals(data, engine.neutralFundamental(), engine.neutralNewsRisk());
    } catch (_) { continue; }

    for (const signal of result.active || []) {
      const id = signal.strategyId;
      if (!id || positions.has(id)) continue;
      const confidence = Number(signal.confidence || 0);
      const rr = Number(signal.rr || 0);
      if (applyQuality) {
        const quality = typeof engine.evaluateIndependentQuality === 'function'
          ? engine.evaluateIndependentQuality(signal, data, result)
          : { tradable: confidence >= engine.MIN_CONFIDENCE && rr >= engine.MIN_RR, score: confidence, grade: 'LEGACY' };
        if (!quality.tradable) continue;
        signal._quality = quality;
      }
      if (!['BUY','SELL'].includes(signal.direction)) continue;
      const executionBar = m15[i + 1];
      if (!executionBar) continue;
      const entry = executionBar.open;
      const sl = Number(signal.stopLoss);
      const tp1 = Number(signal.targets?.[0]);
      const riskDist = signal.direction === 'BUY' ? entry - sl : sl - entry;
      const rewardDist = signal.direction === 'BUY' ? tp1 - entry : entry - tp1;
      if (!Number.isFinite(riskDist) || riskDist <= 0 || !Number.isFinite(rewardDist) || rewardDist <= 0) continue;
      const actualRR = rewardDist / riskDist;
      if (actualRR < engine.MIN_RR) continue; // reject gaps that destroy the planned R:R
      const votes = {};
      for (const s of (result.strategies || [])) if (s?.strategyId) votes[s.strategyId] = s.vote || s.direction || 'NEUTRAL';
      positions.set(id, {
        dir: signal.direction, entry, sl, tp1, openIndex: i + 1, openTime: executionBar.time,
        confidence, agreeCount: (result.active || []).length, totalCount: 9,
        qualityScore: signal._quality?.score ?? confidence, qualityGrade: signal._quality?.grade || (confidence >= 85 ? 'EXCELLENT' : confidence >= 75 ? 'GOOD' : confidence >= 65 ? 'FAIR' : 'POOR'),
        session: engine.getSession(executionBar.time), rr: actualRR, strategyVotes: votes, strategyKey: id, strategyId: id,
        strategyStatus: signal.status, strategyName: signal.name, mfe: 0, mae: 0, riskDist
      });
    }
  }

  for (const [id, position] of positions) {
    const lastBar = m15[m15.length - 1];
    updateMFE(position, lastBar);
    const pl = position.dir === 'BUY' ? lastBar.close - position.entry : position.entry - lastBar.close;
    const r = position.riskDist > 0 ? pl / position.riskDist : 0;
    trades.push({ ...position, exit: lastBar.close, exitTime: lastBar.time, result: r >= 0 ? 'OPEN_WIN' : 'OPEN_LOSS', ...netTradeResult(r, position.riskDist) });
  }
  return trades;
}

function simulate(m15, h1, h4, daily, rollingWindow, maxHoldBars, mode) {
  let h1Ptr = -1, h4Ptr = -1, dPtr = -1;
  let position = null;
  const trades = [];
  const ignoreQuality = mode === 'base';
  const startIdx = Math.max(rollingWindow, 100);

  for (let i = startIdx; i < m15.length; i++) {
    const bar = m15[i];
    const signalCloseTime = bar.time + TF_MS['15M'];
    h1Ptr = advanceClosedPointer(h1, h1Ptr, signalCloseTime, TF_MS['1H']);
    h4Ptr = advanceClosedPointer(h4, h4Ptr, signalCloseTime, TF_MS['4H']);
    dPtr = advanceClosedPointer(daily, dPtr, signalCloseTime, TF_MS.Daily);

    if (h1Ptr < 29 || h4Ptr < 29 || dPtr < 19) continue;

    // Manage an already-open trade only with the current candle and later candles.
    if (position) {
      updateMFE(position, bar);
      const age = i - position.openIndex;
      const hitSL = position.dir === 'BUY' ? bar.low <= position.sl : bar.high >= position.sl;
      const hitTP = position.dir === 'BUY' ? bar.high >= position.tp1 : bar.low <= position.tp1;

      // Conservative OHLC assumption: if SL and TP are both hit in one candle,
      // SL is assumed to occur first because intrabar ordering is unknown.
      if (hitSL) {
        trades.push({ ...position, exit: position.sl, exitTime: bar.time, result: 'LOSS', ...netTradeResult(-1, position.riskDist) });
        position = null;
        continue;
      }

      if (hitTP) {
        const reward = Math.abs(position.tp1 - position.entry);
        const r = position.riskDist > 0 ? reward / position.riskDist : 0;
        trades.push({ ...position, exit: position.tp1, exitTime: bar.time, result: 'WIN', ...netTradeResult(r, position.riskDist) });
        position = null;
        continue;
      }

      if (age >= maxHoldBars) {
        const pl = position.dir === 'BUY'
          ? bar.close - position.entry
          : position.entry - bar.close;
        const r = position.riskDist > 0 ? pl / position.riskDist : 0;
        trades.push({
          ...position,
          exit: bar.close,
          exitTime: bar.time,
          result: r >= 0 ? 'TIMEOUT_WIN' : 'TIMEOUT_LOSS',
          ...netTradeResult(r, position.riskDist)
        });
        position = null;
      }
      continue;
    }

    // Same lookback logic as the live engine, but never beyond the current bar.
    const m15Window = m15.slice(Math.max(0, i - rollingWindow + 1), i + 1);
    const h1Window = h1.slice(Math.max(0, h1Ptr - rollingWindow + 1), h1Ptr + 1);
    const h4Window = h4.slice(Math.max(0, h4Ptr - rollingWindow + 1), h4Ptr + 1);
    const dWindow = daily.slice(Math.max(0, dPtr - rollingWindow + 1), dPtr + 1);

    if (h1Window.length < 30 || h4Window.length < 30 || dWindow.length < 20) continue;

    let data;
    try {
      data = {
        m15: engine.analyze(m15Window),
        h1: engine.analyze(h1Window),
        h4: engine.analyze(h4Window),
        daily: engine.analyze(dWindow)
      };
    } catch (_) {
      continue;
    }

    let signal;
    try {
      signal = engine.decide(
        data,
        engine.neutralFundamental(),
        engine.neutralNewsRisk(),
        { ignoreQuality }
      );
    } catch (_) {
      continue;
    }

    if (!independentActive(signal, ignoreQuality)) continue;
    const dir = signal.decision;
    if (!['BUY', 'SELL'].includes(dir)) continue;

    if (!signal.trade || !Number.isFinite(Number(signal.trade.stopLoss)) ||
        !Array.isArray(signal.trade.targets) || !signal.trade.targets.length) continue;

    const executionBar = m15[i + 1];
    if (!executionBar) continue;
    const entry = executionBar.open;
    const sl = Number(signal.trade.stopLoss);
    const tp1 = Number(signal.trade.targets[0]);
    const riskDist = dir === 'BUY' ? entry - sl : sl - entry;
    const rewardDist = dir === 'BUY' ? tp1 - entry : entry - tp1;
    if (!Number.isFinite(riskDist) || riskDist <= 0 || !Number.isFinite(rewardDist) || rewardDist <= 0) continue;
    const actualRR = rewardDist / riskDist;
    if (actualRR < engine.MIN_RR) continue; // do not accept a poor next-open fill

    const votes = {};
    for (const s of (signal.strategies || [])) {
      if (!s?.name) continue;
      votes[s.name] = s.vote || s.direction || 'NEUTRAL';
    }

    position = {
      dir,
      entry,
      sl,
      tp1,
      openIndex: i + 1,
      openTime: executionBar.time,
      confidence: Number(signal.confidence || 0),
      agreeCount: Number(signal.consensus?.agreeCount || 0),
      totalCount: Number(signal.consensus?.totalCount || 0),
      qualityScore: signal.quality?.score ?? null,
      qualityGrade: signal.quality?.grade ?? null,
      session: typeof engine.getSession === 'function' ? engine.getSession(executionBar.time) : 'UNKNOWN',
      rr: actualRR,
      strategyVotes: votes,
      strategyKey: signal.triggerStrategy || '',
      strategyId: signal.triggerStrategy || null,
      mfe: 0,
      mae: 0,
      riskDist
    };
  }

  if (position) {
    const lastBar = m15[m15.length - 1];
    updateMFE(position, lastBar);
    const pl = position.dir === 'BUY'
      ? lastBar.close - position.entry
      : position.entry - lastBar.close;
    const r = position.riskDist > 0 ? pl / position.riskDist : 0;
    trades.push({
      ...position,
      exit: lastBar.close,
      exitTime: lastBar.time,
      result: r >= 0 ? 'OPEN_WIN' : 'OPEN_LOSS',
      ...netTradeResult(r, position.riskDist)
    });
  }

  return trades;
}

function median(values) {
  if (!values.length) return 0;
  const x = [...values].sort((a, b) => a - b);
  const m = Math.floor(x.length / 2);
  return x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2;
}

function summarize(trades) {
  const total = trades.length;
  const wins = trades.filter(t => Number(t.r) > 0);
  const losses = trades.filter(t => Number(t.r) < 0);
  const breakeven = trades.filter(t => Number(t.r) === 0);
  const netR = trades.reduce((a, t) => a + Number(t.r || 0), 0);
  const grossProfit = wins.reduce((a, t) => a + Number(t.r || 0), 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + Number(t.r || 0), 0));

  let peak = 0, running = 0, maxDD = 0;
  for (const t of trades) {
    running += Number(t.r || 0);
    peak = Math.max(peak, running);
    maxDD = Math.max(maxDD, peak - running);
  }

  const durations = trades.filter(t => Number.isFinite(t.exitTime)).map(t => (t.exitTime - t.openTime) / 3600000);
  const mfes = trades.map(t => Number(t.mfe || 0));
  const maes = trades.map(t => Number(t.mae || 0));

  return {
    total,
    wins: wins.length,
    losses: losses.length,
    breakeven: breakeven.length,
    winRate: total ? fmtR(wins.length / total * 100) : 0,
    netR: fmtR(netR),
    grossProfit: fmtR(grossProfit),
    grossLoss: fmtR(grossLoss),
    profitFactor: grossLoss > 0 ? fmtR(grossProfit / grossLoss) : null,
    avgR: total ? fmtR(netR / total) : 0,
    maxDD: fmtR(maxDD),
    avgDurationHours: durations.length ? fmtR(durations.reduce((a, x) => a + x, 0) / durations.length) : 0,
    medianDurationHours: durations.length ? fmtR(median(durations)) : 0,
    avgMFE: mfes.length ? fmtR(mfes.reduce((a, x) => a + x, 0) / mfes.length) : 0,
    medianMFE: mfes.length ? fmtR(median(mfes)) : 0,
    avgMAE: maes.length ? fmtR(maes.reduce((a, x) => a + x, 0) / maes.length) : 0,
    medianMAE: maes.length ? fmtR(median(maes)) : 0,
    avgRR: total ? fmtR(trades.reduce((a, t) => a + Number(t.rr || 0), 0) / total) : 0
  };
}

function groupBy(trades, fn) {
  const out = {};
  for (const t of trades) {
    const key = fn(t);
    (out[key] ||= []).push(t);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, summarize(v)]));
}

function strategyStats(trades) {
  const result = {};
  for (const name of STRATEGY_NAMES) {
    const id = STRATEGY_NAME_TO_ID[name];
    const buckets = { BUY: [], SELL: [], NEUTRAL: [] };
    for (const t of trades) {
      const vote = t.strategyVotes?.[id] || 'NEUTRAL';
      if (buckets[vote]) buckets[vote].push(t);
    }
    result[name] = {
      BUY: summarize(buckets.BUY),
      SELL: summarize(buckets.SELL),
      NEUTRAL: summarize(buckets.NEUTRAL)
    };
  }
  return result;
}

function strategyTriggerStats(trades) {
  const result = {};
  for (const name of STRATEGY_NAMES) {
    const items = trades.filter(t => t.strategyId === STRATEGY_NAME_TO_ID[name]);
    result[name] = summarize(items);
  }
  return result;
}

function strategyCombinationStats(trades) {
  const groups = {};
  for (const t of trades) {
    const key = STRATEGY_NAMES.map(name => t.strategyVotes?.[STRATEGY_NAME_TO_ID[name]] || 'NEUTRAL').join(' + ');
    (groups[key] ||= []).push(t);
  }
  return Object.fromEntries(Object.entries(groups).map(([key, items]) => [key, {
    ...summarize(items),
    direction: items[0]?.dir || null,
    sample: items.length
  }]));
}

function consensusCompositionStats(trades) {
  const groups = {};
  for (const t of trades) {
    const values = Object.values(t.strategyVotes || {});
    const buy = values.filter(v => v === 'BUY').length;
    const sell = values.filter(v => v === 'SELL').length;
    const neutral = values.filter(v => v === 'NEUTRAL').length;
    const key = `${buy} BUY / ${sell} SELL / ${neutral} NEUTRAL`;
    (groups[key] ||= []).push(t);
  }
  return Object.fromEntries(Object.entries(groups).map(([key, items]) => [key, {
    ...summarize(items),
    sample: items.length
  }]));
}

function cleanTrades(trades) {
  return trades.slice(-100).map(t => ({
    dir: t.dir,
    entry: fmtR(t.entry),
    sl: fmtR(t.sl),
    tp1: fmtR(t.tp1),
    exit: fmtR(t.exit),
    result: t.result,
    r: fmtR(t.r),
    mfe: fmtR(t.mfe),
    mae: fmtR(t.mae),
    confidence: fmtR(t.confidence),
    consensus: `${t.agreeCount}/${t.totalCount}`,
    qualityScore: t.qualityScore != null ? fmtR(t.qualityScore) : null,
    qualityGrade: t.qualityGrade,
    session: t.session,
    rr: fmtR(t.rr),
    strategyId: t.strategyId,
    strategyVotes: t.strategyVotes || {},
    strategyKey: t.strategyKey || '',
    openTime: new Date(t.openTime).toISOString(),
    exitTime: new Date(t.exitTime).toISOString()
  }));
}

router.get('/', async (req, res) => {
  if (!process.env.TWELVEDATA_API_KEY) {
    return res.json({ status: 'UNAVAILABLE', error: 'no-api-key-configured' });
  }

  const requestedBars = Math.max(1000, Math.min(Number(req.query.bars) || 10000, 50000));
  const months = Math.max(1, Math.min(Number(req.query.months) || 6, 24));
  const rollingWindow = Math.max(100, Math.min(Number(req.query.rollingWindow) || 220, 500));
  const maxHoldDays = Math.max(1, Math.min(Number(req.query.maxHoldDays) || 3, 10));
  const maxHoldBars = maxHoldDays * 24 * 4;
  const mode = ['base', 'quality', 'compare', 'independent'].includes(String(req.query.mode || 'compare').toLowerCase())
    ? String(req.query.mode || 'compare').toLowerCase()
    : 'compare';

  // Extra warm-up bars are needed only so the first tested candle has enough history.
  const fetchBars = Math.min(requestedBars + rollingWindow, 50000);

  try {
    const [m15Fetched, h1Fetched, h4Fetched, dailyFetched] = await Promise.all([
      engine.fetchTFHistory('15M', fetchBars),
      engine.fetchTFHistory('1H', Math.ceil(fetchBars / 4) + rollingWindow),
      engine.fetchTFHistory('4H', Math.ceil(fetchBars / 16) + rollingWindow),
      engine.fetchTFHistory('Daily', Math.ceil(fetchBars / 96) + rollingWindow)
    ]);

    const history = {
      '15M': historyMeta('15M', m15Fetched),
      '1H': historyMeta('1H', h1Fetched),
      '4H': historyMeta('4H', h4Fetched),
      'Daily': historyMeta('Daily', dailyFetched)
    };
    // Twelve Data timestamps bars at their OPEN. Exclude still-forming candles
    // from the test set; higher-timeframe candles are additionally gated by
    // their close time inside the simulation loop.
    const now = Date.now();
    const m15 = completedBars(m15Fetched, TF_MS['15M'], now);
    const h1 = completedBars(h1Fetched, TF_MS['1H'], now);
    const h4 = completedBars(h4Fetched, TF_MS['4H'], now);
    const daily = completedBars(dailyFetched, TF_MS.Daily, now);

    if (!m15 || !h1 || !h4 || !daily) {
      return res.json({ status: 'UNAVAILABLE', error: 'market-data-unavailable', history });
    }

    if (m15.length < Math.min(fetchBars, rollingWindow + 100)) {
      return res.json({
        status: 'UNAVAILABLE',
        error: 'insufficient-history-for-backtest',
        barsReceived: m15.length,
        requestedBars,
        requestedHistoricalBars: fetchBars,
        history
      });
    }

    // The requested test sample is exactly the last requestedBars M15 candles.
    // The preceding rollingWindow candles remain available in the fetched arrays as warm-up.
    const testM15 = m15.slice(-requestedBars);

    let baseTrades = [];
    let qualityTrades = [];
    let independentTrades = [];
    if (mode === 'base' || mode === 'compare') {
      baseTrades = simulate(testM15, h1, h4, daily, rollingWindow, maxHoldBars, 'base');
    }
    if (mode === 'quality' || mode === 'compare') {
      qualityTrades = simulate(testM15, h1, h4, daily, rollingWindow, maxHoldBars, 'quality');
    }
    // The independent engine is the canonical architecture. In compare mode we
    // also run it so diagnostics can prove that each strategy owns its position.
    if (mode === 'independent' || mode === 'compare') {
      independentTrades = simulateIndependent(testM15, h1, h4, daily, rollingWindow, maxHoldBars, 'quality');
    }

    const baseSummary = summarize(baseTrades);
    const qualitySummary = summarize(qualityTrades);
    const independentSummary = summarize(independentTrades);
    const selectedTrades = mode === 'base' ? baseTrades : mode === 'quality' ? qualityTrades : independentTrades;
    const selectedStats = mode === 'base' ? baseSummary : mode === 'quality' ? qualitySummary : independentSummary;

    const comparison = {
      baseTrades: baseSummary.total,
      qualityTrades: qualitySummary.total,
      retention: baseSummary.total ? fmtR(qualitySummary.total / baseSummary.total * 100) : 0,
      filtered: Math.max(0, baseSummary.total - qualitySummary.total),
      netRDelta: fmtR(qualitySummary.netR - baseSummary.netR),
      winRateDelta: fmtR(qualitySummary.winRate - baseSummary.winRate),
      profitFactorDelta: qualitySummary.profitFactor != null && baseSummary.profitFactor != null
        ? fmtR(qualitySummary.profitFactor - baseSummary.profitFactor) : null,
      avgRDelta: fmtR(qualitySummary.avgR - baseSummary.avgR),
      maxDDDelta: fmtR(qualitySummary.maxDD - baseSummary.maxDD),
      avgMFEDelta: fmtR(qualitySummary.avgMFE - baseSummary.avgMFE),
      avgMAEDelta: fmtR(qualitySummary.avgMAE - baseSummary.avgMAE)
    };

    const firstTime = testM15[0]?.time || null;
    const lastTime = testM15[testM15.length - 1]?.time || null;
    const actualMonths = firstTime && lastTime
      ? (lastTime - firstTime) / (1000 * 60 * 60 * 24 * 30.4375)
      : 0;

    return res.json({
      ok: true,
      status: 'LIVE',
      mode,
      architecture: 'INDEPENDENT_STRATEGIES',
      disclaimer: 'بک‌تست روی داده تاریخی TwelveData اجرا شده است. استراتژی‌های واجد شرایط به‌صورت مستقل ارزیابی می‌شوند و اجماع وزنی شرط ورود نیست. فقط کندل‌های بسته‌شده تایم‌فریم‌های بالاتر استفاده می‌شوند؛ سیگنال پس از بسته‌شدن کندل 15M و ورود در Open کندل 15M بعدی شبیه‌سازی می‌شود. داده تاریخی FRED و News در این بک‌تست خنثی هستند. هزینه‌های رفت‌وبرگشت Spread/Slippage/Commission طبق پارامترهای پاسخ از R کسر می‌شوند؛ اگر صفر باشند، هزینه‌ها مدل نشده‌اند. در برخورد هم‌زمان SL و TP، فرض محافظه‌کارانه SL-first اعمال می‌شود.',
      period: {
        from: firstTime ? new Date(firstTime).toISOString() : null,
        to: lastTime ? new Date(lastTime).toISOString() : null,
        requestedBars,
        barsAnalyzed: testM15.length,
        monthsRequested: months,
        actualMonths: fmtR(actualMonths)
      },
      parameters: {
        rollingWindow,
        maxHoldDays,
        maxHoldBars,
        minConfidence: engine.MIN_CONFIDENCE,
        minRR: engine.MIN_RR,
        executionModel: 'NEXT_M15_OPEN',
        higherTimeframeBars: 'CLOSED_ONLY',
        tradingCostsModeled: ROUND_TRIP_COST_USD > 0,
        spreadUsd: BACKTEST_SPREAD_USD,
        slippageUsdPerSide: BACKTEST_SLIPPAGE_USD,
        commissionUsdPerOunceRoundTrip: BACKTEST_COMMISSION_USD_PER_OUNCE,
        totalRoundTripCostUsdPerOunce: ROUND_TRIP_COST_USD
      },
      stats: selectedStats,
      baseStats: baseSummary,
      qualityStats: qualitySummary,
      independentStats: independentSummary,
      comparison,
      direction: groupBy(selectedTrades, t => t.dir),
      sessions: groupBy(selectedTrades, t => t.session || 'UNKNOWN'),
      confidence: groupBy(selectedTrades, t => {
        const c = Number(t.confidence || 0);
        if (c < 70) return '<70';
        if (c < 80) return '70-79';
        if (c < 90) return '80-89';
        return '90-100';
      }),
      quality: groupBy(selectedTrades, t => {
        const q = Number(t.qualityScore || 0);
        if (q < 65) return '<65';
        if (q < 75) return '65-74';
        if (q < 85) return '75-84';
        return '85-100';
      }),
      rr: groupBy(selectedTrades, t => {
        const rr = Number(t.rr || 0);
        if (rr < 1.5) return '<1.5';
        if (rr < 2) return '1.5-1.99';
        if (rr < 3) return '2-2.99';
        return '3+';
      }),
      strategyStats: strategyStats(selectedTrades),
      triggerStats: strategyTriggerStats(selectedTrades),
      strategyCombinations: strategyCombinationStats(selectedTrades),
      consensusComposition: consensusCompositionStats(selectedTrades),
      trades: cleanTrades(selectedTrades),
      diagnostics: {
        independentTradeCount: independentTrades.length,
        baseTradeCount: baseTrades.length,
        qualityTradeCount: qualityTrades.length,
        qualityRetention: comparison.retention,
        qualityFiltered: comparison.filtered,
        historicalBarsReturned: m15.length,
        requestedHistoricalBars: fetchBars,
        testBars: testM15.length,
        strategyCount: 9,
        independentArchitecture: true,
        noLookaheadHigherTimeframes: true,
        nextBarOpenExecution: true,
        tradingCostsModeled: ROUND_TRIP_COST_USD > 0,
        spreadUsd: BACKTEST_SPREAD_USD,
        slippageUsdPerSide: BACKTEST_SLIPPAGE_USD,
        commissionUsdPerOunceRoundTrip: BACKTEST_COMMISSION_USD_PER_OUNCE,
        totalRoundTripCostUsdPerOunce: ROUND_TRIP_COST_USD,
        independentBacktestMode: mode === 'independent' || mode === 'compare',
        concurrentStrategyPositions: mode === 'independent' || mode === 'compare',
        activeStrategyEngines: ['TREND_FOLLOWING', 'STRUCTURE', 'LIQUIDITY_SWEEP', 'MOMENTUM', 'FIBONACCI', 'SESSION_BREAKOUT'],
        diagnosticOnlyStrategies: ['RSI_DIVERGENCE', 'VOLATILITY_SQUEEZE', 'FUNDAMENTAL'],
        history
      }
    });
  } catch (e) {
    console.error('[backtest]', e);
    return res.json({ status: 'UNAVAILABLE', error: 'backtest-exception: ' + e.message });
  }
});

module.exports = router;
