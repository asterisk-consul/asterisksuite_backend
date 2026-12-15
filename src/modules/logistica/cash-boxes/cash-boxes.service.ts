import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CreateCashBoxDto } from './dto/create-cash-box.dto';
import { UpdateCashBoxDto } from './dto/update-cash-box.dto';
import { OpenSessionDto } from './dto/open-session.dto';
import { CloseSessionDto } from './dto/close-session.dto';
import { ForceCloseSessionDto } from './dto/force-close-session.dto';
import { DeleteCashBoxDto } from './dto/delete-cash-box.dto';
import { getCashBoxOpeningSeed } from './cash-box-opening-seed';

@Injectable()
export class CashBoxesService {
  constructor(private db: PrismaService) {}
  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  async getMovementDetails(cashBoxId: string, movementId: string) {
    const movement = await this.prisma.cash_box_movements.findFirst({
      where: { id: movementId, cash_box_id: cashBoxId, deleted_at: null },
      include: {
        employee: { select: { id: true, first_name: true, last_name: true } },
        session: { select: { id: true, opened_at: true, closed_at: true, status: true } },
        payment: {
          select: {
            id: true,
            number: true,
            type: true,
            payment_method: true,
            amount: true,
            currency_code: true,
            exchange_rate: true,
            status: true,
            date: true,
            payment_date: true,
            description: true,
            reference: true,
            party: { select: { id: true, name: true, tax_id: true } },
            documents: {
              where: { deleted_at: null },
              select: {
                id: true,
                amount_applied: true,
                document: {
                  select: {
                    id: true,
                    number: true,
                    date: true,
                    total: true,
                    currency_code: true,
                    document_types: { select: { code: true, description: true } },
                  },
                },
              },
            },
            checks: {
              where: { deleted_at: null },
              select: {
                id: true,
                check_number: true,
                bank_name: true,
                issuer_name: true,
                issuer_id: true,
                amount: true,
                available_amount: true,
                currency_code: true,
                issue_date: true,
                due_date: true,
                status: true,
                is_own: true,
                deposit_date: true,
                clearing_date: true,
              },
            },
            payment_allocations: {
              select: {
                amount_applied: true,
                check: {
                  select: {
                    id: true,
                    check_number: true,
                    bank_name: true,
                    issuer_name: true,
                    issuer_id: true,
                    amount: true,
                    available_amount: true,
                    currency_code: true,
                    issue_date: true,
                    due_date: true,
                    status: true,
                    is_own: true,
                    deposit_date: true,
                    clearing_date: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!movement) throw new NotFoundException('Movimiento de caja no encontrado');

    const linkedCheck = ['check', 'check_cash_collection', 'check_cash_payment'].includes(movement.reference_type ?? '')
      && movement.reference_id
      ? await this.prisma.checks.findFirst({
          where: { id: movement.reference_id, deleted_at: null },
          select: {
            id: true,
            check_number: true,
            bank_name: true,
            issuer_name: true,
            issuer_id: true,
            amount: true,
            available_amount: true,
            currency_code: true,
            issue_date: true,
            due_date: true,
            status: true,
            is_own: true,
            deposit_date: true,
            clearing_date: true,
          },
        })
      : null;

    return { ...movement, linked_check: linkedCheck };
  }

  // ═══════════════════════════════════════════
  // CRUD CAJAS
  // ═══════════════════════════════════════════

  async create(dto: CreateCashBoxDto, userId: string) {
    // Si is_main=true, desmarcar las demás
    if (dto.is_main) {
      await this.prisma.cash_boxes.updateMany({
        where: { is_main: true, deleted_at: null },
        data: { is_main: false },
      });
    }

    return this.prisma.$transaction(async (tx) => {
      const openingBalance = Number(dto.opening_balance ?? 0);
      const box = await tx.cash_boxes.create({
        data: {
          name: dto.name,
          type: dto.type as any ?? 'FIXED',
          currency_code: dto.currency_code,
          status: 'CLOSED',
          responsible_id: dto.responsible_id,
          opening_balance: openingBalance,
          max_limit: dto.max_limit,
          active: dto.active ?? true,
          is_main: dto.is_main ?? false,
          created_by: userId,
        },
      });

      if (openingBalance > 0) {
        await tx.cash_box_balances.create({
          data: { cash_box_id: box.id, currency_code: dto.currency_code, balance: openingBalance, created_by: userId },
        });
        await tx.cash_box_movements.create({
          data: {
            cash_box_id: box.id,
            type: 'OPENING_BALANCE',
            amount: openingBalance,
            currency_code: dto.currency_code,
            balance_before: 0,
            balance_after: openingBalance,
            description: 'Saldo inicial de la caja',
            reference_type: 'cash_box_initial_balance',
            reference_id: box.id,
            date: new Date(),
            created_by: userId,
          },
        });
      }

      return box;
    });
  }

  async findAll(userId?: string) {
    const where: Record<string, any> = { deleted_at: null };

    // Si userId viene, filtrar solo cajas donde el usuario tiene rol
    if (userId) {
      const userRoleIds = await this.prisma.cash_box_user_roles.findMany({
        where: { user_id: userId },
        select: { cash_box_id: true },
      });
      const allowedBoxIds = userRoleIds.map(r => r.cash_box_id);
      where.id = { in: allowedBoxIds };
    }

    return this.prisma.cash_boxes.findMany({
      where,
      orderBy: { name: 'asc' },
      include: {
        responsible: { select: { id: true, first_name: true, last_name: true } },
        balances: true,
        user_roles: true,
      },
    });
  }

  async findOne(id: string) {
    const box = await this.prisma.cash_boxes.findFirst({
      where: { id, deleted_at: null },
      include: {
        responsible: { select: { id: true, first_name: true, last_name: true } },
        balances: true,
        user_roles: true,
        current_session: true,
        _count: { select: { movements: true, sessions: true } },
      },
    });
    if (!box) throw new NotFoundException('Caja no encontrada');
    const hasBalance = box.balances.some(balance => !balance.deleted_at && Number(balance.balance) !== 0);
    return {
      ...box,
      can_set_initial_balance:
        box._count.movements === 0 &&
        box._count.sessions === 0 &&
        !box.current_session_id &&
        Number(box.opening_balance) === 0 &&
        !hasBalance,
    };
  }

  async update(id: string, dto: UpdateCashBoxDto, userId: string) {
    const box = await this.findOne(id);

    if (dto.opening_balance != null && Number(dto.opening_balance) !== Number(box.opening_balance)) {
      throw new BadRequestException('El saldo inicial se registra con la acción "Establecer saldo inicial" y sólo antes del primer movimiento');
    }

    if (dto.is_main) {
      await this.prisma.cash_boxes.updateMany({
        where: { is_main: true, deleted_at: null, NOT: { id } },
        data: { is_main: false },
      });
    }

    const { opening_balance: _openingBalance, currency_code: _currencyCode, ...editableData } = dto;
    return this.prisma.cash_boxes.update({
      where: { id },
      data: {
        ...editableData,
        type: dto.type as any,
        updated_at: new Date(),
        updated_by: userId,
      },
    });
  }

  async setInitialBalance(id: string, amount: number, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const box = await tx.cash_boxes.findFirst({
        where: { id, deleted_at: null },
        include: { balances: { where: { deleted_at: null } }, _count: { select: { movements: true, sessions: true } } },
      });
      if (!box) throw new NotFoundException('Caja no encontrada');

      const hasBalance = box.balances.some(balance => Number(balance.balance) !== 0);
      if (box._count.movements > 0 || box._count.sessions > 0 || box.current_session_id || Number(box.opening_balance) !== 0 || hasBalance) {
        throw new BadRequestException('El saldo inicial sólo puede establecerse antes de registrar movimientos o abrir la primera sesión');
      }

      const initialBalance = Number(amount);
      const currencyCode = box.currency_code ?? 'ARS';
      const balance = await tx.cash_box_balances.upsert({
        where: { cash_box_id_currency_code: { cash_box_id: id, currency_code: currencyCode } },
        create: { cash_box_id: id, currency_code: currencyCode, balance: initialBalance, created_by: userId },
        update: { balance: initialBalance, deleted_at: null, updated_at: new Date(), updated_by: userId },
      });

      const movement = await tx.cash_box_movements.create({
        data: {
          cash_box_id: id,
          type: 'OPENING_BALANCE',
          amount: initialBalance,
          currency_code: currencyCode,
          balance_before: 0,
          balance_after: initialBalance,
          description: 'Saldo inicial de la caja',
          reference_type: 'cash_box_initial_balance',
          reference_id: id,
          date: new Date(),
          created_by: userId,
        },
      });

      await tx.cash_boxes.update({
        where: { id },
        data: { opening_balance: initialBalance, updated_at: new Date(), updated_by: userId },
      });

      return { balance, movement };
    });
  }

  async remove(id: string, dto: DeleteCashBoxDto, userId: string) {
    if (dto.confirmation !== 'ELIMINAR') throw new BadRequestException('Escribí ELIMINAR para confirmar');
    const box = await this.findOne(id);
    if (box.current_session) {
      throw new BadRequestException('No se puede eliminar una caja con sesión abierta');
    }

    return this.prisma.$transaction(async (tx) => {
      const balances = await tx.cash_box_balances.findMany({ where: { cash_box_id: id, deleted_at: null } });
      const nonZeroBalances = balances.filter((balance) => Number(balance.balance) !== 0);
      if ((nonZeroBalances.length || box.is_main) && !dto.target_cash_box_id) {
        throw new BadRequestException(box.is_main
          ? 'Seleccioná otra caja para recibir el saldo y reemplazar la caja principal'
          : 'Seleccioná una caja destino para transferir el saldo');
      }
      if (dto.target_cash_box_id === id) throw new BadRequestException('La caja destino debe ser diferente');

      if (dto.target_cash_box_id) {
        const target = await tx.cash_boxes.findFirst({ where: { id: dto.target_cash_box_id, active: true, deleted_at: null } });
        if (!target) throw new BadRequestException('La caja destino no existe o está inactiva');
        if (target.currency_code !== box.currency_code) throw new BadRequestException('La caja destino debe usar la misma moneda');
        const now = new Date();
        for (const sourceBalance of nonZeroBalances) {
          const amount = Number(sourceBalance.balance);
          const targetBalance = await tx.cash_box_balances.upsert({
            where: { cash_box_id_currency_code: { cash_box_id: target.id, currency_code: sourceBalance.currency_code } },
            create: { cash_box_id: target.id, currency_code: sourceBalance.currency_code, balance: amount, created_by: userId },
            update: { balance: { increment: amount }, deleted_at: null, updated_at: now, updated_by: userId },
          });
          const targetAfter = Number(targetBalance.balance);
          await tx.cash_box_movements.createMany({ data: [
            { cash_box_id: id, type: 'TRANSFER', amount: -amount, currency_code: sourceBalance.currency_code, balance_before: amount, balance_after: 0, description: `Transferencia por baja de ${box.name}`, reference_type: 'cash_box_closure', reference_id: id, date: now, created_by: userId },
            { cash_box_id: target.id, session_id: target.current_session_id, type: 'TRANSFER', amount, currency_code: sourceBalance.currency_code, balance_before: targetAfter - amount, balance_after: targetAfter, description: `Saldo recibido por baja de ${box.name}`, reference_type: 'cash_box_closure', reference_id: id, date: now, created_by: userId },
          ] });
          await tx.cash_box_balances.update({ where: { id: sourceBalance.id }, data: { balance: 0, updated_at: now, updated_by: userId } });
          if (target.current_session_id) {
            await tx.cash_box_sessions.update({
              where: { id: target.current_session_id },
              data: {
                movement_count: { increment: 1 },
                ...(amount >= 0 ? { total_income: { increment: amount } } : { total_expenses: { increment: Math.abs(amount) } }),
              },
            });
          }
        }
        if (box.is_main) await tx.cash_boxes.update({ where: { id: target.id }, data: { is_main: true, updated_at: now, updated_by: userId } });
      }

      return tx.cash_boxes.update({
        where: { id },
        data: { deleted_at: new Date(), deleted_by: userId, active: false, is_main: false },
      });
    });
  }

  async findMain() {
    const box = await this.prisma.cash_boxes.findFirst({
      where: { is_main: true, deleted_at: null },
      include: { balances: true },
    });
    if (!box) throw new NotFoundException('No hay caja principal configurada');
    return box;
  }

  // ═══════════════════════════════════════════
  // BALANCES
  // ═══════════════════════════════════════════

  async getBalances(cashBoxId: string) {
    return this.prisma.cash_box_balances.findMany({
      where: { cash_box_id: cashBoxId, deleted_at: null },
    });
  }

  async addBalance(cashBoxId: string, currencyCode: string, amount: number) {
    const balance = await this.prisma.cash_box_balances.findUnique({
      where: { cash_box_id_currency_code: { cash_box_id: cashBoxId, currency_code: currencyCode } },
    });

    if (balance) {
      return this.prisma.cash_box_balances.update({
        where: { id: balance.id },
        data: { balance: { increment: amount } },
      });
    }

    return this.prisma.cash_box_balances.create({
      data: {
        cash_box_id: cashBoxId,
        currency_code: currencyCode,
        balance: amount,
      },
    });
  }

  async subtractBalance(cashBoxId: string, currencyCode: string, amount: number) {
    const balance = await this.prisma.cash_box_balances.findUnique({
      where: { cash_box_id_currency_code: { cash_box_id: cashBoxId, currency_code: currencyCode } },
    });

    if (!balance || balance.balance.toNumber() < amount) {
      throw new BadRequestException(`Saldo insuficiente en ${currencyCode}`);
    }

    return this.prisma.cash_box_balances.update({
      where: { id: balance.id },
      data: { balance: { decrement: amount } },
    });
  }

  // ═══════════════════════════════════════════
  // USER ROLES
  // ═══════════════════════════════════════════

  async addUserRole(cashBoxId: string, userId: string, role: string) {
    const existing = await this.prisma.cash_box_user_roles.findUnique({
      where: { cash_box_id_user_id: { cash_box_id: cashBoxId, user_id: userId } },
    });
    if (existing) {
      return this.prisma.cash_box_user_roles.update({
        where: { id: existing.id },
        data: { role: role as any, updated_at: new Date() },
      });
    }
    return this.prisma.cash_box_user_roles.create({
      data: {
        cash_box_id: cashBoxId,
        user_id: userId,
        role: role as any,
        created_by: userId,
      },
    });
  }

  async removeUserRole(cashBoxId: string, userId: string) {
    const existing = await this.prisma.cash_box_user_roles.findUnique({
      where: { cash_box_id_user_id: { cash_box_id: cashBoxId, user_id: userId } },
    });
    if (!existing) {
      throw new NotFoundException('Rol de usuario no encontrado en esta caja');
    }
    return this.prisma.cash_box_user_roles.delete({
      where: { id: existing.id },
    });
  }

  async getUserRoles(cashBoxId: string) {
    return this.prisma.cash_box_user_roles.findMany({
      where: { cash_box_id: cashBoxId },
    });
  }

  // ═══════════════════════════════════════════
  // SESIONES
  // ═══════════════════════════════════════════

  async openSession(cashBoxId: string, dto: OpenSessionDto, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const box = await tx.cash_boxes.findFirst({
        where: { id: cashBoxId, deleted_at: null },
        include: {
          balances: { where: { deleted_at: null } },
          current_session: true,
          _count: { select: { movements: true, sessions: true } },
        },
      });
      if (!box) throw new NotFoundException('Caja no encontrada');
      if (box.current_session) throw new BadRequestException('Ya hay una sesión abierta en esta caja');

      const currencyCode = box.currency_code ?? 'ARS';
      const currentBalance = box.balances.find((balance) => balance.currency_code === currencyCode);
      const isFirstOpening = box._count.movements === 0 && box._count.sessions === 0;
      let openingBalance = currentBalance?.balance.toNumber() ?? 0;

      if (isFirstOpening && openingBalance === 0) {
        openingBalance = Number(dto.opening_balance ?? 0);

        if (openingBalance > 0) {
          await tx.cash_box_balances.upsert({
            where: { cash_box_id_currency_code: { cash_box_id: cashBoxId, currency_code: currencyCode } },
            create: { cash_box_id: cashBoxId, currency_code: currencyCode, balance: openingBalance, created_by: userId },
            update: { balance: openingBalance, deleted_at: null, updated_at: new Date(), updated_by: userId },
          });
          await tx.cash_box_movements.create({
            data: {
              cash_box_id: cashBoxId,
              type: 'OPENING_BALANCE',
              amount: openingBalance,
              currency_code: currencyCode,
              balance_before: 0,
              balance_after: openingBalance,
              description: 'Saldo inicial de la caja',
              reference_type: 'cash_box_initial_balance',
              reference_id: cashBoxId,
              date: new Date(),
              created_by: userId,
            },
          });
          await tx.cash_boxes.update({
            where: { id: cashBoxId },
            data: { opening_balance: openingBalance, updated_at: new Date(), updated_by: userId },
          });
        }
      }

      const session = await tx.cash_box_sessions.create({
        data: { cash_box_id: cashBoxId, user_id: userId, opening_balance: openingBalance, status: 'OPEN', created_by: userId },
      });
      await tx.cash_boxes.update({
        where: { id: cashBoxId },
        data: { current_session_id: session.id, status: 'OPEN' },
      });
      return session;
    });
  }

  async closeSession(cashBoxId: string, dto: CloseSessionDto, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const box = await tx.cash_boxes.findFirst({
        where: { id: cashBoxId, deleted_at: null },
        include: { current_session: true, balances: true },
      });
      if (!box?.current_session) throw new BadRequestException('No hay sesión abierta en esta caja');

      const currencyCode = box.currency_code ?? 'ARS';
      const balance = box.balances.find((item) => item.currency_code === currencyCode && !item.deleted_at);
      const systemBalance = balance?.balance.toNumber() ?? 0;
      const actualBalance = Number(dto.actual_balance);
      const difference = Number((actualBalance - systemBalance).toFixed(2));
      const reason = dto.notes?.trim() || null;

      if (Math.abs(difference) > 0.01 && !reason) {
        throw new BadRequestException('Indicá el motivo de la diferencia de caja');
      }

      if (Math.abs(difference) > 0.01) {
        if (balance) {
          await tx.cash_box_balances.update({
            where: { id: balance.id },
            data: { balance: actualBalance, updated_at: new Date(), updated_by: userId },
          });
        } else {
          await tx.cash_box_balances.create({
            data: { cash_box_id: cashBoxId, currency_code: currencyCode, balance: actualBalance, created_by: userId },
          });
        }

        await tx.cash_box_movements.create({
          data: {
            cash_box_id: cashBoxId,
            session_id: box.current_session.id,
            type: 'ADJUSTMENT',
            amount: Math.abs(difference),
            currency_code: currencyCode,
            balance_before: systemBalance,
            balance_after: actualBalance,
            description: `Ajuste por cierre de caja: ${reason}`,
            reference_type: 'cash_box_closing',
            reference_id: box.current_session.id,
            date: new Date(),
            created_by: userId,
          },
        });
      }

      const closedAt = new Date();
      const closed = await tx.cash_box_sessions.update({
        where: { id: box.current_session.id },
        data: {
          closed_at: closedAt,
          closing_balance: systemBalance,
          actual_balance: actualBalance,
          difference,
          difference_reason: reason,
          movement_count: Math.abs(difference) > 0.01 ? { increment: 1 } : undefined,
          status: 'CLOSED',
          updated_by: userId,
        },
      });

      await tx.cash_boxes.update({
        where: { id: cashBoxId },
        data: { current_session_id: null, status: 'CLOSED', last_session_closed_at: closedAt },
      });

      return closed;
    });
  }

  async forceCloseSession(cashBoxId: string, dto: ForceCloseSessionDto, userId: string) {
    const reason = dto.reason?.trim();
    if (!reason) throw new BadRequestException('Indicá el motivo del cierre forzado');

    const closed = await this.closeSession(cashBoxId, { actual_balance: dto.actual_balance, notes: reason }, userId);
    const forcedAt = new Date();
    return this.prisma.cash_box_sessions.update({
      where: { id: closed.id },
      data: {
        status: 'FORCED',
        force_closed: true,
        force_closed_by: userId,
        force_closed_at: forcedAt,
        force_close_reason: reason,
      },
    });
  }

  async getCurrentSession(cashBoxId: string) {
    const box = await this.findOne(cashBoxId);
    if (!box.current_session) {
      return null;
    }
    return this.prisma.cash_box_sessions.findUnique({
      where: { id: box.current_session_id! },
      include: { movements: true },
    });
  }

  async getSessionHistory(cashBoxId: string) {
    return this.prisma.cash_box_sessions.findMany({
      where: { cash_box_id: cashBoxId, deleted_at: null },
      orderBy: { opened_at: 'desc' },
      take: 50,
    });
  }

  // ═══════════════════════════════════════════
  // RECALCULAR SALDOS (corrección de divergencias)
  // ═══════════════════════════════════════════

  async recalculate(cashBoxId: string, prisma: any = this.prisma) {
    const box = await prisma.cash_boxes.findUnique({
      where: { id: cashBoxId },
      include: {
        balances: true,
        sessions: {
          where: { deleted_at: null },
          orderBy: [{ opened_at: 'asc' }, { id: 'asc' }],
          take: 1,
          select: { id: true, opened_at: true, opening_balance: true },
        },
      },
    });
    if (!box) throw new NotFoundException('Caja no encontrada');

    // 1. Recalcular saldos por moneda desde todos los movimientos
    const movements = await prisma.cash_box_movements.findMany({
      where: { cash_box_id: cashBoxId, deleted_at: null },
      orderBy: [{ date: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
    });

    const currency = box.currency_code ?? 'ARS';
    const balanceByCurrency = new Map<string, number>([
      [currency, getCashBoxOpeningSeed(box.sessions[0], movements, currency)],
    ]);
    for (const m of movements) {
      const cur = m.currency_code;
      const before = balanceByCurrency.get(cur) ?? 0;
      const delta = Number((Number(m.balance_after) - Number(m.balance_before)).toFixed(2));
      const after = Number((before + delta).toFixed(2));
      if (Number(m.balance_before) !== before || Number(m.balance_after) !== after) {
        await prisma.cash_box_movements.update({
          where: { id: m.id },
          data: { balance_before: before, balance_after: after },
        });
      }
      balanceByCurrency.set(cur, after);
    }

    // Actualizar balances por moneda, incluyendo monedas que ya no tienen movimientos activos.
    for (const existing of box.balances.filter(b => !b.deleted_at)) {
      const newBalance = balanceByCurrency.get(existing.currency_code) ?? 0;
      balanceByCurrency.set(existing.currency_code, newBalance);
      await prisma.cash_box_balances.update({
        where: { id: existing.id },
        data: { balance: newBalance, updated_at: new Date() },
      });
    }
    for (const [currencyCode, newBalance] of balanceByCurrency) {
      const existing = box.balances.find(b => b.currency_code === currencyCode && !b.deleted_at);
      if (!existing) {
        await prisma.cash_box_balances.create({
          data: { cash_box_id: cashBoxId, currency_code: currencyCode, balance: newBalance, created_by: 'system' },
        });
      }
    }

    // 2. Recalcular totales de la sesión actual
    const currentSession = box.current_session_id
      ? await prisma.cash_box_sessions.findUnique({ where: { id: box.current_session_id } })
      : null;

    if (currentSession) {
      const sessionMovements = movements.filter(m => m.session_id === currentSession.id);
      let totalIncome = 0;
      let totalExpenses = 0;
      for (const m of sessionMovements) {
        const delta = Number((Number(m.balance_after) - Number(m.balance_before)).toFixed(2));
        if (delta >= 0) totalIncome += delta;
        else totalExpenses += Math.abs(delta);
      }

      await prisma.cash_box_sessions.update({
        where: { id: currentSession.id },
        data: {
          total_income: totalIncome,
          total_expenses: totalExpenses,
          movement_count: sessionMovements.length,
          updated_at: new Date(),
        },
      });
    }

    return { balances: Object.fromEntries(balanceByCurrency), session_recalculated: !!currentSession };
  }
}
