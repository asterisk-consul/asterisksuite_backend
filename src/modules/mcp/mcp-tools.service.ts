import { Injectable, NotFoundException } from '@nestjs/common';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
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
import type { McpIdentity, McpScope } from './mcp-oauth.provider';

const MAX_MCP_FILE_BYTES = 5 * 1024 * 1024;
const MAX_CONCURRENT_MCP_FILE_READS = 3;
const oauth = (scope: McpScope) => ({ securitySchemes: [{ type: 'oauth2', scopes: [scope] }] });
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
  ) {}

  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  async createServer(identity: McpIdentity, resourceUrl: URL) {
    const server = new McpServer(
      {
        name: 'asterisk-suite',
        title: 'Asterisk Suite',
        version: process.env.MCP_SERVER_VERSION || '0.200.0-alpha',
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
    const canViewOrderAmounts = identity.companyRole === 'ADMIN' || can('sales.orders.view_amounts');
    const textResult = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });
    const requestScope = (scope: McpScope) => {
      const metadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
      const scopes = [...new Set([...identity.scopes, scope])].join(' ');
      return {
        isError: true,
        content: [{ type: 'text' as const, text: 'Autorizá esta acción en Asterisk Suite y volvé a intentarlo.' }],
        _meta: {
          'mcp/www_authenticate': [
            `Bearer resource_metadata="${metadataUrl}", scope="${scopes}", error="insufficient_scope", error_description="Authorize this action in Asterisk Suite"`,
          ],
        },
      };
    };
    const [hasMasterData, hasInventory, hasPurchases, hasSales, hasCrm] = await Promise.all([
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'MASTER_DATA'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'INVENTORY'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'PURCHASES'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'SALES'),
      this.platformModules.hasModuleOrLegacyAccess(identity.companyId, 'CRM'),
    ]);

    if (identity.scopes.includes('erp:read')) server.registerTool('get_company', {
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
        securitySchemes: [{ type: 'oauth2', scopes: [] }],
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

    if (identity.scopes.includes('erp:read') && hasMasterData && can('products.read')) {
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

    if (identity.scopes.includes('erp:read') && hasInventory && can('stock.read')) {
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

    if (identity.scopes.includes('erp:read') && hasMasterData && can('business_parties.read')) {
      server.registerTool('search_parties', {
        title: 'Buscar clientes y proveedores',
        description: 'Busca terceros activos por nombre, razón social o CUIT. Devuelve hasta 50 coincidencias.',
        inputSchema: { query: z.string().trim().min(1).max(120).describe('Nombre, razón social o CUIT') },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ query }) => {
        const parties = await this.prisma.business_parties.findMany({
          where: {
            deleted_at: null,
            active: true,
            OR: [
              { name: { contains: query, mode: 'insensitive' } },
              { business_names: { contains: query, mode: 'insensitive' } },
              { tax_id: { contains: query, mode: 'insensitive' } },
            ],
          },
          take: 50,
          orderBy: { name: 'asc' },
          select: { id: true, type: true, name: true, business_names: true, document_type: true, tax_id: true, vat_condition: true },
        });
        return textResult(parties);
      });
    }

    const purchaseReadCategories = hasPurchases
      ? await this.documentAccess.allowedCategories(identity.userId, identity.companyRole, 'purchases', 'read')
      : [];
    if (identity.scopes.includes('erp:read') && hasPurchases && (purchaseReadCategories === undefined || purchaseReadCategories.length > 0)) {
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
    if (identity.scopes.includes('erp:read') && hasSales && (salesReadCategories === undefined || salesReadCategories.length > 0)) {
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

    if (identity.scopes.includes('intake:files.read') && hasPurchases && can('intake.read') && can('media.read')) {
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
        if (!identity.scopes.includes('purchases:drafts.write')) return requestScope('purchases:drafts.write');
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
        if (!identity.scopes.includes('purchases:drafts.write')) return requestScope('purchases:drafts.write');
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
      }, async (input) => identity.scopes.includes('purchases:drafts.write')
        ? textResult(await this.createPurchaseInvoiceDraft(identity, input))
        : requestScope('purchases:drafts.write'));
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
        if (!identity.scopes.includes('sales:drafts.write')) return requestScope('sales:drafts.write');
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
        if (!identity.scopes.includes('sales:drafts.write')) return requestScope('sales:drafts.write');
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

    const canReadTasks = hasCrm && identity.scopes.includes('erp:read') && can('tasks.read');
    if (canReadTasks) {
      server.registerTool('list_crm_task_boards', {
        title: 'Ver tableros de tareas del CRM',
        description: 'Lista los tableros activos. Usá el ID del tablero para buscar tareas o elegir una columna.',
        inputSchema: { offset: z.number().int().min(0).max(10000).default(0) },
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async ({ offset }) => textResult(await this.tasks.getBoards(offset, 30)));

      server.registerTool('list_crm_task_columns', {
        title: 'Ver columnas de un tablero del CRM',
        description: 'Lista las columnas de un tablero para crear o mover una tarea.',
        inputSchema: { board_id: z.string().uuid() },
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async ({ board_id }) => textResult(await this.tasks.getBoardColumns(board_id)));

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
      column_id: z.string().uuid(),
      category_id: z.string().uuid().nullable().optional(),
      estimated_minutes: z.number().int().min(0).max(525600).nullable().optional()
        .describe('Tiempo restante estimado en minutos, guardado como remaining_minutes. No registra horas trabajadas.'),
    };
    const actor = { id: identity.userId };
    if (canReadTasks) {
      server.registerTool('list_crm_task_categories', {
        title: 'Ver categorías de tareas del CRM',
        description: 'Lista categorías activas para asignarlas a una tarea.',
        inputSchema: {},
        annotations: readOnly,
        _meta: oauth('erp:read'),
      }, async () => textResult(await this.prisma.task_categories.findMany({
        where: { active: true }, select: { id: true, name: true }, orderBy: { name: 'asc' }, take: 200,
      })));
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
        if (!identity.scopes.includes('crm:tasks.write')) return requestScope('crm:tasks.write');
        if (parent_task_id) {
          const parent = await this.prisma.tasks.findFirst({
            where: { id: parent_task_id, deleted_at: null },
            select: { board_id: true, column_id: true, party_id: true },
          });
          if (!parent) throw new NotFoundException('Tarea principal no encontrada');
          if ((board_id && board_id !== parent.board_id) || (task.column_id && task.column_id !== parent.column_id)
            || (task.party_id && task.party_id !== parent.party_id) || task.assigned_to) {
            throw new Error('Las subtareas heredan tablero, columna y cliente. Asigná un responsable después de crearla.');
          }
          return textResult(await this.tasks.createSubtask(parent_task_id, {
            title: task.title, description: task.description, category_id: task.category_id,
            priority: task.priority, due_at: task.due_at ?? undefined, remaining_minutes: estimated_minutes ?? undefined,
          }, actor));
        }
        if (!board_id || !task.column_id) throw new Error('Indicá tablero y columna para crear una tarea principal');
        return textResult(await this.tasks.createTask(board_id, {
          ...task, column_id: task.column_id, remaining_minutes: estimated_minutes,
        }, actor));
      });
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
      }, async ({ task_id, ...changes }) => identity.scopes.includes('crm:tasks.write')
        ? textResult(await this.tasks.updateTask(task_id, changes, actor))
        : requestScope('crm:tasks.write'));
    }

    server.registerTool('get_connection_capabilities', {
      title: 'Revisar permisos de la conexión',
      description: 'Identifica qué operaciones principales están habilitadas y si falta el módulo, el alcance OAuth o el permiso del usuario.',
      inputSchema: {},
      annotations: readOnly,
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: [] }] },
    }, async () => {
      const capability = (moduleEnabled: boolean, scope: McpScope, userAllowed: boolean) => ({
        available: moduleEnabled && identity.scopes.includes(scope) && userAllowed,
        module_enabled: moduleEnabled,
        oauth_scope: scope,
        oauth_granted: identity.scopes.includes(scope),
        user_allowed: moduleEnabled ? userAllowed : null,
        ...(moduleEnabled && userAllowed && !identity.scopes.includes(scope)
          ? { authorization_required: true }
          : {}),
      });
      const company = await this.db.getDefaultClient().companies.findFirst({
        where: { id: identity.companyId, deleted_at: null },
        select: { name: true, subdomain: true },
      });
      const orderAllowed = salesCreateCategories === undefined || salesCreateCategories.includes('ORDER');
      const invoiceAllowed = purchaseCreateCategories === undefined || purchaseCreateCategories.includes('INVOICE');
      return textResult({
        company,
        tools: {
          create_sales_order: capability(hasSales, 'sales:drafts.write', orderAllowed),
          create_manual_purchase_invoice_draft: capability(hasPurchases, 'purchases:drafts.write', invoiceAllowed),
          create_purchase_invoice_draft: capability(hasPurchases, 'purchases:drafts.write', invoiceAllowed && can('intake.process')),
          search_crm_tasks: capability(hasCrm, 'erp:read', can('tasks.read')),
          create_crm_task: capability(hasCrm, 'crm:tasks.write', can('tasks.create')),
          update_crm_task: capability(hasCrm, 'crm:tasks.write', can('tasks.update')),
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
