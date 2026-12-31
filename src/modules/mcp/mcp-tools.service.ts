import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { PrismaService } from '@/prisma/prisma.service';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { DocumentAccessService } from '@/access-control/services/document-access.service';
import { DocumentsSalesService } from '@/modules/erp/documents-sales/documents_sales.services';
import { DocumentsPurchasesService } from '@/modules/erp/documents-purchases/documents_purchases.service';
import { TasksService } from '@/modules/erp/tasks/tasks.service';
import { TaskPriorityDto } from '@/modules/erp/tasks/dto/task.dto';
import { FilesService } from '@/modules/logistica/media/files/files.service';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { BusinessPartiesService } from '@/modules/master-data/business-parties/business-parties.service';
import { PartyContactsService } from '@/modules/master-data/contacts/contacts.service';
import { LocationsService } from '@/modules/master-data/locations/locations.service';
import { BankAccountsService } from '@/modules/erp/bank-accounts/bank-accounts.service';
import { CashBoxesService } from '@/modules/logistica/cash-boxes/cash-boxes.service';
import { CashBoxMovementsService } from '@/modules/logistica/cash-box-movements/cash-box-movements.service';
import { TaskRecurrenceService } from '@/modules/erp/tasks/task-recurrence.service';
import { TaskErpLinksService } from '@/modules/erp/tasks/task-erp-links.service';
import { ProductsService } from '@/modules/master-data/products/products.service';
import { PaymentsService } from '@/modules/erp/payments/payments.service';
import { AdvanceAssistanceService } from '@/modules/erp/payments/advance-assistance.service';
import { ProductCategoriesService } from '@/modules/master-data/products/product-categories/product-categories.service';
import { ProductTagsService } from '@/modules/master-data/products/product-tags/product-tags.service';
import { HrService } from '@/modules/erp/hr/hr.service';
import { CurrentAccountsService } from '@/modules/erp/current-accounts/current-accounts.service';
import { InternationalOperationsService } from '@/modules/international-operations/international-operations.service';
import { ContainersService } from '@/modules/international-operations/containers/containers.service';
import { EventsService } from '@/modules/international-operations/events/events.service';
import { StockService } from '@/modules/logistica/warehouse/stock/stock.service';
import { EngineeringService } from '@/modules/master-data/products/engineering/engineering.service';
import { CostingService } from '@/modules/master-data/products/costing/costing.service';
import { CostTemplatesService } from '@/modules/master-data/products/costing/cost-templates.service';
import { PriceListsService } from '@/modules/erp/pricing/price-lists/price-lists.service';
import { ListPricesService } from '@/modules/erp/pricing/list-prices/list-prices.service';
import { ProductVariantsService } from '@/modules/master-data/products/product-variants/product-variants.service';
import { ChecksService } from '@/modules/erp/checks/checks.service';
import { WarehousesService } from '@/modules/logistica/warehouse/warehouses/warehouses.service';
import { PalletsService } from '@/modules/logistica/warehouse/pallets/pallets.service';
import { ReplenishmentService } from '@/modules/logistica/warehouse/replenishment/replenishment.service';
import { PickingService } from '@/modules/logistica/warehouse/picking/picking.service';
import { CreditorsService } from '@/modules/erp/creditors/creditors.service';
import { FinancialInvestmentsService } from '@/modules/erp/financial-investments/financial-investments.service';
import { DocumentsTypesService } from '@/modules/erp/document_types/documents-types.service';
import { DocumentSequencesService } from '@/modules/erp/document-sequences/document-sequences.service';
import type { McpIdentity, McpScope } from './mcp-oauth.provider';

const MAX_MCP_FILE_BYTES = 5 * 1024 * 1024;
const MAX_CONCURRENT_MCP_FILE_READS = 3;
const oauth = (_scope?: McpScope) => ({ securitySchemes: [{ type: 'oauth2', scopes: ['mcp:access'] }] });
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const createsRecord = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const asteriskIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160">
  <rect width="160" height="160" rx="32" fill="#171717"/>
  <g fill="#FFFFFF" transform="translate(80 80)">
    <rect x="-9" y="-58" width="18" height="43" rx="9"/>
    <rect x="-9" y="-58" width="18" height="43" rx="9" transform="rotate(60)"/>
    <rect x="-9" y="-58" width="18" height="43" rx="9" transform="rotate(120)"/>
    <rect x="-9" y="-58" width="18" height="43" rx="9" transform="rotate(180)"/>
    <rect x="-9" y="-58" width="18" height="43" rx="9" transform="rotate(240)"/>
    <rect x="-9" y="-58" width="18" height="43" rx="9" transform="rotate(300)"/>
  </g>
