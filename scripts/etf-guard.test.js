const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const declaration = (source, name) => source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^\\}`, 'm'))[0];

const context = vm.createContext({ escHtml: v => String(v == null ? '' : v) });
vm.runInContext(['etfFadeStage', 'etfGuardBuild', 'etfGuardBarHtml', 'etfBuyGuardOf']
  .map(n => declaration(html, n)).join('\n'), context);

// 2026-11-12 的真实样本：成本 2.930，当日最高 2.983，收盘前跌到 2.916
const fade = (price, overrides = {}) => context.etfFadeStage({ price, dayHigh: 2.983, cost: 2.93, openPct: 0.95, ...overrides });

test('浮盈回吐：峰值 +1.81% 回吐到 +1.02% 时给出回吐提醒', () => {
  const r = fade(2.960);
  assert.equal(r.stage, 'fade');
  assert.equal(r.level, 'warn');
  assert.ok(Math.abs(r.peakPct - 1.8092) < 1e-3);
  assert.ok(Math.abs(r.nowPct - 1.0239) < 1e-3);
  assert.ok(Math.abs(r.give - 0.785) < 1e-3);
});

test('浮盈回吐：跌回成本下方升级为 danger，不等到全部亏完', () => {
  const r = fade(2.921);
  assert.equal(r.stage, 'cost');
  assert.equal(r.level, 'danger');
  assert.ok(r.nowPct < 0);
});

test('浮盈回吐：峰值浮盈太低时不打扰', () => {
  assert.equal(fade(2.95, { dayHigh: 2.995, cost: 2.99 }).stage, null);
  assert.equal(fade(2.94, { dayHigh: 2.96, cost: 0, openPct: 0.1 }).stage, null);
});

test('未记录持仓时只看高开回落，且要求高开超过 0.3%', () => {
  const r = context.etfFadeStage({ price: 2.94, dayHigh: 2.983, cost: 0, openPct: 0.95 });
  assert.equal(r.stage, 'high');
  assert.ok(Math.abs(r.off - 1.4422) < 1e-3);
  // 平开回落不算「追高风险兑现」
  assert.equal(context.etfFadeStage({ price: 2.94, dayHigh: 2.983, cost: 0, openPct: 0.1 }).stage, null);
  // 回落不足 0.8% 也不提醒
  assert.equal(context.etfFadeStage({ price: 2.960, dayHigh: 2.983, cost: 0, openPct: 0.95 }).stage, null);
});

const broken = { current: { kind: 'broken', label: '破位 · 禁止追涨', time: '10:42', avgGap: -0.42, move4: -0.71, support: 2.963 } };
const weak = { current: { kind: 'weak', label: '偏弱 · 禁止追涨', time: '13:04', avgGap: -0.31, move4: -0.22 } };
const block = { level: 'block', label: '不能追 · 开盘已高开', reason: '开盘涨幅 +0.95%，超过上限 0.8%', asOf: '09:31', fix: '等回落到均价附近再看' };
const base = { date: '2026-11-12', quote: { price: 2.960, quoteTime: '2026-11-12 10:42:00' }, live: true, stale: false };

test('横幅优先级：破位压过追涨拦截，且只有破位进 danger', () => {
  const g = context.etfGuardBuild({ ...base, signals: { strength: broken, chaseGate: block } });
  assert.equal(g.kind, 'broken');
  assert.equal(g.level, 'danger');
  assert.equal(g.key, 'guard-broken-2026-11-12-10:42');
  assert.match(g.title, /破位/);
  assert.match(g.text, /均价偏离 -0.42%/);
});

test('横幅：没有破位时先挂浮盈回吐，再退到「今天不宜追」', () => {
  const warn = { key: 'guard-fade-2026-11-12-fade', level: 'warn', tag: '回吐', kind: 'fade', time: '10:42', title: '浮盈回吐 0.79pp', text: '峰值 +1.81% → 现在 +1.02%' };
  const withFade = context.etfGuardBuild({ ...base, signals: { strength: weak, chaseGate: block }, fade: warn });
  assert.equal(withFade.kind, 'fade');
  const noFade = context.etfGuardBuild({ ...base, signals: { strength: weak, chaseGate: block } });
  assert.equal(noFade.key, 'guard-block-2026-11-12');
  assert.equal(noFade.tag, '不追');
  assert.match(noFade.text, /超过上限 0\.8%/);
});

test('横幅：收盘后不挂，行情延迟时明确标注', () => {
  assert.equal(context.etfGuardBuild({ ...base, live: false, stale: false, signals: { strength: broken, chaseGate: block } }), null);
  const g = context.etfGuardBuild({ ...base, live: false, stale: true, signals: { chaseGate: block } });
  assert.match(g.text, /行情延迟/);
});

test('横幅渲染带 key、级别与关闭按钮，空状态不输出 DOM', () => {
  const g = context.etfGuardBuild({ ...base, signals: { strength: broken, chaseGate: block } });
  const out = context.etfGuardBarHtml(g);
  assert.match(out, /data-guard-key="guard-broken-2026-11-12-10:42"/);
  assert.match(out, /data-guard-kind="broken"/);
  assert.match(out, /class="etf-guard-bar danger"/);
  assert.match(out, /onclick="etfGuardDismiss\(this\)"/);
  assert.equal(context.etfGuardBarHtml(null), '');
});

test('买入拦截：破位与追涨拦截都会挡，未实时或条件不成立时放行', () => {
  const b = context.etfBuyGuardOf({ gate: block, strength: broken, live: true });
  assert.equal(b.kind, 'broken');
  assert.match(b.title, /接飞刀/);
  const onlyBlock = context.etfBuyGuardOf({ gate: block, strength: { current: { kind: 'neutral' } }, live: true });
  assert.equal(onlyBlock.kind, 'block');
  assert.match(onlyBlock.text, /超过上限 0\.8%/);
  assert.equal(context.etfBuyGuardOf({ gate: { level: 'allow' }, strength: { current: { kind: 'strong' } }, live: true }), null);
  assert.equal(context.etfBuyGuardOf({ gate: block, strength: broken, live: false }), null);
  // wait 级（含行情延迟）不拦：延迟只提示，不阻断记账
  assert.equal(context.etfBuyGuardOf({ gate: { level: 'wait' }, strength: { current: { kind: 'weak' } }, live: true }), null);
});

// ── 落 DOM 的一层：仅确认卖出挂横幅，关闭按信号 key 去重 ──
const confirmedSell = { key: 'intraday_sell', side: 'sell', active: true, level: 'danger',
  time: '10:42', price: 2.951, title: '确认卖出', text: '按确认价格分批卖出' };

function mountContext() {
  const store = new Map();
  const slot = { innerHTML: '', id: 'etf-guard-slot' };
  const inserted = [];
  const doc = {
    getElementById: id => (id === 'etf-guard-slot' ? slot : id === 'app' ? { id: 'app' } : null),
    createElement: () => ({ innerHTML: '', id: '' }),
    body: { insertBefore: (node, ref) => inserted.push(!!ref) },
  };
  const ctx = vm.createContext({
    escHtml: v => String(v == null ? '' : v),
    document: doc,
    currentRoute: () => ({ view: 'qdii' }),
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) },
    todayLocalStr: () => '2026-11-12',
    ETF_LOAD_ERR: null,
    ETF_FADE: { date: '2026-11-12', warn: null },
    ETF_GUARD_DISMISS: { date: '2026-11-12', keys: [] },
    etfTMarket: () => ({ date: '2026-11-12', quote: { price: 2.96, quoteTime: '2026-11-12 10:42:00' }, live: true, stale: false }),
    ETF_TRACK: { today: '2026-11-12', alerts: [{ ...confirmedSell }], intradaySignals: { strength: broken, chaseGate: block } },
    etfTradePointActive: alert => alert.active === true,
    etfGuardBuild: () => { throw new Error('横幅不得再使用观察/回吐/强弱计算'); },
  });
  vm.runInContext(`const ETF_GUARD_DISMISS_KEY = 'etf-159509-guard-dismiss';
