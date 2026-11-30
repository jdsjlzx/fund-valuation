const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const declaration = (source, name) => source.match(new RegExp(`^function ${name}\\([^]*?^\\}`, 'm'))[0];
const context = vm.createContext({});
vm.runInContext(['usMarketClock', 'getUSMarketState', 'usOvernightSessionStart'].map(n => declaration(server, n)).join('\n'), context);
const state = iso => context.getUSMarketState(new Date(iso));

function cnQuoteContext(iso) {
  const now = Date.parse(iso);
  class MarketDate extends Date { static now() { return now; } }
  const ctx = vm.createContext({ Date: MarketDate, closedQuoteCache: new Map(), HK_STOCKS_SET: new Set(), isKoreanSymbol: () => false,
    isTaiwanSymbol: () => false, isJapanSymbol: () => false, httpGet: async () => ctx.tencentText });
  const marketSrc = server.slice(server.indexOf('const MARKET_TZ_OFFSET ='), server.indexOf('//  Eastmoney push2 fetcher'));
  vm.runInContext(marketSrc + '\n' + ['usMarketClock', 'getUSMarketState', 'parseSinaResponse'].map(n => declaration(server, n)).join('\n')
    + '\n' + server.match(/^async function fetchTencentEtfQuote\([^]*?^\}/m)[0], ctx);
  return ctx;
}

function cnSinaText({ id = 'sh600519', price = 0, prevClose = 1472.36, date = '2026-11-30', time = '09:00:00' } = {}) {
  const fields = Array(33).fill('0');
  fields[0] = '测试股票';
  fields[2] = String(prevClose);
  fields[3] = String(price);
  fields[30] = date;
  fields[31] = time;
  return `var hq_str_${id}="${fields.join(',')}";`;
}

test('周一盘前新浪零价表示尚未成交，按昨收显示而不是 -100%', () => {
  const ctx = cnQuoteContext('2026-11-30T01:00:00Z');
  for (const [id, symbol] of [['sh600519', '600519'], ['sz300750', '300750'], ['bj430047', '430047'], ['sh000001', 'SSE']]) {
    const q = ctx.parseSinaResponse(cnSinaText({ id }), [symbol])[symbol];
    assert.equal(q.regularMarketPrice, 1472.36);
    assert.equal(q.regularMarketChangePercent, 0);
    assert.equal(q.preMarketChangePercent, 0);
    assert.equal(q.tradingToday, true);
    assert.equal(q.marketState, 'CLOSED');
  }
});

test('新浪真实竞价、盘中涨跌和周五旧报价不被零价处理覆盖', () => {
  for (const iso of ['2026-11-30T01:25:00Z', '2026-11-30T02:00:00Z']) {
    const ctx = cnQuoteContext(iso);
    for (const price of [1480, 1450]) {
      const q = ctx.parseSinaResponse(cnSinaText({ price }), ['600519'])['600519'];
      assert.equal(q.regularMarketPrice, price);
      assert.ok(Math.abs(q.regularMarketChangePercent - (price / 1472.36 - 1) * 100) < 1e-10);
    }
    const old = ctx.parseSinaResponse(cnSinaText({ price: 1480, date: '2026-11-27', time: '15:00:00' }), ['600519'])['600519'];
    assert.equal(old.tradingToday, false);
    assert.equal(old.sessionDate, '2026-11-27');
    assert.equal(old.regularMarketPrice, 1480);
  }
});

test('新浪非法价格或昨收不生成有效行情，停牌零价仍按昨收处理', () => {
  const ctx = cnQuoteContext('2026-11-30T02:00:00Z');
  for (const price of [-1, 'NaN', 'Infinity', '']) {
    assert.equal(ctx.parseSinaResponse(cnSinaText({ price }), ['600519'])['600519'], undefined);
  }
  for (const prevClose of [0, -1, 'NaN', 'Infinity']) {
    assert.equal(ctx.parseSinaResponse(cnSinaText({ prevClose }), ['600519'])['600519'], undefined);
  }
  assert.equal(ctx.parseSinaResponse(cnSinaText(), ['600519'])['600519'].regularMarketChangePercent, 0);
});

