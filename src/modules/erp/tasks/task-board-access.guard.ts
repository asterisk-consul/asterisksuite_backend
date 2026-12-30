import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { TasksService } from './tasks.service';

@Injectable()
export class TaskBoardAccessGuard implements CanActivate {
  constructor(private readonly tasks: TasksService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const params = request.params as Record<string, string | undefined>;
    // Las rutas de compartidas ya autorizan el acceso con el token externo.
    if (request.path?.includes('/shared')) return true;
    await this.tasks.assertRequestBoardAccess(params, request.user?.id, request.companyUserRole);
    return true;
  }
}
