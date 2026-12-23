jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestContext } from '@/common/context/request-context';
import { ArcaSettingsService } from './arca-settings.service';
import { decryptArcaSecret } from './arca-credentials-crypto';

function store() {
  let row: any = null;
  return {
    findUnique: async () => row,
    create: async ({ data }) => (row = data),
    update: async ({ data }) => (row = { ...row, ...data }),
    updateMany: async ({ data }) => { row = { ...row, ...data }; return { count: 1 }; },
  };
}

describe('CSR por ambiente', () => {
  it('redescarga, valida la clave, conserva el certificado al renovar y separa ambientes', async () => {
    const original = process.env.ARCA_CREDENTIALS_ENCRYPTION_KEY;
    process.env.ARCA_CREDENTIALS_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    const dir = mkdtempSync(join(tmpdir(), 'csr-test-'));
    try {
      const db = {
        company_users: { findUnique: async () => ({ company: { deleted_at: null } }) },
        company_arca_settings: store(), company_arca_production_settings: store(),
      };
      const service = new ArcaSettingsService({ getDefaultClient: () => db } as any, {} as any,
        { getModule: async () => ({ enabled: true }) } as any);
      await requestContext.run({ companyId: 'test' }, async () => {
        const cuit = '30123456789';
        const generate = (prod: boolean) => service.generateRequest('user', cuit, 'Prueba', prod);
        const prod = await generate(true);
        expect(Object.keys(prod)).toEqual(['request']);
        expect(await generate(true)).toEqual(prod);
        expect(await generate(false)).not.toEqual(prod);
        expect(await service.getSettings('user', true)).toMatchObject({
          environment: 'PRODUCTION', configured: false, pending_certificate: true, simulation_enabled: false,
        });
        await expect(service.testConnection('user', true)).rejects.toThrow('Guardá primero');
        const row = await db.company_arca_production_settings.findUnique();
        const { pending } = JSON.parse(decryptArcaSecret({
          ciphertext: row.credentials_ciphertext, iv: row.credentials_iv, authTag: row.credentials_auth_tag,
        }));
        const key = join(dir, 'key.pem');
        const csr = join(dir, 'test.csr');
        const cert = join(dir, 'cert.pem');
        writeFileSync(key, pending.privateKeyPem, { mode: 0o600 });
        writeFileSync(csr, prod.request);
        execFileSync(process.env.OPENSSL_BIN || 'openssl',
          ['x509', '-req', '-in', csr, '-signkey', key, '-days', '1', '-out', cert], { stdio: 'pipe' });
        const file = { buffer: readFileSync(cert), size: readFileSync(cert).length } as Express.Multer.File;
        await expect(service.saveCredentials('user', cuit, file, undefined, false)).rejects.toThrow('no corresponde');
        const result = await service.saveCredentials('user', cuit, file, undefined, true);
        expect(result).toMatchObject({ configured: true, pending_certificate: false });
        expect(JSON.stringify(result)).not.toContain('PRIVATE KEY');
        expect(await generate(true)).not.toEqual(prod);
        expect(await service.getSettings('user', true)).toMatchObject({
          configured: true, pending_certificate: true, certificate_serial: result.certificate_serial,
        });
        expect(await service.getSettings('user')).toMatchObject({
          environment: 'HOMOLOGATION', configured: false, pending_certificate: true,
        });
      });
    } finally {
      if (original === undefined) delete process.env.ARCA_CREDENTIALS_ENCRYPTION_KEY;
      else process.env.ARCA_CREDENTIALS_ENCRYPTION_KEY = original;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
