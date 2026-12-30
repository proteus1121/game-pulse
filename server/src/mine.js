// What the owner writes on the page: notes about games (with an optional reminder
// date) and the S-D rating. Kept in D1, separately for every signed-in address.
export const TIERS = ['S', 'A', 'B', 'C', 'D'];
const MAX_TEXT = 4000;

export class Bad extends Error {}
const isGame = g => typeof g === 'string' && /^\d{1,20}$/.test(g);
const isDate = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

export async function mine(env, owner) {
  const [notes, tiers] = await Promise.all([
    env.DB.prepare('SELECT id, game, text, created, remind FROM notes WHERE owner = ? ORDER BY created DESC').bind(owner).all(),
    env.DB.prepare('SELECT game, tier FROM tiers WHERE owner = ?').bind(owner).all(),
  ]);
  return {notes: notes.results, tiers: Object.fromEntries(tiers.results.map(t => [t.game, t.tier]))};
}

// With an id changes that note (its creation date stays), without one adds a new note.
export async function saveNote(env, owner, {id, game, text, remind}, now = Date.now()) {
  text = String(text ?? '').trim(); remind = remind || null;
  if (!isGame(game)) throw new Bad('Не выбрана игра');
  if (!text) throw new Bad('Пустая заметка');
  if (text.length > MAX_TEXT) throw new Bad(`Заметка длиннее ${MAX_TEXT} знаков`);
  if (remind && !isDate(remind)) throw new Bad('Неверная дата');
  if (!id) return void await env.DB.prepare('INSERT INTO notes (id, owner, game, text, created, remind) VALUES (?, ?, ?, ?, ?, ?)').bind(crypto.randomUUID(), owner, game, text, now, remind).run();
  const r = await env.DB.prepare('UPDATE notes SET game = ?, text = ?, remind = ? WHERE id = ? AND owner = ?').bind(game, text, remind, String(id), owner).run();
  if (!r.meta.changes) throw new Bad('Этой заметки уже нет');
}

export async function deleteNote(env, owner, {id}) {
  await env.DB.prepare('DELETE FROM notes WHERE id = ? AND owner = ?').bind(String(id ?? ''), owner).run();
}

// tier: a letter, or null to take the rating away
export async function setTier(env, owner, {game, tier}) {
  if (!isGame(game)) throw new Bad('Не выбрана игра');
  if (tier !== null && !TIERS.includes(tier)) throw new Bad('Нет такого рейтинга');
  await (tier === null ? env.DB.prepare('DELETE FROM tiers WHERE owner = ? AND game = ?').bind(owner, game)
    : env.DB.prepare('INSERT INTO tiers (owner, game, tier) VALUES (?, ?, ?) ON CONFLICT (owner, game) DO UPDATE SET tier = excluded.tier').bind(owner, game, tier)).run();
}
