/** Prueba aislada: únicamente el cluster temporal local de este workspace. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { findAdvanceDocuments } from '../src/modules/erp/payments/advance-eligibility';
import { AdvanceAssistanceService } from '../src/modules/erp/payments/advance-assistance.service';
import { PaymentsService } from '../src/modules/erp/payments/payments.service';
import { AdvanceRemindersScheduler } from '../src/modules/erp/payments/advance-reminders.scheduler';
import { Prisma } from '../src/generated/prisma/client';

const cluster = resolve('../tmp/dember_sql_test_pg').replaceAll('\\','/');
const bin = 'C:/Program Files/PostgreSQL/18/bin/pg_ctl.exe';
const log = resolve('../tmp/advance_assistance_test.log');
const connection = { host: '127.0.0.1', port: 55439, user: 'dember_test', database: 'advance_assistance_test' };
const admin = new Client({ ...connection, database: 'postgres' });
const client = new Client(connection);
const sql = (text: string, values?: any[]) => client.query(text, values);
const pid = randomUUID(), party = randomUUID(), user = randomUUID();
const queryClient: any = { $queryRaw: (query: any) => sql(query.text, query.values).then(r => r.rows) };
const money = new PaymentsService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);

async function main() {
  execFileSync(bin, ['-D',cluster,'-l',log,'-o','-h 127.0.0.1 -p 55439','-w','start'], { windowsHide: true, stdio: 'ignore' });
  try {
    await admin.connect();
    const directory = (await admin.query('SHOW data_directory')).rows[0].data_directory.replaceAll('\\','/');
    assert.equal(directory.toLowerCase(), cluster.toLowerCase(), 'Cluster ajeno al fixture');
    if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [connection.database])).rowCount) await admin.query('CREATE DATABASE advance_assistance_test');
    await client.connect();
    assert.equal((await sql('SELECT current_database()')).rows[0].current_database, connection.database);
    await sql(`DROP SCHEMA IF EXISTS tenant CASCADE; CREATE SCHEMA tenant;
      CREATE TABLE tenant.document_types(id uuid PRIMARY KEY, category text, direction int, affects_payment boolean, code text, description text);
      CREATE TABLE tenant.commercial_operations(id uuid PRIMARY KEY, payment_document_basis text, ordered_total numeric, paid_total numeric);
      CREATE TABLE tenant.documents(id uuid PRIMARY KEY, number int, date date, party_id uuid, status int, currency_code text, exchange_rate numeric,
        rate_type text, total numeric,paid_amount numeric DEFAULT 0,document_type_id uuid,commercial_operation_id uuid,parent_document_id uuid,deleted_at timestamp);
      CREATE TABLE tenant.payments(id uuid PRIMARY KEY,number int,date date,type text,party_id uuid,amount numeric,currency_code text,exchange_rate numeric,
        payment_mode text,status text,source_document_id uuid,deleted_at timestamp,created_by uuid);
      CREATE TABLE tenant.payment_documents(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),payment_id uuid,document_id uuid,amount_applied numeric,deleted_at timestamp);
      CREATE TABLE tenant.user_notifications(id uuid PRIMARY KEY,recipient_user_id uuid,type text,title text,message text,target_path text,target_type text,
        target_id uuid,created_at timestamp DEFAULT now(),read_at timestamp,dismissed_until timestamp);
      CREATE TABLE tenant.bank_accounts(id uuid PRIMARY KEY,balance numeric);
      INSERT INTO tenant.bank_accounts VALUES(gen_random_uuid(),12345.67);`);
    await sql('INSERT INTO tenant.payments(id,number,date,type,party_id,amount,currency_code,payment_mode,status) VALUES($1,1,\'2026-12-01\',\'PAYMENT\',$2,100000,\'ARS\',\'ADVANCE\',\'PAID\')', [pid,party]);
    const before = (await sql('SELECT row_to_json(p) AS data FROM tenant.payments p')).rows[0].data;
    await sql(readFileSync(resolve('prisma/migrations/20261208_advance_assistance/migration.sql'),'utf8'));
    assert.deepEqual((await sql('SELECT row_to_json(p) AS data FROM tenant.payments p')).rows[0].data, before, 'Migración cambia dinero existente');
    const purchaseType = randomUUID(), initialType = randomUUID(), salesType = randomUUID(), orderType = randomUUID();
    for (const [id,cat,dir] of [[purchaseType,'INVOICE',-1],[initialType,'OPENING_BALANCE',-1],[salesType,'INVOICE',1],[orderType,'ORDER',1]]) {
      await sql('INSERT INTO tenant.document_types VALUES($1,$2,$3,true,$2,$2)', [id,cat,dir]);
    }
    const doc = async (type: string, status: number, total = 100, currency = 'ARS', rate: number | null = null, operation: string | null = null) => {
      const id = randomUUID(); await sql('INSERT INTO tenant.documents(id,number,date,party_id,status,currency_code,exchange_rate,total,document_type_id,commercial_operation_id) VALUES($1,1,\'2026-12-02\',$2,$3,$4,$5,$6,$7,$8)', [id,party,status,currency,rate,total,type,operation]); return id;
    };
    const invoice = await doc(purchaseType,2,60), initial = await doc(initialType,2,40);
    await doc(purchaseType,0); await doc(purchaseType,3); await doc(initialType,2,-10);
    assert.deepEqual(new Set((await findAdvanceDocuments(queryClient,party,'PAYMENT')).map(d=>d.id)), new Set([invoice,initial]));
    assert.equal((await findAdvanceDocuments(queryClient,party,'PAYMENT',{ documentId: invoice, categories: ['ORDER'] })).length,0);
    const usd = await doc(purchaseType,2,100,'USD');
    assert.equal((await findAdvanceDocuments(queryClient,party,'PAYMENT',{ documentId: usd, payment: { currency_code: 'ARS' } })).length,0);
    assert.equal((await findAdvanceDocuments(queryClient,party,'PAYMENT',{ documentId: usd, payment: { currency_code: 'ARS', exchange_rate: 1500 } })).length,1);
    const operation = randomUUID();
    await sql("INSERT INTO tenant.commercial_operations VALUES($1,'ORDER',100,20)", [operation]);
    await doc(salesType,2,100,'ARS',null,operation);
    const order = await doc(orderType,5,100,'ARS',null,operation);
    const sales = await findAdvanceDocuments(queryClient,party,'COLLECTION');
    assert.equal(sales.length,1); assert.equal(sales[0].id,order); assert.equal(Number(sales[0].pending_amount),80);
    const preview = money.previewAdvanceForDocument({ currency_code: 'ARS', exchange_rate: 1500 }, { currency_code:'USD' }, 100);
    assert.equal(preview.max_payment_amount,150000); assert.equal(preview.factor,1/1500);
    const assistance = new AdvanceAssistanceService({ getClientForCurrentContext: () => queryClient } as any,money,{} as any,{} as any);
    assert.equal((await assistance.context(party,'PAYMENT')).advances[0].state,'READY', 'Los anticipos PAID también se sugieren');
    // Dedupe conserva posposición y lectura en actualizaciones del mismo aviso.
    const notification = randomUUID();
    await sql("INSERT INTO tenant.user_notifications(id,recipient_user_id,type,target_id,dismissed_until) VALUES($1,$2,'ADVANCE_REMINDER',$3,'2026-12-10')", [notification,user,pid]);
    await sql("INSERT INTO tenant.user_notifications(id,recipient_user_id,type,target_id,message) VALUES($1,$2,'ADVANCE_REMINDER',$3,'actualizado') ON CONFLICT(recipient_user_id,type,target_id) WHERE type='ADVANCE_REMINDER' DO UPDATE SET message=excluded.message", [randomUUID(),user,pid]);
    assert.equal(Number((await sql('SELECT count(*) FROM tenant.user_notifications')).rows[0].count),1);
    assert.ok((await sql('SELECT dismissed_until FROM tenant.user_notifications')).rows[0].dismissed_until);
    // Un fallo dentro de la transacción revierte el estado del documento.
    await sql('BEGIN');
    try {
      await sql('UPDATE tenant.documents SET status=0 WHERE id=$1',[invoice]);
      await assert.rejects(sql("INSERT INTO tenant.payment_advance_followups(payment_id,intent) VALUES($1,'RESERVED')",[pid]), (e: any) => e.code === '23514');
    } finally { await sql('ROLLBACK'); }
    assert.equal((await sql('SELECT status FROM tenant.documents WHERE id=$1',[invoice])).rows[0].status,2);
    assert.equal(Number((await sql('SELECT balance FROM tenant.bank_accounts')).rows[0].balance),12345.67);
    // Ejecuta el scheduler real sobre el mismo PostgreSQL: fecha de elegibilidad,
    // aviso único, posposición y resolución sin tocar bancos.
    await sql('DELETE FROM tenant.user_notifications');
    await sql('UPDATE tenant.payments SET created_by=$2 WHERE id=$1',[pid,user]);
    const raw = (q: any, ...args: any[]) => { const compiled = Array.isArray(q) ? Prisma.sql(q as any,...args) : q; return sql(compiled.text,compiled.values); };
    const orm: any = { ...queryClient, $executeRaw: raw, $queryRaw: (q: any,...args: any[]) => raw(q,...args).then(r=>r.rows),
      treasury_advance_settings: { findUnique: async () => (await sql('SELECT * FROM tenant.treasury_advance_settings LIMIT 1')).rows[0] },
      payments: {
        findMany: async ({where}: any) => (await sql('SELECT id FROM tenant.payments WHERE ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT 50',[where.id?.gt ?? null])).rows,
        findUnique: async ({where}: any) => (await sql('SELECT p.*,row_to_json(f) AS advance_followup FROM tenant.payments p LEFT JOIN tenant.payment_advance_followups f ON f.payment_id=p.id WHERE p.id=$1',[where.id])).rows[0],
      },
      payment_documents: { aggregate: async () => ({ _sum: { amount_applied: (await sql('SELECT sum(amount_applied) AS amount FROM tenant.payment_documents WHERE payment_id=$1 AND deleted_at IS NULL',[pid])).rows[0].amount } }) },
      payment_advance_followups: {
        upsert: async ({create,update}: any) => sql('INSERT INTO tenant.payment_advance_followups(payment_id,eligible_since) VALUES($1,$2) ON CONFLICT(payment_id) DO UPDATE SET eligible_since=$3',[create.payment_id,create.eligible_since,update.eligible_since]),
        updateMany: async () => sql('UPDATE tenant.payment_advance_followups SET eligible_since=NULL WHERE payment_id=$1',[pid]),
      },
      user_notifications: { deleteMany: async ({where}: any) => sql("DELETE FROM tenant.user_notifications WHERE type='ADVANCE_REMINDER' AND ($1::uuid IS NULL OR target_id=$1) AND NOT (recipient_user_id=ANY($2::uuid[]))",[where.target_id ?? null,where.recipient_user_id?.notIn ?? []]) },
    };
    orm.$transaction = async (fn: any) => { await sql('BEGIN'); try { const result = await fn(orm); await sql('COMMIT'); return result } catch(e) { await sql('ROLLBACK'); throw e } };
    const scheduler = new AdvanceRemindersScheduler({ getDefaultClient: () => ({ company_users: { findFirst: async () => ({user_id:user,role:'OWNER'}), findMany: async () => [] } }) } as any,{} as any);
    await scheduler.processTenant(orm,randomUUID(),new Date('2026-12-01T12:00:00Z'));
    assert.equal(Number((await sql('SELECT count(*) FROM tenant.user_notifications')).rows[0].count),0);
    await scheduler.processTenant(orm,randomUUID(),new Date('2026-12-08T12:00:00Z'));
    assert.equal(Number((await sql('SELECT count(*) FROM tenant.user_notifications')).rows[0].count),1);
    await sql("UPDATE tenant.user_notifications SET dismissed_until='2026-12-10'");
    await scheduler.processTenant(orm,randomUUID(),new Date('2026-12-09T12:00:00Z'));
    assert.equal(Number((await sql('SELECT count(*) FROM tenant.user_notifications')).rows[0].count),1);
    assert.ok((await sql('SELECT dismissed_until FROM tenant.user_notifications')).rows[0].dismissed_until);
    await sql('INSERT INTO tenant.payment_documents(payment_id,document_id,amount_applied) VALUES($1,$2,100000)',[pid,invoice]);
    await scheduler.processTenant(orm,randomUUID(),new Date('2026-12-10T12:00:00Z'));
    assert.equal(Number((await sql('SELECT count(*) FROM tenant.user_notifications')).rows[0].count),0);
    assert.equal((await sql('SELECT eligible_since FROM tenant.payment_advance_followups')).rows[0].eligible_since,null);
    assert.equal(Number((await sql('SELECT balance FROM tenant.bank_accounts')).rows[0].balance),12345.67);
    console.log('PASS: scheduler real, antigüedad desde elegibilidad, aviso único pospuesto y cierre al completar.');
    console.log('PASS: migración conservativa, elegibilidad/cancelados/OV, monedas, PAID, dedupe y rollback en PostgreSQL temporal.');
  } finally {
    await client.end().catch(()=>{}); await admin.end().catch(()=>{});
    execFileSync(bin,['-D',cluster,'-m','fast','-w','stop'],{windowsHide:true,stdio:'ignore'});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1});
