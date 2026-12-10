// Runs each collector on its own interval, keeps the latest result in memory
// and mirrors it to data/state-<id>.json so a restart shows the last known
// state immediately instead of an empty dashboard.
export class Scheduler {
  constructor(store, { log = console } = {}) {
    this.store = store;
    this.log = log;
    this.collectors = new Map();
    this.state = {}; // id -> {data, updatedAt, error, running, lastAttempt}
    this.timers = [];
    this.listeners = [];
  }

  // fn(id, state) runs after every collector run, successful or not.
  onUpdate(fn) {
    this.listeners.push(fn);
  }

  register(collector) {
    this.collectors.set(collector.id, collector);
    this.state[collector.id] = { data: null, updatedAt: null, error: null, running: false };
  }

  async restore() {
    for (const id of this.collectors.keys()) {
      const saved = await this.store.read(`state-${id}`);
      if (saved) this.state[id] = { ...this.state[id], ...saved, running: false, restored: true };
    }
  }

  async run(id) {
    const c = this.collectors.get(id);
    const s = this.state[id];
    if (!c || s.running) return s;
    s.running = true;
    s.lastAttempt = new Date().toISOString();
    try {
      s.data = await c.run();
      s.updatedAt = new Date().toISOString();
      s.error = null;
      s.restored = false;
      await this.store.write(`state-${id}`, { data: s.data, updatedAt: s.updatedAt });
    } catch (err) {
      s.error = err.message;
      this.log.error?.(`[${id}] ${err.message}`);
    } finally {
      s.running = false;
    }
    for (const fn of this.listeners) {
      try {
        await fn(id, s);
      } catch (err) {
        this.log.error?.(`[${id}] listener: ${err.message}`);
      }
    }
    return s;
  }

  start() {
    for (const [id, c] of this.collectors) {
      this.run(id);
      const t = setInterval(() => this.run(id), c.intervalSeconds * 1000);
      t.unref();
      this.timers.push(t);
    }
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
  }

  snapshot() {
    return Object.fromEntries(
      Object.entries(this.state).map(([id, s]) => [
        id,
        { data: this.collectors.get(id)?.summarize ? this.collectors.get(id).summarize(s.data) : s.data, updatedAt: s.updatedAt, error: s.error, running: s.running, restored: Boolean(s.restored) },
      ]),
    );
  }
}
