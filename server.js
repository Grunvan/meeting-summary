import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHandler, sendJson } from './lib/handler.js';

const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};

export function createServer(options) {
  const api = createHandler(options);
  return http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/api/summarize') return api(req, res);
    const file = Object.hasOwn(files, pathname) ? files[pathname] : null;
    if (!file || !['GET', 'HEAD'].includes(req.method)) {
      return sendJson(res, 404, { error: 'Страница не найдена.' });
    }
    try {
      const content = await readFile(path.join(publicDir, file[0]));
      res.writeHead(200, {
        'content-type': file[1],
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch {
      sendJson(res, 500, { error: 'Не удалось открыть страницу.' });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  createServer().listen(port, host, () => console.log(`Meeting summary: http://${host}:${port}`));
}
