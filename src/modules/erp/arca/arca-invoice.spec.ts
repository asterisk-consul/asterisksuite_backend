jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));
jest.mock('@/common/context/request-context.helpers', () => ({ getCurrentSchema: () => 'tenant_db' }));

import { FiscalValidationService } from '@/common/services/fiscal-validation.service';
import { ArcaHomologationClient } from './arca-homologation.client';
import { ArcaInvoiceService } from './arca-invoice.service';
import { invoiceXml, prepareInvoice } from './arca-invoice';

const fiscal = new FiscalValidationService({} as any);
const issuer = '20334114784';
const ticket = { token: 'token', sign: 'sign', expiresAt: new Date('2099-01-01') };
const doc = {
  date: new Date('2026-12-22'), currency_code: 'ARS', total: 121, total_taxes: 21, taxable_base: 100, exempt_amount: 0,
  document_types: { letter_type: 'B', afip_code: '06', requires_cae: true, is_electronic: true },
  business_parties: { vat_condition: 'CF', tax_id: '12345678', document_type: 'DNI', deleted_at: null },
  document_items: [{ products: { product_type: 'FINISHED_PRODUCT' } }],
  document_taxes: [{ tax_rate: 21, taxable_base: 100, tax_amount: 21, taxes: { tax_type: 'IVA' } }],
};
const invoice = { ...prepareInvoice(doc, 'RI', fiscal), issuer, point: 2, number: 7 };
const header = '<PtoVta>2</PtoVta><CbteTipo>6</CbteTipo>';
const detail = '<Concepto>1</Concepto><DocTipo>96</DocTipo><DocNro>12345678</DocNro><CbteDesde>7</CbteDesde><CbteHasta>7</CbteHasta><CbteFch>20261222</CbteFch><Resultado>A</Resultado>';
const approved = `<FECAESolicitarResult><FeCabResp>${header}<Resultado>A</Resultado></FeCabResp><FeDetResp>
  <FECAEDetResponse>${detail}<CAE>12345678901234</CAE><CAEFchVto>20270101</CAEFchVto></FECAEDetResponse></FeDetResp></FECAESolicitarResult>`;
const consulted = `<FECompConsultarResult><ResultGet>${header}${detail}<CodAutorizacion>12345678901234</CodAutorizacion><FchVto>20270101</FchVto>
  <EmisionTipo>CAE</EmisionTipo><MonId>PES</MonId><MonCotiz>1</MonCotiz><ImpTotal>121</ImpTotal><ImpNeto>100</ImpNeto><ImpIVA>21</ImpIVA><ImpOpEx>0</ImpOpEx>
  <ImpTrib>0</ImpTrib><ImpTotConc>0</ImpTotConc><Iva><AlicIva><Id>5</Id><BaseImp>100</BaseImp><Importe>21</Importe></AlicIva></Iva></ResultGet></FECompConsultarResult>`;

