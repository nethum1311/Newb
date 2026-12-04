// 🌐 WEB SERVER  (entry point:  npm start)
//  - serves the 4 pages that live in web.html (home / pro / panel / request-bot panel), pre-compressed + cached
//  - mounts the WhatsApp engine (pair.js) on /code
//  - Render ready: binds 0.0.0.0:$PORT, /healthz, keep-alive ping for the free plan, graceful SIGTERM shutdown
import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { router as code, gracefulShutdown } from './pair.js';

EventEmitter.defaultMaxListeners = 500;
const __dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8000;

// ───────────── pages (web.html holds all 4 pages, split by <!--@@PAGE name@@--> markers) ─────────────
const pages = new Map();
{
    const raw = fs.readFileSync(path.join(__dir, 'web.html'), 'utf8');
    const parts = raw.split(/<!--@@PAGE (\w+)@@-->/);
    for (let i = 1; i < parts.length; i += 2) {
        const html = Buffer.from(parts[i + 1].trim(), 'utf8');
        pages.set(parts[i], {
            raw: html,
            gz: zlib.gzipSync(html, { level: 9 }),
            br: zlib.brotliCompressSync(html, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }),
            etag: `"${crypto.createHash('sha1').update(html).digest('hex').slice(0, 16)}"`
        });
    }
}
const sendPage = (name) => (req, res) => {
    const pg = pages.get(name);
    if (!pg) return res.status(404).send('Not found');
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60, must-revalidate', ETag: pg.etag, Vary: 'Accept-Encoding' });
    if (req.headers['if-none-match'] === pg.etag) return res.status(304).end();
    const ae = String(req.headers['accept-encoding'] || '');
    if (/\bbr\b/.test(ae)) { res.set('Content-Encoding', 'br'); return res.end(pg.br); }
    if (/\bgzip\b/.test(ae)) { res.set('Content-Encoding', 'gzip'); return res.end(pg.gz); }
    return res.end(pg.raw);
};

// ───────────── app ─────────────
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// health check first: no body parsing, no DB (Render pings this)
app.get(['/healthz', '/health'], (req, res) => res.type('text/plain').set('Cache-Control', 'no-store').send('ok'));
app.get('/favicon.ico', (req, res) => res.status(204).end());

app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' });
    next();
});
app.use(express.json({ limit: '12mb' }));                    // slip upload is base64
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

app.use('/code', code);

app.get(['/', '/pair'], sendPage('main'));
app.get(['/pro', '/pro-pair'], sendPage('pro'));
app.get(['/panel', '/dashboard'], sendPage('panel'));
app.get(['/req', '/request'], sendPage('reqpanel'));

app.use((req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {                           // eslint-disable-line no-unused-vars
    if (err?.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'File is too large' });
    console.error('[http]', err?.message);
    if (!res.headersSent) res.status(err?.status || 500).json({ ok: false, error: 'Server error' });
});

const server = app.listen(PORT, '0.0.0.0', () => console.log(`🌐 SHAGGY XMD web server on :${PORT}`));
server.keepAliveTimeout = 120000;                            // longer than the Render proxy keep-alive (avoids random 502)
server.headersTimeout = 125000;

// ───────────── Render free plan: stay awake (it sleeps after 15 min without inbound traffic) ─────────────
const SELF = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL;
if (SELF && process.env.KEEP_ALIVE !== 'false') {
    const ping = () => {
        try {
            const u = new URL('/healthz', SELF);
            (u.protocol === 'https:' ? https : http).get(u, { timeout: 15000 }, (r) => r.resume()).on('error', () => {});
        } catch { /* ignore */ }
    };
    setInterval(ping, 8 * 60 * 1000).unref();
}

// ───────────── graceful shutdown (Render sends SIGTERM on every deploy / restart) ─────────────
let closing = false;
async function shutdown(sig) {
    if (closing) return;
    closing = true;
    console.log(`${sig} received - flushing sessions...`);
    setTimeout(() => process.exit(0), 9000).unref();         // never hang
    server.close();
    try { await gracefulShutdown(); } catch { /* ignore */ }
    process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default app;
