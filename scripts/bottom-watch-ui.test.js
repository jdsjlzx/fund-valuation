const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const declaration = name => html.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^\\}`, 'm'))[0];
function fixture() {
  const alerts = [];
  const ctx = vm.createContext({ BOTTOM_WATCH: null, BOTTOM_WATCH_ERROR: null, BOTTOM_WATCH_MARKET: 'sh',
    BOTTOM_WATCH_DATE: '', BOTTOM_WATCH_ETF_DATE: '', BOTTOM_WATCH_HISTORY_OPEN: false, BOTTOM_WATCH_OPEN: { macd: true, etf: true }, BOTTOM_WATCH_SEEN: new Map(), BOTTOM_WATCH_LOG: [],
    localStorage: { setItem() {} }, currentRoute: () => ({ view: 'macd' }), etfToast: alert => alerts.push(alert) });
  vm.runInContext(['escHtml', 'recordBottomWatch', 'bottomWatchHtml', 'processBottomWatchAlerts'].map(declaration).join('\n'), ctx);
  const current = { date: '2026-11-30', close: 100, stage: 'probe', label: '试仓确认', reason: '技术条件改善',
    candidate: true, capPlanPct: 20, invalidBelow: 90, ma5: 95, ma20: 100, ma60: 110, rsi14: 45,
    macdHist: -1, volumeRatio: 1.2, bollLow: 80, bollHigh: 120, twoDayChangePct: 2 };
  const market = { key: 'sh', name: '上证指数', market: 'CN', current, history: [current], events: [current] };
  ctx.BOTTOM_WATCH = { success: true, markets: [market] };
  return { ctx, current, market, alerts };
}

test('默认折叠，保留手动展开偏好，存储不可用也默认折叠', () => {
  const init = html.match(/^const BOTTOM_WATCH_OPEN = \(\(\) => \{[^]*?^\}\)\(\);/m)[0];
  for (const saved of [null, '1', '0', 'blocked']) {
    const ctx = vm.createContext({ localStorage: { getItem() {
      if (saved === 'blocked') throw new Error('blocked');
      return saved;
    } } });
    vm.runInContext(init + '\nresult = BOTTOM_WATCH_OPEN;', ctx);
    assert.equal(ctx.result.macd, saved === '0');
    assert.equal(ctx.result.etf, saved === '0');
  }
});

test('整块可折叠，两个页签状态独立，加载失败仍保留开关', () => {
  const { ctx } = fixture();
  vm.runInContext(declaration('toggleBottomWatch'), ctx);
  const classes = [];
  const attrs = {};
  const label = {};
  const button = { closest: () => ({ classList: { toggle: (...args) => classes.push(args) } }),
    setAttribute: (key, value) => { attrs[key] = value; }, querySelector: () => label };
  ctx.localStorage.setItem = () => { throw new Error('blocked'); };
  ctx.toggleBottomWatch('macd', button);
  assert.equal(ctx.BOTTOM_WATCH_OPEN.macd, false);
  assert.equal(ctx.BOTTOM_WATCH_OPEN.etf, true);
  assert.equal(attrs['aria-expanded'], 'false');
  assert.match(label.textContent, /展开/);
  assert.match(ctx.bottomWatchHtml('macd'), /class="bottom-watch collapsed"/);
  assert.match(ctx.bottomWatchHtml('macd'), /aria-controls="bottom-watch-body-macd"/);
  assert.doesNotMatch(ctx.bottomWatchHtml('etf'), /class="bottom-watch collapsed"/);
  ctx.BOTTOM_WATCH = null; ctx.BOTTOM_WATCH_ERROR = 'HTTP 503';
  assert.match(ctx.bottomWatchHtml(), /bottom-watch-toggle/);
  assert.match(ctx.bottomWatchHtml(), /加载失败/);
  ctx.toggleBottomWatch('macd', button);
  assert.equal(ctx.BOTTOM_WATCH_OPEN.macd, true);
  assert.equal(attrs['aria-expanded'], 'true');
});

test('MACD观察移除159509，纳指科技观察只保留该ETF且时点不串页', () => {
  const { ctx, current } = fixture();
  const etfCurrent = { ...current, close: 2.8 };
  const old = { ...etfCurrent, date: '2026-11-25', close: 2.65 };
  ctx.BOTTOM_WATCH.markets.push({ key: 'etf', name: '纳指科技 ETF · 159509', market: 'CN',
    current: etfCurrent, history: [old, etfCurrent], events: [old, etfCurrent] });
  const macd = ctx.bottomWatchHtml('macd');
  assert.match(macd, /上证指数/);
  assert.doesNotMatch(macd, /159509/);
  const etf = ctx.bottomWatchHtml('etf');
  assert.match(etf, /159509/);
  assert.doesNotMatch(etf, /上证指数|setBottomWatchMarket/);
  assert.match(etf, /收盘参考 2\.800/);
  ctx.BOTTOM_WATCH_DATE = '2026-11-25';
  assert.match(ctx.bottomWatchHtml('etf'), /收盘参考 2\.800/);
  ctx.BOTTOM_WATCH_ETF_DATE = old.date;
  assert.match(ctx.bottomWatchHtml('etf'), /收盘参考 2\.650/);
  assert.doesNotMatch(ctx.bottomWatchHtml('macd'), /收盘参考 2\.650/);
});

test('纳指科技数据缺失不回退到其他市场', () => {
  const { ctx } = fixture();
  const output = ctx.bottomWatchHtml('etf');
  assert.match(output, /暂无纳指科技 ETF 数据/);
  assert.doesNotMatch(output, /上证指数/);
});

test('MACD图卡及信号清单不再包含159509', () => {
  const fn = declaration('macdSectionHtml');
  assert.doesNotMatch(fn, /ndxTech|159509/);
});

test('候选额度明确为计划预算累计上限而非下单许可', () => {
  const { ctx } = fixture();
  const output = ctx.bottomWatchHtml();
  assert.match(output, /计划预算累计上限 20%/);
  assert.match(output, /不是总资产比例/);
  assert.match(output, /不是下单许可/);
  assert.match(output, /收盘参考 100\.000/);
  assert.match(output, /次交易时段/);
});

test('历史回看只用所选快照，不展示未来事件或当前溢价', () => {
  const { ctx, market } = fixture();
  const old = { ...market.current, date: '2026-11-25', close: 90, stage: 'watch', label: '底部关注',
    candidate: false, capPlanPct: 0, reason: '当时只关注' };
  market.history.unshift(old);
  market.events.unshift(old);
  market.premiumReference = { pct: 40, time: '2026-11-30 15:00', note: '未核验' };
  ctx.BOTTOM_WATCH_DATE = old.date;
  const output = ctx.bottomWatchHtml();
  assert.match(output, /历史重算/);
  assert.match(output, /收盘参考 90\.000/);
  assert.match(output, /不代表当时实际推送/);
  assert.doesNotMatch(output, /ETF参考溢价/);
  const table = output.slice(output.indexOf('<tbody>'), output.indexOf('</tbody>'));
  assert.doesNotMatch(table, /2026-11-30/);
  assert.match(table, /2026-11-25/);
});

test('API失败、过期或单市场失败暂停候选而不清空历史', () => {
  for (const kind of ['api', 'stale', 'market']) {
    const { ctx, market } = fixture();
    if (kind === 'api') ctx.BOTTOM_WATCH_ERROR = 'HTTP 503';
    if (kind === 'stale') market.stale = true;
    if (kind === 'market') market.error = '来源不可用';
    const output = ctx.bottomWatchHtml();
    assert.match(output, /新增预算 0%/);
    assert.match(output, /暂停候选/);
    assert.match(output, /数据延迟或缺失/);
    assert.match(output, /收盘参考 100\.000/);
  }
});

test('市场与依据文本转义，不把上游文本当HTML', () => {
  const { ctx, market } = fixture();
  market.name = '<img src=x onerror=alert(1)>';
  market.current.reason = '<script>alert(1)</script>';
  const output = ctx.bottomWatchHtml();
  assert.doesNotMatch(output, /<img|<script>/);
  assert.match(output, /&lt;img/);
  assert.match(output, /&lt;script/);
});

test('新收盘阶段只通知一次，首次加载及回看不补发历史信号', () => {
  const { ctx, current, alerts } = fixture();
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(alerts.length, 0);
  current.date = '2026-12-01'; current.stage = 'add'; current.label = '加仓确认';
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /次交易时段重新评估/);
  assert.equal(alerts[0].marketLabel, '上证指数');
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(alerts.length, 1);
  current.date = '2026-11-27'; current.stage = 'watch';
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(alerts.length, 1);
  current.date = '2026-12-01'; current.stage = 'add';
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(alerts.length, 1);
});

test('实际读取记录保留当时指标，不补历史，存储不可用不阻断显示', () => {
  const { ctx, current } = fixture();
  ctx.localStorage.setItem = () => { throw new Error('blocked'); };
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(ctx.BOTTOM_WATCH_LOG.length, 1);
  assert.equal(ctx.BOTTOM_WATCH_LOG[0].snapshot.close, 100);
  assert.ok(ctx.BOTTOM_WATCH_LOG[0].observedAt);
  current.close = 101;
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(ctx.BOTTOM_WATCH_LOG.length, 1);
  assert.equal(ctx.BOTTOM_WATCH_LOG[0].snapshot.close, 100);
  const output = ctx.bottomWatchHtml();
  assert.match(output, /本机实际观察记录/);
  assert.match(output, /非历史补录/);
});

test('ETF收盘观察及专页上的其他市场阶段不弹非操作提示', () => {
  const { ctx, current, market, alerts } = fixture();
  market.key = 'etf';
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  current.date = '2026-12-01'; current.stage = 'add';
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(alerts.length, 0);
  market.key = 'sh'; ctx.currentRoute = () => ({ view: 'etf' });
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  current.date = '2026-12-02'; current.stage = 'invalid';
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(alerts.length, 0);
  assert.ok(ctx.BOTTOM_WATCH_LOG.length >= 2);
});

test('来源失败不发出加仓提示', () => {
  const { ctx, market, current, alerts } = fixture();
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  current.date = '2026-12-01'; current.stage = 'add';
  market.stale = true;
  ctx.processBottomWatchAlerts(ctx.BOTTOM_WATCH);
  assert.equal(alerts.length, 0);
});
