// Recall Guide -- 「原话和出处」 (2026-12): a memory is a summary; next to it the AI
// also gets one line SHE really said back then, and can read the chat it came from.
//   herLine(db, memoryId)            -> { text, day } | null   (only her lines, never the AI's)
//   formatHerLine(line)              -> '她当时的原话（9月3日）：「…」' | ''
//   sourceConversation(db, memoryId) -> ['9月3日 18:02 米娅：…', '18:03 阿澈：…', …] | null
// Needs memory_evidence (schema.sql): which chat rows a memory was written from.

export const SOURCE_LIMITS = Object.freeze({
  herLineChars: 80,     // in the per-turn injection
  herLineMinChars: 4,   // 「嗯嗯」 or a lone sticker is not worth showing
  around: 2,            // rows before the first / after the last evidence row
  maxRows: 14,          // a wider span shows only the evidence rows themselves
  lineChars: 150,
  totalChars: 1600,
});

const clip = (v, max) => {
  const chars = Array.from(String(v ?? '').replace(/\s+/g, ' ').trim());
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
};
const words = t => Array.from(String(t || '').replace(/\[[^\]]*\]/g, '').replace(/[\s\p{P}\p{S}]/gu, '')).length;
const bigrams = t => {
  const c = Array.from(String(t || '').replace(/[^\p{Script=Han}A-Za-z0-9]/gu, ''));
  const out = new Set();
  for (let i = 0; i + 1 < c.length; i += 1) out.add(c[i] + c[i + 1]);
  return out;
};