test('A 股盘前不冻结零价兜底或早期报价，集合竞价新价可继续刷新', () => {
  const ctx = cnQuoteContext('2026-11-30T01:00:00Z');
  const q = ctx.parseSinaResponse(cnSinaText(), ['600519'])['600519'];
  ctx.rememberClosedQuote(q);
  assert.equal(ctx.getClosedCachedQuote('600519'), null);
  assert.equal(ctx.closedQuoteCacheKey('600519', q), null);
  ctx.closedQuoteCache.set('600519', { quote: q, marketDate: '2026-11-30', phase: 'PRE' });
  assert.equal(ctx.getClosedCachedQuote('600519'), null);
  const after = cnQuoteContext('2026-11-30T07:05:00Z');
  const close = after.parseSinaResponse(cnSinaText({ price: 1480, time: '15:00:00' }), ['600519'])['600519'];
  after.rememberClosedQuote(close);
  assert.equal(after.getClosedCachedQuote('600519'), close);
});

test('腾讯 ETF 未成交零价按昨收处理，正常实时涨跌保持不变', async () => {
  const ctx = cnQuoteContext('2026-11-30T01:00:00Z');
  for (const [price, prevClose, expected] of [[0, 2.775, 2.775], [2.797, 2.775, 2.797], [-1, 2.775, null], ['Infinity', 2.775, null], [0, 'Infinity', null]]) {
    const fields = Array(88).fill('0');
    fields[3] = String(price);
    fields[4] = String(prevClose);
    fields[30] = '20261130090000';
    ctx.tencentText = `v_sz159509="${fields.join('~')}";`;
    const q = await ctx.fetchTencentEtfQuote('sz159509');
    if (expected == null) { assert.equal(q, null); continue; }
    assert.equal(q.price, expected);
    assert.ok(Math.abs(q.changePct - (expected / prevClose - 1) * 100) < 1e-10);
    assert.equal(q.quoteDate, '2026-11-30');
  }
});

test('美东周日20点后夜盘开始，对应北京时间周一9点', () => {
  assert.equal(state('2026-11-09T00:59:59Z'), 'CLOSED');
  assert.equal(state('2026-11-09T01:00:00Z'), 'OVERNIGHT');
  assert.equal(state('2026-11-09T02:11:00Z'), 'OVERNIGHT');
  assert.equal(state('2026-11-09T05:00:00Z'), 'OVERNIGHT');
  assert.equal(state('2026-11-09T09:00:00Z'), 'PRE');
});

test('周五盘后结束到周日20点保持休市，不伪造周五夜盘', () => {
  assert.equal(state('2026-11-07T00:59:59Z'), 'POST');
  assert.equal(state('2026-11-07T01:00:00Z'), 'CLOSED');
  assert.equal(state('2026-11-07T15:00:00Z'), 'CLOSED');
  assert.equal(state('2026-11-08T18:00:00Z'), 'CLOSED');
});

test('夏令时开始和结束周按美东实际时区而不是月份判断', () => {
  assert.equal(state('2026-03-06T14:29:59Z'), 'PRE');
  assert.equal(state('2026-03-06T14:30:00Z'), 'REGULAR');
  assert.equal(state('2026-03-09T13:30:00Z'), 'REGULAR');
  assert.equal(state('2026-10-30T13:30:00Z'), 'REGULAR');
  assert.equal(state('2026-11-02T13:30:00Z'), 'PRE');
  assert.equal(state('2026-11-02T14:30:00Z'), 'REGULAR');
});

test('周中盘前正规盘盘后夜盘边界准确', () => {
  assert.equal(state('2026-11-10T09:00:00Z'), 'PRE');
  assert.equal(state('2026-11-10T14:30:00Z'), 'REGULAR');
  assert.equal(state('2026-11-10T21:00:00Z'), 'POST');
  assert.equal(state('2026-11-11T01:00:00Z'), 'OVERNIGHT');
});

