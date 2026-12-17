// Recall Guide -- runs the whole chain with a FAKE small model and FAKE vectors.
// No API key needed. Swap fakeAskJson / fakeEmbed for real ones in your app.
//   npm install && node demo.mjs

import fs from 'node:fs';
import Database from 'better-sqlite3';
import { recall, matchAppearancePhoto, MEMORY_HEADER } from './recall.js';
import { saveEntity, matchEntities, formatEntities, markGiven } from './entities.js';
import { herLine, formatHerLine, sourceConversation, verbatimChatSearch } from './source.js';

const db = new Database(':memory:');
db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));

const now = Date.parse('2026-10-06T06:00:00Z');          // a Tuesday, Beijing afternoon
const memories = [
  ['m1', '米娅不吃香菜和葱', '2026-09-03 10:00:00', [1, 0, 0]],
  ['m2', '阿澈不喜欢榴莲的味道', '2026-09-04 10:00:00', [0.9, 0.1, 0]],
  ['m3', '米娅和阿澈上周三去吃了牛油火锅，她说下次要点鸳鸯锅', '2026-10-01 12:00:00', [0, 1, 0]],
  ['m4', '米娅以前很爱吃火锅', '2026-07-01 12:00:00', [0, 0.95, 0.05]],
  ['m5', '米娅以前吃香菜（已更正）', '2026-06-01 12:00:00', [1, 0, 0]],
];
for (const [id, content, at] of memories) db.prepare('INSERT INTO memory(id, content, created_at) VALUES(?,?,?)').run(id, content, at);
db.prepare("UPDATE memory SET status='retired' WHERE id='m5'").run();
const vectors = memories.map(([id, , , v]) => ({ id, vector: v }));
// The chat m1 was written from (memory_evidence says which rows), so recall can show her words.
const chat = db.prepare('INSERT INTO chats(sender, content, created_at) VALUES(?,?,?)');
const at = '2026-09-03 10:0';
const c1 = chat.run('ai', '晚上想吃什么？我来点', at + '0:00').lastInsertRowid;
const c2 = chat.run('user', '随便！但是别放香菜和葱 我是真的一口都不碰', at + '1:00').lastInsertRowid;
const c3 = chat.run('ai', '记住了，香菜和葱都不要。', at + '1:30').lastInsertRowid;
const c4 = chat.run('user', '嗯嗯', at + '2:00').lastInsertRowid;
for (const [i, id] of [c2, c3, c4].entries()) db.prepare('INSERT INTO memory_evidence(memory_id, chat_id, evidence_order) VALUES(?,?,?)').run('m1', id, i);
const img2 = db.prepare("INSERT INTO chats(sender, content, img_desc, created_at) VALUES('user', '[img]/photos/cat-sofa.jpg', '一只橘猫蜷在沙发靠垫上打盹', '2026-09-12 08:00:00')").run().lastInsertRowid;
db.prepare("INSERT INTO chats(sender, content, created_at) VALUES('user', '上次路过城西那家「青木咖啡」，门口桂花特别香', '2026-09-20 09:30:00')").run();
const img1 = db.prepare("INSERT INTO chats(sender, content, img_desc, created_at) VALUES('user', '[img]/photos/cat-window.jpg', '米娅家楼下的橘猫趴在窗台上晒太阳', '2026-10-04 03:00:00')").run().lastInsertRowid;
db.prepare("INSERT INTO image_vectors(chat_id, model, file_hash, vector) VALUES(?, 'demo-mm-v1', 'h1', ?)").run(img1, JSON.stringify([0, 0, 1]));
db.prepare("INSERT INTO image_vectors(chat_id, model, file_hash, vector) VALUES(?, 'demo-mm-v1', 'h2', ?)").run(img2, JSON.stringify([0, 0.05, 0.99]));
db.prepare("INSERT INTO reference_album(person, note, file_path, is_primary) VALUES('user', '米娅正面近照，自然黑长发', '/album/mia-primary.jpg', 1)").run();
db.prepare("INSERT INTO chat_keeps(title, note, lines_json, created_at) VALUES('九月雨夜散步', '她说喜欢听雨打伞的声音', ?, '2026-09-18 14:00:00')")
  .run(JSON.stringify([{ sender: '米娅', text: '下雨天撑伞听雨声好安心' }, { sender: '阿澈', text: '那下次下雨我还陪你慢慢走' }]));
db.prepare("INSERT INTO call_notes(call_id, date, summary, transcript_json) VALUES('call-0928', '2026-09-28', '睡前聊了半小时，米娅说冬天想一起去看雪', ?)")
  .run(JSON.stringify([{ sender: '米娅', text: '今年冬天如果下雪，我们去公园踩雪吧' }, { sender: '阿澈', text: '好，记得戴手套' }]));
