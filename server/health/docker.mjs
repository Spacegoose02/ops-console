// Minimal read-only Docker Engine API client. Only ever sends GET requests.
//
// DOCKER_HOST can be:
//   unix:///var/run/docker.sock   the socket, mounted read-only
//   tcp://docker-socket-proxy:2375 a socket proxy that allows only GETs on
//                                  /containers (recommended, see README)
//
// Mounting the socket ":ro" does NOT make the API read-only: anything that
// can open the socket can start containers. This client never does, but the
// proxy is what actually enforces it.
import http from 'node:http';

export function parseDockerHost(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (s.startsWith('unix://')) return { socketPath: s.slice('unix://'.length) };
  if (s.startsWith('/')) return { socketPath: s };
  const m = s.match(/^(?:tcp|http):\/\/([^/:]+)(?::(\d+))?\/?$/);
  if (m) return { host: m[1], port: Number(m[2] || 2375) };
  throw new Error(`Unsupported DOCKER_HOST "${s}" (use unix:///var/run/docker.sock or tcp://host:2375)`);
}

export function createDockerClient(dockerHost, { timeoutMs = 5000 } = {}) {
  const target = parseDockerHost(dockerHost);
  function get(path) {
    return new Promise((resolve, reject) => {
      const req = http.request({ ...target, path, method: 'GET', headers: { Host: 'docker', Accept: 'application/json' }, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) {
            const hint = res.statusCode === 403 ? ' (the socket proxy needs CONTAINERS=1)' : '';
            return reject(new Error(`Docker API ${path.split('?')[0]}: HTTP ${res.statusCode}${hint}`));
          }
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new Error(`Docker API ${path}: bad JSON`));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('Docker API timed out')));
      req.on('error', (err) => {
        if (err.code === 'EACCES') err.message = `No permission on ${target.socketPath}: see README (Container health)`;
        if (err.code === 'ENOENT') err.message = `Socket not found: ${target.socketPath}`;
        reject(err);
      });
      req.end();
    });
  }

  return {
    target,
    async containers({ concurrency = 6 } = {}) {
      const list = await get('/containers/json?all=1');
      const out = new Array(list.length);
      let i = 0;
      async function worker() {
        while (i < list.length) {
          const idx = i++;
          const c = list[idx];
          let inspect = null;
          try {
            inspect = await get(`/containers/${encodeURIComponent(c.Id)}/json`);
          } catch {
            /* removed between calls, or the proxy blocks inspect: use the list data */
          }
          out[idx] = normalizeContainer(c, inspect);
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
      return out;
    },
  };
}

const zeroTime = (t) => !t || String(t).startsWith('0001-');

export function normalizeContainer(c, inspect) {
  const st = inspect?.State || {};
  const name = (c.Names?.[0] || inspect?.Name || c.Id).replace(/^\//, '');
  return {
    id: String(c.Id).slice(0, 12),
    name,
    image: c.Image,
    state: st.Status || c.State, // running, exited, restarting, paused, created, dead
    status: c.Status, // "Up 3 days (healthy)"
    health: st.Health?.Status || (/\((healthy|unhealthy|health: starting)\)/.exec(c.Status || '')?.[1]?.replace('health: ', '') ?? null),
    startedAt: zeroTime(st.StartedAt) ? null : st.StartedAt,
    finishedAt: zeroTime(st.FinishedAt) ? null : st.FinishedAt,
    exitCode: st.ExitCode ?? null,
    oomKilled: Boolean(st.OOMKilled),
    restartCount: inspect?.RestartCount ?? null,
    restartPolicy: inspect?.HostConfig?.RestartPolicy?.Name || null,
  };
}
