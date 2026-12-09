// Bounded, read-only file access for transcripts. Session logs can grow to
// gigabytes, so we only ever read the last `maxBytes` of a file, and we cache
// the parse by (mtime, size) so unchanged files cost nothing.
import fs from 'node:fs/promises';

export async function readTail(file, maxBytes) {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      // Drop the partial first line.
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    return { text, truncated: start > 0, size };
  } finally {
    await fh.close();
  }
}

const cache = new Map(); // file -> {mtime, size, value}

export async function cachedParse(file, stat, parse) {
  const hit = cache.get(file);
  if (hit && hit.mtime === stat.mtime && hit.size === stat.size) return hit.value;
  const value = await parse();
  cache.set(file, { mtime: stat.mtime, size: stat.size, value });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
}

// Strips things that look like credentials before transcript text leaves the
// server. Not a guarantee, just a guard against the obvious ones.
const SECRET_PATTERNS = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[redacted]'],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[redacted]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[redacted]'],
  [/\bxox[abpors]-[A-Za-z0-9-]{10,}\b/g, '[redacted]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi, '$1[redacted]'],
  [/((?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*)["']?[^\s"']{6,}["']?/gi, '$1[redacted]'],
];

export function redact(text) {
  let out = String(text ?? '');
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}
