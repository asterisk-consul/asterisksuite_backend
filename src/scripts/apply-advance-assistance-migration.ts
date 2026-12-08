import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from 'pg';

// Ejecutar por empresa de forma explícita. Nunca usa la base pública como destino.
async function main() {
  const name = process.argv[2];
  if (!name || !/^[a-zA-Z0-9_]+$/.test(name)) throw new Error('Indicá la base tenant: tsx src/scripts/apply-advance-assistance-migration.ts dyfma_db');
  if (!process.env.DATABASE_URL_BASE) throw new Error('Falta DATABASE_URL_BASE');
  const url = new URL(process.env.DATABASE_URL_BASE);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const target = await client.query('SELECT current_database() AS name, to_regclass(\'tenant.payments\') AS payments');
    if (target.rows[0].name !== name || !target.rows[0].payments) throw new Error('El destino no es una base tenant de tesorería');
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('advance_assistance_migration'))");
    const state = await client.query("SELECT to_regclass('tenant.payment_advance_followups') AS followups, to_regclass('tenant.treasury_advance_settings') AS settings, to_regclass('tenant.user_notifications_advance_reminder_unique') AS dedupe");
    if (state.rows[0].followups || state.rows[0].settings || state.rows[0].dedupe) {
      if (!state.rows[0].followups || !state.rows[0].settings || !state.rows[0].dedupe) throw new Error('Migración parcial: revisá el esquema antes de continuar');
      console.log(`Asistencia de anticipos ya instalada en ${name}`);
    } else {
      const sql = await readFile(resolve('prisma/migrations/20261208_advance_assistance/migration.sql'), 'utf8');
      await client.query(sql);
      console.log(`Asistencia de anticipos instalada en ${name}`);
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { await client.end(); }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
