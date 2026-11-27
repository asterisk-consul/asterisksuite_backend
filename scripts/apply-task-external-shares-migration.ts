import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from 'pg';

async function main() {
  const connectionString = process.env.DATABASE_URL_PUBLIC;
  if (!connectionString) throw new Error('DATABASE_URL_PUBLIC no está definida');

  const sql = await readFile(resolve('prisma/migrations/20261127_task_external_shares/migration.sql'), 'utf8');
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(sql);
    console.log('Migración de tareas compartidas aplicada a la base pública.');
  } finally {
    await client.end();
  }
}

void main();
