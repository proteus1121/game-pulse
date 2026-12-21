// GA4 access straight from the browser: Google Identity Services token for
// analytics.readonly, then the Data API (reports + realtime) and the Admin
// API (property list, time zone).
//
// Quota: GA4 gives each property ~14 000 tokens per hour for this Cloud project.
// Every report here is small (one or two dimensions, day grain), costs 1-2
// tokens, and is kept in localStorage, so reloading the page or switching
// tabs doesn't ask GA4 again until the cache runs out (config.js > cache).
// When GA4 still says 429, the last saved copy is shown instead of an error.
(function () {
  const CFG = window.GAME_PULSE;
  const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
  const DATA = 'https://analyticsdata.googleapis.com/v1beta/properties/';
  const ADMIN = 'https://analyticsadmin.googleapis.com/v1beta/';
  const TOKEN_KEY = 'gp.token';
  const TTL = Object.assign({realtime: 60, today: 600, past: 3600, retention: 21600, removers: 1800}, CFG.cache || {});

  class NeedLogin extends Error {}

  // ------------------------------------------------------------ auth

  let token = null, tokenExp = 0, tokenClient = null, waiting = null;

  try {
    const t = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || 'null');
    if (t && t.exp > Date.now()) { token = t.value; tokenExp = t.exp; }
  } catch { /* storage blocked - sign in again */ }

  function gisReady() {
    return new Promise(resolve => {
      const check = () => window.google?.accounts?.oauth2 ? resolve() : setTimeout(check, 100);
      check();
    });
  }

  async function initAuth() {
    await gisReady();
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: CFG.clientId,
      scope: SCOPE,
      callback: resp => {
        if (resp.error) return settle(new NeedLogin(resp.error_description || resp.error));
        token = resp.access_token;
        // Renew a minute early so a request never goes out with a dying token.
        tokenExp = Date.now() + (Number(resp.expires_in) - 60) * 1000;
        try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify({value: token, exp: tokenExp})); } catch {}
        settle(null, token);
      },
      error_callback: err => settle(new NeedLogin(err.type || 'login failed')),
    });
  }

  function settle(err, value) {
    const w = waiting; waiting = null;
    if (w) err ? w.reject(err) : w.resolve(value);
  }

  // Must be called from a click: the browser blocks the Google popup otherwise.
  function signIn() {
    if (!tokenClient) return Promise.reject(new NeedLogin('Google sign-in is still loading'));
    return new Promise((resolve, reject) => {
      waiting = {resolve, reject};
      tokenClient.requestAccessToken({prompt: token ? '' : undefined});
    });
  }

  function signOut() {
    if (token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(token, () => {});
    token = null; tokenExp = 0;
    try { sessionStorage.removeItem(TOKEN_KEY); } catch {}
  }

  const signedIn = () => !!token && Date.now() < tokenExp;

  async function call(url, body) {
    if (!signedIn()) throw new NeedLogin('session expired');
    const r = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: Object.assign({Authorization: 'Bearer ' + token}, body ? {'Content-Type': 'application/json'} : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401) { signOut(); throw new NeedLogin('session expired'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${(j.error && j.error.message) || r.statusText}`);
    return j;
  }

  // Compact rows: {h: column names, r: [[values]]} - half the size in localStorage.
  // With two date ranges GA4 adds a dateRange column itself (values 'cur' / 'prev').
  function compact(resp) {
    const h = (resp.dimensionHeaders || []).map(x => x.name).concat((resp.metricHeaders || []).map(x => x.name));
    return {h, r: (resp.rows || []).map(r => (r.dimensionValues || []).map(v => v.value).concat((r.metricValues || []).map(v => v.value)))};
  }
  const expand = c => c.r.map(v => Object.fromEntries(c.h.map((n, i) => [n, v[i]])));

  // ------------------------------------------------------------ filters

  const not = (field, value, regex) => ({notExpression: {filter: {fieldName: field,
    stringFilter: regex ? {matchType: 'FULL_REGEXP', value} : {value}}}});

  function withFilter(body, realtime, extra) {
    const exprs = (CFG.excludeCountries || []).map(c => not('country', c));
    // deviceModel isn't a Realtime API dimension.
    if (!realtime && CFG.excludeDeviceRegex) exprs.push(not('deviceModel', CFG.excludeDeviceRegex, true));
    if (extra) exprs.push(extra);
    if (exprs.length === 1) body.dimensionFilter = exprs[0];
    else if (exprs.length) body.dimensionFilter = {andGroup: {expressions: exprs}};
    return body;
  }

  const eventIn = names => ({filter: {fieldName: 'eventName', inListFilter: {values: names}}});
  const eventIs = name => ({filter: {fieldName: 'eventName', stringFilter: {value: name}}});
  const dims = names => names.map(name => ({name}));

  // Every event the dashboard counts (config.js > groups), nothing else.
  const G = CFG.groups;
  const TRACKED = [...new Set([].concat(Object.keys(G.ads), G.bought, [G.autoBought], G.buyTap,
    [G.reviewAsk, G.reviewFlow, G.install, G.remove], G.quit, G.crash).filter(Boolean))];

  // ------------------------------------------------------------ periods

  // key -> [days back to the start, days back to the end]. The previous period
  // is the same length right before it. 1-day periods chart the last 14 days.
  const PERIODS = {today: [0, 0], yesterday: [1, 1], d7: [6, 0], d30: [29, 0], d90: [89, 0], d180: [179, 0], d365: [364, 0]};
  const ago = n => n === 0 ? 'today' : n === 1 ? 'yesterday' : n + 'daysAgo';

  function ranges(period) {
    const [start, end] = PERIODS[period], len = start - end + 1;
    return {
      len, start, end,
      cur: {startDate: ago(start), endDate: ago(end), name: 'cur'},
      prev: {startDate: ago(start + len), endDate: ago(end + len), name: 'prev'},
      // daily rows cover the previous period too, for the dashed comparison line
      chart: {startDate: ago(len === 1 ? 13 + end : start + len), endDate: ago(end)},
    };
  }

  // ------------------------------------------------------------ requests

  // 10 concurrent Data API requests per property at most; stay well under.
  const MAX_PER_PROP = 4;
  const lanes = new Map();
  async function limited(prop, fn) {
    let lane = lanes.get(prop);
    if (!lane) lanes.set(prop, lane = {active: 0, queue: []});
    if (lane.active >= MAX_PER_PROP) await new Promise(r => lane.queue.push(r));
    lane.active++;
    try { return await fn(); }
    finally { lane.active--; const next = lane.queue.shift(); if (next) next(); }
  }
  const pause = ms => new Promise(r => setTimeout(r, ms));

  // Hourly tokens left per property, from GA4's own answer (returnPropertyQuota).
  const quota = {};
  function noteQuota(prop, kind, q) {
    const t = q && q.tokensPerProjectPerHour;
    if (t) quota[prop + '|' + kind] = {remaining: t.remaining, consumed: t.consumed, at: Date.now()};
  }
  // Fewer than this many tokens left: stop refreshing on a timer, keep the cache.
  const LOW = 1500;
  const low = (prop, kind) => { const q = quota[prop + '|' + kind]; return q && q.remaining < LOW && Date.now() - q.at < 3600e3; };

  async function dataCall(prop, method, body) {
    body = Object.assign({returnPropertyQuota: true}, body);
    for (let attempt = 0; ; attempt++) {
      try {
        const resp = await limited(prop, () => call(DATA + prop + ':' + method, body));
        noteQuota(prop, method === 'runRealtimeReport' ? 'rt' : 'core', resp.propertyQuota);
        return resp;
      } catch (e) {
        // only the concurrency 429 clears in seconds; hourly / daily tokens don't
        if (attempt >= 3 || !/HTTP 429/.test(e.message) || !/concurrent/i.test(e.message)) throw e;
        await pause(600 * 2 ** attempt + Math.random() * 300);
      }
    }
  }

  // ------------------------------------------------------------ cache

  const mem = new Map(), inflight = new Map();
  const LS = 'gp2:';
  function readCache(ck) {
    if (mem.has(ck)) return mem.get(ck);
    try { const v = JSON.parse(localStorage.getItem(LS + ck) || 'null'); if (v) mem.set(ck, v); return v; } catch { return null; }
  }
  function writeCache(ck, v, persist) {
    mem.set(ck, v);
    if (!persist) return;
    const s = JSON.stringify(v);
    for (let i = 0; i < 2; i++) {
      try { localStorage.setItem(LS + ck, s); return; }
      catch { pruneCache(); }
    }
  }
  // Out of space: drop the oldest half of our entries.
  function pruneCache() {
    try {
      const ours = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(LS)) { try { ours.push([k, JSON.parse(localStorage.getItem(k)).at || 0]); } catch { ours.push([k, 0]); } }
      }
      ours.sort((a, b) => a[1] - b[1]).slice(0, Math.ceil(ours.length / 2)).forEach(([k]) => localStorage.removeItem(k));
      mem.clear();
    } catch {}
  }

  // A named group of reports, cached as one. opts: ttl (s), force, persist, kind.
  // Returns {name: rows | {error}, _at, _stale}.
  function group(prop, key, reports, method, opts) {
    const ck = prop + '|' + key, hit = readCache(ck);
    const age = hit ? Date.now() - hit.at : Infinity, ttl = opts.ttl * 1000, isLow = low(prop, opts.kind || 'core');
    // nearly out of hourly tokens: any saved copy will do
    let useHit = hit && (age < ttl || isLow);
    // "refresh" skips the cache, but not twice within 30 s and not when tokens are nearly gone
    if (opts.force && hit && age > 30e3 && !isLow) useHit = false;
    if (useHit) return Promise.resolve(view(hit, age >= ttl));
    if (inflight.has(ck)) return inflight.get(ck);
    const p = load(prop, reports, method).then(res => {
      const failed = Object.values(res).some(r => r && r.error);
      if (!failed) { const v = {at: Date.now(), d: res}; writeCache(ck, v, opts.persist !== false); return view(v, false); }
      // quota / network trouble: the last good copy beats an error, however old
      if (hit) { const v = view(hit, true); v._error = Object.values(res).find(r => r && r.error).error; return v; }
      return Object.assign({}, expandAll(res), {_at: Date.now(), _error: Object.values(res).find(r => r && r.error).error});
    }).finally(() => inflight.delete(ck));
    inflight.set(ck, p);
    return p;
  }
  const expandAll = d => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v && v.h ? expand(v) : v]));
  const view = (hit, stale) => Object.assign(expandAll(hit.d), {_at: hit.at, _stale: stale});

  async function load(prop, reports, method) {
    const entries = await Promise.all(Object.entries(reports).map(async ([name, body]) => {
      try {
        const resp = await dataCall(prop, method, body);
        return [name, compact(resp)];
      } catch (e) {
        if (e instanceof NeedLogin) throw e;
        return [name, {error: e.message}];
      }
    }));
    return Object.fromEntries(entries);
  }

  // ------------------------------------------------------------ admin

  async function properties() {
    const ck = 'props', hit = readCache(ck);
    // a game added to config.js titles refreshes the list at once
    const known = hit ? new Set(hit.d.map(p => p.id)) : null;
    const fresh = hit && ((window.GAME_PULSE || {}).titles || []).every(t => known.has(t[0]));
    if (fresh && Date.now() - hit.at < 24 * 3600e3) return hit.d;
    const resp = await call(ADMIN + 'accountSummaries?pageSize=200');
    const props = [];
    (resp.accountSummaries || []).forEach(acc => (acc.propertySummaries || []).forEach(p =>
      props.push({id: p.property.split('/').pop(), name: p.displayName || '', account: acc.displayName || ''})));
    writeCache(ck, {at: Date.now(), d: props}, true);
    return props;
  }

  async function timeZone(prop) {
    const ck = 'tz|' + prop, hit = readCache(ck);
    if (hit) return hit.d;
    let tz = '';
    try { tz = (await call(ADMIN + 'properties/' + prop)).timeZone || ''; }
    catch (e) { if (e instanceof NeedLogin) throw e; return ''; }
    writeCache(ck, {at: Date.now(), d: tz}, true);
    return tz;
  }

  // Dates as YYYYMMDD in the property's own time zone - GA4's "today".
  function propertyDays(tz, period) {
    let parts;
    try {
      const f = new Intl.DateTimeFormat('en-CA', {timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'});
      parts = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]));
    } catch {
      const d = new Date();
      parts = {year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours()};
    }
    const day = n => new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day - n)).toISOString().slice(0, 10).replace(/-/g, '');
    const R = ranges(period), chartLen = R.len === 1 ? 14 : R.len;
    const list = (a, b) => Array.from({length: a - b + 1}, (_, i) => day(a - i));
    return {
      period, hour: +parts.hour, tz: tz || 'local', len: R.len, today: day(0),
      cur_days: list(R.start, R.end), prev_days: list(R.start + R.len, R.end + R.len),
      chart_days: list(R.end + chartLen - 1, R.end),
    };
  }

  const ttlFor = period => period === 'today' || period === 'd7' ? TTL.today : TTL.past;

  // ------------------------------------------------------------ reports

  const rep = (d, m, dr, extra, more) => withFilter(Object.assign({dateRanges: dr, dimensions: dims(d), metrics: dims(m)}, more || {}), false, extra);
  const TOT = ['activeUsers', 'newUsers', 'sessions', 'userEngagementDuration', 'totalRevenue'];
  const DAY = ['activeUsers', 'newUsers', 'userEngagementDuration', 'sessions'];
  const GEO = 50;

  // Shared by both tabs: totals and counted events for the period and the one
  // before it, players per day.
  function baseReports(period) {
    const R = ranges(period);
    return {
      // without a date dimension GA4 counts unique players over the whole range
      totals: rep([], TOT, [R.cur, R.prev]),
      events: rep(['eventName'], ['eventCount', 'totalUsers'], [R.cur, R.prev], eventIn(TRACKED)),
      days: rep(['date'], DAY, [R.chart], null, {limit: 1000}),
      // where the players are: top countries of the period
      geo: rep(['countryId'], ['activeUsers', 'newUsers', 'userEngagementDuration'], [R.cur], null,
        {limit: GEO, orderBys: [{metric: {metricName: 'activeUsers'}, desc: true}]}),
    };
  }

  function gameReports(period) {
    const R = ranges(period);
    const out = Object.assign(baseReports(period), {
      // ads, purchases, removals... per day, for the small charts
      dayEvents: rep(['date', 'eventName'], ['eventCount'], [R.chart], eventIn(TRACKED), {limit: 10000}),
      // how many days after the first session the game was removed
      removeAge: rep(['firstSessionDate', 'date'], ['eventCount'], [R.cur], eventIs(G.remove), {limit: 10000}),
      // who removed it, by country
      geoRemove: rep(['countryId'], ['totalUsers'], [R.cur], eventIs(G.remove), {limit: GEO}),
    });
    if (R.len === 1) out.hours = rep(['dateHour'], ['activeUsers'], [{startDate: R.prev.startDate, endDate: R.cur.endDate}]);
    return out;
  }

  async function withDays(prop, period, data) {
    const tz = await timeZone(prop);
    return Object.assign(data, propertyDays(tz, period));
  }

  async function game(prop, period, force) {
    const d = await group(prop, 'g:' + period, gameReports(period), 'runReport', {ttl: ttlFor(period), force});
    return withDays(prop, period, d);
  }

  async function overview(propIds, period, force) {
    const one = async prop => {
      try { return [prop, await group(prop, 'o:' + period, baseReports(period), 'runReport', {ttl: ttlFor(period), force})]; }
      catch (e) { if (e instanceof NeedLogin) throw e; return [prop, {_error: e.message}]; }
    };
    const games = Object.fromEntries(await Promise.all(propIds.map(one)));
    const tz = propIds.length ? await timeZone(propIds[0]) : '';
    return Object.assign({games}, propertyDays(tz, period));
  }

  // Realtime: kept in memory only (a minute old is already stale).
  function realtime(prop, withMinutes, force) {
    const rt = (d, m) => withFilter({dimensions: dims(d), metrics: dims(m)}, true);
    const reports = {now: rt([], ['activeUsers'])};
    if (withMinutes) reports.minutes = rt(['minutesAgo'], ['activeUsers']);
    return group(prop, withMinutes ? 'rt+' : 'rt', reports, 'runRealtimeReport', {ttl: TTL.realtime, persist: false, kind: 'rt', force});
  }

  async function realtimeAll(propIds, force) {
    return Object.fromEntries(await Promise.all(propIds.map(async id => {
      try { return [id, await realtime(id, false, force)]; }
      catch (e) { if (e instanceof NeedLogin) throw e; return [id, {_error: e.message}]; }
    })));
  }

  // Retention: cohorts by day of first session for the last 35 days, active on day 0..28.
  const RET_DAYS = 28, RET_COHORTS = 35;
  async function retention(prop) {
    const tz = await timeZone(prop), today = propertyDays(tz, 'today').today;
    const t0 = Date.UTC(+today.slice(0, 4), +today.slice(4, 6) - 1, +today.slice(6, 8));
    const iso = n => new Date(t0 - n * 864e5).toISOString().slice(0, 10);
    const cohorts = Array.from({length: RET_COHORTS}, (_, i) => ({name: 'c' + iso(i + 1).replace(/-/g, ''),
      dimension: 'firstSessionDate', dateRange: {startDate: iso(i + 1), endDate: iso(i + 1)}}));
    const body = withFilter({dimensions: dims(['cohort', 'cohortNthDay']), metrics: dims(['cohortActiveUsers']), limit: 10000,
      cohortSpec: {cohorts, cohortsRange: {granularity: 'DAILY', startOffset: 0, endOffset: RET_DAYS}}}, false);
    const d = await group(prop, 'ret:' + today, {ret: body}, 'runReport', {ttl: TTL.retention});
    return {rows: d.ret, error: d.ret && d.ret.error, today, days: RET_DAYS, _stale: d._stale};
  }
  async function retentionAll(propIds) {
    return Object.fromEntries(await Promise.all(propIds.map(async id => {
      try { return [id, await retention(id)]; }
      catch (e) { if (e instanceof NeedLogin) throw e; return [id, {error: e.message}]; }
    })));
  }

  // Who removed the game and what they did before: the last 40 removals of the
  // period, then their events and play time since their first session (up to
  // 90 days back). GA4 has no player id; a player is country + city + phone + Android.
  const PKEY = ['countryId', 'cityId', 'deviceModel', 'operatingSystemVersion'];
  const REMOVERS = 40;
  async function removers(prop, period, force) {
    const R = ranges(period), ttl = TTL.removers;
    const a = await group(prop, 'rmA:' + period, {list: rep(PKEY.concat(['firstSessionDate', 'dateHourMinute']), ['eventCount'], [R.cur],
      eventIs(G.remove), {limit: REMOVERS, orderBys: [{dimension: {dimensionName: 'dateHourMinute'}, desc: true}]})}, 'runReport', {ttl, force});
    const list = Array.isArray(a.list) ? a.list : [];
    if (!list.length) return {list: a.list, steps: [], time: [], _stale: a._stale, _error: a._error};
    const first = list.map(r => r.firstSessionDate).filter(s => /^\d{8}$/.test(s)).sort()[0];
    const start = first ? first.slice(0, 4) + '-' + first.slice(4, 6) + '-' + first.slice(6, 8) : R.cur.startDate;
    const cap = new Date(Date.now() - 89 * 864e5).toISOString().slice(0, 10);
    const dr = [{startDate: start < cap ? cap : start, endDate: R.cur.endDate}];
    const who = {orGroup: {expressions: list.map(p => ({andGroup: {expressions:
      PKEY.map(k => ({filter: {fieldName: k, stringFilter: {value: p[k] || ''}}}))}}))}};
    const hidden = {notExpression: eventIn(CFG.hiddenEvents || [])};
    // the key of this list, so a new removal makes a new cache entry
    const sig = list.map(r => r.dateHourMinute + r.deviceModel).join('').length + ':' + (list[0].dateHourMinute || '');
    const b = await group(prop, 'rmB:' + period + ':' + sig, {
      steps: rep(PKEY.concat(['eventName', 'dateHourMinute']), ['eventCount'], dr, {andGroup: {expressions: [who, hidden]}}, {limit: 25000}),
      time: rep(PKEY, ['userEngagementDuration', 'sessions'], dr, who, {limit: 1000}),
    }, 'runReport', {ttl});
    return {list, steps: b.steps, time: b.time, _stale: a._stale || b._stale, _error: a._error || b._error};
  }

  // Lowest hourly tokens left over the properties seen.
  function quotaLeft() {
    const v = Object.entries(quota).filter(([k]) => k.endsWith('|core')).map(([, q]) => q.remaining);
    return v.length ? Math.min(...v) : null;
  }

  window.GA4 = {NeedLogin, initAuth, signIn, signOut, signedIn, properties, timeZone, game, overview,
                realtime, realtimeAll, retention, retentionAll, removers, quotaLeft, PKEY, PERIODS,
                clearCache: () => { mem.clear(); pruneCache(); }};
})();
