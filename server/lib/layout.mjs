// Tile home layout: the order you arranged each tile section in, kept in
// /data/layout.json so the phone and the desktop show the same home screen.
const FILE = 'layout';
const ID = /^[\w.:-]{1,60}$/;

export function createLayout(store) {
  let layout = { sections: {} };
  const loaded = store.read(FILE, null).then((v) => {
    if (v && typeof v.sections === 'object' && v.sections) layout = { sections: v.sections };
  });
  let chain = Promise.resolve();
  const mutate = (fn) => {
    const next = chain.then(async () => {
      await loaded;
      fn();
      layout.updatedAt = new Date().toISOString();
      await store.write(FILE, layout);
      return get();
    });
    chain = next.catch(() => {});
    return next;
  };
  const get = () => ({ sections: { ...layout.sections }, updatedAt: layout.updatedAt || null });

  async function set(section, order) {
    if (!ID.test(String(section))) throw Object.assign(new Error('bad section'), { status: 400 });
    if (!Array.isArray(order) || order.length > 200 || !order.every((x) => typeof x === 'string' && ID.test(x))) {
      throw Object.assign(new Error('order must be a list of tile ids'), { status: 400 });
    }
    return mutate(() => { layout.sections[section] = [...new Set(order)]; });
  }
  async function reset(section) {
    return mutate(() => {
      if (section) delete layout.sections[section];
      else layout.sections = {};
    });
  }
  return { ready: loaded, get: async () => { await loaded; return get(); }, set, reset };
}
