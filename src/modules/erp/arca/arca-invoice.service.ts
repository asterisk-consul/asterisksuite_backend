import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { getCurrentSchema } from '@/common/context/request-context.helpers';
import { FiscalValidationService } from '@/common/services/fiscal-validation.service';
import { PrismaService } from '@/prisma/prisma.service';
import { ArcaHomologationClient } from './arca-homologation.client';
import { ArcaSettingsService } from './arca-settings.service';
import { prepareInvoice, validCuit } from './arca-invoice';

type Settings = NonNullable<Awaited<ReturnType<ArcaSettingsService['invoiceSettings']>>>;
const resultFields = {
  status: true, issuer_cuit: true, point_of_sale: true, voucher_type: true, number: true,
  cae: true, expires_at: true, message: true, request_hash: true,
} as const;

function checkSettings(settings: Settings, companyCuit: string | null) {
  const point = settings.point_of_sale;
  if (settings.environment !== 'HOMOLOGATION' || !settings.certificate_serial
    || !settings.certificate_valid_to || settings.certificate_valid_to.getTime() <= Date.now()
    || settings.last_test_status !== 'READY' || !point || point < 1 || point > 99998
    || !Array.isArray(settings.available_point_sales)
    || !settings.available_point_sales.some(p => p && typeof p === 'object' && 'number' in p && p.number === point
      && (!('emissionType' in p) || p.emissionType !== 'CAEA'))) {
    throw new BadRequestException('Probá la conexión de homologación y guardá un punto de venta habilitado.');
  }
  if (companyCuit !== settings.issuer_cuit || !validCuit(settings.issuer_cuit)) {
    throw new BadRequestException('El CUIT emisor de homologación debe coincidir con el CUIT válido de la empresa.');
  }
  return point;
}

@Injectable()
export class ArcaInvoiceService {
  constructor(private readonly db: PrismaService, private readonly settings: ArcaSettingsService,
    private readonly client: ArcaHomologationClient, private readonly fiscal: FiscalValidationService) {}

  async enable(userId: string, enabled: boolean) {
    const { companyId, companyCuit } = await this.settings.requireArcaAccess(userId, true);
    const settings = await this.settings.invoiceSettings(companyId);
    if (!settings) throw new BadRequestException('Configurá la conexión de homologación.');
    if (enabled) checkSettings(settings, companyCuit);
    const changed = await this.db.getDefaultClient().company_arca_settings.updateMany({
      where: { company_id: companyId, updated_at: settings.updated_at, environment: 'HOMOLOGATION' },
      data: { invoice_tests_enabled: enabled, configured_by: userId },
    });
    if (!changed.count) throw new ConflictException('Cambió la configuración. Actualizá la página.');
    return this.settings.getSettings(userId, false);
  }

  private async load(userId: string, id: string, write: boolean) {
    const schema = getCurrentSchema();
    if (!schema || schema === 'public') throw new ForbiddenException('Elegí una empresa para realizar la prueba.');
    const { companyId, companyCuit, issuerCondition } = await this.settings.requireArcaAccess(userId, write);
    const settings = await this.settings.invoiceSettings(companyId);
    if (!settings?.invoice_tests_enabled) return null;
    const key = { company_id: companyId, document_id: id };
    const existing = await this.db.getDefaultClient().arca_invoice_tests.findUnique({
      where: { company_id_document_id: key }, select: resultFields,
    });
    const doc = await this.db.getClientForCurrentContext().documents.findFirst({
      where: { id, status: 2, deleted_at: null, document_types: { category: 'INVOICE', direction: 1 } },
      select: {
        date: true, total: true, taxable_base: true, total_taxes: true, exempt_amount: true, currency_code: true,
        document_types: { select: { afip_code: true, letter_type: true, requires_cae: true, is_electronic: true } },
        business_parties: { select: { tax_id: true, document_type: true, vat_condition: true, deleted_at: true } },
        document_items: { where: { deleted_at: null }, select: { products: { select: { product_type: true } } } },
        document_taxes: { where: { deleted_at: null }, select: {
          tax_rate: true, taxable_base: true, tax_amount: true, taxes: { select: { tax_type: true } },
        } },
      },
    });
    if (!doc) throw new NotFoundException('Se necesita una factura de venta confirmada.');
    try {
      const point = checkSettings(settings, companyCuit);
      const invoice = { ...prepareInvoice(doc, issuerCondition ?? '', this.fiscal), issuer: settings.issuer_cuit, point };
      const hash = createHash('sha256').update(JSON.stringify({ ...key, invoice })).digest('hex');
      if (existing && existing.status !== 'REJECTED' && existing.request_hash !== hash) {
        throw new BadRequestException('Los datos actuales difieren de la prueba guardada. Revisá la factura, el receptor y el punto de venta.');
      }
      return { key, existing, settings, invoice, hash, error: null };
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      return { key, existing, settings, invoice: null, hash: null, error: error.message };
    }
  }