test('本轮夜盘起点跨周末及夏令时正确，用于识别新鲜雪球报价', () => {
  const start = iso => new Date(context.usOvernightSessionStart(new Date(iso))).toISOString();
  assert.equal(start('2026-11-09T02:11:00Z'), '2026-11-09T01:00:00.000Z');
  assert.equal(start('2026-11-09T08:59:00Z'), '2026-11-09T01:00:00.000Z');
  assert.equal(start('2026-03-09T01:00:00Z'), '2026-03-09T00:00:00.000Z');
  assert.equal(start('2026-11-02T02:00:00Z'), '2026-11-02T01:00:00.000Z');
});

test('Yahoo快照不继续沿用过期扩展报价', () => {
  const cache = new Map([['QQQ', { data: { fulldayPrice: 660 }, ts: Date.now() - 180000 }], ['NVDA', { data: { fulldayPrice: 185 }, ts: Date.now() }]]);
  const ctx = vm.createContext({ yahooExtCache: cache, YAHOO_EXT_TTL: 120000 });
  vm.runInContext(declaration(server, 'yahooExtSnapshot'), ctx);
  const snapshot = ctx.yahooExtSnapshot(['QQQ', 'NVDA']);
  assert.equal(snapshot.has('QQQ'), false);
  assert.equal(snapshot.has('NVDA'), true);
});

test('盘前涨跌基于最新正规盘收盘，不叠加上一交易日涨幅', () => {
  const block = server.match(/        if \(usState === 'PRE'\) \{[\s\S]*?\n        \}/)[0];
  const ctx = vm.createContext({ usState: 'PRE', em: { symbol: 'QQQ', regularMarketPrice: 656.1 },
    yhExtData: new Map([['QQQ', { fulldayPrice: 659.7, regularMarketPrice: 656.1, previousClose: 647.05, fulldayChangePercent: 1.615 }]]),
    sina: { postMarketChangePercent: 0, afterHoursPrice: null } });
  const result = vm.runInContext(`(function () { ${block} })()`, ctx);
  assert.ok(Math.abs(result.preMarketChangePercent - (659.7 / 656.1 - 1) * 100) < 1e-10);
  assert.equal(result.closePrice, 656.1);
  assert.equal(result.regularMarketPreviousClose, 656.1);
});

const quoteNow = Date.parse('2026-11-10T02:53:00Z');
class QuoteDate extends Date { static now() { return quoteNow; } }
// 切片里含 FUT_HIST_FILE = path.join(__dirname, ...)，vm 上下文必须提供 path/__dirname，
// 否则整个文件在装载时就 ReferenceError（18 个夜盘用例曾经全部静默不执行）。
const vmBase = { Date: QuoteDate, path, __dirname: path.join(__dirname, '..'),
  FUTURES_PROXY: { QQQ: 'NQ', SPY: 'ES' }, stockFuturesProxy: () => ({ beta: 1, futSym: 'NQ' }) };
const usClockSrc = server.slice(server.indexOf('function usMarketClock('), server.indexOf('function getUSMarketState('));
const overnightSrc = () => usClockSrc + server.slice(server.indexOf('function computeOvernightQuote('), server.indexOf("app.get('/api/quotes'"));
const overnightContext = vm.createContext({ ...vmBase, XUEQIU_ETF_MAX_LAG_MS: 300000 });
vm.runInContext(overnightSrc(), overnightContext);
const overnight = overrides => overnightContext.computeOvernightQuote({ symbol: 'QQQ', closeForOvernight: 679.35,
  overnightSessionStart: Date.parse('2026-11-10T01:00:00Z'),
  xq: { currentNight: 678.34, percentNight: -0.1487, timestampNight: Date.parse('2026-11-10T02:02:12Z') },
  // 20:00 ET 盘后收盘价 678.0（-0.20%），期货历史见 setFutHist()
  sina: { postMarketChangePercent: -0.2, regularMarketPrice: 679.35 },
  etfFut: { chgPct: -0.3, price: 20030, sourceTimeMs: quoteNow - 10000 }, ...overrides });
