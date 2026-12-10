// Builds per platform, from release assets and Actions artifacts. A platform
// shows when the repo has builds for it, or when its files say it targets it
// (then with no builds it reads "Not set up").

const SKIP = /\.(sha\d*|md5|sig|asc|blockmap|ya?ml|json|txt|sum|pem|minisig)$/i;
const RULES = [
  ['android', /\.(apk|aab)$/i, /(^|[-_. ])(android|apk|aab)([-_. ]|$)/i],
  ['windows', /\.(exe|msi|msix|msixbundle|appx|appxbundle)$/i, /(^|[-_. ])(windows|win|win32|win64|win-x64|msi|exe|nsis)([-_. ]|$)/i],
  ['ios', /\.ipa$/i, /(^|[-_. ])(ios|ipa|iphone)([-_. ]|$)/i],
  ['macos', /\.(dmg|pkg)$/i, /(^|[-_. ])(mac|macos|osx|darwin)([-_. ]|$)/i],
  ['linux', /\.(appimage|deb|rpm|flatpak|snap)$/i, /(^|[-_. ])(linux|appimage)([-_. ]|$)/i],
];
export const PLATFORM_LABEL = { android: 'Android', windows: 'Windows', ios: 'iOS', macos: 'macOS', linux: 'Linux' };

// Release asset name -> platform. Archives count when the name says which.
export function classifyAsset(name) {
  if (!name || SKIP.test(name)) return null;
  for (const [platform, ext] of RULES) if (ext.test(name)) return platform;
  if (/\.(zip|7z|tar\.gz|tgz|tar\.xz)$/i.test(name)) {
    for (const [platform, , word] of RULES) if (word.test(name.replace(/\.(zip|7z|tar\.gz|tgz|tar\.xz)$/i, ''))) return platform;
  }
  return null;
}

// Actions artifact name -> platform (artifacts are always zips, so the name
// is all there is).
export function classifyArtifact(name) {
  if (!name) return null;
  for (const [platform, , word] of RULES) if (word.test(name)) return platform;
  return null;
}

// releases: GitHub release objects; artifacts: Actions artifact objects.
// Returns the newest build per platform.
export function latestBuilds(releases = [], artifacts = []) {
  const best = new Map();
  const consider = (b) => {
    const cur = best.get(b.platform);
    if (!cur || Date.parse(b.date) > Date.parse(cur.date)) best.set(b.platform, b);
  };
  for (const r of releases) {
    if (r.draft) continue;
    for (const a of r.assets || []) {
      const platform = classifyAsset(a.name);
      if (!platform) continue;
      consider({
        platform,
        source: r.prerelease ? 'prerelease' : 'release',
        name: a.name,
        release: r.name || r.tag_name,
        ref: r.tag_name,
        bytes: a.size,
        date: a.updated_at || a.created_at || r.published_at,
        url: r.html_url,
        downloads: a.download_count,
      });
    }
  }
  for (const a of artifacts) {
    const platform = classifyArtifact(a.name);
    if (!platform) continue;
    consider({
      platform,
      source: 'artifact',
      name: a.name,
      ref: a.workflow_run?.head_sha || null,
      branch: a.workflow_run?.head_branch || null,
      bytes: a.size_in_bytes,
      date: a.created_at,
      expired: Boolean(a.expired),
      expiresAt: a.expires_at,
      url: a.workflow_run?.id && a.html_url ? a.html_url : null,
      runId: a.workflow_run?.id || null,
    });
  }
  return best;
}

// "repo=200,repo:android=150,*=500" (MB) -> limit lookup.
export function parseSizeLimits(v) {
  const map = new Map();
  for (const part of String(v || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.lastIndexOf('=');
    if (i === -1) continue;
    const mb = Number(part.slice(i + 1).replace(/mb$/i, ''));
    if (Number.isFinite(mb) && mb > 0) map.set(part.slice(0, i).trim().toLowerCase(), mb * 1024 * 1024);
  }
  return (repoName, fullName, platform) => {
    const keys = [`${fullName}:${platform}`, `${repoName}:${platform}`, fullName, repoName, `*:${platform}`, '*'].map((k) => k.toLowerCase());
    for (const k of keys) if (map.has(k)) return map.get(k);
    return null;
  };
}
