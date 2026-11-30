// Local MurphyLand HTTP dev server (serves stripped web/*.ts on the fly + JSON API).
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEngine, problem, transpileTs, type EngineOptions } from './engine/service.ts';

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json', '.mp4': 'video/mp4'
};

const json = (res: ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { 'Content-Type': mime['.json'] }).end(JSON.stringify(body));

async function requestBody(req: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 4 * 1024 * 1024) { req.resume(); throw problem('JSON body exceeds 4 MiB', 413); }
    chunks.push(Buffer.from(chunk));
  }
  if (!length) return {};
  let data: unknown;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw problem('Malformed JSON body'); }
  if (!data || Array.isArray(data) || typeof data !== 'object') throw problem('Expected a JSON object');
  return data as Record<string, any>;
}

async function resolveSafeFile(root: string, suffix: string): Promise<string | null> {
  try {
    const file = await realpath(join(root, suffix));
    const within = relative(root, file);
    if (!within || isAbsolute(within) || within === '..' || within.startsWith('..' + sep) || !(await stat(file)).isFile()) return null;
    return file;
  } catch (error: any) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

async function staticFile(webRoot: string, path: string, res: ServerResponse, headOnly: boolean) {
  if (path === '/v2' || path === '/v2/') {
    res.writeHead(302, { Location: '/' }).end();
    return;
  }
  const suffix = path === '/' ? 'index.html' : path.slice(1);
  if (suffix.split('/').some(part => !part || part.startsWith('.'))) throw problem('Page not found', 404);
  const root = await realpath(webRoot);
  const direct = await resolveSafeFile(root, suffix);
  if (direct && !direct.endsWith('.ts')) {
    const data = headOnly ? undefined : await readFile(direct);
    res.writeHead(200, { 'Content-Type': mime[extname(direct).toLowerCase()] ?? 'application/octet-stream' }).end(data);
    return;
  }
  if (suffix.endsWith('.js')) {
    const tsFile = await resolveSafeFile(root, suffix.slice(0, -3) + '.ts');
    if (tsFile) {
      const data = headOnly ? undefined : transpileTs(await readFile(tsFile, 'utf8'));
      res.writeHead(200, { 'Content-Type': mime['.js'] }).end(data);
      return;
    }
  }
  throw problem('Page not found', 404);
}

export function createServer(options: EngineOptions & { webDir?: string } = {}) {
  const engine = createEngine(options);
  const webRoot = resolve(options.webDir ?? join(import.meta.dirname, 'web'));
  const post = new Map<string, (body: any) => Promise<any>>([
    ['/api/follow', engine.follow], ['/api/unfollow', engine.unfollow], ['/api/vote', engine.vote],
    ['/api/import-twitter', engine.importTwitter], ['/api/taste', engine.taste],
    ['/api/settings', engine.settings], ['/api/refresh', engine.refresh]
  ]);
  return httpServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
      let path: string;
      try { path = decodeURIComponent((req.url ?? '/').split('?', 1)[0]); } catch { throw problem('Malformed URL encoding'); }
      if (!path.startsWith('/') || /[\x00-\x1f\\]/.test(path) || path.split('/').some(s => s === '..' || s === '.')) throw problem('Invalid request path');
      if (!path.startsWith('/api/')) {
        if (!['GET', 'HEAD'].includes(req.method ?? '')) throw problem('Method not allowed', 405);
        await staticFile(webRoot, path, res, req.method === 'HEAD');
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      if (path === '/api/editions') {
        if (req.method === 'GET') { json(res, 200, engine.editions()); return; }
        if (req.method === 'POST') {
          const { ok, date, count, savedAt } = engine.saveEdition(await requestBody(req));
          json(res, 200, { ok, date, count, savedAt });
          return;
        }
        throw problem('Method not allowed', 405);
      }
      if (path.startsWith('/api/editions/')) {
        if (req.method !== 'GET') throw problem('Use GET for this endpoint', 405);
        json(res, 200, engine.edition(path.slice('/api/editions/'.length)));
        return;
      }
      if (post.has(path)) {
        if (req.method !== 'POST') throw problem('Use POST for this endpoint', 405);
        json(res, 200, await post.get(path)!(await requestBody(req)));
      } else if (['/api/feed', '/api/lucky', '/api/graph', '/api/state', '/api/export/rss.xml', '/api/export/ourspace.xml'].includes(path)) {
        if (req.method !== 'GET') throw problem('Use GET for this endpoint', 405);
        if (path === '/api/export/rss.xml' || path === '/api/export/ourspace.xml') {
          res.writeHead(200, { 'Content-Type': mime['.xml'] }).end(engine.xml());
        } else if (path === '/api/state') {
          json(res, 200, engine.state());
        } else if (path === '/api/lucky') {
          json(res, 200, engine.lucky());
        } else {
          json(res, 200, path === '/api/graph' ? engine.graph() : engine.feed(new URL(req.url ?? '/', 'http://localhost').searchParams));
        }
      } else throw problem('Unknown API endpoint', 404);
    } catch (error: any) {
      const status = error?.status ?? 500;
      if (status === 500) console.error(error);
      if (!res.headersSent) json(res, status, { ok: false, error: status === 500 ? 'Internal server error' : error.message });
      else res.end();
    }
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const host = process.env.HOST || '127.0.0.1';
  const server = createServer();
  server.listen(Number(process.env.PORT || 4321), host, () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 4321;
    console.log('Murphy land is listening at http://' + host + ':' + port + '/');
  });
}
