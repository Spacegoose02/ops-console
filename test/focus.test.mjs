import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repoKey, repoLabel, buildFocus, knownRepos } from '../server/focus/index.mjs';
import { cleanPrompt, classifySession } from '../server/feed/classify.mjs';

test('repoKey matches the same repo across naming styles', () => {
  for (const n of ['C:\\Code\\Racky', '/home/me/racky/', 'Spacegoose02/racky', 'Racky', 'racky.git']) {
    assert.equal(repoKey(n), 'racky', n);
  }
  assert.equal(repoKey(''), '');
  assert.equal(repoLabel('C:\\Code\\Racky'), 'Racky');
});

test('buildFocus gathers one repo from every source', () => {
  const src = {
    github: { repos: [{ name: 'racky', fullName: 'me/racky', pushedAt: '2026-12-14T10:00:00Z' }, { name: 'wishes', fullName: 'me/wishes' }] },
    feed: {
      sessions: [
        { key: 'a', project: 'C:\\Code\\Racky', status: 'idle', lastActivity: '2026-12-14T12:00:00Z', entries: [1], stamp: 'x' },
        { key: 'b', project: 'C:\\Code\\Wishes', status: 'idle', entries: [] },
      ],
      needsYou: [{ id: 'n', project: 'C:\\Code\\Racky' }],
    },
    calls: { open: [{ id: 'c1', project: 'C:\\Code\\Racky' }, { id: 'c2', project: 'Wishes' }], recent: [] },
    docket: [{ id: 'd1', project: 'Racky', status: 'todo' }, { id: 'd2', project: '', status: 'todo' }],
    inbox: [{ id: 't1', project: '', deliveredTo: { project: 'C:\\Code\\Racky' }, status: 'done' }],
    handoffs: [{ id: 'h1', project: 'C:\\Code\\Racky', endedAt: '2026-12-14T13:00:00Z' }, { id: 'h2', project: 'C:\\Code' }],
    decisions: [{ id: 'x', project: 'racky' }],
    docs: [{ fullName: 'me/racky', markdown: 3, pdfs: 1 }],
    sync: { configured: true, pairs: [{ github: { fullName: 'me/racky' }, forgejo: { fullName: 'fj/racky' }, status: 'in-sync' }], githubOnly: [], forgejoOnly: [] },
  };
  const f = buildFocus('C:\\Code\\Racky', src);
  assert.equal(f.key, 'racky');
  assert.equal(f.name, 'Racky', 'the folder name keeps its casing');
  assert.equal(f.github.fullName, 'me/racky');
  assert.deepEqual(f.sessions.map((s) => s.key), ['a']);
  assert.equal(f.sessions[0].entries, undefined, 'list view stays light');
  assert.deepEqual(f.calls.open.map((c) => c.id), ['c1']);
  assert.deepEqual(f.docket.map((i) => i.id), ['d1']);
  assert.equal(f.inbox.length, 1);
  assert.deepEqual(f.handoffs.map((h) => h.id), ['h1']);
  assert.equal(f.decisions.length, 1);
  assert.equal(f.counts.docs, 4);
  assert.equal(f.sync.pair.forgejo.fullName, 'fj/racky');
  assert.equal(f.lastActivity, '2026-12-14T13:00:00Z');

  const none = buildFocus('racky', {});
  assert.equal(none.sessions, null, 'a missing source is null, not empty');

  const repos = knownRepos(src).map((r) => r.key);
  assert.deepEqual(repos.slice(0, 1), ['racky']);
  assert.ok(repos.includes('wishes') && repos.includes('code'));
});

test('cleanPrompt keeps what the person said and drops wake markup', () => {
  const wake = `<wake reason="mention" current-time="2026-12-15T00:12:23Z">
  <project id="chan_1" type="project"><thread ts="t">
    <message trigger="true" from="human" author="Dana" id="m1">can you also add a test? It&#39;s quick</message>
  </thread></project>
  <system-note>Thread state: the user last wrote 0m ago.</system-note>
</wake>`;
  assert.equal(cleanPrompt(wake), "can you also add a test? It's quick");
  assert.equal(cleanPrompt('<wake reason="status"><system-note>status=not_linked</system-note></wake>'), '');
  assert.equal(cleanPrompt('<relay from="coordinator"><note>Please tidy the Feed</note></relay>'), 'Please tidy the Feed');
  assert.equal(cleanPrompt('plain text with a <b> tag'), 'plain text with a <b> tag');
});

test('an automated prompt does not become the card\'s "You:" line', () => {
  const r = classifySession([
    { ts: '2026-12-14T10:00:00Z', id: 'p1', role: 'user', type: 'prompt', text: 'ship it' },
    { ts: '2026-12-14T10:01:00Z', id: 't1', role: 'assistant', type: 'text', text: 'Shipped.' },
    { ts: '2026-12-14T10:02:00Z', id: 'p2', role: 'user', type: 'prompt', text: '<wake reason="status"><system-note>ok</system-note></wake>' },
    { ts: '2026-12-14T10:03:00Z', id: 't2', role: 'assistant', type: 'text', text: 'Noted.' },
  ], { lastModified: Date.parse('2026-12-14T10:03:00Z'), now: Date.parse('2026-12-14T12:00:00Z') });
  assert.equal(r.lastPrompt, 'ship it');
  const auto = r.entries.find((e) => e.id === 'p2');
  assert.equal(auto.auto, true);
  assert.equal(auto.title, 'Automated message');
});
