import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';

@Injectable()
export class FinancialInvestmentsModuleGuard implements CanActivate {
  constructor(private readonly modules: PlatformModulesService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const companyId = getCurrentCompanyId();
    const method = context.switchToHttp().getRequest<{ method?: string }>().method?.toUpperCase() ?? 'GET';
    if (!companyId) throw new ForbiddenException('No hay una empresa activa');

    const module = await this.modules.getModule(companyId, 'FINANCIAL_INVESTMENTS');
    if (!module?.enabled) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'MODULE_NOT_AVAILABLE',
        module: 'FINANCIAL_INVESTMENTS',
        message: 'El módulo de Inversiones no está habilitado para esta empresa',
        reason: module?.reason ?? 'Registrá el módulo y habilitalo desde Configuración de planes',
      });
    }

    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    if (module.readOnly && isWrite) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'MODULE_READ_ONLY',
        module: 'FINANCIAL_INVESTMENTS',
        message: 'Inversiones está disponible únicamente para consulta',
        reason: module.reason,
      });
    }

    return true;
  }
}
