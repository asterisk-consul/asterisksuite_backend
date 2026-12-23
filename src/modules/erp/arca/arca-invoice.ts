import { BadRequestException } from '@nestjs/common';
import type { FiscalValidationService } from '@/common/services/fiscal-validation.service';

interface InvoiceSource {
  date: Date;
  currency_code: string | null;
  total: unknown;
  total_taxes: unknown;
  exempt_amount: unknown;
  taxable_base: unknown;
  document_types: { letter_type: string | null; afip_code: string | null; requires_cae: boolean; is_electronic: boolean };
  business_parties: { tax_id: string | null; document_type: string | null; vat_condition: string | null; deleted_at: Date | null } | null;
  document_items: { products: { product_type: string } | null }[];
  document_taxes: { tax_rate: unknown; taxable_base: unknown; tax_amount: unknown; taxes: { tax_type: string } }[];
}

const vatIds = new Map([[0, 3], [10.5, 4], [21, 5], [27, 6], [5, 8], [2.5, 9]]);
const conditions = new Map([['RI', 1], ['RESPONSABLE_INSCRIPTO', 1], ['EX', 4], ['EXENTO', 4],
  ['CF', 5], ['CONSUMIDOR_FINAL', 5], ['MONO', 6], ['MONOTRIBUTO', 6]]);

function cents(value: unknown) {
  const amount = Math.round(Number(value) * 100);
  if (value == null || !Number.isSafeInteger(amount) || amount < 0) {
    throw new BadRequestException('Revisá los importes de la factura.');
  }
  return amount;
}

export function validCuit(value: string) {
  if (!/^\d{11}$/.test(value) || /^0+$/.test(value)) return false;
  const sum = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2].reduce((s, w, i) => s + w * Number(value[i]), 0);
  return (11 - sum % 11) % 11 === Number(value[10]);
}

export function prepareInvoice(doc: InvoiceSource, issuer: string, fiscal: FiscalValidationService) {
  const kind = doc.document_types;
  const letter = kind.letter_type;
  const type = Number(kind.afip_code);
  if (!kind.requires_cae || !kind.is_electronic || !letter || new Map([['A', 1], ['B', 6], ['C', 11]]).get(letter) !== type) {
    throw new BadRequestException('Se requiere una factura electrónica A, B o C con su código de ARCA.');
  }
  if (doc.currency_code !== 'ARS' || !doc.document_items.length || doc.document_items.some(i =>
    !i.products || !['RAW_MATERIAL', 'SEMI_FINISHED', 'FINISHED_PRODUCT'].includes(i.products.product_type))) {
    throw new BadRequestException('Esta prueba solo admite facturas de productos en pesos argentinos.');
  }
  const party = doc.business_parties;
  const vat = party?.vat_condition?.trim().toUpperCase().replace(/\s+/g, '_') ?? '';
  const condition = conditions.get(vat);
  if (!party || party.deleted_at || !condition || fiscal.getExpectedLetterType(issuer, vat) !== letter) {
    throw new BadRequestException('Revisá la letra y las condiciones de IVA de la empresa y el cliente.');
  }
  const recipient = party.tax_id?.replace(/[.\s-]/g, '') ?? '';
  const idType = party.document_type?.toUpperCase() || 'CUIT';
  const dni = condition === 5 && idType === 'DNI' && /^\d{7,8}$/.test(recipient) && Number(recipient) > 0;
  if (!dni && (idType !== 'CUIT' || !validCuit(recipient))) {
    throw new BadRequestException('El cliente necesita un CUIT válido o, si es consumidor final, un DNI.');
  }

  const total = cents(doc.total);
  const tax = cents(doc.total_taxes);
  const exempt = cents(doc.exempt_amount);
  const grouped = new Map<number, { id: number; base: number; amount: number }>();
  for (const row of doc.document_taxes) {
    const rate = Number(row.tax_rate);
    const id = vatIds.get(rate);
    if (!id || row.taxes.tax_type !== 'IVA' || type === 11) {
      throw new BadRequestException('Solo se admite IVA en facturas A o B y ningún impuesto discriminado en C.');
    }
    const group = grouped.get(id) ?? { id, base: 0, amount: 0 };
    const base = cents(row.taxable_base);
    const amount = cents(row.tax_amount);
    if (!base || Math.abs(Math.round(base * rate / 100) - amount) > 1) {
      throw new BadRequestException('La base y el IVA no coinciden con la alícuota de la factura.');
    }
    group.base += base;
    group.amount += amount;
    grouped.set(id, group);
  }
  const iva = [...grouped.values()].sort((a, b) => a.id - b.id);
  const net = type === 11 ? total : iva.reduce((sum, item) => sum + item.base, 0);
  const exemptAmount = type === 11 ? 0 : exempt;
  if (!total || (type !== 11 && doc.taxable_base != null && cents(doc.taxable_base) !== net)
    || tax !== iva.reduce((sum, item) => sum + item.amount, 0) || net + tax + exemptAmount !== total) {
    throw new BadRequestException('El neto, el IVA y el exento no coinciden con el total de la factura.');
  }
  return { type, letter, date: doc.date.toISOString().slice(0, 10).replace(/-/g, ''),
    recipient: String(Number(recipient)), docType: dni ? 96 : 80, condition, total, net, tax, exempt: exemptAmount, iva };
}

export type TestInvoice = ReturnType<typeof prepareInvoice> & { issuer: string; point: number; number: number };

export function invoiceXml(i: TestInvoice) {
  const money = (n: number) => (n / 100).toFixed(2);
  const vat = i.iva.map(v => `<ar:AlicIva><ar:Id>${v.id}</ar:Id><ar:BaseImp>${money(v.base)}</ar:BaseImp><ar:Importe>${money(v.amount)}</ar:Importe></ar:AlicIva>`).join('');
  return `<ar:FeCAEReq><ar:FeCabReq><ar:CantReg>1</ar:CantReg><ar:PtoVta>${i.point}</ar:PtoVta><ar:CbteTipo>${i.type}</ar:CbteTipo></ar:FeCabReq>
    <ar:FeDetReq><ar:FECAEDetRequest><ar:Concepto>1</ar:Concepto><ar:DocTipo>${i.docType}</ar:DocTipo><ar:DocNro>${i.recipient}</ar:DocNro>
    <ar:CbteDesde>${i.number}</ar:CbteDesde><ar:CbteHasta>${i.number}</ar:CbteHasta><ar:CbteFch>${i.date}</ar:CbteFch>
    <ar:ImpTotal>${money(i.total)}</ar:ImpTotal><ar:ImpTotConc>0</ar:ImpTotConc><ar:ImpNeto>${money(i.net)}</ar:ImpNeto>
    <ar:ImpOpEx>${money(i.exempt)}</ar:ImpOpEx><ar:ImpTrib>0</ar:ImpTrib><ar:ImpIVA>${money(i.tax)}</ar:ImpIVA>
    <ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz><ar:CondicionIVAReceptorId>${i.condition}</ar:CondicionIVAReceptorId>
    ${vat ? '<ar:Iva>' + vat + '</ar:Iva>' : ''}</ar:FECAEDetRequest></ar:FeDetReq></ar:FeCAEReq>`;
}