const ETF_FADE_KEY = 'etf-159509-fade';
` + ['etfGuardBarHtml', 'etfGuardRender', 'etfGuardState',
    'etfGuardIsDismissed', 'etfGuardDismiss'].map(n => declaration(html, n)).join('\n'), ctx);
  return { ctx, slot, store, inserted };
}

test('确认卖出横幅显示信号价格、级别和关闭按钮，不使用当前报价或强弱提示', () => {
  const { ctx, slot, inserted } = mountContext();
  // 更早的观察/买入不应遮挡后面的确认卖出。
  ctx.ETF_TRACK.alerts.unshift(
    { ...confirmedSell, key: 'observe', active: false, title: '观察卖出' },
    { ...confirmedSell, key: 'buy', side: 'buy', title: '确认买入' },
  );
  const state = ctx.etfGuardState();
  assert.equal(state.key, 'guard-trade-2026-11-12-intraday_sell-10:42');
  assert.equal(state.kind, 'sell');
  assert.equal(state.tag, '卖出');
  assert.equal(state.price, 2.951);
  assert.equal(state.title, '确认卖出 · 2.951');
  ctx.etfGuardRender();
  assert.match(slot.innerHTML, /data-guard-key="guard-trade-2026-11-12-intraday_sell-10:42"/);
  assert.match(slot.innerHTML, /data-guard-kind="sell"/);
  assert.match(slot.innerHTML, /class="etf-guard-bar danger"/);
  assert.match(slot.innerHTML, /确认卖出 · 2\.951/);
  assert.match(slot.innerHTML, /按确认价格分批卖出/);
  assert.match(slot.innerHTML, /onclick="etfGuardDismiss\(this\)"/);
  assert.doesNotMatch(slot.innerHTML, /2\.960|观察|买入|破位|回吐|不追|走弱/);
  assert.deepEqual(inserted, []);   // 页面里已有 #etf-guard-slot，不重复插入
});

test('纳指科技页内不重复挂卖出横幅，切到其他页仍可看到确认卖出', () => {
  const { ctx, slot } = mountContext();
  ctx.currentRoute = () => ({ view: 'etf' });
  ctx.etfGuardRender();
  assert.equal(slot.innerHTML, '');
  ctx.currentRoute = () => ({ view: 'qdii' });
  ctx.etfGuardRender();
  assert.match(slot.innerHTML, /确认卖出 · 2\.951/);
});

test('确认卖出关闭按完整 key 去重，同信号不再显示，新时间或新信号仍显示', () => {
  const { ctx, slot, store } = mountContext();
  const key = 'guard-trade-2026-11-12-intraday_sell-10:42';
  const button = { closest: () => ({ dataset: { guardKey: key } }) };
  ctx.etfGuardRender();
  ctx.etfGuardDismiss(button);
  ctx.etfGuardDismiss(button);
  assert.equal(slot.innerHTML, '');
  assert.equal(ctx.etfGuardState(), null);
  assert.deepEqual(JSON.parse(store.get('etf-159509-guard-dismiss')), { date: '2026-11-12', keys: [key] });
  // 同一信号再次到达、即使价格变化，也不重复打扰。
  ctx.ETF_TRACK.alerts = [{ ...confirmedSell, price: 2.945 }];
  ctx.etfGuardRender();
  assert.equal(slot.innerHTML, '');
  // 新的确认分钟是新的 key，不会因为关过一次就整天静音。
  ctx.ETF_TRACK.alerts = [{ ...confirmedSell, time: '13:14' }];
  ctx.etfGuardRender();
  assert.match(slot.innerHTML, /guard-trade-2026-11-12-intraday_sell-13:14/);
  ctx.ETF_TRACK.alerts = [{ ...confirmedSell, key: 'break_ma21' }];
  ctx.etfGuardRender();
  assert.match(slot.innerHTML, /guard-trade-2026-11-12-break_ma21-10:42/);
});

test('观察、非可操作、买入、回吐、追涨拦截和旧缓存都不生成横幅', () => {
  const fadeWarn = { key: 'guard-fade-2026-11-12-fade', level: 'warn', tag: '回吐', kind: 'fade', time: '10:42',
    title: '浮盈回吐 0.78pp', text: '峰值 +1.81% → 现在 +1.02%' };
  const cases = [
    { name: '观察信号', alerts: [{ key: 'observe', title: '观察', active: true }] },
    { name: '未确认卖出', alerts: [{ ...confirmedSell, active: false }] },
    { name: '缺少有效性标记的旧卖出', alerts: [{ ...confirmedSell, active: undefined }] },
    { name: '确认买入', alerts: [{ ...confirmedSell, side: 'buy' }] },
    { name: '回吐记录', alerts: [{ ...fadeWarn, active: true }] },
    { name: '破位状态', alerts: [], strength: broken },
    { name: '走弱状态', alerts: [], strength: weak },
    { name: '追涨 block', alerts: [], strength: { current: { kind: 'neutral' } } },
    { name: '新回吐缓存', alerts: [], fade: { date: '2026-11-12', warn: { ...fadeWarn, at: Date.now() - 5 * 60_000 } } },
    { name: '过期回吐缓存', alerts: [], fade: { date: '2026-11-12', warn: { ...fadeWarn, at: Date.now() - 50 * 60_000 } } },
    { name: '昨天回吐缓存', alerts: [], fade: { date: '2026-11-11', warn: { ...fadeWarn, at: Date.now() } } },
    { name: '没有 alerts 的旧行情缓存', alerts: undefined },
  ];
  for (const entry of cases) {
    const { ctx, slot } = mountContext();
    ctx.etfGuardRender();
    assert.notEqual(slot.innerHTML, '', '先挂上卖出横幅，以验证失效后会清空');
    ctx.ETF_TRACK.alerts = entry.alerts;
    if (entry.strength) ctx.ETF_TRACK.intradaySignals.strength = entry.strength;
    if (entry.fade) ctx.ETF_FADE = entry.fade;
    assert.equal(ctx.etfGuardState(), null, entry.name);
    ctx.etfGuardRender();
    assert.equal(slot.innerHTML, '', entry.name);
  }
});

test('回吐检查仍维护当日高点和阶段，但始终不记录、不弹窗、不响铃', () => {
  const records = [], toasts = [], beeps = [];
  let saves = 0;
  const ctx = vm.createContext({
    ETF_FADE: {},
    ETF_TRACK: { quote: { price: 2.960, high: 2.983, quoteTime: '2026-11-12 10:42:00', open: 2.970, prevClose: 2.942 },
      intraday: { points: [{ t: '09:31', price: 2.968 }, { t: '10:33', price: 2.983 }] } },
    etfTMarket: () => ({ date: '2026-11-12', quote: ctxQuote(), live: true, stale: false }),
    etfPosition: () => ({ shares: 10000, avgCost: 2.93 }),
    etfSaveFade: () => { saves++; },
    etfRecordAlert: a => records.push(a.key),
    etfToast: (...args) => toasts.push(args),
    etfBeep: (...args) => beeps.push(args),
  });
  function ctxQuote() { return ctx.ETF_TRACK.quote; }
  function assertSilent() {
    assert.deepEqual(records, []);
    assert.deepEqual(toasts, []);
    assert.deepEqual(beeps, []);
  }
  vm.runInContext(['etfFadeStage', 'etfFadeAlert', 'etfFadeCheck', 'etfDayHigh'].map(n => declaration(html, n)).join('\n'), ctx);
  assert.equal(ctx.etfFadeCheck().stage, 'fade');
  assert.equal(ctx.ETF_FADE.date, '2026-11-12');
  assert.equal(ctx.ETF_FADE.dayHigh, 2.983);
  assert.deepEqual(Array.from(ctx.ETF_FADE.stages), ['fade']);
  assertSilent();
  ctx.etfFadeCheck();   // 同一阶段重复调用只维护，不重复添加阶段
  assert.deepEqual(Array.from(ctx.ETF_FADE.stages), ['fade']);
  assertSilent();
  ctx.ETF_TRACK.quote.price = 2.921;   // 跌回成本只更新内部阶段
  ctx.ETF_TRACK.quote.high = 2.970;
  ctx.ETF_TRACK.intraday.points = [{ t: '10:43', price: 2.921 }];
  assert.equal(ctx.etfFadeCheck().stage, 'cost');
  assert.deepEqual(Array.from(ctx.ETF_FADE.stages), ['fade', 'cost']);
  assert.equal(ctx.ETF_FADE.dayHigh, 2.983);   // 新快照缺少旧高点也不能降低日高
  assertSilent();
  ctx.ETF_TRACK.quote.high = 3.001;
  ctx.etfFadeCheck();
  assert.equal(ctx.ETF_FADE.dayHigh, 3.001);
  assert.deepEqual(Array.from(ctx.ETF_FADE.stages), ['fade', 'cost']);
  assert.equal(saves, 4);
  assertSilent();
  // 行情不实时（收盘/延迟）不再累计。
  ctx.ETF_TRACK.quote.price = 2.90;
  ctx.ETF_TRACK.quote.high = 3.100;
  ctx.etfTMarket = () => ({ date: '2026-11-12', quote: ctxQuote(), live: false, stale: false });
  assert.equal(ctx.etfFadeCheck(), null);
  assert.equal(ctx.ETF_FADE.dayHigh, 3.001);
  assert.equal(saves, 4);
  assertSilent();
});
