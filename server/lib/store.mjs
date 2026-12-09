// File-based storage: every write goes to a temp file and is renamed into
// place, so a crash never leaves a half-written JSON file behind.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export class Store {
  constructor(dir) {
    this.dir = dir;
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
  }

  file(name) {
    if (!/^[\w.-]+$/.test(name)) throw new Error(`bad store key: ${name}`);
    return path.join(this.dir, name.endsWith('.json') ? name : `${name}.json`);
  }

  async read(name, fallback = null) {
    try {
      return JSON.parse(await fs.readFile(this.file(name), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return fallback;
      if (err instanceof SyntaxError) return fallback;
      throw err;
    }
  }

  async write(name, value) {
    const target = this.file(name);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(value, null, 2));
    await fs.rename(tmp, target);
  }
}
