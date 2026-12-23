import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from 'pg';

async function main() {
  const publicUrl = process.env.DATABASE_URL_PUBLIC;
  if (!publicUrl) throw new Error('DATABASE_URL_PUBLIC no está definida');

  const sql = await readFile(
    resolve('prisma/migrations/20261103_arca_homologation_settings/migration.sql'),
    'utf8',
  );
  const productionSql = await readFile(
    resolve('prisma/migrations/20261222_arca_production/migration.sql'),
    'utf8',
  );
  const invoiceSql = await readFile(
    resolve('prisma/migrations/20261223_arca_invoice_tests/migration.sql'),
    'utf8',
  );
  const client = new Client({ connectionString: publicUrl });
  await client.connect();

  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query(productionSql);
    await client.query(invoiceSql);
    await client.query('COMMIT');
    console.log('Configuración de homologación y producción de ARCA aplicada a la base pública.');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

void main();
