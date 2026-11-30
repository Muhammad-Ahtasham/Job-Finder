/**
 * CI guard: the migrations in prisma/migrations must produce EXACTLY the schema in
 * prisma/schema.prisma. A schema edit without its migration (or the reverse) fails here, before
 * it can reach a production database.
 *
 *   DATABASE_URL=postgresql://... node scripts/check-migrations.mjs
 *
 * It creates a throw-away database on the same server, applies every migration to it, diffs the
 * result against the schema, and drops it. DATABASE_URL's own database is never touched.
 */
import { spawnSync } from 'node:child_process';
import pg from 'pg';

const { Client } = pg;

const base = process.env.DATABASE_URL;
if (!base) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}
const scratchName = `jf_migcheck_${process.pid}`;
const scratch = new URL(base);
scratch.pathname = `/${scratchName}`;
scratch.search = '';

async function admin(sql) {
  const client = new Client({ connectionString: base });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

function prisma(args) {
  return spawnSync('pnpm', ['exec', 'prisma', ...args], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, DATABASE_URL: scratch.toString() },
  });
}

(async () => {
  await admin(`CREATE DATABASE "${scratchName}"`);
  let code = 0;
  try {
    const applied = prisma(['migrate', 'deploy']);
    if (applied.status !== 0) {
      console.error('FAIL: the migrations do not apply cleanly to an empty database');
      code = 1;
    } else {
      const diff = prisma([
        'migrate',
        'diff',
        '--from-config-datasource',
        '--to-schema',
        'prisma/schema.prisma',
        '--exit-code',
      ]);
      // `--exit-code`: 0 = identical, 2 = a difference exists, 1 = the command itself failed.
      if (diff.status === 0) {
        console.log('OK: migrations and schema.prisma are in sync');
      } else if (diff.status === 2) {
        console.error(
          'FAIL: schema.prisma has changes that no migration creates (run `pnpm db:migrate`)',
        );
        code = 2;
      } else {
        console.error('FAIL: could not compare the migrated database with the schema');
        code = 1;
      }
    }
  } finally {
    await admin(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`).catch(() => undefined);
  }
  process.exit(code);
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
