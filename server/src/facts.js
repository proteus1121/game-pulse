// What GA4 tells about removals of one game, boiled down to a small table of
// facts with every percentage already worked out. The AI only words it.
import {CFG} from './config.js';
const G = CFG.groups, num = v => Number(v) || 0;
const KEY = ['countryId', 'cityId', 'deviceModel', 'operatingSystemVersion'];
export const MIN_INSTALLS = 30, MIN_DAY = 100;
const SERVICE = new Set(['session_start', 'first_open', 'app_update', 'user_engagement', 'screen_view', 'game_ready', 'app_clear_data',
  'os_update', 'firebase_campaign', 'notification_receive', 'notification_dismiss', '(not set)', '', G.remove,
  // technical ones: sent by themselves, the AI took them for the players' own choice
  'app_bg', 'device_q', 'onboard', 'notif_shown', 'notif_perm', 'buy_result', 'cash_buy_result', 'iap_result', 'ads_removed_state', ...G.quit, ...G.crash]);
// plain-words name without the "(0.14)" tag, or null: the AI would only guess at a bare event name
const evName = e => /_result$/.test(e) ? null : ((CFG.events || {})[e] || (G.ads[e] ? 'Реклама: ' + G.ads[e] : '')).replace(/\s*\(\d[\d.]*\)$/, '') || null;
const countryName = (() => { try { const d = new Intl.DisplayNames(['ru'], {type: 'region'}); return c => d.of(c) || c; } catch { return c => c; } })();
const pct = v => Math.round(v * 100) + '%';

const dev = {notExpression: {filter: {fieldName: 'deviceModel', stringFilter: {matchType: 'FULL_REGEXP', value: CFG.excludeDeviceRegex}}}};
const and = (...e) => ({andGroup: {expressions: [dev, ...e]}});
const events = values => ({filter: {fieldName: 'eventName', inListFilter: {values}}});
const body = (dims, metrics, dr, filter, more) => Object.assign({dateRanges: dr, dimensions: dims.map(name => ({name})),
  metrics: metrics.map(name => ({name})), dimensionFilter: filter}, more);

// Row limits are tight on purpose: the free plan gives a run 10 ms of CPU, and
// most of it goes to parsing GA4's answers.
// Of those who installed on these days, how many removed the game that day or the
// next one: the same people above and below the line. The days end two days ago,
// so that everybody has had the full time.
// One day: yesterday's new players who removed it the same day, against the 7 days before.
export function cohortDays(today, days) {
  const iso = k => new Date(Date.parse(today) - k * 864e5).toISOString().slice(0, 10);
  if (days === 1) return {cur: {startDate: iso(1), endDate: iso(1)}, prev: {startDate: iso(8), endDate: iso(2)}};
  return {cur: {startDate: iso(days + 1), endDate: iso(2)}, prev: {startDate: iso(2 * days + 1), endDate: iso(days + 2)}};
}
function cohort(names, range, dims, filter, more) {
  const b = body(['cohort', 'cohortNthDay', ...dims, 'eventName'], ['totalUsers'], null, filter, Object.assign({cohortSpec: {
    cohorts: names.map(name => ({name, dimension: 'firstSessionDate', dateRange: range[name]})), cohortsRange: {granularity: 'DAILY', startOffset: 0, endOffset: 1}}}, more));
  delete b.dateRanges;   // not allowed together with cohorts
  return b;
}

