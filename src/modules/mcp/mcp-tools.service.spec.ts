import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpToolsService } from './mcp-tools.service';
import type { McpIdentity } from './mcp-oauth.provider';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('@/access-control/authorization/permission-context.builder', () => ({ PermissionContextBuilder: class {} }));
jest.mock('@/access-control/services/document-access.service', () => ({ DocumentAccessService: class {} }));
jest.mock('@/modules/erp/documents-sales/documents_sales.services', () => ({ DocumentsSalesService: class {} }));
jest.mock('@/modules/erp/documents-purchases/documents_purchases.service', () => ({ DocumentsPurchasesService: class {} }));
jest.mock('@/modules/erp/tasks/tasks.service', () => ({ TasksService: class {} }));
jest.mock('@/modules/logistica/media/files/files.service', () => ({ FilesService: class {} }));
jest.mock('@/modules/core/platform-modules/platform-modules.service', () => ({ PlatformModulesService: class {} }));

const id = 'e46a1978-04f2-4abd-bf80-c42e4af5d596';
const baseIdentity: McpIdentity = {
  userId: id, companyId: id, companyRole: 'MEMBER', grantId: id, clientId: id, tenantDb: 'test',
  scopes: ['erp:read', 'purchases:drafts.write'],
};

describe('MCP tool permissions', () => {
  const purchaseCreate = jest.fn().mockResolvedValue({ id, status: 0, total: 4000 });
  const salesCreate = jest.fn().mockResolvedValue({ id, status: 0, total: 4000 });
  const taskCreate = jest.fn().mockResolvedValue({ id });
  const subtaskCreate = jest.fn().mockResolvedValue({ id });
  const taskCommentCreate = jest.fn().mockResolvedValue({ id, content: 'Comentario desde MCP' });
  const businessPartyCreate = jest.fn().mockResolvedValue({ id, type: 'CUSTOMER', name: 'Cliente MCP' });
  const businessPartySearch = jest.fn().mockResolvedValue([{ id, type: 'CUSTOMER', name: 'Cliente existente' }]);

  beforeEach(() => jest.clearAllMocks());

  async function withClient(
    scopes: string[],
    permissions: string[],
    run: (client: Client, names: string[]) => Promise<void>,
  ) {
    const findFirst = jest.fn().mockResolvedValue({ id });
    const prisma = {
      document_types: { findFirst },
      business_parties: { findFirst },
      tasks: { findFirst: jest.fn().mockResolvedValue({ board_id: id, column_id: id, party_id: null }) },
      products: { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([{ id }]) },
      companies: { findFirst: jest.fn().mockResolvedValue({ name: 'Empresa de prueba' }) },
    };
    const subject = new McpToolsService(
      { getClientForCurrentContext: () => prisma, getDefaultClient: () => prisma } as any,
      { build: async () => ({ can: (permission: string) => permissions.includes(permission) }) } as any,
      {
        allowedCategories: async (_user, _role, area, action) =>
          action === 'create' && permissions.includes(`${area}.create`)
            ? [area === 'sales' ? 'ORDER' : 'INVOICE']
            : [],
        assertDocumentType: jest.fn(),
        getBusinessPartyAccess: async () => ({
          read: 'all',
          create: permissions.includes('business_parties.create') ? 'all' : null,
          update: permissions.includes('business_parties.update') ? 'all' : null,
          delete: permissions.includes('business_parties.delete') ? 'all' : null,
          canImport: permissions.includes('business_parties.import'),
        }),
      } as any,
      { create: purchaseCreate } as any,
      { create: salesCreate, applyOrderAmountVisibility: (document: unknown) => document } as any,
      { createTask: taskCreate, createSubtask: subtaskCreate, createComment: taskCommentCreate, getComments: jest.fn().mockResolvedValue([{ id, content: 'Comentario existente' }]) } as any,
      {} as any,
      { hasModuleOrLegacyAccess: async () => true } as any,
      { search: businessPartySearch, findOne: jest.fn().mockResolvedValue({ id }), create: businessPartyCreate, update: jest.fn().mockResolvedValue({ id }), remove: jest.fn().mockResolvedValue({ id }) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const server = await subject.createServer({ ...baseIdentity, scopes }, new URL('https://api.example.com/api/mcp'));
    const client = new Client({ name: 'mcp-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      await run(client, tools.map(tool => tool.name));
    } finally {
      await client.close();
      await server.close();
    }
  }

  it('uses current Asterisk Suite permissions without separate OAuth action scopes', async () => {
    await withClient([], ['sales.create', 'purchases.create', 'intake.process', 'tasks.create', 'tasks.comment'], async (client, names) => {
      expect(names).toContain('create_purchase_invoice_draft');
      expect(names).toContain('create_sales_order');
      expect(names).toContain('create_crm_task');
      expect(names).toContain('list_crm_task_comments');
      expect(names).toContain('add_crm_task_comment');
      const result = await client.callTool({ name: 'get_connection_capabilities', arguments: {} });
      expect(result).toMatchObject({ content: [{ type: 'text', text: expect.stringContaining('"user_allowed": true') }] });
      const sale = await client.callTool({
        name: 'create_sales_order',
        arguments: {
          document_type_id: id, customer_id: id, date: '2026-12-17',
          items: [{ product_id: id, quantity: 20, unit_price: 200 }],
        },
      });
      expect(sale.isError).not.toBe(true);
      const task = await client.callTool({
        name: 'create_crm_task',
        arguments: { title: 'Hacer seguimiento', board_id: id, column_id: id },
      });
      expect(task.isError).not.toBe(true);
      const comment = await client.callTool({
        name: 'add_crm_task_comment',
        arguments: { task_id: id, content: 'Comentario desde MCP' },
      });
      expect(comment.isError).not.toBe(true);
      expect(taskCommentCreate).toHaveBeenCalledWith(id, { content: 'Comentario desde MCP' }, { id });
      const comments = await client.callTool({
        name: 'list_crm_task_comments',
        arguments: { task_id: id },
      });
      expect(comments.isError).not.toBe(true);
      expect(salesCreate).toHaveBeenCalled();
      expect(taskCreate).toHaveBeenCalled();
    });
  });

  it('requires ERP permissions even for OAuth grants with write scopes', async () => {
    await withClient([...baseIdentity.scopes, 'sales:drafts.write', 'crm:tasks.write'], [], async (_, names) => {
      expect(names).not.toContain('create_sales_order');
      expect(names).not.toContain('create_manual_purchase_invoice_draft');
      expect(names).not.toContain('create_crm_task');
      expect(names).not.toContain('add_crm_task_comment');
      expect(names).not.toContain('list_crm_task_comments');
    });
  });

  it('searches and creates business parties with the same scoped access as the app', async () => {
    await withClient([], ['business_parties.read', 'business_parties.create', 'business_parties.update', 'business_parties.delete'], async (client, names) => {
      expect(names).toContain('search_parties');
      expect(names).toContain('get_business_party');
      expect(names).toContain('create_business_party');
      expect(names).toContain('update_business_party');
      expect(names).toContain('deactivate_business_party');
      const search = await client.callTool({ name: 'search_parties', arguments: { query: 'Cliente', type: 'CUSTOMER' } });
      expect(search.isError).not.toBe(true);
      expect(businessPartySearch).toHaveBeenCalledWith('Cliente', ['CUSTOMER'], 50, 'all');
      const created = await client.callTool({ name: 'create_business_party', arguments: { type: 'CUSTOMER', name: 'Cliente MCP' } });
      expect(created.isError).not.toBe(true);
      expect(businessPartyCreate).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'CUSTOMER', name: 'Cliente MCP', active: true }), 'all', 'all',
      );
    });
  });

  it('creates sales and manual purchase drafts and creates CRM tasks as the connected user', async () => {
    const scopes: string[] = [];
    await withClient(scopes, ['sales.create', 'purchases.create', 'tasks.create'], async (client, names) => {
      expect(names).toContain('list_purchase_invoice_types');
      expect(names).not.toContain('create_purchase_invoice_draft');
      const items = [{ product_id: id, quantity: 20, unit_price: 200 }];
      const sale = await client.callTool({
        name: 'create_sales_order',
        arguments: { document_type_id: id, customer_id: id, date: '2026-12-17', items },
      });
      const purchase = await client.callTool({
        name: 'create_manual_purchase_invoice_draft',
        arguments: { document_type_id: id, supplier_id: id, invoice_date: '2026-12-17', invoice_number: '0001-00000001', items },
      });
      const task = await client.callTool({
        name: 'create_crm_task',
        arguments: { title: 'Hacer seguimiento', board_id: id, column_id: id },
      });
      expect(sale.isError).not.toBe(true);
      expect(purchase.isError).not.toBe(true);
      expect(task.isError).not.toBe(true);
      expect(salesCreate).toHaveBeenCalledWith(expect.objectContaining({ party_id: id, items: expect.any(Array) }), id);
      expect(purchaseCreate).toHaveBeenCalledWith(expect.objectContaining({ party_id: id, ref: '0001-00000001' }), id);
      expect(taskCreate).toHaveBeenCalledWith(id, expect.objectContaining({ title: 'Hacer seguimiento' }), { id });
      const subtask = await client.callTool({
        name: 'create_crm_task',
        arguments: { title: 'Calcular costos', parent_task_id: id, category_id: id, estimated_minutes: 45, priority: 'LOW' },
      });
      expect(subtask.isError).not.toBe(true);
      expect(subtaskCreate).toHaveBeenCalledWith(id, expect.objectContaining({
        title: 'Calcular costos', category_id: id, remaining_minutes: 45, priority: 'LOW',
      }), { id });
    });
  });
});
