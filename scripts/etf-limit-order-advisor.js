#!/usr/bin/env node
'use strict';

// 159509 纳指科技ETF · 盘中挂单档位决策脚本
// 数据源与 server.js 的 fetchTencentEtfQuote 同源（腾讯 qt.gtimg.cn）
//
// 设计要点：
//   1. 只输出「当下该做的那一笔」，不输出多档同时挂（A股限价单低开时会全部按开盘价成交，阶梯会失效）
//   2. 所有档位按当日昨收动态换算，不写死绝对价格
//   3. 不接券商下单接口，只输出建议参数；成交状态由用户通过 --first-done 告知
//
// 用法：
//   node scripts/etf-limit-order-advisor.js                      # 单次查询
//   node scripts/etf-limit-order-advisor.js --budget 6000        # 首批预算 6000 元
//   node scripts/etf-limit-order-advisor.js --watch 30           # 每 30 秒刷新
//   node scripts/etf-limit-order-advisor.js --simulate 2.72      # 离线回放指定价格
//   node scripts/etf-limit-order-advisor.js --first-done         # 告知第一笔已成交，进入第二笔判定

const https = require('https');

const CODE = 'sz159509';
const NAME = '纳指科技ETF景顺 (159509)';

// 档位相对「昨收」的跌幅；基准 2.797 时对应 2.763 / 2.727 / 2.680
const RULES = {
  firstPct: -1.22,   // 第一笔：试探档
  secondPct: -2.50,  // 第二笔：深跌补仓档
  breakPct: -4.18,   // 破位线：放量跌破则停手
  firstShare: 0.5,   // 第一笔占首批预算比例（另一半留活口）
  watchAfterOpenMin: 5, // 大幅低开后建议观察的分钟数
};

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
        Referer: 'https://finance.qq.com/',
      },
      timeout: 10000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

// 与 server.js fetchTencentEtfQuote 完全一致的字段解析
async function fetchQuote() {
  const txt = await httpGet(`https://qt.gtimg.cn/q=${CODE}`);
  const m = txt.match(/="([^"]+)"/);
  if (!m) throw new Error('行情返回格式异常');
  const f = m[1].split('~');
  const currentPrice = parseFloat(f[3]);
  const prevClose = parseFloat(f[4]);
  if (!Number.isFinite(currentPrice) || currentPrice < 0 || !Number.isFinite(prevClose) || prevClose <= 0) {
    throw new Error('行情价格无效');
  }
  const price = currentPrice === 0 ? prevClose : currentPrice;
  const ts = (f[30] || '').trim();
  return {
    price,
    prevClose,
    open: parseFloat(f[5]) || null,
    high: parseFloat(f[33]) || null,
    low: parseFloat(f[34]) || null,
    volume: parseFloat(f[6]) || 0,       // 手
    amount: parseFloat(f[37]) || 0,      // 万元
    iopv: parseFloat(f[78]) || null,
    premiumPct: parseFloat(f[77]),
    quoteTime: ts.length >= 14
      ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}`
      : null,
  };
}

// 近 5 日成交量均值（手），用于粗判是否放量；失败返回 null
async function fetchAvg5Volume() {
  try {
    const txt = await httpGet(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${CODE},day,,,6,qfq`);
    const j = JSON.parse(txt);
    const node = j && j.data && j.data[CODE];
    const bars = (node && (node.qfqday || node.day)) || [];
    const vols = bars.slice(-6, -1).map((b) => Number(b[5])).filter((v) => v > 0);
    return vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : null;
  } catch {
    return null;
  }
}

