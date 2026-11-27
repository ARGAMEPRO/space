#!/usr/bin/env node
/* Сервер «Пространства»: раздаёт файлы и хранит холсты в SQLite.
   Запуск: node server/server.js  (порт 8787 по умолчанию) */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (e) { /* старый node */ }

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');
const PORT = Number(process.env.PORT || 8787);
const MAX_BODY = 60 * 1024 * 1024;

fs.mkdirSync(DATA_DIR, { recursive: true });

let db = null;
if (DatabaseSync) {
  db = new DatabaseSync(path.join(DATA_DIR, 'space.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY, doc TEXT NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, mime TEXT NOT NULL, blob BLOB NOT NULL, created INTEGER NOT NULL);
  `);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ico': 'image/x-icon',
};

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function cors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,PUT,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
  res.setHeader('access-control-max-age', '86400');
}

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(ROOT, path.normalize(rel));
  if (!file.startsWith(ROOT) || file.includes('server' + path.sep)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
}

async function handleApi(req, res, url) {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (!db) return json(res, 500, { error: 'sqlite недоступен: нужен Node 22.5+' });

  const parts = url.pathname.split('/').filter(Boolean); // api/boards/:id/media

  if (parts[0] === 'api' && parts[1] === 'boards') {
    const id = parts[2];

    if (req.method === 'POST' && !id) {
      const newId = crypto.randomBytes(6).toString('hex');
      const empty = JSON.stringify({ nodes: [], edges: [], cam: { x: 0, y: 0, z: 1 } });
      db.prepare('INSERT INTO boards (id, doc, updated) VALUES (?, ?, ?)')
        .run(newId, empty, Date.now());
      return json(res, 201, { id: newId });
    }

    if (req.method === 'GET' && id && parts.length === 3) {
      const row = db.prepare('SELECT doc, updated FROM boards WHERE id = ?').get(id);
      if (!row) return json(res, 404, { error: 'no board' });
      return json(res, 200, { id, doc: JSON.parse(row.doc), updated: row.updated });
    }

    if (req.method === 'PUT' && id && parts.length === 3) {
      const body = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { error: 'bad json' }); }
      if (!parsed || typeof parsed.doc !== 'object') return json(res, 400, { error: 'no doc' });
      const now = Date.now();
      const exists = db.prepare('SELECT 1 FROM boards WHERE id = ?').get(id);
      if (exists) {
        db.prepare('UPDATE boards SET doc = ?, updated = ? WHERE id = ?')
          .run(JSON.stringify(parsed.doc), now, id);
      } else {
        db.prepare('INSERT INTO boards (id, doc, updated) VALUES (?, ?, ?)')
          .run(id, JSON.stringify(parsed.doc), now);
      }
      return json(res, 200, { ok: true, updated: now });
    }

    if (req.method === 'POST' && id && parts[3] === 'media') {
      const body = await readBody(req);
      const mid = String(url.searchParams.get('mid') || crypto.randomBytes(8).toString('hex'));
      const mime = req.headers['content-type'] || 'application/octet-stream';
      db.prepare('INSERT OR REPLACE INTO media (id, mime, blob, created) VALUES (?, ?, ?, ?)')
        .run(mid, mime, body, Date.now());
      return json(res, 200, { id: mid });
    }
  }

  if (parts[0] === 'api' && parts[1] === 'media' && req.method === 'GET' && parts[2]) {
    const row = db.prepare('SELECT mime, blob FROM media WHERE id = ?').get(parts[2]);
    if (!row) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      'content-type': row.mime,
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=31536000, immutable',
    });
    res.end(Buffer.from(row.blob));
    return;
  }

  json(res, 404, { error: 'unknown route' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    serveStatic(req, res, url.pathname);
  } catch (err) {
    json(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`Пространство: http://localhost:${PORT}`);
  console.log(`Данные: ${path.join(DATA_DIR, 'space.db')}`);
});
