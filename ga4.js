// GA4 access straight from the browser: Google Identity Services token for
// analytics.readonly, then the Data API (reports + realtime) and the Admin
// API (property list, time zone). Port of the old local server.py.
(function () {
  const CFG = window.GAME_PULSE;
  const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
  const DATA = 'https://analyticsdata.googleapis.com/v1beta/properties/';
  const ADMIN = 'https://analyticsadmin.googleapis.com/v1beta/';
  const TOKEN_KEY = 'gp.token';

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

  function rows(resp) {
    const names = (resp.dimensionHeaders || []).map(h => h.name).concat((resp.metricHeaders || []).map(h => h.name));
    return (resp.rows || []).map(r => {
      const vals = (r.dimensionValues || []).map(v => v.value).concat((r.metricValues || []).map(v => v.value));
      return Object.fromEntries(names.map((n, i) => [n, vals[i]]));
    });
  }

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
  const dims = names => names.map(name => ({name}));

  // ------------------------------------------------------------ reports

  function realtimeReports() {
    const rt = (d, m, extra = {}) => withFilter(Object.assign({dimensions: dims(d), metrics: dims(m)}, extra), true);
    return {
      rt_total: rt([], ['activeUsers']),
      rt_minutes: rt(['minutesAgo'], ['activeUsers']),
      rt_countries: rt(['country'], ['activeUsers'], {limit: 15}),
      rt_events: rt(['eventName'], ['eventCount'], {limit: 25}),
    };
  }

  // period -> [days back to the start, days back to the end, days on the daily chart].
  // The previous period is the same length right before it.
  const PERIODS = {today: [0, 0, 14], yesterday: [1, 1, 14], week: [6, 0, 14], month: [29, 0, 30]};
  const ago = n => n === 0 ? 'today' : n === 1 ? 'yesterday' : n + 'daysAgo';

  function coreReports(period, game) {
    const [start, end, chart] = PERIODS[period];
    const len = start - end + 1;
    const cur = {startDate: ago(start), endDate: ago(end), name: 'cur'};
    const prev = {startDate: ago(start + len), endDate: ago(end + len), name: 'prev'};
    const rep = (d, m, ranges, extra, more = {}) =>
      withFilter(Object.assign({dateRanges: ranges, dimensions: dims(d), metrics: dims(m)}, more), false, extra);
    const top = metricName => ({orderBys: [{metric: {metricName}, desc: true}]});
    const reports = {
      // Without a date dimension GA4 de-duplicates users over the whole
      // range, so a week's active users are unique players, not a sum.
      totals: rep([], ['activeUsers', 'newUsers', 'sessions', 'userEngagementDuration', 'totalRevenue'], [cur, prev]),
      // Every event the game sends, so new ones show up without a config change;
      // GA4's automatic ones (screen_view...) are hidden on the page.
      events: rep(['eventName'], ['eventCount', 'totalUsers'], [cur, prev], null, {limit: 200}),
      days: rep(['date'], ['activeUsers', 'newUsers'], [{startDate: ago(chart - 1), endDate: 'today'}]),
      countries: rep(['country'], ['activeUsers', 'newUsers'], [cur], null, Object.assign({limit: 15}, top('activeUsers'))),
      versions: rep(['appVersion'], ['activeUsers', 'newUsers'], [cur], null, Object.assign({limit: 10}, top('activeUsers'))),
      fail_reasons: rep(['eventName', 'customEvent:reason'], ['eventCount', 'totalUsers'], [cur],
        eventIn(['purchase_failed', 'level_failed', 'level_fail']), Object.assign({limit: 20}, top('eventCount'))),
    };
    if (len === 1) {
      reports.hours = rep(['dateHour'], ['activeUsers', 'newUsers'], [{startDate: prev.startDate, endDate: cur.endDate}]);
    }
    if (game) Object.assign(reports, levelReports(game, rep, [cur], top));
    return reports;
  }

  // The "all games" tab: a few light reports per property, same periods.
  function overviewReports(period) {
    const [start, end, chart] = PERIODS[period];
    const len = start - end + 1;
    const cur = {startDate: ago(start), endDate: ago(end), name: 'cur'};
    const prev = {startDate: ago(start + len), endDate: ago(end + len), name: 'prev'};
    const rep = (d, m, ranges, extra, more = {}) =>
      withFilter(Object.assign({dateRanges: ranges, dimensions: dims(d), metrics: dims(m)}, more), false, extra);
    return {
      totals: rep([], ['activeUsers', 'newUsers', 'sessions', 'userEngagementDuration'], [cur, prev]),
      events: rep(['eventName'], ['eventCount', 'totalUsers'], [cur, prev], eventIn(CFG.overviewEvents)),
      days: rep(['date'], ['activeUsers'], [{startDate: ago(chart - 1), endDate: 'today'}]),
    };
  }

  // The level funnel: per level and event, how many times and how many players.
  const cd = name => 'customEvent:' + name;
  const eventIs = name => ({filter: {fieldName: 'eventName', stringFilter: {value: name}}});

  function levelReports(game, rep, ranges, top) {
    const events = [...new Set([game.start, game.win, game.lose].concat((game.cols || []).map(c => c.event)).filter(Boolean))];
    const d = [cd(game.level), 'eventName'].concat(game.outcome ? [cd(game.outcome)] : []);
    const out = {lv_funnel: rep(d, ['eventCount', 'totalUsers'], ranges, eventIn(events), {limit: 2000})};
    (game.avgs || []).forEach((a, i) => {
      out['lv_avg' + i] = rep([cd(game.level)], ['eventCount', cd(a.metric)], ranges, eventIs(a.event), {limit: 1000});
    });
    (game.breakdowns || []).forEach((b, i) => {
      // scope 'user': a user property (e.g. store = play / huawei) instead of an event param
      const dim = b.scope === 'user' ? 'customUser:' + b.dim : cd(b.dim);
      out['lv_br' + i] = rep([dim], ['eventCount', 'totalUsers'], ranges, eventIs(b.event), Object.assign({limit: 30}, top('eventCount')));
      // vs: the same param on a second event (anomaly found vs missed)
      if (b.vs) out['lv_br' + i + 'v'] = rep([dim], ['eventCount', 'totalUsers'], ranges, eventIs(b.vs), Object.assign({limit: 30}, top('eventCount')));
    });
    return out;
  }

  // ------------------------------------------------------------ players
  // GA4 hands out no player id, so a player is what the Data API can tell
  // apart: country + city + phone model + Android version. The game version
  // is not part of it - it changes when the player updates.
  const PKEY = ['countryId', 'cityId', 'deviceModel', 'operatingSystemVersion'];
  const notEvents = names => ({notExpression: {filter: {fieldName: 'eventName', inListFilter: {values: names}}}});
  // GA4's automatic events, minus the ones that mean something in a journey (session_start...).
  const noise = () => (CFG.hiddenEvents || []).filter(e => !(CFG.journeyKeep || []).includes(e));

  // Which params a journey shows for a game: config.js > games > journey, else
  // picked from the level funnel and breakdowns already set up there.
  function journeyCfg(game) {
    if (!game) return {mode: null, step: [], detail: [], store: null};
    const j = game.journey || {};
    const mode = j.mode || (game.start && game.level ? {event: game.start, dim: game.level, labels: game.levelLabels} : null);
    const evDims = (game.breakdowns || []).filter(b => b.scope !== 'user').map(b => b.dim);
    const uniq = a => [...new Set(a.filter(Boolean))];
    // 9 dimensions per request, and the filters' fields (country) count too: 2 params fit
    const step = uniq(j.step || [mode && mode.dim, game.outcome]).slice(0, 2);
    const detail = uniq(j.detail || step.concat([game.level], evDims)).slice(0, 7);
    const st = (game.breakdowns || []).find(b => b.scope === 'user');
    return {mode, step, detail, store: st ? st.dim : null};
  }

  // A cur-period range; month is read by the hour (a month by the minute is megabytes).
  function periodRange(period) {
    const [start, end] = PERIODS[period];
    return {range: [{startDate: ago(start), endDate: ago(end)}], grain: period === 'month' ? 'dateHour' : 'dateHourMinute'};
  }

  function playerReports(period, game) {
    const {range, grain} = periodRange(period), J = journeyCfg(game);
    const rep = (d, m, extra, more) => withFilter(Object.assign({dateRanges: range, dimensions: dims(d), metrics: dims(m)}, more), false, extra);
    const out = {
      // what each player did, minute by minute (with a few params: mode, outcome...)
      pl_steps: rep(PKEY.concat(['eventName', grain], J.step.map(cd)), ['eventCount'], notEvents(noise()), {limit: 100000}),
      // who they are: phone name, city, version, sessions, time
      pl_who: rep(PKEY.concat(['city', 'mobileDeviceBranding', 'mobileDeviceMarketingName', 'appVersion']),
        ['activeUsers', 'newUsers', 'sessions', 'userEngagementDuration'], null, {limit: 50000}),
    };
    if (J.store) out.pl_store = rep(PKEY.concat(['customUser:' + J.store]), ['activeUsers'], null, {limit: 50000});
    return out;
  }

  // Last 30 minutes: the Realtime API takes 4 dimensions at most and has no
  // phone model or event params, so the phone comes from the last 7 days of
  // regular reports for the same city and game version.
  function livePlayerReports(game) {
    const J = journeyCfg(game);
    // A filter's field counts toward those 4, so the country exclusion is done
    // on the page (lp_cc maps country ids to the names in config.js).
    const rt = (d, m, extra) => Object.assign({dimensions: dims(d), metrics: dims(m), limit: 10000}, extra ? {dimensionFilter: extra} : {});
    const out = {
      lp_steps: rt(['minutesAgo', 'eventName', 'cityId', 'appVersion'], ['eventCount'], notEvents(noise())),
      lp_who: rt(['cityId', 'city', 'countryId', 'appVersion'], ['activeUsers']),
      lp_cc: rt(['countryId', 'country'], ['activeUsers']),
    };
    if (J.store) out.lp_store = rt(['cityId', 'appVersion', 'customUser:' + J.store], ['activeUsers']);
    return out;
  }

  // Not filtered by excludeDeviceRegex (third argument true): the live list
  // needs to see the excluded phones to hide those players itself.
  const deviceLookup = () => withFilter({dateRanges: [{startDate: '6daysAgo', endDate: 'today'}],
    dimensions: dims(['countryId', 'cityId', 'appVersion', 'deviceModel', 'mobileDeviceBranding', 'mobileDeviceMarketingName', 'operatingSystemVersion']),
    metrics: dims(['activeUsers']), limit: 50000}, true);

  // Used when a property has no such custom dimension (GA4 answers 400
  // "... is not a valid dimension"): same report without that column.
  const dropDim = name => body => Object.assign({}, body, {dimensions: body.dimensions.filter(d => d.name !== name)});
  const FALLBACKS = {fail_reasons: body => Object.assign({}, body, {dimensions: dims(['eventName'])})};
  // Player reports lose just the param GA4 doesn't know, as many times as needed.
  const DROPPABLE = /^(pl_|pd_)/;
  const badDim = msg => (/Field (\S+) is not a valid dimension/.exec(msg) || [])[1];

  const cache = new Map();

  // GA4 allows 10 concurrent Data API requests per property (reports and
  // realtime together); past that it answers 429 "Exhausted concurrent
  // requests quota". Keep well under it and queue the rest.
  const MAX_PER_PROP = 5;
  const lanes = new Map();

  async function limited(prop, fn) {
    let lane = lanes.get(prop);
    if (!lane) lanes.set(prop, lane = {active: 0, queue: []});
    if (lane.active >= MAX_PER_PROP) await new Promise(r => lane.queue.push(r));
    lane.active++;
    try { return await fn(); }
    finally {
      lane.active--;
      const next = lane.queue.shift();
      if (next) next();
    }
  }

  const pause = ms => new Promise(r => setTimeout(r, ms));

  // The concurrency 429 clears as soon as other requests finish, so retry it
  // with backoff. Other 429s (hourly/daily tokens) won't, so fail them at once.
  async function dataCall(prop, url, body) {
    for (let attempt = 0; ; attempt++) {
      try { return await limited(prop, () => call(url, body)); }
      catch (e) {
        if (attempt >= 4 || !/HTTP 429/.test(e.message) || !/concurrent/i.test(e.message)) throw e;
        await pause(500 * 2 ** attempt + Math.random() * 300);
      }
    }
  }

  // A group that is already loading is shared, not sent a second time
  // (timers and the refresh button can overlap a slow load).
  const inflight = new Map();

  function runGroup(prop, key, reports, method, ttlSec) {
    const ck = prop + '|' + key, hit = cache.get(ck);
    if (hit && Date.now() - hit.at < ttlSec * 1000) return Promise.resolve(hit.value);
    if (inflight.has(ck)) return inflight.get(ck);
    const p = loadGroup(prop, ck, reports, method).finally(() => inflight.delete(ck));
    inflight.set(ck, p);
    return p;
  }

  async function loadGroup(prop, ck, reports, method) {
    const url = DATA + prop + ':' + method;
    const entries = await Promise.all(Object.entries(reports).map(async ([name, body]) => {
      try {
        for (let tries = 0; ; tries++) {
          try { return [name, {rows: rows(await dataCall(prop, url, body)), dims: (body.dimensions || []).map(d => d.name)}]; }
          catch (e) {
            const bad = DROPPABLE.test(name) && tries < 6 && badDim(e.message);
            if (!bad || !(body.dimensions || []).some(d => d.name === bad)) throw e;
            body = dropDim(bad)(body);
          }
        }
      } catch (e) {
        if (e instanceof NeedLogin) throw e;
        if (FALLBACKS[name] && /is not a valid dimension/.test(e.message)) {
          try { return [name, {rows: rows(await dataCall(prop, url, FALLBACKS[name](body))), reduced: true}]; }
          catch (e2) { if (e2 instanceof NeedLogin) throw e2; return [name, {error: e2.message}]; }
        }
        return [name, {error: e.message}];
      }
    }));
    const value = Object.fromEntries(entries);
    // when the data was read: realtime "minutes ago" counts from here
    value._at = Date.now();
    // Don't keep a group that hit quota errors, so the next load tries again.
    if (!entries.some(([, v]) => v.error && /HTTP 429/.test(v.error))) cache.set(ck, {at: Date.now(), value});
    return value;
  }

  async function properties() {
    const hit = cache.get('props');
    if (hit && Date.now() - hit.at < 600e3) return hit.value;
    const resp = await call(ADMIN + 'accountSummaries?pageSize=200');
    const props = [];
    (resp.accountSummaries || []).forEach(acc => (acc.propertySummaries || []).forEach(p =>
      props.push({id: p.property.split('/').pop(), name: p.displayName || '', account: acc.displayName || ''})));
    cache.set('props', {at: Date.now(), value: props});
    return props;
  }

  async function timeZone(prop) {
    const k = 'tz|' + prop;
    if (!cache.has(k)) {
      let tz = '';
      try { tz = (await call(ADMIN + 'properties/' + prop)).timeZone || ''; }
      catch (e) { if (e instanceof NeedLogin) throw e; }
      cache.set(k, {value: tz});
    }
    return cache.get(k).value;
  }

  // Dates as YYYYMMDD in the property's own time zone - GA4's "today" - so a
  // quiet day without rows yet isn't mistaken for yesterday.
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
    const [start, end, chart] = PERIODS[period];
    const len = start - end + 1, range = (a, b) => Array.from({length: a - b + 1}, (_, i) => day(a - i));
    return {
      period, hour: +parts.hour, time_zone: tz || 'local',
      cur_day: day(end), prev_day: day(end + len),
      chart_days: range(chart - 1, 0), period_days: range(start, end),
    };
  }

  async function realtime(prop) {
    return runGroup(prop, 'rt', realtimeReports(), 'runRealtimeReport', CFG.realtimeCacheSec);
  }

  async function reports(prop, period) {
    const [data, tz] = await Promise.all([
      runGroup(prop, 'core:' + period, coreReports(period, (CFG.games || {})[prop]), 'runReport', CFG.reportsCacheSec),
      timeZone(prop),
    ]);
    return Object.assign({}, data, propertyDays(tz, period));
  }

  // Per property: the overview reports plus the realtime head count. A
  // property that fails (no access, quota) keeps its error, the rest still show.
  async function overview(propIds, period) {
    const one = async prop => {
      const rtRep = {rt_total: withFilter({metrics: dims(['activeUsers'])}, true)};
      const [data, rt, tz] = await Promise.all([
        runGroup(prop, 'ov:' + period, overviewReports(period), 'runReport', CFG.reportsCacheSec),
        runGroup(prop, 'ovrt', rtRep, 'runRealtimeReport', CFG.realtimeCacheSec),
        timeZone(prop),
      ]);
      return [prop, Object.assign({}, data, rt, {tz})];
    };
    const byProp = Object.fromEntries(await Promise.all(propIds.map(one)));
    const tz = propIds.length ? byProp[propIds[0]].tz : '';
    return Object.assign({games: byProp}, propertyDays(tz, period));
  }

  // Retention: one cohort per day of first session for the last 35 days, and
  // how many of each were active on day N (up to 28) after it. Days are the property's own.
  const RET_DAYS = 28, RET_COHORTS = 35;
  function tzToday(tz) {
    let p;
    try {
      const f = new Intl.DateTimeFormat('en-CA', {timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit'});
      p = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]));
    } catch { const d = new Date(); p = {year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate()}; }
    return Date.UTC(+p.year, +p.month - 1, +p.day);
  }
  async function retention(prop) {
    const tz = await timeZone(prop), today = tzToday(tz);
    const iso = n => new Date(today - n * 864e5).toISOString().slice(0, 10);
    const cohorts = Array.from({length: RET_COHORTS}, (_, i) => ({name: 'c' + iso(i + 1).replace(/-/g, ''),
      dimension: 'firstSessionDate', dateRange: {startDate: iso(i + 1), endDate: iso(i + 1)}}));
    // cohortActiveUsers only: with a filter cohortTotalUsers drifts row to row, day 0 is the cohort size
    const body = withFilter({dimensions: dims(['cohort', 'cohortNthDay']), metrics: dims(['cohortActiveUsers']), limit: 10000,
      cohortSpec: {cohorts, cohortsRange: {granularity: 'DAILY', startOffset: 0, endOffset: RET_DAYS}}}, false);
    const d = await runGroup(prop, 'ret', {ret: body}, 'runReport', CFG.reportsCacheSec);
    return {ret: d.ret, today: iso(0).replace(/-/g, ''), days: RET_DAYS, tz};
  }
  async function retentionAll(propIds) {
    return Object.fromEntries(await Promise.all(propIds.map(async id => {
      try { return [id, await retention(id)]; }
      catch (e) { if (e instanceof NeedLogin) throw e; return [id, {ret: {error: e.message}}]; }
    })));
  }

  // Who played in the last 30 minutes, per property; a property that fails keeps its error.
  async function livePlayers(propIds) {
    const one = async prop => {
      const game = (CFG.games || {})[prop];
      try {
        const [rt, dev, tz] = await Promise.all([
          runGroup(prop, 'lp', livePlayerReports(game), 'runRealtimeReport', CFG.realtimeCacheSec),
          runGroup(prop, 'dev', {devices: deviceLookup()}, 'runReport', CFG.reportsCacheSec),
          timeZone(prop),
        ]);
        return [prop, Object.assign({}, dev, rt, {tz, at: rt._at})];
      } catch (e) {
        if (e instanceof NeedLogin) throw e;
        return [prop, {error: e.message}];
      }
    };
    return Object.fromEntries(await Promise.all(propIds.map(one)));
  }

  async function players(prop, period) {
    const game = (CFG.games || {})[prop];
    const [data, tz] = await Promise.all([
      runGroup(prop, 'pl:' + period, playerReports(period, game), 'runReport', CFG.reportsCacheSec),
      timeZone(prop),
    ]);
    return Object.assign({}, data, propertyDays(tz, period), {tz});
  }

  // One player's every event in the period, by the minute, with all the journey
  // params. The player filter takes 5 of the 9 dimensions, so it is one report
  // for the steps and one per param (minute + event + param), joined on the page.
  async function playerDetail(prop, period, p) {
    const J = journeyCfg((CFG.games || {})[prop]);
    const [start, end] = PERIODS[period];
    const key = PKEY.map(k => ({filter: {fieldName: k, stringFilter: {value: p[k] || ''}}}));
    const body = extra => withFilter({
      dateRanges: [{startDate: ago(start), endDate: ago(end)}],
      dimensions: dims(['dateHourMinute', 'eventName'].concat(extra)),
      metrics: dims(['eventCount']), limit: 10000,
    }, false, {andGroup: {expressions: key.concat([notEvents(noise())])}});
    const reports = {pd_steps: body([])};
    J.detail.forEach((dim, i) => reports['pd_p' + i] = body([cd(dim)]));
    const k = 'pd:' + period + ':' + PKEY.map(x => p[x]).join('|');
    return runGroup(prop, k, reports, 'runReport', CFG.reportsCacheSec);
  }

  window.GA4 = {NeedLogin, initAuth, signIn, signOut, signedIn, properties, realtime, reports, overview,
                livePlayers, players, playerDetail, journeyCfg, PKEY, retention, retentionAll,
                clearCache: () => cache.clear(), PERIODS};
})();
