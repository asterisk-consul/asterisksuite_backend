import { DocumentsSalesService } from './documents_sales.services';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('@/generated/prisma/client', () => ({ Prisma: {} }));
jest.mock('../documents/dto/create-document.dto', () => ({ CreateDocumentDto: class {} }));
jest.mock('../documents/dto/update-document.dto', () => ({ UpdateDocumentDto: class {} }));
jest.mock('./documents-sales-totals.service', () => ({ DocumentsSalesTotalsService: class {} }));
jest.mock('../current-accounts/current-accounts.service', () => ({ CurrentAccountsService: class {} }));
jest.mock('../tax-engine/services/tax-resolution.service', () => ({ TaxResolutionService: class {} }));
jest.mock('../tax-engine/services/tax-calculation.service', () => ({ TaxCalculationService: class {} }));
jest.mock('../currencies/currency-conversion.service', () => ({ CurrencyConversionService: class {} }));
jest.mock('@/common/services/fiscal-validation.service', () => ({ FiscalValidationService: class {} }));
jest.mock('../pricing/product-party-pricing/product-party-pricing.service', () => ({ ProductPartyPricingService: class {} }));

describe('Creator visibility after sales document conversion', () => {
  const actor = 'seller-user';
  let service: DocumentsSalesService;
  let prisma: any;
  let source: any;
  let saved: any;
  let taxResolution: any;
  let taxCalculation: any;

  beforeEach(() => {
    source = {
      id: 'source', created_by: 'another-user', status: 2, number: 1,
      party_id: 'customer', currency_code: 'ARS', document_types: { category: 'ORDER', direction: 1 },
      document_items: [{ id: 'item', product_id: 'product', quantity: 2, unit_price: 10, price: 20 }],
    };
    prisma = {
      sales_flow_settings: { upsert: jest.fn().mockResolvedValue({ accounting_basis: 'ORDER_THEN_INVOICE' }) },
      document_types: { findFirst: jest.fn().mockResolvedValue({
        id: 'target-type',
        category: 'INVOICE',
        direction: 1,
        letter_type: 'A',
        calculates_taxes: true,
        document_sequences: null,
      }) },
      documents: {
        create: jest.fn(async ({ data }) => { saved = { ...data, id: 'child', assigned_to: null }; return saved; }),
        update: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      document_items: { update: jest.fn(), findMany: jest.fn().mockResolvedValue(source.document_items) },
      document_taxes: { createMany: jest.fn() },
      $queryRaw: jest.fn(async () => [{ status: source.status, party_id: source.party_id }]),
      $transaction: jest.fn(async callback => callback(prisma)),
    };
    taxResolution = {
      resolve: jest.fn().mockResolvedValue({ productTaxes: new Map(), operationTaxes: [], settings: {} }),
    };
    taxCalculation = {
      calculateWithCommercialAdjustments: jest.fn().mockReturnValue({
        calculation: {
          document: {
            items: [{
              productId: 'product', quantity: 1, unitPrice: 10, price: 10,
              exemptAmount: 0, taxableBase: 10, totalTaxes: 2.1, total: 12.1,
              taxes: [{ tax_id: 'vat', rate: 21, amount: 2.1, taxableBase: 10, isIncludedInPrice: false }],
            }],
            documentTaxes: [{ tax_id: 'vat', rate: 21, taxableBase: 10, amount: 2.1 }],
            subtotal: 10, exemptAmount: 0, taxableBase: 10, totalTaxes: 2.1, total: 12.1,
          },
        },
        adjustments: [],
        originalSubtotal: 10,
      }),
    };
    service = new DocumentsSalesService(
      { getClientForCurrentContext: () => prisma } as any,
      { calculate: () => ({ subtotal: 20, exempt_amount: 0, taxable_base: 20, total_taxes: 0, total: 20 }) } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    (service as any).commercialFlow = { createForOrder: jest.fn(), inheritFromParent: jest.fn() };
    (service as any).notifications = { createDocumentActivity: jest.fn() };
    (service as any).taxResolution = taxResolution;
    (service as any).taxCalculation = taxCalculation;
    (service as any).conversionService = { getBaseCurrency: jest.fn().mockResolvedValue({ code: 'ARS' }) };
    (service as any).fiscalValidation = { resolveFiscalContext: jest.fn().mockResolvedValue({}) };
    jest.spyOn(service, 'findOne').mockImplementation(async id => id === 'source' ? source : saved);
    jest.spyOn(service as any, 'resolveSequence').mockResolvedValue(null);
    jest.spyOn(service as any, 'getNextNumber').mockResolvedValue(2);
    jest.spyOn(service as any, 'persistItems').mockResolvedValue(undefined);
  });

  describe('OV y luego factura', () => {
    const addEntry = jest.fn();

    beforeEach(() => {
      addEntry.mockClear();
      (service as any).currentAccountsService = { addEntry };
      prisma.current_account_entries = { findFirst: jest.fn().mockResolvedValue(null) };
      saved = {
        id: 'child', number: 7, status: 0, party_id: source.party_id, currency_code: 'ARS',
        document_types: { category: 'INVOICE', direction: 1 }, document_items: source.document_items,
        total: { toNumber: () => 2210 },
      };
      prisma.documents.findUnique = jest.fn().mockResolvedValue(saved);
    });

    it.each(['directa', 'con OV sin deuda', 'con factura de origen'])('solo debita la factura %s', async origin => {
      if (origin !== 'directa') {
        saved.parent_document_id = source.id;
        saved.parent_document = origin === 'con OV sin deuda' ? source : { document_types: { category: 'INVOICE' } };
      }
      await service.confirm(saved.id, actor);
      expect(addEntry).toHaveBeenCalledTimes(1);
      expect(addEntry).toHaveBeenCalledWith(expect.objectContaining({
        type: 'INVOICE', reference_type: 'document', amount: 2210,
      }), actor, prisma);
    });

    it.each([[0, 2210], [2000, 210], [2210, 0]])('limita el crédito a la deuda pendiente tras reemplazar %i', async (used, credit) => {
      saved.parent_document_id = source.id;
      saved.parent_document = source;
      prisma.current_account_entries.findFirst.mockResolvedValue({
        current_account_id: 'account', currency_code: 'ARS',
        amount: { minus: (n: string) => ({ toNumber: () => 2210 - Number(n) }) },
      });
      prisma.$queryRaw.mockResolvedValue([{ status: 2, party_id: source.party_id, amount: String(used) }]);
      await service.confirm(saved.id, actor);
      expect(addEntry).toHaveBeenCalledTimes(credit ? 2 : 1);
      if (credit) expect(addEntry).toHaveBeenNthCalledWith(1, expect.objectContaining({
        type: 'CREDIT_NOTE', reference_type: 'order_invoice_replacement', amount: credit,
      }), actor, prisma);
      expect(addEntry).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'INVOICE', amount: 2210 }), actor, prisma);
    });

    it.each([7, 8])('rechaza una OV cerrada o cancelada (estado %i) incluso si ya había borrador', async status => {
      source.status = status;
      saved.parent_document_id = source.id;
      saved.parent_document = source;
      await expect(service.partialInvoice(source.id, [{ document_item_id: 'item', quantity: 1 }], actor)).rejects.toThrow('activa');
      await expect(service.confirm(saved.id, actor)).rejects.toThrow('activa');
      expect(addEntry).not.toHaveBeenCalled();
    });

    it('retira los movimientos y recalcula las cantidades de la OV al anular una factura', async () => {
      saved.status = 2;
      saved.parent_document_id = source.id;
      saved.parent_document = source;
      saved.commercial_operation_id = 'operation';
      prisma.payment_documents = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.$executeRaw = jest.fn();
      const removeDocumentEffects = jest.fn();
      const refresh = jest.fn();
      (service as any).currentAccountsService = { removeDocumentEffects };
      (service as any).commercialFlow = { refresh };
      await service.cancel(saved.id, actor);
      expect(removeDocumentEffects).toHaveBeenCalledWith(saved.id, actor, prisma);
      expect(prisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), source.id, source.id);
      expect(refresh).toHaveBeenCalledWith('operation', prisma);
    });
  });

  it.each(['accept', 'deliver', 'partialDeliver', 'partialInvoice'] as const)(
    '%s preserves the authenticated creator needed by the seller list', async method => {
      if (method === 'accept') source.document_types.category = 'QUOTE';
      const result = method === 'accept' || method === 'deliver'
        ? await service[method]('source', actor)
        : await service[method]('source', [{ document_item_id: 'item', quantity: 1 }], actor);

      expect(result.created_by).toBe(actor);
      expect(result.parent_document_id).toBe(source.id);
      expect(source.created_by).toBe('another-user');

      // Exercise the real list method: the generated row must satisfy its ownership clause.
      await service.findAll(undefined, undefined, undefined, 1, actor);
      const filter = prisma.documents.findMany.mock.calls[0][0].where;
      expect(filter.AND[0].OR.some((clause: Record<string, unknown>) =>
        Object.entries(clause).every(([key, value]) => result[key] === value),
      )).toBe(true);

      await service.findAll(undefined, undefined, undefined, 1, 'different-seller');
      const otherFilter = prisma.documents.findMany.mock.calls[1][0].where;
      expect(otherFilter.AND[0].OR.some((clause: Record<string, unknown>) =>
        Object.entries(clause).every(([key, value]) => result[key] === value),
      )).toBe(false);

      await service.findAll(undefined, undefined, undefined, 1);
      expect(prisma.documents.findMany.mock.calls[2][0].where.AND).toBeUndefined();
    },
  );

  it('transfers commercial adjustments and prorates fixed amounts for partial documents', () => {
    const sourceWithAdjustment = {
      document_items: [{ quantity: 2, original_unit_price: 100, discount_percentage: 0 }],
      commercial_adjustments: [{
        concept: 'Bonificación', value_type: 'AMOUNT', basis: 'NET', value: 20,
        base_amount: 200, calculated_amount: 20, net_discount: 20, tax_reduction: 0, total_reduction: 20,
      }],
    };

    const carried = (service as any).carryCommercialAdjustments(sourceWithAdjustment, { accepts_commercial_adjustments: true }, [
      { quantity: 1, original_unit_price: 100, unit_price: 100 } as any,
    ]);

    expect(carried.adjustments[0].value).toBe(10);
    expect(carried.adjustments[0].total_reduction).toBe(10);
    expect(carried.totalReduction).toBe(10);
  });

  it('does not silently drop adjustments when the destination type rejects them', () => {
    const sourceWithAdjustment = {
      document_items: [{ quantity: 1, original_unit_price: 100 }],
      commercial_adjustments: [{ concept: 'Bonificación', value_type: 'PERCENTAGE', value: 10 }],
    };

    expect(() => (service as any).carryCommercialAdjustments(
      sourceWithAdjustment,
      { accepts_commercial_adjustments: false },
      [{ quantity: 1, original_unit_price: 100, unit_price: 100 }],
    )).toThrow('El documento de destino no acepta los conceptos comerciales');
  });

  it('recalculates taxes with the invoice document type when invoicing an order', async () => {
    await service.partialInvoice('source', [{ document_item_id: 'item', quantity: 1 }], actor);

    expect(taxResolution.resolve).toHaveBeenCalledWith(expect.objectContaining({
      documentTypeId: 'target-type',
      operationType: 'SALE',
    }));
    expect(prisma.documents.create.mock.calls[0][0].data.total_taxes).toBe(2.1);
    expect(prisma.documents.create.mock.calls[0][0].data.total).toBe(12.1);
    expect(prisma.document_taxes.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ tax_id: 'vat', tax_amount: 2.1, is_manual: false })],
    });
  });

  it('excludes only the cancellation status that belongs to each sales category', async () => {
    await service.findAll(undefined, undefined, ['QUOTE', 'ORDER', 'REMITO'], 1, undefined, undefined, false, undefined, undefined, undefined, undefined, undefined, true);

    expect(prisma.documents.findMany.mock.calls[0][0].where.AND).toEqual([
      { NOT: { document_types: { category: 'QUOTE' }, status: 6 } },
      { NOT: { document_types: { category: 'ORDER' }, status: 8 } },
      { NOT: { document_types: { category: 'REMITO' }, status: 3 } },
    ]);
  });
});