// 期货历史：20:00 ET 起点 20000，之后只按价格比算增量
const setFutHist = (ctx, arr) => vm.runInContext(`SINA_FUTURES_HIST.set('NQ', ${JSON.stringify(arr)})`, ctx);
setFutHist(overnightContext, [
  { ts: Date.parse('2026-11-10T01:00:00Z'), price: 20000 },
  { ts: quoteNow - 10 * 60_000, price: 20040 },
]);

test('Yahoo分钟价格与其时间配对，不使用fullday或regularMarketTime拼接', () => {
  const ctx = vm.createContext({});
  vm.runInContext(declaration(server, 'yahooExtendedTick'), ctx);
  const result = { meta: { regularMarketTime: 100, fulldayPrice: 999 }, timestamp: [90, 110, 120],
    indicators: { quote: [{ close: [679, 678, null] }] } };
  const tick = ctx.yahooExtendedTick(result);
  assert.equal(tick.extendedPrice, 678);
  assert.equal(tick.extendedTime, 110);
  result.timestamp = [90];
  assert.equal(ctx.yahooExtendedTick(result).extendedPrice, null);
});

test('本轮雪球锚点滞后 50 分钟仍在漂移窗内，用期货增量修正而不是退回纯期货', () => {
  const q = overnight();
  assert.equal(q.overnightSource, 'xueqiu-drift');
  assert.equal(q.overnightEstimated, true);
  assert.equal(q.overnightStale, false);
  assert.equal(q.overnightAsOf, quoteNow);
  // 20030 / 20000 - 1 = +0.15%
  assert.ok(Math.abs(q.overnightChangePercent - (-0.1487 + 0.15)) < 1e-9);
});

test('纯期货估算以盘后收盘价为基准，只用 20:00 之后的期货增量', () => {
  const q = overnight({ xq: null });
  assert.equal(q.overnightSource, 'futures');
  // 盘后 -0.20% + 自 20:00 的 +0.15% = -0.05%；不能再把期货相对结算的 -0.30% 套在收盘价上
  assert.ok(Math.abs(q.overnightChangePercent - (-0.05)) < 1e-9);
  assert.equal(q.overnightEstimated, true);
  assert.equal(q.overnightAsOf, quoteNow - 10000);
  const noPost = overnight({ xq: null, sina: { regularMarketPrice: 679.35 } });
  assert.equal(noPost.overnightSource, 'unavailable');
});

test('真实夜盘择新，不让旧雪球tick压过扩展或Yahoo成交', () => {
  const xq = { currentNight: 678.34, percentNight: -0.1487, timestampNight: quoteNow - 120000,
    currentExt: 678.5, percentExt: -0.125, timestampExt: quoteNow - 60000 };
  assert.equal(overnight({ xq }).overnightSource, 'xueqiu-ext');
  const yahoo = { extendedPrice: 679.35, extendedTime: (quoteNow - 30000) / 1000, fulldayPrice: 681, fulldayChangePercent: 3.54 };
  const q = overnight({ xq, yahoo });
  assert.equal(q.overnightSource, 'yahoo');
  assert.equal(q.overnightChangePercent, 0);
  assert.equal(q.overnightAsOf, quoteNow - 30000);
  assert.equal(q.overnightEstimated, false);
});

test('Yahoo无成交时间不能用价差猜测夜盘，过期和未来时间也不可采信', () => {
  for (const extendedTime of [undefined, (quoteNow - 3600000) / 1000, (quoteNow + 60000) / 1000]) {
    assert.equal(overnight({ yahoo: { extendedPrice: 678.79, extendedTime } }).overnightSource, 'xueqiu-drift');
  }
  assert.equal(overnight({ xq: null, yahoo: { extendedPrice: 678.79, extendedTime: quoteNow / 1000, stale: true } }).overnightSource, 'futures');
});

test('盘后和上轮成交不可冒充本轮夜盘，未来雪球时间亦不可用', () => {
  for (const at of [Date.parse('2026-11-10T00:59:59Z'), quoteNow + 60000]) {
    const q = overnight({ xq: { currentNight: 678.34, timestampNight: at, currentExt: 678.22, timestampExt: at } });
    assert.equal(q.overnightSource, 'futures');
    assert.ok(Math.abs(q.overnightChangePercent - (-0.05)) < 1e-9);
  }
});

