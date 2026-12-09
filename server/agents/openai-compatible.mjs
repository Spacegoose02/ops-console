// Any server with an OpenAI-style /v1/models endpoint: LM Studio, vLLM,
// llama.cpp server, LocalAI, and so on. Set "url" and optionally "apiKeyEnv"
// (the name of an env var holding the key) in agents.json.
export function openaiCompatible(def, fetchImpl = globalThis.fetch) {
  const url = (def.url || '').replace(/\/$/, '');
  return {
    async status() {
      if (!url) return { state: 'unconfigured', summary: 'Set "url" for this agent in agents.json' };
      const headers = {};
      const key = def.apiKeyEnv ? process.env[def.apiKeyEnv] : '';
      if (key) headers.Authorization = `Bearer ${key}`;
      try {
        const res = await fetchImpl(`${url}/v1/models`, { headers, signal: AbortSignal.timeout(4000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        const models = body.data || [];
        return {
          state: 'idle',
          summary: `${models.length} model${models.length === 1 ? '' : 's'} available`,
          details: [{ label: 'Models', value: models.slice(0, 5).map((m) => m.id).join(', ') }],
        };
      } catch (err) {
        return { state: 'offline', summary: `Unreachable at ${url} (${err.message})` };
      }
    },
  };
}
