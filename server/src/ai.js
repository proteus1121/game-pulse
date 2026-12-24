// Words the facts with a Workers AI model. Any number the model writes must be
// in the facts; a text that fails twice is replaced by a plain rule-made one.
const SYSTEM = `Ты аналитик мобильных игр. Пишешь владельцу игры коротко, простым русским языком, без англицизмов и без жаргона.
Тебе дают готовые факты об удалениях игры. Процент - это доля новых игроков, которые удалили игру вскоре после установки; за какой срок, сказано в фактах. Обязательно назови период: вчера или сколько дней. Объясни: какой процент удалил и как он изменился, почему это вероятнее всего происходит и что проверить.
Правила:
- Используй только числа из фактов, ничего не пересчитывай, не складывай, не вычитай и не округляй. Изменение описывай двумя готовыми числами: «было 61%, стало 67%». Не придумывай событий, версий и стран.
- Причину никто не спрашивал у игроков, поэтому каждая причина - предположение. Обязательно назови факт, на котором она держится. Если факты на причину не указывают, так и скажи.
- Лучшая опора для причины - чем отличается поведение в двух версиях. Называй оба процента. Это доли от всех новых игроков версии в день установки, а не от удаливших. Разница между версиями показывает связь, а не доказывает причину.
- Не пиши общих слов вроде «не нравится игровой процесс» или «технические проблемы», если факт прямо на это не указывает. Лучше одна причина с фактом, чем три пустых.
- Последние действия известны только для горстки игроков: это слабый признак, уверенность не выше средней.
- Если процент почти не изменился (разница до 3 пунктов), так и напиши: изменений нет.
- Без вступлений и похвалы. Каждый пункт - одно-два предложения.
Ответь только JSON: {"summary": "1-2 предложения: процент и главное", "why": [{"text": "предположение и факт под ним", "sure": "высокая|средняя|низкая"}], "todo": ["что проверить или поменять, до 3 пунктов"]}. В why от 1 до 3 пунктов.`;

const numbers = s => (String(s).match(/\d+(?:[.,]\d+)*/g) || []).map(x => x.replace(/,/g, '.'));

// Numbers in the text that the facts don't have (1-3 are allowed as plain words' digits).
export function invented(out, facts) {
  // "2 198" and "2198" are the same number
  const glue = s => s.replace(/(\d)[\s\u00a0\u202f](?=\d{3}(?!\d))/g, '$1');
  const f = JSON.stringify(facts), t = glue(JSON.stringify(out)), known = new Set(numbers(f));
  // a percentage must be a percentage in the facts too: "6% more" is the AI's own arithmetic
  const percents = s => (s.match(/\d+(?:[.,]\d+)?(?=\s?%)/g) || []).map(x => x.replace(',', '.')), pk = new Set(percents(f));
  return [...new Set(percents(t).filter(n => !pk.has(n)).map(n => n + '%').concat(numbers(t).filter(n => !known.has(n) && !['1', '2', '3'].includes(n))))];
}

export function parse(resp) {
  let t = resp && (resp.response ?? resp.choices?.[0]?.message?.content);
  if (typeof t === 'string') { const a = t.lastIndexOf('</think>'); if (a >= 0) t = t.slice(a + 8); t = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); }
  const strs = (a, n) => (Array.isArray(a) ? a : []).filter(x => typeof x === 'string' && x.trim()).slice(0, n);
  if (!t || typeof t.summary !== 'string' || !t.summary.trim()) throw new Error('нет summary');
  const why = (Array.isArray(t.why) ? t.why : []).filter(x => x && typeof x.text === 'string').slice(0, 3)
    .map(x => ({text: x.text, sure: ['высокая', 'средняя', 'низкая'].includes(x.sure) ? x.sure : 'низкая'}));
  if (!why.length) throw new Error('нет why');
  return {summary: t.summary, why, todo: strs(t.todo, 3)};
}

export async function explain(env, name, d) {
  const messages = [{role: 'system', content: SYSTEM}, {role: 'user', content: `Игра «${name}». Факты:\n${JSON.stringify(d.facts, null, 1)}`}];
  let why = '';
  for (let i = 0; i < 2; i++) {
    try {
      const out = parse(await env.AI.run(env.MODEL, {messages, max_tokens: 1500, temperature: .3, chat_template_kwargs: {enable_thinking: false}}));
      const bad = invented(out, d.facts);
      if (!bad.length) return Object.assign(out, {who: who(d), by: 'ai'});
      why = 'числа не из данных: ' + bad.join(', ');
      messages.push({role: 'assistant', content: JSON.stringify(out)}, {role: 'user', content: `В ответе есть числа, которых нет в фактах: ${bad.join(', ')}. Перепиши тот же JSON только с числами из фактов.`});
    } catch (e) { why = String(e.message || e).slice(0, 200); }
  }
  return Object.assign(plain(d), {by: 'rules', error: why});
}

const p = v => Math.round(v * 100) + '%';
// Who removes it more often: straight from the numbers, no AI. The strongest of each kind first.
export function who(d) {
  const bad = d.odd.filter(o => o.diff > 0).sort((a, b) => b.diff * b.inst - a.diff * a.inst), kinds = new Set();
  const first = bad.filter(o => !kinds.has(o.title) && kinds.add(o.title));
  return first.concat(bad.filter(o => !first.includes(o))).slice(0, 5)
    .map(o => `${o.title === 'Версии игры' ? 'Версия ' : ''}${o.label}: ${p(o.rate)} из ${o.inst.toLocaleString('ru-RU')} установивших`);
}

export function plain(d) {
  return {summary: `${d.days === 1 ? 'Вчера в день установки' : 'В первые два дня'} игру удалили ${p(d.rate)} новых игроков${d.prevRate == null ? '' : `, ${d.days === 1 ? 'за неделю до этого' : 'до этого'} было ${p(d.prevRate)}`}.`, who: who(d), why: [], todo: []};
}
