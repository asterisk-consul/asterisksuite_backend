import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { PrismaService } from '@/prisma/prisma.service';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';

/** También protege el préstamo cuando se opera el pago desde Tesorería. */
@Injectable()
export class CreditorAccessGuard implements CanActivate {
  constructor(private db: PrismaService, private modules: PlatformModulesService, private permissions: PermissionContextBuilder) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    // originalUrl incluye la query string; quitársela evita que /erp/payments?party_id=...
    // se clasifique erróneamente como una operación del módulo Acreedores.
    const requestPath = (req.originalUrl ?? req.url ?? req.path ?? '').split('?')[0];
    const paymentRoute = /\/erp\/payments(?:\/|$)/.test(requestPath);
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    let fund: any = null;
    if (paymentRoute) {
      if (!req.params.id) return true;
      if (!isUUID(req.params.id)) throw new BadRequestException('El identificador del pago no es válido');
      const link = await this.db.getClientForCurrentContext().creditor_loan_payments.findUnique({ where: { payment_id: req.params.id } });
      if (!link) return true;
      fund = await this.db.getClientForCurrentContext().payments.findUnique({ where: { id: req.params.id }, select: { bank_account_id: true, cash_box_id: true } });
      // Un ingreso con devoluciones vigentes no puede deshacerse primero.
      if (link.purpose === 'DISBURSEMENT' && /\/(reverse|reject|reopen-as-draft)$/.test(req.path)) {
        const repayments = await this.db.getClientForCurrentContext().creditor_loan_payments.count({ where: { loan_id: link.loan_id, purpose: 'REPAYMENT', payment: { deleted_at: null, status: { in: ['CONFIRMED', 'PAID'] } } } });
        if (repayments) throw new ForbiddenException('Primero anulá las devoluciones del préstamo antes de revertir su ingreso');
      }
    }
    const companyId = getCurrentCompanyId();
    if (!companyId) throw new ForbiddenException('Seleccioná una empresa');
    const module = await this.modules.getModule(companyId, 'CREDITORS');
    if (!module?.enabled || (isWrite && module.readOnly)) throw new ForbiddenException('Acreedores no está habilitado para esta operación en la empresa');
    if (!paymentRoute && /\/payments$/.test(req.path)) fund = req.body;
    if (isWrite && fund) {
      const prisma = this.db.getClientForCurrentContext();
      if (fund.bank_account_id && !['OWNER', 'ADMIN'].includes(req.companyUserRole)) {
        const role = await prisma.bank_account_user_roles.findUnique({ where: { bank_account_id_user_id: { bank_account_id: fund.bank_account_id, user_id: req.user.id } } });
        if (!role || role.deleted_at || !['RESPONSIBLE', 'OPERATOR'].includes(role.role)) throw new ForbiddenException('No tenés permiso para operar esta cuenta bancaria');
      }
      if (fund.cash_box_id && req.companyUserRole !== 'OWNER') {
        const role = await prisma.cash_box_user_roles.findUnique({ where: { cash_box_id_user_id: { cash_box_id: fund.cash_box_id, user_id: req.user.id } } });
        if (!role || !['RESPONSIBLE', 'OPERATOR'].includes(role.role)) throw new ForbiddenException('No tenés permiso para operar esta caja');
      }
    }
    if (paymentRoute && req.companyUserRole !== 'OWNER') {
      const permissions = await this.permissions.build(req.user.id);
      if (!permissions.can(isWrite ? 'creditors.pay' : 'creditors.read')) throw new ForbiddenException('No tenés permiso para operar este préstamo');
    }
    return true;
  }
}
