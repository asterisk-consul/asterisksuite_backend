import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createPrivateKey, randomBytes, sign, verify, X509Certificate } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { PrismaService } from '@/prisma/prisma.service';
import { ArcaHomologationClient, type ArcaAccessTicket } from './arca-homologation.client';
import { decryptArcaSecret, encryptArcaSecret } from './arca-credentials-crypto';

const CUIT_PATTERN = /^\d{11}$/;
const MAX_CREDENTIAL_FILE_BYTES = 64 * 1024;
const execute = promisify(execFile);

type PendingRequest = { request: string; privateKeyPem: string; cuit: string; alias: string };
type Credentials = {
  certificatePem?: string;
  privateKeyPem?: string;
  request?: string;
  pending?: PendingRequest;
};

function readCredentials(row: { credentials_ciphertext: string; credentials_iv: string; credentials_auth_tag: string; issuer_cuit: string }): Credentials {
  const data: Credentials = JSON.parse(decryptArcaSecret({
    ciphertext: row.credentials_ciphertext, iv: row.credentials_iv, authTag: row.credentials_auth_tag,
  }));
  // Compatibilidad con las solicitudes de producción anteriores al flujo de renovación.
  if (data.request && data.privateKeyPem) {
    return { pending: { request: data.request, privateKeyPem: data.privateKeyPem, cuit: row.issuer_cuit, alias: '' } };
  }
  return data;
}

@Injectable()
export class ArcaSettingsService {
  private readonly activeQueries = new Set<string>();

  constructor(
    private readonly db: PrismaService,
    private readonly homologation: ArcaHomologationClient,
    private readonly platformModules: PlatformModulesService,
  ) {}

  private store(production: boolean) {
    const db = this.db.getDefaultClient();
    return production ? db.company_arca_production_settings : db.company_arca_settings;
  }

  async getSettings(userId: string, production = false) {
    const { companyId, companyCuit } = await this.requireArcaAccess(userId);
    const settings = await this.store(production).findUnique({
      where: { company_id: companyId },
    });
    return { ...this.toPublicSettings(settings, production), company_cuit: companyCuit };
  }

