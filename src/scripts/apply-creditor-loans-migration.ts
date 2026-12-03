import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from 'pg';

const requiredTables = [
  'creditor_loans',
  'creditor_installments',
  'creditor_interest_events',
  'creditor_loan_payments',
];

async function main() {
  const publicUrl = process.env.DATABASE_URL_PUBLIC;
  const tenantUrlBase = process.env.DATABASE_URL_BASE;
  if (!publicUrl) throw new Error('DATABASE_URL_PUBLIC no está definida');
  if (!tenantUrlBase) throw new Error('DATABASE_URL_BASE no está definida');

  const migration = await readFile(resolve('prisma/migrations/20261128120000_creditor_loans/migration.sql'), 'utf8');
  const permissionSeedStart = migration.indexOf('INSERT INTO tenant.permissions');
  if (permissionSeedStart < 0) throw new Error('La migración de Acreedores no contiene el seed de permisos esperado');
  const permissionSeed = migration.slice(permissionSeedStart);
  const publicClient = new Client({ connectionString: publicUrl });
  await publicClient.connect();

  let migrated = 0;
  let alreadyApplied = 0;
  let skipped = 0;
  try {
    let afterId: string | undefined;
    while (true) {
      const page = afterId
        ? await publicClient.query<{ id: string; schema_name: string | null; subdomain: string | null }>(
            'SELECT id, schema_name, subdomain FROM public.companies WHERE deleted_at IS NULL AND id > $1 ORDER BY id LIMIT 100',
            [afterId],
          )
        : await publicClient.query<{ id: string; schema_name: string | null; subdomain: string | null }>(
            'SELECT id, schema_name, subdomain FROM public.companies WHERE deleted_at IS NULL ORDER BY id LIMIT 100',
          );
      if (!page.rows.length) break;

      for (const company of page.rows) {
        const tenantDb = company.schema_name || (company.subdomain ? `${company.subdomain}_db` : null);
        if (!tenantDb || !/^[a-zA-Z0-9_]+$/.test(tenantDb)) {
          console.warn(`Empresa ${company.id} omitida: nombre de base inválido o ausente`);
          skipped++;
          continue;
        }

        const tenantClient = new Client({ connectionString: `${tenantUrlBase}${tenantDb}` });
        let connected = false;
        try {
          await tenantClient.connect();
          connected = true;
          const tableState = await tenantClient.query<{ table_name: string }>(
            'SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2::text[])',
            ['tenant', requiredTables],
          );
          const existingTables = new Set(tableState.rows.map((row) => row.table_name));

          if (existingTables.size === requiredTables.length) {
            await tenantClient.query(permissionSeed);
            alreadyApplied++;
            continue;
          }
          if (existingTables.size > 0) {
            throw new Error(
              `La base ${tenantDb} tiene una aplicación parcial de la migración (${[...existingTables].join(', ')}). Revisala antes de continuar.`,
            );
          }

          await tenantClient.query(migration);
          migrated++;
          console.log(`Esquema de Acreedores actualizado en ${tenantDb}`);
        } catch (error: any) {
          if (error?.code === '3D000') {
            console.warn(`Base omitida porque no existe: ${tenantDb}`);
            skipped++;
            continue;
          }
          throw new Error(`Falló la migración de ${tenantDb}: ${String(error)}`);
        } finally {
          if (connected) await tenantClient.end();
        }
      }
      afterId = page.rows[page.rows.length - 1].id;
    }

    console.log(`Migración finalizada. Actualizadas: ${migrated}. Ya actualizadas: ${alreadyApplied}. Omitidas: ${skipped}.`);
  } finally {
    await publicClient.end();
  }
}

void main();