test('期货报价过期时不能拿它漂移：保留本轮旧成交并标滞后', () => {
  const q = overnight({ etfFut: { chgPct: -0.3, price: 20030, sourceTimeMs: quoteNow - 40 * 60_000 } });
  assert.equal(q.overnightSource, 'xueqiu');
  assert.equal(q.overnightStale, true);
  assert.equal(q.overnightPrice, 678.34);
  assert.equal(q.overnightLagMin, 50);
  const missing = overnight({ xq: null, etfFut: null });
  assert.equal(missing.overnightSource, 'unavailable');
  assert.equal(missing.overnightChangePercent, null);
});

// ── 雪球锚点 + 期货增量漂移：雪球夜盘 ~20 分钟一批，批次间隔内用期货增量修正旧锚 ──
const driftContext = vm.createContext({ ...vmBase, XUEQIU_ETF_MAX_LAG_MS: 30 * 60_000 });
vm.runInContext(overnightSrc(), driftContext);
const driftQuote = overrides => driftContext.computeOvernightQuote({ symbol: 'QQQ', closeForOvernight: 679.35,
  overnightSessionStart: Date.parse('2026-11-10T01:00:00Z'),
  // 雪球锚 20 分钟前：仍在 30 分钟采信窗内，但已超过 90 秒漂移阈值
  xq: { currentNight: 678.34, percentNight: -0.1487, timestampNight: quoteNow - 20 * 60_000 },
  sina: { postMarketChangePercent: -0.2, regularMarketPrice: 679.35 },
  etfFut: { chgPct: -0.30, price: 20030, sourceTimeMs: quoteNow - 10000 }, ...overrides });

test('雪球锚点滞后超90秒时叠加期货增量漂移，增量按价格比而非昨结涨跌', () => {
  setFutHist(driftContext, [
    { ts: Date.parse('2026-11-10T02:00:00Z'), price: 20000 },
    { ts: quoteNow - 10 * 60_000, price: 20060 },
  ]);
  const q = driftQuote();
  assert.equal(q.overnightSource, 'xueqiu-drift');
  assert.equal(q.overnightEstimated, true);
  assert.equal(q.overnightStale, false);
  // 锚点取 ≤ 雪球批次时刻的最近期货价（02:00 的 20000，不是 02:43 的 20060）
  // 20030 / 20000 - 1 = +0.15%；chgPct 的 -0.30 完全不参与
  assert.ok(Math.abs(q.overnightChangePercent - (-0.1487 + 0.15)) < 1e-9);
  assert.equal(q.overnightLagMin, 0);
});

test('期货历史晚于锚点时用最早一条兜底漂移，避免重启后整批冻结', () => {
  setFutHist(driftContext, [{ ts: quoteNow - 30000, price: 20000 }]);
  const q = driftQuote();
  assert.equal(q.overnightSource, 'xueqiu-drift');
  assert.ok(Math.abs(q.overnightChangePercent - (-0.1487 + 0.15)) < 1e-9);
});

test('锚点超过 3 小时漂移窗时不再用期货硬修，改回纯期货估算', () => {
  setFutHist(driftContext, [{ ts: quoteNow - 3.5 * 3600_000, price: 20000 }]);
  const q = driftQuote({ xq: { currentNight: 678.34, percentNight: -0.1487, timestampNight: quoteNow - 4 * 3600_000 } });
  assert.equal(q.overnightSource, 'futures');
  // 盘后 -0.20% + 自 20:00 的 +0.15%
  assert.ok(Math.abs(q.overnightChangePercent - (-0.05)) < 1e-9);
});

test('稀疏个股旧成交仍保留，但必须标明滞后', () => {
  const q = overnight({ symbol: 'NVDA', etfFut: null });
  assert.equal(q.overnightSource, 'xueqiu');
  assert.equal(q.overnightEstimated, false);
  assert.equal(q.overnightStale, true);
});