  async generateRequest(userId: string, cuit: string, alias: string, production: boolean) {
    const { companyId } = await this.requireArcaAccess(userId, true);
    if (typeof cuit !== 'string' || typeof alias !== 'string' || !CUIT_PATTERN.test(cuit) || !alias.trim() || !/^[A-Za-z0-9 _.-]{1,64}$/.test(alias)) {
      throw new BadRequestException('Ingresá un CUIT de 11 dígitos y un alias válido.');
    }
    const store = this.store(production);
    const existing = await store.findUnique({ where: { company_id: companyId } });
    const credentials = existing ? readCredentials(existing) : {};
    if (credentials.pending) {
      if (credentials.pending.cuit !== cuit) throw new ConflictException('Ya existe una solicitud para otro CUIT en este ambiente.');
      return { request: credentials.pending.request };
    }
    const dir = await mkdtemp(join(tmpdir(), 'arca-csr-'));
    try {
      const key = join(dir, 'private.key');
      const csr = join(dir, 'request.csr');
      const config = join(dir, 'openssl.cnf');
      await writeFile(config, '[req]\ndistinguished_name=dn\n[dn]\n', { mode: 0o600 });
      await execute(process.env.OPENSSL_BIN?.trim() || 'openssl', [
        'req', '-new', '-newkey', 'rsa:2048', '-nodes', '-config', config, '-keyout', key, '-out', csr,
        '-subj', `/C=AR/O=AsteriskSuite/CN=${alias}/serialNumber=CUIT ${cuit}`,
      ], { timeout: 15000, maxBuffer: 65536 });
      const privateKeyPem = await readFile(key, 'utf8');
      const request = await readFile(csr, 'utf8');
      const encrypted = encryptArcaSecret(JSON.stringify({
        ...credentials, pending: { privateKeyPem, request, cuit, alias },
      }));
      const data = {
        credentials_ciphertext: encrypted.ciphertext, credentials_iv: encrypted.iv,
        credentials_auth_tag: encrypted.authTag, configured_by: userId,
      };
      if (existing) {
        const result = await store.updateMany({
          where: { company_id: companyId, credentials_iv: existing.credentials_iv }, data,
        });
        if (!result.count) throw new ConflictException('La configuración cambió. Volvé a abrir ARCA.');
      } else {
        await store.create({ data: {
          ...data, company_id: companyId, issuer_cuit: cuit,
          environment: production ? 'PRODUCTION' : 'HOMOLOGATION',
        } });
      }
      return { request };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async saveCredentials(userId: string, issuerCuitRaw: string, certificateFile?: Express.Multer.File, privateKeyFile?: Express.Multer.File, production = false) {
    const { companyId } = await this.requireArcaAccess(userId, true);
    const issuerCuit = typeof issuerCuitRaw === 'string' ? issuerCuitRaw.replace(/[\s-]/g, '') : '';
    if (!CUIT_PATTERN.test(issuerCuit)) throw new BadRequestException('Ingresá el CUIT emisor de 11 dígitos, sin guiones.');
    let storedKey: string | undefined;
    const existing = await this.store(production).findUnique({ where: { company_id: companyId } });
    if (!privateKeyFile && existing) {
      const { pending } = readCredentials(existing);
      if (pending?.cuit === issuerCuit) storedKey = pending.privateKeyPem;
    }
    if (!certificateFile || (!privateKeyFile && !storedKey)) {
      throw new BadRequestException('Generá el CSR en este ambiente o importá el certificado junto con su clave privada original.');
    }
    if (certificateFile.size > MAX_CREDENTIAL_FILE_BYTES || (privateKeyFile?.size ?? 0) > MAX_CREDENTIAL_FILE_BYTES) {
      throw new BadRequestException('Cada archivo admite hasta 64 KB.');
    }

    const certificatePem = certificateFile.buffer.toString('utf8');
    const privateKeyPem = privateKeyFile?.buffer.toString('utf8') ?? storedKey!;
    if (/-----BEGIN (?:NEW )?CERTIFICATE REQUEST-----/.test(certificatePem + privateKeyPem)) {
      throw new BadRequestException('El CSR es una solicitud. Adjuntá el certificado emitido por ARCA.');
    }
    let certificate: X509Certificate;
    let privateKey;
    try {
      certificate = new X509Certificate(certificatePem);
    } catch {
      throw new BadRequestException('Seleccioná un certificado X.509 en formato PEM.');
    }
    try {
      privateKey = createPrivateKey(privateKeyPem);
    } catch {
      throw new BadRequestException('Seleccioná la clave privada original en formato PEM sin contraseña (.key o .pem).');
    }

    const challenge = randomBytes(32);
    const signature = sign('sha256', challenge, privateKey);
    if (!verify('sha256', challenge, certificate.publicKey, signature)) {
      throw new BadRequestException('La clave privada no corresponde al certificado seleccionado.');
    }
    const certificateValidTo = new Date(certificate.validTo);
    if (Number.isNaN(certificateValidTo.getTime()) || certificateValidTo.getTime() <= Date.now()) {
      throw new BadRequestException('El certificado está vencido o no tiene una fecha de vencimiento válida.');
    }

    const encrypted = encryptArcaSecret(JSON.stringify({ certificatePem, privateKeyPem }));
    const store = this.store(production);
    const data = {
      issuer_cuit: issuerCuit,
      credentials_ciphertext: encrypted.ciphertext,
      credentials_iv: encrypted.iv,
      credentials_auth_tag: encrypted.authTag,
      access_ticket_ciphertext: null,
      access_ticket_iv: null,
      access_ticket_auth_tag: null,
      access_ticket_expires_at: null,
      ...(!production && { invoice_tests_enabled: false }),
      certificate_subject: certificate.subject,
      certificate_serial: certificate.serialNumber,
      certificate_valid_to: certificateValidTo,
      point_of_sale: null,
      available_point_sales: [],
      last_test_status: 'NOT_TESTED',
      last_test_message: null,
      last_tested_at: null,
      configured_by: userId,
    };
    const saved = existing
      ? await store.update({ where: { company_id: companyId, credentials_iv: existing.credentials_iv }, data })
      : await store.create({ data: {
        ...data, company_id: companyId, environment: production ? 'PRODUCTION' : 'HOMOLOGATION',
      } });
    return this.toPublicSettings(saved, production);
  }

  async registeredVeps(userId: string, numbers: string[]) {
    const { companyId } = await this.requireArcaAccess(userId);
    const treasury = await this.platformModules.getModule(companyId, 'TREASURY');
    if (!treasury?.enabled) throw new ForbiddenException('Tesorería no está habilitada para esta empresa.');
    if (!Array.isArray(numbers) || !numbers.length || numbers.length > 500
      || numbers.some(n => typeof n !== 'string' || !/^\d{1,20}$/.test(n))) {
      throw new BadRequestException('Enviá entre 1 y 500 números de VEP válidos.');
    }
    return this.db.getClientForCurrentContext().withholding_remittances.findMany({
      where: { company_id: companyId, deleted_at: null, vep_number: { in: numbers } },
      select: { vep_number: true, status: true, paid_at: true },
      take: 500,
    });
  }

  async queryNumbering(userId: string, production: boolean, selection?: { type: number; point: number }) {
    const { companyId } = await this.requireArcaAccess(userId, true);
    if (selection && (!Number.isInteger(selection.type) || selection.type < 1 || selection.type > 999
      || !Number.isInteger(selection.point) || selection.point < 1 || selection.point > 99998)) {
      throw new BadRequestException('Tipo de comprobante o punto de venta inválido.');
    }
    const key = companyId + production;
    if (this.activeQueries.has(key)) throw new ConflictException('Ya hay una consulta a ARCA en curso.');
    this.activeQueries.add(key);
    try {
      const settings = await this.store(production).findUnique({ where: { company_id: companyId } });
      const point = settings?.point_of_sale;
      if (!settings?.certificate_serial || settings.last_test_status !== 'READY' || !point
        || !Array.isArray(settings.available_point_sales)
        || !settings.available_point_sales.some(item => item && typeof item === 'object' && 'number' in item && item.number === point)) {
        throw new BadRequestException('Probá la conexión y guardá un punto de venta habilitado por ARCA.');
      }
      if (selection && selection.point !== point) throw new ConflictException('Cambió el punto de venta. Actualizá la configuración.');
      const { certificatePem, privateKeyPem } = readCredentials(settings);
      if (!certificatePem || !privateKeyPem) throw new BadRequestException('Falta el certificado de ARCA.');
      const ticket = await this.getOrRequestTicket(settings, { certificatePem, privateKeyPem }, production);
      if (!selection) return await this.homologation.getVoucherTypes(ticket, settings.issuer_cuit, production);
      return await this.homologation.getLastAuthorized(ticket, settings.issuer_cuit, production, point, selection.type);
    } finally {
      this.activeQueries.delete(key);
    }
  }

  async testConnection(userId: string, production = false) {
    const { companyId } = await this.requireArcaAccess(userId, true);
    if (this.activeQueries.has(companyId + production)) {
      throw new ConflictException('Ya hay una prueba de conexión con ARCA en curso para esta empresa.');
    }
    this.activeQueries.add(companyId + production);

    let testedSerial: string | undefined;
    try {
      const settings = await this.store(production).findUnique({ where: { company_id: companyId } });
      if (!settings?.certificate_serial) throw new NotFoundException('Guardá primero el certificado emitido por ARCA en este ambiente.');

      testedSerial = settings.certificate_serial;
      const credentials = JSON.parse(decryptArcaSecret({
        ciphertext: settings.credentials_ciphertext,
        iv: settings.credentials_iv,
        authTag: settings.credentials_auth_tag,
      })) as { certificatePem: string; privateKeyPem: string };
      const ticket = await this.getOrRequestTicket(settings, credentials, production);
      const points = await this.homologation.getPointOfSales(ticket, settings.issuer_cuit, production);
      const statusMessage = points.length
        ? `Conexión aprobada. ARCA informó ${points.length} punto(s) de venta.`
        : 'La autenticación funcionó, pero ARCA no informó puntos de venta para WSFE.';
      const updated = await this.store(production).update({
        where: { company_id: companyId, certificate_serial: settings.certificate_serial },
        data: {
          available_point_sales: points as any,
          last_test_status: 'READY',
          last_test_message: statusMessage,
          last_tested_at: new Date(),
        },
      });
      return { ...this.toPublicSettings(updated, production), points_of_sale: points };
    } catch (error) {
      if (testedSerial) {
        const message = error instanceof Error ? error.message : 'No se pudo completar la prueba de conexión con ARCA.';
        await this.store(production).updateMany({
          where: { company_id: companyId, certificate_serial: testedSerial },
          data: {
            last_test_status: 'ERROR',
            last_test_message: message.slice(0, 500),
            last_tested_at: new Date(),
          },
        });
      }
      throw error;
    } finally {
      this.activeQueries.delete(companyId + production);
    }
  }

  async simulateConnection(userId: string) {
    await this.requireArcaAccess(userId, true);
    if (!this.isSimulationEnabled()) {
      throw new ForbiddenException('La simulación de ARCA solo está habilitada fuera de producción y con ARCA_HOMOLOGATION_MOCK_ENABLED=true.');
    }

    const testedAt = new Date();
    return {
      configured: false,
      issuer_cuit: null,
      environment: 'HOMOLOGATION' as const,
      point_of_sale: null,
      certificate_subject: null,
      certificate_serial: null,
      certificate_valid_to: null,
      points_of_sale: [
        { number: 1, emissionType: 'WSFE' },
        { number: 3, emissionType: 'WSFE' },
      ],
      last_test_status: 'READY' as const,
      last_test_message: 'Simulación local completada. No se usaron credenciales ni se contactó con ARCA; estos puntos de venta son ficticios.',
      last_tested_at: testedAt,
      simulation_enabled: true,
      simulated: true,
    };
  }

  async selectPointOfSale(userId: string, pointOfSale: number | null, production = false) {
    const { companyId } = await this.requireArcaAccess(userId, true);
    if (pointOfSale !== null && (!Number.isInteger(pointOfSale) || pointOfSale < 1 || pointOfSale > 99999)) {
      throw new BadRequestException('El punto de venta debe ser un número entre 1 y 99999.');
    }
    const settings = await this.store(production).findUnique({ where: { company_id: companyId } });
    if (!settings || settings.last_test_status !== 'READY') {
      throw new BadRequestException('Probá la conexión con ARCA antes de elegir un punto de venta.');
    }
    const points = Array.isArray(settings.available_point_sales)
      ? settings.available_point_sales as Array<{ number?: number }>
      : [];
    if (pointOfSale !== null && !points.some((point) => point.number === pointOfSale)) {
      throw new BadRequestException('Elegí un punto de venta devuelto por ARCA en la última prueba.');
    }
    const updated = await this.store(production).update({
      where: { company_id: companyId },
      data: { point_of_sale: pointOfSale, configured_by: userId, ...(!production && { invoice_tests_enabled: false }) },
    });
    return this.toPublicSettings(updated, production);
  }

  async invoiceTicket(settings: NonNullable<Awaited<ReturnType<ArcaSettingsService['invoiceSettings']>>>) {
    if (settings.environment !== 'HOMOLOGATION' || !settings.invoice_tests_enabled) {
      throw new ForbiddenException('Las pruebas de facturación están desactivadas.');
    }
    const { certificatePem, privateKeyPem } = readCredentials(settings);
    if (!certificatePem || !privateKeyPem) throw new BadRequestException('Falta el certificado de homologación.');
    return this.getOrRequestTicket(settings, { certificatePem, privateKeyPem }, false);
  }

  invoiceSettings(companyId: string) {
    return this.db.getDefaultClient().company_arca_settings.findUnique({ where: { company_id: companyId } });
  }

  private async getOrRequestTicket(settings: any, credentials: { certificatePem: string; privateKeyPem: string }, production = false): Promise<ArcaAccessTicket> {
    if (
      settings.access_ticket_ciphertext && settings.access_ticket_iv && settings.access_ticket_auth_tag
      && settings.access_ticket_expires_at && settings.access_ticket_expires_at.getTime() > Date.now() + 60_000
    ) {
      const raw = decryptArcaSecret({
        ciphertext: settings.access_ticket_ciphertext,
        iv: settings.access_ticket_iv,
        authTag: settings.access_ticket_auth_tag,
      });
      const ticket = JSON.parse(raw) as { token: string; sign: string };
      return { ...ticket, expiresAt: settings.access_ticket_expires_at };
    }

    const ticket = await this.homologation.requestAccessTicket(credentials.certificatePem, credentials.privateKeyPem, production);
    const encrypted = encryptArcaSecret(JSON.stringify({ token: ticket.token, sign: ticket.sign }));
    await this.store(production).update({
      where: { company_id: settings.company_id, certificate_serial: settings.certificate_serial },
      data: {
        access_ticket_ciphertext: encrypted.ciphertext,
        access_ticket_iv: encrypted.iv,
        access_ticket_auth_tag: encrypted.authTag,
        access_ticket_expires_at: ticket.expiresAt,
      },
    });
    return ticket;
  }

  async requireArcaAccess(userId: string, requireWrite = false) {
    const companyId = getCurrentCompanyId();
    if (!companyId) throw new BadRequestException('No se pudo determinar la empresa actual.');
    const membership = await this.db.getDefaultClient().company_users.findUnique({
      where: { company_id_user_id: { company_id: companyId, user_id: userId } },
      select: { company: { select: { deleted_at: true, tax_id: true, vat_condition: true } } },
    });
    if (!membership || membership.company.deleted_at) throw new ForbiddenException('No tenés acceso a esta empresa.');
    const arcaModule = await this.platformModules.getModule(companyId, 'ARCA');
    if (!arcaModule?.enabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'MODULE_NOT_AVAILABLE',
        message: 'El módulo ARCA no está habilitado para esta empresa.',
        module: 'ARCA',
        moduleState: arcaModule?.state ?? 'DISABLED',
        reason: arcaModule?.reason ?? 'Un administrador de plataforma debe habilitarlo para esta empresa.',
      });
    }
    if (requireWrite && arcaModule.readOnly) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'MODULE_READ_ONLY',
        message: 'El módulo ARCA está disponible únicamente para consulta.',
      });
    }
    const taxId = membership.company.tax_id?.replace(/[\s-]/g, '') ?? '';
    return { companyId, issuerCondition: membership.company.vat_condition, companyCuit: CUIT_PATTERN.test(taxId) ? taxId : null };
  }

  private toPublicSettings(settings: any, production = false) {
    const points = Array.isArray(settings?.available_point_sales)
      ? settings.available_point_sales as Array<{ number: number; emissionType: string }>
      : [];
    const pending = settings ? readCredentials(settings).pending : undefined;
    return {
      configured: Boolean(settings?.credentials_ciphertext && settings.certificate_serial),
      pending_certificate: Boolean(pending),
      pending_cuit: pending?.cuit ?? null,
      pending_alias: pending?.alias ?? null,
      issuer_cuit: settings?.issuer_cuit ?? null,
      environment: production ? 'PRODUCTION' : 'HOMOLOGATION',
      invoice_tests_enabled: !production && !!settings?.invoice_tests_enabled,
      point_of_sale: settings?.point_of_sale ?? null,
      certificate_subject: settings?.certificate_subject ?? null,
      certificate_serial: settings?.certificate_serial ?? null,
      certificate_valid_to: settings?.certificate_valid_to ?? null,
      points_of_sale: points,
      last_test_status: settings?.last_test_status ?? 'NOT_TESTED',
      last_test_message: settings?.last_test_message ?? null,
      last_tested_at: settings?.last_tested_at ?? null,
      simulation_enabled: !production && this.isSimulationEnabled(),
    };
  }

  private isSimulationEnabled() {
    return process.env.NODE_ENV !== 'production'
      && process.env.ARCA_HOMOLOGATION_MOCK_ENABLED?.trim().toLowerCase() === 'true';
  }
}
