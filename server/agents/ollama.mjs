// Local LLMs served by Ollama. Reports installed models and what is loaded.
export function ollama(def, fetchImpl = globalThis.fetch) {
  const url = (def.url || 'http://localhost:11434').replace(/\/$/, '');
  return {
    async status() {
      const get = async (p) => {
        const res = await fetchImpl(`${url}${p}`, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      };
      try {
        const [tags, ps] = await Promise.all([get('/api/tags'), get('/api/ps').catch(() => ({ models: [] }))]);
        const loaded = ps.models || [];
        return {
          state: loaded.length ? 'active' : 'idle',
          summary: `${tags.models?.length || 0} models installed, ${loaded.length} loaded`,
          details: loaded.length ? [{ label: 'Loaded', value: loaded.map((m) => m.name).join(', ') }] : [],
        };
      } catch (err) {
        return { state: 'offline', summary: `Unreachable at ${url} (${err.message})` };
      }
    },
  };
}
