// Local copy of the site for trying things out: node tests/serve.mjs
// Needs an EMPTY test Postgres in DATABASE_URL; its tables are recreated on each start.
import http from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import pg from "pg";
import { handle, wrap } from "../server/app.mjs";

const url = process.env.DATABASE_URL;
if (!/localhost|127\.0\.0\.1/.test(url || "")) throw new Error("DATABASE_URL must be a local test database");
export const pool = new pg.Pool({ connectionString: url });
await pool.query("drop schema public cascade; create schema public");
const dir = new URL("../netlify/database/migrations/", import.meta.url);
for (const f of (await readdir(dir)).sort()) await pool.query(await readFile(new URL(f, dir), "utf8"));
export const db = wrap(pool);
const env = { setupCode: "test-code", ip: "127.0.0.1" };
const root = new URL("../public", import.meta.url).pathname;
const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".png": "image/png" };
export const stats = { api: {}, down: false };
export const server = http.createServer(async (rq, rs) => {
  const u = new URL(rq.url, "http://" + rq.headers.host);
  if (stats.down) { rs.writeHead(503); return rs.end("paused"); }
  if (u.pathname.startsWith("/api/")) {
    const k = u.pathname.slice(5); stats.api[k] = (stats.api[k] || 0) + 1;
    const chunks = []; for await (const c of rq) chunks.push(c);
    const r = await handle(new Request(u, { method: rq.method, headers: rq.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), db, env);
    rs.writeHead(r.status, Object.fromEntries(r.headers)); return rs.end(await r.text());
  }
  try {
    const f = join(root, normalize(u.pathname === "/" ? "/index.html" : u.pathname));
    const b = await readFile(f); rs.writeHead(200, { "content-type": types[extname(f)] || "text/plain" }); rs.end(b);
  } catch { rs.writeHead(404); rs.end(); }
});
await new Promise((ok) => server.listen(Number(process.env.PORT ?? 8130), ok));
if (process.argv[1]?.endsWith("serve.mjs")) console.log("http://localhost:" + server.address().port + "  setup code: test-code");