// run: (reportBody) => rows as objects; today: YYYY-MM-DD in the property's time zone
export async function collect(run, today) {
  // the last full day; a game with too few installs a day gets a longer period
  for (const days of [1, 7, 28]) {
    const one = days === 1;
    // GA4 refuses endOffset 0, so the next day's rows are dropped here
    const same = rows => one ? rows.filter(r => r.cohortNthDay === '0000') : rows;
    const cur = one ? {startDate: 'yesterday', endDate: 'yesterday', name: 'cur'} : {startDate: `${days - 1}daysAgo`, endDate: 'today', name: 'cur'};
    const prev = one ? {startDate: '8daysAgo', endDate: '2daysAgo', name: 'prev'} : {startDate: `${2 * days - 1}daysAgo`, endDate: `${days}daysAgo`, name: 'prev'};
    const range = cohortDays(today, days), ir = and(events([G.install, G.remove]));
    const by = dim => run(cohort(['cur'], range, [dim], ir, {limit: 250, orderBys: [{metric: {metricName: 'totalUsers'}, desc: true}]})).then(same);
    const [totals, co] = await Promise.all([run(body(['eventName'], ['totalUsers', 'eventCount'], [cur, prev], and(events(['session_start', ...G.quit, ...G.crash])))), run(cohort(['cur', 'prev'], range, [], ir)).then(same)]);
    const early = (c, e) => co.filter(x => x.cohort === c && x.eventName === e).reduce((a, x) => a + num(x.totalUsers), 0);
    const got = (r, e, m = 'totalUsers') => num((totals.find(x => x.dateRange === r && x.eventName === e) || {})[m]);
    const inst = early('cur', G.install);
    if (inst < (one ? MIN_DAY : MIN_INSTALLS)) { if (days < 28) continue; return {days, installs: inst, few: true}; }
    const [version, country, brand, android, age, list] = await Promise.all([
      by('appVersion'), by('countryId'), by('mobileDeviceBranding'), by('operatingSystemVersion'),
      run(body(['firstSessionDate', 'date'], ['eventCount'], [cur], and(events([G.remove])), {limit: 1000})),
      run(body([...KEY, 'dateHourMinute'], ['eventCount'], [cur], and(events([G.remove])), {limit: 15, orderBys: [{dimension: {dimensionName: 'dateHourMinute'}, desc: true}]})),
    ]);
    const avg = early('cur', G.remove) / inst;
    const cuts = {version: cut(version, 'appVersion', avg), country: cut(country, 'countryId', avg), brand: cut(brand, 'mobileDeviceBranding', avg), android: cut(android, 'operatingSystemVersion', avg)};
    const pair = versionPair(cuts.version);
    const who = {orGroup: {expressions: list.map(p => ({andGroup: {expressions: KEY.map(k => ({filter: {fieldName: k, stringFilter: {value: p[k] || ''}}}))}}))}};
    const [steps, time, verEvents] = await Promise.all([
      list.length ? run(body([...KEY, 'eventName', 'dateHourMinute'], ['eventCount'], [cur], and(who, {notExpression: events([...SERVICE].filter(Boolean))}),
        {limit: 350, orderBys: [{dimension: {dimensionName: 'dateHourMinute'}, desc: true}]})) : [],
      list.length ? run(body(KEY, ['userEngagementDuration'], [cur], and(who), {limit: 40})) : [],
      pair ? run(cohort(['cur'], range, ['appVersion'], and({filter: {fieldName: 'appVersion', inListFilter: {values: [pair.a.raw, pair.b.raw]}}}), {limit: 300, orderBys: [{metric: {metricName: 'totalUsers'}, desc: true}]})) : [],
    ]);
    return build({days, got, early, cuts, age, list, steps, time, pair, verEvents});
  }
}

// [{raw, inst, rem, rate, diff, sure}] of one dimension, biggest first
// avg: the whole game's rate; the rows may be cut off at the small ones
export function cut(rows, dim, avg) {
  const by = new Map();
  rows.forEach(r => {
    let raw = r[dim]; if (!raw || raw[0] === '(') return;
    if (dim === 'operatingSystemVersion') raw = raw.split('.')[0];
    const o = by.get(raw) || by.set(raw, {raw, inst: 0, rem: 0}).get(raw), n = num(r.totalUsers);
    if (r.eventName === G.install) o.inst += n; else if (r.eventName === G.remove) o.rem += n;
  });
  const all = [...by.values()];
  if (avg === undefined) avg = all.reduce((a, o) => a + o.rem, 0) / (all.reduce((a, o) => a + o.inst, 0) || 1);
  const q = Math.min(.95, Math.max(.05, avg));
  return all.filter(o => o.inst >= MIN_INSTALLS).sort((a, b) => b.inst - a.inst).slice(0, 10).map(o => {
    const rate = o.rem / o.inst, diff = rate - avg;
    // the same 2.6 sigma rule as on the page
    return Object.assign(o, {rate, diff, sure: Math.abs(diff) >= .05 && Math.abs(diff) > 2.6 * Math.sqrt(q * (1 - q) / o.inst)});
  });
}

// The versions with clearly the most and the fewest removals, to compare what players did in them.
function versionPair(v) {
  const w = o => o.diff * o.inst, s = v.filter(o => o.sure && o.inst >= 100).sort((a, b) => w(b) - w(a));
  return s.length > 1 && s[0].diff > 0 && s[s.length - 1].diff < 0 ? {a: s[0], b: s[s.length - 1]} : null;
}

