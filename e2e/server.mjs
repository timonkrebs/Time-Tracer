// Serves the production build the way the host does (see public/_redirects): what
// exists as it is, and the page of the app for every other address.
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, relative, sep } from 'node:path';

const [root, port] = process.argv.slice(2);
const TYPES = {
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};
const files = new Map(
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((file) => [`/${relative(root, file).split(sep).join('/')}`, readFileSync(file)]),
);

createServer(({ url }, response) => {
  const { pathname } = new URL(url, 'http://localhost');
  const name = files.has(pathname) ? pathname : '/index.html';
  response.writeHead(200, {
    'cache-control': 'public, max-age=0, must-revalidate',
    'content-type': TYPES[extname(name)] ?? 'application/octet-stream',
  });
  response.end(files.get(name));
}).listen(Number(port));