  async preview(userId: string, id: string) {
    const data = await this.load(userId, id, false);
    if (!data) return { enabled: false };
    const { invoice, hash, existing, error } = data;
    return { enabled: true, result: existing, error, hash, preview: invoice && {
      issuer: invoice.issuer, point: invoice.point, letter: invoice.letter,
      recipient: invoice.recipient, total: invoice.total / 100, tax: invoice.tax / 100,
    } };
  }

  async authorize(userId: string, id: string, expectedHash: string, action: 'submit' | 'consult') {
    const data = await this.load(userId, id, true);
    if (!data) throw new ForbiddenException('Las pruebas de facturación están desactivadas.');
    const { key, existing, settings, invoice, hash, error } = data;
    if (existing?.status === 'APPROVED') return existing;
    if (!invoice || !hash) throw new BadRequestException(error ?? 'No se pudo validar la factura.');
    if (hash !== expectedHash) throw new ConflictException('La factura o el punto de venta cambió. Actualizá la vista previa.');
    const pending = existing?.status === 'PENDING';
    if (pending !== (action === 'consult')) throw new ConflictException('Actualizá el estado de la prueba antes de continuar.');
    const ticket = await this.settings.invoiceTicket(settings);
    const tests = this.db.getDefaultClient().arca_invoice_tests;
    let number: number;
    if (pending) {
      number = existing.number;
    } else {
      const last = await this.client.getLastAuthorized(ticket, invoice.issuer, false, invoice.point, invoice.type);
      number = last.last_number + 1;
      if (!Number.isSafeInteger(number) || number < 1 || number > 99999999) throw new BadRequestException('Numeración de ARCA inválida.');
      const record = {
        ...key, issuer_cuit: invoice.issuer, point_of_sale: invoice.point, voucher_type: invoice.type,
        number, reservation: [invoice.issuer, invoice.point, invoice.type, number].join(':'),
        request_hash: hash, status: 'PENDING', created_by: userId, created_at: new Date(), message: null,
      };
      // La reserva se confirma antes de llamar a WSFE, sin mantener abierta una transacción durante la red.
      try {
        if (existing) {
          const updated = await tests.updateMany({ where: { ...key, status: 'REJECTED' }, data: record });
          if (!updated.count) throw new ConflictException('Ya se inició otra prueba. Actualizá el estado.');
        } else {
          await tests.create({ data: record });
        }
      } catch (e) {
        if (e?.code === 'P2002') throw new ConflictException('La factura o el número ya tiene una prueba en curso. Actualizá el estado.');
        throw e;
      }
    }
    let response: Awaited<ReturnType<ArcaHomologationClient['testInvoice']>>;
    try {
      response = await this.client.testInvoice(ticket, { ...invoice, number }, pending);
    } catch (e) {
      // Un corte de red no prueba que ARCA haya rechazado la solicitud.
      const reason = e instanceof HttpException ? e.message : 'Respuesta incompleta de ARCA.';
      await tests.updateMany({
        where: { ...key, status: 'PENDING', request_hash: hash, number },
        data: { message: reason.slice(0, 500) + ' Consultá el resultado antes de continuar.' },
      });
      return tests.findUniqueOrThrow({ where: { company_id_document_id: key }, select: resultFields });
    }
    await tests.updateMany({
      where: { ...key, status: 'PENDING', request_hash: hash, number },
      data: { ...response, ...(response.status === 'REJECTED' && { reservation: null }) },
    });
    return tests.findUniqueOrThrow({ where: { company_id_document_id: key }, select: resultFields });
  }
}
