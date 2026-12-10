// A fake repo and forge for the insights tests and the preview script.
export const FILES = {
  'README.md': '# Demo\n',
  'docs/guide.md': '# Guide\n',
  'docs/manual.pdf': 'x'.repeat(5000),
  'LAUNCH_CHECKLIST.md': [
    '# 1.0 Launch', '', '## Store', '- [x] Screenshots', '- [ ] Privacy policy (blocker)', '- [x] Icon', '',
    '## Blockers', '- [ ] Crash on resume', '', '## Polish', '- [ ] Dark mode', '- [x] Sounds', '',
  ].join('\n'),
  'src/main.ts': 'export const x = 1;\n'.repeat(200),
  'src/util.ts': 'export const y = 2;\n'.repeat(50),
  'src/it/config.json': '{"a": 1}',
  'assets/intro.mp4': 'v'.repeat(90000),
  'assets/logo.png': 'p'.repeat(12000),
  'locales/en.json': JSON.stringify({ menu: { play: 'Play', quit: 'Quit' }, title: 'Demo', help: 'Help' }),
  'locales/fr.json': JSON.stringify({ menu: { play: 'Jouer', quit: 'Quitter' }, title: 'Démo', help: 'Aide' }),
  'locales/ja.json': JSON.stringify({ menu: { play: 'プレイ', quit: '' }, title: 'デモ' }),
  'locales/pt-BR.json': JSON.stringify({ menu: { play: 'Jogar', quit: 'Sair' }, title: 'Demo', help: 'Ajuda' }),
  'android/app/src/main/AndroidManifest.xml': '<manifest/>',
  'android/app/src/main/res/values/strings.xml': '<resources><string name="app">Demo</string><string name="go">Go</string><string name="id" translatable="false">x</string></resources>',
  'android/app/src/main/res/values-de/strings.xml': '<resources><string name="app">Demo</string></resources>',
  'android/app/src/main/res/values-night/strings.xml': '<resources><string name="app">Demo</string></resources>',
  'windows/Demo.sln': 'sln',
  'po/app.pot': 'msgid "Hello"\nmsgstr ""\n\nmsgid "Bye"\nmsgstr ""\n',
  'po/de.po': 'msgid "Hello"\nmsgstr "Hallo"\n\n#, fuzzy\nmsgid "Bye"\nmsgstr "Tschüss"\n',
};

export function fakeForge({ files = FILES, releases = [], artifacts = [], behind = {} } = {}) {
  const calls = { tree: 0, blob: 0, releases: 0, artifacts: 0, compare: 0, commits: 0 };
  const shaOf = (p) => `sha-${p}-${files[p].length}`;
  return {
    id: 'github',
    calls,
    rate: () => ({ remaining: 5000, limit: 5000, reset: Date.now() + 3600_000 }),
    async tree() {
      calls.tree += 1;
      return { truncated: false, entries: Object.keys(files).map((p) => ({ path: p, type: 'blob', size: files[p].length, sha: shaOf(p) })) };
    },
    async blobText(full, sha) {
      calls.blob += 1;
      const p = Object.keys(files).find((k) => shaOf(k) === sha);
      return files[p];
    },
    async releases() { calls.releases += 1; return releases; },
    async artifacts() { calls.artifacts += 1; return artifacts; },
    async compare(full, base) { calls.compare += 1; return { ahead: behind[base] ?? 0, behind: 0 }; },
    async commitDates() {
      calls.commits += 1;
      const now = Date.now();
      return [now - 3600_000, now - 2 * 3600_000, now - 3 * 86400_000].map((t) => new Date(t).toISOString());
    },
    async totalCommits() { return 1234; },
  };
}

export const RELEASES = [
  { tag_name: 'v1.0.0', name: 'v1.0.0', draft: false, prerelease: false, published_at: '2026-12-01T10:00:00Z', html_url: 'https://github.com/me/demo/releases/v1.0.0',
    assets: [
      { name: 'demo-1.0.0.apk', size: 48 * 1024 * 1024, created_at: '2026-12-01T10:00:00Z', download_count: 12 },
      { name: 'demo-1.0.0.apk.sha256', size: 64, created_at: '2026-12-01T10:00:00Z' },
    ] },
];
export const ARTIFACTS = [
  { name: 'windows-x64-installer', size_in_bytes: 92 * 1024 * 1024, created_at: '2026-12-09T22:00:00Z', expired: false, workflow_run: { id: 7, head_sha: 'abc1234', head_branch: 'main' } },
];