describe('Factura electrónica de homologación', () => {
  afterEach(() => jest.restoreAllMocks());

  it('prepara A con CUIT, B con DNI y C sin IVA discriminado', () => {
    const a = prepareInvoice({ ...doc, document_types: { ...doc.document_types, letter_type: 'A', afip_code: '01' },
      business_parties: { ...doc.business_parties, vat_condition: 'MONO', tax_id: issuer, document_type: 'CUIT' } }, 'RI', fiscal);
    expect(a).toMatchObject({ type: 1, docType: 80, condition: 6, net: 10000, tax: 2100 });
    expect(invoice).toMatchObject({ type: 6, docType: 96, condition: 5, iva: [{ id: 5, base: 10000, amount: 2100 }] });
    const c = prepareInvoice({ ...doc, document_types: { ...doc.document_types, letter_type: 'C', afip_code: '11' },
      total_taxes: 0, taxable_base: 121, document_taxes: [] }, 'MONO', fiscal);
    expect(c.net).toBe(12100);
    expect(invoiceXml({ ...invoice, ...c })).not.toContain('<ar:Iva>');
  });

  it('bloquea tipos internos, IVA inconsistente, servicios, moneda extranjera y letra incorrecta', () => {
    expect(() => prepareInvoice({ ...doc, document_types: { ...doc.document_types, requires_cae: false } }, 'RI', fiscal)).toThrow();
    expect(() => prepareInvoice({ ...doc, total: 125 }, 'RI', fiscal)).toThrow(/total/);
    expect(() => prepareInvoice({ ...doc, document_items: [{ products: { product_type: 'SERVICE' } }] }, 'RI', fiscal)).toThrow(/productos/);
    expect(() => prepareInvoice({ ...doc, currency_code: 'USD' }, 'RI', fiscal)).toThrow(/pesos/);
    expect(() => prepareInvoice(doc, 'MONO', fiscal)).toThrow(/letra/);
  });

  it('solicita en homologación y comprueba número, receptor y vencimiento', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(approved))
      .mockResolvedValueOnce(new Response(approved.replace('20270101', '20270230')))
      .mockResolvedValueOnce(new Response(approved.replace('12345678</DocNro>', '12345679</DocNro>')));
    const client = new ArcaHomologationClient();
    await expect(client.testInvoice(ticket, invoice, false)).resolves.toMatchObject({ status: 'APPROVED', cae: '12345678901234' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://wswhomo.afip.gov.ar/wsfev1/service.asmx');
    expect(fetchMock.mock.calls[0][1]?.body).toContain('<ar:ImpTotal>121.00</ar:ImpTotal>');
    await expect(client.testInvoice(ticket, invoice, false)).rejects.toThrow(/verificar/);
    await expect(client.testInvoice(ticket, invoice, false)).rejects.toThrow(/verificar/);
  });

  it('distingue un rechazo explícito de una consulta con importes distintos', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(
      '<FECAESolicitarResult><FeCabResp><Resultado>R</Resultado></FeCabResp><Errors><Err><Msg>Fecha incorrecta</Msg></Err></Errors></FECAESolicitarResult>',
    )).mockResolvedValueOnce(new Response(consulted.replace('121', '122')));
    const client = new ArcaHomologationClient();
    await expect(client.testInvoice(ticket, invoice, false)).resolves.toMatchObject({ status: 'REJECTED', message: 'Fecha incorrecta' });
    await expect(client.testInvoice(ticket, invoice, true)).rejects.toThrow(/verificar/);
  });

  function fixture() {
    let record: any = null;
    const tests = {
      findUnique: jest.fn(async () => record),
      findUniqueOrThrow: jest.fn(async () => record),
      create: jest.fn(async ({ data }) => { record = data; }),
      updateMany: jest.fn(async ({ data }) => { record = { ...record, ...data }; return { count: 1 }; }),
    };
    const db = { getDefaultClient: () => ({ arca_invoice_tests: tests }),
      getClientForCurrentContext: () => ({ documents: { findFirst: async () => doc } }) };
    const settings = {
      requireArcaAccess: jest.fn(async () => ({ companyId: 'company', companyCuit: issuer, issuerCondition: 'RI' })),
      invoiceSettings: jest.fn(async () => ({ invoice_tests_enabled: true, issuer_cuit: issuer, environment: 'HOMOLOGATION',
        certificate_serial: 'cert', certificate_valid_to: new Date('2099-01-01'), last_test_status: 'READY',
        point_of_sale: 2, available_point_sales: [{ number: 2 }] })),
      invoiceTicket: jest.fn(async () => ticket),
    };
    const client = new ArcaHomologationClient();
    const last = jest.spyOn(client, 'getLastAuthorized').mockResolvedValue({ last_number: 6, point_of_sale: 2, voucher_type: 6 });
    return { service: new ArcaInvoiceService(db as any, settings as any, client, fiscal), settings, tests, last };
  }

  it('no transmite sin permiso del módulo, sin activación o si la vista previa cambió', async () => {
    const { service, settings } = fixture();
    settings.requireArcaAccess.mockRejectedValueOnce(new Error('Solo lectura'));
    await expect(service.authorize('u', 'd', '', 'submit')).rejects.toThrow(/Solo lectura/);
    settings.invoiceSettings.mockResolvedValueOnce({ invoice_tests_enabled: false } as any);
    await expect(service.preview('u', 'd')).resolves.toEqual({ enabled: false });
    await expect(service.authorize('u', 'd', 'anterior', 'submit')).rejects.toThrow(/cambió/);
    expect(settings.invoiceTicket).not.toHaveBeenCalled();
  });

  it('reserva una sola vez, recupera un corte por consulta y conserva el CAE al repetir', async () => {
    const { service, tests, last } = fixture();
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('corte')).mockResolvedValueOnce(new Response(consulted));
    const { hash } = await service.preview('u', 'd');
    expect(hash).toBeTruthy();
    await expect(service.authorize('u', 'd', hash!, 'submit')).resolves.toMatchObject({ status: 'PENDING', number: 7 });
    await expect(service.authorize('u', 'd', hash!, 'submit')).rejects.toThrow(/Actualizá/);
    await expect(service.authorize('u', 'd', hash!, 'consult')).resolves.toMatchObject({ status: 'APPROVED' });
    await expect(service.authorize('u', 'd', hash!, 'submit')).resolves.toMatchObject({ cae: '12345678901234' });
    expect(fetchMock.mock.calls[1][1]?.body).toContain('<ar:FECompConsultar>');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(last).toHaveBeenCalledWith(ticket, issuer, false, 2, 6);
    expect(last).toHaveBeenCalledTimes(1);
    expect(tests.create).toHaveBeenCalledTimes(1);
  });

  it('rechaza una consulta de otro desglose de IVA aunque coincida el total', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(consulted.replace('<Id>5</Id>', '<Id>4</Id>')));
    await expect(new ArcaHomologationClient().testInvoice(ticket, invoice, true)).rejects.toThrow(/verificar/);
  });

  it('no envía si otro proceso ya reservó el número', async () => {
    const { service, tests } = fixture();
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No debe llamar a WSFE'));
    const { hash } = await service.preview('u', 'd');
    tests.create.mockRejectedValueOnce({ code: 'P2002' });
    await expect(service.authorize('u', 'd', hash!, 'submit')).rejects.toThrow(/en curso/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
