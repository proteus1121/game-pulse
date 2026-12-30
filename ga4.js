// GA4 through our own small server (server/, Cloudflare Workers): it signs the
// owner in once with Google, then reads the Data API (reports + realtime) and
// the Admin API (property list, time zone) itself.
//
// Quota: GA4 gives each property ~14 000 tokens per hour for this Cloud project.
// Every report here is small (one or two dimensions, day grain), costs 1-2
// tokens, and is kept in localStorage, so reloading the page or switching
// tabs doesn't ask GA4 again until the cache runs out (config.js > cache).
// When GA4 still says 429, the last saved copy is shown instead of an error.
(function () {
  const CFG = window.GAME_PULSE;
  const SCOPE = 'openid email';   // only who you are; GA4 is read by the server
  const API = CFG.api, DATA = API + '/ga/properties/', ADMIN = API + '/ga/';
  const SESSION_KEY = 'gp.session';
  const TTL = Object.assign({realtime: 60, today: 600, past: 3600, retention: 21600, churn: 3600}, CFG.cache || {});

  class NeedLogin extends Error {}

  // ------------------------------------------------------------ auth

  let tokenClient = null, waiting = null;
  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };
  // Our server's session: 180 days, prolonged by itself while the page is used.
  let session = ls.get(SESSION_KEY);
  ls.del('gp.token'); ls.del('gp.hint');   // from before the server
  addEventListener('storage', e => { if (e.key === SESSION_KEY) session = e.newValue; });
  const setSession = s => { session = s; s ? ls.set(SESSION_KEY, s) : ls.del(SESSION_KEY); };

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
      callback: resp => resp.error ? settle(new NeedLogin(resp.error_description || resp.error)) : settle(null, resp.access_token),
      error_callback: err => settle(new NeedLogin(err.type || 'login failed')),
    });
  }

  function settle(err, value) {
    const w = waiting; waiting = null;
    if (w) err ? w.reject(err) : w.resolve(value);
  }

  // Must be called from a click: the browser blocks the Google popup otherwise.
  async function signIn() {
    if (!tokenClient) throw new NeedLogin('Вход Google ещё загружается, попробуй через секунду');
    const token = await new Promise((resolve, reject) => {
      settle(new NeedLogin('replaced by a newer sign-in'));
      waiting = {resolve, reject};
      tokenClient.requestAccessToken({prompt: ''});
    });
    const r = await fetch(API + '/login', {method: 'POST', body: JSON.stringify({token})});
    const j = await r.json().catch(() => ({}));
    if (!j.session) throw new NeedLogin(j.error && (j.error.message || j.error) || 'Сервер не ответил');
    setSession(j.session);
  }

  function signOut() { setSession(null); clearCache(); }
  const signedIn = () => !!session;

  async function call(url, body) {
    if (!signedIn()) throw new NeedLogin('session expired');
    const r = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: Object.assign({Authorization: 'Bearer ' + session}, body ? {'Content-Type': 'application/json'} : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401) { setSession(null); throw new NeedLogin('session expired'); }
    const next = r.headers.get('X-Session');
    if (next) setSession(next);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${(j.error && j.error.message) || r.statusText}`);
    return j;
  }

  // The AI's texts about removals: {property id: text}; aiAsk() writes a fresh one (at most once in 10 minutes).
  const aiTexts = async ids => Object.fromEntries((await call(API + '/ai?ids=' + ids.join(','))).map(x => [x.id, x]));
  const aiAsk = id => call(API + '/ai/' + id, {});
  // The owner's notes and S-D ratings, {notes, tiers}; every change answers with the whole fresh copy.
  const mine = () => call(API + '/mine');
  const mineSet = (what, body) => call(API + '/mine/' + what, body);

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
    }).catch(e => {
      // the session ran out: keep showing the saved copy until it is renewed
      if (e instanceof NeedLogin && hit) return view(hit, true);
      throw e;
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
    if (hit && !signedIn() || fresh && Date.now() - hit.at < 24 * 3600e3) return hit.d;
    const resp = await call(ADMIN + 'accountSummaries');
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
    catch { return ''; }
    writeCache(ck, {at: Date.now(), d: tz}, true);
    return tz;
  }

  // Dates as YYYYMMDD in the property's own time zone - GA4's "today".
  function propertyDays(tz, period, at = Date.now()) {
    let parts;
    try {
      const f = new Intl.DateTimeFormat('en-CA', {timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'});
      parts = Object.fromEntries(f.formatToParts(new Date(at)).map(x => [x.type, x.value]));
    } catch {
      const d = new Date(at);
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
  // Removals are measured on the same people: of those who installed on these
  // days, how many removed the game that day or the next one. The days end two
  // days ago, so that everybody has had the full time. (All removals of a week
  // divided by its installs also count those who installed long before.)
  // A single day is too few installs, so 1-day periods take 7.
  function earlyDays(period, today) {
    const n = Math.max(7, ranges(period).len), t = Date.UTC(+today.slice(0, 4), +today.slice(4, 6) - 1, +today.slice(6, 8));
    const iso = k => new Date(t - k * 864e5).toISOString().slice(0, 10);
    return {cur: {startDate: iso(n + 1), endDate: iso(2)}, prev: {startDate: iso(2 * n + 1), endDate: iso(n + 2)}};
  }
  const early = (d, names, days) => {
    const b = rep(['cohort', 'cohortNthDay', ...d, 'eventName'], ['totalUsers'], null, eventIn([G.install, G.remove]), {limit: 10000,
      cohortSpec: {cohorts: names.map(name => ({name, dimension: 'firstSessionDate', dateRange: days[name]})), cohortsRange: {granularity: 'DAILY', startOffset: 0, endOffset: 1}}});
    delete b.dateRanges;   // not allowed together with cohorts
    return b;
  };
  const nowOf = async prop => propertyDays(await timeZone(prop), 'today');
  const todayOf = async prop => (await nowOf(prop)).today;
  // Today is compared with the same hours of yesterday. GA4 needs about two hours to
  // count an hour in full, so the last two don't count: at 14:20 it's 00:00-12:00 on both days.
  const LAG_HOURS = 2;
  const sameTo = hour => Math.max(0, hour - LAG_HOURS);
  const TOT = ['activeUsers', 'newUsers', 'sessions', 'userEngagementDuration', 'totalRevenue'];
  const DAY = ['activeUsers', 'newUsers', 'userEngagementDuration', 'sessions'];
  const GEO = 50;

  // Shared by both tabs: totals and counted events for the period and the one
  // before it, players per day.
  function baseReports(period, {today, hour}) {
    const R = ranges(period), to = sameTo(hour);
    const out = {
      early: early([], ['cur', 'prev'], earlyDays(period, today)),
      // without a date dimension GA4 counts unique players over the whole range
      totals: rep([], TOT, [R.cur, R.prev]),
      events: rep(['eventName'], ['eventCount', 'totalUsers'], [R.cur, R.prev], eventIn(TRACKED)),
      days: rep(['date'], DAY, [R.chart], null, {limit: 1000}),
      // where the players are: top countries of the period
      geo: rep(['countryId'], ['activeUsers', 'newUsers', 'userEngagementDuration'], [R.cur], null,
        {limit: GEO, orderBys: [{metric: {metricName: 'activeUsers'}, desc: true}]}),
    };
    // GA4 matches the hour without a leading zero: '9', not '09'
    if (period === 'today' && to) out.same = rep([], ['activeUsers', 'newUsers', 'userEngagementDuration'], [R.cur, R.prev],
      {filter: {fieldName: 'hour', inListFilter: {values: Array.from({length: to}, (_, h) => String(h))}}});
    return out;
  }

  function gameReports(period, now) {
    const R = ranges(period), today = now.today;
    const out = Object.assign(baseReports(period, now), {
      // ads, purchases, removals... per day, for the small charts
      dayEvents: rep(['date', 'eventName'], ['eventCount'], [R.chart], eventIn(TRACKED), {limit: 10000}),
      // how many days after the first session the game was removed
      removeAge: rep(['firstSessionDate', 'date'], ['eventCount'], [R.cur], eventIs(G.remove), {limit: 10000}),
      // who removed it, by country
      geoRemove: rep(['countryId'], ['totalUsers'], [R.cur], eventIs(G.remove), {limit: GEO}),
      geoEarly: early(['countryId'], ['cur'], earlyDays(period, today)),
    });
    if (R.len === 1) out.hours = rep(['dateHour'], ['activeUsers'], [{startDate: R.prev.startDate, endDate: R.cur.endDate}]);
    return out;
  }

  async function withDays(prop, period, data) {
    const tz = await timeZone(prop);
    return Object.assign(data, propertyDays(tz, period), {same_to: sameTo(propertyDays(tz, period, data._at).hour)});
  }

  async function game(prop, period, force) {
    const d = await group(prop, 'g2:' + period, gameReports(period, await nowOf(prop)), 'runReport', {ttl: ttlFor(period), force});
    return withDays(prop, period, d);
  }

  async function overview(propIds, period, force) {
    const one = async prop => {
      try { return [prop, await group(prop, 'o2:' + period, baseReports(period, await nowOf(prop)), 'runReport', {ttl: ttlFor(period), force})]; }
      catch (e) { return [prop, {_error: e.message}]; }
    };
    const games = Object.fromEntries(await Promise.all(propIds.map(one)));
    const tz = propIds.length ? await timeZone(propIds[0]) : '';
    const at = Math.min(...Object.values(games).map(g => g._at || Date.now()), Date.now());
    return Object.assign({games}, propertyDays(tz, period), {same_to: sameTo(propertyDays(tz, period, at).hour)});
  }

  // Realtime: kept in memory only (a minute old is already stale).
  function realtime(prop, withMinutes, force) {
    const rt = (d, m) => withFilter({dimensions: dims(d), metrics: dims(m)}, true);
    // countries: who is playing where, for the map
    const reports = {now: rt([], ['activeUsers']), countries: rt(['countryId'], ['activeUsers'])};
    // cities: only where a country has several time zones (cities.js)
    const wide = Object.keys(window.CITY_ZONES || {});
    if (wide.length) reports.cities = withFilter({dimensions: dims(['countryId', 'city']), metrics: dims(['activeUsers'])}, true,
      {filter: {fieldName: 'countryId', inListFilter: {values: wide}}});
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
      catch (e) { return [id, {error: e.message}]; }
    })));
  }

  // Who removes the game more often: new players and those of them who removed it by
  // game version, country, phone brand and Android version. A day is too short
  // to compare rates, so 1-day periods look at the last 7 days.
  async function churn(prop, period, force) {
    const p = ranges(period).len === 1 ? 'd7' : period, days = earlyDays(p, await todayOf(prop));
    const by = dim => early([dim], ['cur'], days);
    return group(prop, 'churn2:' + p, {
      version: by('appVersion'), crash: rep(['appVersion', 'eventName'], ['totalUsers'], [ranges(p).cur], eventIn(G.crash.concat(['session_start'])), {limit: 5000}), country: by('countryId'),
      brand: by('mobileDeviceBranding'), android: by('operatingSystemVersion'),
    }, 'runReport', {ttl: TTL.churn, force}).then(d => Object.assign(d, {period: p, from: days.cur.startDate, to: days.cur.endDate}));
  }

  // Lowest hourly tokens left over the properties seen.
  function quotaLeft() {
    const v = Object.entries(quota).filter(([k]) => k.endsWith('|core')).map(([, q]) => q.remaining);
    return v.length ? Math.min(...v) : null;
  }

  // Everything saved from GA4 in this browser.
  function clearCache() {
    mem.clear();
    try { Object.keys(localStorage).filter(k => k.startsWith(LS)).forEach(k => localStorage.removeItem(k)); } catch {}
  }

  window.GA4 = {NeedLogin, initAuth, signIn, signOut, signedIn, aiTexts, aiAsk, mine, mineSet, hasSaved: () => !!readCache('props'), properties, timeZone, game, overview,
                realtime, realtimeAll, retention, retentionAll, churn, quotaLeft, PERIODS};
})();
