#!/usr/bin/env node
// Local-only daily inspection. No network calls and no platform mutations.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SCHEMAS = {
  ads: 'date,campaign_id,sku,currency,impressions,clicks,orders,units,sales,spend',
  products: 'sku,name,currency,unit_non_ad_cost,cost_complete,cost_as_of,content_language,verified_facts',
  inventory: 'date,sku,available_units,avg_daily_units,lead_time_days',
  reviews: 'review_id,date,sku,rating,text',
};
const fail = message => { throw new Error(message); };
const ratio = (a, b) => b > 0 ? a / b : null;
const round = n => n === null ? null : Math.round((n + Number.EPSILON) * 10000) / 10000;
const sum = (rows, key) => rows.reduce((n, row) => n + row[key], 0);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const md = value => escape(value).replace(/\|/g, '&#124;').replace(/[\r\n]+/g, ' ').replace(/([\\`*_\[\]])/g, '\\$1');
const number = n => n === null || n === undefined ? '不适用' : n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const percent = n => n === null ? '不适用' : `${number(n * 100)}%`;

export function parseCSV(raw, label = 'CSV') {
  const text = raw.replace(/^\uFEFF/, '');
  const rows = []; let row = [], field = '', state = 'plain';
  const pushField = () => { row.push(field.trim()); field = ''; state = 'plain'; };
  const pushRow = () => { pushField(); if (row.some(x => x !== '')) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (state === 'quoted') {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else state = 'closed';
      } else field += ch;
    } else if (ch === ',') pushField();
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; pushRow(); }
    else if (ch === '"' && field === '' && state === 'plain') state = 'quoted';
    else if (state === 'closed' || ch === '"') fail(`${label}: 非法 CSV 引号`);
    else field += ch;
  }
  if (state === 'quoted') fail(`${label}: CSV 引号未闭合`);
  if (field !== '' || row.length || state === 'closed') pushRow();
  if (!rows.length) fail(`${label}: 缺少表头`);
  const headers = rows.shift();
  if (headers.some(x => !x) || new Set(headers).size !== headers.length) fail(`${label}: 空白或重复表头`);
  return { headers, rows: rows.map((cells, i) => {
    if (cells.length !== headers.length) fail(`${label}: 数据记录 ${i + 1} 列数不符`);
    return Object.fromEntries(headers.map((h, j) => [h, cells[j]]));
  }) };
}

function dateValue(value, label) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '') || Number.isNaN(Date.parse(value)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) fail(`${label}: 必须是有效 YYYY-MM-DD 日期`);
  return value;
}
function numeric(value, label, integer = false) {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(String(value)) || !Number.isFinite(Number(value))) fail(`${label}: 必须填写非负数字（小数点格式，无千分位）`);
  const result = Number(value);
  if (result > 1e12 || (integer && !Number.isSafeInteger(result))) fail(`${label}: 数值超范围或必须为整数`);
  return result;
}
function requireText(value, label) { if (typeof value !== 'string' || !value.trim()) fail(`${label}: 不可为空`); return value; }
function validateConfig(config) {
  if (!config || config.schema_version !== 1) fail('config.json: schema_version 必须为 1');
  for (const key of ['store_id', 'platform', 'currency', 'timezone', 'attribution_note']) requireText(config[key], `config.${key}`);
  if (!/^[A-Z]{3}$/.test(config.currency)) fail('config.currency: 必须是三位大写币种代码');
  try { new Intl.DateTimeFormat('en', { timeZone: config.timezone }); } catch { fail('config.timezone: 无效时区'); }
  if (config.demo !== undefined && typeof config.demo !== 'boolean') fail('config.demo: 必须为布尔值');
  const thresholds = { min_clicks: 30, min_orders: 3, stock_buffer_days: 3, ...config.thresholds };
  for (const key of Object.keys(thresholds)) {
    if (!['min_clicks', 'min_orders', 'stock_buffer_days', 'ctr_watch'].includes(key)) fail(`未知阈值 ${key}`);
    thresholds[key] = numeric(thresholds[key], `thresholds.${key}`, key.startsWith('min_'));
  }
  if (!thresholds.min_clicks || !thresholds.min_orders || (thresholds.ctr_watch ?? 0) > 1) fail('样本阈值必须大于零，ctr_watch 必须在 0~1');
  return { schema_version: 1, store_id: config.store_id, platform: config.platform, currency: config.currency, timezone: config.timezone, attribution_note: config.attribution_note, demo: config.demo === true, thresholds };
}
function loadData(input, date) {
  const configPath = path.join(input, 'config.json');
  const configRaw = fs.readFileSync(configPath);
  const config = validateConfig(JSON.parse(configRaw.toString('utf8').replace(/^\uFEFF/, '')));
  const fingerprint = (file, bytes) => ({ file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  const manifest = [fingerprint('config.json', configRaw)], data = {}, coverage = {};
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    const file = path.join(input, `${name}.csv`);
    if (!fs.existsSync(file)) { data[name] = []; coverage[name] = { status: '未提供', total: 0, selected: 0, excluded: 0 }; continue; }
    const bytes = fs.readFileSync(file), parsed = parseCSV(bytes.toString('utf8'), `${name}.csv`);
    const missing = schema.split(',').filter(h => !parsed.headers.includes(h));
    if (missing.length) fail(`${name}.csv: 缺少列 ${missing.join(', ')}`);
    const seen = new Set();
    const rows = parsed.rows.map((source, i) => {
      const row = Object.fromEntries(schema.split(',').map(k => [k, source[k]]));
      const label = `${name}.csv 记录${i + 1}`;
      requireText(row.sku, `${label}.sku`);
      if (name !== 'products') dateValue(row.date, `${label}.date`);
      const keys = name === 'ads' ? ['date', 'campaign_id', 'sku'] : name === 'products' ? ['sku'] : name === 'reviews' ? ['review_id'] : ['date', 'sku'];
      for (const key of keys) requireText(row[key], `${label}.${key}`);
      const unique = JSON.stringify(keys.map(k => row[k]));
      if (seen.has(unique)) fail(`${label}: 重复记录 ${unique}`); seen.add(unique);
      if ('currency' in row && row.currency !== config.currency) fail(`${label}: 币种与配置不一致，禁止混算`);
      if (name === 'ads') {
        for (const key of ['impressions', 'clicks', 'orders', 'units', 'sales', 'spend']) row[key] = numeric(row[key], `${label}.${key}`, !['sales', 'spend'].includes(key));
        if ((row.orders === 0 && (row.units > 0 || row.sales > 0)) || row.units < row.orders) fail(`${label}: 订单、件数、销售额不一致`);
      }
      if (name === 'inventory') for (const key of ['available_units', 'avg_daily_units', 'lead_time_days']) row[key] = numeric(row[key], `${label}.${key}`, key === 'available_units');
      if (name === 'reviews') {
        row.rating = numeric(row.rating, `${label}.rating`, true);
        if (row.rating < 1 || row.rating > 5) fail(`${label}: 评分须为1~5`);
        requireText(row.text, `${label}.text`);
      }
      if (name === 'products') {
        requireText(row.name, `${label}.name`);
        if (!['true', 'false'].includes(row.cost_complete)) fail(`${label}: cost_complete 须为 true/false`);
        row.cost_complete = row.cost_complete === 'true';
        if (row.unit_non_ad_cost !== '') row.unit_non_ad_cost = numeric(row.unit_non_ad_cost, `${label}.unit_non_ad_cost`);
        else row.unit_non_ad_cost = null;
        if (row.cost_complete && row.unit_non_ad_cost === null) fail(`${label}: 成本标记完整但缺少金额`);
        if (row.cost_complete || row.cost_as_of) {
          dateValue(row.cost_as_of, `${label}.cost_as_of`);
          if (row.cost_as_of > date) fail(`${label}: 成本日期晚于巡检日期`);
        }
        if (row.verified_facts) requireText(row.content_language, `${label}.content_language`);
        row.verified_facts = row.verified_facts.split('|').map(x => x.trim()).filter(Boolean);
      }
      return row;
    });
    data[name] = name === 'products' ? rows : rows.filter(row => row.date === date);
    coverage[name] = { status: data[name].length ? '已读取' : '当日无记录', total: rows.length, selected: data[name].length, excluded: rows.length - data[name].length };
    manifest.push(fingerprint(`${name}.csv`, bytes));
  }
  if (['ads', 'inventory', 'reviews'].every(k => coverage[k].status === '未提供')) fail('至少提供 ads.csv、inventory.csv、reviews.csv 中的一张');
  return { config, manifest, data, coverage };
}
const TOPICS = [
  ['容量/尺寸', /容量|尺寸|大小|capacity|size|dimens|tamanho|capacidade/iu],
  ['包装/配件', /包装|配件|充电器|charger|accessor|package|embalagem|carregador|acess[oó]rio/iu],
  ['质量/功能', /质量|故障|坏了|不能|quality|broken|defect|qualidade|defeito|quebrad/iu],
  ['物流/履约', /物流|配送|延迟|晚了|delivery|shipping|late|entrega|atras/iu],
];

export function inspect(input, date) {
  dateValue(date, '--date');
  const { config, manifest, data, coverage } = loadData(input, date);
  const products = new Map(data.products.map(p => [p.sku, p]));
  const tasks = [], warnings = [];
  const add = (priority, area, sku, evidence, action) => tasks.push({ id: `T${String(tasks.length + 1).padStart(3, '0')}`, priority, area, sku, evidence, action, status: '待人工复核' });
  const ads = data.ads.map(row => {
    const product = products.get(row.sku);
    const complete = product?.cost_complete === true;
    const pre = complete ? row.sales - row.units * product.unit_non_ad_cost : null;
    const contribution = pre === null ? null : pre - row.spend;
    const enough = row.clicks >= config.thresholds.min_clicks && row.orders >= config.thresholds.min_orders;
    const metrics = { ctr: ratio(row.clicks, row.impressions), cvr: ratio(row.orders, row.clicks), cpc: ratio(row.spend, row.clicks), roas: ratio(row.sales, row.spend), acos: ratio(row.spend, row.sales), pre_ad_contribution: pre, post_ad_contribution: contribution, breakeven_roas: pre > 0 && row.sales > 0 ? row.sales / pre : null };
    const evidence = `${row.campaign_id}：点击${row.clicks}，SKU订单${row.orders}，销售额${row.sales}，花费${row.spend} ${config.currency}`;
    let status = '待复核';
    if (!complete) { status = '成本缺失，无法判断盈亏'; add('P1', '广告/成本', row.sku, evidence, '补全非广告成本和核算日期，再判断盈亏；不得用销售额代替利润。'); }
    else if (contribution < 0) { status = enough ? '本日广告后贡献为负' : '本日贡献为负，样本有限'; add(enough ? 'P1' : 'P2', '广告', row.sku, `${evidence}；广告后贡献${number(contribution)}`, enough ? '优先复核成本与归因成熟度，再结合更长窗口定位问题；本轮仅生成建议。' : '核对归因窗口并观察更多数据，不能仅凭本日样本判断长期表现。'); }
    else status = enough ? '本日贡献非负，待持续观察' : '样本有限，待观察';
    if (row.orders === 0 && row.spend > 0) add('P2', '广告', row.sku, evidence, '存在广告消耗但未归因订单；检查归因延迟、流量匹配和页面，不直接推定素材或定价有错。');
    if (row.sales > 0 && pre !== null && pre <= 0) add('P1', '成本', row.sku, evidence, '按现有成本，广告前贡献已不为正；不存在有限的盈亏线ROAS，先核对售价与成本。');
    if (config.thresholds.ctr_watch !== undefined && row.impressions > 0 && row.clicks >= config.thresholds.min_clicks && metrics.ctr < config.thresholds.ctr_watch) add('P2', '广告/素材', row.sku, evidence, 'CTR低于自定义观察阈值，结合历史与投放位置检查；不能据此确认主图是原因。');
    if (row.orders > row.clicks || row.clicks > row.impressions || (row.spend > 0 && row.clicks === 0)) warnings.push(`${row.campaign_id}/${row.sku}：点击、曝光、花费或订单关系需核对计费与归因口径。`);
    return { ...row, ...Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, round(v)])), cost_as_of: product?.cost_as_of || null, unit_non_ad_cost: complete ? product.unit_non_ad_cost : null, sample_sufficient_for_review: enough, status };
  });
  const inventory = data.inventory.map(row => {
    const days = ratio(row.available_units, row.avg_daily_units);
    let status = '按当前日均销量未触发补货提醒';
    if (row.available_units === 0) { status = '可售库存为零'; add('P1', '库存', row.sku, `可售库存0；日均销量${row.avg_daily_units}`, '核对库存同步、在途和补货计划；不得把零库存当作已经补货。'); }
    else if (days === null) { status = '日均销量为零，无法估计覆盖天数'; add('P2', '库存', row.sku, `库存${row.available_units}，日均销量0`, '确认销量统计周期、是否新品或长期无销量。'); }
    else if (days <= row.lead_time_days + config.thresholds.stock_buffer_days) { status = '覆盖天数不足补货周期与缓冲'; add('P1', '库存', row.sku, `覆盖${number(days)}天；补货${row.lead_time_days}天＋缓冲${config.thresholds.stock_buffer_days}天`, '核对在途库存、销量变化与可用资金，生成补货待办，不自动下采购单。'); }
    return { ...row, cover_days: round(days), status };
  });
  const reviews = data.reviews.map(row => ({ ...row, topics: TOPICS.filter(([, re]) => re.test(row.text)).map(([name]) => name), classification: '关键词初筛，待语义复核' }));
  const draftMap = new Map();
  for (const review of reviews) {
    if (!review.topics.length) review.topics = ['其他'];
    if (review.rating > 3) continue;
    add('P2', '评论', review.sku, `${review.review_id}，评分${review.rating}，候选主题：${review.topics.join('/')}`, '阅读原文核对语义，确认是信息表达、产品还是履约问题；不自动认定买家误解。');
    if (!review.topics.some(t => ['容量/尺寸', '包装/配件'].includes(t))) continue;
    if (!draftMap.has(review.sku)) {
      const product = products.get(review.sku);
      draftMap.set(review.sku, { sku: review.sku, review_ids: [], language: product?.content_language || null, facts: product?.verified_facts || [], status: product?.verified_facts.length ? '事实型补充草稿，待对照当前页面复核' : '产品事实缺失，暂停生成买家文案', placement: '详情页参数/包装清单；缺少当前页面，不能声称已修改', source: `products.csv / ${review.sku} / verified_facts` });
    }
    draftMap.get(review.sku).review_ids.push(review.review_id);
  }
  const totals = Object.fromEntries(['impressions', 'clicks', 'orders', 'units', 'sales', 'spend'].map(k => [k, sum(ads, k)]));
  const costCoverage = ads.filter(row => row.post_ad_contribution !== null).length;
  const overall = { ...Object.fromEntries(Object.entries(totals).map(([k,v]) => [k, ads.length ? v : null])), ctr: ratio(totals.clicks, totals.impressions), cvr: ratio(totals.orders, totals.clicks), cpc: ratio(totals.spend, totals.clicks), roas: ratio(totals.sales, totals.spend), acos: ratio(totals.spend, totals.sales), cost_covered_rows: costCoverage, ad_rows: ads.length, post_ad_contribution: ads.length && costCoverage === ads.length ? sum(ads, 'post_ad_contribution') : null };
  if (ads.length && costCoverage !== ads.length) warnings.push('部分广告行缺少完整成本，整体广告后贡献不计算；不能把已知部分当作全店利润。');
  if (ads.some(row => row.cost_as_of && row.cost_as_of < date)) warnings.push('部分成本早于巡检日期，请确认期间价格、税费和履约成本没有变化。');
  for (const [module, status] of Object.entries(coverage)) if (status.status !== '已读取') warnings.push(`${module}：${status.status}，不等于检查通过。`);
  const topics = Object.fromEntries([...TOPICS.map(([name]) => name), '其他'].map(topic => [topic, reviews.filter(r => r.topics.includes(topic)).length]));
  return { version: '1.0.0', date, generated_at: new Date().toISOString(), config, coverage, manifest, warnings, overall: Object.fromEntries(Object.entries(overall).map(([k,v]) => [k, round(v)])), ads, inventory, reviews, review_topics: topics, tasks: tasks.sort((a,b) => a.priority.localeCompare(b.priority)), listing_drafts: [...draftMap.values()] };
}

function table(headers, rows) {
  return `| ${headers.map(md).join(' | ')} |\n| ${headers.map(() => '---').join(' | ')} |\n${rows.map(row => `| ${row.map(md).join(' | ')} |`).join('\n')}`;
}
function sections(report) {
  return [
    ['数据覆盖', ['模块', '状态', '当日记录', '其他日期排除'], Object.entries(report.coverage).map(([k,v]) => [k, v.status, v.selected, v.excluded])],
    ['广告巡检', ['广告组 / SKU', 'ROAS', '盈亏线ROAS', '广告后贡献', '成本日期', '状态'], report.ads.map(r => [`${r.campaign_id} / ${r.sku}`, number(r.roas), number(r.breakeven_roas), number(r.post_ad_contribution), r.cost_as_of || '缺失', r.status])],
    ['广告漏斗', ['广告组 / SKU', '曝光', '点击', 'SKU订单计数', 'CTR', 'CVR', 'CPC', 'ACoS'], report.ads.map(r => [`${r.campaign_id} / ${r.sku}`, r.impressions, r.clicks, r.orders, percent(r.ctr), percent(r.cvr), number(r.cpc), percent(r.acos)])],
    ['库存巡检', ['SKU', '可售库存', '覆盖天数', '状态'], report.inventory.map(r => [r.sku, r.available_units, number(r.cover_days), r.status])],
    ['评论初筛（不是根因判断）', ['评论ID / SKU', '评分', '候选主题', '原文'], report.reviews.map(r => [`${r.review_id} / ${r.sku}`, r.rating, r.topics.join('/'), r.text])],
    ['优先待办', ['优先级 / ID', '模块 / SKU', '证据', '建议动作'], report.tasks.map(r => [`${r.priority} / ${r.id}`, `${r.area} / ${r.sku}`, r.evidence, r.action])],
  ];
}
export function renderMarkdown(report) {
  return `# ${report.config.demo ? '【虚构演示】' : ''}每日运营巡检 · ${report.date}\n\n店铺：${md(report.config.store_id)} · 平台：${md(report.config.platform)} · 币种：${report.config.currency} · 时区：${md(report.config.timezone)}\n\n${md(report.config.attribution_note)}\n\n广告销售额：${number(report.overall.sales)}；广告花费：${number(report.overall.spend)}；整体 ROAS：${number(report.overall.roas)}；ACoS：${percent(report.overall.acos)}。\n\n成本覆盖 ${report.overall.cost_covered_rows}/${report.overall.ad_rows} 行；整体广告后贡献：${number(report.overall.post_ad_contribution)}。贡献按所填成本估算，不是净利润；订单总和是 SKU 订单计数，未经跨 SKU 去重。\n\n## 待核对事项\n\n${report.warnings.length ? report.warnings.map(w => `- ${md(w)}`).join('\n') : '无额外数据提醒；不代表运营无需复核。'}\n\n${sections(report).map(([title, headers, rows]) => `## ${title}\n\n${rows.length ? table(headers, rows) : '本日无可展示记录，请结合数据覆盖状态。'}`).join('\n\n')}\n\n## 执行边界\n\n本次只生成报告和草稿，没有修改店铺、广告、库存或发送消息。P1=优先复核，P2=常规跟进。阈值不是统计显著性检验。\n`;
}
export function renderHTML(report) {
  const body = sections(report).map(([title, heads, rows]) => `<section><h2>${escape(title)}</h2>${rows.length ? `<div class="scroll"><table><thead><tr>${heads.map(h => `<th>${escape(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${escape(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '<p>本日无可展示记录，请结合数据覆盖状态。</p>'}</section>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>每日运营巡检 ${escape(report.date)}</title><style>body{margin:0;background:#f3f6fa;color:#182a3d;font:15px/1.7 system-ui,"Microsoft YaHei",sans-serif}main{max-width:1200px;margin:auto;padding:36px 24px}header{background:#173a52;color:white;padding:28px;border-radius:16px}h1{margin:6px 0;font-size:30px}.label{letter-spacing:2px;color:#8de0ca;font-size:12px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin:22px 0}.card,section{background:white;border:1px solid #dce5ed;border-radius:12px;padding:20px}.value{font-size:30px;font-weight:700;color:#176f64}section{margin:18px 0}h2{font-size:20px;margin:0 0 14px}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;min-width:650px}th,td{text-align:left;padding:12px;border-bottom:1px solid #e5ebf0;vertical-align:top}th{background:#edf4f7;font-size:13px}td{overflow-wrap:anywhere}p,li{overflow-wrap:anywhere}.muted{color:#627487}.notice{border-left:4px solid #d99b37}.draft{border-left:4px solid #249e8f}footer{color:#627487;padding:20px 0}@media print{body{background:white}main{padding:0}section,.card{break-inside:avoid}.scroll{overflow:visible}table{min-width:0}header{color:#182a3d;background:white}}</style><main><header><div class="label">DAILY OPERATIONS REVIEW · ${report.config.demo ? '虚构演示数据' : '本地数据巡检'}</div><h1>每日运营巡检 · ${escape(report.date)}</h1><div>${escape(report.config.store_id)} / ${escape(report.config.platform)} / ${report.config.currency} / ${escape(report.config.timezone)}</div></header><div class="cards">${[['广告销售额',number(report.overall.sales)],['广告花费',number(report.overall.spend)],['整体 ROAS',number(report.overall.roas)],['待办事项',report.tasks.length]].map(([k,v])=>`<div class="card"><div class="muted">${escape(k)}</div><div class="value">${escape(v)}</div></div>`).join('')}</div><section class="notice"><h2>数据口径与待核对事项</h2><p>${escape(report.config.attribution_note)}</p><p>成本覆盖 ${report.overall.cost_covered_rows}/${report.overall.ad_rows} 行；整体广告后贡献：${number(report.overall.post_ad_contribution)}。贡献不是净利润；SKU订单计数未经跨SKU去重。</p><ul>${report.warnings.map(w=>`<li>${escape(w)}</li>`).join('')}</ul></section>${body}<section class="draft"><h2>事实型文案补充草稿</h2>${report.listing_drafts.length ? report.listing_drafts.map(d=>`<h3>${escape(d.sku)} · ${escape(d.language || '待补语言')}</h3><p>${escape(d.status)}。关联评论：${escape(d.review_ids.join(', '))}</p><ul>${d.facts.map(f=>`<li>${escape(f)}</li>`).join('')}</ul><p class="muted">来源：${escape(d.source)}。${escape(d.placement)}</p>`).join('') : '<p>本日未生成文案补充候选。</p>'}</section><footer>仅生成报告和草稿；未修改店铺、预算或库存。评论分类为关键词初筛，需复核原文。P1=优先复核，P2=常规跟进。生成于 ${escape(report.generated_at)}</footer></main></html>`;
}
function renderDrafts(report) {
  return `# 商品文案补充草稿\n\n${report.config.demo ? '虚构演示数据。' : ''}以下只摘录用户确认的产品事实。未提供旧页面，不虚构修改前内容；非自动发布文案。\n\n${report.listing_drafts.map(d => `## ${md(d.sku)}\n\n状态：${md(d.status)}；语言：${md(d.language || '待补')}。\n\n关联评论：${d.review_ids.map(md).join('、')}。\n\n${d.facts.length ? d.facts.map(f => `- ${md(f)}`).join('\n') : '请先补充已核实的产品参数/包装清单。'}\n\n来源：${md(d.source)}。建议位置：${md(d.placement)}。`).join('\n\n') || '本日没有触发文案补充候选。'}\n`;
}
export function writeReport(report, output) {
  fs.mkdirSync(output, { recursive: true });
  const runDir = path.join(output, `${report.date}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0,8)}`);
  fs.mkdirSync(runDir);
  const tasks = report.tasks.map(t => `- [ ] **${t.priority} ${t.id} · ${md(t.sku)}**：${md(t.action)}\n  - 证据：${md(t.evidence)}；状态：${md(t.status)}`).join('\n');
  const files = { 'report.json': JSON.stringify(report, null, 2), 'report.md': renderMarkdown(report), 'report.html': renderHTML(report), 'actions.md': `# ${report.config.demo ? '【演示】' : ''}运营待办 · ${report.date}\n\nP1=优先复核；P2=常规跟进。所有条目均未代执行。\n\n${tasks || '本日未生成待办；请先确认数据覆盖完整。'}\n`, 'listing-drafts.md': renderDrafts(report) };
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(runDir, name), content, { encoding: 'utf8', flag: 'wx' });
  return runDir;
}
function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) { console.log('node inspect.mjs --input <数据目录> --date YYYY-MM-DD --out <报告目录>\n必需 config.json；ads/inventory/reviews.csv 至少一张。只读取本地文件。'); return; }
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (!['--input', '--date', '--out'].includes(key) || !args[i + 1] || args[i + 1].startsWith('--') || key in options) fail(`无效或重复参数：${key}`);
    options[key] = args[i + 1];
  }
  for (const key of ['--input', '--date', '--out']) if (!options[key]) fail(`缺少 ${key}，使用 --help 查看用法`);
  const report = inspect(path.resolve(options['--input']), options['--date']);
  const runDir = writeReport(report, path.resolve(options['--out']));
  console.log(JSON.stringify({ status: 'ok', demo: report.config.demo, run_dir: runDir, report: path.join(runDir, 'report.html'), tasks: report.tasks.length, warnings: report.warnings.length }, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(`[INPUT_OR_RUN_ERROR] ${error.message}`); process.exitCode = 1; }
}