test('雪球代理完整透传扩展报价时间并支持仅扩展行情', async () => {
  const ctx = vm.createContext({ HIST_PROXY_URL: 'https://proxy.test',
    httpGet: async () => JSON.stringify({ currentNight: null, currentExt: 678.5, timestampExt: quoteNow }) });
  vm.runInContext(server.match(/^async function fetchXueqiuViaProxy\([^]*?^\}/m)[0], ctx);
  assert.equal((await ctx.fetchXueqiuViaProxy('QQQ')).timestampExt, quoteNow);
  const handler = require('../api/night');
  const original = global.fetch;
  global.fetch = async url => url.endsWith('/hq') ? { headers: { getSetCookie: () => [] } }
    : { ok: true, text: async () => JSON.stringify({ data: { quote: { current_night_session: null, current_ext: 678.5, timestamp_ext: quoteNow } } }) };
  const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(value) { this.body = value; } };
  try { await handler({ query: { symbol: 'QQQ' } }, res); } finally { global.fetch = original; }
  assert.equal(res.code, 200);
  assert.equal(res.body.timestampExt, quoteNow);
});

test('纳指科技行情头显示估算来源和北京时间，旧成交显示滞后', () => {
  const browser = vm.createContext({ Date: QuoteDate, LAST_STALE: false, LAST_MAP: { QQQ: { marketState: 'OVERNIGHT', ...overnight({ xq: null }) } },
    effectiveChange: q => q?.overnightChangePercent, cls: () => 'down', fmtPct: v => v.toFixed(2) + '%', etfMarketMotionBadgeHtml: () => '' });
  vm.runInContext(html.slice(html.indexOf('function etfHeroHtml('), html.indexOf('function etfSessionQuoteHtml(')), browser);
  assert.match(browser.etfHeroHtml(), /NQ期货估算 · 10:52/);
  browser.LAST_MAP.QQQ = { marketState: 'OVERNIGHT', ...overnight() };
  assert.match(browser.etfHeroHtml(), /成交锚\+盘口漂移/);
  browser.LAST_MAP.QQQ = { marketState: 'OVERNIGHT', ...overnight({ etfFut: null }) };
  assert.match(browser.etfHeroHtml(), /雪球 · 10:02 · 滞后50分钟/);
  browser.LAST_MAP.QQQ = { marketState: 'OVERNIGHT', ...overnight({ xq: null, etfFut: null }) };
  assert.match(browser.etfHeroHtml(), /夜盘数据不可用/);
  assert.match(browser.etfHeroHtml(), />--<\/b>/);
  // 盘口带涨跌幅（相对收盘）；曾因引用后方声明的 pct() 踩 TDZ 整块渲染崩溃
  browser.LAST_MAP.QQQ = { marketState: 'OVERNIGHT', closePrice: 661.75, overnightSource: 'xueqiu-drift',
    overnightEstimated: true, overnightAsOf: quoteNow, overnightChangePercent: 0.387, overnightPrice: 664.31,
    overnightBid: 664.22, overnightAsk: 664.31 };
  assert.match(browser.etfHeroHtml(), /盘口 664\.22\(\+0\.37%\)\/664\.31\(\+0\.39%\)/);
});

test('前端夜盘时间在夏令时切换周不偏移一小时', () => {
  const browser = vm.createContext({});
  vm.runInContext(declaration(html, 'fmtEtHm'), browser);
  assert.equal(browser.fmtEtHm(Date.parse('2026-03-06T14:30:00Z')), '09:30 ET');
  assert.equal(browser.fmtEtHm(Date.parse('2026-03-09T13:30:00Z')), '09:30 ET');
  assert.equal(browser.fmtEtHm(Date.parse('2026-11-09T02:11:00Z')), '21:11 ET');
});

