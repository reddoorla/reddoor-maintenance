import { describe, it, expect, afterEach, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createClient, type Client } from "@libsql/client";
import { runMigrations } from "../../src/db/migrate.js";
import { MIGRATIONS } from "../../src/db/migrations.js";

/**
 * Separate OS processes on one local `file:` database (#1674). Within one
 * process the marker insert is the only race (#1667, `migrate-concurrent`);
 * across processes SQLite refuses the second writer with `SQLITE_BUSY:
 * database is locked` at the DDL, before the marker is reached. Measured
 * before the fix: six processes with one migration pending, five threw, in
 * 3 of 3 rounds. The control, the same six on a fully migrated database,
 * all returned `[]`.
 *
 * Each child opens its own client, reports `ready`, and waits on stdin for
 * `go`, so all six start migrating together instead of one at a time as they
 * finish booting.
 */

const MIGRATE = resolve(import.meta.dirname, "../../src/db/migrate.ts");
const CHILD = `
import { createClient } from "@libsql/client";
import { runMigrations } from ${JSON.stringify(MIGRATE)};
const client = createClient({ url: process.env.MIGRATE_URL });
process.stdout.write("ready\\n");
process.stdin.once("data", async () => {
  try {
    const ran = await runMigrations(client);
    process.stdout.write(JSON.stringify({ ran }) + "\\n");
  } catch (err) {
    process.stdout.write(JSON.stringify({ error: String(err) }) + "\\n");
  } finally {
    client.close();
    process.stdin.destroy();
  }
});
`;

/** Takes the whole database on `hold`, and lets go 300 ms later. */
const HOLDER = `
import { createClient } from "@libsql/client";
const client = createClient({ url: process.env.MIGRATE_URL });
process.stdout.write("ready\\n");
process.stdin.once("data", async () => {
  await client.execute("BEGIN EXCLUSIVE");
  process.stdout.write("held\\n");
  setTimeout(async () => {
    await client.execute("ROLLBACK");
    client.close();
    process.stdin.destroy();
  }, 300);
});
`;

type Outcome = { ran: string[] } | { error: string };