</svg>`;

@Injectable()
export class McpToolsService {
  private activeFileReads = 0;

  constructor(
    private readonly db: PrismaService,
    private readonly permissions: PermissionContextBuilder,
    private readonly documentAccess: DocumentAccessService,
    private readonly purchases: DocumentsPurchasesService,
    private readonly sales: DocumentsSalesService,
    private readonly tasks: TasksService,
    private readonly files: FilesService,
    private readonly platformModules: PlatformModulesService,
    private readonly businessParties: BusinessPartiesService,
    private readonly partyContacts: PartyContactsService,
    private readonly locations: LocationsService,
    private readonly bankAccounts: BankAccountsService,
    private readonly cashBoxes: CashBoxesService,
    private readonly cashBoxMovements: CashBoxMovementsService,
    private readonly taskRecurrences: TaskRecurrenceService,
    private readonly taskErpLinks: TaskErpLinksService,
    private readonly productsService: ProductsService,
    private readonly payments: PaymentsService,
    private readonly paymentAssistance: AdvanceAssistanceService,
    private readonly productCategories: ProductCategoriesService,
    private readonly productTags: ProductTagsService,
    private readonly hr: HrService,
    private readonly currentAccounts: CurrentAccountsService,
    private readonly internationalOperations: InternationalOperationsService,
    private readonly containers: ContainersService,
    private readonly containerEvents: EventsService,
    private readonly stock: StockService,
    private readonly engineering: EngineeringService,
    private readonly costing: CostingService,
    private readonly costTemplates: CostTemplatesService,
    private readonly priceLists: PriceListsService,
    private readonly listPrices: ListPricesService,
    private readonly productVariants: ProductVariantsService,
    private readonly checks: ChecksService,
    private readonly warehouses: WarehousesService,
    private readonly pallets: PalletsService,
    private readonly replenishment: ReplenishmentService,
    private readonly picking: PickingService,
    private readonly creditors: CreditorsService,
    private readonly financialInvestments: FinancialInvestmentsService,
    private readonly documentsTypes: DocumentsTypesService,
    private readonly documentSequences: DocumentSequencesService,
  ) {}

  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  async createServer(identity: McpIdentity, _resourceUrl: URL) {
    const server = new McpServer(
      {
        name: 'asterisk-suite',
        title: 'Asterisk Suite',
        version: process.env.MCP_SERVER_VERSION || '0.223.0-alpha',
        icons: [{
          src: `data:image/svg+xml;base64,${Buffer.from(asteriskIcon).toString('base64')}`,
          mimeType: 'image/svg+xml',
          sizes: ['any'],
        }],
      },
      {
        capabilities: { tools: {}, resources: {} },
        instructions: 'Esta conexión representa a un usuario dentro de una sola empresa. Usá get_connection_capabilities para diagnosticar acciones que no aparecen. Las órdenes de venta y facturas de compra que crees quedan en borrador para su revisión en Asterisk Suite. Para compras, usá la herramienta de Capturas si hay un original cargado, o la herramienta manual si el usuario te dio los datos.',
        maxToolInputElements: 500,
      },
    );

    const context = identity.companyRole === 'OWNER'
      ? null
      : await this.permissions.build(identity.userId);
    const can = (permission: string) => identity.companyRole === 'OWNER' || Boolean(context?.can(permission));
    const requirePermission = (permission: string) => {
      if (!can(permission)) throw new ForbiddenException(`Permiso requerido: ${permission}`);
    };
    const canViewOrderAmounts = identity.companyRole === 'ADMIN' || can('sales.orders.view_amounts');
    const textResult = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });
    const [hasMasterData, hasInventory, hasPurchases, hasSales, hasCrm] = await Promise.all([
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'MASTER_DATA'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'INVENTORY'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'PURCHASES'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'SALES'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'CRM'),
    ]);
    const [hasTreasury, hasLogistics, hasHr, hasInternationalOperations, hasManufacturing, hasCreditors, hasFinancialInvestments] = await Promise.all([
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'TREASURY'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'LOGISTICS'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'HR'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'INTERNATIONAL_OPERATIONS'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'MANUFACTURING'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'CREDITORS'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'FINANCIAL_INVESTMENTS'),
    ]);
    const partyAccess = hasMasterData
      ? await this.documentAccess.getBusinessPartyAccess(identity.userId, identity.companyRole)
      : null;

    const ensureBankAccess = async (accountId: string) => {
      const account = await this.prisma.bank_accounts.findFirst({ where: { id: accountId, deleted_at: null }, select: { id: true } });
      if (!account) throw new NotFoundException('Cuenta bancaria no encontrada');
      if (identity.companyRole !== 'OWNER' && identity.companyRole !== 'ADMIN') {
        const access = await this.prisma.bank_account_user_roles.findUnique({
          where: { bank_account_id_user_id: { bank_account_id: accountId, user_id: identity.userId } },
          select: { deleted_at: true },
        });
        if (!access || access.deleted_at) throw new ForbiddenException('No tienes acceso a esta cuenta bancaria');
      }
    };
    const ensureCashBoxAccess = async (cashBoxId: string) => {
      const box = await this.prisma.cash_boxes.findFirst({ where: { id: cashBoxId, deleted_at: null }, select: { id: true } });
      if (!box) throw new NotFoundException('Caja no encontrada');
      if (identity.companyRole !== 'OWNER') {
        const access = await this.prisma.cash_box_user_roles.findUnique({
          where: { cash_box_id_user_id: { cash_box_id: cashBoxId, user_id: identity.userId } },
          select: { id: true },
        });
        if (!access) throw new ForbiddenException('No tienes acceso a esta caja');
      }
    };
    const ensureTaskAccess = async (taskId: string, requireManager = false) => {
      const task = await this.prisma.tasks.findFirst({ where: { id: taskId, deleted_at: null }, select: { board_id: true } });
      if (!task) throw new NotFoundException('Tarea no encontrada');
      await this.tasks.assertBoardAccess(task.board_id, identity.userId, identity.companyRole, requireManager);
    };
    const ensureBoardAccess = (boardId: string, requireManager = false) =>
      this.tasks.assertBoardAccess(boardId, identity.userId, identity.companyRole, requireManager);
    const ensureChecklistAccess = async (checklistId: string) => {
      const checklist = await this.prisma.task_checklists.findUnique({ where: { id: checklistId }, select: { task_id: true } });
      if (!checklist) throw new NotFoundException('Checklist no encontrado');
      await ensureTaskAccess(checklist.task_id);
    };
    const ensureChecklistItemAccess = async (itemId: string) => {
      const item = await this.prisma.task_checklist_items.findUnique({ where: { id: itemId }, select: { checklist: { select: { task_id: true } } } });
      if (!item) throw new NotFoundException('Ítem de checklist no encontrado');
      await ensureTaskAccess(item.checklist.task_id);
    };
    const ensureRecurrenceAccess = async (seriesId: string) => {
      const series = await this.prisma.task_recurrence_series.findUnique({ where: { id: seriesId }, select: { board_id: true } });
      if (!series) throw new NotFoundException('Recurrencia no encontrada');
      await ensureBoardAccess(series.board_id);
    };
    const ensureColumnAccess = async (columnId: string, requireManager = false) => {
      const column = await this.prisma.task_board_columns.findUnique({ where: { id: columnId }, select: { board_id: true } });
      if (!column) throw new NotFoundException('Columna no encontrada');
      await ensureBoardAccess(column.board_id, requireManager);
    };

    server.registerTool('get_company', {
      title: 'Ver empresa conectada',
      description: 'Devuelve el nombre e identificador de la empresa que el usuario autorizó para esta conexión.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, async () => {
      const company = await this.db.getDefaultClient().companies.findFirst({
        where: { id: identity.companyId, deleted_at: null },
        select: { id: true, name: true, subdomain: true },
      });
      if (!company) throw new NotFoundException('La empresa conectada ya no está disponible');
      return textResult(company);
    });

    server.registerTool('get_profile', {
      title: 'Identificar la conexión de Asterisk Suite',
      description: 'Devuelve la identidad de la conexión autenticada y el nombre de su empresa.',
      inputSchema: {},
      outputSchema: z.strictObject({
        id: z.string().min(1),
        name: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: {
        'openai/profile': true,
        securitySchemes: [{ type: 'oauth2', scopes: ['mcp:access'] }],
      },
    }, async () => {
      const company = await this.db.getDefaultClient().companies.findFirst({
        where: { id: identity.companyId, deleted_at: null },
        select: { name: true },
      });
      if (!company) throw new NotFoundException('La empresa conectada ya no está disponible');
      const profile = {
        id: createHash('sha256').update(`asterisk-suite-profile:${identity.userId}:${identity.companyId}`).digest('hex'),
        name: company.name,
      };
      return { ...textResult(profile), structuredContent: profile };
    });

    if (hasMasterData && can('products.read')) {
      server.registerTool('search_products', {
        title: 'Buscar productos',
        description: 'Busca productos activos por nombre o SKU. Devuelve hasta 50 coincidencias y sus categorías.',
        inputSchema: {
          query: z.string().trim().min(1).max(120).describe('Nombre o SKU a buscar'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ query }) => {
        const products = await this.prisma.products.findMany({
          where: {
            deleted_at: null,
            active: true,
            OR: [
              { name: { contains: query, mode: 'insensitive' } },
              { sku: { contains: query, mode: 'insensitive' } },
            ],
          },
          take: 50,
          orderBy: { name: 'asc' },
          select: {
            id: true, name: true, sku: true, product_type: true, usage_type: true,
            manages_stock: true, current_cost: true, current_cost_currency_id: true,
            product_categories: {
              where: { deleted_at: null }, take: 5,
              select: { categories: { select: { id: true, name: true } } },
            },
          },
        });
        return textResult(products.map((product) => ({
          ...product,
          categories: product.product_categories.map((item) => item.categories),
          product_categories: undefined,
        })));
      });
    }

    if (hasInventory && can('stock.read')) {
      server.registerTool('get_stock', {
        title: 'Consultar existencias',
        description: 'Consulta existencias y reservas por depósito, con búsqueda acotada a 50 productos.',
        inputSchema: { query: z.string().trim().min(1).max(120).describe('Nombre o SKU del producto') },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ query }) => {
        const rows = await this.prisma.warehouse_stock.findMany({
          where: {
            deleted_at: null,
            products: {
              deleted_at: null,
              OR: [
                { name: { contains: query, mode: 'insensitive' } },
                { sku: { contains: query, mode: 'insensitive' } },
              ],
            },
            warehouses: { deleted_at: null, active: true },
          },
          take: 200,
          orderBy: [{ products: { name: 'asc' } }, { warehouses: { name: 'asc' } }],
          select: {
            quantity: true, reserved_quantity: true,
            products: { select: { id: true, name: true, sku: true } },
            warehouses: { select: { id: true, name: true, code: true } },
          },
        });
        return textResult(rows.map((row) => ({
          product: row.products,
          warehouse: row.warehouses,
          quantity: row.quantity,
          reservedQuantity: row.reserved_quantity,
          available: Number(row.quantity) - Number(row.reserved_quantity),
        })));
      });
    }

    if (hasMasterData && partyAccess) {
      server.registerTool('search_parties', {
        title: 'Buscar clientes y proveedores',
        description: 'Busca partes interesadas dentro de los tipos de terceros que tu usuario puede consultar. Devuelve hasta 50 coincidencias.',
        inputSchema: {
          query: z.string().trim().max(120).optional().describe('Nombre, razón social o CUIT'),
          type: z.enum(['CREDITOR', 'CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'PARTNER', 'TAX_AUTHORITY', 'UTILITY', 'FINANCIAL', 'SERVICE_PROVIDER']).optional(),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ query, type }) => {
        const parties = await this.businessParties.search(query ?? '', type ? [type] : [], 50, partyAccess.read);
        return textResult(parties);
      });

      server.registerTool('get_business_party', {
        title: 'Ver una parte interesada',
        description: 'Devuelve el detalle de un cliente, proveedor, empleado, socio u otro tercero permitido para tu usuario.',
        inputSchema: { party_id: z.string().uuid() },
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async ({ party_id }) => textResult(await this.businessParties.findOne(party_id, partyAccess.read)));

      const partyTypes = z.enum(['CREDITOR', 'CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'PARTNER', 'TAX_AUTHORITY', 'UTILITY', 'FINANCIAL', 'SERVICE_PROVIDER']);
      const partyFields = {
        active: z.boolean().optional(),
        type: partyTypes.optional(),
        name: z.string().trim().min(1).max(200).optional(),
        first_name: z.string().max(100).optional(),
        last_name: z.string().max(100).optional(),
        business_names: z.string().optional(),
        email: z.email().optional(),
        document_type: z.string().optional(),
        tax_id: z.string().optional(),
        vat_condition: z.string().optional(),
        exemption_rate: z.number().optional(),
        customer_enabled: z.boolean().optional(),
        creditor_enabled: z.boolean().optional(),
        position: z.string().optional(),
        department: z.string().optional(),
        hire_date: z.string().optional(),
        salary: z.string().optional(),
        currency_code: z.string().optional(),
        is_salesperson: z.boolean().optional(),
        default_commission_rate: z.number().min(0).max(100).optional(),
        commission_base: z.enum(['INVOICED', 'PAID']).optional(),
        partner_kind: z.enum(['PARTNER', 'INVESTOR']).optional(),
        share_percentage: z.string().nullable().optional(),
        share_percentage_effective_from: z.string().nullable().optional(),
        capital_contributed: z.string().nullable().optional(),
        locations: z.array(z.object({ location_id: z.string().uuid(), label: z.string().max(100).optional() })).optional(),
        contacts: z.array(z.object({
          first_name: z.string().min(1).max(100), last_name: z.string().min(1).max(100),
          role: z.string().max(100).optional(), phone: z.string().max(50).optional(), email: z.email().max(150).optional(),
        })).optional(),
        bank_accounts: z.array(z.object({
          cbu: z.string().min(1), alias: z.string().optional(), bank_name: z.string().optional(), account_type: z.string().optional(),
          currency: z.string().optional(), description: z.string().optional(), holder_name: z.string().optional(), is_default: z.boolean().optional(),
        })).optional(),
      };

      if (partyAccess.create) {
        server.registerTool('create_business_party', {
          title: 'Crear una parte interesada',
          description: 'Crea un cliente, proveedor, empleado, socio u otro tercero respetando los tipos y datos habilitados para tu usuario. El nombre y el tipo son obligatorios; active se establece en true si se omite.',
          inputSchema: { ...partyFields, type: partyTypes, name: z.string().trim().min(1).max(200), active: z.boolean().default(true) },
          annotations: createsRecord,
          _meta: oauth('erp:read'),
        }, async ({ creditor_enabled, type, ...input }) => {
          if (creditor_enabled && type !== 'CREDITOR' && !can('creditors.create')) {
            throw new ForbiddenException('Tu usuario no tiene permiso para habilitar el rol de acreedor.');
          }
          return textResult(await this.businessParties.create(
            { ...input, type, creditor_enabled },
            partyAccess.create!,
            partyAccess.read,
          ));
        });
      }

      if (partyAccess.update) {
        server.registerTool('update_business_party', {
          title: 'Editar una parte interesada',
          description: 'Actualiza los datos permitidos de un tercero. El servicio valida que el tipo de cliente/proveedor esté dentro del alcance del usuario.',
          inputSchema: { party_id: z.string().uuid(), ...partyFields },
          annotations: createsRecord,
          _meta: oauth('erp:read'),
        }, async ({ party_id, creditor_enabled, type, ...input }) => {
          if (creditor_enabled && type !== 'CREDITOR' && !can('creditors.create')) {
            throw new ForbiddenException('Tu usuario no tiene permiso para habilitar el rol de acreedor.');
          }
          return textResult(await this.businessParties.update(
            party_id,
            { ...input, type, creditor_enabled },
            partyAccess.update!,
            partyAccess.read,
          ));
        });
      }

      if (partyAccess.delete) {
        server.registerTool('deactivate_business_party', {
          title: 'Desactivar una parte interesada',
          description: 'Desactiva el cliente, proveedor o tercero. La app realiza una baja lógica; no borra físicamente sus registros.',
          inputSchema: { party_id: z.string().uuid() },
          annotations: { ...createsRecord, destructiveHint: true },
          _meta: oauth('erp:read'),
        }, async ({ party_id }) => textResult(await this.businessParties.remove(party_id, partyAccess.delete!)));
      }
    }

    const purchaseReadCategories = hasPurchases
      ? await this.documentAccess.allowedCategories(identity.userId, identity.companyRole, 'purchases', 'read')
      : [];
    if (hasPurchases && (purchaseReadCategories === undefined || purchaseReadCategories.length > 0)) {
      server.registerTool('search_purchase_documents', {
        title: 'Buscar documentos de compra',
        description: 'Busca facturas, órdenes y otros documentos del circuito de compras que el usuario tenga permiso para leer.',
        inputSchema: {
          query: z.string().trim().max(120).optional().describe('Nombre del proveedor, descripción o referencia'),
          limit: z.number().int().min(1).max(50).optional().describe('Máximo de resultados; valor predeterminado 20'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ query, limit }) => {
        const rows = await this.searchDocuments(-1, query, limit, purchaseReadCategories);
        return textResult(rows);
      });
    }

    const salesReadCategories = hasSales
      ? await this.documentAccess.allowedCategories(identity.userId, identity.companyRole, 'sales', 'read')
      : [];
    if (hasSales && (salesReadCategories === undefined || salesReadCategories.length > 0)) {
      server.registerTool('search_sales_documents', {
        title: 'Buscar documentos de venta',
        description: 'Busca facturas, órdenes y otros documentos del circuito de ventas que el usuario tenga permiso para leer.',
        inputSchema: {
          query: z.string().trim().max(120).optional().describe('Nombre del cliente, descripción o referencia'),
          limit: z.number().int().min(1).max(50).optional().describe('Máximo de resultados; valor predeterminado 20'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ query, limit }) => {
        const rows = await this.searchDocuments(1, query, limit, salesReadCategories);
        return textResult(rows.map(row => {
          const visible = this.sales.applyOrderAmountVisibility(row, canViewOrderAmounts);
          return {
            ...row,
            subtotal: visible.subtotal, total: visible.total, paid_amount: visible.paid_amount,
            total_taxes: visible.amounts_visible === false ? null : row.total_taxes,
          };
        }));
      });
    }

    if (hasPurchases && can('intake.read') && can('media.read')) {
      server.registerTool('list_invoice_uploads', {
        title: 'Ver facturas cargadas para procesar',
        description: 'Lista capturas y archivos que el usuario creó o tiene asignados. Para que la IA lea un comprobante, usá read_invoice_file con el intake_id y file_id. El archivo se mantiene guardado en Asterisk Suite.',
        inputSchema: {
          query: z.string().trim().max(120).optional().describe('Texto para filtrar por título o notas'),
          limit: z.number().int().min(1).max(30).optional().describe('Máximo de capturas; valor predeterminado 20'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ query, limit }) => textResult(await this.listInvoiceUploads(identity, query, limit)));

      server.registerTool('read_invoice_file', {
        title: 'Leer archivo de una factura cargada',
        description: 'Entrega el original de una captura accesible para que la IA pueda leerlo. Admite imágenes y PDF de hasta 5 MB; no altera el archivo ni la captura.',
        inputSchema: {
          intake_id: z.string().uuid().describe('ID de captura devuelto por list_invoice_uploads'),
          file_id: z.string().uuid().describe('ID del archivo adjunto a esa captura'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ intake_id, file_id }) => {
        const { mimeType, fileName, buffer } = await this.readIntakeFile(identity, intake_id, file_id);
        const data = buffer.toString('base64');
        const uri = `asterisk://intakes/${intake_id}/files/${file_id}`;
        return {
          content: [
            { type: 'text', text: `Archivo original: ${fileName}. Extraé únicamente datos legibles y señalá cualquier duda.` },
            mimeType.startsWith('image/')
              ? { type: 'image', mimeType, data }
              : { type: 'resource', resource: { uri, mimeType, blob: data, _meta: { fileName } } },
          ],
        };
      });

      const template = new ResourceTemplate('asterisk://intakes/{intakeId}/files/{fileId}', { list: undefined });
      server.registerResource('invoice-upload-file', template, {
        description: 'Archivo original adjunto a una captura de la empresa conectada. Solo se entrega si el usuario tiene acceso a la captura.',
      }, async (uri, variables) => {
        const intakeId = String(variables.intakeId);
        const fileId = String(variables.fileId);
        const { mimeType, fileName, buffer } = await this.readIntakeFile(identity, intakeId, fileId);
        return {
          contents: [{ uri: uri.href, mimeType, blob: buffer.toString('base64'), _meta: { fileName } }],
        };
      });
    }

    const purchaseCreateCategories = hasPurchases
      ? await this.documentAccess.allowedCategories(identity.userId, identity.companyRole, 'purchases', 'create')
      : [];
    const canCreateInvoice = hasPurchases
      && (purchaseCreateCategories === undefined || purchaseCreateCategories.includes('INVOICE'));
    if (canCreateInvoice) {
      server.registerTool('list_purchase_invoice_types', {
        title: 'Ver tipos de factura de compra',
        description: 'Lista tipos activos de factura de compra que el usuario puede crear.',
        inputSchema: {},
        annotations: readOnly,
        _meta: oauth('purchases:drafts.write'),
      }, async () => {
        return textResult(await this.prisma.document_types.findMany({
          where: { direction: -1, category: 'INVOICE', active: true, deleted_at: null },
          select: { id: true, code: true, description: true, letter_type: true, document_sequences: { select: { id: true, name: true } } },
          orderBy: [{ description: 'asc' }, { id: 'asc' }],
          take: 100,
        }));
      });

      server.registerTool('create_manual_purchase_invoice_draft', {
        title: 'Cargar una factura de compra manualmente',
        description: 'Crea un borrador de factura de compra con los datos que ingresó el usuario. Usá los tipos de list_purchase_invoice_types y los IDs reales de proveedor y productos. Si hay una captura con el original, usá create_purchase_invoice_draft para vincularla.',
        inputSchema: {
          document_type_id: z.string().uuid(),
          supplier_id: z.string().uuid(),
          invoice_date: z.string().date(),
          invoice_number: z.string().trim().min(1).max(50),
          currency_code: z.string().trim().min(3).max(10).default('ARS'),
          supplier_total: z.number().nonnegative().optional(),
          description: z.string().trim().max(500).optional(),
          items: z.array(z.object({
            product_id: z.string().uuid(),
            quantity: z.number().positive(),
            unit_price: z.number().nonnegative(),
            discount_percentage: z.number().min(0).max(100).default(0),
          })).min(1).max(100),
        },
        annotations: createsRecord,
        _meta: oauth('purchases:drafts.write'),
      }, async (input) => {
        await this.assertPurchaseInvoice(identity, input.document_type_id, input.supplier_id);
        const ids = [...new Set(input.items.map(item => item.product_id))];
        const products = await this.prisma.products.count({
          where: { id: { in: ids }, active: true, deleted_at: null, usage_type: { in: ['PURCHASE', 'BOTH'] } },
        });
        if (products !== ids.length) throw new NotFoundException('Uno o más productos no están habilitados para compra');
        const document = await this.purchases.create({
          document_type_id: input.document_type_id,
          party_id: input.supplier_id,
          date: input.invoice_date,
          ref: input.invoice_number,
          currency_code: input.currency_code.toUpperCase(),
          supplier_total: input.supplier_total,
          descrip: input.description,
          items: input.items,
        }, identity.userId);
        return textResult({
          document: { id: document.id, number: document.number, status: document.status, total: document.total, currency_code: document.currency_code },
          message: 'Factura guardada en borrador. Revisala en Compras antes de confirmarla.',
        });
      });
    }

    if (canCreateInvoice && can('intake.process')) {
      server.registerTool('create_purchase_invoice_draft', {
        title: 'Crear borrador de factura de compra',
        description: 'Crea un borrador de factura de compra, adjunta los archivos de una captura y la marca como procesada. Revisá el borrador, el original y el detalle leído que queda en las notas de la captura.',
        inputSchema: {
          intake_id: z.string().uuid().describe('ID de una captura propia o asignada, listada previamente por list_invoice_uploads'),
          document_type_id: z.string().uuid().describe('Tipo de factura devuelto por list_purchase_invoice_types'),
          supplier_id: z.string().uuid().describe('ID del proveedor devuelto por search_parties'),
          invoice_date: z.string().date().describe('Fecha de emisión YYYY-MM-DD'),
          invoice_number: z.string().trim().min(1).max(50).describe('Número que figura en la factura del proveedor'),
          currency_code: z.string().trim().min(3).max(10).default('ARS').describe('Moneda del comprobante, por ejemplo ARS o USD'),
          supplier_total: z.number().positive().optional().describe('Total final leído del comprobante; queda en borrador para revisar'),
          description: z.string().trim().max(500).optional().describe('Concepto breve extraído del comprobante'),
          items: z.array(z.object({
            product_id: z.string().uuid().optional().describe('Producto asociado, si se identificó con certeza'),
            description: z.string().trim().min(1).max(255).optional().describe('Descripción del renglón para guiar la revisión'),
            quantity: z.number().positive(),
            unit_price: z.number().min(0),
            discount_percentage: z.number().min(0).max(100).optional(),
          })).min(1).max(100).describe('Renglones extraídos. No inventes datos que no sean legibles.'),
        },
        annotations: createsRecord,
        _meta: oauth('purchases:drafts.write'),
      }, async (input) => textResult(await this.createPurchaseInvoiceDraft(identity, input)));
    }

    if (hasPurchases) {
      const purchaseActions = ['create', 'read', 'update', 'confirm', 'cancel', 'delete'] as const;
      const purchaseCategoriesByAction = Object.fromEntries(await Promise.all(purchaseActions.map(async action => [
        action,
        await this.documentAccess.allowedCategories(identity.userId, identity.companyRole, 'purchases', action),
      ]))) as Record<typeof purchaseActions[number], string[] | undefined>;
      const purchaseActionAvailable = (action: typeof purchaseActions[number]) => {
        const categories = purchaseCategoriesByAction[action];
        return categories === undefined || categories.length > 0;
      };
      const purchaseItemSchema = z.object({
        product_id: z.string().uuid().optional(),
        item_instructions: z.string().trim().max(1000).optional(),
        quantity: z.number().positive(),
        unit_price: z.number().nonnegative(),
        discount_percentage: z.number().min(0).max(100).optional(),
        warehouse_id: z.string().uuid().optional(),
        purchase_unit_id: z.string().uuid().optional(),
        unit_conversion_factor: z.number().positive().optional(),
      });
      if (purchaseActionAvailable('create')) {
        server.registerTool('list_purchase_document_types', {
          title: 'Ver tipos de documentos de compra',
          description: 'Lista los tipos activos de compra permitidos para crear, agrupados por categoría (presupuesto, orden, factura y otros).',
          inputSchema: { category: z.string().optional() }, annotations: readOnly,
        }, async ({ category }) => {
          if (category) await this.documentAccess.assertCategory(identity.userId, identity.companyRole, 'purchases', category, 'create');
          return textResult(await this.prisma.document_types.findMany({
            where: {
              direction: -1, active: true, deleted_at: null,
              ...(category ? { category } : purchaseCategoriesByAction.create === undefined ? {} : { category: { in: purchaseCategoriesByAction.create } }),
            },
            select: { id: true, code: true, description: true, category: true, letter_type: true },
            orderBy: [{ category: 'asc' }, { description: 'asc' }], take: 150,
          }));
        });
        server.registerTool('create_purchase_document_draft', {
          title: 'Crear documento de compra en borrador',
          description: 'Crea un documento de compra en estado borrador usando un tipo autorizado (presupuesto, orden o factura). Solo se guarda; no confirma ni genera efectos posteriores.',
          inputSchema: {
            document_type_id: z.string().uuid(), party_id: z.string().uuid().optional(), date: z.string().date(),
            currency_code: z.string().trim().min(3).max(10).default('ARS'), exchange_rate: z.number().positive().optional(),
            rate_type: z.string().max(30).optional(), ref: z.string().max(100).optional(), descrip: z.string().max(500).optional(),
            warehouse_id: z.string().uuid().optional(), supplier_total: z.number().nonnegative().optional(),
            items: z.array(purchaseItemSchema).min(1).max(100),
          }, annotations: createsRecord, _meta: oauth('purchases:drafts.write'),
        }, async input => {
          await this.documentAccess.assertDocumentType(identity.userId, identity.companyRole, 'purchases', input.document_type_id, 'create');
          const document = await this.purchases.create(input, identity.userId);
          return textResult({ document: { id: document.id, number: document.number, status: document.status, total: document.total, currency_code: document.currency_code }, message: 'Documento creado en borrador.' });
        });
      }
      if (purchaseActionAvailable('read')) {
        server.registerTool('get_purchase_document', {
          title: 'Ver detalle de documento de compra', description: 'Devuelve el documento y sus renglones si el usuario tiene permiso de lectura para su categoría.',
          inputSchema: { document_id: z.string().uuid() }, annotations: readOnly,
        }, async ({ document_id }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'purchases', document_id, 'read');
          return textResult(await this.purchases.findOne(document_id));
        });
      }
      if (purchaseActionAvailable('update')) {
        server.registerTool('update_purchase_document_draft', {
          title: 'Editar documento de compra', description: 'Actualiza campos de un documento de compra autorizado. El servicio valida estado y reglas del ERP.',
          inputSchema: { document_id: z.string().uuid(), date: z.string().date().optional(), party_id: z.string().uuid().optional(), currency_code: z.string().min(3).max(10).optional(), exchange_rate: z.number().positive().optional(), rate_type: z.string().max(30).optional(), ref: z.string().max(100).optional(), descrip: z.string().max(500).optional(), warehouse_id: z.string().uuid().optional(), supplier_total: z.number().nonnegative().optional(), items: z.array(purchaseItemSchema).min(1).max(100).optional() },
          annotations: createsRecord, _meta: oauth('purchases:drafts.write'),
        }, async ({ document_id, ...input }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'purchases', document_id, 'update');
          return textResult(await this.purchases.update(document_id, input));
        });
      }
      for (const action of ['confirm', 'cancel', 'delete'] as const) {
        if (!purchaseActionAvailable(action)) continue;
        const name = ({ confirm: 'confirm_purchase_document', cancel: 'cancel_purchase_document', delete: 'delete_purchase_document' })[action];
        server.registerTool(name, {
          title: ({ confirm: 'Confirmar documento de compra', cancel: 'Anular documento de compra', delete: 'Eliminar borrador de compra' })[action],
          description: ({ confirm: 'Confirma el documento y aplica las validaciones y efectos del ERP (incluido stock cuando corresponda).', cancel: 'Anula el documento siguiendo las reglas de reversión del ERP.', delete: 'Elimina un borrador de compra según las reglas del ERP.' })[action],
          inputSchema: { document_id: z.string().uuid() }, annotations: action === 'confirm' ? createsRecord : { ...createsRecord, destructiveHint: true },
        }, async ({ document_id }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'purchases', document_id, action);
          if (action === 'confirm') return textResult(await this.purchases.confirm(document_id, identity.userId));
          if (action === 'cancel') return textResult(await this.purchases.cancel(document_id, identity.userId));
          await this.purchases.remove(document_id, identity.userId);
          return textResult({ document_id, deleted: true });
        });
      }
    }

    const salesCreateCategories = hasSales
      ? await this.documentAccess.allowedCategories(identity.userId, identity.companyRole, 'sales', 'create')
      : [];
    const canCreateSalesOrder = hasSales
      && (salesCreateCategories === undefined || salesCreateCategories.includes('ORDER'));
    if (canCreateSalesOrder) {
      server.registerTool('list_sales_order_types', {
        title: 'Ver tipos de orden de venta',
        description: 'Lista los tipos activos de orden de venta que podés crear.',
        inputSchema: {},
        annotations: readOnly,
        _meta: oauth('sales:drafts.write'),
      }, async () => {
        return textResult(await this.prisma.document_types.findMany({
          where: { direction: 1, category: 'ORDER', active: true, deleted_at: null },
          select: { id: true, code: true, description: true, letter_type: true },
          orderBy: { description: 'asc' },
          take: 100,
        }));
      });

      server.registerTool('create_sales_order', {
        title: 'Crear orden de venta en borrador',
        description: 'Guarda una orden de venta únicamente como borrador. No confirma ni cobra la orden. Usá el tipo de list_sales_order_types y los IDs de cliente y productos del ERP. Revisá los datos solicitados antes de crearla.',
        inputSchema: {
          document_type_id: z.string().uuid(),
          customer_id: z.string().uuid().describe('ID del cliente'),
          date: z.string().date().describe('Fecha de emisión YYYY-MM-DD'),
          delivery_date: z.string().date().optional().describe('Fecha de entrega YYYY-MM-DD'),
          delivery_address: z.string().trim().max(300).optional(),
          currency_code: z.string().trim().min(3).max(10).default('ARS'),
          description: z.string().trim().max(500).optional(),
          items: z.array(z.object({
            product_id: z.string().uuid(),
            quantity: z.number().positive(),
            unit_price: z.number().min(0),
            discount_percentage: z.number().min(0).max(100).default(0),
          })).min(1).max(100),
        },
        annotations: createsRecord,
        _meta: oauth('sales:drafts.write'),
      }, async (input) => {
        await this.documentAccess.assertDocumentType(identity.userId, identity.companyRole, 'sales', input.document_type_id, 'create');
        const type = await this.prisma.document_types.findFirst({
          where: { id: input.document_type_id, direction: 1, category: 'ORDER', active: true, deleted_at: null },
          select: { id: true },
        });
        if (!type) throw new NotFoundException('Tipo de orden de venta no disponible');
        const customer = await this.prisma.business_parties.findFirst({
          where: { id: input.customer_id, active: true, deleted_at: null, type: 'CUSTOMER' },
          select: { id: true },
        });
        if (!customer) throw new NotFoundException('Cliente activo no encontrado');
        const ids = [...new Set(input.items.map(item => item.product_id))];
        const products = await this.prisma.products.findMany({
          where: { id: { in: ids }, active: true, deleted_at: null, usage_type: { in: ['SALE', 'BOTH'] } },
          select: { id: true },
        });
        if (products.length !== ids.length) throw new NotFoundException('Uno o más productos no están habilitados para venta');
        const document = await this.sales.create({
          document_type_id: input.document_type_id,
          party_id: input.customer_id,
          date: input.date,
          confirmed_delivery_date: input.delivery_date,
          delivery_address: input.delivery_address,
          currency_code: input.currency_code.toUpperCase(),
          descrip: input.description,
          items: input.items,
        }, identity.userId);
        const visible = this.sales.applyOrderAmountVisibility(document, canViewOrderAmounts);
        return textResult({
          document: { id: visible.id, number: visible.number, status: visible.status, total: visible.total, currency_code: visible.currency_code },
          message: 'Orden guardada en borrador. Revisala en Ventas antes de confirmarla.',
        });
      });
    }

    if (hasSales) {
      const salesActions = ['create', 'read', 'update', 'confirm', 'cancel', 'delete'] as const;
      const salesCategoriesByAction = Object.fromEntries(await Promise.all(salesActions.map(async action => [
        action,
        await this.documentAccess.allowedCategories(identity.userId, identity.companyRole, 'sales', action),
      ]))) as Record<typeof salesActions[number], string[] | undefined>;
      const salesActionAvailable = (action: typeof salesActions[number]) => {
        const categories = salesCategoriesByAction[action];
        return categories === undefined || categories.length > 0;
      };
      const salesItemSchema = z.object({
        product_id: z.string().uuid().optional(), variant_id: z.string().uuid().optional(),
        item_instructions: z.string().trim().max(1000).optional(), quantity: z.number().positive(),
        unit_price: z.number().nonnegative(), discount_percentage: z.number().min(0).max(100).optional(),
        warehouse_id: z.string().uuid().optional(),
      });
      if (salesActionAvailable('create')) {
        server.registerTool('list_sales_document_types', {
          title: 'Ver tipos de documentos de venta', description: 'Lista tipos activos de venta autorizados para crear, agrupados por categoría.',
          inputSchema: { category: z.string().optional() }, annotations: readOnly,
        }, async ({ category }) => {
          if (category) await this.documentAccess.assertCategory(identity.userId, identity.companyRole, 'sales', category, 'create');
          return textResult(await this.prisma.document_types.findMany({
            where: {
              direction: 1, active: true, deleted_at: null,
              ...(category ? { category } : salesCategoriesByAction.create === undefined ? {} : { category: { in: salesCategoriesByAction.create } }),
            },
            select: { id: true, code: true, description: true, category: true, letter_type: true },
            orderBy: [{ category: 'asc' }, { description: 'asc' }], take: 150,
          }));
        });
        server.registerTool('create_sales_document_draft', {
          title: 'Crear documento de venta en borrador', description: 'Crea un presupuesto, orden, factura u otro tipo de venta autorizado en borrador. No lo confirma ni registra cobros.',
          inputSchema: {
            document_type_id: z.string().uuid(), party_id: z.string().uuid(), date: z.string().date(),
            currency_code: z.string().trim().min(3).max(10).default('ARS'), exchange_rate: z.number().positive().optional(),
            rate_type: z.string().max(30).optional(), ref: z.string().max(100).optional(), descrip: z.string().max(500).optional(),
            warehouse_id: z.string().uuid().optional(), validity_date: z.string().date().optional(), priority: z.enum(['BAJA', 'MEDIA', 'ALTA', 'URGENTE']).optional(),
            delivery_address: z.string().max(300).optional(), delivery_contact: z.string().max(100).optional(), delivery_phone: z.string().max(30).optional(),
            confirmed_delivery_date: z.string().date().optional(), items: z.array(salesItemSchema).min(1).max(100),
          }, annotations: createsRecord, _meta: oauth('sales:drafts.write'),
        }, async input => {
          await this.documentAccess.assertDocumentType(identity.userId, identity.companyRole, 'sales', input.document_type_id, 'create');
          const document = await this.sales.create(input, identity.userId);
          const visible = this.sales.applyOrderAmountVisibility(document, canViewOrderAmounts);
          return textResult({ document: { id: visible.id, number: visible.number, status: visible.status, total: visible.total, currency_code: visible.currency_code }, message: 'Documento creado en borrador.' });
        });
      }
      if (salesActionAvailable('read')) {
        server.registerTool('get_sales_document', {
          title: 'Ver detalle de documento de venta', description: 'Devuelve el documento autorizado con sus renglones y aplica la visibilidad de importes del usuario.',
          inputSchema: { document_id: z.string().uuid() }, annotations: readOnly,
        }, async ({ document_id }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'sales', document_id, 'read');
          const document = await this.sales.findOne(document_id);
          return textResult(this.sales.applyOrderAmountVisibility(document, canViewOrderAmounts));
        });
      }
      if (salesActionAvailable('update')) {
        server.registerTool('update_sales_document_draft', {
          title: 'Editar documento de venta', description: 'Actualiza un documento de venta que el usuario puede editar. El servicio respeta el estado y reglas del ERP.',
          inputSchema: {
            document_id: z.string().uuid(), date: z.string().date().optional(), party_id: z.string().uuid().optional(),
            currency_code: z.string().min(3).max(10).optional(), exchange_rate: z.number().positive().optional(), rate_type: z.string().max(30).optional(),
            ref: z.string().max(100).optional(), descrip: z.string().max(500).optional(), warehouse_id: z.string().uuid().optional(),
            validity_date: z.string().date().optional(), priority: z.enum(['BAJA', 'MEDIA', 'ALTA', 'URGENTE']).optional(),
            delivery_address: z.string().max(300).optional(), delivery_contact: z.string().max(100).optional(), delivery_phone: z.string().max(30).optional(),
            confirmed_delivery_date: z.string().date().optional(), items: z.array(salesItemSchema).min(1).max(100).optional(),
          }, annotations: createsRecord, _meta: oauth('sales:drafts.write'),
        }, async ({ document_id, ...input }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'sales', document_id, 'update');
          const existing = await this.sales.findOne(document_id);
          const visible = this.sales.applyOrderAmountVisibility(existing, canViewOrderAmounts);
          if (visible.amounts_visible === false) throw new ForbiddenException('Tu usuario no puede editar documentos cuyo importe no puede consultar.');
          return textResult(await this.sales.update(document_id, input, identity.userId));
        });
      }
      for (const action of ['confirm', 'cancel', 'delete'] as const) {
        if (!salesActionAvailable(action)) continue;
        const name = ({ confirm: 'confirm_sales_document', cancel: 'cancel_sales_document', delete: 'delete_sales_document' })[action];
        server.registerTool(name, {
          title: ({ confirm: 'Confirmar documento de venta', cancel: 'Anular documento de venta', delete: 'Eliminar borrador de venta' })[action],
          description: ({ confirm: 'Confirma el documento aplicando validaciones, stock y demás efectos de negocio del ERP.', cancel: 'Anula el documento aplicando las reglas de reversión del ERP.', delete: 'Elimina un borrador de venta según las reglas del ERP.' })[action],
          inputSchema: { document_id: z.string().uuid(), assigned_to: z.string().uuid().optional(), confirm_empty_delivery_data: z.boolean().optional() },
          annotations: action === 'confirm' ? createsRecord : { ...createsRecord, destructiveHint: true }, _meta: oauth('sales:drafts.write'),
        }, async ({ document_id, assigned_to, confirm_empty_delivery_data }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'sales', document_id, action);
          if (action === 'confirm') return textResult(await this.sales.confirm(document_id, identity.userId, assigned_to, confirm_empty_delivery_data === true, can('product-prices.update')));
          if (action === 'cancel') return textResult(await this.sales.cancel(document_id, identity.userId));
          await this.sales.remove(document_id, identity.userId);
          return textResult({ document_id, deleted: true });
        });
      }
      if (salesActionAvailable('update')) {
        server.registerTool('accept_sales_order', {
          title: 'Aceptar orden de venta', description: 'Acepta una orden mediante el circuito del ERP. Requiere permiso de edición de la orden y creación de órdenes.',
          inputSchema: { document_id: z.string().uuid() }, annotations: createsRecord,
        }, async ({ document_id }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'sales', document_id, 'update');
          await this.documentAccess.assertCategory(identity.userId, identity.companyRole, 'sales', 'ORDER', 'create');
          return textResult(await this.sales.accept(document_id, identity.userId));
        });
        server.registerTool('deliver_sales_order', {
          title: 'Registrar entrega de orden de venta', description: 'Entrega la orden mediante el circuito de remitos del ERP.',
          inputSchema: { document_id: z.string().uuid() }, annotations: createsRecord,
        }, async ({ document_id }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'sales', document_id, 'update');
          await this.documentAccess.assertCategory(identity.userId, identity.companyRole, 'sales', 'REMITO', 'create');
          return textResult(await this.sales.deliver(document_id, identity.userId));
        });
        server.registerTool('partially_deliver_sales_order', {
          title: 'Registrar entrega parcial de orden', description: 'Registra las cantidades indicadas y genera el efecto de remito con reglas del ERP.',
          inputSchema: { document_id: z.string().uuid(), items: z.array(z.object({ document_item_id: z.string().uuid(), quantity: z.number().positive() })).min(1).max(100) }, annotations: createsRecord,
        }, async ({ document_id, items }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'sales', document_id, 'update');
          await this.documentAccess.assertCategory(identity.userId, identity.companyRole, 'sales', 'REMITO', 'create');
          return textResult(await this.sales.partialDeliver(document_id, items, identity.userId));
        });
        server.registerTool('partially_invoice_sales_order', {
          title: 'Facturar parcialmente orden de venta', description: 'Genera la factura parcial con las cantidades indicadas y validaciones del ERP.',
          inputSchema: { document_id: z.string().uuid(), items: z.array(z.object({ document_item_id: z.string().uuid(), quantity: z.number().positive() })).min(1).max(100) }, annotations: createsRecord,
        }, async ({ document_id, items }) => {
          await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'sales', document_id, 'update');
          await this.documentAccess.assertCategory(identity.userId, identity.companyRole, 'sales', 'INVOICE', 'create');
          return textResult(await this.sales.partialInvoice(document_id, items, identity.userId));
        });
      }
    }

    const canReadTasks = hasCrm && can('tasks.read');
    if (canReadTasks) {
      server.registerTool('list_crm_task_boards', {
        title: 'Ver tableros de tareas del CRM',
        description: 'Lista los tableros activos. Usá el ID del tablero para buscar tareas o elegir una columna.',
        inputSchema: { offset: z.number().int().min(0).max(10000).default(0) },
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async ({ offset }) => { requirePermission('tasks.read'); return textResult(await this.tasks.getBoards(offset, 30, identity.userId, identity.companyRole)); });

      server.registerTool('list_crm_task_columns', {
        title: 'Ver columnas de un tablero del CRM',
        description: 'Lista las columnas de un tablero para crear o mover una tarea.',
        inputSchema: { board_id: z.string().uuid() },
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async ({ board_id }) => { requirePermission('tasks.read'); await ensureBoardAccess(board_id); return textResult(await this.tasks.getBoardColumns(board_id)); });

      server.registerTool('search_crm_tasks', {
        title: 'Buscar tareas del CRM',
        description: 'Busca tareas por título o número dentro de un tablero activo. Devuelve hasta 30 resultados por página.',
        inputSchema: {
          board_id: z.string().uuid(),
          query: z.string().trim().min(1).max(120).optional(),
          offset: z.number().int().min(0).max(10000).default(0),
        },
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async ({ board_id, query, offset }) => {
        requirePermission('tasks.read'); await ensureBoardAccess(board_id);
        const taskNumber = query && /^(?:[a-z0-9]{1,8}-)?\d{1,9}$/i.test(query)
          ? Number(query.split('-').at(-1))
          : undefined;
        return textResult(await this.prisma.tasks.findMany({
          where: {
            board_id, deleted_at: null, board: { active: true, deleted_at: null },
            ...(query ? { OR: [
              { title: { contains: query, mode: 'insensitive' } },
              ...(taskNumber === undefined ? [] : [{ task_number: taskNumber }]),
            ] } : {}),
          },
          select: {
            id: true, board_id: true, task_number: true, title: true, priority: true,
            due_at: true, completed_at: true, assigned_to: true, parent_task_id: true,
            category_id: true, remaining_minutes: true,
            category: { select: { id: true, name: true } },
            column: { select: { id: true, name: true } },
          },
          orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
          skip: offset,
          take: 30,
        }));
      });

      server.registerTool('search_crm_task_members', {
        title: 'Buscar responsables de tareas del CRM',
        description: 'Busca usuarios activos de la empresa por nombre para asignarles una tarea.',
        inputSchema: { query: z.string().trim().min(1).max(120) },
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async ({ query }) => {
        requirePermission('tasks.read');
        const members = await this.db.getDefaultClient().company_users.findMany({
          where: {
            company_id: identity.companyId,
            user: { active: true, deleted_at: null, name: { contains: query, mode: 'insensitive' } },
          },
          select: { user: { select: { id: true, name: true } } },
          orderBy: [{ user: { name: 'asc' } }, { user_id: 'asc' }],
          take: 30,
        });
        return textResult(members.map(({ user }) => user));
      });
    }

    const taskFields = {
      title: z.string().trim().min(2).max(200),
      description: z.string().trim().max(5000).optional(),
      priority: z.enum(TaskPriorityDto).optional(),
      due_at: z.iso.datetime({ offset: true }).nullable().optional().describe('Vencimiento ISO 8601 con zona horaria'),
      assigned_to: z.string().uuid().nullable().optional(),
      members: z.array(z.object({
        user_id: z.string().uuid().describe('Usuario miembro de la empresa que participa de la tarea'),
        role: z.enum(['COLLABORATOR', 'REVIEWER', 'OBSERVER']).describe('Rol del miembro dentro de esta tarea'),
      })).max(50).optional().describe('Miembros de la tarea y su rol. El responsable asignado se informa por separado en assigned_to.'),
      column_id: z.string().uuid(),
      category_id: z.string().uuid().nullable().optional(),
      estimated_minutes: z.number().int().min(0).max(525600).nullable().optional()
        .describe('Tiempo restante estimado en minutos, guardado como remaining_minutes. No registra horas trabajadas.'),
    };
    const actor = { id: identity.userId };
    if (canReadTasks) {
      server.registerTool('list_crm_task_comments', {
        title: 'Ver comentarios de una tarea del CRM',
        description: 'Devuelve los comentarios de una tarea que el usuario puede consultar, con autor, fecha y reacciones.',
        inputSchema: { task_id: z.string().uuid() },
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async ({ task_id }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.tasks.getComments(task_id, identity.userId)); });

      server.registerTool('list_crm_task_categories', {
        title: 'Ver categorías de tareas del CRM',
        description: 'Lista categorías activas para asignarlas a una tarea.',
        inputSchema: { board_id: z.string().uuid().optional() },
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async ({ board_id }) => { requirePermission('tasks.read'); return textResult(await this.tasks.getCategories(board_id, identity.userId, identity.companyRole)); });
    }
    if (hasCrm && can('tasks.create')) {
      server.registerTool('create_crm_task', {
        title: 'Crear una tarea en el CRM',
        description: 'Crea una tarea. Para una subtarea indicá parent_task_id. Hereda el tablero, columna y cliente de la tarea principal. estimated_minutes indica el tiempo restante estimado.',
        inputSchema: {
          board_id: z.string().uuid().optional(),
          ...taskFields,
          column_id: taskFields.column_id.optional(),
          parent_task_id: z.string().uuid().optional(),
          party_id: z.string().uuid().optional(),
        },
        annotations: createsRecord,
        _meta: oauth('crm:tasks.write'),
      }, async ({ board_id, parent_task_id, estimated_minutes, ...task }) => {
        requirePermission('tasks.create');
        if (parent_task_id) {
          await ensureTaskAccess(parent_task_id);
          const parent = await this.prisma.tasks.findFirst({
            where: { id: parent_task_id, deleted_at: null },
            select: { board_id: true, column_id: true, party_id: true },
          });
          if (!parent) throw new NotFoundException('Tarea principal no encontrada');
          if ((board_id && board_id !== parent.board_id) || (task.column_id && task.column_id !== parent.column_id)
            || (task.party_id && task.party_id !== parent.party_id)) {
            throw new Error('Las subtareas heredan tablero, columna y cliente de su tarea principal.');
          }
          const created = await this.tasks.createSubtask(parent_task_id, {
            title: task.title, description: task.description, category_id: task.category_id,
            priority: task.priority, due_at: task.due_at ?? undefined, remaining_minutes: estimated_minutes ?? undefined,
          }, actor);
          if (task.assigned_to !== undefined || task.members !== undefined) {
            await this.tasks.updateTask(created.id, {
              ...(task.assigned_to !== undefined ? { assigned_to: task.assigned_to } : {}),
              ...(task.members !== undefined ? { members: task.members } : {}),
            }, actor);
          }
          return textResult(created);
        }
        if (!board_id || !task.column_id) throw new Error('Indicá tablero y columna para crear una tarea principal');
        await ensureBoardAccess(board_id);
        return textResult(await this.tasks.createTask(board_id, {
          ...task, column_id: task.column_id, remaining_minutes: estimated_minutes,
        }, actor));
      });
    }
    if (hasCrm && can('tasks.comment')) {
      server.registerTool('add_crm_task_comment', {
        title: 'Comentar una tarea del CRM',
        description: 'Publica un comentario en una tarea existente del CRM usando el permiso tasks.comment. No reemplaza ni edita la descripción de la tarea. El comentario queda registrado con el usuario conectado y activa las notificaciones configuradas para comentarios.',
        inputSchema: {
          task_id: z.string().uuid(),
          content: z.string().trim().min(1).max(5000).describe('Texto que se publicará como comentario de la tarea'),
        },
        annotations: createsRecord,
        _meta: oauth('crm:tasks.write'),
      }, async ({ task_id, content }) => { requirePermission('tasks.comment'); await ensureTaskAccess(task_id); return textResult(await this.tasks.createComment(task_id, { content }, actor)); });
    }
    if (hasCrm && can('tasks.update')) {
      server.registerTool('update_crm_task', {
        title: 'Editar o mover una tarea del CRM',
        description: 'Cambia los campos indicados de una tarea. Una columna nueva debe pertenecer al mismo tablero. Si el tablero requiere registrar trabajo al mover, usá work_log con minutos reales informados por el usuario.',
        inputSchema: {
          task_id: z.string().uuid(),
          ...taskFields,
          title: taskFields.title.optional(),
          column_id: taskFields.column_id.optional(),
          work_log: z.object({
            minutes: z.number().int().min(1).max(525600),
            description: z.string().trim().max(500).optional(),
          }).optional(),
        },
        annotations: createsRecord,
        _meta: oauth('crm:tasks.write'),
      }, async ({ task_id, ...changes }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.updateTask(task_id, changes, actor)); });
    }

    if (hasCrm && can('tasks.read')) {
      server.registerTool('get_crm_notification_settings', {
        title: 'Ver configuración de notificaciones CRM', description: 'Consulta las opciones de notificación de tareas de la empresa.',
        inputSchema: {}, annotations: readOnly, _meta: oauth(),
      }, async () => { requirePermission('tasks.read'); return textResult(await this.tasks.getNotificationSettings()); });
      server.registerTool('get_crm_task', {
        title: 'Ver detalle de tarea CRM', description: 'Devuelve el detalle completo de una tarea, subtareas, etiquetas, categoría y relaciones disponibles para el usuario.',
        inputSchema: { task_id: z.string().uuid() }, annotations: readOnly, _meta: oauth('erp:read'),
      }, async ({ task_id }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.tasks.getTask(task_id)); });
      server.registerTool('get_crm_task_history', {
        title: 'Ver historial de tarea CRM', description: 'Consulta el historial de cambios de una tarea; cursor es el identificador desde el que continuar.',
        inputSchema: { task_id: z.string().uuid(), cursor: z.string().optional() }, annotations: readOnly, _meta: oauth('erp:read'),
      }, async ({ task_id, cursor }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.tasks.getTaskHistory(task_id, cursor)); });
      server.registerTool('get_crm_task_work_logs', {
        title: 'Ver tiempos registrados en tarea', description: 'Lista tiempos de trabajo cargados para la tarea.',
        inputSchema: { task_id: z.string().uuid() }, annotations: readOnly, _meta: oauth('erp:read'),
      }, async ({ task_id }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.tasks.getWorkLogs(task_id)); });
      server.registerTool('get_crm_task_checklists', {
        title: 'Ver listas de verificación de tarea', description: 'Consulta checklists e ítems de una tarea.',
        inputSchema: { task_id: z.string().uuid() }, annotations: readOnly, _meta: oauth('erp:read'),
      }, async ({ task_id }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.tasks.getChecklists(task_id)); });
      server.registerTool('get_crm_task_recurrence', {
        title: 'Ver recurrencia de tarea', description: 'Consulta la regla de recurrencia configurada para una tarea.',
        inputSchema: { task_id: z.string().uuid() }, annotations: readOnly, _meta: oauth('erp:read'),
      }, async ({ task_id }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.taskRecurrences.getForTask(task_id)); });
      server.registerTool('list_crm_boards', {
        title: 'Listar tableros CRM', description: 'Lista tableros CRM que el usuario puede consultar.',
        inputSchema: { skip: z.number().int().min(0).default(0), take: z.number().int().min(1).max(100).default(50) }, annotations: readOnly, _meta: oauth(),
      }, async ({ skip, take }) => { requirePermission('tasks.read'); return textResult(await this.tasks.getBoards(skip, take, identity.userId, identity.companyRole)); });
      server.registerTool('list_my_crm_tasks', {
        title: 'Ver mis tareas CRM', description: 'Lista las tareas del usuario conectado para una fecha determinada.',
        inputSchema: { date: z.string().min(10).max(35) }, annotations: readOnly, _meta: oauth(),
      }, async ({ date }) => { requirePermission('tasks.read'); return textResult(await this.tasks.getMyTasks(date, identity.userId, identity.companyRole)); });
      server.registerTool('get_crm_follow_up', {
        title: 'Ver seguimientos próximos del CRM', description: 'Consulta tareas que requieren seguimiento en el rango de días indicado.',
        inputSchema: { days: z.number().int().min(1).max(90).default(7) }, annotations: readOnly, _meta: oauth(),
      }, async ({ days }) => { requirePermission('tasks.read'); return textResult(await this.tasks.getTaskFollowUps(identity.userId, days, identity.companyRole)); });
      server.registerTool('get_crm_sales_pipeline', {
        title: 'Consultar pipeline de ventas CRM', description: 'Consulta el pipeline por etapa con filtros de tablero, tercero, responsable y paginación.',
        inputSchema: { stage: z.enum(['NEW', 'CONTACT', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST']).optional(), page: z.number().int().min(1).max(10000).optional(), party_id: z.string().uuid().optional(), party_ids: z.string().max(1000).optional(), search: z.string().max(120).optional(), member_ids: z.string().max(1000).optional(), label_ids: z.string().max(1000).optional(), category_ids: z.string().max(1000).optional(), completion: z.enum(['ALL', 'OPEN', 'COMPLETED']).optional(), priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(), due_status: z.enum(['ALL', 'NO_DUE', 'OVERDUE', 'TODAY', 'TOMORROW']).optional() }, annotations: readOnly, _meta: oauth(),
      }, async (query) => { requirePermission('tasks.read'); return textResult(await this.tasks.getSalesPipeline(query as any, identity.userId, identity.companyRole)); });
      server.registerTool('search_crm_sales_candidates', {
        title: 'Buscar oportunidades CRM', description: 'Busca tareas candidatas del pipeline de ventas por título, cliente o número.',
        inputSchema: { search: z.string().trim().min(2).max(160) }, annotations: readOnly, _meta: oauth(),
      }, async ({ search }) => { requirePermission('tasks.read'); return textResult(await this.tasks.getSalesCandidates(search, identity.userId, identity.companyRole)); });
      server.registerTool('get_crm_board_time_summary', {
        title: 'Ver resumen de tiempos de tablero', description: 'Consulta tiempo estimado y trabajado en un tablero con filtros opcionales.',
        inputSchema: { board_id: z.string().uuid(), party_id: z.string().uuid().optional(), search: z.string().max(120).optional(), member_ids: z.string().max(1000).optional(), completion: z.enum(['ALL', 'OPEN', 'COMPLETED']).optional() }, annotations: readOnly, _meta: oauth(),
      }, async ({ board_id, ...query }) => { requirePermission('tasks.read'); await ensureBoardAccess(board_id); return textResult(await this.tasks.getBoardTimeSummary(board_id, query as any, identity.userId)); });
      server.registerTool('get_crm_board', {
        title: 'Ver tablero CRM', description: 'Consulta tareas y columnas de un tablero, con filtros opcionales por búsqueda, cliente y responsable.',
        inputSchema: { board_id: z.string().uuid(), search: z.string().max(120).optional(), party_id: z.string().uuid().optional(), member_ids: z.string().max(1000).optional() }, annotations: readOnly, _meta: oauth(),
      }, async ({ board_id, ...query }) => { requirePermission('tasks.read'); await ensureBoardAccess(board_id); return textResult(await this.tasks.getBoard(board_id, query as any, identity.userId)); });
      server.registerTool('list_crm_board_columns', {
        title: 'Listar columnas de tablero CRM', description: 'Devuelve las columnas y su orden para un tablero.',
        inputSchema: { board_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ board_id }) => { requirePermission('tasks.read'); await ensureBoardAccess(board_id); return textResult(await this.tasks.getBoardColumns(board_id)); });
      server.registerTool('list_crm_board_members', {
        title: 'Listar miembros del tablero CRM', description: 'Consulta miembros y roles de un tablero al que el usuario tiene acceso.',
        inputSchema: { board_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ board_id }) => { requirePermission('tasks.read'); await ensureBoardAccess(board_id); return textResult(await this.tasks.getBoardMembers(board_id, identity.userId, identity.companyRole)); });
      server.registerTool('list_crm_members', {
        title: 'Listar usuarios para tareas CRM', description: 'Lista usuarios que se pueden asignar o invitar a tareas.',
        inputSchema: {}, annotations: readOnly, _meta: oauth(),
      }, async () => { requirePermission('tasks.read'); return textResult(await this.tasks.getMembers()); });
      server.registerTool('list_crm_labels', {
        title: 'Listar etiquetas CRM', description: 'Lista etiquetas disponibles para organizar tareas.',
        inputSchema: {}, annotations: readOnly, _meta: oauth(),
      }, async () => { requirePermission('tasks.read'); return textResult(await this.tasks.getLabels()); });
      server.registerTool('list_crm_tasks_by_party', {
        title: 'Listar tareas de cliente o tercero', description: 'Consulta tareas relacionadas a una parte interesada, con un máximo de 100.',
        inputSchema: { party_id: z.string().uuid(), limit: z.number().int().min(1).max(100).default(50) }, annotations: readOnly, _meta: oauth(),
      }, async ({ party_id, limit }) => { requirePermission('tasks.read'); return textResult(await this.tasks.getTasksByParty(party_id, limit)); });
      server.registerTool('list_crm_task_recurrences', {
        title: 'Listar recurrencias de tablero', description: 'Lista series recurrentes de un tablero con filtro de estado y paginación limitada.',
        inputSchema: { board_id: z.string().uuid(), status: z.enum(['ACTIVE', 'PAUSED', 'FINISHED', 'CANCELLED', 'ALL']).optional(), take: z.number().int().min(1).max(200).default(100), cursor: z.string().optional() }, annotations: readOnly, _meta: oauth(),
      }, async ({ board_id, ...query }) => { requirePermission('tasks.read'); await ensureBoardAccess(board_id); return textResult(await this.taskRecurrences.listBoard(board_id, query as any)); });
      server.registerTool('get_crm_task_relation_candidates', {
        title: 'Buscar tareas para relacionar', description: 'Busca tareas disponibles para crear una relación con la tarea indicada.',
        inputSchema: { task_id: z.string().uuid(), search: z.string().max(120).optional() }, annotations: readOnly, _meta: oauth(),
      }, async ({ task_id, search }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.tasks.getTaskRelationCandidates(task_id, { search } as any, identity.userId, identity.companyRole)); });
      if (can('tasks.create') && can('tasks.update')) server.registerTool('convert_crm_checklist_item_to_task', {
        title: 'Convertir checklist en tarea', description: 'Crea una tarea desde un ítem de checklist usando las reglas del tablero y conserva el vínculo con la tarea original.',
        inputSchema: { item_id: z.string().uuid() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ item_id }) => { requirePermission('tasks.create'); requirePermission('tasks.update'); await ensureChecklistItemAccess(item_id); return textResult(await this.tasks.convertChecklistItemToTask(item_id, actor as any)); });
      server.registerTool('preview_crm_task_recurrence', {
        title: 'Previsualizar recurrencia de tarea', description: 'Calcula próximas fechas de una regla recurrente sin crear tareas ni modificar datos.',
        inputSchema: { frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']), interval: z.number().int().min(1).max(365).default(1), weekdays: z.array(z.number().int().min(0).max(6)).optional(), monthly_mode: z.enum(['DAY_OF_MONTH', 'LAST_DAY', 'LAST_WEEKDAY']).optional(), starts_at: z.string(), due_offset_minutes: z.number().int().min(0).max(525600).nullable().optional(), ends_at: z.string().nullable().optional(), occurrence_limit: z.number().int().min(1).max(10000).nullable().optional(), count: z.number().int().min(1).max(12).default(4) }, annotations: readOnly, _meta: oauth(),
      }, async ({ count, ...rule }) => { requirePermission('tasks.read'); return textResult(this.taskRecurrences.preview(rule as any, count)); });
      server.registerTool('project_crm_recurrence_occurrences', {
        title: 'Ver próximas tareas recurrentes', description: 'Proyecta ocurrencias de recurrencias de un tablero entre dos fechas; no crea tareas.',
        inputSchema: { board_id: z.string().uuid(), from: z.string(), to: z.string() }, annotations: readOnly, _meta: oauth(),
      }, async ({ board_id, from, to }) => { requirePermission('tasks.read'); await ensureBoardAccess(board_id); return textResult(await this.taskRecurrences.projectBoardOccurrences(board_id, { from, to } as any)); });
      server.registerTool('list_crm_task_erp_links', {
        title: 'Ver documentos vinculados a tarea', description: 'Lista documentos de ventas, pagos o cheques vinculados a una tarea; el servicio valida acceso a cada registro.',
        inputSchema: { task_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ task_id }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.taskErpLinks.getLinks(task_id, actor as any, identity.companyRole)); });
      server.registerTool('search_crm_task_erp_link_candidates', {
        title: 'Buscar documentos para vincular a tarea', description: 'Busca presupuestos, órdenes, facturas, pagos o cheques que el usuario tenga permiso para consultar.',
        inputSchema: { task_id: z.string().uuid(), type: z.enum(['SALES_QUOTE', 'SALES_ORDER', 'SALES_INVOICE', 'PAYMENT', 'CHECK']), search: z.string().max(120).optional() }, annotations: readOnly, _meta: oauth(),
      }, async ({ task_id, ...query }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.taskErpLinks.getCandidates(task_id, query as any, actor as any, identity.companyRole)); });
      server.registerTool('list_crm_tasks_for_erp_record', {
        title: 'Ver tareas vinculadas a documento ERP', description: 'Lista tareas relacionadas con un documento o registro de tesorería, respetando permisos de lectura de ese registro.',
        inputSchema: { type: z.enum(['SALES_QUOTE', 'SALES_ORDER', 'SALES_INVOICE', 'PAYMENT', 'CHECK']), record_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ type, record_id }) => { requirePermission('tasks.read'); return textResult(await this.taskErpLinks.getTasksForRecord(type, record_id, actor as any, identity.companyRole)); });
      server.registerTool('get_crm_task_shares', {
        title: 'Ver empresas y usuarios con acceso a tarea', description: 'Consulta la configuración de compartición externa de una tarea.',
        inputSchema: { task_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ task_id }) => { requirePermission('tasks.read'); await ensureTaskAccess(task_id); return textResult(await this.tasks.getTaskExternalShares(task_id)); });
      server.registerTool('get_crm_task_share_candidates', {
        title: 'Buscar empresas para compartir tarea', description: 'Lista empresas compatibles para compartir la tarea.',
        inputSchema: { task_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ task_id }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.getTaskShareCandidates(task_id)); });
      server.registerTool('get_crm_task_share_users', {
        title: 'Listar usuarios de empresa para compartir tarea', description: 'Devuelve usuarios activos de la empresa destinataria que pueden recibir la tarea.',
        inputSchema: { task_id: z.string().uuid(), recipient_company_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ task_id, recipient_company_id }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.getTaskShareUsers(task_id, recipient_company_id)); });
      server.registerTool('list_shared_crm_tasks', {
        title: 'Listar tareas compartidas recibidas', description: 'Lista tareas compartidas con el usuario conectado en esta empresa.',
        inputSchema: {}, annotations: readOnly, _meta: oauth(),
      }, async () => { requirePermission('tasks.read'); return textResult(await this.tasks.getSharedTasks()); });
    }
    if (hasCrm && can('tasks.update')) {
      server.registerTool('set_crm_task_completion', {
        title: 'Completar o reabrir tarea CRM', description: 'Cambia el estado de finalización. Si el tablero exige registrar trabajo en esta transición, incluí minutos reales en work_log.',
        inputSchema: { task_id: z.string().uuid(), completed: z.boolean(), work_log: z.object({ minutes: z.number().int().min(1).max(525600), remaining_minutes: z.number().int().min(0).max(525600).nullable().optional(), description: z.string().max(500).optional() }).optional() },
        annotations: createsRecord, _meta: oauth('crm:tasks.write'),
      }, async ({ task_id, completed, work_log }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.setTaskCompletion(task_id, { completed, work_log } as any, actor as any)); });
      server.registerTool('create_crm_checklist', {
        title: 'Crear checklist de tarea', description: 'Agrega una lista de verificación a una tarea.',
        inputSchema: { task_id: z.string().uuid(), title: z.string().trim().min(1).max(120) }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, title }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.createChecklist(task_id, { title } as any, actor as any)); });
      server.registerTool('add_crm_checklist_item', {
        title: 'Agregar ítem a checklist', description: 'Agrega un punto de verificación a una lista existente.',
        inputSchema: { checklist_id: z.string().uuid(), content: z.string().trim().min(1).max(500) }, annotations: createsRecord, _meta: oauth(),
      }, async ({ checklist_id, content }) => { requirePermission('tasks.update'); await ensureChecklistAccess(checklist_id); return textResult(await this.tasks.createChecklistItem(checklist_id, { content } as any, actor as any)); });
      server.registerTool('update_crm_checklist_item', {
        title: 'Editar ítem de checklist', description: 'Cambia el texto o marca como completado un ítem.',
        inputSchema: { item_id: z.string().uuid(), content: z.string().trim().min(1).max(500).optional(), completed: z.boolean().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ item_id, ...changes }) => { requirePermission('tasks.update'); await ensureChecklistItemAccess(item_id); return textResult(await this.tasks.updateChecklistItem(item_id, changes as any, actor as any)); });
      server.registerTool('delete_crm_checklist_item', {
        title: 'Eliminar ítem de checklist', description: 'Elimina un ítem de checklist.',
        inputSchema: { item_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ item_id }) => { requirePermission('tasks.update'); await ensureChecklistItemAccess(item_id); return textResult(await this.tasks.deleteChecklistItem(item_id, actor as any)); });
      server.registerTool('delete_crm_checklist', {
        title: 'Eliminar checklist', description: 'Elimina una lista de verificación.',
        inputSchema: { checklist_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ checklist_id }) => { requirePermission('tasks.update'); await ensureChecklistAccess(checklist_id); return textResult(await this.tasks.deleteChecklist(checklist_id, actor as any)); });
      server.registerTool('create_crm_task_relation', {
        title: 'Vincular tareas CRM', description: 'Crea una relación de bloqueo, dependencia, complemento o relación informativa entre tareas.',
        inputSchema: { task_id: z.string().uuid(), related_task_id: z.string().uuid(), relation_type: z.enum(['BLOCKS', 'BLOCKED_BY', 'RELATES_TO', 'COMPLEMENTS']) }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, related_task_id, relation_type }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); await ensureTaskAccess(related_task_id); return textResult(await this.tasks.createTaskRelation(task_id, { related_task_id, relation_type } as any, actor as any)); });
      server.registerTool('remove_crm_task_relation', {
        title: 'Desvincular tareas CRM', description: 'Elimina la relación entre dos tareas.',
        inputSchema: { task_id: z.string().uuid(), related_task_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ task_id, related_task_id }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.deleteTaskRelation(task_id, related_task_id, actor as any)); });
      server.registerTool('add_crm_task_work_log', {
        title: 'Registrar tiempo trabajado', description: 'Registra minutos trabajados reales y, opcionalmente, el tiempo restante. No inicia un temporizador.',
        inputSchema: { task_id: z.string().uuid(), minutes: z.number().int().min(1).max(525600), remaining_minutes: z.number().int().min(0).max(525600).nullable().optional(), description: z.string().max(500).optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, ...workLog }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.addManualWorkLog(task_id, workLog as any, actor as any)); });
      server.registerTool('start_crm_task_timer', {
        title: 'Iniciar temporizador de tarea', description: 'Inicia un temporizador para una tarea asignado al usuario conectado.',
        inputSchema: { task_id: z.string().uuid() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.startTaskTimer(task_id, actor as any, false)); });
      server.registerTool('pause_crm_task_timer', {
        title: 'Pausar temporizador de tarea', description: 'Pausa el temporizador indicado.',
        inputSchema: { task_id: z.string().uuid(), timer_key: z.string().uuid() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, timer_key }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.pauseTaskTimer(actor as any, { task_id, timer_key })); });
      server.registerTool('resume_crm_task_timer', {
        title: 'Reanudar temporizador de tarea', description: 'Reanuda el temporizador indicado.',
        inputSchema: { task_id: z.string().uuid(), timer_key: z.string().uuid() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, timer_key }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.resumeTaskTimer(actor as any, { task_id, timer_key })); });
      server.registerTool('finish_crm_task_timer', {
        title: 'Finalizar temporizador de tarea', description: 'Cierra el temporizador y guarda el tiempo trabajado con una descripción opcional.',
        inputSchema: { task_id: z.string().uuid(), timer_key: z.string().uuid(), description: z.string().max(500).optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, timer_key, description }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.finishTaskTimer({ description } as any, actor as any, { task_id, timer_key })); });
      server.registerTool('create_crm_task_category', {
        title: 'Crear categoría CRM', description: 'Crea una categoría en un tablero.',
        inputSchema: { board_id: z.string().uuid(), name: z.string().trim().min(1).max(60), color: z.string().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ board_id, ...dto }) => { requirePermission('tasks.update'); return textResult(await this.tasks.createCategory(board_id, dto as any, actor as any, identity.companyRole)); });
      server.registerTool('update_crm_task_category', {
        title: 'Editar categoría CRM', description: 'Edita o desactiva una categoría existente.',
        inputSchema: { category_id: z.string().uuid(), name: z.string().trim().min(1).max(60).optional(), color: z.string().optional(), active: z.boolean().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ category_id, ...dto }) => { requirePermission('tasks.update'); return textResult(await this.tasks.updateCategory(category_id, dto as any)); });
      server.registerTool('create_crm_label', {
        title: 'Crear etiqueta CRM', description: 'Crea una etiqueta disponible para tareas.',
        inputSchema: { name: z.string().max(50).nullable().optional(), color: z.string().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async (dto) => { requirePermission('tasks.update'); return textResult(await this.tasks.createLabel(dto as any, actor as any)); });
      server.registerTool('update_crm_label', {
        title: 'Editar etiqueta CRM', description: 'Edita una etiqueta de tareas.',
        inputSchema: { label_id: z.string().uuid(), name: z.string().max(50).nullable().optional(), color: z.string().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ label_id, ...dto }) => { requirePermission('tasks.update'); return textResult(await this.tasks.updateLabel(label_id, dto as any)); });
      server.registerTool('update_crm_board_members', {
        title: 'Administrar miembros de tablero CRM', description: 'Reemplaza la lista de miembros del tablero. El usuario conectado debe tener permisos de administración del tablero.',
        inputSchema: { board_id: z.string().uuid(), members: z.array(z.object({ user_id: z.string().uuid(), role: z.enum(['MANAGER', 'MEMBER']) })).max(200) }, annotations: createsRecord, _meta: oauth(),
      }, async ({ board_id, members }) => { requirePermission('tasks.update'); await this.tasks.assertBoardAccess(board_id, identity.userId, identity.companyRole, true); return textResult(await this.tasks.updateBoardMembers(board_id, members as any, actor as any, identity.companyRole)); });
      server.registerTool('share_crm_task_with_company', {
        title: 'Compartir tarea CRM con otra empresa', description: 'Comparte una tarea con usuarios de una empresa destinataria; se respetan las validaciones de colaboración entre empresas.',
        inputSchema: { task_id: z.string().uuid(), recipient_company_id: z.string().uuid(), user_ids: z.array(z.string().uuid()).min(1).max(200), include_subtasks: z.boolean().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, ...dto }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.createTaskExternalShare(task_id, dto as any, actor as any)); });
      server.registerTool('remove_crm_task_share', {
        title: 'Revocar tarea compartida', description: 'Revoca una invitación externa de tarea.',
        inputSchema: { share_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ share_id }) => { requirePermission('tasks.update'); return textResult(await this.tasks.deleteTaskExternalShare(share_id)); });
    }
    if (hasCrm && can('tasks.delete')) {
      server.registerTool('delete_crm_task', {
        title: 'Eliminar tarea CRM', description: 'Elimina una tarea y respeta las protecciones del servicio de tareas.',
        inputSchema: { task_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ task_id }) => { requirePermission('tasks.delete'); await ensureTaskAccess(task_id); return textResult(await this.tasks.deleteTask(task_id, actor as any)); });
    }
    if (hasCrm && can('tasks.comment')) {
      server.registerTool('edit_crm_task_comment', {
        title: 'Editar comentario de tarea', description: 'Edita un comentario con las reglas de autoría y edición del CRM.',
        inputSchema: { task_id: z.string().uuid(), comment_id: z.string().uuid(), content: z.string().trim().min(1).max(5000) }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, comment_id, content }) => { requirePermission('tasks.comment'); await ensureTaskAccess(task_id); return textResult(await this.tasks.updateComment(task_id, comment_id, { content } as any, actor as any)); });
      server.registerTool('delete_crm_task_comment', {
        title: 'Eliminar comentario de tarea', description: 'Elimina un comentario aplicando las reglas de autoría del CRM.',
        inputSchema: { task_id: z.string().uuid(), comment_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ task_id, comment_id }) => { requirePermission('tasks.comment'); await ensureTaskAccess(task_id); return textResult(await this.tasks.deleteComment(task_id, comment_id, actor as any)); });
      server.registerTool('react_to_crm_task_comment', {
        title: 'Reaccionar a comentario de tarea', description: 'Agrega una reacción permitida al comentario.',
        inputSchema: { task_id: z.string().uuid(), comment_id: z.string().uuid(), emoji: z.enum(['👍', '❤️', '😂', '😮', '😢', '🙏', '🎉', '🔥']) }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, comment_id, emoji }) => { requirePermission('tasks.comment'); await ensureTaskAccess(task_id); return textResult(await this.tasks.setCommentReaction(task_id, comment_id, { emoji } as any, actor as any)); });
      server.registerTool('remove_crm_task_comment_reaction', {
        title: 'Quitar reacción de comentario', description: 'Quita la reacción del usuario conectado.',
        inputSchema: { task_id: z.string().uuid(), comment_id: z.string().uuid() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, comment_id }) => { requirePermission('tasks.comment'); await ensureTaskAccess(task_id); return textResult(await this.tasks.removeCommentReaction(task_id, comment_id, actor as any)); });
    }
    if (hasCrm && can('tasks.read')) {
      server.registerTool('list_crm_task_timers', {
        title: 'Listar temporizadores de tareas', description: 'Consulta los temporizadores del usuario conectado.',
        inputSchema: { cursor: z.string().uuid().optional() }, annotations: readOnly, _meta: oauth(),
      }, async ({ cursor }) => { requirePermission('tasks.read'); return textResult(await this.tasks.listTaskTimers(actor as any, cursor)); });
    }
    if (hasCrm && can('tasks.create') && can('tasks.update')) {
      server.registerTool('create_crm_task_recurrence', {
        title: 'Programar recurrencia de tarea', description: 'Crea una serie recurrente para una tarea con frecuencia, intervalo, fechas y columna destino.',
        inputSchema: { task_id: z.string().uuid(), destination_column_id: z.string().uuid(), frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']), interval: z.number().int().min(1).max(365).default(1), weekdays: z.array(z.number().int().min(0).max(6)).optional(), monthly_mode: z.enum(['DAY_OF_MONTH', 'LAST_DAY', 'LAST_WEEKDAY']).optional(), starts_at: z.string(), due_offset_minutes: z.number().int().min(0).max(525600).nullable().optional(), ends_at: z.string().nullable().optional(), occurrence_limit: z.number().int().min(1).max(10000).nullable().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, ...rule }) => { requirePermission('tasks.create'); requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.taskRecurrences.createForTask(task_id, rule as any, actor as any)); });
      server.registerTool('update_crm_task_recurrence', {
        title: 'Editar o pausar recurrencia', description: 'Actualiza reglas o estado ACTIVE, PAUSED o CANCELLED de una serie recurrente.',
        inputSchema: { series_id: z.string().uuid(), frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']).optional(), interval: z.number().int().min(1).max(365).optional(), weekdays: z.array(z.number().int().min(0).max(6)).optional(), monthly_mode: z.enum(['DAY_OF_MONTH', 'LAST_DAY', 'LAST_WEEKDAY']).optional(), starts_at: z.string().optional(), due_offset_minutes: z.number().int().min(0).max(525600).nullable().optional(), ends_at: z.string().nullable().optional(), occurrence_limit: z.number().int().min(1).max(10000).nullable().optional(), destination_column_id: z.string().uuid().optional(), status: z.enum(['ACTIVE', 'PAUSED', 'CANCELLED']).optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ series_id, ...changes }) => { requirePermission('tasks.update'); await ensureRecurrenceAccess(series_id); return textResult(await this.taskRecurrences.update(series_id, changes as any)); });
    }
    if (hasCrm && can('tasks.read')) {
      server.registerTool('has_shared_crm_tasks', {
        title: 'Consultar si recibiste tareas compartidas', description: 'Indica si esta conexión tiene tareas compartidas disponibles.',
        inputSchema: {}, annotations: readOnly, _meta: oauth(),
      }, async () => { requirePermission('tasks.read'); return textResult({ available: await this.tasks.hasSharedTasks() }); });
    }
    if (hasCrm && can('tasks.update')) {
      server.registerTool('create_crm_task_erp_link', {
        title: 'Vincular documento ERP a tarea', description: 'Vincula a la tarea un documento de ventas o registro de tesorería que el usuario tenga permitido consultar.',
        inputSchema: { task_id: z.string().uuid(), type: z.enum(['SALES_QUOTE', 'SALES_ORDER', 'SALES_INVOICE', 'PAYMENT', 'CHECK']), record_id: z.string().uuid() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, type, record_id }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.taskErpLinks.createLink(task_id, { type, record_id } as any, actor as any, identity.companyRole)); });
      server.registerTool('remove_crm_task_erp_link', {
        title: 'Desvincular documento ERP de tarea', description: 'Elimina una asociación entre una tarea y un documento.',
        inputSchema: { task_id: z.string().uuid(), link_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ task_id, link_id }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.taskErpLinks.deleteLink(task_id, link_id, actor as any)); });
      server.registerTool('update_crm_board', {
        title: 'Editar tablero CRM', description: 'Edita nombre, descripción, cliente asociado y columnas según las reglas de acceso al tablero.',
        inputSchema: { board_id: z.string().uuid(), name: z.string().trim().min(2).max(120), description: z.string().max(500).nullable().optional(), party_id: z.string().uuid().nullable().optional(), columns: z.array(z.object({ id: z.string().uuid().optional(), name: z.string().trim().min(1).max(80) })).min(2).max(50) }, annotations: createsRecord, _meta: oauth(),
      }, async ({ board_id, ...dto }) => { requirePermission('tasks.update'); await ensureBoardAccess(board_id, true); return textResult(await this.tasks.updateBoard(board_id, dto as any, actor as any)); });
      server.registerTool('update_crm_sales_stage', {
        title: 'Cambiar etapa de oportunidad CRM', description: 'Actualiza la etapa comercial de una tarea del pipeline.',
        inputSchema: { task_id: z.string().uuid(), stage: z.enum(['NEW', 'CONTACT', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST']).nullable() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ task_id, stage }) => { requirePermission('tasks.update'); await ensureTaskAccess(task_id); return textResult(await this.tasks.updateSalesStage(task_id, stage as any, identity.userId)); });
      server.registerTool('update_crm_board_settings', {
        title: 'Configurar tablero CRM', description: 'Configura si mover tareas exige registrar trabajo y las opciones del temporizador.',
        inputSchema: { board_id: z.string().uuid(), require_work_log_on_transition: z.boolean(), allow_task_timer: z.boolean().optional(), task_timer_max_hours: z.number().int().min(1).max(8).optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ board_id, ...dto }) => { requirePermission('tasks.update'); await ensureBoardAccess(board_id, true); return textResult(await this.tasks.updateBoardSettings(board_id, dto as any, actor as any)); });
      server.registerTool('move_crm_column', {
        title: 'Cambiar orden de columna CRM', description: 'Actualiza la posición de una columna en su tablero.',
        inputSchema: { column_id: z.string().uuid(), position: z.number().int().min(0) }, annotations: createsRecord, _meta: oauth(),
      }, async ({ column_id, position }) => { requirePermission('tasks.update'); await ensureColumnAccess(column_id, true); return textResult(await this.tasks.moveColumn(column_id, { position } as any, actor as any)); });
      server.registerTool('move_all_crm_column_tasks', {
        title: 'Mover tareas de columna', description: 'Mueve todas las tareas de una columna a otra del mismo tablero según las reglas del CRM.',
        inputSchema: { column_id: z.string().uuid(), target_column_id: z.string().uuid() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ column_id, target_column_id }) => { requirePermission('tasks.update'); await ensureColumnAccess(column_id, true); await ensureColumnAccess(target_column_id, true); return textResult(await this.tasks.moveAllTasks(column_id, { target_column_id } as any, actor as any)); });
      server.registerTool('set_crm_column_preferences', {
        title: 'Fijar o seguir columna CRM', description: 'Actualiza si el usuario conectado fija o sigue una columna.',
        inputSchema: { column_id: z.string().uuid(), is_pinned: z.boolean().optional(), is_watching: z.boolean().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ column_id, ...preferences }) => { requirePermission('tasks.update'); await ensureColumnAccess(column_id); return textResult(await this.tasks.updateColumnPreferences(column_id, identity.userId, preferences as any)); });
    }
    if (hasCrm && can('tasks.create')) {
      server.registerTool('create_crm_board', {
        title: 'Crear tablero CRM', description: 'Crea un tablero con columnas iniciales y opciones de seguimiento.',
        inputSchema: { name: z.string().trim().min(2).max(120), task_key_prefix: z.string().regex(/^[A-Za-z0-9]{1,8}$/).optional(), description: z.string().max(500).optional(), party_id: z.string().uuid().nullable().optional(), columns: z.array(z.string().trim().min(1).max(80)).min(2).max(12).optional(), require_work_log_on_transition: z.boolean().optional(), allow_task_timer: z.boolean().optional(), task_timer_max_hours: z.number().int().min(1).max(8).optional() }, annotations: createsRecord, _meta: oauth(),
      }, async (dto) => { requirePermission('tasks.create'); return textResult(await this.tasks.createBoard(dto as any, actor as any)); });
      server.registerTool('create_crm_board_column', {
        title: 'Crear columna de tablero CRM', description: 'Agrega una columna a un tablero que el usuario administra.',
        inputSchema: { board_id: z.string().uuid(), name: z.string().trim().min(1).max(80) }, annotations: createsRecord, _meta: oauth(),
      }, async ({ board_id, name }) => { requirePermission('tasks.create'); await ensureBoardAccess(board_id, true); return textResult(await this.tasks.createColumn(board_id, { name } as any, actor as any)); });
      server.registerTool('copy_crm_column', {
        title: 'Copiar columna de tablero CRM', description: 'Duplica una columna dentro del tablero según las reglas del CRM.',
        inputSchema: { column_id: z.string().uuid() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ column_id }) => { requirePermission('tasks.create'); await ensureColumnAccess(column_id, true); return textResult(await this.tasks.copyColumn(column_id, actor as any)); });
    }
    if (hasCrm && can('companies.update') && ['OWNER', 'ADMIN'].includes(identity.companyRole)) {
      server.registerTool('update_crm_notification_settings', {
        title: 'Actualizar notificaciones CRM', description: 'Configura notificaciones internas y avisos por cambios de tarea para la empresa; requiere administración de empresa.',
        inputSchema: { in_app_enabled: z.boolean(), task_changes_enabled: z.boolean() }, annotations: createsRecord, _meta: oauth(),
      }, async (settings) => { requirePermission('companies.update'); if (!['OWNER', 'ADMIN'].includes(identity.companyRole)) throw new ForbiddenException('Solo un administrador de la empresa puede cambiar estas opciones'); return textResult(await this.tasks.updateNotificationSettings(settings as any, actor as any)); });
    }

    if (hasMasterData && can('contacts.read')) {
      server.registerTool('list_party_contacts', {
        title: 'Listar contactos de terceros', description: 'Lista hasta 200 contactos; podés filtrar por cliente, proveedor u otro tercero.',
        inputSchema: { party_id: z.string().uuid().optional(), limit: z.number().int().min(1).max(200).default(100) }, annotations: readOnly, _meta: oauth(),
      }, async ({ party_id, limit }) => {
        requirePermission('contacts.read');
        return textResult(await this.prisma.party_contacts.findMany({ where: party_id ? { party_id } : undefined, orderBy: { created_at: 'desc' }, take: limit, include: { business_parties: { select: { id: true, name: true, type: true } } } }));
      });
      server.registerTool('get_party_contact', {
        title: 'Ver contacto de tercero', description: 'Consulta un contacto y el tercero asociado.',
        inputSchema: { contact_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ contact_id }) => { requirePermission('contacts.read'); return textResult(await this.partyContacts.findOne(contact_id)); });
    }
    if (hasMasterData && can('contacts.create')) {
      server.registerTool('create_party_contact', {
        title: 'Crear contacto de tercero', description: 'Crea un contacto y opcionalmente lo vincula con un cliente, proveedor u otro tercero.',
        inputSchema: { party_id: z.string().uuid().optional(), first_name: z.string().min(1).max(100), last_name: z.string().min(1).max(100), role: z.string().max(100).optional(), phone: z.string().max(50).optional(), email: z.email().max(150).optional() }, annotations: createsRecord, _meta: oauth(),
      }, async (dto) => { requirePermission('contacts.create'); return textResult(await this.partyContacts.create(dto as any)); });
    }
    if (hasMasterData && can('contacts.update')) {
      server.registerTool('update_party_contact', {
        title: 'Editar contacto de tercero', description: 'Actualiza los datos de un contacto existente.',
        inputSchema: { contact_id: z.string().uuid(), party_id: z.string().uuid().optional(), first_name: z.string().min(1).max(100).optional(), last_name: z.string().min(1).max(100).optional(), role: z.string().max(100).optional(), phone: z.string().max(50).optional(), email: z.email().max(150).optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ contact_id, ...dto }) => { requirePermission('contacts.update'); return textResult(await this.partyContacts.update(contact_id, dto as any)); });
    }
    if (hasMasterData && can('contacts.delete')) {
      server.registerTool('delete_party_contact', {
        title: 'Eliminar contacto de tercero', description: 'Elimina un contacto siguiendo el comportamiento actual de la aplicación.',
        inputSchema: { contact_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ contact_id }) => { requirePermission('contacts.delete'); return textResult(await this.partyContacts.remove(contact_id)); });
    }
    if (hasMasterData && can('products.read')) {
      server.registerTool('get_product', {
        title: 'Ver producto', description: 'Consulta la ficha completa de un producto.',
        inputSchema: { product_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ product_id }) => { requirePermission('products.read'); return textResult(await this.productsService.findOne(product_id)); });
      server.registerTool('get_product_counts', {
        title: 'Ver resumen del catálogo de productos', description: 'Devuelve conteos resumidos del catálogo según el servicio de productos.',
        inputSchema: {}, annotations: readOnly, _meta: oauth(),
      }, async () => { requirePermission('products.read'); return textResult(await this.productsService.getCounts()); });
      server.registerTool('list_product_root_items', {
        title: 'Ver productos raíz de producto compuesto', description: 'Consulta los productos raíz relacionados con un producto.',
        inputSchema: { product_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ product_id }) => { requirePermission('products.read'); return textResult(await this.productsService.getRootProducts(product_id)); });
    }
    if (hasMasterData && can('products.create')) {
      server.registerTool('create_product', {
        title: 'Crear producto', description: 'Crea un producto con su SKU, uso, unidad e indicadores de stock/costo opcionales.',
        inputSchema: { name: z.string().trim().min(1).max(255), sku: z.string().max(100).optional(), active: z.boolean().optional(), product_type: z.enum(['PRODUCT', 'SERVICE', 'ASSET']).optional(), usage_type: z.enum(['SALE', 'PURCHASE', 'BOTH']).optional(), manages_stock: z.boolean().optional(), is_composed: z.boolean().optional(), auto_calculate_cost: z.boolean().optional(), sale_margin_percentage: z.number().min(0).optional(), unit_id: z.string().uuid().optional(), purchase_unit_id: z.string().uuid().optional(), purchase_to_stock_factor: z.number().positive().optional(), taxId: z.string().uuid().optional(), tax_category_id: z.string().uuid().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async (dto) => { requirePermission('products.create'); return textResult(await this.productsService.create(dto as any)); });
    }
    if (hasMasterData && can('products.update')) {
      server.registerTool('update_product', {
        title: 'Editar producto', description: 'Actualiza los datos principales de un producto.',
        inputSchema: { product_id: z.string().uuid(), name: z.string().trim().min(1).max(255).optional(), sku: z.string().max(100).optional(), active: z.boolean().optional(), product_type: z.enum(['PRODUCT', 'SERVICE', 'ASSET']).optional(), usage_type: z.enum(['SALE', 'PURCHASE', 'BOTH']).optional(), manages_stock: z.boolean().optional(), is_composed: z.boolean().optional(), auto_calculate_cost: z.boolean().optional(), sale_margin_percentage: z.number().min(0).optional(), unit_id: z.string().uuid().nullable().optional(), purchase_unit_id: z.string().uuid().nullable().optional(), purchase_to_stock_factor: z.number().positive().optional(), taxId: z.string().uuid().nullable().optional(), tax_category_id: z.string().uuid().nullable().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ product_id, ...dto }) => { requirePermission('products.update'); return textResult(await this.productsService.update(product_id, dto as any)); });
    }
    if (hasMasterData && can('products.delete')) {
      server.registerTool('delete_product', {
        title: 'Eliminar producto', description: 'Elimina un producto respetando dependencias y validaciones existentes.',
        inputSchema: { product_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ product_id }) => { requirePermission('products.delete'); return textResult(await this.productsService.remove(product_id)); });
    }
    if (hasMasterData && can('product_categories.read')) {
      server.registerTool('list_product_categories', {
        title: 'Listar categorías de producto', description: 'Lista las categorías activas disponibles para organizar el catálogo.',
        inputSchema: { query: z.string().max(120).optional(), limit: z.number().int().min(1).max(100).default(50) }, annotations: readOnly,
      }, async ({ query, limit }) => {
        requirePermission('product_categories.read');
        return textResult(await this.prisma.categories.findMany({
          where: { deleted_at: null, ...(query ? { name: { contains: query, mode: 'insensitive' } } : {}) },
          select: { id: true, name: true, parent_id: true, active: true }, orderBy: { name: 'asc' }, take: limit,
        }));
      });
      server.registerTool('get_product_categories', {
        title: 'Ver categorías de un producto', description: 'Muestra las categorías asignadas actualmente al producto.',
        inputSchema: { product_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ product_id }) => { requirePermission('product_categories.read'); return textResult(await this.productCategories.getProductCategories(product_id)); });
    }
    if (hasMasterData && can('product_categories.create')) {
      server.registerTool('assign_product_category', {
        title: 'Asignar categoría a producto', description: 'Agrega una categoría activa a un producto.',
        inputSchema: { product_id: z.string().uuid(), category_id: z.string().uuid() }, annotations: createsRecord,
      }, async input => { requirePermission('product_categories.create'); return textResult(await this.productCategories.assign(input)); });
    }
    if (hasMasterData && can('product_categories.delete')) {
      server.registerTool('remove_product_category', {
        title: 'Quitar categoría de producto', description: 'Quita una categoría asignada sin borrar la categoría del catálogo.',
        inputSchema: { product_id: z.string().uuid(), category_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ product_id, category_id }) => { requirePermission('product_categories.delete'); return textResult(await this.productCategories.remove(product_id, category_id)); });
    }
    if (hasMasterData && can('product_tags.read')) {
      server.registerTool('list_product_tags', {
        title: 'Listar etiquetas de producto', description: 'Lista etiquetas disponibles para el catálogo.',
        inputSchema: { query: z.string().max(120).optional(), limit: z.number().int().min(1).max(100).default(50) }, annotations: readOnly,
      }, async ({ query, limit }) => {
        requirePermission('product_tags.read');
        return textResult(await this.prisma.tags.findMany({
          where: { deleted_at: null, ...(query ? { name: { contains: query, mode: 'insensitive' } } : {}) },
          select: { id: true, name: true, color: true }, orderBy: { name: 'asc' }, take: limit,
        }));
      });
      server.registerTool('get_product_tags', {
        title: 'Ver etiquetas de un producto', description: 'Muestra etiquetas asignadas al producto.',
        inputSchema: { product_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ product_id }) => { requirePermission('product_tags.read'); return textResult(await this.productTags.getProductTags(product_id)); });
    }
    if (hasMasterData && can('product_tags.create')) server.registerTool('assign_product_tag', {
      title: 'Asignar etiqueta a producto', description: 'Asocia una etiqueta activa con un producto.',
      inputSchema: { product_id: z.string().uuid(), tag_id: z.string().uuid() }, annotations: createsRecord,
    }, async ({ product_id, tag_id }) => { requirePermission('product_tags.create'); return textResult(await this.productTags.assign(product_id, tag_id)); });
    if (hasMasterData && can('product_tags.delete')) server.registerTool('remove_product_tag', {
      title: 'Quitar etiqueta de producto', description: 'Desvincula una etiqueta de un producto sin borrar la etiqueta.',
      inputSchema: { product_id: z.string().uuid(), tag_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
    }, async ({ product_id, tag_id }) => { requirePermission('product_tags.delete'); return textResult(await this.productTags.remove(product_id, tag_id)); });
    if (hasMasterData && can('locations.read')) {
      server.registerTool('search_locations', {
        title: 'Buscar ubicaciones', description: 'Busca ubicaciones por dirección, ciudad, provincia o país. Devuelve hasta 100 resultados.',
        inputSchema: { query: z.string().max(120).default(''), limit: z.number().int().min(1).max(100).default(30) }, annotations: readOnly, _meta: oauth(),
      }, async ({ query, limit }) => { requirePermission('locations.read'); return textResult(await this.locations.search(query, limit)); });
      server.registerTool('get_location', {
        title: 'Ver ubicación', description: 'Consulta los datos de una ubicación.',
        inputSchema: { location_id: z.string().uuid() }, annotations: readOnly, _meta: oauth(),
      }, async ({ location_id }) => { requirePermission('locations.read'); return textResult(await this.locations.findOne(location_id)); });
    }
    if (hasMasterData && can('locations.create')) {
      server.registerTool('create_location', {
        title: 'Crear ubicación', description: 'Crea una dirección con ciudad, provincia, país y coordenadas opcionales.',
        inputSchema: { address: z.string().max(255).optional(), city: z.string().max(100).optional(), province: z.string().max(100).optional(), country: z.string().max(100).optional(), postalCode: z.string().max(20).optional(), latitude: z.number().optional(), longitude: z.number().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async (dto) => { requirePermission('locations.create'); return textResult(await this.locations.create(dto as any)); });
    }
    if (hasMasterData && can('locations.update')) {
      server.registerTool('update_location', {
        title: 'Editar ubicación', description: 'Actualiza una ubicación existente.',
        inputSchema: { location_id: z.string().uuid(), address: z.string().max(255).optional(), city: z.string().max(100).optional(), province: z.string().max(100).optional(), country: z.string().max(100).optional(), postalCode: z.string().max(20).optional(), latitude: z.number().optional(), longitude: z.number().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async ({ location_id, ...dto }) => { requirePermission('locations.update'); return textResult(await this.locations.update(location_id, dto as any)); });
    }
    if (hasMasterData && can('locations.delete')) {
      server.registerTool('delete_location', {
        title: 'Eliminar ubicación', description: 'Elimina una ubicación según las referencias y reglas del servicio.',
        inputSchema: { location_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ location_id }) => { requirePermission('locations.delete'); return textResult(await this.locations.remove(location_id)); });
    }

    // Tesorería: cada callback vuelve a validar RBAC y acceso a la cuenta/caja.
    if (hasTreasury && can('bank_accounts.read')) {
      server.registerTool('list_bank_accounts', {
        title: 'Listar cuentas bancarias',
        description: 'Lista cuentas bancarias visibles para la conexión actual. Los usuarios comunes solo ven las cuentas asignadas.',
        inputSchema: {}, annotations: readOnly, _meta: oauth(),
      }, async () => {
        requirePermission('bank_accounts.read');
        if (identity.companyRole !== 'OWNER' && identity.companyRole !== 'ADMIN') {
          const assigned = await this.prisma.bank_account_user_roles.findMany({ where: { user_id: identity.userId, deleted_at: null }, select: { bank_account_id: true } });
          const allowed = new Set(assigned.map((row: any) => row.bank_account_id));
          const accounts = await this.bankAccounts.findAll();
          return textResult(accounts.filter((account: any) => allowed.has(account.id)));
        }
        return textResult(await this.bankAccounts.findAll());
      });
      server.registerTool('list_bank_concepts', {
        title: 'Listar conceptos bancarios',
        description: 'Devuelve conceptos activos para asignar a movimientos manuales o filas de extracto.',
        inputSchema: {}, annotations: readOnly, _meta: oauth(),
      }, async () => {
        requirePermission('bank_accounts.read');
        return textResult(await this.prisma.bank_concepts.findMany({
          where: { deleted_at: null, is_active: true }, orderBy: { name: 'asc' },
          select: { id: true, code: true, name: true, nature: true, concept_type: true, requires_receipt: true }, take: 500,
        }));
      });
      server.registerTool('list_bank_movements', {
        title: 'Consultar movimientos bancarios',
        description: 'Consulta hasta 500 movimientos de una cuenta accesible. Puede limitarse por fechas. Para exportar elegí CSV o XLSX.',
        inputSchema: { bank_account_id: z.string().uuid(), date_from: z.string().optional(), date_to: z.string().optional(), format: z.enum(['json', 'csv', 'xlsx']).default('json') },
        annotations: readOnly, _meta: oauth(),
      }, async ({ bank_account_id, date_from, date_to, format }) => {
        requirePermission('bank_accounts.read');
        await ensureBankAccess(bank_account_id);
        const where: Record<string, any> = { bank_account_id, deleted_at: null };
        if (date_from || date_to) { where.date = {}; if (date_from) where.date.gte = new Date(date_from); if (date_to) where.date.lte = new Date(date_to); }
        const movements = await this.prisma.bank_account_movements.findMany({ where, orderBy: [{ date: 'desc' }, { created_at: 'desc' }], take: 500,
          include: { bank_concept: { select: { name: true } } }, });
        const rows = movements.map((m: any) => ({ fecha: m.date, tipo: m.type, naturaleza: m.nature, concepto: m.bank_concept?.name ?? '', descripcion: m.description ?? '', referencia: m.reference ?? '', moneda: m.currency_code, importe: Number(m.amount), saldo_anterior: Number(m.balance_before), saldo: Number(m.balance_after) }));
        if (format === 'json') return textResult({ count: rows.length, truncated_at: 500, movements: rows });
        const headers = Object.keys(rows[0] ?? { fecha: '', tipo: '', naturaleza: '', concepto: '', descripcion: '', referencia: '', moneda: '', importe: '', saldo_anterior: '', saldo: '' });
        const csvCell = (v: unknown) => { const raw = String(v ?? ''); const safe = /^[\s]*[=+@-]/.test(raw) ? `'${raw}` : raw; return `"${safe.replace(/"/g, '""')}"`; };
        if (format === 'csv') return textResult({ format, filename: `movimientos-bancarios-${bank_account_id}.csv`, content: '\uFEFF' + [headers, ...rows.map((r: any) => headers.map(h => r[h]))].map(row => row.map(csvCell).join(';')).join('\r\n') });
        const XLSX = await import('xlsx');
        const workbook = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Movimientos');
        const data = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
        return textResult({ format, filename: `movimientos-bancarios-${bank_account_id}.xlsx`, mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content_base64: data.toString('base64') });
      });
    }
    if (hasTreasury && can('bank_movements.create')) {
      server.registerTool('create_bank_movement', {
        title: 'Registrar movimiento bancario', description: 'Registra un movimiento manual con concepto bancario en una cuenta accesible.',
        inputSchema: { bank_account_id: z.string().uuid(), nature: z.enum(['DEBIT', 'CREDIT']), bank_concept_id: z.string().uuid(), amount: z.number().positive(), currency_code: z.string().optional(), date: z.string().optional(), reference: z.string().optional(), description: z.string().optional(), requires_receipt: z.boolean().optional() },
        annotations: createsRecord, _meta: oauth(),
      }, async ({ bank_account_id, ...dto }) => {
        requirePermission('bank_movements.create'); await ensureBankAccess(bank_account_id);
        return textResult(await this.bankAccounts.createMovement(bank_account_id, dto as any, identity.userId));
      });
      server.registerTool('import_bank_movements', {
        title: 'Importar extracto bancario',
        description: 'Registra hasta 50 filas del Excel/CSV ya leído por la IA. Cada fila debe incluir fecha, descripción, importe firmado y el ID de un concepto bancario; el mismo contenido se deduplica automáticamente.',
        inputSchema: { bank_account_id: z.string().uuid(), rows: z.array(z.object({ row_number: z.number().int().min(1), date: z.string(), description: z.string().min(1).max(255), reference: z.string().max(100).optional(), amount: z.number().refine(v => v !== 0), bank_concept_id: z.string().uuid() })).min(1).max(50) },
        annotations: createsRecord, _meta: oauth(),
      }, async ({ bank_account_id, rows }) => {
        requirePermission('bank_movements.create'); await ensureBankAccess(bank_account_id);
        const file_hash = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
        return textResult(await this.bankAccounts.importStatementMovements(bank_account_id, { file_hash, rows } as any, identity.userId));
      });
      server.registerTool('transfer_bank_account', {
        title: 'Transferir entre cuentas bancarias',
        description: 'Registra una transferencia entre dos cuentas bancarias activas y accesibles. El sistema valida saldo y actualiza ambas cuentas.',
        inputSchema: { bank_account_id: z.string().uuid(), destination_bank_account_id: z.string().uuid(), amount: z.number().positive(), date: z.string(), reference: z.string().optional(), notes: z.string().optional() },
        annotations: createsRecord, _meta: oauth(),
      }, async ({ bank_account_id, destination_bank_account_id, ...dto }) => {
        requirePermission('bank_movements.create'); await ensureBankAccess(bank_account_id); await ensureBankAccess(destination_bank_account_id);
        return textResult(await this.bankAccounts.transfer(bank_account_id, { destination_bank_account_id, ...dto } as any, identity.userId, identity.companyRole));
      });
    }
    if (hasTreasury && can('bank_movements.cancel')) {
      server.registerTool('cancel_bank_movement', {
        title: 'Anular movimiento bancario manual', description: 'Anula un movimiento bancario manual; requiere permiso bank_movements.cancel y acceso a la cuenta.',
        inputSchema: { bank_account_id: z.string().uuid(), movement_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ bank_account_id, movement_id }) => {
        requirePermission('bank_movements.cancel'); await ensureBankAccess(bank_account_id);
        return textResult(await this.bankAccounts.cancelMovement(bank_account_id, movement_id, identity.userId));
      });
    }
    if (hasLogistics && can('cash_boxes.read')) {
      server.registerTool('list_cash_boxes', {
        title: 'Listar cajas', description: 'Lista cajas visibles para la conexión actual.', inputSchema: {}, annotations: readOnly, _meta: oauth(),
      }, async () => {
        requirePermission('cash_boxes.read');
        if (identity.companyRole !== 'OWNER') {
          const assigned = await this.prisma.cash_box_user_roles.findMany({ where: { user_id: identity.userId, deleted_at: null }, select: { cash_box_id: true } });
          const allowed = new Set(assigned.map((row: any) => row.cash_box_id));
          const boxes = await this.cashBoxes.findAll();
          return textResult(boxes.filter((box: any) => allowed.has(box.id)).map(({ user_roles: _userRoles, ...box }: any) => box));
        }
        return textResult((await this.cashBoxes.findAll()).map(({ user_roles: _userRoles, ...box }: any) => box));
      });
    }
    if (hasLogistics && can('cash_box_movements.read')) {
      server.registerTool('list_cash_movements', {
        title: 'Consultar o exportar movimientos de caja', description: 'Consulta hasta 500 movimientos de una caja accesible y puede devolverlos en JSON, CSV o XLSX. Fechas opcionales en formato ISO.',
        inputSchema: { cash_box_id: z.string().uuid(), date_from: z.string().optional(), date_to: z.string().optional(), format: z.enum(['json', 'csv', 'xlsx']).default('json') },
        annotations: readOnly, _meta: oauth(),
      }, async ({ cash_box_id, date_from, date_to, format }) => {
        requirePermission('cash_box_movements.read'); await ensureCashBoxAccess(cash_box_id);
        const where: Record<string, any> = { cash_box_id, deleted_at: null };
        if (date_from || date_to) { where.date = {}; if (date_from) where.date.gte = new Date(date_from); if (date_to) where.date.lte = new Date(date_to); }
        const movements = await this.prisma.cash_box_movements.findMany({ where, orderBy: [{ date: 'desc' }, { created_at: 'desc' }, { id: 'desc' }], take: 500 });
        const rows = movements.map((m: any) => ({ fecha: m.date, tipo: m.type, descripcion: m.description ?? '', referencia: m.reference_type ?? '', moneda: m.currency_code, importe: Number(m.amount), saldo_anterior: Number(m.balance_before), saldo: Number(m.balance_after) }));
        if (format === 'json') return textResult({ count: rows.length, truncated_at: 500, movements: rows });
        const headers = Object.keys(rows[0] ?? { fecha: '', tipo: '', descripcion: '', referencia: '', moneda: '', importe: '', saldo_anterior: '', saldo: '' });
        const cell = (v: unknown) => { const raw = String(v ?? ''); const safe = /^[\s]*[=+@-]/.test(raw) ? `'${raw}` : raw; return `"${safe.replace(/"/g, '""')}"`; };
        if (format === 'csv') return textResult({ format, filename: `movimientos-caja-${cash_box_id}.csv`, content: '\uFEFF' + [headers, ...rows.map((r: any) => headers.map(h => r[h]))].map(row => row.map(cell).join(';')).join('\r\n') });
        const XLSX = await import('xlsx'); const workbook = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Movimientos');
        const data = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
        return textResult({ format, filename: `movimientos-caja-${cash_box_id}.xlsx`, mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content_base64: data.toString('base64') });
      });
    }
    if (hasLogistics && can('cash_box_movements.create_manual')) {
      server.registerTool('create_cash_movement', {
        title: 'Registrar movimiento de caja', description: 'Registra un movimiento manual en una caja accesible con sesión abierta.',
        inputSchema: { cash_box_id: z.string().uuid(), type: z.enum(['DEBIT', 'CREDIT']), amount: z.number().positive(), currency_code: z.string().min(1), concept: z.string().min(1).max(60), description: z.string().min(1).max(255), date: z.string().optional() }, annotations: createsRecord, _meta: oauth(),
      }, async (dto) => { requirePermission('cash_box_movements.create_manual'); await ensureCashBoxAccess(dto.cash_box_id); return textResult(await this.cashBoxMovements.create(dto as any, identity.userId)); });
      server.registerTool('import_cash_movements', {
        title: 'Importar movimientos de caja desde Excel o CSV',
        description: 'Importa de forma atómica hasta 50 filas que la IA leyó de un Excel/CSV. Todas deben pertenecer a la moneda de la caja y se requiere sesión abierta; si una fila falla, no se registra ninguna.',
        inputSchema: { cash_box_id: z.string().uuid(), rows: z.array(z.object({ type: z.enum(['DEBIT', 'CREDIT']), amount: z.number().positive(), currency_code: z.string().min(1), concept: z.string().min(1).max(60), description: z.string().min(1).max(255), date: z.string().optional() })).min(1).max(50) },
        annotations: createsRecord, _meta: oauth(),
      }, async ({ cash_box_id, rows }) => {
        requirePermission('cash_box_movements.create_manual'); await ensureCashBoxAccess(cash_box_id);
        const bytes = createHash('sha256').update(JSON.stringify({ cash_box_id, rows })).digest().subarray(0, 16);
        bytes[6] = (bytes[6] & 0x0f) | 0x50; bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const importId = `${bytes.toString('hex').slice(0, 8)}-${bytes.toString('hex').slice(8, 12)}-${bytes.toString('hex').slice(12, 16)}-${bytes.toString('hex').slice(16, 20)}-${bytes.toString('hex').slice(20)}`;
        return textResult(await this.cashBoxMovements.importManualBatch(cash_box_id, rows as any, importId, identity.userId));
      });
    }
    if (hasLogistics && can('cash_box_movements.reverse')) {
      server.registerTool('reverse_cash_movement', {
        title: 'Revertir movimiento de caja', description: 'Registra la reversión de un movimiento manual. Requiere sesión abierta y permisos activos.',
        inputSchema: { movement_id: z.string().uuid(), cash_box_id: z.string().uuid(), reason: z.string().min(1).max(255) }, annotations: { ...createsRecord, destructiveHint: true }, _meta: oauth(),
      }, async ({ movement_id, cash_box_id, reason }) => { requirePermission('cash_box_movements.reverse'); await ensureCashBoxAccess(cash_box_id); return textResult(await this.cashBoxMovements.reverse(movement_id, { cash_box_id, reason } as any, identity.userId)); });
    }

    if (hasTreasury) {
      const assertPaymentCardAccess = async (method: string, type: string, action: 'create' | 'confirm' | 'reverse') => {
        if (method !== 'CREDIT_CARD' || identity.companyRole === 'OWNER') return;
        const permission = type === 'COLLECTION'
          ? `card_collections.${action}`
          : action === 'reverse' ? 'credit_cards.company.reverse' : 'credit_cards.company.use';
        requirePermission(permission);
      };
      const paymentSchema = {
        type: z.enum(['PAYMENT', 'COLLECTION', 'EXPENSE']),
        payment_mode: z.enum(['NORMAL', 'ADVANCE']).optional(),
        date: z.string().date(), party_id: z.string().uuid().optional(), party_type: z.string().max(40).optional(),
        payment_method: z.enum(['CASH', 'CHECK', 'BANK_TRANSFER', 'MIXED', 'CREDIT_CARD', 'DEBIT_CARD', 'VIRTUAL_WALLET', 'PAYROLL_DEDUCTION']),
        amount: z.number().positive(), currency_code: z.string().min(3).max(10), exchange_rate: z.number().positive().optional(),
        rate_type: z.string().max(30).optional(), description: z.string().max(500).optional(), reference: z.string().max(100).optional(),
        bank_account_id: z.string().uuid().optional(), cash_box_id: z.string().uuid().optional(), account_id: z.string().uuid().optional(),
        credit_card_id: z.string().uuid().optional(), documents: z.array(z.object({ document_id: z.string().uuid(), amount_applied: z.number().positive() })).max(50).optional(),
        obligations: z.array(z.object({ obligation_id: z.string().uuid(), amount_applied: z.number().positive() })).max(50).optional(),
        check_ids: z.array(z.string().uuid()).max(30).optional(),
      };
      if (can('payments.read')) {
        server.registerTool('list_payments', {
          title: 'Buscar pagos y cobros', description: 'Lista pagos y cobros filtrando por tercero, tipo, medio, estado o cuenta, dentro del alcance vigente del usuario.',
          inputSchema: { party_id: z.string().uuid().optional(), type: z.enum(['PAYMENT', 'COLLECTION', 'EXPENSE']).optional(), payment_method: z.string().optional(), status: z.string().optional(), account_id: z.string().uuid().optional() }, annotations: readOnly,
        }, async filters => { requirePermission('payments.read'); return textResult(await this.payments.findAll({ ...filters, user_id: identity.companyRole === 'USER' && !filters.party_id ? identity.userId : undefined })); });
        server.registerTool('get_payment', {
          title: 'Ver pago o cobro', description: 'Consulta el detalle de un pago o cobro accesible para el usuario.',
          inputSchema: { payment_id: z.string().uuid() }, annotations: readOnly,
        }, async ({ payment_id }) => { requirePermission('payments.read'); return textResult(await this.payments.findOne(payment_id)); });
        server.registerTool('list_document_payments', {
          title: 'Ver pagos asociados a un documento', description: 'Lista los pagos asociados a una factura u otro documento, sujeto a permisos.',
          inputSchema: { document_id: z.string().uuid() }, annotations: readOnly,
        }, async ({ document_id }) => { requirePermission('payments.read'); await this.documentAccess.assertAnyDocument(identity.userId, identity.companyRole, document_id, 'read'); return textResult(await this.payments.findByDocument(document_id, identity.companyRole === 'USER' ? identity.userId : undefined)); });
      }
      if (can('payments.create')) {
        server.registerTool('create_payment_draft', {
          title: 'Crear pago o cobro en borrador', description: 'Registra un borrador de pago, cobro o gasto con su instrumento y asociaciones. No lo confirma ni lo paga.',
          inputSchema: paymentSchema, annotations: createsRecord,
        }, async input => {
          requirePermission('payments.create');
          await assertPaymentCardAccess(input.payment_method, input.type, 'create');
          for (const row of input.documents ?? []) await this.documentAccess.assertAnyDocument(identity.userId, identity.companyRole, row.document_id, 'read');
          return textResult(await this.payments.create(input, identity.userId));
        });
      }
      if (can('payments.update')) {
        server.registerTool('update_payment_draft', {
          title: 'Editar pago o cobro', description: 'Edita un pago o cobro mediante las reglas de estado y permisos del ERP.',
          inputSchema: { payment_id: z.string().uuid(), date: z.string().date().optional(), party_id: z.string().uuid().optional(), payment_method: paymentSchema.payment_method.optional(), amount: z.number().positive().optional(), currency_code: z.string().min(3).max(10).optional(), description: z.string().max(500).optional(), reference: z.string().max(100).optional(), bank_account_id: z.string().uuid().optional(), cash_box_id: z.string().uuid().optional(), documents: paymentSchema.documents, obligations: paymentSchema.obligations }, annotations: createsRecord,
        }, async ({ payment_id, ...input }) => {
          requirePermission('payments.update');
          const current = await this.payments.findOne(payment_id);
          await assertPaymentCardAccess(input.payment_method ?? current.payment_method, current.type, 'create');
          return textResult(await this.payments.update(payment_id, input, identity.userId));
        });
      }
      if (can('payments.confirm')) {
        server.registerTool('confirm_payment', {
          title: 'Confirmar pago o cobro', description: 'Confirma un borrador y opcionalmente aplica importes a documentos o configura el seguimiento de un anticipo.',
          inputSchema: { payment_id: z.string().uuid(), applications: z.array(z.object({ document_id: z.string().uuid(), amount: z.number().positive() })).max(20).optional(), followup: z.object({ intent: z.enum(['AVAILABLE', 'RESERVED', 'REVIEW']), note: z.string().max(500).optional(), review_date: z.string().datetime().optional() }).optional() }, annotations: createsRecord,
        }, async ({ payment_id, ...input }) => {
          requirePermission('payments.confirm');
          const payment = await this.payments.findOne(payment_id);
          await assertPaymentCardAccess(payment.payment_method, payment.type, 'confirm');
          if ((input.applications?.length || input.followup) && !can('payments.update')) throw new ForbiddenException('Necesitás payments.update para asociar documentos o definir seguimiento del anticipo.');
          for (const row of input.applications ?? []) await this.documentAccess.assertAnyDocument(identity.userId, identity.companyRole, row.document_id, 'read');
          return textResult(await this.paymentAssistance.confirmPayment(payment_id, input, identity.userId));
        });
      }
      if (can('payments.mark_as_paid')) server.registerTool('mark_payment_as_paid', {
        title: 'Marcar pago o cobro como pagado', description: 'Registra el pago y ejecuta los efectos financieros configurados por Asterisk Suite.',
        inputSchema: { payment_id: z.string().uuid() }, annotations: createsRecord,
      }, async ({ payment_id }) => { requirePermission('payments.mark_as_paid'); return textResult(await this.payments.markAsPaid(payment_id, identity.userId)); });
      if (can('payments.reject')) server.registerTool('reject_payment', {
        title: 'Rechazar pago o cobro', description: 'Rechaza un pago según las reglas de estado del ERP.',
        inputSchema: { payment_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ payment_id }) => { requirePermission('payments.reject'); return textResult(await this.payments.reject(payment_id, identity.userId)); });
      if (can('payments.reverse')) server.registerTool('reverse_payment', {
        title: 'Revertir pago o cobro', description: 'Revierte los efectos del pago. Elegí qué hacer con cheques asociados cuando corresponda.',
        inputSchema: { payment_id: z.string().uuid(), check_action: z.enum(['RETURN_TO_PORTFOLIO', 'CANCEL']).optional() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ payment_id, check_action }) => {
        requirePermission('payments.reverse');
        const payment = await this.payments.findOne(payment_id);
        await assertPaymentCardAccess(payment.payment_method, payment.type, 'reverse');
        return textResult(await this.payments.reverse(payment_id, identity.userId, check_action));
      });
      if (can('payments.delete')) server.registerTool('delete_payment_draft', {
        title: 'Eliminar borrador de pago', description: 'Elimina un pago mediante la regla de borrado del ERP.',
        inputSchema: { payment_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ payment_id }) => { requirePermission('payments.delete'); await this.payments.remove(payment_id, identity.userId); return textResult({ payment_id, deleted: true }); });
    }

    const assertCreditorsWrite = async () => {
      requirePermission('creditors.create');
      const module = await this.platformModules.getModule(identity.companyId, 'CREDITORS');
      if (module?.readOnly) throw new ForbiddenException('El módulo de Acreedores está habilitado como solo lectura.');
    };

    if (hasHr && can('vales.read')) {
      server.registerTool('list_hr_vouchers', {
        title: 'Buscar vales de empleados y socios', description: 'Lista vales accesibles, con filtros opcionales por persona, tipo y estado.',
        inputSchema: { party_id: z.string().uuid().optional(), party_type: z.enum(['EMPLOYEE', 'PARTNER']).optional(), status: z.string().max(30).optional(), type: z.string().max(30).optional() }, annotations: readOnly,
      }, async filters => { requirePermission('vales.read'); return textResult(await this.hr.findAllVales({ ...filters, user_id: identity.companyRole === 'USER' ? identity.userId : undefined })); });
      server.registerTool('get_hr_voucher', {
        title: 'Ver vale', description: 'Consulta el vale, la persona y el estado de un vale de RRHH.',
        inputSchema: { voucher_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ voucher_id }) => { requirePermission('vales.read'); return textResult(await this.hr.findOneVale(voucher_id)); });
      server.registerTool('get_partner_contribution_funds', {
        title: 'Ver aportes disponibles del socio', description: 'Consulta los fondos disponibles para retiros del socio en la moneda indicada.',
        inputSchema: { partner_id: z.string().uuid(), currency_code: z.string().min(3).max(10).default('ARS') }, annotations: readOnly,
      }, async ({ partner_id, currency_code }) => { requirePermission('vales.read'); return textResult(await this.hr.getPartnerFunds(partner_id, currency_code.toUpperCase())); });
      server.registerTool('get_hr_accounts', {
        title: 'Listar cuentas corrientes de RRHH', description: 'Lista cuentas corrientes de empleados o socios que el usuario puede consultar.',
        inputSchema: { party_type: z.enum(['EMPLOYEE', 'PARTNER']).optional() }, annotations: readOnly,
      }, async ({ party_type }) => { requirePermission('treasury.current_accounts.read'); return textResult(await this.hr.getHrAccounts({ party_type })); });
      server.registerTool('get_hr_account_entries', {
        title: 'Ver movimientos de cuenta corriente de RRHH', description: 'Consulta el historial de una cuenta corriente de empleado o socio.',
        inputSchema: { account_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ account_id }) => { requirePermission('treasury.current_accounts.read'); return textResult(await this.hr.getHrAccountEntries(account_id)); });
      server.registerTool('get_hr_account_balance', {
        title: 'Ver saldo de cuenta corriente de RRHH', description: 'Consulta el saldo de una persona en una moneda.',
        inputSchema: { party_id: z.string().uuid(), currency_code: z.string().min(3).max(10) }, annotations: readOnly,
      }, async ({ party_id, currency_code }) => { requirePermission('treasury.current_accounts.read'); return textResult(await this.hr.getHrBalance(party_id, currency_code.toUpperCase())); });
    }
    if (hasHr && can('vales.create')) {
      server.registerTool('create_hr_voucher_draft', {
        title: 'Crear vale de empleado o socio', description: 'Crea un vale en borrador. Usá RETIRO para devolver aportes disponibles del socio; APORTE para registrar capital; SUELDO, ADELANTO, EXTRAS, COMISION, REEMBOLSO o PRESTAMO según el concepto real. No registra por sí solo un pago bancario.',
        inputSchema: { party_id: z.string().uuid(), party_type: z.enum(['EMPLOYEE', 'PARTNER']), type: z.enum(['SUELDO', 'ADELANTO', 'EXTRAS', 'COMISION', 'RETIRO', 'REEMBOLSO', 'PRESTAMO', 'APORTE']), amount: z.number().positive(), currency_code: z.string().min(3).max(10), exchange_rate: z.number().positive().optional(), rate_type: z.string().max(30).optional(), converted_amount: z.number().nonnegative().optional(), date: z.string().date(), description: z.string().max(500).optional() }, annotations: createsRecord,
      }, async input => { requirePermission('vales.create'); return textResult(await this.hr.createVale(input as any, identity.userId)); });
    }
    if (hasHr && can('vales.update')) {
      server.registerTool('confirm_hr_voucher', {
        title: 'Confirmar vale de RRHH', description: 'Confirma el vale con las reglas de RRHH. Para un retiro o pago directo, indicá la caja o cuenta bancaria de contrapartida.',
        inputSchema: { voucher_id: z.string().uuid(), treasury_target_type: z.enum(['CASH_BOX', 'BANK_ACCOUNT']).optional(), treasury_target_id: z.string().uuid().optional(), treasury_target_company_id: z.string().uuid().optional(), treasury_target_external_id: z.string().uuid().optional() }, annotations: createsRecord,
      }, async ({ voucher_id, ...treasury }) => { requirePermission('vales.update'); return textResult(await this.hr.confirmVale(voucher_id, identity.userId, treasury as any)); });
      server.registerTool('cancel_hr_voucher', {
        title: 'Anular vale de RRHH', description: 'Anula un vale con las reglas de reversión del módulo. Si el vale ya tuvo un pago, respetá primero las reglas para anular ese pago.',
        inputSchema: { voucher_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ voucher_id }) => { requirePermission('vales.update'); return textResult(await this.hr.cancelVale(voucher_id, identity.userId)); });
    }
    if (hasTreasury && can('treasury.current_accounts.read')) {
      server.registerTool('list_current_accounts', {
        title: 'Listar cuentas corrientes', description: 'Lista cuentas corrientes con filtros por tipo de tercero y estado del saldo.',
        inputSchema: { party_type: z.string().optional(), balance_filter: z.string().optional() }, annotations: readOnly,
      }, async filters => { requirePermission('treasury.current_accounts.read'); return textResult(await this.currentAccounts.findAll(filters)); });
      server.registerTool('get_current_account', {
        title: 'Ver cuenta corriente', description: 'Consulta el resumen, saldo y monedas de una cuenta corriente.',
        inputSchema: { party_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ party_id }) => { requirePermission('treasury.current_accounts.read'); return textResult(await this.currentAccounts.findByParty(party_id)); });
      server.registerTool('get_current_account_entries', {
        title: 'Ver movimientos de cuenta corriente', description: 'Consulta movimientos de una cuenta corriente, incluidos vínculos documentales y pagos.',
        inputSchema: { party_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ party_id }) => { requirePermission('treasury.current_accounts.read'); return textResult(await this.currentAccounts.getEntries(party_id)); });
      server.registerTool('get_current_account_statement', {
        title: 'Ver extracto de cuenta corriente', description: 'Devuelve el extracto calculado de una cuenta corriente.',
        inputSchema: { party_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ party_id }) => { requirePermission('treasury.current_accounts.read'); return textResult(await this.currentAccounts.getStatement(party_id)); });
      server.registerTool('get_current_account_balance', {
        title: 'Ver saldo de cuenta corriente', description: 'Consulta el saldo actual de una cuenta corriente.',
        inputSchema: { party_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ party_id }) => { requirePermission('treasury.current_accounts.read'); return textResult(await this.currentAccounts.getBalance(party_id)); });
      server.registerTool('list_active_current_accounts', {
        title: 'Listar cuentas corrientes con saldo', description: 'Lista cuentas corrientes activas según el criterio del ERP.',
        inputSchema: {}, annotations: readOnly,
      }, async () => { requirePermission('treasury.current_accounts.read'); return textResult(await this.currentAccounts.findActive()); });
    }
    if (hasTreasury && can('treasury.current_accounts.create')) server.registerTool('create_current_account_entry', {
      title: 'Registrar movimiento manual en cuenta corriente', description: 'Crea un movimiento manual por medio del servicio de cuentas corrientes. Usalo solo para un ajuste o asiento manual real; pagos y cobros deben registrarse desde Pagos para generar contrapartidas.',
      inputSchema: { party_id: z.string().uuid(), party_type: z.string().max(40), currency_code: z.string().min(3).max(10), type: z.enum(['PAYMENT', 'COLLECTION', 'ADVANCE', 'LOAN', 'LOAN_PAYMENT', 'ADJUSTMENT', 'TRANSFER', 'CHECK_ISSUED', 'CHECK_RECEIVED', 'CHECK_BOUNCED', 'INVOICE', 'CREDIT_NOTE', 'DEBIT_NOTE', 'DEBIT', 'CREDIT', 'OPENING_BALANCE']), balance_effect: z.enum(['INCREASE', 'DECREASE']).optional(), amount: z.number().nonnegative(), exchange_rate: z.number().positive().optional(), rate_type: z.string().max(30).optional(), converted_amount: z.number().nonnegative().optional(), description: z.string().max(500).optional(), reference_type: z.string().max(100).optional(), reference_id: z.string().max(100).optional(), payment_id: z.string().uuid().optional(), date: z.string().date().optional() }, annotations: createsRecord,
    }, async input => { requirePermission('treasury.current_accounts.create'); return textResult(await this.currentAccounts.addEntry(input, identity.userId)); });

    if (hasInternationalOperations && can('international_operations.read')) {
      server.registerTool('list_international_operations', {
        title: 'Buscar operaciones internacionales', description: 'Lista operaciones internacionales con filtros por estado, proveedor o texto.',
        inputSchema: { status: z.enum(['PLANNED', 'IN_PREPARATION', 'SHIPPED', 'IN_TRANSIT', 'ARRIVED', 'CUSTOMS', 'RELEASED', 'DELIVERED', 'CLOSED', 'CANCELLED']).optional(), supplier_id: z.string().uuid().optional(), search: z.string().max(120).optional(), page: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(100).optional() }, annotations: readOnly,
      }, async filters => { requirePermission('international_operations.read'); return textResult(await this.internationalOperations.findAll(filters as any)); });
      server.registerTool('get_international_operation', {
        title: 'Ver operación internacional', description: 'Consulta los datos completos de la operación, cotizaciones, documentos y contenedores.',
        inputSchema: { operation_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ operation_id }) => { requirePermission('international_operations.read'); return textResult(await this.internationalOperations.findOne(operation_id)); });
      server.registerTool('get_international_operation_summary', {
        title: 'Ver resumen de operación internacional', description: 'Devuelve el resumen de costos, pagos y estado de una operación.',
        inputSchema: { operation_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ operation_id }) => { requirePermission('international_operations.read'); return textResult(await this.internationalOperations.getSummary(operation_id)); });
    }
    if (hasInternationalOperations && can('international_operations.create')) server.registerTool('create_international_operation', {
      title: 'Crear operación internacional', description: 'Crea una operación de importación/exportación y opcionalmente un contenedor inicial.',
      inputSchema: {
        number: z.string().max(20).optional(), name: z.string().max(255).optional(), operation_type: z.enum(['IMPORT', 'EXPORT', 'OTHER']).optional(),
        transport_type: z.enum(['MARITIME', 'AIR', 'LAND', 'MULTIMODAL', 'OTHER']).optional(), primary_supplier_id: z.string().uuid().optional(),
        origin_country: z.string().max(100).optional(), origin_location: z.string().max(255).optional(), origin_location_id: z.string().uuid().optional(),
        destination_country: z.string().max(100).optional(), destination_location: z.string().max(255).optional(), destination_location_id: z.string().uuid().optional(),
        estimated_departure_date: z.string().date().optional(), estimated_arrival_date: z.string().date().optional(), currency_code: z.string().max(10).optional(),
        incoterm: z.enum(['EXW', 'FCA', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP']).optional(), responsible_user_id: z.string().uuid().optional(),
        customs_broker_op_number: z.string().max(50).optional(), sim_number: z.string().max(50).optional(), supplier_purchase_order: z.string().max(100).optional(), notes: z.string().optional(),
      }, annotations: createsRecord,
    }, async input => { requirePermission('international_operations.create'); return textResult(await this.internationalOperations.create(input as any)); });
    if (hasInternationalOperations && can('international_operations.update')) {
      server.registerTool('update_international_operation', {
        title: 'Editar operación internacional', description: 'Actualiza datos generales de una operación mediante las reglas del módulo.',
        inputSchema: { operation_id: z.string().uuid(), name: z.string().max(255).optional(), operation_type: z.enum(['IMPORT', 'EXPORT', 'OTHER']).optional(), transport_type: z.enum(['MARITIME', 'AIR', 'LAND', 'MULTIMODAL', 'OTHER']).optional(), primary_supplier_id: z.string().uuid().optional(), origin_country: z.string().max(100).optional(), origin_location: z.string().max(255).optional(), origin_location_id: z.string().uuid().optional(), destination_country: z.string().max(100).optional(), destination_location: z.string().max(255).optional(), destination_location_id: z.string().uuid().optional(), estimated_departure_date: z.string().date().optional(), actual_departure_date: z.string().date().optional(), estimated_arrival_date: z.string().date().optional(), actual_arrival_date: z.string().date().optional(), currency_code: z.string().max(10).optional(), incoterm: z.enum(['EXW', 'FCA', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP']).optional(), responsible_user_id: z.string().uuid().optional(), customs_broker_op_number: z.string().max(50).optional(), sim_number: z.string().max(50).optional(), supplier_purchase_order: z.string().max(100).optional(), notes: z.string().optional() }, annotations: createsRecord,
      }, async ({ operation_id, ...input }) => { requirePermission('international_operations.update'); return textResult(await this.internationalOperations.update(operation_id, input as any)); });
      server.registerTool('update_international_operation_status', {
        title: 'Cambiar estado de operación internacional', description: 'Transiciona el estado operativo de la operación respetando el flujo del módulo.',
        inputSchema: { operation_id: z.string().uuid(), status: z.enum(['PLANNED', 'IN_PREPARATION', 'SHIPPED', 'IN_TRANSIT', 'ARRIVED', 'CUSTOMS', 'RELEASED', 'DELIVERED', 'CLOSED', 'CANCELLED']) }, annotations: createsRecord,
      }, async ({ operation_id, status }) => { requirePermission('international_operations.update'); return textResult(await this.internationalOperations.updateStatus(operation_id, status as any)); });
      server.registerTool('associate_international_document', {
        title: 'Asociar documento de compra a operación', description: 'Asocia una factura u orden de compra a la operación y contenedor para registrar costos.',
        inputSchema: { operation_id: z.string().uuid(), document_id: z.string().uuid(), container_id: z.string().uuid(), expense_type: z.enum(['MERCHANDISE', 'INTERNATIONAL_FREIGHT', 'INSURANCE', 'CUSTOMS', 'PORT_FEES', 'INLAND_FREIGHT', 'OTHER']).optional(), custom_expense_description: z.string().max(255).optional(), exchange_rate: z.number().positive().optional() }, annotations: createsRecord,
      }, async ({ operation_id, document_id, container_id, expense_type, custom_expense_description, exchange_rate }) => {
        requirePermission('international_operations.update');
        await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'purchases', document_id, 'read');
        return textResult(await this.internationalOperations.associateDocument(operation_id, document_id, expense_type as any, container_id, custom_expense_description, exchange_rate));
      });
      server.registerTool('disassociate_international_document', {
        title: 'Desasociar documento de operación', description: 'Quita la asociación de un documento con la operación según el estado de negocio.',
        inputSchema: { operation_id: z.string().uuid(), document_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ operation_id, document_id }) => { requirePermission('international_operations.update'); await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'purchases', document_id, 'read'); return textResult(await this.internationalOperations.disassociateDocument(operation_id, document_id)); });
      server.registerTool('associate_international_purchase_order', {
        title: 'Asociar orden de compra a operación', description: 'Asocia una orden de compra y un contenedor a la operación.',
        inputSchema: { operation_id: z.string().uuid(), document_id: z.string().uuid(), container_id: z.string().uuid(), expense_type: z.enum(['MERCHANDISE', 'INTERNATIONAL_FREIGHT', 'INSURANCE', 'CUSTOMS', 'PORT_FEES', 'INLAND_FREIGHT', 'OTHER']).optional(), custom_expense_description: z.string().max(255).optional(), exchange_rate: z.number().positive().optional() }, annotations: createsRecord,
      }, async ({ operation_id, document_id, container_id, expense_type, custom_expense_description, exchange_rate }) => { requirePermission('international_operations.update'); await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'purchases', document_id, 'read'); return textResult(await this.internationalOperations.associatePurchaseOrder(operation_id, document_id, container_id, expense_type as any, custom_expense_description, exchange_rate)); });
      server.registerTool('associate_international_payment', {
        title: 'Asociar pago a operación internacional', description: 'Vincula un pago existente a la operación y opcionalmente a un contenedor.',
        inputSchema: { operation_id: z.string().uuid(), payment_id: z.string().uuid(), container_id: z.string().uuid().optional() }, annotations: createsRecord,
      }, async ({ operation_id, payment_id, container_id }) => { requirePermission('international_operations.update'); requirePermission('payments.read'); return textResult(await this.internationalOperations.associatePayment(operation_id, payment_id, container_id)); });
      server.registerTool('disassociate_international_payment', {
        title: 'Desasociar pago de operación', description: 'Quita la relación entre un pago existente y la operación internacional.',
        inputSchema: { operation_id: z.string().uuid(), payment_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ operation_id, payment_id }) => { requirePermission('international_operations.update'); requirePermission('payments.read'); return textResult(await this.internationalOperations.disassociatePayment(operation_id, payment_id)); });
      server.registerTool('associate_international_quote', {
        title: 'Asociar presupuesto a operación', description: 'Asocia un presupuesto de compra a la categoría y contenedor elegidos.',
        inputSchema: { operation_id: z.string().uuid(), document_id: z.string().uuid(), container_id: z.string().uuid(), expense_type: z.enum(['MERCHANDISE', 'INTERNATIONAL_FREIGHT', 'INSURANCE', 'CUSTOMS', 'PORT_FEES', 'INLAND_FREIGHT', 'OTHER']), custom_expense_description: z.string().max(255).optional(), exchange_rate: z.number().positive().optional() }, annotations: createsRecord,
      }, async ({ operation_id, document_id, ...assignment }) => {
        requirePermission('international_operations.update');
        await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'purchases', document_id, 'read');
        return textResult(await this.internationalOperations.associateQuote(operation_id, document_id, assignment as any));
      });
      server.registerTool('convert_international_quote', {
        title: 'Convertir presupuesto de compra', description: 'Convierte el presupuesto asociado a orden o factura de compra. Por defecto se guarda en borrador; confirmá explícitamente si corresponde.',
        inputSchema: { operation_id: z.string().uuid(), quote_id: z.string().uuid(), document_type_id: z.string().uuid(), container_id: z.string().uuid(), expense_type: z.enum(['MERCHANDISE', 'INTERNATIONAL_FREIGHT', 'INSURANCE', 'CUSTOMS', 'PORT_FEES', 'INLAND_FREIGHT', 'OTHER']), custom_expense_description: z.string().max(255).optional(), exchange_rate: z.number().positive().optional(), confirm: z.boolean().default(false) }, annotations: createsRecord,
      }, async ({ operation_id, quote_id, ...input }) => {
        requirePermission('international_operations.update');
        await this.documentAccess.assertCategory(identity.userId, identity.companyRole, 'purchases', 'QUOTE', 'read');
        await this.documentAccess.assertDocumentType(identity.userId, identity.companyRole, 'purchases', input.document_type_id, 'create');
        if (input.confirm) await this.documentAccess.assertDocumentType(identity.userId, identity.companyRole, 'purchases', input.document_type_id, 'confirm');
        return textResult(await this.internationalOperations.convertQuote(operation_id, quote_id, input as any, identity.userId));
      });
      server.registerTool('update_international_quote_status', {
        title: 'Actualizar estado de presupuesto internacional', description: 'Marca el presupuesto asociado como aceptado o rechazado.',
        inputSchema: { operation_id: z.string().uuid(), quote_id: z.string().uuid(), status: z.enum(['PENDING', 'ACCEPTED', 'REJECTED']) }, annotations: createsRecord,
      }, async ({ operation_id, quote_id, status }) => { requirePermission('international_operations.update'); return textResult(await this.internationalOperations.updateQuoteStatus(operation_id, quote_id, status as any)); });
      server.registerTool('disassociate_international_quote', {
        title: 'Desasociar presupuesto internacional', description: 'Quita un presupuesto de la operación si el estado del circuito lo permite.',
        inputSchema: { operation_id: z.string().uuid(), quote_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ operation_id, quote_id }) => { requirePermission('international_operations.update'); return textResult(await this.internationalOperations.disassociateQuote(operation_id, quote_id)); });
      server.registerTool('cancel_and_disassociate_international_quote', {
        title: 'Anular y desasociar presupuesto internacional', description: 'Anula el documento de compra vinculado y después lo desasocia de la operación.',
        inputSchema: { operation_id: z.string().uuid(), quote_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ operation_id, quote_id }) => {
        requirePermission('international_operations.update');
        const documentId = await this.internationalOperations.getQuoteDocumentId(operation_id, quote_id);
        await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'purchases', documentId, 'cancel');
        return textResult(await this.internationalOperations.cancelAndDisassociateQuote(operation_id, quote_id, identity.userId));
      });
      server.registerTool('disassociate_international_purchase_order', {
        title: 'Desasociar orden de compra internacional', description: 'Quita el vínculo de una orden de compra existente con la operación.',
        inputSchema: { operation_id: z.string().uuid(), document_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ operation_id, document_id }) => { requirePermission('international_operations.update'); await this.documentAccess.assertDocument(identity.userId, identity.companyRole, 'purchases', document_id, 'read'); return textResult(await this.internationalOperations.disassociatePurchaseOrder(operation_id, document_id)); });
      server.registerTool('create_international_container', {
        title: 'Crear contenedor', description: 'Agrega un contenedor a una operación internacional.',
        inputSchema: { operation_id: z.string().uuid(), container_number: z.string().min(1).max(50), description: z.string().max(255).optional(), container_type: z.enum(['TWENTY_DV', 'FORTY_DV', 'FORTY_HC', 'FORTY_FIVE_HC', 'OTHER']).optional(), seal_number: z.string().max(50).optional(), booking_number: z.string().max(50).optional(), bill_of_lading: z.string().max(50).optional(), vessel_name: z.string().max(100).optional(), voyage_number: z.string().max(50).optional(), origin_port: z.string().max(100).optional(), origin_port_id: z.string().uuid().optional(), destination_port: z.string().max(100).optional(), destination_port_id: z.string().uuid().optional(), estimated_departure_date: z.string().date().optional(), estimated_arrival_date: z.string().date().optional(), weight: z.string().optional(), volume: z.string().optional(), notes: z.string().optional() }, annotations: createsRecord,
      }, async ({ operation_id, ...input }) => { requirePermission('international_operations.update'); return textResult(await this.containers.create(operation_id, input as any)); });
      server.registerTool('update_international_container', {
        title: 'Editar contenedor', description: 'Actualiza datos de transporte, fechas y estado del contenedor.',
        inputSchema: { container_id: z.string().uuid(), container_number: z.string().max(50).optional(), description: z.string().max(255).optional(), container_type: z.enum(['TWENTY_DV', 'FORTY_DV', 'FORTY_HC', 'FORTY_FIVE_HC', 'OTHER']).optional(), seal_number: z.string().max(50).optional(), booking_number: z.string().max(50).optional(), bill_of_lading: z.string().max(50).optional(), vessel_name: z.string().max(100).optional(), voyage_number: z.string().max(50).optional(), origin_port: z.string().max(100).optional(), origin_port_id: z.string().uuid().optional(), destination_port: z.string().max(100).optional(), destination_port_id: z.string().uuid().optional(), estimated_departure_date: z.string().date().optional(), actual_departure_date: z.string().date().optional(), estimated_arrival_date: z.string().date().optional(), actual_arrival_date: z.string().date().optional(), status: z.enum(['PREPARING', 'LOADED', 'SHIPPED', 'IN_TRANSIT', 'ARRIVED', 'CUSTOMS', 'RELEASED', 'RECEIVING', 'DELIVERED', 'CLOSED']).optional(), weight: z.string().optional(), volume: z.string().optional(), notes: z.string().optional() }, annotations: createsRecord,
      }, async ({ container_id, ...input }) => { requirePermission('international_operations.update'); return textResult(await this.containers.update(container_id, input as any, identity.userId)); });
      server.registerTool('sync_international_transit_stock', {
        title: 'Sincronizar stock en tránsito', description: 'Actualiza las existencias en tránsito del contenedor según las órdenes asociadas.',
        inputSchema: { container_id: z.string().uuid() }, annotations: createsRecord,
      }, async ({ container_id }) => { requirePermission('international_operations.update'); return textResult(await this.containers.syncTransitStock(container_id, identity.userId)); });
      server.registerTool('deliver_international_container', {
        title: 'Recibir contenedor en depósito', description: 'Registra la entrega del contenedor al depósito indicado y actualiza el stock mediante el flujo del módulo.',
        inputSchema: { container_id: z.string().uuid(), destination_warehouse_id: z.string().uuid() }, annotations: createsRecord,
      }, async ({ container_id, destination_warehouse_id }) => { requirePermission('international_operations.update'); requirePermission('warehouses.read'); return textResult(await this.containers.deliver(container_id, destination_warehouse_id, identity.userId)); });
      server.registerTool('create_container_event', {
        title: 'Registrar evento de contenedor', description: 'Agrega un hito de transporte con fecha y ubicación.',
        inputSchema: { container_id: z.string().uuid(), event_type: z.enum(['LOADED_AT_ORIGIN', 'DEPARTED_ORIGIN', 'SHIPPED', 'IN_TRANSIT', 'ARRIVED_AT_PORT', 'CUSTOMS', 'RELEASED', 'INLAND_TRANSPORT', 'ARRIVED_AT_WAREHOUSE', 'DELIVERED']), event_date: z.string().datetime(), location_text: z.string().max(255).optional(), description: z.string().optional() }, annotations: createsRecord,
      }, async ({ container_id, ...input }) => { requirePermission('international_operations.update'); return textResult(await this.containerEvents.create(container_id, input as any)); });
    }
    if (hasInternationalOperations && can('international_operations.delete')) {
      server.registerTool('delete_international_operation', {
        title: 'Eliminar operación internacional', description: 'Elimina una operación mediante las reglas del módulo.',
        inputSchema: { operation_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ operation_id }) => { requirePermission('international_operations.delete'); return textResult(await this.internationalOperations.remove(operation_id)); });
      server.registerTool('delete_international_container', {
        title: 'Eliminar contenedor', description: 'Elimina un contenedor mediante las reglas del módulo.',
        inputSchema: { container_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ container_id }) => { requirePermission('international_operations.delete'); return textResult(await this.containers.remove(container_id)); });
    }
    if (hasInternationalOperations && can('international_operations.read')) {
      server.registerTool('list_international_containers', {
        title: 'Listar contenedores de operación', description: 'Consulta contenedores y su estado de tránsito.',
        inputSchema: { operation_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ operation_id }) => { requirePermission('international_operations.read'); return textResult(await this.containers.findAll(operation_id)); });
      server.registerTool('get_international_container', {
        title: 'Ver contenedor', description: 'Consulta el detalle del contenedor.',
        inputSchema: { container_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ container_id }) => { requirePermission('international_operations.read'); return textResult(await this.containers.findOne(container_id)); });
      server.registerTool('list_container_events', {
        title: 'Ver eventos de contenedor', description: 'Lista los eventos logísticos asociados a un contenedor.',
        inputSchema: { container_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ container_id }) => { requirePermission('international_operations.read'); return textResult(await this.containerEvents.findAll(container_id)); });
    }
    if (hasInternationalOperations && can('international_operations.update')) {
      server.registerTool('delete_container_event', {
        title: 'Eliminar evento de contenedor', description: 'Quita un evento de transporte según las reglas del módulo.',
        inputSchema: { event_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ event_id }) => { requirePermission('international_operations.update'); return textResult(await this.containerEvents.remove(event_id)); });
    }

    if (hasInventory && can('stock.read')) {
      server.registerTool('get_warehouse_stock', {
        title: 'Consultar stock de depósito', description: 'Lista existencias de un depósito.',
        inputSchema: { warehouse_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ warehouse_id }) => { requirePermission('stock.read'); return textResult(await this.stock.getStockByWarehouse(warehouse_id)); });
      server.registerTool('get_product_stock', {
        title: 'Consultar stock de producto', description: 'Lista existencias del producto en sus depósitos.',
        inputSchema: { product_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ product_id }) => { requirePermission('stock.read'); return textResult(await this.stock.getStockByProduct(product_id)); });
    }
    if (hasInventory && can('stock.movements')) server.registerTool('list_stock_movements', {
      title: 'Consultar movimientos de stock', description: 'Lista movimientos de inventario de un depósito.',
      inputSchema: { warehouse_id: z.string().uuid() }, annotations: readOnly,
    }, async ({ warehouse_id }) => { requirePermission('stock.movements'); return textResult(await this.stock.getMovements(warehouse_id)); });
    if (hasInventory && can('stock.create')) server.registerTool('create_stock_movement', {
      title: 'Registrar movimiento de stock', description: 'Registra una entrada o salida manual de inventario con referencia opcional.',
      inputSchema: { warehouse_id: z.string().uuid(), product_id: z.string().uuid(), movement_type: z.string().min(1).max(20), direction: z.enum(['IN', 'OUT']), quantity: z.number().positive(), reference_type: z.string().max(30).optional(), reference_id: z.string().uuid().optional(), notes: z.string().optional() }, annotations: createsRecord,
    }, async ({ quantity, ...input }) => { requirePermission('stock.create'); return textResult(await this.stock.createMovement({ ...input, quantity: String(quantity) } as any)); });
    if (hasInventory && can('stock.transfer')) server.registerTool('transfer_stock', {
      title: 'Transferir stock entre depósitos', description: 'Transfiere un producto entre dos depósitos mediante el flujo de inventario.',
      inputSchema: { product_id: z.string().uuid(), from_warehouse_id: z.string().uuid(), to_warehouse_id: z.string().uuid(), quantity: z.number().positive() }, annotations: createsRecord,
    }, async ({ quantity, ...input }) => { requirePermission('stock.transfer'); return textResult(await this.stock.transferStock({ ...input, quantity: String(quantity) } as any)); });
    if (hasInventory && can('stock.delete')) server.registerTool('remove_product_stock', {
      title: 'Eliminar existencia de producto', description: 'Elimina la existencia del producto en el depósito según las restricciones del servicio.',
      inputSchema: { warehouse_id: z.string().uuid(), product_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
    }, async ({ warehouse_id, product_id }) => { requirePermission('stock.delete'); return textResult(await this.stock.removeStock(warehouse_id, product_id)); });
    if (hasInventory && (can('stock.read') || can('sales.read') || can('sales.orders.read') || can('sales.quotes.read') || can('sales.invoices.read'))) server.registerTool('get_commercial_stock_availability', {
      title: 'Consultar disponibilidad comercial de stock', description: 'Consulta disponibilidad comercial y posibles compromisos de stock.',
      inputSchema: { search: z.string().max(120).optional(), days: z.number().int().min(0).max(365).optional(), page: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(100).optional() }, annotations: readOnly,
    }, async filters => {
      if (!['stock.read', 'sales.read', 'sales.orders.read', 'sales.quotes.read', 'sales.invoices.read'].some(can)) throw new ForbiddenException('Necesitás permiso de lectura de stock o ventas.');
      return textResult(await this.stock.getCommercialAvailability(filters));
    });
    if (hasManufacturing || hasInventory) {
      const canReadProduction = can('production.read') || can('production.execute');
      if (canReadProduction) {
        server.registerTool('preview_production', {
          title: 'Previsualizar producción', description: 'Calcula materiales requeridos y disponibilidad antes de producir.',
          inputSchema: { product_id: z.string().uuid(), warehouse_id: z.string().uuid().optional(), material_warehouse_id: z.string().uuid().optional(), output_warehouse_id: z.string().uuid().optional(), quantity: z.number().positive(), variant_id: z.string().uuid().optional() }, annotations: readOnly,
        }, async input => {
          if (!can('production.read') && !can('production.execute')) throw new ForbiddenException('Permiso requerido: production.read o production.execute');
          const material = input.material_warehouse_id ?? input.warehouse_id;
          const output = input.output_warehouse_id ?? input.warehouse_id ?? material;
          if (!material || !output) throw new ForbiddenException('Indicá los depósitos de materiales y producción.');
          return textResult(await this.stock.previewProduction(input.product_id, material, output, input.quantity, input.variant_id));
        });
        server.registerTool('get_production_summary', {
          title: 'Ver resumen de producción', description: 'Consulta el resumen de órdenes y actividad de producción.', inputSchema: {}, annotations: readOnly,
        }, async () => { if (!can('production.read') && !can('production.execute') && !can('production.history')) throw new ForbiddenException('Permiso de producción requerido'); return textResult(await this.stock.getProductionSummary()); });
      }
      if (can('production.execute')) server.registerTool('execute_production', {
        title: 'Ejecutar producción', description: 'Consume componentes y registra productos terminados mediante el servicio de producción.',
        inputSchema: { product_id: z.string().uuid(), warehouse_id: z.string().uuid().optional(), material_warehouse_id: z.string().uuid().optional(), output_warehouse_id: z.string().uuid().optional(), quantity: z.number().positive(), variant_id: z.string().uuid().optional() }, annotations: createsRecord,
      }, async input => {
        requirePermission('production.execute');
        const material = input.material_warehouse_id ?? input.warehouse_id;
        const output = input.output_warehouse_id ?? input.warehouse_id ?? material;
        if (!material || !output) throw new ForbiddenException('Indicá los depósitos de materiales y producción.');
        return textResult(await this.stock.executeProduction(input.product_id, material, output, input.quantity, input.variant_id));
      });
      if (can('production.history')) server.registerTool('get_production_history', {
        title: 'Ver historial de producción', description: 'Consulta ejecuciones recientes de producción.',
        inputSchema: { limit: z.number().int().min(1).max(100).default(25) }, annotations: readOnly,
      }, async ({ limit }) => { requirePermission('production.history'); return textResult(await this.stock.getProductionHistory(limit)); });
    }

    if (hasManufacturing && can('engineering.read')) server.registerTool('get_engineering_tree', {
      title: 'Consultar estructura de ingeniería', description: 'Muestra componentes, cantidades y variantes de la estructura de producto.',
      inputSchema: { product_id: z.string().uuid(), variant_id: z.string().uuid().optional(), currency_id: z.string().uuid().optional() }, annotations: readOnly,
    }, async ({ product_id, variant_id, currency_id }) => { requirePermission('engineering.read'); return textResult(await this.engineering.getEngineeringTree(product_id, variant_id, currency_id)); });
    if (hasManufacturing && can('engineering.read')) server.registerTool('get_variant_structure_status', {
      title: 'Ver estado de estructura de variante', description: 'Comprueba si la variante tiene estructura propia o heredada.',
      inputSchema: { product_id: z.string().uuid(), variant_id: z.string().uuid() }, annotations: readOnly,
    }, async ({ product_id, variant_id }) => { requirePermission('engineering.read'); return textResult(await this.engineering.getVariantStructureStatus(product_id, variant_id)); });
    if (hasManufacturing && can('engineering.create')) {
      server.registerTool('calculate_engineering_cost', {
        title: 'Calcular ingeniería de producto', description: 'Calcula cantidades y costos de los componentes de un producto.', inputSchema: { product_id: z.string().uuid(), variant_id: z.string().uuid().optional() }, annotations: createsRecord,
      }, async ({ product_id, variant_id }) => { requirePermission('engineering.create'); return textResult(await this.engineering.calculate(product_id, variant_id)); });
      server.registerTool('create_engineering_component', {
        title: 'Agregar componente de ingeniería', description: 'Agrega un componente con cantidad, medidas y porcentaje de desperdicio.',
        inputSchema: { parent_product_id: z.string().uuid(), child_product_id: z.string().uuid(), child_variant_id: z.string().uuid().optional(), structure_variant_id: z.string().uuid().optional(), quantity: z.number().positive(), unit_id: z.string().uuid().optional(), length_mm: z.number().nonnegative().optional(), width_mm: z.number().nonnegative().optional(), height_mm: z.number().nonnegative().optional(), waste_percentage: z.number().min(0).max(100).optional(), order: z.number().int().min(0).optional(), active: z.boolean().optional() }, annotations: createsRecord,
      }, async input => { requirePermission('engineering.create'); return textResult(await this.engineering.createComponent(input as any)); });
    }
    if (hasManufacturing && can('engineering.update')) server.registerTool('update_engineering_component', {
      title: 'Editar componente de ingeniería', description: 'Actualiza cantidades, medidas, variantes u orden del componente.',
      inputSchema: { component_id: z.string().uuid(), parent_product_id: z.string().uuid().optional(), child_product_id: z.string().uuid().optional(), child_variant_id: z.string().uuid().optional(), structure_variant_id: z.string().uuid().optional(), quantity: z.number().positive().optional(), unit_id: z.string().uuid().optional(), length_mm: z.number().nonnegative().optional(), width_mm: z.number().nonnegative().optional(), height_mm: z.number().nonnegative().optional(), waste_percentage: z.number().min(0).max(100).optional(), order: z.number().int().min(0).optional(), active: z.boolean().optional() }, annotations: createsRecord,
    }, async ({ component_id, ...input }) => { requirePermission('engineering.update'); return textResult(await this.engineering.updateComponent(component_id, input as any)); });
    if (hasManufacturing && can('engineering.delete')) server.registerTool('delete_engineering_component', {
      title: 'Quitar componente de ingeniería', description: 'Elimina un componente de la estructura según las restricciones del ERP.', inputSchema: { component_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
    }, async ({ component_id }) => { requirePermission('engineering.delete'); return textResult(await this.engineering.deleteComponent(component_id)); });
    if (hasMasterData && can('cost_templates.read')) {
      server.registerTool('list_cost_templates', {
        title: 'Listar plantillas de costo', description: 'Lista plantillas activas y sus componentes.', inputSchema: {}, annotations: readOnly,
      }, async () => { requirePermission('cost_templates.read'); return textResult(await this.costTemplates.findAll()); });
      server.registerTool('get_product_cost_history', {
        title: 'Ver historial de costo de producto', description: 'Consulta cambios históricos del costo de un producto.', inputSchema: { product_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ product_id }) => { requirePermission('cost_templates.read'); return textResult(await this.costing.getCostHistory(product_id)); });
      server.registerTool('get_product_cost_pareto', {
        title: 'Ver composición de costo', description: 'Desglosa materiales u otros componentes que forman el costo.', inputSchema: { product_id: z.string().uuid(), currency_id: z.string().uuid(), mode: z.enum(['materials', 'full']).default('full') }, annotations: readOnly,
      }, async ({ product_id, currency_id, mode }) => { requirePermission('cost_templates.read'); return textResult(await this.costing.getCostPareto(product_id, currency_id, mode)); });
    }
    if (hasMasterData && can('cost_templates.create')) server.registerTool('calculate_product_cost', {
      title: 'Calcular costo de producto', description: 'Calcula el costo de un producto y guarda una instantánea si así se solicita.', inputSchema: { product_id: z.string().uuid(), currency_id: z.string().uuid(), variant_id: z.string().uuid().optional(), save_snapshot: z.boolean().default(true) }, annotations: createsRecord,
    }, async input => { requirePermission('cost_templates.create'); return textResult(await this.costing.calculateProductCost(input.product_id, input.currency_id, input.save_snapshot, input.variant_id)); });
    if (hasMasterData && can('products.update')) server.registerTool('set_product_manual_cost', {
      title: 'Actualizar costo manual de producto', description: 'Registra un costo manual en la moneda elegida.', inputSchema: { product_id: z.string().uuid(), current_cost: z.number().nonnegative(), currency_id: z.string().uuid(), notes: z.string().optional() }, annotations: createsRecord,
    }, async ({ product_id, ...input }) => { requirePermission('products.update'); return textResult(await this.costing.setManualCost(product_id, input as any)); });

    if (hasMasterData && can('product_variants.read')) {
      server.registerTool('list_product_variants', {
        title: 'Listar variantes de producto', description: 'Consulta variantes activas del catálogo.', inputSchema: {}, annotations: readOnly,
      }, async () => { requirePermission('product_variants.read'); return textResult(await this.productVariants.findAll()); });
      server.registerTool('get_product_variant', {
        title: 'Ver variante de producto', description: 'Consulta el detalle de una variante.', inputSchema: { variant_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ variant_id }) => { requirePermission('product_variants.read'); return textResult(await this.productVariants.findOne(variant_id)); });
      server.registerTool('list_variants_for_product', {
        title: 'Listar variantes de un producto', description: 'Consulta variantes asociadas a un producto.', inputSchema: { product_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ product_id }) => { requirePermission('product_variants.read'); return textResult(await this.productVariants.findByProduct(product_id)); });
    }
    if (hasMasterData && can('product_variants.create')) server.registerTool('create_product_variant', {
      title: 'Crear variante de producto', description: 'Crea una variante con SKU, medidas, peso, costos o precio opcionales.',
      inputSchema: { product_id: z.string().uuid(), name: z.string().max(255).optional(), sku: z.string().max(100).optional(), thickness_mm: z.number().nonnegative().optional(), density_kg_m3: z.number().nonnegative().optional(), weight_kg: z.number().nonnegative().optional(), cost_price: z.number().nonnegative().optional(), sale_price: z.number().nonnegative().optional(), active: z.boolean().optional(), weight_per_m2_kg: z.number().nonnegative().optional(), weight_per_meter_kg: z.number().nonnegative().optional() }, annotations: createsRecord,
    }, async input => { requirePermission('product_variants.create'); return textResult(await this.productVariants.create(input as any)); });
    if (hasMasterData && can('product_variants.update')) server.registerTool('update_product_variant', {
      title: 'Editar variante de producto', description: 'Actualiza los datos de una variante.',
      inputSchema: { variant_id: z.string().uuid(), product_id: z.string().uuid().optional(), name: z.string().max(255).optional(), sku: z.string().max(100).optional(), thickness_mm: z.number().nonnegative().optional(), density_kg_m3: z.number().nonnegative().optional(), weight_kg: z.number().nonnegative().optional(), cost_price: z.number().nonnegative().optional(), sale_price: z.number().nonnegative().optional(), active: z.boolean().optional(), weight_per_m2_kg: z.number().nonnegative().optional(), weight_per_meter_kg: z.number().nonnegative().optional() }, annotations: createsRecord,
    }, async ({ variant_id, ...input }) => { requirePermission('product_variants.update'); return textResult(await this.productVariants.update(variant_id, input as any)); });
    if (hasMasterData && can('product_variants.delete')) server.registerTool('delete_product_variant', {
      title: 'Eliminar variante de producto', description: 'Elimina una variante según las dependencias y reglas del servicio.', inputSchema: { variant_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
    }, async ({ variant_id }) => { requirePermission('product_variants.delete'); return textResult(await this.productVariants.remove(variant_id)); });
    if (hasMasterData && can('product-prices.read')) {
      server.registerTool('list_price_lists', {
        title: 'Listar listas de precios', description: 'Consulta listas de precios por tipo.', inputSchema: { type: z.string().max(20).optional() }, annotations: readOnly,
      }, async ({ type }) => { requirePermission('product-prices.read'); return textResult(await this.priceLists.findAll(type)); });
      server.registerTool('get_price_list', {
        title: 'Ver lista de precios', description: 'Consulta una lista y sus precios vigentes.', inputSchema: { price_list_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ price_list_id }) => { requirePermission('product-prices.read'); return textResult(await this.priceLists.findOne(price_list_id)); });
      server.registerTool('list_product_prices', {
        title: 'Buscar precios de productos', description: 'Consulta precios filtrando por lista y producto.', inputSchema: { price_list_id: z.string().uuid().optional(), product_id: z.string().uuid().optional() }, annotations: readOnly,
      }, async ({ price_list_id, product_id }) => { requirePermission('product-prices.read'); return textResult(await this.listPrices.findAll(price_list_id, product_id)); });
      server.registerTool('get_product_price', {
        title: 'Ver precio de producto', description: 'Consulta un precio configurado de producto.', inputSchema: { price_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ price_id }) => { requirePermission('product-prices.read'); return textResult(await this.listPrices.findOne(price_id)); });
    }
    if (hasMasterData && can('product-prices.create')) {
      server.registerTool('create_price_list', {
        title: 'Crear lista de precios', description: 'Crea una lista en la moneda indicada.', inputSchema: { name: z.string().min(1).max(255), type: z.string().min(1).max(20), currency_id: z.string().uuid(), description: z.string().optional(), active: z.boolean().optional() }, annotations: createsRecord,
      }, async input => { requirePermission('product-prices.create'); return textResult(await this.priceLists.create(input)); });
      server.registerTool('create_product_price', {
        title: 'Crear precio de producto', description: 'Agrega un precio a un producto en una lista.', inputSchema: { price_list_id: z.string().uuid(), product_id: z.string().uuid(), price: z.number().nonnegative(), margin_percentage: z.number().optional(), active: z.boolean().optional() }, annotations: createsRecord,
      }, async ({ price, margin_percentage, ...input }) => { requirePermission('product-prices.create'); return textResult(await this.listPrices.create({ ...input, price: String(price), ...(margin_percentage === undefined ? {} : { margin_percentage: String(margin_percentage) }) })); });
    }
    if (hasMasterData && can('product-prices.update')) {
      server.registerTool('update_price_list', {
        title: 'Editar lista de precios', description: 'Actualiza nombre, tipo, moneda, descripción o estado de una lista.', inputSchema: { price_list_id: z.string().uuid(), name: z.string().min(1).max(255).optional(), type: z.string().max(20).optional(), currency_id: z.string().uuid().optional(), description: z.string().optional(), active: z.boolean().optional() }, annotations: createsRecord,
      }, async ({ price_list_id, ...input }) => { requirePermission('product-prices.update'); return textResult(await this.priceLists.update(price_list_id, input)); });
      server.registerTool('update_product_price', {
        title: 'Editar precio de producto', description: 'Actualiza importe, margen o estado de un precio.', inputSchema: { price_id: z.string().uuid(), price: z.number().nonnegative().optional(), margin_percentage: z.number().optional(), active: z.boolean().optional() }, annotations: createsRecord,
      }, async ({ price_id, price, margin_percentage, ...input }) => { requirePermission('product-prices.update'); return textResult(await this.listPrices.update(price_id, { ...input, ...(price === undefined ? {} : { price: String(price) }), ...(margin_percentage === undefined ? {} : { margin_percentage: String(margin_percentage) }) })); });
    }
    if (hasMasterData && can('product-prices.delete')) {
      server.registerTool('delete_price_list', {
        title: 'Eliminar lista de precios', description: 'Da de baja una lista de precios mediante las reglas del servicio.', inputSchema: { price_list_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ price_list_id }) => { requirePermission('product-prices.delete'); return textResult(await this.priceLists.remove(price_list_id)); });
      server.registerTool('delete_product_price', {
        title: 'Eliminar precio de producto', description: 'Quita un precio de lista mediante las reglas del servicio.', inputSchema: { price_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ price_id }) => { requirePermission('product-prices.delete'); return textResult(await this.listPrices.remove(price_id)); });
    }

    if (hasTreasury && can('checks.read')) {
      server.registerTool('list_checks', {
        title: 'Buscar cheques', description: 'Lista cheques filtrando por estado, propios/de terceros, banco y vencimiento.',
        inputSchema: { status: z.string().max(30).optional(), is_own: z.boolean().optional(), bank_name: z.string().max(100).optional(), due_before: z.string().date().optional() }, annotations: readOnly,
      }, async filters => { requirePermission('checks.read'); return textResult(await this.checks.findAll(filters)); });
      server.registerTool('get_check', {
        title: 'Ver cheque', description: 'Consulta el detalle de un cheque.', inputSchema: { check_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ check_id }) => { requirePermission('checks.read'); return textResult(await this.checks.findOne(check_id)); });
      server.registerTool('list_available_checks', {
        title: 'Listar cheques disponibles', description: 'Consulta cheques disponibles para aplicar a un pago.', inputSchema: { is_own: z.boolean().optional() }, annotations: readOnly,
      }, async ({ is_own }) => { requirePermission('checks.read'); return textResult(await this.checks.findAvailable(is_own)); });
      server.registerTool('list_upcoming_checks', {
        title: 'Ver cheques próximos a vencer', description: 'Lista cheques con vencimiento dentro de la cantidad de días indicada.', inputSchema: { days: z.number().int().min(1).max(365).default(7) }, annotations: readOnly,
      }, async ({ days }) => { requirePermission('checks.read'); return textResult(await this.checks.findUpcoming(days)); });
      server.registerTool('get_current_check_issuer', {
        title: 'Ver emisor de cheques de la empresa', description: 'Consulta los datos de emisor usados para cheques propios.', inputSchema: {}, annotations: readOnly,
      }, async () => { if (!['checks.read', 'checks.create', 'checks.update'].some(can)) throw new ForbiddenException('Necesitás permiso de lectura, creación o edición de cheques.'); return textResult(await this.checks.getCurrentCompanyIssuer()); });
    }
    if (hasTreasury && can('checks.create')) server.registerTool('create_check', {
      title: 'Registrar cheque', description: 'Registra un cheque propio o de tercero para el circuito de tesorería.',
      inputSchema: { payment_id: z.string().uuid().optional(), bank_account_id: z.string().uuid().optional(), bank_account_company_id: z.string().uuid().optional(), bank_account_external_id: z.string().uuid().optional(), bank_concept_id: z.string().uuid().optional(), check_number: z.string().min(1).max(20), bank_name: z.string().min(1).max(100), bank_branch: z.string().max(100).optional(), account_number: z.string().max(50).optional(), issuer_name: z.string().max(255).optional(), issuer_id: z.string().max(50).optional(), amount: z.number().positive(), currency_code: z.string().min(3).max(10), exchange_rate: z.number().positive().optional(), rate_type: z.string().max(30).optional(), converted_amount: z.number().nonnegative().optional(), issue_date: z.string().date(), due_date: z.string().date(), is_own: z.boolean().optional(), check_format: z.enum(['PAPER', 'ECHEQ']).optional(), notes: z.string().max(255).optional(), payment_date: z.string().date().optional() }, annotations: createsRecord,
    }, async input => { requirePermission('checks.create'); if (input.bank_account_id) await ensureBankAccess(input.bank_account_id); return textResult(await this.checks.create(input as any, identity.userId)); });
    if (hasTreasury && can('checks.update')) {
      server.registerTool('update_check', {
        title: 'Editar cheque', description: 'Actualiza datos de un cheque permitido por su estado.', inputSchema: { check_id: z.string().uuid(), bank_name: z.string().max(100).optional(), bank_branch: z.string().max(100).optional(), account_number: z.string().max(50).optional(), issuer_name: z.string().max(255).optional(), issuer_id: z.string().max(50).optional(), check_number: z.string().max(20).optional(), amount: z.number().positive().optional(), currency_code: z.string().min(3).max(10).optional(), issue_date: z.string().date().optional(), due_date: z.string().date().optional(), notes: z.string().max(255).optional(), bank_account_id: z.string().uuid().optional() }, annotations: createsRecord,
      }, async ({ check_id, ...input }) => { requirePermission('checks.update'); if (input.bank_account_id) await ensureBankAccess(input.bank_account_id); return textResult(await this.checks.update(check_id, input as any, identity.userId)); });
      server.registerTool('confirm_check', {
        title: 'Confirmar cheque', description: 'Confirma un cheque pendiente mediante el flujo de Tesorería.', inputSchema: { check_id: z.string().uuid() }, annotations: createsRecord,
      }, async ({ check_id }) => { requirePermission('checks.update'); return textResult(await this.checks.confirm(check_id)); });
      server.registerTool('release_inactive_check_payment_link', {
        title: 'Liberar vínculo de pago de cheque', description: 'Libera el vínculo a un pago inactivo mediante la validación del ERP.', inputSchema: { check_id: z.string().uuid() }, annotations: createsRecord,
      }, async ({ check_id }) => { requirePermission('checks.update'); return textResult(await this.checks.releaseInactivePaymentLink(check_id, identity.userId)); });
    }
    if (hasTreasury && can('checks.deposit')) {
      server.registerTool('clear_check', {
        title: 'Acreditar cheque', description: 'Registra la acreditación de un cheque recibido.', inputSchema: { check_id: z.string().uuid() }, annotations: createsRecord,
      }, async ({ check_id }) => { requirePermission('checks.deposit'); return textResult(await this.checks.clear(check_id, identity.userId)); });
      server.registerTool('deposit_check', {
        title: 'Depositar cheque', description: 'Deposita un cheque y opcionalmente indica cuenta bancaria, importe y fecha.', inputSchema: { check_id: z.string().uuid(), bank_account_id: z.string().uuid().optional(), bank_account_company_id: z.string().uuid().optional(), bank_account_external_id: z.string().uuid().optional(), amount: z.number().positive().optional(), date: z.string().date().optional() }, annotations: createsRecord,
      }, async ({ check_id, bank_account_id, ...input }) => { requirePermission('checks.deposit'); if (bank_account_id) await ensureBankAccess(bank_account_id); return textResult(await this.checks.deposit(check_id, { ...input, bank_account_id }, identity.userId)); });
      server.registerTool('revert_check_deposit', {
        title: 'Revertir depósito de cheque', description: 'Revierte un depósito registrado según las reglas de Tesorería.', inputSchema: { check_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ check_id }) => { requirePermission('checks.deposit'); return textResult(await this.checks.revert(check_id, identity.userId)); });
      server.registerTool('debit_own_check', {
        title: 'Debitar cheque propio', description: 'Registra el débito de un cheque propio en su fecha.', inputSchema: { check_id: z.string().uuid(), date: z.string().date() }, annotations: createsRecord,
      }, async ({ check_id, date }) => { requirePermission('checks.deposit'); return textResult(await this.checks.debitOwnCheck(check_id, date, identity.userId)); });
    }
    if (hasTreasury && can('checks.reject')) {
      server.registerTool('bounce_check', {
        title: 'Marcar cheque rechazado por el banco', description: 'Registra rechazo bancario y aplica la reversión correspondiente.', inputSchema: { check_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ check_id }) => { requirePermission('checks.reject'); return textResult(await this.checks.bounce(check_id, identity.userId)); });
      server.registerTool('reject_check', {
        title: 'Rechazar cheque', description: 'Rechaza un cheque pendiente mediante el flujo de Tesorería.', inputSchema: { check_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ check_id }) => { requirePermission('checks.reject'); return textResult(await this.checks.reject(check_id, identity.userId)); });
    }
    if (hasTreasury && can('checks.delete')) server.registerTool('delete_check', {
      title: 'Eliminar cheque', description: 'Elimina un cheque cuando el estado y las relaciones lo permiten.', inputSchema: { check_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
    }, async ({ check_id }) => { requirePermission('checks.delete'); return textResult(await this.checks.remove(check_id, identity.userId)); });

    if (hasInventory && can('warehouses.read')) {
      server.registerTool('list_warehouses', {
        title: 'Listar depósitos', description: 'Consulta depósitos activos.', inputSchema: {}, annotations: readOnly,
      }, async () => { requirePermission('warehouses.read'); return textResult(await this.warehouses.findAll()); });
      server.registerTool('get_warehouse', {
        title: 'Ver depósito', description: 'Consulta un depósito.', inputSchema: { warehouse_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ warehouse_id }) => { requirePermission('warehouses.read'); return textResult(await this.warehouses.findOne(warehouse_id)); });
    }
    if (hasInventory && can('warehouses.create')) server.registerTool('create_warehouse', {
      title: 'Crear depósito', description: 'Crea un depósito con código y ubicación opcionales.', inputSchema: { name: z.string().min(1).max(255), code: z.string().max(50).optional(), locationId: z.string().uuid().optional(), unitId: z.string().uuid().optional(), active: z.boolean().optional() }, annotations: createsRecord,
    }, async input => { requirePermission('warehouses.create'); return textResult(await this.warehouses.create(input as any)); });
    if (hasInventory && can('warehouses.update')) server.registerTool('update_warehouse', {
      title: 'Editar depósito', description: 'Actualiza nombre, código, ubicación, unidad o estado del depósito.', inputSchema: { warehouse_id: z.string().uuid(), name: z.string().min(1).max(255).optional(), code: z.string().max(50).optional(), locationId: z.string().uuid().optional(), unitId: z.string().uuid().optional(), active: z.boolean().optional() }, annotations: createsRecord,
    }, async ({ warehouse_id, ...input }) => { requirePermission('warehouses.update'); return textResult(await this.warehouses.update(warehouse_id, input as any)); });
    if (hasInventory && can('pallets.read')) {
      server.registerTool('list_pallets', {
        title: 'Listar pallets', description: 'Consulta pallets registrados.', inputSchema: {}, annotations: readOnly,
      }, async () => { requirePermission('pallets.read'); return textResult(await this.pallets.findAll()); });
      server.registerTool('get_pallet', {
        title: 'Ver pallet', description: 'Consulta detalle de un pallet.', inputSchema: { pallet_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ pallet_id }) => { requirePermission('pallets.read'); return textResult(await this.pallets.findOne(pallet_id)); });
    }
    if (hasInventory && can('pallets.create')) server.registerTool('create_pallet', {
      title: 'Crear pallet', description: 'Registra código, estado y depósito opcional para un pallet.', inputSchema: { code: z.string().min(1).max(100), warehouse_id: z.string().uuid().optional(), status: z.string().min(1).max(20) }, annotations: createsRecord,
    }, async input => { requirePermission('pallets.create'); return textResult(await this.pallets.create(input as any)); });
    if (hasInventory && can('pallets.update')) server.registerTool('update_pallet', {
      title: 'Editar pallet', description: 'Actualiza los datos de un pallet.', inputSchema: { pallet_id: z.string().uuid(), code: z.string().max(100).optional(), warehouse_id: z.string().uuid().optional(), status: z.string().max(20).optional() }, annotations: createsRecord,
    }, async ({ pallet_id, ...input }) => { requirePermission('pallets.update'); return textResult(await this.pallets.update(pallet_id, input as any)); });
    if (hasInventory && can('pallets.delete')) server.registerTool('delete_pallet', {
      title: 'Eliminar pallet', description: 'Da de baja un pallet mediante la regla del servicio.', inputSchema: { pallet_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
    }, async ({ pallet_id }) => { requirePermission('pallets.delete'); return textResult(await this.pallets.softDelete(pallet_id)); });
    if (hasInventory && can('stock.replenishment.read')) {
      server.registerTool('get_product_replenishment_policies', {
        title: 'Ver políticas de reposición', description: 'Consulta políticas de reposición configuradas para un producto.', inputSchema: { product_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ product_id }) => { requirePermission('stock.replenishment.read'); return textResult(await this.replenishment.listByProduct(product_id)); });
      server.registerTool('get_replenishment_report', {
        title: 'Ver reporte de reposición', description: 'Lista productos bajo punto de reposición con filtros.', inputSchema: { search: z.string().max(120).optional(), warehouse_id: z.string().uuid().optional(), status: z.string().optional(), product_type: z.string().optional(), include_unconfigured: z.boolean().optional(), page: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(100).optional() }, annotations: readOnly,
      }, async input => { requirePermission('stock.replenishment.read'); return textResult(await this.replenishment.report(input as any)); });
    }
    if (hasInventory && can('stock.replenishment.configure')) {
      const policySchema = { product_id: z.string().uuid(), warehouse_id: z.string().uuid(), preferred_supplier_id: z.string().uuid().nullable().optional(), reorder_point: z.number().nonnegative(), target_stock: z.number().nonnegative(), lead_time_days: z.number().int().nonnegative(), active: z.boolean().optional() };
      server.registerTool('create_replenishment_policy', {
        title: 'Configurar reposición', description: 'Crea una política de stock mínimo, objetivo y plazo de reposición.', inputSchema: policySchema, annotations: createsRecord,
      }, async input => { requirePermission('stock.replenishment.configure'); return textResult(await this.replenishment.create(input as any)); });
      server.registerTool('update_replenishment_policy', {
        title: 'Editar política de reposición', description: 'Actualiza una política de reposición.', inputSchema: { policy_id: z.string().uuid(), ...policySchema }, annotations: createsRecord,
      }, async ({ policy_id, ...input }) => { requirePermission('stock.replenishment.configure'); return textResult(await this.replenishment.update(policy_id, input as any)); });
      server.registerTool('delete_replenishment_policy', {
        title: 'Eliminar política de reposición', description: 'Elimina una política de reposición.', inputSchema: { policy_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ policy_id }) => { requirePermission('stock.replenishment.configure'); return textResult(await this.replenishment.remove(policy_id)); });
    }

    if (hasInventory && can('picking.create')) server.registerTool('create_picking_order', {
      title: 'Crear orden de picking', description: 'Crea una orden de preparación que reserva stock del depósito.', inputSchema: { warehouse_id: z.string().uuid(), dispatch_order_id: z.string().uuid().optional(), items: z.array(z.object({ product_id: z.string().uuid(), quantity: z.number().positive() })).min(1).max(100) }, annotations: createsRecord,
    }, async ({ warehouse_id, dispatch_order_id, items }) => { requirePermission('picking.create'); return textResult(await this.picking.createPickingOrder({ warehouse_id, dispatch_order_id, created_by: identity.userId, items: items.map(item => ({ ...item, quantity: String(item.quantity) })) } as any)); });
    if (hasInventory && can('picking.execute')) server.registerTool('execute_picking_order', {
      title: 'Ejecutar picking', description: 'Confirma el picking con los pallets y cantidades tomados; el servicio aplica los movimientos de stock.', inputSchema: { picking_order_id: z.string().uuid(), result_pallet_id: z.string().uuid(), sources: z.array(z.object({ picking_item_id: z.string().uuid(), pallet_id: z.string().uuid(), quantity: z.number().positive() })).min(1).max(200) }, annotations: createsRecord,
    }, async ({ picking_order_id, result_pallet_id, sources }) => { requirePermission('picking.execute'); return textResult(await this.picking.executePicking({ picking_order_id, result_pallet_id, user_id: identity.userId, sources: sources.map(row => ({ ...row, quantity: String(row.quantity) })) } as any)); });
    if (hasInventory && can('picking.transfer')) server.registerTool('transfer_pallet', {
      title: 'Transferir pallet entre depósitos', description: 'Mueve un pallet entre depósitos mediante el servicio de picking.', inputSchema: { pallet_id: z.string().uuid(), from_warehouse_id: z.string().uuid(), to_warehouse_id: z.string().uuid() }, annotations: createsRecord,
    }, async input => { requirePermission('picking.transfer'); return textResult(await this.picking.transfer({ ...input, user_id: identity.userId })); });

    if (hasCreditors && can('creditors.read')) {
      server.registerTool('search_creditor_parties', {
        title: 'Buscar acreedores', description: 'Busca partes interesadas habilitadas como acreedores.', inputSchema: { search: z.string().max(120).optional() }, annotations: readOnly,
      }, async ({ search }) => { requirePermission('creditors.read'); return textResult(await this.creditors.parties(search)); });
      server.registerTool('list_creditor_loans', {
        title: 'Listar préstamos y deudas', description: 'Consulta préstamos por persona, texto, tipo y estado de pago.', inputSchema: { page: z.number().int().min(1).default(1), search: z.string().max(120).optional(), party_id: z.string().uuid().optional(), hide_settled: z.boolean().default(true), operation_type: z.string().optional() }, annotations: readOnly,
      }, async ({ page, search, party_id, hide_settled, operation_type }) => { requirePermission('creditors.read'); return textResult(await this.creditors.list(page, search, party_id, hide_settled, operation_type)); });
      server.registerTool('get_creditor_summary', {
        title: 'Ver resumen de acreedores', description: 'Resume obligaciones y cuotas pendientes.', inputSchema: { party_id: z.string().uuid().optional(), currency_view: z.string().optional(), hide_settled: z.boolean().default(true) }, annotations: readOnly,
      }, async ({ party_id, currency_view, hide_settled }) => { requirePermission('creditors.read'); return textResult(await this.creditors.summary(party_id, currency_view, hide_settled)); });
      server.registerTool('get_creditor_loan', {
        title: 'Ver préstamo o deuda', description: 'Consulta el detalle de una operación de acreedor.', inputSchema: { loan_id: z.string().uuid(), currency_view: z.string().optional() }, annotations: readOnly,
      }, async ({ loan_id, currency_view }) => { requirePermission('creditors.read'); return textResult(await this.creditors.getView(loan_id, currency_view)); });
      server.registerTool('simulate_creditor_loan', {
        title: 'Simular préstamo o deuda', description: 'Calcula cuotas y calendario de una operación antes de crearla.', inputSchema: { capital_amount: z.number().positive(), first_due_date: z.string().date(), installments: z.number().int().min(1).max(360), interval_months: z.number().int().min(1).max(12), start_date: z.string().date().optional(), interest_frequency: z.enum(['MONTHLY', 'BIMONTHLY', 'ANNUAL']).optional(), interest_mode: z.enum(['NONE', 'FIXED', 'ORIGINAL_CAPITAL', 'OUTSTANDING_CAPITAL']), interest_value: z.number().nonnegative() }, annotations: readOnly,
      }, async input => { requirePermission('creditors.read'); return textResult(await this.creditors.simulate(input as any)); });
    }
    if (hasCreditors && can('creditors.create')) server.registerTool('create_creditor_loan_draft', {
      title: 'Crear préstamo o deuda', description: 'Crea una operación en borrador con cronograma de cuotas. No activa ni desembolsa fondos.', inputSchema: { party_id: z.string().uuid(), name: z.string().min(1).max(150), currency_code: z.string().min(3).max(10), origin: z.enum(['EXISTING_DEBT', 'NEW_FUNDS']), capital_amount: z.number().positive(), first_due_date: z.string().date(), installments: z.number().int().min(1).max(360), interval_months: z.number().int().min(1).max(12), start_date: z.string().date().optional(), interest_frequency: z.enum(['MONTHLY', 'BIMONTHLY', 'ANNUAL']).optional(), interest_mode: z.enum(['NONE', 'FIXED', 'ORIGINAL_CAPITAL', 'OUTSTANDING_CAPITAL']), interest_value: z.number().nonnegative(), notes: z.string().max(2000).optional() }, annotations: createsRecord,
    }, async input => { await assertCreditorsWrite(); return textResult(await this.creditors.create(input as any, identity.userId)); });
    if (hasCreditors && can('creditors.confirm')) server.registerTool('activate_creditor_loan', {
      title: 'Activar préstamo o deuda', description: 'Activa el cronograma y puede registrar pagos iniciales de cuotas.', inputSchema: { loan_id: z.string().uuid(), opening_payments: z.array(z.object({ mode: z.enum(['INSTALLMENTS', 'AMOUNT']), date: z.string().date(), installment_ids: z.array(z.string().uuid()).max(360).optional(), amount: z.number().positive().optional(), exchange_rate: z.number().positive().optional() })).max(360).optional() }, annotations: createsRecord,
    }, async ({ loan_id, ...input }) => { requirePermission('creditors.confirm'); const module = await this.platformModules.getModule(identity.companyId, 'CREDITORS'); if (module?.readOnly) throw new ForbiddenException('El módulo de Acreedores está habilitado como solo lectura.'); return textResult(await this.creditors.activate(loan_id, identity.userId, input as any)); });
    if (hasCreditors && can('creditors.cancel')) server.registerTool('cancel_creditor_loan', {
      title: 'Cancelar préstamo o deuda', description: 'Cancela una operación conforme a sus pagos y estado actuales.', inputSchema: { loan_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
    }, async ({ loan_id }) => { requirePermission('creditors.cancel'); const module = await this.platformModules.getModule(identity.companyId, 'CREDITORS'); if (module?.readOnly) throw new ForbiddenException('El módulo de Acreedores está habilitado como solo lectura.'); return textResult(await this.creditors.cancel(loan_id, identity.userId)); });
    if (hasCreditors && can('creditors.interest')) {
      const interestSchema = { request_key: z.string().uuid(), effective_date: z.string().date(), description: z.string().min(1).max(500), mode: z.enum(['FIXED', 'ORIGINAL_CAPITAL', 'OUTSTANDING_CAPITAL']), value: z.number(), months: z.number().int().min(1).max(120), installment_ids: z.array(z.string().uuid()).max(360), recalculate_interest: z.boolean().optional(), interest_rate: z.number().positive().optional(), interest_frequency: z.enum(['MONTHLY', 'BIMONTHLY', 'ANNUAL']).optional(), interest_periods: z.number().int().min(1).max(120).optional(), new_due_date: z.string().date().optional() };
      server.registerTool('preview_creditor_interest', {
        title: 'Previsualizar interés de préstamo', description: 'Calcula el ajuste de interés sin registrarlo.', inputSchema: { loan_id: z.string().uuid(), ...interestSchema }, annotations: readOnly,
      }, async ({ loan_id, ...input }) => { requirePermission('creditors.interest'); return textResult(await this.creditors.interest(loan_id, input as any, identity.userId, true)); });
      server.registerTool('apply_creditor_interest', {
        title: 'Aplicar interés a préstamo', description: 'Registra un ajuste de interés previamente revisado.', inputSchema: { loan_id: z.string().uuid(), ...interestSchema }, annotations: createsRecord,
      }, async ({ loan_id, ...input }) => { requirePermission('creditors.interest'); const module = await this.platformModules.getModule(identity.companyId, 'CREDITORS'); if (module?.readOnly) throw new ForbiddenException('El módulo de Acreedores está habilitado como solo lectura.'); return textResult(await this.creditors.interest(loan_id, input as any, identity.userId)); });
    }
    if (hasCreditors && can('creditors.pay') && can('payments.create')) server.registerTool('create_creditor_loan_payment', {
      title: 'Registrar desembolso o devolución de préstamo', description: 'Crea el pago vinculado al préstamo y sus cuotas mediante el módulo de Acreedores.', inputSchema: { loan_id: z.string().uuid(), request_key: z.string().uuid(), purpose: z.enum(['DISBURSEMENT', 'REPAYMENT']), date: z.string().date(), payment_method: z.enum(['CASH', 'BANK_TRANSFER']), currency_code: z.string().min(3).max(10).optional(), cash_box_id: z.string().uuid().optional(), bank_account_id: z.string().uuid().optional(), account_id: z.string().uuid().optional(), exchange_rate: z.number().positive().optional(), allocations: z.array(z.object({ installment_id: z.string().uuid(), capital: z.number().nonnegative(), interest: z.number().nonnegative() })).max(360) }, annotations: createsRecord,
    }, async ({ loan_id, ...input }) => { requirePermission('creditors.pay'); requirePermission('payments.create'); const module = await this.platformModules.getModule(identity.companyId, 'CREDITORS'); if (module?.readOnly) throw new ForbiddenException('El módulo de Acreedores está habilitado como solo lectura.'); if (input.bank_account_id) await ensureBankAccess(input.bank_account_id); if (input.cash_box_id) await ensureCashBoxAccess(input.cash_box_id); return textResult(await this.creditors.createPayment(loan_id, input as any, identity.userId)); });

    if (hasFinancialInvestments && can('financial_investments.read')) {
      server.registerTool('list_financial_investments', {
        title: 'Listar inversiones financieras', description: 'Consulta depósitos a plazo y fondos de inversión filtrando por estado o tipo.', inputSchema: { status: z.string().optional(), type: z.enum(['FIXED_TERM', 'INVESTMENT_FUND']).optional() }, annotations: readOnly,
      }, async ({ status, type }) => { requirePermission('financial_investments.read'); return textResult(await this.financialInvestments.findAll(status, type)); });
      server.registerTool('get_financial_investment_summary', {
        title: 'Ver resumen de inversiones', description: 'Resume capital, intereses y valuaciones de las inversiones.', inputSchema: {}, annotations: readOnly,
      }, async () => { requirePermission('financial_investments.read'); return textResult(await this.financialInvestments.summary()); });
      server.registerTool('get_financial_investment', {
        title: 'Ver inversión financiera', description: 'Consulta el detalle y movimientos de una inversión.', inputSchema: { investment_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ investment_id }) => { requirePermission('financial_investments.read'); return textResult(await this.financialInvestments.findOne(investment_id)); });
    }
    const assertFinancialInvestmentsWrite = async () => {
      const module = await this.platformModules.getModule(identity.companyId, 'FINANCIAL_INVESTMENTS');
      if (module?.readOnly) throw new ForbiddenException('El módulo de Inversiones está habilitado como solo lectura.');
    };
    if (hasFinancialInvestments && can('financial_investments.create')) server.registerTool('create_financial_investment', {
      title: 'Registrar inversión financiera', description: 'Registra un plazo fijo o fondo y genera el movimiento bancario correspondiente mediante el servicio de inversiones.',
      inputSchema: { type: z.enum(['FIXED_TERM', 'INVESTMENT_FUND']), name: z.string().min(1).max(255), institution_name: z.string().optional(), currency_code: z.string().min(3).max(10), source_bank_account_id: z.string().uuid(), destination_bank_account_id: z.string().uuid().optional(), capital_amount: z.number().positive(), start_date: z.string().date(), maturity_date: z.string().date().optional(), annual_nominal_rate: z.number().nonnegative().optional(), liquidity_type: z.enum(['NON_CANCELABLE', 'PRE_CANCELABLE']).optional(), early_cancel_available_from: z.string().date().optional(), early_cancel_annual_rate: z.number().nonnegative().optional(), day_count_basis: z.union([z.literal(360), z.literal(365)]).optional(), units: z.number().positive().optional(), initial_unit_value: z.number().positive().optional(), auto_renew: z.boolean().optional(), reference: z.string().optional(), notes: z.string().optional() }, annotations: createsRecord,
    }, async input => { requirePermission('financial_investments.create'); await assertFinancialInvestmentsWrite(); await ensureBankAccess(input.source_bank_account_id); if (input.destination_bank_account_id) await ensureBankAccess(input.destination_bank_account_id); return textResult(await this.financialInvestments.create(input as any, identity.userId)); });
    if (hasFinancialInvestments && can('financial_investments.update')) server.registerTool('add_investment_valuation', {
      title: 'Registrar valuación de fondo', description: 'Agrega un valor cuota y fecha a un fondo de inversión.', inputSchema: { investment_id: z.string().uuid(), valuation_date: z.string().date(), unit_value: z.number().positive(), notes: z.string().optional() }, annotations: createsRecord,
    }, async ({ investment_id, ...input }) => { requirePermission('financial_investments.update'); await assertFinancialInvestmentsWrite(); return textResult(await this.financialInvestments.addValuation(investment_id, input as any, identity.userId)); });
    if (hasFinancialInvestments && can('financial_investments.settle')) {
      server.registerTool('settle_fixed_term_investment', {
        title: 'Liquidar o renovar plazo fijo', description: 'Liquida o renueva el plazo fijo según el modo elegido y sus cargos.', inputSchema: { investment_id: z.string().uuid(), mode: z.enum(['CREDIT_ALL', 'RENEW_CAPITAL', 'RENEW_ALL']), date: z.string().date(), actual_amount: z.number().nonnegative().optional(), bank_account_id: z.string().uuid().optional(), new_annual_nominal_rate: z.number().nonnegative().optional(), new_maturity_date: z.string().date().optional(), reference: z.string().optional(), notes: z.string().optional(), charges: z.array(z.object({ concept_id: z.string(), amount: z.number().positive() })).max(50).optional() }, annotations: createsRecord,
      }, async ({ investment_id, bank_account_id, ...input }) => { requirePermission('financial_investments.settle'); await assertFinancialInvestmentsWrite(); if (bank_account_id) await ensureBankAccess(bank_account_id); return textResult(await this.financialInvestments.settleFixedTerm(investment_id, { ...input, bank_account_id } as any, identity.userId)); });
      server.registerTool('redeem_investment_fund', {
        title: 'Rescatar fondo de inversión', description: 'Registra rescate de unidades y acredita el importe en la cuenta elegida.', inputSchema: { investment_id: z.string().uuid(), date: z.string().date(), units: z.number().positive(), credited_amount: z.number().nonnegative(), bank_account_id: z.string().uuid(), reference: z.string().optional(), notes: z.string().optional(), charges: z.array(z.object({ concept_id: z.string(), amount: z.number().positive() })).max(50).optional() }, annotations: createsRecord,
      }, async ({ investment_id, ...input }) => { requirePermission('financial_investments.settle'); await assertFinancialInvestmentsWrite(); await ensureBankAccess(input.bank_account_id); return textResult(await this.financialInvestments.redeemFund(investment_id, input as any, identity.userId)); });
      server.registerTool('cancel_financial_investment', {
        title: 'Cancelar inversión financiera', description: 'Cancela una inversión cuando su estado y movimientos lo permiten.', inputSchema: { investment_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
      }, async ({ investment_id }) => { requirePermission('financial_investments.settle'); await assertFinancialInvestmentsWrite(); return textResult(await this.financialInvestments.cancel(investment_id, identity.userId)); });
    }

    if (can('document_types.read')) {
      server.registerTool('list_document_types', {
        title: 'Listar tipos de documento', description: 'Consulta tipos activos e inactivos visibles, opcionalmente por dirección de compra o venta.', inputSchema: { direction: z.enum(['1', '-1']).optional(), issuer_condition: z.string().max(30).optional() }, annotations: readOnly,
      }, async ({ direction, issuer_condition }) => { requirePermission('document_types.read'); return textResult(await this.documentsTypes.findAll(direction === undefined ? undefined : Number(direction), issuer_condition)); });
      server.registerTool('get_document_type', {
        title: 'Ver tipo de documento', description: 'Consulta la configuración de un tipo y sus series asociadas.', inputSchema: { document_type_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ document_type_id }) => { requirePermission('document_types.read'); return textResult(await this.documentsTypes.findOne(document_type_id)); });
    }
    if (can('document_types.create')) server.registerTool('create_document_type', {
      title: 'Crear tipo de documento', description: 'Crea un tipo de compra o venta con sus reglas fiscales, stock y series opcionales.', inputSchema: { code: z.string().min(1).max(20), description: z.string().min(1).max(150), direction: z.union([z.literal(1), z.literal(-1)]), affects_stock: z.boolean(), affects_accounting: z.boolean(), affects_tax_book: z.boolean(), affects_payment: z.boolean(), calculates_taxes: z.boolean().optional(), accepts_commercial_adjustments: z.boolean().optional(), active: z.boolean(), category: z.string().max(30).optional(), letter_type: z.enum(['A', 'B', 'C', 'X']).nullable().optional(), afip_code: z.string().max(5).optional(), requires_cae: z.boolean().optional(), is_electronic: z.boolean().optional(), requires_fiscal_authorization: z.boolean().nullable().optional(), custom_fields_config: z.unknown().optional(), enabled_statuses: z.array(z.number().int()).optional(), hidden_amount_statuses: z.array(z.number().int()).optional(), tax_ids: z.array(z.string().uuid()).optional(), document_sequence_id: z.string().uuid().optional(), document_sequence_ids: z.array(z.string().uuid()).optional() }, annotations: createsRecord,
    }, async input => { requirePermission('document_types.create'); return textResult(await this.documentsTypes.create(input as any)); });
    if (can('document_types.update')) server.registerTool('update_document_type', {
      title: 'Editar tipo de documento', description: 'Actualiza la configuración de un tipo de documento existente.', inputSchema: { document_type_id: z.string().uuid(), code: z.string().min(1).max(20).optional(), description: z.string().min(1).max(150).optional(), direction: z.union([z.literal(1), z.literal(-1)]).optional(), affects_stock: z.boolean().optional(), affects_accounting: z.boolean().optional(), affects_tax_book: z.boolean().optional(), affects_payment: z.boolean().optional(), calculates_taxes: z.boolean().optional(), accepts_commercial_adjustments: z.boolean().optional(), active: z.boolean().optional(), category: z.string().max(30).optional(), letter_type: z.enum(['A', 'B', 'C', 'X']).nullable().optional(), afip_code: z.string().max(5).optional(), requires_cae: z.boolean().optional(), is_electronic: z.boolean().optional(), requires_fiscal_authorization: z.boolean().nullable().optional(), custom_fields_config: z.unknown().optional(), enabled_statuses: z.array(z.number().int()).optional(), hidden_amount_statuses: z.array(z.number().int()).optional(), tax_ids: z.array(z.string().uuid()).optional(), document_sequence_id: z.string().uuid().optional(), document_sequence_ids: z.array(z.string().uuid()).optional() }, annotations: createsRecord,
    }, async ({ document_type_id, ...input }) => { requirePermission('document_types.update'); return textResult(await this.documentsTypes.update(document_type_id, input as any)); });
    if (can('document_sequences.read')) {
      server.registerTool('list_document_sequences', {
        title: 'Listar series de documentos', description: 'Consulta puntos de venta, rangos y tipos asociados.', inputSchema: {}, annotations: readOnly,
      }, async () => { requirePermission('document_sequences.read'); return textResult(await this.documentSequences.findAll()); });
      server.registerTool('get_document_sequence', {
        title: 'Ver serie de documento', description: 'Consulta una serie y sus tipos asociados.', inputSchema: { sequence_id: z.string().uuid() }, annotations: readOnly,
      }, async ({ sequence_id }) => { requirePermission('document_sequences.read'); return textResult(await this.documentSequences.findOne(sequence_id)); });
      server.registerTool('preview_document_number', {
        title: 'Previsualizar próximo número', description: 'Calcula el número siguiente de un tipo o serie sin consumirlo.', inputSchema: { document_type_id: z.string().uuid(), sequence_id: z.string().uuid().optional() }, annotations: readOnly,
      }, async ({ document_type_id, sequence_id }) => { requirePermission('document_sequences.read'); return textResult(await this.documentSequences.previewNextNumber(document_type_id, sequence_id)); });
    }
    if (can('document_sequences.create')) server.registerTool('create_document_sequence', {
      title: 'Crear serie de documentos', description: 'Crea una serie para un único tipo de documento con punto de venta y rango opcional.', inputSchema: { name: z.string().min(1).max(50), point_of_sale: z.string().min(1).max(10), prefix: z.string().max(20).optional(), range_start: z.number().int().positive().optional(), range_end: z.number().int().positive().optional(), next_number: z.number().int().positive().optional(), automatic: z.boolean().optional(), sales_order_tax_mode: z.enum(['STANDARD', 'NET_ONLY']).optional(), document_type_ids: z.array(z.string().uuid()).length(1) }, annotations: createsRecord,
    }, async input => { requirePermission('document_sequences.create'); return textResult(await this.documentSequences.create(input as any)); });
    if (can('document_sequences.create')) server.registerTool('update_document_sequence', {
      title: 'Editar serie de documentos', description: 'Actualiza la configuración y el próximo número de una serie sin retroceder lo ya emitido.', inputSchema: { sequence_id: z.string().uuid(), name: z.string().min(1).max(50).optional(), point_of_sale: z.string().min(1).max(10).optional(), prefix: z.string().max(20).nullable().optional(), range_start: z.number().int().positive().nullable().optional(), range_end: z.number().int().positive().nullable().optional(), next_number: z.number().int().positive().optional(), automatic: z.boolean().optional(), sales_order_tax_mode: z.enum(['STANDARD', 'NET_ONLY']).optional(), document_type_ids: z.array(z.string().uuid()).length(1).optional() }, annotations: createsRecord,
    }, async ({ sequence_id, ...input }) => { requirePermission('document_sequences.create'); return textResult(await this.documentSequences.update(sequence_id, input as any)); });
    if (can('document_sequences.create')) server.registerTool('delete_document_sequence', {
      title: 'Eliminar serie de documentos', description: 'Elimina lógicamente una serie según las validaciones del ERP.', inputSchema: { sequence_id: z.string().uuid() }, annotations: { ...createsRecord, destructiveHint: true },
    }, async ({ sequence_id }) => { requirePermission('document_sequences.create'); return textResult(await this.documentSequences.remove(sequence_id)); });

    server.registerTool('get_connection_capabilities', {
      title: 'Revisar permisos de la conexión',
      description: 'Identifica qué operaciones están habilitadas según los módulos de la empresa y los permisos actuales del usuario en Asterisk Suite.',
      inputSchema: {},
      annotations: readOnly,
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mcp:access'] }] },
    }, async () => {
      const capability = (moduleEnabled: boolean, userAllowed: boolean) => ({
        available: moduleEnabled && userAllowed,
        module_enabled: moduleEnabled,
        user_allowed: moduleEnabled ? userAllowed : null,
      });
      const company = await this.db.getDefaultClient().companies.findFirst({
        where: { id: identity.companyId, deleted_at: null },
        select: { name: true, subdomain: true },
      });
      const orderAllowed = salesCreateCategories === undefined || salesCreateCategories.includes('ORDER');
      const invoiceAllowed = purchaseCreateCategories === undefined || purchaseCreateCategories.includes('INVOICE');
      const [purchaseRead, purchaseUpdate, purchaseConfirm, purchaseCancel, purchaseDelete, salesRead, salesUpdate, salesConfirm, salesCancel, salesDelete] = await Promise.all([
        ...(['read', 'update', 'confirm', 'cancel', 'delete'] as const).map(action => this.documentAccess.allowedCategories(identity.userId, identity.companyRole, 'purchases', action)),
        ...(['read', 'update', 'confirm', 'cancel', 'delete'] as const).map(action => this.documentAccess.allowedCategories(identity.userId, identity.companyRole, 'sales', action)),
      ]);
      const categoriesAvailable = (categories: string[] | undefined) => categories === undefined || categories.length > 0;
      return textResult({
        company,
        tools: {
          get_product: capability(hasMasterData, can('products.read')),
          get_product_counts: capability(hasMasterData, can('products.read')),
          list_product_root_items: capability(hasMasterData, can('products.read')),
          create_product: capability(hasMasterData, can('products.create')),
          update_product: capability(hasMasterData, can('products.update')),
          delete_product: capability(hasMasterData, can('products.delete')),
          list_product_categories: capability(hasMasterData, can('product_categories.read')),
          get_product_categories: capability(hasMasterData, can('product_categories.read')),
          assign_product_category: capability(hasMasterData, can('product_categories.create')),
          remove_product_category: capability(hasMasterData, can('product_categories.delete')),
          list_product_tags: capability(hasMasterData, can('product_tags.read')),
          get_product_tags: capability(hasMasterData, can('product_tags.read')),
          assign_product_tag: capability(hasMasterData, can('product_tags.create')),
          remove_product_tag: capability(hasMasterData, can('product_tags.delete')),
          list_party_contacts: capability(hasMasterData, can('contacts.read')),
          get_party_contact: capability(hasMasterData, can('contacts.read')),
          create_party_contact: capability(hasMasterData, can('contacts.create')),
          update_party_contact: capability(hasMasterData, can('contacts.update')),
          delete_party_contact: capability(hasMasterData, can('contacts.delete')),
          search_locations: capability(hasMasterData, can('locations.read')),
          get_location: capability(hasMasterData, can('locations.read')),
          create_location: capability(hasMasterData, can('locations.create')),
          update_location: capability(hasMasterData, can('locations.update')),
          delete_location: capability(hasMasterData, can('locations.delete')),
          list_crm_task_boards: capability(hasCrm, can('tasks.read')),
          list_crm_task_columns: capability(hasCrm, can('tasks.read')),
          search_crm_task_members: capability(hasCrm, can('tasks.read')),
          search_parties: capability(hasMasterData, Boolean(partyAccess)),
          get_business_party: capability(hasMasterData, Boolean(partyAccess)),
          create_business_party: capability(hasMasterData, Boolean(partyAccess?.create)),
          update_business_party: capability(hasMasterData, Boolean(partyAccess?.update)),
          deactivate_business_party: capability(hasMasterData, Boolean(partyAccess?.delete)),
          create_sales_order: capability(hasSales, orderAllowed),
          list_sales_document_types: capability(hasSales, salesCreateCategories === undefined || salesCreateCategories.length > 0),
          create_sales_document_draft: capability(hasSales, salesCreateCategories === undefined || salesCreateCategories.length > 0),
          get_sales_document: capability(hasSales, categoriesAvailable(salesRead)),
          update_sales_document_draft: capability(hasSales, categoriesAvailable(salesUpdate)),
          confirm_sales_document: capability(hasSales, categoriesAvailable(salesConfirm)),
          cancel_sales_document: capability(hasSales, categoriesAvailable(salesCancel)),
          delete_sales_document: capability(hasSales, categoriesAvailable(salesDelete)),
          accept_sales_order: capability(hasSales, categoriesAvailable(salesUpdate) && (salesCreateCategories === undefined || salesCreateCategories.includes('ORDER'))),
          deliver_sales_order: capability(hasSales, categoriesAvailable(salesUpdate) && (salesCreateCategories === undefined || salesCreateCategories.includes('REMITO'))),
          partially_deliver_sales_order: capability(hasSales, categoriesAvailable(salesUpdate) && (salesCreateCategories === undefined || salesCreateCategories.includes('REMITO'))),
          partially_invoice_sales_order: capability(hasSales, categoriesAvailable(salesUpdate) && (salesCreateCategories === undefined || salesCreateCategories.includes('INVOICE'))),
          search_sales_documents: capability(hasSales, categoriesAvailable(salesRead)),
          list_purchase_document_types: capability(hasPurchases, purchaseCreateCategories === undefined || purchaseCreateCategories.length > 0),
          create_purchase_document_draft: capability(hasPurchases, purchaseCreateCategories === undefined || purchaseCreateCategories.length > 0),
          get_purchase_document: capability(hasPurchases, categoriesAvailable(purchaseRead)),
          update_purchase_document_draft: capability(hasPurchases, categoriesAvailable(purchaseUpdate)),
          confirm_purchase_document: capability(hasPurchases, categoriesAvailable(purchaseConfirm)),
          cancel_purchase_document: capability(hasPurchases, categoriesAvailable(purchaseCancel)),
          delete_purchase_document: capability(hasPurchases, categoriesAvailable(purchaseDelete)),
          search_purchase_documents: capability(hasPurchases, categoriesAvailable(purchaseRead)),
          create_manual_purchase_invoice_draft: capability(hasPurchases, invoiceAllowed),
          create_purchase_invoice_draft: capability(hasPurchases, invoiceAllowed && can('intake.process')),
          search_crm_tasks: capability(hasCrm, can('tasks.read')),
          list_crm_task_comments: capability(hasCrm, can('tasks.read')),
          create_crm_task: capability(hasCrm, can('tasks.create')),
          add_crm_task_comment: capability(hasCrm, can('tasks.comment')),
          update_crm_task: capability(hasCrm, can('tasks.update')),
          get_crm_task: capability(hasCrm, can('tasks.read')),
          get_crm_task_history: capability(hasCrm, can('tasks.read')),
          get_crm_task_work_logs: capability(hasCrm, can('tasks.read')),
          get_crm_task_checklists: capability(hasCrm, can('tasks.read')),
          get_crm_task_recurrence: capability(hasCrm, can('tasks.read')),
          get_crm_task_relation_candidates: capability(hasCrm, can('tasks.read')),
          get_crm_notification_settings: capability(hasCrm, can('tasks.read')),
          list_crm_boards: capability(hasCrm, can('tasks.read')),
          list_my_crm_tasks: capability(hasCrm, can('tasks.read')),
          get_crm_follow_up: capability(hasCrm, can('tasks.read')),
          get_crm_sales_pipeline: capability(hasCrm, can('tasks.read')),
          search_crm_sales_candidates: capability(hasCrm, can('tasks.read')),
          get_crm_board_time_summary: capability(hasCrm, can('tasks.read')),
          get_crm_board: capability(hasCrm, can('tasks.read')),
          list_crm_board_columns: capability(hasCrm, can('tasks.read')),
          list_crm_board_members: capability(hasCrm, can('tasks.read')),
          list_crm_task_categories: capability(hasCrm, can('tasks.read')),
          list_crm_members: capability(hasCrm, can('tasks.read')),
          list_crm_labels: capability(hasCrm, can('tasks.read')),
          list_crm_tasks_by_party: capability(hasCrm, can('tasks.read')),
          list_crm_task_recurrences: capability(hasCrm, can('tasks.read')),
          preview_crm_task_recurrence: capability(hasCrm, can('tasks.read')),
          project_crm_recurrence_occurrences: capability(hasCrm, can('tasks.read')),
          set_crm_task_completion: capability(hasCrm, can('tasks.update')),
          create_crm_checklist: capability(hasCrm, can('tasks.update')),
          add_crm_checklist_item: capability(hasCrm, can('tasks.update')),
          update_crm_checklist_item: capability(hasCrm, can('tasks.update')),
          delete_crm_checklist_item: capability(hasCrm, can('tasks.update')),
          delete_crm_checklist: capability(hasCrm, can('tasks.update')),
          convert_crm_checklist_item_to_task: capability(hasCrm, can('tasks.create') && can('tasks.update')),
          create_crm_task_relation: capability(hasCrm, can('tasks.update')),
          remove_crm_task_relation: capability(hasCrm, can('tasks.update')),
          add_crm_task_work_log: capability(hasCrm, can('tasks.update')),
          start_crm_task_timer: capability(hasCrm, can('tasks.update')),
          pause_crm_task_timer: capability(hasCrm, can('tasks.update')),
          resume_crm_task_timer: capability(hasCrm, can('tasks.update')),
          finish_crm_task_timer: capability(hasCrm, can('tasks.update')),
          list_crm_task_timers: capability(hasCrm, can('tasks.read')),
          create_crm_task_category: capability(hasCrm, can('tasks.update')),
          update_crm_task_category: capability(hasCrm, can('tasks.update')),
          create_crm_label: capability(hasCrm, can('tasks.update')),
          update_crm_label: capability(hasCrm, can('tasks.update')),
          update_crm_board_members: capability(hasCrm, can('tasks.update')),
          update_crm_sales_stage: capability(hasCrm, can('tasks.update')),
          create_crm_task_erp_link: capability(hasCrm, can('tasks.update')),
          remove_crm_task_erp_link: capability(hasCrm, can('tasks.update')),
          list_crm_task_erp_links: capability(hasCrm, can('tasks.read')),
          create_crm_board: capability(hasCrm, can('tasks.create')),
          create_crm_board_column: capability(hasCrm, can('tasks.create')),
          copy_crm_column: capability(hasCrm, can('tasks.create')),
          update_crm_board: capability(hasCrm, can('tasks.update')),
          update_crm_board_settings: capability(hasCrm, can('tasks.update')),
          move_crm_column: capability(hasCrm, can('tasks.update')),
          move_all_crm_column_tasks: capability(hasCrm, can('tasks.update')),
          set_crm_column_preferences: capability(hasCrm, can('tasks.update')),
          search_crm_task_erp_link_candidates: capability(hasCrm, can('tasks.read')),
          list_crm_tasks_for_erp_record: capability(hasCrm, can('tasks.read')),
          get_crm_task_shares: capability(hasCrm, can('tasks.read')),
          get_crm_task_share_candidates: capability(hasCrm, can('tasks.update')),
          get_crm_task_share_users: capability(hasCrm, can('tasks.update')),
          list_shared_crm_tasks: capability(hasCrm, can('tasks.read')),
          has_shared_crm_tasks: capability(hasCrm, can('tasks.read')),
          update_crm_notification_settings: capability(hasCrm, can('companies.update') && ['OWNER', 'ADMIN'].includes(identity.companyRole)),
          share_crm_task_with_company: capability(hasCrm, can('tasks.update')),
          remove_crm_task_share: capability(hasCrm, can('tasks.update')),
          delete_crm_task: capability(hasCrm, can('tasks.delete')),
          edit_crm_task_comment: capability(hasCrm, can('tasks.comment')),
          delete_crm_task_comment: capability(hasCrm, can('tasks.comment')),
          react_to_crm_task_comment: capability(hasCrm, can('tasks.comment')),
          remove_crm_task_comment_reaction: capability(hasCrm, can('tasks.comment')),
          list_bank_accounts: capability(hasTreasury, can('bank_accounts.read')),
          list_bank_concepts: capability(hasTreasury, can('bank_accounts.read')),
          list_bank_movements: capability(hasTreasury, can('bank_accounts.read')),
          create_bank_movement: capability(hasTreasury, can('bank_movements.create')),
          import_bank_movements: capability(hasTreasury, can('bank_movements.create')),
          transfer_bank_account: capability(hasTreasury, can('bank_movements.create')),
          cancel_bank_movement: capability(hasTreasury, can('bank_movements.cancel')),
          list_cash_boxes: capability(hasLogistics, can('cash_boxes.read')),
          list_cash_movements: capability(hasLogistics, can('cash_box_movements.read')),
          create_cash_movement: capability(hasLogistics, can('cash_box_movements.create_manual')),
          import_cash_movements: capability(hasLogistics, can('cash_box_movements.create_manual')),
          reverse_cash_movement: capability(hasLogistics, can('cash_box_movements.reverse')),
          list_payments: capability(hasTreasury, can('payments.read')),
          get_payment: capability(hasTreasury, can('payments.read')),
          list_document_payments: capability(hasTreasury, can('payments.read')),
          create_payment_draft: capability(hasTreasury, can('payments.create')),
          update_payment_draft: capability(hasTreasury, can('payments.update')),
          confirm_payment: capability(hasTreasury, can('payments.confirm')),
          mark_payment_as_paid: capability(hasTreasury, can('payments.mark_as_paid')),
          reject_payment: capability(hasTreasury, can('payments.reject')),
          reverse_payment: capability(hasTreasury, can('payments.reverse')),
          delete_payment_draft: capability(hasTreasury, can('payments.delete')),
          list_hr_vouchers: capability(hasHr, can('vales.read')),
          get_hr_voucher: capability(hasHr, can('vales.read')),
          get_partner_contribution_funds: capability(hasHr, can('vales.read')),
          get_hr_accounts: capability(hasHr, can('treasury.current_accounts.read')),
          get_hr_account_entries: capability(hasHr, can('treasury.current_accounts.read')),
          get_hr_account_balance: capability(hasHr, can('treasury.current_accounts.read')),
          create_hr_voucher_draft: capability(hasHr, can('vales.create')),
          confirm_hr_voucher: capability(hasHr, can('vales.update')),
          cancel_hr_voucher: capability(hasHr, can('vales.update')),
          list_current_accounts: capability(hasTreasury, can('treasury.current_accounts.read')),
          get_current_account: capability(hasTreasury, can('treasury.current_accounts.read')),
          get_current_account_entries: capability(hasTreasury, can('treasury.current_accounts.read')),
          get_current_account_statement: capability(hasTreasury, can('treasury.current_accounts.read')),
          get_current_account_balance: capability(hasTreasury, can('treasury.current_accounts.read')),
          list_active_current_accounts: capability(hasTreasury, can('treasury.current_accounts.read')),
          create_current_account_entry: capability(hasTreasury, can('treasury.current_accounts.create')),
          list_international_operations: capability(hasInternationalOperations, can('international_operations.read')),
          get_international_operation: capability(hasInternationalOperations, can('international_operations.read')),
          get_international_operation_summary: capability(hasInternationalOperations, can('international_operations.read')),
          create_international_operation: capability(hasInternationalOperations, can('international_operations.create')),
          update_international_operation: capability(hasInternationalOperations, can('international_operations.update')),
          update_international_operation_status: capability(hasInternationalOperations, can('international_operations.update')),
          delete_international_operation: capability(hasInternationalOperations, can('international_operations.delete')),
          associate_international_document: capability(hasInternationalOperations, can('international_operations.update')),
          disassociate_international_document: capability(hasInternationalOperations, can('international_operations.update')),
          associate_international_purchase_order: capability(hasInternationalOperations, can('international_operations.update')),
          associate_international_payment: capability(hasInternationalOperations, can('international_operations.update') && can('payments.read')),
          disassociate_international_payment: capability(hasInternationalOperations, can('international_operations.update') && can('payments.read')),
          associate_international_quote: capability(hasInternationalOperations, can('international_operations.update')),
          convert_international_quote: capability(hasInternationalOperations, can('international_operations.update')),
          update_international_quote_status: capability(hasInternationalOperations, can('international_operations.update')),
          disassociate_international_quote: capability(hasInternationalOperations, can('international_operations.update')),
          cancel_and_disassociate_international_quote: capability(hasInternationalOperations, can('international_operations.update')),
          disassociate_international_purchase_order: capability(hasInternationalOperations, can('international_operations.update')),
          create_international_container: capability(hasInternationalOperations, can('international_operations.update')),
          update_international_container: capability(hasInternationalOperations, can('international_operations.update')),
          sync_international_transit_stock: capability(hasInternationalOperations, can('international_operations.update')),
          deliver_international_container: capability(hasInternationalOperations, can('international_operations.update') && can('warehouses.read')),
          create_container_event: capability(hasInternationalOperations, can('international_operations.update')),
          delete_international_container: capability(hasInternationalOperations, can('international_operations.delete')),
          list_international_containers: capability(hasInternationalOperations, can('international_operations.read')),
          get_international_container: capability(hasInternationalOperations, can('international_operations.read')),
          list_container_events: capability(hasInternationalOperations, can('international_operations.read')),
          delete_container_event: capability(hasInternationalOperations, can('international_operations.update')),
          get_warehouse_stock: capability(hasInventory, can('stock.read')),
          get_product_stock: capability(hasInventory, can('stock.read')),
          list_stock_movements: capability(hasInventory, can('stock.movements')),
          create_stock_movement: capability(hasInventory, can('stock.create')),
          transfer_stock: capability(hasInventory, can('stock.transfer')),
          remove_product_stock: capability(hasInventory, can('stock.delete')),
          get_commercial_stock_availability: capability(hasInventory, ['stock.read', 'sales.read', 'sales.orders.read', 'sales.quotes.read', 'sales.invoices.read'].some(can)),
          preview_production: capability(hasManufacturing || hasInventory, can('production.read') || can('production.execute')),
          get_production_summary: capability(hasManufacturing || hasInventory, can('production.read') || can('production.execute') || can('production.history')),
          execute_production: capability(hasManufacturing || hasInventory, can('production.execute')),
          get_production_history: capability(hasManufacturing || hasInventory, can('production.history')),
          get_engineering_tree: capability(hasManufacturing, can('engineering.read')),
          get_variant_structure_status: capability(hasManufacturing, can('engineering.read')),
          calculate_engineering_cost: capability(hasManufacturing, can('engineering.create')),
          create_engineering_component: capability(hasManufacturing, can('engineering.create')),
          update_engineering_component: capability(hasManufacturing, can('engineering.update')),
          delete_engineering_component: capability(hasManufacturing, can('engineering.delete')),
          list_cost_templates: capability(hasMasterData, can('cost_templates.read')),
          get_product_cost_history: capability(hasMasterData, can('cost_templates.read')),
          get_product_cost_pareto: capability(hasMasterData, can('cost_templates.read')),
          calculate_product_cost: capability(hasMasterData, can('cost_templates.create')),
          set_product_manual_cost: capability(hasMasterData, can('products.update')),
          list_product_variants: capability(hasMasterData, can('product_variants.read')),
          get_product_variant: capability(hasMasterData, can('product_variants.read')),
          list_variants_for_product: capability(hasMasterData, can('product_variants.read')),
          create_product_variant: capability(hasMasterData, can('product_variants.create')),
          update_product_variant: capability(hasMasterData, can('product_variants.update')),
          delete_product_variant: capability(hasMasterData, can('product_variants.delete')),
          list_price_lists: capability(hasMasterData, can('product-prices.read')),
          get_price_list: capability(hasMasterData, can('product-prices.read')),
          list_product_prices: capability(hasMasterData, can('product-prices.read')),
          get_product_price: capability(hasMasterData, can('product-prices.read')),
          create_price_list: capability(hasMasterData, can('product-prices.create')),
          create_product_price: capability(hasMasterData, can('product-prices.create')),
          update_price_list: capability(hasMasterData, can('product-prices.update')),
          update_product_price: capability(hasMasterData, can('product-prices.update')),
          delete_price_list: capability(hasMasterData, can('product-prices.delete')),
          delete_product_price: capability(hasMasterData, can('product-prices.delete')),
          list_checks: capability(hasTreasury, can('checks.read')),
          get_check: capability(hasTreasury, can('checks.read')),
          list_available_checks: capability(hasTreasury, can('checks.read')),
          list_upcoming_checks: capability(hasTreasury, can('checks.read')),
          get_current_check_issuer: capability(hasTreasury, ['checks.read', 'checks.create', 'checks.update'].some(can)),
          create_check: capability(hasTreasury, can('checks.create')),
          update_check: capability(hasTreasury, can('checks.update')),
          confirm_check: capability(hasTreasury, can('checks.update')),
          release_inactive_check_payment_link: capability(hasTreasury, can('checks.update')),
          clear_check: capability(hasTreasury, can('checks.deposit')),
          deposit_check: capability(hasTreasury, can('checks.deposit')),
          revert_check_deposit: capability(hasTreasury, can('checks.deposit')),
          debit_own_check: capability(hasTreasury, can('checks.deposit')),
          bounce_check: capability(hasTreasury, can('checks.reject')),
          reject_check: capability(hasTreasury, can('checks.reject')),
          delete_check: capability(hasTreasury, can('checks.delete')),
          list_warehouses: capability(hasInventory, can('warehouses.read')),
          get_warehouse: capability(hasInventory, can('warehouses.read')),
          create_warehouse: capability(hasInventory, can('warehouses.create')),
          update_warehouse: capability(hasInventory, can('warehouses.update')),
          list_pallets: capability(hasInventory, can('pallets.read')),
          get_pallet: capability(hasInventory, can('pallets.read')),
          create_pallet: capability(hasInventory, can('pallets.create')),
          update_pallet: capability(hasInventory, can('pallets.update')),
          delete_pallet: capability(hasInventory, can('pallets.delete')),
          get_product_replenishment_policies: capability(hasInventory, can('stock.replenishment.read')),
          get_replenishment_report: capability(hasInventory, can('stock.replenishment.read')),
          create_replenishment_policy: capability(hasInventory, can('stock.replenishment.configure')),
          update_replenishment_policy: capability(hasInventory, can('stock.replenishment.configure')),
          delete_replenishment_policy: capability(hasInventory, can('stock.replenishment.configure')),
          create_picking_order: capability(hasInventory, can('picking.create')),
          execute_picking_order: capability(hasInventory, can('picking.execute')),
          transfer_pallet: capability(hasInventory, can('picking.transfer')),
          search_creditor_parties: capability(hasCreditors, can('creditors.read')),
          list_creditor_loans: capability(hasCreditors, can('creditors.read')),
          get_creditor_summary: capability(hasCreditors, can('creditors.read')),
          get_creditor_loan: capability(hasCreditors, can('creditors.read')),
          simulate_creditor_loan: capability(hasCreditors, can('creditors.read')),
          create_creditor_loan_draft: capability(hasCreditors, can('creditors.create')),
          activate_creditor_loan: capability(hasCreditors, can('creditors.confirm')),
          cancel_creditor_loan: capability(hasCreditors, can('creditors.cancel')),
          preview_creditor_interest: capability(hasCreditors, can('creditors.interest')),
          apply_creditor_interest: capability(hasCreditors, can('creditors.interest')),
          create_creditor_loan_payment: capability(hasCreditors, can('creditors.pay') && can('payments.create')),
          list_financial_investments: capability(hasFinancialInvestments, can('financial_investments.read')),
          get_financial_investment_summary: capability(hasFinancialInvestments, can('financial_investments.read')),
          get_financial_investment: capability(hasFinancialInvestments, can('financial_investments.read')),
          create_financial_investment: capability(hasFinancialInvestments, can('financial_investments.create')),
          add_investment_valuation: capability(hasFinancialInvestments, can('financial_investments.update')),
          settle_fixed_term_investment: capability(hasFinancialInvestments, can('financial_investments.settle')),
          redeem_investment_fund: capability(hasFinancialInvestments, can('financial_investments.settle')),
          cancel_financial_investment: capability(hasFinancialInvestments, can('financial_investments.settle')),
          list_document_types: capability(true, can('document_types.read')),
          get_document_type: capability(true, can('document_types.read')),
          create_document_type: capability(true, can('document_types.create')),
          update_document_type: capability(true, can('document_types.update')),
          list_document_sequences: capability(true, can('document_sequences.read')),
          get_document_sequence: capability(true, can('document_sequences.read')),
          preview_document_number: capability(true, can('document_sequences.read')),
          create_document_sequence: capability(true, can('document_sequences.create')),
          update_document_sequence: capability(true, can('document_sequences.create')),
          delete_document_sequence: capability(true, can('document_sequences.create')),
        },
      });
    });

    return server;
  }

  private async assertPurchaseInvoice(identity: McpIdentity, typeId: string, supplierId: string) {
    await this.documentAccess.assertDocumentType(identity.userId, identity.companyRole, 'purchases', typeId, 'create');
    const [type, supplier] = await Promise.all([
      this.prisma.document_types.findFirst({
        where: { id: typeId, direction: -1, category: 'INVOICE', active: true, deleted_at: null },
        select: { id: true },
      }),
      this.prisma.business_parties.findFirst({
        where: { id: supplierId, deleted_at: null, active: true, type: { in: ['SUPPLIER', 'SERVICE_PROVIDER'] } },
        select: { id: true },
      }),
    ]);
    if (!type) throw new NotFoundException('Tipo de factura de compra no disponible');
    if (!supplier) throw new NotFoundException('El tercero seleccionado no es un proveedor activo');
  }

  private async searchDocuments(
    direction: number,
    query?: string,
    limit = 20,
    allowedCategories?: string[],
  ) {
    const take = Math.min(50, Math.max(1, limit ?? 20));
    return this.prisma.documents.findMany({
      where: {
        deleted_at: null,
        document_types: {
          direction,
          ...(allowedCategories === undefined ? {} : { category: { in: allowedCategories } }),
        },
        ...(query ? {
          OR: [
            { ref: { contains: query, mode: 'insensitive' } },
            { descrip: { contains: query, mode: 'insensitive' } },
            { business_parties: { name: { contains: query, mode: 'insensitive' } } },
            { business_parties: { business_names: { contains: query, mode: 'insensitive' } } },
          ],
        } : {}),
      },
      take,
      orderBy: [{ date: 'desc' }, { created_at: 'desc' }],
      select: {
        id: true, number: true, ref: true, date: true, status: true, currency_code: true,
        subtotal: true, total_taxes: true, total: true, paid_amount: true, descrip: true,
        document_types: { select: { code: true, description: true, category: true, direction: true, hidden_amount_statuses: true } },
        business_parties: { select: { id: true, name: true, business_names: true, tax_id: true } },
      },
    });
  }

  private async listInvoiceUploads(identity: McpIdentity, query?: string, limit = 20) {
    const records = await this.prisma.intake_records.findMany({
      where: {
        deleted_at: null,
        AND: [
          { OR: [{ created_by: identity.userId }, { assigned_to: identity.userId }] },
          ...(query ? [{ OR: [
            { title: { contains: query, mode: 'insensitive' as const } },
            { notes: { contains: query, mode: 'insensitive' as const } },
          ] }] : []),
        ],
      },
      take: Math.min(30, Math.max(1, limit ?? 20)),
      orderBy: { created_at: 'desc' },
      select: { id: true, title: true, notes: true, suggested_type: true, status: true, created_at: true },
    });
    const filtered = query
      ? records.filter((record) => `${record.title ?? ''} ${record.notes ?? ''}`.toLowerCase().includes(query.toLowerCase()))
      : records;
    if (!filtered.length) return [];
    const attachments = await this.prisma.entity_photos.findMany({
      where: { entity_type: 'intake', entity_id: { in: filtered.map((record) => record.id) }, deleted_at: null },
      select: { entity_id: true, file_id: true, photo_type: true, files: { select: { file_name: true, mime_type: true, file_size: true } } },
      take: Math.min(100, filtered.length * 10),
      orderBy: { created_at: 'desc' },
    });
    return filtered.map((record) => ({
      ...record,
      files: attachments.filter((file) => file.entity_id === record.id).map((file) => ({
        file_name: file.files.file_name,
        mime_type: file.files.mime_type,
        file_size: file.files.file_size,
        file_uri: `asterisk://intakes/${record.id}/files/${file.file_id}`,
      })),
    }));
  }

  private async readIntakeFile(identity: McpIdentity, intakeId: string, fileId: string) {
    if (this.activeFileReads >= MAX_CONCURRENT_MCP_FILE_READS) {
      throw new Error('Hay varias lecturas de comprobantes en curso; intentá de nuevo en unos segundos.');
    }
    this.activeFileReads += 1;
    try {
      const [intake, attachment] = await Promise.all([
        this.prisma.intake_records.findFirst({
          where: { id: intakeId, deleted_at: null, OR: [{ created_by: identity.userId }, { assigned_to: identity.userId }] },
          select: { id: true },
        }),
        this.prisma.entity_photos.findFirst({
          where: { entity_type: 'intake', entity_id: intakeId, file_id: fileId, deleted_at: null },
          select: { file_id: true },
        }),
      ]);
      if (!intake || !attachment) throw new NotFoundException('El archivo no está disponible en una captura a la que tengas acceso');
      const stored = await this.files.getStoredFile(fileId, 'original');
      if (!stored?.filePath) throw new NotFoundException('No se encontró el archivo original');
      const metadata = await stat(stored.filePath);
      if (metadata.size > MAX_MCP_FILE_BYTES) throw new Error('El archivo supera 5 MB. Subí una versión comprimida para poder leerla desde la conexión de IA.');
      const mimeType = stored.record.mime_type || 'application/octet-stream';
      if (mimeType !== 'application/pdf' && !mimeType.startsWith('image/')) {
        throw new Error('El archivo no es un PDF ni una imagen compatible.');
      }
      return { mimeType, fileName: stored.record.file_name || 'comprobante', buffer: await readFile(stored.filePath) };
    } finally {
      this.activeFileReads -= 1;
    }
  }

  private async createPurchaseInvoiceDraft(
    identity: McpIdentity,
    input: {
      intake_id: string;
      document_type_id: string;
      supplier_id: string;
      invoice_date: string;
      invoice_number: string;
      currency_code: string;
      supplier_total?: number;
      description?: string;
      items: Array<{ product_id?: string; description?: string; quantity: number; unit_price: number; discount_percentage?: number }>;
    },
  ) {
    await this.assertPurchaseInvoice(identity, input.document_type_id, input.supplier_id);
    const [intake, attachments] = await Promise.all([
      this.prisma.intake_records.findFirst({ where: { id: input.intake_id, deleted_at: null }, select: { id: true, status: true, notes: true, created_by: true, assigned_to: true, target_type: true, target_id: true } }),
      this.prisma.entity_photos.findMany({ where: { entity_type: 'intake', entity_id: input.intake_id, deleted_at: null }, select: { file_id: true, photo_type: true } }),
    ]);
    if (!intake || (intake.created_by !== identity.userId && intake.assigned_to !== identity.userId)) {
      throw new NotFoundException('No se encontró una captura propia o asignada');
    }
    if (intake.status === 'COMPLETED' && intake.target_type === 'PURCHASE_DOCUMENT' && intake.target_id) {
      const existing = await this.prisma.documents.findFirst({ where: { id: intake.target_id, deleted_at: null }, select: { id: true, number: true, status: true, total: true, currency_code: true } });
      if (existing) return { already_created: true, document: existing };
    }
    if (!['DRAFT', 'SENT', 'IN_PROGRESS'].includes(intake.status)) throw new Error('La captura ya fue procesada o no está disponible.');
    if (!attachments.length) throw new Error('La captura no tiene ningún archivo adjunto.');

    const currencyCode = input.currency_code.trim().toUpperCase();
    const extractedLineDescriptions = input.items
      .map((item, index) => item.description?.trim() ? `${index + 1}) ${item.description.trim()} (${item.quantity} × ${item.unit_price})` : null)
      .filter((description): description is string => Boolean(description));
    const documentDescription = [
      (input.description?.trim() || `Factura de proveedor ${input.invoice_number}`).slice(0, 220),
      extractedLineDescriptions.length ? `Detalle OCR: ${extractedLineDescriptions.join('; ')}` : '',
    ].filter(Boolean).join(' · ').slice(0, 500);
    const fullExtractedDetails = input.items.map((item, index) => [
      `${index + 1}. ${item.description?.trim() || 'Renglón sin descripción legible'}`,
      `Cantidad: ${item.quantity}`,
      `Precio unitario: ${item.unit_price} ${currencyCode}`,
      item.discount_percentage ? `Descuento: ${item.discount_percentage}%` : '',
    ].filter(Boolean).join(' | ')).join('\n');
    const dto = {
      document_type_id: input.document_type_id,
      party_id: input.supplier_id,
      date: input.invoice_date,
      currency_code: currencyCode,
      ref: input.invoice_number,
      descrip: documentDescription,
      supplier_total: input.supplier_total,
      items: input.items.map((item) => ({
        product_id: item.product_id,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_percentage: item.discount_percentage ?? 0,
      })),
    };

    const document = await this.prisma.$transaction(async (tx) => {
      const created = await this.purchases.create(dto, identity.userId, tx);
      await tx.entity_photos.createMany({
        data: attachments.map((attachment) => ({
          entity_type: 'document', entity_id: created.id, file_id: attachment.file_id,
          photo_type: attachment.photo_type, created_by: identity.userId,
        })),
      });
      const completed = await tx.intake_records.updateMany({
        where: { id: intake.id, status: { in: ['DRAFT', 'SENT', 'IN_PROGRESS'] }, deleted_at: null },
        data: {
          status: 'COMPLETED', target_type: 'PURCHASE_DOCUMENT', target_id: created.id,
          notes: [intake.notes?.trim(), `Detalle leído por IA para revisar:\n${fullExtractedDetails}`].filter(Boolean).join('\n\n'),
          completed_at: new Date(), completed_by: identity.userId, updated_by: identity.userId,
        },
      });
      if (completed.count !== 1) throw new Error('La captura cambió de estado; no se guardó la factura. Volvé a cargarla e intentá de nuevo.');
      return created;
    });
    return {
      already_created: false,
      document: { id: document.id, number: document.number, status: document.status, total: document.total, currency_code: document.currency_code },
      message: 'Borrador creado con los archivos originales asociados. El detalle completo leído por IA quedó en las notas de la captura; el documento conserva las líneas vinculadas a productos. Revisá proveedor, fecha, líneas, impuestos y original antes de confirmarlo.',
    };
  }
}
