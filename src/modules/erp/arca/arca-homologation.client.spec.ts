import { ArcaHomologationClient } from './arca-homologation.client';

describe('Conexión de homologación ARCA', () => {
  const client = new ArcaHomologationClient();
  const ticket = { token: 'test', sign: 'test', expiresAt: new Date('2099-01-01') };

  afterEach(() => { jest.restoreAllMocks(); });

  it('usa los servicios de producción solo cuando se solicita explícitamente', async () => {
    jest.spyOn(client as any, 'signLoginTicketRequest').mockResolvedValue('cms');
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<loginCmsReturn>&lt;token&gt;test&lt;/token&gt;&lt;sign&gt;test&lt;/sign&gt;&lt;expirationTime&gt;2099-01-01T00:00:00Z&lt;/expirationTime&gt;</loginCmsReturn>'))
      .mockResolvedValueOnce(new Response('<PtoVenta><Nro>2</Nro></PtoVenta>'));
    const result = await client.requestAccessTicket('cert', 'key', true);
    await client.getPointOfSales(result, '30123456789', true);
    expect(fetchMock.mock.calls[0][0]).toBe('https://wsaa.afip.gov.ar/ws/services/LoginCms');
    expect(fetchMock.mock.calls[1][0]).toBe('https://servicios1.afip.gov.ar/wsfev1/service.asmx');
  });

  it('envía LoginCms con la dirección y acción del WSDL y consulta puntos de venta en homologación', async () => {
    jest.spyOn(client as any, 'signLoginTicketRequest').mockResolvedValue('cms');
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<loginCmsReturn>&lt;token&gt;test&lt;/token&gt;&lt;sign&gt;test&lt;/sign&gt;&lt;expirationTime&gt;2099-01-01T00:00:00Z&lt;/expirationTime&gt;</loginCmsReturn>'))
      .mockResolvedValueOnce(new Response('<PtoVenta><Nro>1</Nro><EmisionTipo>CAE</EmisionTipo></PtoVenta>'));
    const result = await client.requestAccessTicket('cert', 'key');
    expect(result).toEqual(ticket);
    expect(fetchMock).toHaveBeenCalledWith('https://wsaahomo.afip.gov.ar/ws/services/LoginCms', expect.objectContaining({
      method: 'POST', redirect: 'error', headers: expect.objectContaining({ soapaction: '""' }),
    }));
    await expect(client.getPointOfSales(result, '30123456789')).resolves.toEqual([{ number: 1, emissionType: 'CAE' }]);
    expect(fetchMock.mock.calls[1][0]).toBe('https://wswhomo.afip.gov.ar/wsfev1/service.asmx');
  });

  it('identifica una falla DNS en WSAA sin exponer datos de la solicitud', async () => {
    jest.spyOn(client as any, 'signLoginTicketRequest').mockResolvedValue('cms');
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('privado', { cause: { code: 'ENOTFOUND' } }));
    await expect(client.requestAccessTicket('cert', 'key')).rejects.toMatchObject({
      status: 503, message: expect.stringMatching(/WSAA.*wsaahomo\.afip\.gov\.ar.*DNS/),
    });
  });

  it('distingue el tiempo de espera de WSFE de un rechazo del certificado', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('timeout', 'TimeoutError'));
    await expect(client.getPointOfSales(ticket, '30123456789')).rejects.toThrow(/WSFE.*tiempo de espera/);
  });

  it('consulta el catálogo y la numeración de producción sin solicitar CAE', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<FEParamGetTiposCbteResult><ResultGet><CbteTipo><Id>1</Id><Desc>Factura A</Desc></CbteTipo></ResultGet></FEParamGetTiposCbteResult>'))
      .mockResolvedValueOnce(new Response('<ar:FECompUltimoAutorizadoResult><ar:PtoVta>2</ar:PtoVta><ar:CbteTipo>1</ar:CbteTipo><ar:CbteNro>0</ar:CbteNro></ar:FECompUltimoAutorizadoResult>'));
    await expect(client.getVoucherTypes(ticket, '30123456789', true)).resolves.toEqual([{ label: 'Factura A', value: 1 }]);
    await expect(client.getLastAuthorized(ticket, '30123456789', true, 2, 1)).resolves.toEqual({
      point_of_sale: 2, voucher_type: 1, last_number: 0,
    });
    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe('https://servicios1.afip.gov.ar/wsfev1/service.asmx');
    expect(options?.headers).toMatchObject({ soapaction: '"http://ar.gov.afip.dif.FEV1/FECompUltimoAutorizado"' });
    expect(options?.body).toContain('<ar:PtoVta>2</ar:PtoVta><ar:CbteTipo>1</ar:CbteTipo>');
    expect(options?.body).not.toContain('FECAESolicitar');
  });

  it.each(['', '<CbteNro>-1</CbteNro>', '<CbteNro>abc</CbteNro>', '<CbteNro>100000000</CbteNro>'])(
    'rechaza la numeración inválida %s sin suponer que vale cero', async field => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
        '<FECompUltimoAutorizadoResult><PtoVta>2</PtoVta><CbteTipo>1</CbteTipo>' + field + '</FECompUltimoAutorizadoResult>'));
      await expect(client.getLastAuthorized(ticket, '30123456789', false, 2, 1)).rejects.toThrow('numeración válida');
    });

  it('rechaza otro punto de venta y conserva el error fiscal de ARCA', async () => {
    jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<FECompUltimoAutorizadoResult><PtoVta>3</PtoVta><CbteTipo>1</CbteTipo><CbteNro>23</CbteNro></FECompUltimoAutorizadoResult>'))
      .mockResolvedValueOnce(new Response('<Errors><Err><Code>11002</Code><Msg>PV no habilitado</Msg></Err></Errors>'));
    await expect(client.getLastAuthorized(ticket, '30123456789', false, 2, 1)).rejects.toThrow('numeración válida');
    await expect(client.getLastAuthorized(ticket, '30123456789', false, 2, 1)).rejects.toThrow('PV no habilitado');
  });
});