const dirs: string[] = [];
const live: ChildProcess[] = [];
afterEach(() => {
  // A failed expectation or a timeout leaves children waiting on stdin.
  for (const c of live.splice(0)) if (c.exitCode === null) c.kill();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratchUrl(): string {
  const dir = mkdtempSync(join(tmpdir(), "migrate-processes-"));
  dirs.push(dir);
  return `file:${join(dir, "fleet.db")}`;
}

/** Same set-up as `migrate-concurrent.test.ts`: fully migrated, then the
 *  newest `ADD COLUMN` dropped and un-recorded, so it is pending for all. */
async function dbWithLastAddColumnPending(url: string) {
  const pending = [...MIGRATIONS].reverse().find((m) => /ADD COLUMN/i.test(m.sql));
  if (!pending) throw new Error("no ADD COLUMN migration to leave pending");
  const [, table, column] = /ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+(\w+)/i.exec(pending.sql) ?? [];
  if (!table || !column) throw new Error(`cannot parse ${pending.id}`);
  const setup = createClient({ url });
  await runMigrations(setup);
  await setup.execute(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  await setup.execute({ sql: "DELETE FROM _migrations WHERE id = ?", args: [pending.id] });
  setup.close();
  return { id: pending.id, table, column };
}

/** Spawn `n` children, release them together once all are ready, and collect
 *  each one's outcome. */
async function migrateInProcesses(url: string, n: number): Promise<Outcome[]> {
  const children = Array.from({ length: n }, () =>
    spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", CHILD], {
      env: { ...process.env, MIGRATE_URL: url },
      stdio: ["pipe", "pipe", "inherit"],
    }),
  );
  live.push(...children);
  const lines = children.map((c) => createInterface({ input: c.stdout })[Symbol.asyncIterator]());
  const next = async (i: number) => {
    const line = await lines[i]!.next();
    if (line.done) throw new Error(`child ${i} exited before reporting`);
    return line.value;
  };
  for (let i = 0; i < n; i++) expect(await next(i)).toBe("ready");
  for (const c of children) c.stdin.write("go\n");
  const outcomes = await Promise.all(children.map((_, i) => next(i)));
  await Promise.all(
    children.map((c) => new Promise((r) => (c.exitCode === null ? c.once("exit", r) : r(null)))),
  );
  return outcomes.map((o) => JSON.parse(o) as Outcome);
}

describe("runMigrations from several OS processes at once (#1674)", () => {
  it("six processes with a migration pending all succeed, and it is applied once", async () => {
    const url = scratchUrl();
    const pending = await dbWithLastAddColumnPending(url);

    const outcomes = await migrateInProcesses(url, 6);

    expect(outcomes.filter((o) => "error" in o)).toEqual([]);
    // Exactly one process recorded the marker, so exactly one reports it as run.
    const reported = outcomes.filter((o) => "ran" in o && o.ran.includes(pending.id));
    expect(reported).toHaveLength(1);

    const check = createClient({ url });
    try {
      const markers = await check.execute({
        sql: "SELECT COUNT(*) AS n FROM _migrations WHERE id = ?",
        args: [pending.id],
      });
      expect(Number(markers.rows[0]?.n)).toBe(1);
      const cols = await check.execute(`PRAGMA table_info(${pending.table})`);
      expect(cols.rows.filter((r) => String(r.name) === pending.column)).toHaveLength(1);
    } finally {
      check.close();
    }
  }, 60_000);

  // Prove the instrument: with nothing pending, nothing writes, so nothing can
  // be BUSY. If this fails, the harness is broken, not runMigrations.
  it("control: six processes on a fully migrated database all return []", async () => {
    const url = scratchUrl();
    const setup = createClient({ url });
    await runMigrations(setup);
    setup.close();

    expect(await migrateInProcesses(url, 6)).toEqual(
      Array.from({ length: 6 }, () => ({ ran: [] })),
    );
  }, 60_000);

  // Deterministic, unlike the race above: one client whose migration DDL fails
  // the way the script says, counted per attempt.
  function failingDdl(error: () => Error, times: number) {
    const real = createClient({ url: scratchUrl() });
    let calls = 0;
    const client = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "executeMultiple") {
          return async (sql: string) => {
            if (/\b_migrations\b/.test(sql)) return target.executeMultiple(sql);
            calls++;
            if (calls <= times) throw error();
            return target.executeMultiple(sql);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as Client;
    return { client, calls: () => calls, close: () => real.close() };
  }

  it("a migration that meets SQLITE_BUSY is retried and applied", async () => {
    const busy = () =>
      Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "SQLITE_BUSY" });
    const db = failingDdl(busy, 2);
    try {
      const ran = await runMigrations(db.client);
      expect(ran).toEqual(MIGRATIONS.map((m) => m.id));
      expect(db.calls()).toBe(MIGRATIONS.length + 2);
    } finally {
      db.close();
    }
  });

  it("any OTHER DDL error is not retried: it throws on the first attempt", async () => {
    const db = failingDdl(() => new Error('SQLITE_ERROR: near "TABEL": syntax error'), 1);
    try {
      await expect(runMigrations(db.client)).rejects.toThrow(/syntax error/);
      expect(db.calls()).toBe(1);
    } finally {
      db.close();
    }
  });

  it("a marker insert that meets SQLITE_BUSY is retried and recorded", async () => {
    const real = createClient({ url: scratchUrl() });
    let busyLeft = 1;
    const client = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "executeMultiple") {
          return async (sql: string) => {
            if (/INSERT\b.*\b_migrations\b/i.test(sql) && busyLeft-- > 0)
              throw Object.assign(new Error("SQLITE_BUSY: database is locked"), {
                code: "SQLITE_BUSY",
              });
            return target.executeMultiple(sql);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as Client;
    try {
      expect(await runMigrations(client)).toEqual(MIGRATIONS.map((m) => m.id));
      const markers = await real.execute("SELECT COUNT(*) AS n FROM _migrations");
      expect(Number(markers.rows[0]?.n)).toBe(MIGRATIONS.length);
      expect(busyLeft).toBeLessThan(0);
    } finally {
      real.close();
    }
  });

  type Stmt = Parameters<Client["execute"]>[0];
  /** `real`, with `before` run ahead of the first statement matching `match`,
   *  however it is sent, and `after` once that statement settles. */
  function around(
    real: Client,
    match: RegExp,
    before: () => Promise<void>,
    after = async () => {},
  ) {
    let met = 0;
    const executed: string[] = [];
    const client = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "execute" || prop === "executeMultiple") {
          return async (stmt: Stmt) => {
            const text = typeof stmt === "string" ? stmt : stmt.sql;
            if (prop === "execute") executed.push(text);
            const send = () =>
              prop === "execute" ? target.execute(stmt) : target.executeMultiple(text);
            if (!match.test(text) || met++ > 0) return send();
            await before();
            try {
              return await send();
            } finally {
              await after();
            }
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as Client;
    return { client, met: () => met, executed };
  }

  // The flake in #1822. The local-file driver never resets a prepared statement
  // that met BUSY, and SQLite defers autocommit while one is active, so the
  // retry's RETURNING handed back a row only its own connection could see.
  it.each([
    ["marker insert", /INSERT\b.*\b_migrations\b/i, 1],
    ["first CREATE TABLE", /CREATE TABLE IF NOT EXISTS _migrations/i, MIGRATIONS.length],
  ])(
    "a %s refused by a REAL lock is committed before it is reported",
    async (_, match, pending) => {
      const url = scratchUrl();
      if (pending === 1) await dbWithLastAddColumnPending(url);
      const real = createClient({ url });
      const holder = createClient({ url });
      const other = createClient({ url });
      let lock: Awaited<ReturnType<Client["transaction"]>> | undefined;
      const db = around(
        real,
        match,
        async () => {
          lock = await holder.transaction("write");
        },
        async () => lock?.rollback(),
      );
      try {
        const ran = await runMigrations(db.client);
        expect(db.met()).toBeGreaterThan(1);
        expect(ran).toHaveLength(pending);
        const seen = await other.execute("SELECT id FROM _migrations");
        expect(seen.rows.map((r) => r.id)).toEqual(expect.arrayContaining(ran));
        expect(await runMigrations(other)).toEqual([]);
      } finally {
        for (const c of [real, holder, other]) c.close();
      }
    },
  );

  it("a marker another client recorded in the same millisecond is not reported", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00.000Z") });
    const url = scratchUrl();
    const pending = await dbWithLastAddColumnPending(url);
    const real = createClient({ url });
    const winner = createClient({ url });
    let won: string[] = [];
    const db = around(real, /INSERT\b.*\b_migrations\b/i, async () => {
      won = await runMigrations(winner);
    });
    try {
      expect(await runMigrations(db.client)).toEqual([]);
      expect(won).toEqual([pending.id]);
    } finally {
      vi.useRealTimers();
      real.close();
      winner.close();
    }
  });

  it("costs one extra read when something was pending, and none otherwise", async () => {
    const real = createClient({ url: scratchUrl() });
    const reads = (executed: string[]) => executed.filter((q) => /^SELECT/i.test(q)).length;
    try {
      const first = around(real, /$^/, async () => {});
      await runMigrations(first.client);
      expect(reads(first.executed)).toBe(2);
      const second = around(real, /$^/, async () => {});
      expect(await runMigrations(second.client)).toEqual([]);
      expect(reads(second.executed)).toBe(1);
    } finally {
      real.close();
    }
  });

  // A refused READ leaks too: the statement keeps its lock after the retry
  // succeeds, and every other writer is locked out (#1822). The holder is its
  // own process because a file client waits for a lock without yielding.
  it("a read that meets a brief lock waits, and leaves the database writable", async () => {
    const url = scratchUrl();
    const pending = await dbWithLastAddColumnPending(url);
    const holder = spawn(process.execPath, ["--input-type=module", "-e", HOLDER], {
      env: { ...process.env, MIGRATE_URL: url },
      stdio: ["pipe", "pipe", "inherit"],
    });
    live.push(holder);
    const lines = createInterface({ input: holder.stdout })[Symbol.asyncIterator]();
    expect((await lines.next()).value).toBe("ready");
    const real = createClient({ url });
    const other = createClient({ url });
    const db = around(real, /^SELECT id FROM _migrations/, async () => {
      holder.stdin.write("hold\n");
      expect((await lines.next()).value).toBe("held");
    });
    try {
      expect(await runMigrations(db.client)).toEqual([pending.id]);
      await other.executeMultiple("CREATE TABLE written_by_another (id TEXT)");
      expect(db.met()).toBe(1);
    } finally {
      real.close();
      other.close();
    }
  });

  it.each([
    ["file", 1],
    ["http", 0],
    ["ws", 0],
  ])("a %s client is sent the lock-wait pragma %i time(s)", async (protocol, times) => {
    const real = createClient({ url: scratchUrl() });
    const { client, executed } = around(real, /$^/, async () => {});
    const typed = new Proxy(client, {
      get: (target, prop) => (prop === "protocol" ? protocol : Reflect.get(target, prop)),
    });
    try {
      await runMigrations(typed);
      expect(executed.filter((q) => /PRAGMA/i.test(q))).toHaveLength(times);
    } finally {
      real.close();
    }
  });
});
