/* NY Session Journal — the trading plan as code, plus the US market calendar.
   Pure functions only. Works in the browser (window.NY) and in Node (module.exports) for testing.

   The plan: NAS100, New York session only, fixed 1:2. One setup a day.
     Trade 1 wins            -> stop at +2R
     Trade 1 loses           -> one more trade; +1R if it wins, -2R if it loses; stop either way
   Settings can switch the second trade to "after a win" instead of "after a loss". */
(function (root) {
  'use strict';
  const C = root.Calc || (typeof require !== 'undefined' ? require('./calc.js') : null);
  const T1 = 'Trade 1', T2 = 'Trade 2', EXTRA = 'Extra trade';
  const ATTEMPTS = [T1, T2, EXTRA];
  const WIN = 2, LOSS = -1;
  const DIRS = ['Long', 'Short'];
  const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const NO_TIME = 'No time logged', OUTSIDE = 'Outside session', NO_DIR = 'Not set';

  /* ---------- Times ---------- */
  const mins = s => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim()); if (!m || +m[1] > 23 || +m[2] > 59) return null; return +m[1] * 60 + +m[2]; };
  const hhmm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  const normTime = s => { const m = mins(s); return m === null ? '' : hhmm(m); };
  // 30-minute entry windows across the session
  function slots(start, end) {
    const a = mins(start), b = mins(end), out = [];
    if (a === null || b === null || b <= a) return out;
    for (let m = a; m < b; m += 30) out.push(`${hhmm(m)}–${hhmm(Math.min(b, m + 30))}`);
    return out;
  }
  function slotOf(time, start, end) {
    const t = mins(time); if (t === null) return NO_TIME;
    const a = mins(start), b = mins(end); if (t < a || t >= b) return OUTSIDE;
    const s = a + Math.floor((t - a) / 30) * 30;
    return `${hhmm(s)}–${hhmm(Math.min(b, s + 30))}`;
  }

  /* ---------- The day ---------- */
  const order = (a, b) => ATTEMPTS.indexOf(a.candle) - ATTEMPTS.indexOf(b.candle) || (a.createdAt || 0) - (b.createdAt || 0);
  // Outcome of one day by the model. ts: that day's entries (one record type).
  function planDay(ts, secondWhen) {
    const again = secondWhen === 'win' ? WIN : LOSS;
    const s = ts.slice().sort(order);
    const v = s.filter(t => t.setupValid === true && t.candle !== EXTRA);
    const first = v.find(t => t.candle === T1) || v[0] || null;
    const second = first && first.candle === T1 ? v.find(t => t.candle === T2) || null : null;
    const res = t => { const m = t ? C.num(t.modelR) : null; return m === null ? null : m > 0 ? 'W' : 'L'; };
    const a = res(first), b = res(second);
    if (!first) return { path: ts.length ? 'none' : '', r: null, done: false, first: null, second: null, secondAllowed: false };
    if (!a) return { path: 'open', r: null, done: false, first, second, secondAllowed: false };
    const secondAllowed = first.candle === T1 && (a === 'W' ? WIN : LOSS) === again;
    const ra = a === 'W' ? WIN : LOSS;
    if (!secondAllowed) return { path: a, r: ra, done: true, first, second: null, secondAllowed };
    if (second && !b) return { path: 'open', r: null, done: false, first, second, secondAllowed };
    if (b) return { path: a + b, r: ra + (b === 'W' ? WIN : LOSS), done: true, first, second, secondAllowed };
    return { path: a, r: ra, done: false, first, second: null, secondAllowed };
  }
  const PATH_LABEL = { W: 'Won first trade', L: 'Lost first, no second trade', LW: 'Lost, then won', LL: 'Lost both', WW: 'Won both', WL: 'Won, then lost', open: 'Result pending', none: 'No valid setup' };

  // Adds the derived fields every report uses. Never writes to the stored records.
  function derive(trades, cfg) {
    const byDay = new Map();
    for (const t of trades) { const k = (t.recordType || 'live') + '|' + t.date; if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(t); }
    const out = [];
    for (const list of byDay.values()) {
      const p = planDay(list, cfg.secondWhen);
      for (const t of list) {
        // A trade the plan didn't allow: a second trade after the day was already done, or anything beyond two.
        const offPlan = t.candle === EXTRA || (t.candle === T2 && !!p.first && p.first.candle === T1 && C.num(p.first.modelR) !== null && !p.secondAllowed);
        const slot = slotOf(t.time, cfg.sessionStart, cfg.sessionEnd);
        const breaks = [];
        if (t.executed && offPlan) breaks.push('extra');
        if (t.executed && slot === OUTSIDE) breaks.push('session');
        const w = C.dow(t.date);
        out.push({ ...t, setupValid: offPlan ? false : t.setupValid, offPlan, slot, dir: DIRS.includes(t.dir) ? t.dir : NO_DIR, wd: w >= 1 && w <= 5 ? WEEKDAYS[w - 1] : 'Weekend', breaks });
      }
    }
    return out;
  }

  // Day-level metrics over derived trades of one record type.
  function dayStats(trades, secondWhen) {
    const g = C.groupBy(trades, t => t.date), days = [...g.keys()].sort();
    const s = { days: 0, paths: { W: 0, L: 0, LW: 0, LL: 0, WW: 0, WL: 0 }, open: 0, modelR: 0, modelGreen: 0, modelRed: 0, actualDays: 0, green: 0, red: 0, flat: 0, actualR: 0,
      best: null, worst: null, onPlan: 0, tradedDays: 0, offPlanDays: 0, offPlanTrades: 0, offPlanR: 0, sessionBreaks: 0, second: { chances: 0, logged: 0, wins: 0, losses: 0, r: 0, actualR: 0 }, first: { wins: 0, losses: 0 } };
    let w = 0, l = 0; s.greenStreak = 0; s.redStreak = 0;
    for (const d of days) {
      const ts = g.get(d), p = planDay(ts, secondWhen);
      if (p.path === 'open') s.open++;
      if (p.r !== null) { s.days++; s.paths[p.path]++; s.modelR += p.r; if (p.r > 0) s.modelGreen++; else if (p.r < 0) s.modelRed++; }
      if (p.first && p.first.candle === T1 && C.num(p.first.modelR) !== null) { C.num(p.first.modelR) > 0 ? s.first.wins++ : s.first.losses++; }
      if (p.secondAllowed) {
        s.second.chances++;
        if (p.second && C.num(p.second.modelR) !== null) { const m = C.num(p.second.modelR); s.second.logged++; m > 0 ? s.second.wins++ : s.second.losses++; s.second.r += m; if (p.second.executed) s.second.actualR += C.num(p.second.actualR) || 0; }
      }
      const ex = ts.filter(t => t.executed);
      if (ex.length) {
        s.tradedDays++;
        const bad = ex.filter(t => (t.breaks || []).length);
        if (!bad.length) s.onPlan++;
        const off = ex.filter(t => (t.breaks || []).includes('extra')); if (off.length) s.offPlanDays++;
        s.offPlanTrades += off.length; s.offPlanR += off.reduce((x, t) => x + (C.num(t.actualR) || 0), 0);
        s.sessionBreaks += ex.filter(t => (t.breaks || []).includes('session')).length;
      }
      const act = ex.filter(t => C.num(t.actualR) !== null);
      if (act.length) {
        const r = Math.round(act.reduce((x, t) => x + C.num(t.actualR), 0) * 1e6) / 1e6;
        s.actualDays++; s.actualR += r;
        if (r > 0) { s.green++; w++; l = 0; } else if (r < 0) { s.red++; l++; w = 0; } else { s.flat++; w = 0; l = 0; }
        s.greenStreak = Math.max(s.greenStreak, w); s.redStreak = Math.max(s.redStreak, l);
        if (!s.best || r > s.best.r) s.best = { d, r }; if (!s.worst || r < s.worst.r) s.worst = { d, r };
      }
    }
    const pct = (a, b) => b ? a / b * 100 : null;
    s.dayWinRate = pct(s.green, s.green + s.red); s.modelDayWinRate = pct(s.modelGreen, s.modelGreen + s.modelRed);
    s.avgDay = s.actualDays ? s.actualR / s.actualDays : null; s.modelAvgDay = s.days ? s.modelR / s.days : null;
    s.planRate = pct(s.onPlan, s.tradedDays);
    s.firstWR = pct(s.first.wins, s.first.wins + s.first.losses); s.secondWR = pct(s.second.wins, s.second.logged);
    return s;
  }

  // Score out of 100 from up to six metrics. null until there are at least 5 executed trades with a result.
  function score(s) {
    if (!s || s.actualCount < 5) return null;
    const cl = v => v === null || v === undefined || Number.isNaN(v) ? null : Math.max(0, Math.min(100, v));
    const ratio = s.avgWin !== null && s.avgLoss !== null ? s.avgWin / -s.avgLoss : (s.avgWin !== null ? WIN : 0);
    const parts = [
      ['Win rate', cl((s.winRate || 0) / 50 * 100)],
      ['Profit factor', cl(s.profitFactor === Infinity ? 100 : (s.profitFactor || 0) / 2 * 100)],
      ['Win/loss size', cl(ratio / WIN * 100)],
      ['Rule adherence', cl(s.ruleAdherence)],
      ['Efficiency', s.modelR > 0 ? cl(s.efficiency) : null],
      ['Risk consistency', cl(s.riskConsistency)]
    ].filter(p => p[1] !== null); // efficiency means nothing when the model made no money
    return { parts, total: Math.round(parts.reduce((x, p) => x + (p[1] || 0), 0) / parts.length) };
  }

  /* ---------- US market calendar (NYSE/Nasdaq cash hours), computed for any year ---------- */
  const nth = (y, m, wd, n) => { const f = C.dow(C.ymd(y, m, 1)); return C.ymd(y, m, 1 + (wd - f + 7) % 7 + (n - 1) * 7); };
  const lastMon = (y, m) => { const d = C.daysInMonth(y, m); return C.ymd(y, m, d - (C.dow(C.ymd(y, m, d)) + 6) % 7); };
  function easter(y) { const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = b >> 2, e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = c >> 2, k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), n = h + l - 7 * m + 114; return C.ymd(y, Math.floor(n / 31), n % 31 + 1); }
  const observed = d => { const w = C.dow(d); return w === 6 ? C.addDays(d, -1) : w === 0 ? C.addDays(d, 1) : d; };
  const cache = {};
  function holidays(y) {
    if (cache[y]) return cache[y];
    const m = {};
    const ny = C.ymd(y, 1, 1); if (C.dow(ny) !== 6) m[observed(ny)] = "New Year's Day"; // a Saturday New Year's Day is not observed
    m[nth(y, 1, 1, 3)] = 'Martin Luther King Jr. Day'; m[nth(y, 2, 1, 3)] = "Presidents' Day";
    m[C.addDays(easter(y), -2)] = 'Good Friday'; m[lastMon(y, 5)] = 'Memorial Day';
    if (y >= 2022) m[observed(C.ymd(y, 6, 19))] = 'Juneteenth';
    m[observed(C.ymd(y, 7, 4))] = 'Independence Day'; m[nth(y, 9, 1, 1)] = 'Labor Day';
    const tg = nth(y, 11, 4, 4); m[tg] = 'Thanksgiving'; m[observed(C.ymd(y, 12, 25))] = 'Christmas';
    if (y === 2025) m['2025-01-09'] = 'Day of mourning (Jimmy Carter)';
    const early = {};
    for (const [d, n] of [[C.ymd(y, 7, 3), 'Day before Independence Day'], [C.addDays(tg, 1), 'Day after Thanksgiving'], [C.ymd(y, 12, 24), 'Christmas Eve']]) { const w = C.dow(d); if (w >= 1 && w <= 5 && !m[d]) early[d] = n; }
    return (cache[y] = { closed: m, early });
  }
  function marketDay(d) {
    const w = C.dow(d); if (w === 0 || w === 6) return { open: false, weekend: true, name: 'Weekend' };
    const h = holidays(+d.slice(0, 4));
    if (h.closed[d]) return { open: false, name: h.closed[d] };
    if (h.early[d]) return { open: true, early: true, name: h.early[d] + ' · 1:00 PM close' };
    return { open: true, name: '' };
  }
  const nextOpen = (d, step) => { let x = d; for (let i = 0; i < 15; i++) { x = C.addDays(x, step || 1); if (marketDay(x).open) return x; } return x; };
  const tradingDays = (a, b) => C.range(a, b).filter(d => marketDay(d).open);

  /* ---------- One-click day results ---------- */
  const QUICK = { W: [WIN], L: [LOSS], LW: [LOSS, WIN], LL: [LOSS, LOSS], WW: [WIN, WIN], WL: [WIN, LOSS] };
  const quickPaths = secondWhen => secondWhen === 'win' ? ['WW', 'WL', 'L', 'W'] : ['W', 'LW', 'LL', 'L'];
  const quickR = p => QUICK[p].reduce((a, b) => a + b, 0);

  const api = { T1, T2, EXTRA, ATTEMPTS, WIN, LOSS, DIRS, WEEKDAYS, NO_TIME, OUTSIDE, NO_DIR, mins, hhmm, normTime, slots, slotOf, order, planDay, PATH_LABEL, derive, dayStats, score, holidays, marketDay, nextOpen, tradingDays, QUICK, quickPaths, quickR };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.NY = api;
})(typeof window !== 'undefined' ? window : globalThis);