test('Alpaca 盘口只做漂移增量：成交锚+盘口漂移优先于裸盘中价', () => {
  // 雪球锚（真实成交，50 分钟前）+ driftSince 增量 → 应胜过更新的 Alpaca 指示中价：
  // 免费档 latestQuote 在宽 spread 内抖动且系统性偏离成交价，做锚会和富途对不上
  const q = overnight({ alpaca: { price: 678.9, at: quoteNow - 5000, bid: 678.88, ask: 678.92 },
    driftSince: () => 0.05 });
  assert.equal(q.overnightSource, 'xueqiu-drift');
  assert.equal(q.overnightEstimated, true);
  assert.ok(Math.abs(q.overnightChangePercent - (-0.1487 + 0.05)) < 1e-9);
  // 盘口透传：无论估值走哪个来源，页面都能显示可执行的买卖价
  assert.equal(q.overnightBid, 678.88);
  assert.equal(q.overnightAsk, 678.92);
});

test('无成交锚时 Alpaca 盘口中价仍是兜底现价，不标估算', () => {
  const q = overnight({ xq: null, alpaca: { price: 678.9, at: quoteNow - 5000, bid: 678.88, ask: 678.92 } });
  assert.equal(q.overnightSource, 'alpaca');
  assert.equal(q.overnightEstimated, false);
  assert.equal(q.overnightStale, false);
  assert.equal(q.overnightPrice, 678.9);
  assert.ok(Math.abs(q.overnightChangePercent - (678.9 / 679.35 - 1) * 100) < 1e-9);
});

test('ATS 报价超出本轮夜盘或缺失时不影响原有链路', () => {
  // 上一轮的旧 ATS 报价不可采信
  const old = overnight({ alpaca: { price: 678.9, at: Date.parse('2026-11-10T00:30:00Z') } });
  assert.notEqual(old.overnightSource, 'alpaca');
  // 没有 key / 未配置时 alpaca 为 undefined，退回雪球漂移
  const none = overnight({ alpaca: null });
  assert.ok(['xueqiu', 'xueqiu-drift', 'futures'].includes(none.overnightSource));
});

// ── 周末夜盘：上一结算=周五 17:00，期货周五 17:00 收、周日 18:00 开，
//    不存在"周五 20:00 的期货价"，估算基准必须是相对周五结算的 chgPct ──
test('周末夜盘估算只用期货相对周五结算的涨幅，不与周五盘后涨幅叠加', () => {
  const sunNow = Date.parse('2026-11-16T01:30:00Z');   // 周日 20:30 ET
  class SunDate extends Date { static now() { return sunNow; } }
  const ctx = vm.createContext({ ...vmBase, Date: SunDate, XUEQIU_ETF_MAX_LAG_MS: 30 * 60_000 });
  vm.runInContext(overnightSrc(), ctx);
  const q = ctx.computeOvernightQuote({ symbol: 'QQQ', closeForOvernight: 679.89,
    overnightSessionStart: Date.parse('2026-11-16T01:00:00Z'),
    xq: null, yahoo: null,
    sina: { postMarketChangePercent: -0.83, regularMarketPrice: 679.89 },
    etfFut: { chgPct: -0.59, price: 27896.97, sourceTimeMs: sunNow - 10000 } });
  assert.equal(q.overnightSource, 'futures');
  // chgPct 起点是周五结算（≈周五收盘 16:00），已覆盖 ETF 盘后那段，
  // 再加 post20(-0.83) 会把 16:00–20:00 算两遍（11-16 实测偏 0.95pp）
  assert.ok(Math.abs(q.overnightChangePercent - (-0.59)) < 1e-9, `got ${q.overnightChangePercent}`);
  assert.equal(q.overnightEstimated, true);
});

test('平日夜盘仍用 hist 价格比增量，不直接采用相对结算的 chgPct', () => {
  const q = overnight({ xq: null, etfFut: { chgPct: -0.3, price: 20030, sourceTimeMs: quoteNow - 10000 } });
  assert.equal(q.overnightSource, 'futures');
  // hist 基点 20000（= sessionStart），现价 20030 → +0.15%；若错用 chgPct(-0.3) 会得 -0.5
  assert.ok(Math.abs(q.overnightChangePercent - (-0.2 + 0.15)) < 1e-9, `got ${q.overnightChangePercent}`);
});
