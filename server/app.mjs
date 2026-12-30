// Ronch Trace server: sign-in, saving and sharing the station records.
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const kdf = promisify(scrypt);
const COOKIE = "trace_session", DAYS = 90;
export const LOGINS = ["production", "quality", "admin"];
const COLS = ["units", "boxes", "batches", "limits", "meta"];
const PAGE = 1500, MAX_DELTA = 6000;

class UserError extends Error {
  constructor(message, status = 400, code = "invalid") { super(message); this.status = status; this.code = code; }
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

export function wrap(pool) {
  const q = async (c, text, values = []) => (await c.query(text, values)).rows;
  return {
    q: (t, v) => q(pool, t, v),
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query("begin");
        // One writer at a time, so revs become visible in order and no PC can miss one.
        await c.query("select pg_advisory_xact_lock(4711)");
        const out = await fn((t, v) => q(c, t, v));
        await c.query("commit");
        return out;
      } catch (e) {
        await c.query("rollback").catch(() => {});
        throw e;
      } finally { c.release(); }
    },
  };
}

async function setPassword(q, name, password) {
  const salt = randomBytes(16).toString("hex");
  const hash = (await kdf(password, salt, 32)).toString("hex");
  await q(`insert into logins values ($1,$2,$3) on conflict (name) do update set salt=$2, hash=$3`, [name, salt, hash]);
}
async function checkPassword(q, name, password) {
  const [u] = await q(`select * from logins where name=$1`, [name]);
  const got = await kdf(String(password ?? ""), u?.salt ?? "none", 32);
  return !!u && timingSafeEqual(got, Buffer.from(u.hash, "hex"));
}
const goodPassword = (p) => {
  if (typeof p !== "string" || p.length < 8 || p.length > 200) throw new UserError("Each password needs at least 8 characters.", 400, "weak-password");
};
async function openSession(q, name, secure) {
  const token = randomBytes(32).toString("base64url");
  await q(`delete from sessions where expires_at < now()`);
  await q(`insert into sessions values ($1,$2, now() + make_interval(days => $3))`, [sha(token), name, DAYS]);
  return { "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DAYS * 86400}${secure ? "; Secure" : ""}` };
}

const row = (r) => ({ c: r.col, i: r.id, r: Number(r.rev), ...(r.deleted ? { x: 1 } : { d: r.data }) });

/* What a PC needs to be up to date. since=0 is a first load: only drivers still
   on the line, in pages up to a fixed "head". After that, only the changes. */
async function sync(q, since, after, head) {
  if (!since) {
    head ||= Number((await q(`select coalesce(max(rev),0) r from docs`))[0].r);
    const rows = await q(`select * from docs where rev > $1 and rev <= $2 and not deleted and (
        (col='units' and (data->>'open')='true') or col in ('limits','meta')
        or (col='boxes' and id in (select id from docs where col='boxes' and not deleted order by data->>'createdAt' desc limit 300))
        or (col='batches' and id in (select id from docs where col='batches' and not deleted order by data->>'at' desc limit 200)))
      order by rev limit ${PAGE}`, [after || 0, head]);
    const more = rows.length === PAGE;
    return { full: true, head, docs: rows.map(row), more, after: more ? Number(rows.at(-1).rev) : 0, rev: more ? 0 : head };
  }
  const [{ n, r }] = await q(`select count(*) n, coalesce(max(rev),0) r from docs where rev > $1`, [since]);
  if (Number(n) > MAX_DELTA) return { reset: true };
  const rows = Number(n) ? await q(`select * from docs where rev > $1 order by rev limit ${PAGE}`, [since]) : [];
  const more = rows.length === PAGE;
  return { docs: rows.map(row), more, rev: rows.length ? Number(rows.at(-1).rev) : Math.max(since, Number(r)) };
}

async function write(db, user, batches) {
  if (!Array.isArray(batches) || !batches.length || batches.length > 200) throw new UserError("Nothing to save.");
  const conflicts = [];
  await db.tx(async (q) => {
    await q(`delete from applied where at < now() - interval '14 days'`);
    for (const b of batches) {
      if (typeof b?.id !== "string" || !Array.isArray(b.ops)) throw new UserError("That save is not readable.");
      if (!(await q(`insert into applied (id) values ($1) on conflict do nothing returning id`, [b.id])).length) continue;
      for (const o of b.ops) {
        if (!COLS.includes(o.c) || typeof o.i !== "string" || !o.i || o.i.length > 200) throw new UserError("That save is not readable.");
        if (user === "quality" && o.c !== "limits") throw new UserError("The quality login can only change test limits.", 403, "permission-denied");
        if (o.c === "meta" && o.i !== "settings") throw new UserError("That record cannot be changed here.", 403, "permission-denied");
        if (o.del) {
          if (user !== "admin" && ["units", "boxes", "batches"].includes(o.c)) throw new UserError("Only the admin login can delete records.", 403, "permission-denied");
          await q(`update docs set data=null, deleted=true, rev=nextval('rev_seq') where col=$1 and id=$2 and not deleted`, [o.c, o.i]);
          continue;
        }
        if (!o.set || typeof o.set !== "object" || Array.isArray(o.set)) throw new UserError("That save is not readable.");
        const [cur] = await q(`select data, deleted from docs where col=$1 and id=$2`, [o.c, o.i]);
        const live = cur && !cur.deleted;
        // An update to a record deleted meanwhile must not bring half of it back.
        if (!o.isNew && !live && o.c !== "meta") { conflicts.push({ c: o.c, i: o.i, gone: true }); continue; }
        // Two PCs created the same driver: the first one saved stays.
        if (o.isNew && live && o.c === "units" && cur.data.createdAt !== o.set.createdAt) { conflicts.push({ c: o.c, i: o.i }); continue; }
        // One enclosure can belong to one driver only.
        if (o.c === "units" && o.set.enclosure) {
          const [other] = await q(`select id from docs where col='units' and not deleted and data->>'enclosure'=$1 and id<>$2 limit 1`, [o.set.enclosure, o.i]);
          if (other) { conflicts.push({ c: o.c, i: o.i, enclosure: o.set.enclosure, other: other.id }); continue; }
        }
        const data = o.isNew ? o.set : { ...cur?.data, ...o.set };
        for (const k of o.unset || []) delete data[k];
        await q(`insert into docs (col,id,data,rev) values ($1,$2,$3,nextval('rev_seq'))
          on conflict (col,id) do update set data=$3, deleted=false, rev=excluded.rev`, [o.c, o.i, JSON.stringify(data)]);
      }
    }
  });
  // Send the current copy of anything refused, so the PC corrects itself.
  for (const c of conflicts) {
    const [r] = await db.q(`select * from docs where col=$1 and id=$2`, [c.c, c.i]);
    if (r) c.doc = row(r);
  }
  return conflicts;
}

async function route(req, db, env) {
  const url = new URL(req.url), path = url.pathname.replace(/^\/api\//, ""), post = req.method === "POST";
  const secure = url.protocol === "https:", q = db.q;
  if (post && !(req.headers.get("content-type") || "").startsWith("application/json")) throw new UserError("Not allowed.", 415);
  const d = post ? await req.json().catch(() => { throw new UserError("That request is not readable."); }) : {};
  const token = req.headers.get("cookie")?.split(/;\s*/).find((x) => x.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  const [s] = token ? await q(`select name from sessions where token_hash=$1 and expires_at > now()`, [sha(token)]) : [];
  const user = s?.name;

  if (path === "session" && !post) {
    if (user) await q(`update sessions set expires_at = now() + make_interval(days => $2) where token_hash=$1`, [sha(token), DAYS]);
    return json({ user: user ?? null, setup: !user && !(await q(`select 1 from logins limit 1`)).length });
  }
  const guard = async () => {
    await q(`delete from login_fails where at < now() - interval '15 minutes'`);
    const [{ n }] = await q(`select count(*) n from login_fails where ip=$1`, [env.ip || "-"]);
    if (Number(n) >= 20) throw new UserError("Too many wrong attempts. Wait 15 minutes.", 429, "too-many-requests");
  };
  const failed = () => q(`insert into login_fails (ip) values ($1)`, [env.ip || "-"]);

  if (path === "setup" && post) {
    if (!env.setupCode) throw new UserError("SETUP_CODE is not set in Netlify.", 400);
    await guard();
    if (!timingSafeEqual(Buffer.from(sha(String(d.code ?? "").trim())), Buffer.from(sha(env.setupCode)))) {
      await failed();
      throw new UserError("That setup code is not right.", 403);
    }
    LOGINS.forEach((n) => goodPassword(d.passwords?.[n]));
    await db.tx(async (t) => {
      if ((await t(`select 1 from logins limit 1`)).length) throw new UserError("Setup is already done. Sign in instead.");
      for (const n of LOGINS) await setPassword(t, n, d.passwords[n]);
    });
    return json({ user: "admin" }, 200, await openSession(q, "admin", secure));
  }
  if (path === "login" && post) {
    await guard();
    if (!(await checkPassword(q, String(d.name ?? ""), d.password))) {
      await failed();
      throw new UserError("The password is wrong.", 401, "wrong-password");
    }
    return json({ user: d.name }, 200, await openSession(q, d.name, secure));
  }
  if (!user) throw new UserError("Sign in first.", 401, "signed-out");

  if (path === "logout" && post) {
    await q(`delete from sessions where token_hash=$1`, [sha(token)]);
    return json({}, 200, { "set-cookie": `${COOKIE}=; Path=/; HttpOnly; Max-Age=0` });
  }
  if (path === "password" && post) {
    await guard();
    // Admin may set any login's password (a forgotten one); others only their own.
    const name = d.name ?? user;
    if (name !== user && user !== "admin") throw new UserError("Only admin can change another login.", 403);
    if (!LOGINS.includes(name)) throw new UserError("Unknown login.");
    if (!(await checkPassword(q, user, d.old))) { await failed(); throw new UserError("The current password is wrong.", 403, "wrong-password"); }
    goodPassword(d.password);
    await setPassword(q, name, d.password);
    return json({});
  }
  const num = (v) => { const n = Number(v || 0); if (!Number.isSafeInteger(n) || n < 0) throw new UserError("Bad number."); return n; };
  if (path === "sync" && !post) {
    const p = url.searchParams;
    return json(await sync(q, num(p.get("since")), num(p.get("after")), num(p.get("head"))));
  }
  if (path === "write" && post) {
    const conflicts = await write(db, user, d.batches), since = num(d.since);
    return json({ conflicts, sync: since ? await sync(q, since) : null });
  }
  if (path === "find" && !post) {
    const code = url.searchParams.get("code") || "";
    const [r] = await q(`select * from docs where col='units' and not deleted and (id=$1 or data->>'enclosure'=$1) limit 1`, [code]);
    return json({ unit: r ? r.data : null });
  }
  if (path === "units" && !post) {
    const p = url.searchParams;
    const rows = await q(`select data, id from docs where col='units' and not deleted
      and data->>'createdAt' >= $1 and data->>'createdAt' <= $2 and (data->>'createdAt', id) > ($3, $4)
      order by data->>'createdAt', id limit ${PAGE}`, [p.get("from") || "", p.get("to") || "9999", p.get("at") || "", p.get("id") || ""]);
    const last = rows.length === PAGE ? rows.at(-1) : null;
    return json({ units: rows.map((r) => r.data), next: last && { at: last.data.createdAt, id: last.id } });
  }
  if (path === "serials" && post) {
    if (user === "quality") throw new UserError("The quality login cannot create QR codes.", 403, "permission-denied");
    const part = String(d.part ?? ""), qty = num(d.qty);
    if (!/^[A-Z0-9]{9}[A-E]?$/.test(part) || qty < 1 || qty > 20000) throw new UserError("Check the part code and quantity.");
    return json(await db.tx(async (t) => {
      const [r] = await t(`select data from docs where col='meta' and id='serials'`);
      const last = r?.data?.last || {}, from = (last[part] || 0) + 1, to = from + qty - 1;
      if (to > 999999) throw new UserError("This part code has reached serial 999999.");
      last[part] = to;
      await t(`insert into docs (col,id,data,rev) values ('meta','serials',$1,nextval('rev_seq'))
        on conflict (col,id) do update set data=$1, rev=excluded.rev`, [JSON.stringify({ last })]);
      return { from, to };
    }));
  }
  throw new UserError("Not found.", 404);
}

export async function handle(req, db, env) {
  try { return await route(req, db, env); }
  catch (e) {
    if (e instanceof UserError) return json({ error: e.message, code: e.code }, e.status);
    console.error(e);
    return json({ error: "The shared database did not answer. Try again.", code: "server" }, 500);
  }
}