function beijingNow() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const p = {};
  for (const x of fmt.formatToParts(new Date())) p[x.type] = x.value;
  return {
    str: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`,
    date: `${p.year}-${p.month}-${p.day}`,
    hm: Number(p.hour) * 60 + Number(p.minute),
    weekday: new Date(`${p.year}-${p.month}-${p.day}T00:00:00+08:00`).getUTCDay(),
  };
}

function marketPhase(now) {
  if (now.weekday === 0 || now.weekday === 6) return { code: 'weekend', label: '周末休市' };
  if (now.hm >= 555 && now.hm < 570) return { code: 'auction', label: '集合竞价（可挂单）' };
  // 159509 因高溢价早盘停牌到 10:30 是常态，作为固定时段纳入规则，不当异常防
  if (now.hm >= 570 && now.hm < 630) return { code: 'halt', label: '早盘溢价停牌窗口（常态）' };
  if ((now.hm >= 630 && now.hm <= 690) || (now.hm >= 780 && now.hm <= 900)) {
    return { code: 'trading', label: '连续竞价' };
  }
  return { code: 'closed', label: '非交易时段' };
}

function lots(budget, price) {
  if (!(budget > 0) || !(price > 0)) return 0;
  return Math.floor(budget / price / 100) * 100;
}

function pct(px, base) {
  return ((px / base - 1) * 100).toFixed(2);
}

function decide({ q, avg5Vol, now, phase, budget, firstDone, simulated, openEstimate: est = null }) {
  // 关键：盘中基准是「今日昨收」；收盘后/周末，下一交易日基准变成「最新收盘价」。
  // 否则收盘后拿接口的 prevClose 算档位会整档偏移一天。
  const inSession = phase.code === 'trading' || phase.code === 'auction' || phase.code === 'halt';
  const base = inSession ? q.prevClose : q.price;
  const baseLabel = inSession ? '今日昨收' : '最新收盘（下一交易日基准）';
  const p1 = +(base * (1 + RULES.firstPct / 100)).toFixed(3);
  const p2 = +(base * (1 + RULES.secondPct / 100)).toFixed(3);
  const pb = +(base * (1 + RULES.breakPct / 100)).toFixed(3);
  const chgPct = (q.price / q.prevClose - 1) * 100;
  const firstBudget = budget * RULES.firstShare;
  const secondBudget = budget - firstBudget;

  // 粗判放量：当日累计成交量 ≥ 近5日均量的 60%（盘中未走完，故用 0.6 系数）
  const volumeRatio = avg5Vol ? q.volume / (avg5Vol * 0.6) : null;
  const heavyVolume = volumeRatio != null && volumeRatio >= 1;

  const lines = [];
  lines.push('══════════════════════════════════════════');
  lines.push(`  ${NAME} · 盘中挂单决策`);
  lines.push(`  时间 ${now.str}（北京） · ${phase.label}${simulated ? ' · 离线回放模式' : ''}`);
  lines.push('══════════════════════════════════════════');
  lines.push(`  昨收 ${q.prevClose.toFixed(3)}   今开 ${q.open != null ? q.open.toFixed(3) : '--'}   ${inSession ? '现价' : '最新收'} ${q.price.toFixed(3)} (当日 ${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(2)}%)`);
  lines.push(`  最高 ${q.high != null ? q.high.toFixed(3) : '--'}   最低 ${q.low != null ? q.low.toFixed(3) : '--'}   成交额 ${(q.amount / 10000).toFixed(2)} 亿`);
  if (q.iopv) lines.push(`  IOPV ${q.iopv.toFixed(3)}   参考溢价 ${Number.isFinite(q.premiumPct) ? q.premiumPct.toFixed(2) + '%' : '--'}`);
  if (volumeRatio != null) lines.push(`  量能粗判 当日量/近5日同期 ≈ ${volumeRatio.toFixed(2)}x${heavyVolume ? '（偏放量）' : '（未明显放量）'}`);
  lines.push(`  行情时间 ${q.quoteTime || '未知'}   首批预算 ${budget} 元（每笔约 ${firstBudget} 元）`);
  lines.push('──────────────────────────────────────────');
  lines.push(`  档位（按${baseLabel} ${base.toFixed(3)} 动态换算）：`);
  lines.push(`    第一笔 ${p1.toFixed(3)} (${RULES.firstPct}%)  · 第二笔 ${p2.toFixed(3)} (${RULES.secondPct}%)  · 破位线 ${pb.toFixed(3)} (${RULES.breakPct}%)`);
  if (est) {
    const fp = v => v == null ? '--' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
    lines.push('──────────────────────────────────────────');
    lines.push(est.diverged
      ? `  辅助判断 · 501312 ${fp(est.lofPct)} / 513520 ${fp(est.nikkeiPct)}（方向分歧，以 501312 为主锚，未加权）`
      : `  辅助判断 · 501312 ${fp(est.lofPct)} × 0.7 + 513520 ${fp(est.nikkeiPct)} × 0.3`);
    lines.push(`  估算 159509 开盘 ${fp(est.estPct)} ≈ ${est.estPrice.toFixed(3)}  · ${est.verdict}`);
  }
  lines.push('──────────────────────────────────────────');

  let action, price, qty, reason;
  if (phase.code === 'weekend' || phase.code === 'closed') {
    action = '不挂单（非交易时段）';
    reason = 'A股限价单当日有效、不能跨日预挂。以上为下一交易日的预案档位，开盘后再按实时价对照。';
  } else if (phase.code === 'halt') {
    action = firstDone ? '停牌窗口 · 不重复挂单' : '挂第一笔（停牌窗口预挂）';
    if (!firstDone) {
      price = p1.toFixed(3);
      qty = lots(firstBudget, p1);
    }
    reason = firstDone
      ? `9:30–10:30 早盘溢价停牌常态窗口，第一笔已成交；第二笔等 10:35 复牌后看盘口与量能再判。`
      : `9:30–10:30 是 159509 早盘溢价停牌常态窗口（固定规则，非异常）。停牌期间不撮合，直接预挂第一笔限价 ${p1.toFixed(3)}，10:30 复牌后按不高于该价成交（复牌低开则成交更便宜，不会被跳空甩掉）。第二笔不预挂，等 10:35 确认未放量破 ${pb.toFixed(3)} 再决定。`;
  } else if (q.amount <= 0 && phase.code === 'trading') {
    action = '不挂单（非常态零成交）';
    reason = '非 9:30–10:30 常态窗口出现零成交，可能是临时停牌或行情未更新，先不挂单，等恢复成交后再判。';
  } else if (q.price <= pb && heavyVolume) {
    action = '停手 · 撤销未成交挂单';
    reason = `已放量跌破破位线 ${pb.toFixed(3)}，属于下跌中继风险，不接飞刀；等企稳后按新基准重新评估。`;
  } else if (q.price <= pb) {
    action = '暂不补仓 · 只观察';
    reason = `价格已低于破位线 ${pb.toFixed(3)} 但量能未确认，先不新增；若随后放量破位则彻底停手。`;
  } else if (!firstDone && q.price <= p2) {
    action = '挂第一笔（仅此一笔）';
    price = p1.toFixed(3);
    qty = lots(firstBudget, q.price);
    reason = `大幅低开已越过第一/第二档。限价 ${price} 会以不高于 ${price} 的价格成交（低开时按更低的现价成交，更便宜）。`;
    reason += ` 第二笔暂不挂，等开盘后 ${RULES.watchAfterOpenMin} 分钟确认未放量破 ${pb.toFixed(3)} 再决定；用 --first-done 告知成交后运行本脚本判第二笔。`;
  } else if (!firstDone && q.price <= p1) {
    action = '挂第一笔（仅此一笔）';
    price = p1.toFixed(3);
    qty = lots(firstBudget, q.price);
    reason = `已到第一档（${RULES.firstPct}%）。不提前挂第二档，避免低开时多笔同时按开盘价成交导致仓位失控。`;
  } else if (firstDone && q.price <= p2) {
    action = '挂第二笔';
    price = p2.toFixed(3);
    qty = lots(secondBudget, q.price);
    reason = `第一笔已成交，且现价进入第二档（${RULES.secondPct}%）但仍未放量破 ${pb.toFixed(3)}，可补第二笔。`;
  } else if (firstDone) {
    action = '不挂单（等第二档）';
    reason = `第一笔已成交，现价尚未到第二档 ${p2.toFixed(3)}；留着剩余子弹，不追。`;
  } else {
    action = '不挂单（未到档位）';
    reason = `现价高于第一档 ${p1.toFixed(3)}，不追高、不临时改价；成交与否都收手，第二笔留到确认后。`;
  }

  lines.push(`  ▶ 动作：${action}`);
  if (price != null) {
    lines.push(`    限价：${price} 元   数量：${qty} 份（100 份整数倍，按限价上限最多占用 ${(qty * Number(price)).toFixed(1)} 元）`);
    lines.push(`    类型：限价委托 · 当日有效 · 挂完记录成交状态`);
  }
  lines.push(`  ▶ 依据：${reason}`);
  lines.push('──────────────────────────────────────────');
  lines.push('  边界：脚本只做规则计算，不预测美股收盘/溢价/后续涨跌，也不代下单。');
  lines.push('  下单前请以券商实时盘口与 IOPV 为准；本输出非投资建议。');
  lines.push('══════════════════════════════════════════');
  return {
    base, baseLabel, p1, p2, pb,
    price: q.price, prevClose: q.prevClose, chgPct: +chgPct.toFixed(2),
    open: q.open, high: q.high, low: q.low, amount: q.amount,
    iopv: q.iopv, premiumPct: Number.isFinite(q.premiumPct) ? q.premiumPct : null,
    volumeRatio: volumeRatio != null ? +volumeRatio.toFixed(2) : null,
    heavyVolume,
    phase: phase.code, phaseLabel: phase.label,
    budget, firstBudget, secondBudget, firstDone,
    action, orderPrice: price != null ? Number(price) : null,
    qty: qty || 0, reason,
    openEstimate: est,
    text: lines.join('\n'),
  };
}

// 用 9:30 正常交易的 501312（海外科技LOF）与 513520（日经ETF）辅助估算 159509 复牌开盘涨跌幅。
// 近 5 个交易日（20261216–20261222）分时回测：
//   501312@10:29 → 159509@10:31 方向 5/5 一致，平均绝对误差 0.43pp
//   513520@10:29 → 159509@10:31 方向 4/5 一致，平均绝对误差 0.82pp
// 因此以 501312 为主锚、513520 为交叉验证：同向时 0.7/0.3 加权，反向时取 501312 并标分歧。
// 只估计「净值预期」部分，159509 高溢价带来的复牌溢价扰动无法由这两只标的估计。
function buildOpenEstimate(proxies, base, p1) {
  if (!proxies || !Number.isFinite(base) || base <= 0) return null;
  const lof = Number.isFinite(proxies.lof && proxies.lof.changePct) ? proxies.lof.changePct : null;
  const nikkei = Number.isFinite(proxies.nikkei && proxies.nikkei.changePct) ? proxies.nikkei.changePct : null;
  if (lof == null && nikkei == null) return null;
  let estPct, diverged = false, mode, note;
  if (lof != null && nikkei != null) {
    if (lof * nikkei < 0) {
      estPct = lof; diverged = true; mode = 'lof_only_diverged';
      note = '两标的涨跌方向分歧，以更贴近纳指科技成分的 501312 为主锚；分歧说明亚洲科技与美股预期未共振，估参考价值下降。';
    } else {
      estPct = lof * 0.7 + nikkei * 0.3; mode = 'weighted';
      note = '两标的同向，按 0.7×501312 + 0.3×513520 加权（近5日回测口径）；只估净值预期，不含 159509 高溢价的复牌扰动。';
    }
  } else if (lof != null) {
    estPct = lof; mode = 'lof_only';
    note = '日经ETF 数据暂缺，仅按 501312 主锚估算。';
  } else {
    estPct = nikkei; mode = 'nikkei_only';
    note = '501312 数据暂缺，仅按 513520 估算，可靠性较低。';
  }
  const estPctR = +estPct.toFixed(2);
  const estPrice = +(base * (1 + estPctR / 100)).toFixed(3);
  const gapToFirst = Number.isFinite(p1) ? +((estPrice / p1 - 1) * 100).toFixed(2) : null;
  let verdict;
  if (gapToFirst == null) verdict = '';
  else if (estPrice > p1) verdict = `估算开盘高于第一档 ${p1.toFixed(3)}（+${gapToFirst.toFixed(2)}%），第一笔限价可能不成交，不追价`;
  else verdict = `估算开盘已到/低于第一档 ${p1.toFixed(3)}（${gapToFirst.toFixed(2)}%），限价单将按更低开盘价成交`;
  return {
    lofPct: lof != null ? +lof.toFixed(2) : null,
    nikkeiPct: nikkei != null ? +nikkei.toFixed(2) : null,
    estPct: estPctR, estPrice, diverged, mode, note, verdict,
    gapToFirst,
  };
}

// 9:30 正常交易的辅助标的行情（501312 海外科技LOF / 513520 日经ETF）
async function fetchProxyQuotes() {
  const txt = await httpGet('https://qt.gtimg.cn/q=sh501312,sh513520');
  const out = {};
  for (const m of txt.matchAll(/v_(sh501312|sh513520)="([^"]+)"/g)) {
    const f = m[2].split('~');
    const price = parseFloat(f[3]), prevClose = parseFloat(f[4]);
    if (Number.isFinite(price) && price > 0 && Number.isFinite(prevClose) && prevClose > 0) {
      out[m[1] === 'sh501312' ? 'lof' : 'nikkei'] = {
        changePct: (price - prevClose) / prevClose * 100, price, prevClose,
      };
    }
  }
  return Object.keys(out).length ? out : null;
}

function parseArgs(argv) {
  const a = { budget: 6000, watch: 0, firstDone: false, simulate: null, phase: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--budget') a.budget = Number(argv[++i]);
    else if (k === '--watch') a.watch = Number(argv[++i]);
    else if (k === '--first-done') a.firstDone = true;
    else if (k === '--simulate') a.simulate = Number(argv[++i]);
    else if (k === '--phase') a.phase = argv[++i];
    else if (k === '--help' || k === '-h') a.help = true;
  }
  return a;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log([
      '用法：node scripts/etf-limit-order-advisor.js [选项]',
      '  --budget <元>      首批总预算，默认 6000（拆成两笔各半）',
      '  --watch <秒>       轮询间隔，默认 0（只跑一次）',
      '  --first-done       第一笔已成交，切换到第二笔判定',
      '  --simulate <价格>  用指定现价离线回放规则（不请求网络行情）',
      '  --phase <阶段>     auction | halt | trading | closed | weekend（配合 --simulate）',
    ].join('\n'));
    return;
  }
  if (!Number.isFinite(args.budget) || args.budget <= 0) throw new Error('--budget 需为正数');

  const PHASE_LABELS = {
    auction: '集合竞价（可挂单）', halt: '早盘溢价停牌窗口（常态）',
    trading: '连续竞价', closed: '非交易时段', weekend: '周末休市',
  };

  const run = async () => {
    const now = beijingNow();
    const phase = args.phase && PHASE_LABELS[args.phase]
      ? { code: args.phase, label: PHASE_LABELS[args.phase] }
      : args.simulate != null
        ? { code: 'trading', label: '离线回放 · 模拟盘中' }
        : marketPhase(now);
    const avg5Vol = args.simulate != null ? null : await fetchAvg5Volume();
    const real = args.simulate != null ? null : await fetchQuote();
    const q = real ? { ...real } : {
      price: args.simulate,
      prevClose: 2.797,   // 离线回放固定基准：2026-12-22 收盘价
      open: args.simulate,
      high: args.simulate,
      low: args.simulate,
      volume: 300000,
      amount: 100000,
      iopv: null,
      premiumPct: NaN,
      quoteTime: '离线回放',
    };
    const opts = { q, avg5Vol, now, phase, budget: args.budget, firstDone: args.firstDone, simulated: args.simulate != null };
    const baseResult = decide(opts);
    const proxyQuotes = args.simulate != null ? null : await fetchProxyQuotes().catch(() => null);
    const est = proxyQuotes ? buildOpenEstimate(proxyQuotes, baseResult.base, baseResult.p1) : null;
    console.log(decide({ ...opts, openEstimate: est }).text);
  };

  if (args.watch > 0) {
    const tick = async () => {
      try { await run(); } catch (e) { console.error(`[${beijingNow().str}] 取数失败：${e.message}`); }
    };
    await tick();
    setInterval(tick, args.watch * 1000);
  } else {
    await run();
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('错误：' + e.message); process.exitCode = 1; });
}

module.exports = { RULES, decide, marketPhase, beijingNow, lots, buildOpenEstimate };