// Beijing time by default; pass your own offset.
function when(at, tz = 8) {
  const raw = String(at || '');
  const ms = Date.parse(raw.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? '' : 'Z'));
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + tz * 3600_000);
  const p = n => String(n).padStart(2, '0');
  return { day: `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`, time: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` };
}

// A chat row as plain words. Your app has its own markers; strip them here.
export function rowText(content) {
  const t = String(content || '').trim();
  if (t.startsWith('[img]')) return '[图片]';
  if (t.startsWith('[sticker]')) return '[表情]';
  return t;
}

// Of her lines behind the memory, the one that shares the most with what the
// memory says. Dividing by sqrt(size) keeps a long line from winning for being long.
export function herLine(db, memoryId, limits = SOURCE_LIMITS) {
  const memory = db.prepare('SELECT content FROM memory WHERE id=?').get(memoryId)?.content || '';
  const topic = bigrams(memory);
  const rows = db.prepare(`SELECT c.content, c.created_at FROM memory_evidence e JOIN chats c ON c.id=e.chat_id
    WHERE e.memory_id=? AND c.sender='user' ORDER BY e.evidence_order, c.id`).all(memoryId);
  let best = null;
  for (const r of rows) {
    const text = rowText(r.content);
    if (words(text) < limits.herLineMinChars) continue;
    const g = bigrams(text);
    let shared = 0;
    for (const x of g) if (topic.has(x)) shared += 1;
    const score = g.size ? shared / Math.sqrt(g.size) : 0;
    if (!best || score > best.score) best = { score, text, at: r.created_at };
  }
  return best ? { text: clip(best.text, limits.herLineChars), day: when(best.at)?.day || '' } : null;
}

export function formatHerLine(line) {
  return line?.text ? `她当时的原话${line.day ? `（${line.day}）` : ''}：「${line.text}」` : '';
}

// The stretch of chat the memory came from, both sides labelled, read-only.
export function sourceConversation(db, memoryId, { names = { user: '米娅', ai: '阿澈' }, limits = SOURCE_LIMITS } = {}) {
  const anchors = db.prepare('SELECT DISTINCT chat_id AS id FROM memory_evidence WHERE memory_id=? ORDER BY chat_id').all(memoryId).map(r => r.id);
  if (!anchors.length) return null;
  const lo = anchors[0], hi = anchors[anchors.length - 1];
  const pick = 'SELECT id, sender, content, created_at FROM chats';
  const span = db.prepare('SELECT count(*) AS n FROM chats WHERE id BETWEEN ? AND ?').get(lo, hi).n;
  const rows = span + limits.around * 2 <= limits.maxRows
    ? [...db.prepare(`${pick} WHERE id<? ORDER BY id DESC LIMIT ?`).all(lo, limits.around).reverse(),
       ...db.prepare(`${pick} WHERE id BETWEEN ? AND ? ORDER BY id`).all(lo, hi),
       ...db.prepare(`${pick} WHERE id>? ORDER BY id LIMIT ?`).all(hi, limits.around)]
    : anchors.slice(0, limits.maxRows).map(id => db.prepare(`${pick} WHERE id=?`).get(id)).filter(Boolean);
  const lines = [];
  let total = 0, lastDay = '';
  for (const r of rows) {
    const text = rowText(r.content);
    if (!text) continue;
    const w = when(r.created_at);
    const line = `${w && w.day !== lastDay ? `${w.day} ` : ''}${w?.time || ''} ${names[r.sender] || r.sender}：${clip(text, limits.lineChars)}`.trim();
    if (w) lastDay = w.day;
    if (total + line.length > limits.totalChars) break;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.length ? lines : null;
}

// 「remembered」: stamp the AI's reply row with the memory it was handed.
export function markReplyRecall(db, replyChatId, memoryIds) {
  const ids = [...new Set((memoryIds || []).map(String))].slice(0, 3);
  if (!ids.length) return false;
  db.prepare('INSERT OR REPLACE INTO chat_recall(chat_id, memory_ids) VALUES(?, ?)').run(replyChatId, JSON.stringify(ids));
  return true;
}

// 「verbatim=true」 (2026-12): search raw chat directly for exact words or shop names
// that were never extracted into the memory table. Prioritizes her lines and returns
// a few surrounding lines for context.
export function verbatimChatSearch(db, query, { dateFrom = null, dateTo = null, limit = 3, names = { user: '米娅', ai: '阿澈' }, limits = SOURCE_LIMITS } = {}) {
  const ts = [...new Set(String(query || '').split(/[\s,，、。；;：:！!？?“”"'（）()]+/).filter(t => [...t].length >= 2))].slice(0, 5);
  if (!ts.length) return [];
  const dayCol = "substr(replace(created_at,'T',' '),1,10)";
  const win = dateFrom ? [dateFrom, dateTo || dateFrom] : null;
  const rows = db.prepare(`SELECT id, sender, content, created_at FROM chats
    WHERE content NOT LIKE '[img]%' AND content NOT LIKE '[sticker]%'
      ${win ? `AND ${dayCol} BETWEEN ? AND ?` : ''}
      AND (${ts.map(() => 'content LIKE ?').join(' OR ')})
    ORDER BY CASE WHEN sender='user' THEN 0 ELSE 1 END, id DESC LIMIT 20`)
    .all(...(win || []), ...ts.map(t => `%${t}%`));
  const pick = 'SELECT id, sender, content, created_at FROM chats';
  const out = [];
  const usedIds = new Set();
  for (const hit of rows) {
    if (out.length >= limit) break;
    if (usedIds.has(hit.id)) continue;
    const around = [
      ...db.prepare(`${pick} WHERE id < ? ORDER BY id DESC LIMIT 2`).all(hit.id).reverse(),
      hit,
      ...db.prepare(`${pick} WHERE id > ? ORDER BY id ASC LIMIT 2`).all(hit.id),
    ];
    around.forEach(r => usedIds.add(r.id));
    const lines = [];
    let lastDay = '';
    for (const r of around) {
      const text = rowText(r.content);
      if (!text) continue;
      const w = when(r.created_at);
      lines.push(`${w && w.day !== lastDay ? `${w.day} ` : ''}${w?.time || ''} ${names[r.sender] || r.sender}：${clip(text, limits.lineChars)}`.trim());
      if (w) lastDay = w.day;
    }
    if (lines.length) out.push({ date: String(hit.created_at || '').slice(0, 10), lines });
  }
  return out;
}
