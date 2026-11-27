import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';

export interface FiscalContextResult {
  issuerVatCondition: string;
  partnerVatCondition: string;
}

@Injectable()
export class FiscalValidationService {
  constructor(private readonly db: PrismaService) {}

  private normalizeVatCondition(condition: string): string {
    const normalized = condition.trim().toUpperCase().replace(/\s+/g, '_');
    const aliases: Record<string, string> = {
      RI: 'RESPONSABLE_INSCRIPTO',
      RESPONSABLE_INSCRIPTO: 'RESPONSABLE_INSCRIPTO',
      MONO: 'MONOTRIBUTO',
      MONOTRIBUTO: 'MONOTRIBUTO',
      CF: 'CONSUMIDOR_FINAL',
      CONSUMIDOR_FINAL: 'CONSUMIDOR_FINAL',
      EX: 'EXENTO',
      EXENTO: 'EXENTO',
    };
    return aliases[normalized] ?? normalized;
  }

  getValidLetterTypes(issuerCondition: string): string[] {
    const issuer = this.normalizeVatCondition(issuerCondition);
    if (issuer === 'RESPONSABLE_INSCRIPTO') return ['A', 'B'];
    if (issuer === 'MONOTRIBUTO' || issuer === 'EXENTO') return ['C'];
    return [];
  }

  /**
   * Matriz emisor × receptor → letra esperada.
   * RI + RI/Monotributo → A
   * RI + Consumidor final/Exento → B
   * Mono/Exento + * → C
   */
  getExpectedLetterType(issuer: string, partner: string): string | null {
    const issuerCondition = this.normalizeVatCondition(issuer);
    const receiverCondition = this.normalizeVatCondition(partner);
    if (issuerCondition === 'MONOTRIBUTO' || issuerCondition === 'EXENTO') return 'C';
    if (issuerCondition !== 'RESPONSABLE_INSCRIPTO') return null;
    if (receiverCondition === 'RESPONSABLE_INSCRIPTO' || receiverCondition === 'MONOTRIBUTO') return 'A';
    if (receiverCondition === 'CONSUMIDOR_FINAL' || receiverCondition === 'EXENTO') return 'B';
    return null;
  }

  /**
   * Resuelve y valida el contexto fiscal para documentos con letter_type (facturas).
   *
   * - SALE:    emisor = company, receptor = partner
   * - PURCHASE: emisor = partner, receptor = company
   *
   * Si no hay letter_type (presupuestos, órdenes, remitos), retorna sin validar.
   * Si no hay party_id, retorna solo la condición del emisor.
   */
  async resolveFiscalContext(params: {
    direction: 'SALE' | 'PURCHASE';
    partyId?: string;
    documentLetterType?: string;
  }): Promise<FiscalContextResult> {
    const { direction, partyId, documentLetterType } = params;

    const company = await this.db.getDefaultClient().companies.findUnique({
      where: { id: getCurrentCompanyId() ?? '' },
      select: { vat_condition: true },
    });

    const issuerVatCondition = company?.vat_condition ?? '';

    if (!partyId || !documentLetterType) {
      return { issuerVatCondition, partnerVatCondition: '' };
    }

    const partner = await this.db
      .getClientForCurrentContext()
      .business_parties.findUnique({
        where: { id: partyId },
        select: { vat_condition: true, name: true },
      });

    if (!partner?.vat_condition) {
      const role = direction === 'SALE' ? 'cliente' : 'proveedor';
      throw new BadRequestException(
        `El ${role} "${partner?.name ?? partyId}" no tiene condición fiscal (IVA) asignada. ` +
          `Asigne una condición fiscal antes de crear un comprobante.`,
      );
    }

    const partnerVatCondition = partner.vat_condition;

    const issuerForValidation =
      direction === 'SALE' ? issuerVatCondition : partnerVatCondition;
    const partnerForValidation =
      direction === 'SALE' ? partnerVatCondition : issuerVatCondition;

    const expectedLetter = this.getExpectedLetterType(
      issuerForValidation,
      partnerForValidation,
    );
    if (expectedLetter && documentLetterType !== expectedLetter) {
      const issuerLabel =
        direction === 'SALE' ? 'emisor' : 'emisor (proveedor)';
      const partnerLabel =
        direction === 'SALE' ? 'receptor' : 'receptor (empresa)';
      throw new BadRequestException(
        `Para ${issuerLabel} "${issuerForValidation}" y ${partnerLabel} "${partnerForValidation}", ` +
          `el comprobante debe ser letra ${expectedLetter} (usó letra ${documentLetterType}).`,
      );
    }

    return { issuerVatCondition, partnerVatCondition };
  }
}
