import http from 'node:http';
import { pathToFileURL } from 'node:url';
const escape = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
export function page(name = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hello Testbed</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f6fa;color:#17212b;font:18px/1.6 system-ui,sans-serif}main{max-width:650px;margin:72px auto;padding:32px;background:white;border:1px solid #d3dae3;border-radius:12px}h1{margin:0 0 12px;font-size:32px}label{display:block;margin-top:24px;font-weight:600}input{display:block;width:100%;padding:12px;margin:8px 0 16px;border:1px solid #637183;border-radius:4px;font:inherit}button{background:#2346a0;color:white;border:0;border-radius:4px;padding:12px 20px;font:inherit;cursor:pointer}:focus-visible{outline:3px solid #995500;outline-offset:3px}.result{margin-top:24px;padding:16px;background:#e8f4ec;color:#173d27;border-radius:4px}@media(max-width:700px){main{margin:24px 16px;padding:24px}}
</style></head><body><main><h1>Hello Testbed</h1><p>A small place to check that everything works.</p><form action="/greet" method="post"><label for="name">Your name</label><input id="name" name="name" autocomplete="given-name" required maxlength="100"><button type="submit">Say hello</button></form>${name ? `<p class="result" role="status">Hello, ${escape(name)}!</p>` : ''}</main></body></html>`;
}
export function createServer() {
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/healthz') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ok":true}'); return; }
    if (request.method === 'GET' && url.pathname === '/') { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(page()); return; }
    if (request.method === 'POST' && url.pathname === '/greet') {
      let body = '';
      try {
        for await (const chunk of request) {
          body += chunk;
          if (body.length > 8192) { response.writeHead(413); response.end('Request too large'); return; }
        }
        const name = new URLSearchParams(body).get('name')?.trim().slice(0, 100);
        response.writeHead(name ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
        response.end(page(name || ''));
      } catch { if (!response.headersSent) response.writeHead(400); response.end('Invalid request'); }
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' }); response.end('Not found');
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 21080);
  if (!Number.isInteger(port) || port < 21000 || port > 21999) throw new Error('PORT must be in 21000–21999 on the shared testbed');
  const server = createServer();
  server.listen(port, '127.0.0.1', () => console.log(`Hello Testbed listening on http://127.0.0.1:${port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}
