const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const declaration = name => source.match(new RegExp(`^function ${name}\\([^]*?^\\}`, 'm'))[0];
const names = ['movingAvgSeries', 'rsiSeries', 'bollingerSeries', 'calcEMA', 'buildBottomWatch', 'bottomWatchClock', 'bottomWatchClosedRows', 'bottomWatchUnavailable'];
const context = vm.createContext({ Intl, Date });
vm.runInContext(names.map(declaration).join('\n'), context);
const plain = value => JSON.parse(JSON.stringify(value));
const build = rows => plain(context.buildBottomWatch(rows));
const fixture = closes => closes.map((close, i) => ({ date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), close, high: close + 0.2, low: close - 0.2, volume: 1000 }));
const decline = () => [...Array.from({ length: 60 }, (_, i) => 100 + i * 0.1), 104, 102, 100, 98, 96];

function controlled(overrides = {}) {
  const ctx = vm.createContext({
    movingAvgSeries: (closes, n) => closes.map((_, i) => overrides.ma ? overrides.ma(n, i) : n === 5 ? 95 : n === 20 ? 105 : 110),
    rsiSeries: closes => closes.map((_, i) => i === 59 ? 25 : 45),
    bollingerSeries: closes => ({ dn: closes.map(() => 80), up: closes.map(() => 120) }),
    calcEMA: (closes, n) => closes.map((_, i) => n === 12 ? i : 0),
  });
  vm.runInContext(declaration('buildBottomWatch'), ctx);
  return rows => plain(ctx.buildBottomWatch(rows));
}

test('不足60根不生成阶段，平盘不误报底部', () => {
  assert.equal(build(fixture(Array(59).fill(100))).current, null);
  assert.equal(build(fixture(Array(80).fill(100))).current.stage, 'neutral');
});

test('超卖只开观察窗口，不直接试仓或重仓', () => {
  const result = build(fixture(decline()));
  assert.equal(result.current.stage, 'watch');
  assert.equal(result.current.candidate, false);
  assert.equal(result.current.capPlanPct, 0);
  assert.match(result.current.reason, /只关注|不直接试仓/);
});

test('逐日截断和完整历史计算一致，不使用未来K线', () => {
  const rows = fixture([...decline(), 97, 98, 99, 100, 101, 102, 104, 103, 105, 106, 107]);
  const full = build(rows);
  for (let n = 60; n <= rows.length; n++) {
    assert.deepEqual(build(rows.slice(0, n)).current, full.history.find(r => r.date === rows[n - 1].date));
  }
});

test('观察窗口下探只更新低点，不重置起始日，10日超期失效', () => {
  const run = controlled();
  const rows = fixture([...Array(60).fill(90), ...Array.from({ length: 9 }, (_, i) => 89 - i)]);
  const result = run(rows);
  assert.equal(result.current.stage, 'invalid');
  assert.equal(result.current.windowDay, 10);
  assert.equal(result.current.windowStart, rows[59].date);
  assert.match(result.current.reason, /10 个交易日/);
  assert.equal(result.history.at(-2).stage, 'watch');
  assert.equal(result.history.at(-2).invalidBelow, rows.at(-2).low);
});

test('低点抬高和动能改善后试仓，跌破确认低点优先失效', () => {
  const run = controlled();
  const rows = fixture([...Array(59).fill(100), 90, 96, 95, 89]);
  const result = run(rows);
  assert.equal(result.history[1].stage, 'probe');
  assert.equal(result.history[1].capPlanPct, 20);
  assert.equal(result.current.stage, 'invalid');
  assert.equal(result.current.candidate, false);
  assert.match(result.current.reason, /跌破确认窗口低点/);
});

test('加仓须先试仓且连续站上MA20，额度是计划预算累计上限', () => {
  const run = controlled({ ma: (n, i) => n === 5 ? 89 : n === 20 ? i < 60 ? 105 : 90 : 110 });
  const rows = fixture([...Array(59).fill(100), 90, 92, 93, 94]);
  const result = run(rows);
  assert.equal(result.history[1].stage, 'probe');
  assert.equal(result.history[2].stage, 'add');
  assert.equal(result.current.capPlanPct, 50);
  assert.match(result.current.reason, /累计上限/);
  assert.ok(result.history.every(r => r.capPlanPct <= 50));
});

test('加仓后跌破MA20失效，不能同日重新开启超卖窗口', () => {
  const run = controlled({ ma: (n, i) => n === 5 ? 89 : n === 20 ? i < 60 ? 105 : 94 : 110 });
  const result = run(fixture([...Array(59).fill(100), 90, 96, 97, 98, 93]));
  assert.equal(result.history.at(-2).stage, 'add');
  assert.equal(result.current.stage, 'invalid');
  assert.equal(result.current.capPlanPct, 0);
  assert.match(result.current.reason, /MA20/);
});

test('两日急涨暂停买入候选，不把阶段确认当追涨指令', () => {
  const run = controlled();
  const result = run(fixture([...Array(59).fill(100), 90, 100, 101]));
  assert.equal(result.current.stage, 'probe');
  assert.equal(result.current.chase, true);
  assert.equal(result.current.candidate, false);
  assert.equal(result.current.capPlanPct, 0);
  assert.match(result.current.reason, /勿追涨/);
});