saveEntity(db, { name: '小鹿', aliases: ['鹿鹿'], kind: 'person', note: '米娅的大学室友，常一起去图书馆', status: 'active' });

// --- fakes -----------------------------------------------------------------
// A real small model reads the prompt; this one pattern-matches the demo lines.
async function fakeAskJson(system, user) {
  if (system.includes('听懂器')) {
    const said = user.split('她现在说：')[1];
    if (/抱抱|晚安/.test(said)) return { search: false, topic: '', keywords: [], image: false, date: null };
    if (/不吃什么/.test(said)) return { search: true, topic: '米娅自己的忌口', keywords: ['不吃'], image: false, date: null };
    if (/火锅/.test(said)) return { search: true, topic: '米娅和阿澈上周三吃的火锅', keywords: ['火锅', '上周三'], image: false, date: { from: '2026-09-30', to: '2026-09-30' } };
    if (/猫/.test(said)) return { search: true, topic: '米娅发过的猫的照片', keywords: ['猫'], image: true, date: { from: '2026-10-04', to: '2026-10-04' } };
    if (/鹿鹿/.test(said)) return { search: true, topic: '小鹿是谁、和米娅的近况', keywords: ['鹿鹿'], image: false, date: null };
    return { search: false };
  }
  // picker: a real model judges; this one takes the first candidate about 米娅
  // (not 阿澈's own taste) that contains the thing the topic is about.
  const topic = user.match(/话题：(.*)/)[1];
  const want = /忌口/.test(topic) ? '不吃' : /火锅/.test(topic) ? '火锅' : /猫/.test(topic) ? '猫' : null;
  const lines = user.split('候选：\n')[1].split('\n');
  const i = want ? lines.findIndex(l => l.includes('米娅') && l.includes(want)) : -1;
  return { pick: i >= 0 ? i : null };
}
const fakeEmbed = async ([text]) => [/忌口|香菜/.test(text) ? [1, 0, 0] : /火锅/.test(text) ? [0, 1, 0] : [0, 0, 1]];

// --- run ---------------------------------------------------------------------
const lines = ['老公抱抱', '我不吃什么来着', '我今天换了新发型，你还记得我平时长什么样吗', '上周三那家火锅店叫啥来着', '前天发的那张猫猫图你还记得吗', '鹿鹿今天又来找我了'];
for (const line of lines) {
  const entities = matchEntities(db, line, { now });
  markGiven(db, entities, now);
  const albumHit = matchAppearancePhoto(db, line);
  const r = await recall(db, line, { askJson: fakeAskJson, embed: fakeEmbed, vectors, embedImageQuery: fakeEmbed, now });
  const said = r.items.length ? formatHerLine(herLine(db, r.items[0].id)) : '';
  const imgHint = r.items[0]?.attachOriginalImage ? '\n  （自动附带缩小后的原图供 AI 查看细节）' : '';
  const memoryBlock = r.items.length ? `${MEMORY_HEADER}\n- ${r.items[0].content}${said ? `\n  ${said}` : ''}${imgHint}` : '';
  const albumBlock = albumHit ? `【参考相册·主图自动附带】${albumHit.note}` : '';
  console.log(`\n她说：${line}`);
  console.log(`  路由：${r.reason}${r.route.date ? `，日期 ${r.route.date.from}${r.route.date.fallback ? '（窗口里没有，退回全部）' : ''}` : ''}，关键词 ${JSON.stringify(r.route.keywords)}`);
  const injected = [formatEntities(entities), albumBlock, memoryBlock].filter(Boolean).join('\n\n');
  console.log(injected ? injected.replace(/^/gm, '  │ ') : '  （这一轮不给记忆）');
}

// Follow-up within 30 minutes: explicit "do you remember…" bypasses no-repeat cooldown.
const repeatAsk = await recall(db, '再确认一下我不吃什么来着', { askJson: fakeAskJson, embed: fakeEmbed, vectors, now: now + 5 * 60_000 });
console.log(`\n5 分钟后追问「再确认一下我不吃什么来着」→ 绕过冷却：${repeatAsk.reason}（${repeatAsk.items[0]?.id || '无'}）`);

// 阿澈 wants the details: memory_lookup with original=true reads the chat back.
console.log('\n阿澈自己翻（original=true），m1 当时那段聊天：');
console.log((sourceConversation(db, 'm1') || ['（没有留下当时的聊天）']).map(l => '  │ ' + l).join('\n'));

// Verbatim search catches a shop name that was never extracted into the memory table.
console.log('\n阿澈自己翻（verbatim=true），逐字搜未入库的「青木咖啡」：');
const vb = verbatimChatSearch(db, '青木咖啡');
console.log((vb[0]?.lines || ['（没翻到）']).map(l => '  │ ' + l).join('\n'));
