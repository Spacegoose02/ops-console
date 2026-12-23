// Stage 3: the Docket, a small work queue kept in /data/docket.json.
// Items are ordered by position in the array; "doing" and "todo" stay until
// you finish them, and finished items are forgotten after DOCKET_KEEP_DAYS.
import crypto from 'node:crypto';

const FILE = 'docket';
export const STATUSES = ['todo', 'doing', 'done'];
const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

export function createDocket(store, { keepDays = 30 } = {}) {
  let items = [];
  const loaded = store.read(FILE, { items: [] }).then((v) => {
    items = Array.isArray(v?.items) ? v.items : [];
  });
  let chain = Promise.resolve();
  // Serialize writes so two quick taps never interleave.
  const mutate = (fn) => {
    const next = chain.then(async () => {
      await loaded;
      const out = fn();
      const cutoff = Date.now() - keepDays * 86400_000;
      items = items.filter((i) => i.status !== 'done' || Date.parse(i.doneAt || i.updatedAt) > cutoff);
      await store.write(FILE, { items });
      return out;
    });
    chain = next.catch(() => {});
    return next;
  };

  function list() {
    return items.map((i) => ({ ...i }));
  }

  async function add(input = {}, source = { type: 'manual' }) {
    const title = str(input.title, 300);
    if (!title) throw Object.assign(new Error('title required'), { status: 400 });
    return mutate(() => {
      const now = new Date().toISOString();
      const item = {
        id: `d_${crypto.randomBytes(6).toString('hex')}`,
        title,
        notes: str(input.notes, 8000),
        project: str(input.project, 120),
        status: STATUSES.includes(input.status) ? input.status : 'todo',
        createdAt: now,
        updatedAt: now,
        source,
      };
      if (item.status === 'done') item.doneAt = now;
      // New work goes to the bottom of the queue unless asked otherwise.
      if (input.top) items.unshift(item);
      else items.push(item);
      return { ...item };
    });
  }

  async function update(id, patch = {}) {
    return mutate(() => {
      const idx = items.findIndex((i) => i.id === id);
      if (idx === -1) throw Object.assign(new Error('no such item'), { status: 404 });
      const item = items[idx];
      if ('title' in patch) {
        const t = str(patch.title, 300);
        if (!t) throw Object.assign(new Error('title required'), { status: 400 });
        item.title = t;
      }
      if ('notes' in patch) item.notes = str(patch.notes, 8000);
      if ('project' in patch) item.project = str(patch.project, 120);
      if ('status' in patch) {
        if (!STATUSES.includes(patch.status)) throw Object.assign(new Error('bad status'), { status: 400 });
        item.status = patch.status;
        if (patch.status === 'done') item.doneAt = new Date().toISOString();
        else delete item.doneAt;
      }
      item.updatedAt = new Date().toISOString();
      if (patch.move) {
        // Up and down step past items in other sections, which you don't see
        // between the two rows on screen.
        let to = idx;
        if (patch.move === 'top') to = 0;
        else if (patch.move === 'up') to = items.findLastIndex((x, i) => i < idx && x.status === item.status);
        else if (patch.move === 'down') to = items.findIndex((x, i) => i > idx && x.status === item.status);
        if (to !== -1 && to !== idx) {
          items.splice(idx, 1);
          items.splice(to, 0, item);
        }
      }
      return { ...item };
    });
  }

  async function remove(id) {
    return mutate(() => {
      const before = items.length;
      items = items.filter((i) => i.id !== id);
      if (items.length === before) throw Object.assign(new Error('no such item'), { status: 404 });
      return { ok: true };
    });
  }

  function summary() {
    const counts = { todo: 0, doing: 0, done: 0 };
    for (const i of items) counts[i.status] += 1;
    const next = items.find((i) => i.status === 'doing') || items.find((i) => i.status === 'todo');
    return { counts, next: next ? { id: next.id, title: next.title, project: next.project, status: next.status } : null };
  }

  return { ready: loaded, list, add, update, remove, summary };
}