export function build({days, got, early, cuts, age, list, steps, time, pair, verEvents}) {
  const inst = early('cur', G.install), rem = early('cur', G.remove), pi = early('prev', G.install), pr = early('prev', G.remove), act = got('cur', 'session_start');
  const one = days === 1;
  const f = one ? {'период': 'вчера, один день', 'установили вчера': inst, 'из них удалили в тот же день': rem, 'процент новых игроков, удаливших в день установки': pct(rem / inst)}
    : {'период, дней': days, 'установили': inst, 'из них удалили в день установки или на следующий': rem, 'процент новых игроков, удаливших в первые два дня': pct(rem / inst)};
  if (pi >= MIN_INSTALLS) f[one ? 'такой же процент за неделю до этого' : 'такой же процент у установивших в предыдущий период'] = pct(pr / pi);
  const sum = es => es.reduce((a, e) => a + got('cur', e, 'eventCount'), 0);
  f['вылеты и зависания'] = sum(G.crash) / (act || 1) < .01 ? 'почти нет, это не причина' : `${sum(G.crash)} раз на ${act} игроков`;

  const names = {version: ['Версии игры', o => o.raw], country: ['Страны', o => countryName(o.raw)], brand: ['Марки телефонов', o => o.raw], android: ['Версии Android', o => 'Android ' + o.raw]};
  f['где удаляют заметно чаще или реже среднего'] = {};
  const flat = [];
  Object.entries(names).forEach(([k, [title, name]]) => {
    // Huawei without Google services doesn't report removals at all
    const odd = cuts[k].filter(o => o.sure && o.raw !== 'Huawei').sort((a, b) => b.diff * b.inst - a.diff * a.inst);
    if (odd.length) f['где удаляют заметно чаще или реже среднего'][title] = odd.map(o => `${name(o)}: ${pct(o.rate)} из ${o.inst} установивших, ${o.diff > 0 ? 'ЧАЩЕ' : 'реже'} среднего`);
    else flat.push(title);
    if (odd.length) odd.forEach(o => { o.title = title; o.label = name(o); });
  });
  if (flat.length) f['разницы не видно по'] = flat;

  const day = s => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)), B = [['в день установки', 0], ['на следующий день', 1], ['через 2-7 дней', 7], ['позже', 1e9]], c = B.map(() => 0);
  age.forEach(r => { if (/^\d{8}$/.test(r.firstSessionDate)) c[B.findIndex(b => (day(r.date) - day(r.firstSessionDate)) / 864e5 <= b[1])] += num(r.eventCount); });
  const known = c.reduce((a, n) => a + n, 0);
  if (known) f['когда удаляют (все удалившие за период, и те, кто установил раньше)'] = Object.fromEntries(B.map((b, i) => [b[0], pct(c[i] / known)]));

  if (list.length >= 10) {
    const key = r => KEY.map(k => r[k]).join('|'), at = new Map(list.map(r => [key(r), r.dateHourMinute])), last = new Map();
    // newest first: the first event at or before the removal is the last thing the player did
    steps.forEach(s => { const k = key(s); if (!last.has(k) && evName(s.eventName) && s.dateHourMinute <= at.get(k)) last.set(k, s.eventName); });
    const n = new Map(); last.forEach(e => n.set(e, (n.get(e) || 0) + 1));
    f[`последнее действие перед удалением (у ${last.size} последних удаливших)`] = [...n].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([e, k]) => `${evName(e)}: ${k}`);
    const t = time.map(r => num(r.userEngagementDuration)).sort((a, b) => a - b);
    if (t.length) f['сколько минут обычно успели поиграть последние удалившие'] = Math.max(1, Math.round(t[t.length >> 1] / 60));
  }

  if (pair) {
    const share = new Map();
    verEvents.forEach(r => { if (r.cohortNthDay !== '0000' || SERVICE.has(r.eventName) || !evName(r.eventName)) return; const o = share.get(r.eventName) || share.set(r.eventName, {}).get(r.eventName); o[r.appVersion] = num(r.totalUsers); });
    const d = [...share].map(([e, o]) => ({e, a: (o[pair.a.raw] || 0) / (pair.a.inst || 1), b: (o[pair.b.raw] || 0) / (pair.b.inst || 1)}))
      
      // an event only one version sends says nothing about the players
      .filter(x => x.a && x.b && Math.abs(x.a - x.b) >= .1 && x.a <= 1 && x.b <= 1).sort((x, y) => Math.abs(y.a - y.b) - Math.abs(x.a - x.b)).slice(0, 8);
    if (d.length) f[`чем отличается поведение в первый день: доля от ВСЕХ новых игроков версии (не от удаливших) в версии ${pair.a.raw} (удаляют чаще) и в ${pair.b.raw} (удаляют реже)`] =
      d.map(x => `${evName(x.e)}: ${pct(x.a)} и ${pct(x.b)}`);
  }
  return {days, installs: inst, removed: rem, rate: rem / inst, prevRate: pi >= MIN_INSTALLS ? pr / pi : null, facts: f,
    
    odd: Object.values(cuts).flat().filter(o => o.label).map(o => ({title: o.title, label: o.label, rate: o.rate, inst: o.inst, diff: o.diff}))};
}
