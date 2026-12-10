import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { antigravity, parseAgTime, splitBody } from '../server/agents/antigravity.mjs';
import { loadAgentDefinitions } from '../server/agents/index.mjs';

const ago = (min) => new Date(Date.now() - min * 60_000).toISOString().replace('T', ' ').replace('Z', '123+00:00');

// A trimmed copy of Antigravity's conversation_summaries.db schema.
async function makeGeminiDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-'));
  await fs.mkdir(path.join(dir, 'antigravity'));
  const db = new DatabaseSync(path.join(dir, 'antigravity', 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
    step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL, status text NOT NULL DEFAULT "",
    parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0, not_fully_idle numeric NOT NULL DEFAULT false,
    killed numeric NOT NULL DEFAULT false);
    CREATE TABLE conversations_fts_content(id INTEGER PRIMARY KEY, c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14);`);
  const ins = db.prepare('INSERT INTO conversation_summaries (conversation_id,title,preview,step_count,last_modified_time,workspace_uris,status,parent_conversation_id,nesting_depth) VALUES (?,?,?,?,?,?,?,?,?)');
  ins.run('c1', 'Space raccoon logo', 'make a logo', 20, ago(30), 'file:///c%3A/Users/me/code/sgiu-os', 'CASCADE_RUN_STATUS_IDLE', '', 0);
  ins.run('c2', '', '', 6, ago(31), '', 'CASCADE_RUN_STATUS_IDLE', 'c1', 1); // subagent, hidden
  ins.run('c3', 'Old', 'old', 3, ago(60 * 24 * 10), '', 'CASCADE_RUN_STATUS_IDLE', '', 0);
  const user = 'make a raccoon logo\n';
  const agent = 'Generating three concepts now.\nWhich one should I refine?';
  const ns = String(BigInt(Date.now() - 30 * 60_000) * 1_000_000n);
  db.prepare('INSERT INTO conversations_fts_content (c0,c1,c6,c8,c9,c13,c14) VALUES (?,?,?,?,?,?,?)')
    .run('c1', 0, ns, Buffer.from('[[0,0]]'), Buffer.from(`[[1,0],[6,${Buffer.byteLength('Generating three concepts now.\n')}]]`), user, agent);
  db.close();
  return dir;
}

test('parses Antigravity times and step offsets', () => {
  assert.equal(parseAgTime('0001-01-01 00:00:00+00:00'), 0);
  assert.equal(parseAgTime('2026-12-08 02:51:38.043865+00:00'), Date.parse('2026-12-08T02:51:38.043Z'));
  assert.deepEqual(splitBody('a\nbé\n', '[[1,0],[4,2]]'), [{ step: 1, text: 'a' }, { step: 4, text: 'bé' }]);
  assert.deepEqual(splitBody('a', Buffer.from('[[0,0]]')), [{ step: 0, text: 'a' }]);
});

test('antigravity adapter reports status and sessions from the summaries db', async () => {
  const dir = await makeGeminiDir();
  const ag = antigravity({ dir });
  const st = await ag.status();
  assert.equal(st.state, 'idle');
  assert.match(st.summary, /1 conversation active in 24h/);
  const sessions = await ag.sessions({ sinceMs: Date.now() - 48 * 3600_000 });
  assert.deepEqual(sessions.map((s) => s.rel), ['c1']);
  assert.equal(sessions[0].project, 'sgiu-os');
  const parsed = await sessions[0].parse();
  assert.equal(parsed.meta.title, 'Space raccoon logo');
  assert.deepEqual(parsed.events.map((e) => [e.type, e.text]), [
    ['prompt', 'make a raccoon logo'],
    ['text', 'Generating three concepts now.'],
    ['text', 'Which one should I refine?'],
  ]);
});

test('a ~/.gemini with only antigravity/ gets an Antigravity card, not Gemini CLI', async () => {
  const dir = await makeGeminiDir();
  const defs = await loadAgentDefinitions({ configFile: path.join(dir, 'none.json'), claudeDir: '', geminiDir: dir });
  assert.deepEqual(defs.map((d) => d.id), ['claude', 'antigravity']);
  await fs.mkdir(path.join(dir, 'tmp'));
  const both = await loadAgentDefinitions({ configFile: path.join(dir, 'none.json'), claudeDir: '', geminiDir: dir });
  assert.deepEqual(both.map((d) => d.id), ['claude', 'gemini', 'antigravity']);
});
