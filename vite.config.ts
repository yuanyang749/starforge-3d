import fs from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

function loadLocalEnv(): void {
  const envPath = '.env.local';
  if (!fs.existsSync(envPath)) return;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore local env read errors in dev proxy
  }
}

const VALID_API_ROUTES = new Set(['events', 'presence', 'leaderboard', 'stats']);

function localVercelApiPlugin(): Plugin {
  return {
    name: 'local-vercel-api',
    configureServer(server) {
      loadLocalEnv();
      server.middlewares.use(async (req, res, next) => {
        const reqUrl = req.url ?? '';
        const match = reqUrl.match(/^\/api\/([a-z]+)(\?.*)?$/);
        if (!match || !VALID_API_ROUTES.has(match[1])) {
          next();
          return;
        }
        try {
          const method = (req.method || 'GET').toUpperCase();
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const bodyBuf = Buffer.concat(chunks);
          const origin = `http://${req.headers.host || 'localhost:5179'}`;
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === 'string') headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(', '));
          }
          const webReq = new Request(`${origin}${reqUrl}`, {
            method,
            headers,
            body: method === 'GET' || method === 'HEAD' ? undefined : bodyBuf,
          });
          const mod = await server.ssrLoadModule(`/api/${match[1]}.ts`);
          const handler = mod[method] as ((r: Request) => Promise<Response>) | undefined;
          if (typeof handler !== 'function') {
            res.statusCode = 405;
            res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
            return;
          }
          const webRes = await handler(webReq);
          res.statusCode = webRes.status;
          webRes.headers.forEach((value, key) => {
            res.setHeader(key, value);
          });
          const buf = Buffer.from(await webRes.arrayBuffer());
          res.end(buf);
        } catch (err) {
          console.error('[vite local-vercel-api] Error:', err);
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: 'Local API execution error' }));
        }
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [localVercelApiPlugin()],
  server: {
    port: 5179,
    host: true,
  },
  build: {
    target: 'esnext',
  },
});