test('缺失低点不以收盘价伪造低点抬高确认，缺成交量标未知', () => {
  const run = controlled();
  const rows = fixture([...Array(59).fill(100), 90, 96, 97]);
  rows[60].low = null;
  rows[61].volume = null;
  const result = run(rows);
  assert.equal(result.current.stage, 'watch');
  assert.equal(result.current.volumeRatio, null);
});

test('已试仓后缺高低价不能加仓，已加仓缺行情也停止新增候选', () => {
  const run = controlled({ ma: (n, i) => n === 5 ? 89 : n === 20 ? i < 60 ? 105 : 90 : 110 });
  for (const field of ['high', 'low']) {
    const rows = fixture([...Array(59).fill(100), 90, 92, 93]);
    rows[61][field] = null;
    const result = run(rows);
    assert.equal(result.current.stage, 'probe');
    assert.equal(result.current.candidate, false);
    assert.equal(result.current.capPlanPct, 0);
    assert.match(result.current.reason, /高低价数据缺失/);
  }
  const rows = fixture([...Array(59).fill(100), 90, 92, 93, 94]);
  rows.at(-1).high = null;
  const result = run(rows);
  assert.equal(result.current.stage, 'add');
  assert.equal(result.current.candidate, false);
});

test('只保留同市场已收盘日K，剔除未来日期和美股未收盘当天', () => {
  const rows = fixture([100, 101, 102]).map((r, i) => ({ ...r, date: ['2026-11-27', '2026-11-30', '2026-12-01'][i] }));
  const cnBefore = context.bottomWatchClosedRows(rows, 'CN', new Date('2026-11-30T06:59:00Z'));
  const cnAfter = context.bottomWatchClosedRows(rows, 'CN', new Date('2026-11-30T07:00:00Z'));
  const usBefore = context.bottomWatchClosedRows(rows, 'US', new Date('2026-11-30T20:59:00Z'));
  const usAfter = context.bottomWatchClosedRows(rows, 'US', new Date('2026-11-30T21:00:00Z'));
  assert.deepEqual(plain(cnBefore.map(r => r.date)), ['2026-11-27']);
  assert.deepEqual(plain(cnAfter.map(r => r.date)), ['2026-11-27', '2026-11-30']);
  assert.deepEqual(plain(usBefore.map(r => r.date)), ['2026-11-27']);
  assert.deepEqual(plain(usAfter.map(r => r.date)), ['2026-11-27', '2026-11-30']);
});

test('接口分市场过滤未收盘K线并隔离单源失败', async () => {
  let handler;
  const dates = ['2026-11-27', '2026-11-30', '2026-12-01'];
  const rows = dates.map(date => ({ date, close: 100, high: 101, low: 99, volume: 1000 }));
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : ['2026-11-30T20:00:00Z'])); }
  }
  const ctx = vm.createContext({
    Date: ClockDate, Intl,
    app: { get: (url, fn) => { assert.equal(url, '/api/bottom-watch'); handler = fn; } },
    fetchTencentEtfDayK: async symbol => {
      if (symbol === 'sz399006') throw new Error('source unavailable');
      return rows;
    },
    fetchSinaUsDaily: async () => rows.map(r => ({ d: r.date, c: r.close, h: r.high, l: r.low, v: r.volume })),
    fetchTencentEtfQuote: async () => ({ premiumPct: 18, quoteTime: '2026-11-30 15:00' }),
    buildBottomWatch: bars => ({ current: { date: bars.at(-1).date, candidate: true, capPlanPct: 20 }, history: [], events: [] }),
  });
  const route = source.match(/^const BOTTOM_WATCH_CACHE = [^]*?^\}\);/m)[0];
  vm.runInContext(['bottomWatchClock', 'bottomWatchClosedRows', 'bottomWatchUnavailable'].map(declaration).join('\n') + '\n' + route, ctx);
  let data;
  await handler({}, { json: value => { data = plain(value); } });
  assert.equal(data.markets.length, 5);
  assert.equal(data.markets.find(m => m.key === 'qqq').sourceDate, '2026-11-27');
  assert.equal(data.markets.find(m => m.key === 'sh').sourceDate, '2026-11-30');
  assert.equal(data.markets.find(m => m.key === 'cy').stale, true);
  assert.equal(data.markets.find(m => m.key === 'cy').current, null);
  assert.match(data.markets.find(m => m.key === 'etf').premiumReference.note, /未独立核验/);
  vm.runInContext('BOTTOM_WATCH_CACHE.ts = 0', ctx);
  ctx.fetchTencentEtfDayK = async () => { throw new Error('source failed'); };
  await handler({}, { json: value => { data = plain(value); } });
  const fallback = data.markets.find(m => m.key === 'sh');
  assert.equal(fallback.stale, true);
  assert.equal(fallback.current.candidate, false);
  assert.equal(fallback.current.capPlanPct, 0);
});

test('历史缓存失效必须取消当前新增仓位候选', () => {
  const result = plain(context.bottomWatchUnavailable({ current: { stage: 'add', candidate: true, capPlanPct: 50 }, history: [] }, '上游失败'));
  assert.equal(result.stale, true);
  assert.equal(result.current.candidate, false);
  assert.equal(result.current.capPlanPct, 0);
  assert.match(result.current.reason, /仅保留历史回看/);
});
