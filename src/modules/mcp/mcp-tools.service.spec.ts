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
      } as any,
      { create: purchaseCreate } as any,
      { create: salesCreate, applyOrderAmountVisibility: (document: unknown) => document } as any,
      { createTask: taskCreate, createSubtask: subtaskCreate } as any,
      {} as any,
      { hasModuleOrLegacyAccess: async () => true } as any,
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

  it('advertises permitted tools with older grants and requests consent before writing', async () => {
    await withClient(baseIdentity.scopes, ['sales.create', 'purchases.create', 'intake.process', 'tasks.create'], async (client, names) => {
      expect(names).toContain('create_purchase_invoice_draft');
      expect(names).toContain('create_sales_order');
      expect(names).toContain('create_crm_task');
      const result = await client.callTool({ name: 'get_connection_capabilities', arguments: {} });
      expect(result).toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining('"oauth_granted": false') }],
      });
      const sale = await client.callTool({
        name: 'create_sales_order',
        arguments: {
          document_type_id: id, customer_id: id, date: '2026-12-17',
          items: [{ product_id: id, quantity: 20, unit_price: 200 }],
        },
      });
      expect(sale).toMatchObject({
        isError: true,
        _meta: { 'mcp/www_authenticate': [
          expect.stringContaining('scope="erp:read purchases:drafts.write sales:drafts.write"'),
        ] },
      });
      const task = await client.callTool({
        name: 'create_crm_task',
        arguments: { title: 'Hacer seguimiento', board_id: id, column_id: id },
      });
      expect(task).toMatchObject({
        isError: true,
        _meta: { 'mcp/www_authenticate': [expect.stringContaining('crm:tasks.write')] },
      });
      expect(salesCreate).not.toHaveBeenCalled();
      expect(taskCreate).not.toHaveBeenCalled();
    });
  });

  it('requires ERP permissions even for OAuth grants with write scopes', async () => {
    await withClient([...baseIdentity.scopes, 'sales:drafts.write', 'crm:tasks.write'], [], async (_, names) => {
      expect(names).not.toContain('create_sales_order');
      expect(names).not.toContain('create_manual_purchase_invoice_draft');
      expect(names).not.toContain('create_crm_task');
    });
  });

  it('creates sales and manual purchase drafts and creates CRM tasks as the connected user', async () => {
    const scopes = [...baseIdentity.scopes, 'sales:drafts.write', 'crm:tasks.write'];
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
