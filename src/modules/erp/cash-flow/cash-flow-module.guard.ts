import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';

@Injectable()
export class CashFlowModuleGuard implements CanActivate {
  constructor(private readonly modules: PlatformModulesService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const companyId = getCurrentCompanyId();
    if (!companyId) throw new ForbiddenException('No hay una empresa activa');
    const module = await this.modules.getModule(companyId, 'CASH_FLOW');
    if (!module?.enabled) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'MODULE_NOT_AVAILABLE',
        module: 'CASH_FLOW',
        message: 'El módulo de Flujo de caja no está habilitado para esta empresa',
        reason: module?.reason ?? 'Habilitalo desde Configuración de planes',
      });
    }
    return true;
  }
}
