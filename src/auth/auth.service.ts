import { BadRequestException, ConflictException, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { RegisterDto } from './dto/register.dto';
import type { UpdateProfileDto } from './dto/update-profile.dto';
import type { AuthUser } from './types/auth-user.interface';
import { profileAvatarReference, profileAvatarUrl } from './profile-avatar-url';
import { requestContext } from '@/common/context/request-context';
import { prepareProfileAvatar, storeProfileAvatar } from './profile-avatar.service';

import { Prisma } from '@/generated/prisma/client';

type RefreshTokenWithUser = Prisma.refresh_tokensGetPayload<{
  include: { users: true };
}>;

@Injectable()
export class AuthService {
  constructor(
    private db: PrismaService,
    private jwtService: JwtService,
  ) {}

  // Getter privado para reutilizar en todos los métodos
  private get prisma() {
    return this.db.getDefaultClient();
  }

  private hashToken(token: string) {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private async generateTokens(user: AuthUser) {
    const payload = {
      sub: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    };

    const accessToken = this.jwtService.sign(payload, {
      expiresIn: '24h',
    });

    const refreshToken = crypto.randomBytes(64).toString('hex');

    await this.prisma.refresh_tokens.create({
      data: {
        user_id: user.id,
        token_hash: this.hashToken(refreshToken),
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    const [companyMemberships, avatar] = await Promise.all([
      this.prisma.company_users.findMany({ where: { user_id: user.id }, include: { company: true } }),
      this.prisma.user_profile_avatars.findUnique({ where: { user_id: user.id }, ...profileAvatarReference }),
    ]);

    const companies = companyMemberships.map((cu) => ({
      id: cu.company.id,
      name: cu.company.name,
      subdomain: cu.company.subdomain,
      role: cu.role,
    }));

    return {
      user: { id: user.id, name: user.name, email: user.email, role: user.role, avatar: profileAvatarUrl(avatar) },
      companies,
      accessToken,
      refreshToken,
    };
  }

  // =========================
  // REGISTER
  // =========================
  async register(dto: RegisterDto) {
    const existing = await this.prisma.users.findUnique({
      where: { email: dto.email },
    });

    if (existing) {
      throw new BadRequestException('Email ya registrado');
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const user = await this.prisma.users.create({
      data: {
        name: dto.name,
        email: dto.email,
        password_hash: passwordHash,
        role: dto.role ?? 'user',
      },
    });

    // Vincular con employee/partner si se solicita (requiere tenant context)
    if (dto.link_employee_id || dto.link_partner_id) {
      try {
        const tenantPrisma = this.db.getClientForCurrentContext();

        if (dto.link_employee_id) {
          await tenantPrisma.employees.update({
            where: { id: dto.link_employee_id },
            data: { user_id: user.id },
          });
          await this.prisma.users.update({
            where: { id: user.id },
            data: { employee_id: dto.link_employee_id },
          });
        }

        if (dto.link_partner_id) {
          await tenantPrisma.partners.update({
            where: { id: dto.link_partner_id },
            data: { user_id: user.id },
          });
          await this.prisma.users.update({
            where: { id: user.id },
            data: { partner_id: dto.link_partner_id },
          });
        }
      } catch (e) {
        // Si no hay tenant context, ignora el linking (el endpoint es público)
      }
    }

    return this.generateTokens({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    });
  }

  // =========================
  // LOGIN
  // =========================
  async login(email: string, password: string) {
    if (typeof email !== 'string') throw new UnauthorizedException();
    const normalizedEmail = email.trim().toLowerCase();
    // Keep exact matches first for accounts created before profile emails were normalized.
    const user = await this.prisma.users.findUnique({ where: { email } })
      ?? (normalizedEmail === email ? null : await this.prisma.users.findUnique({ where: { email: normalizedEmail } }));

    if (!user || !user.password_hash) {
      throw new UnauthorizedException();
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) throw new UnauthorizedException();

    return this.generateTokens({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    });
  }

  // =========================
  // REFRESH (ROTATION)
  // =========================
  async refresh(refreshToken: string) {
    const hashed = this.hashToken(refreshToken);
    const now = new Date();

    const GRACE_WINDOW_MS = 60000;

    const stored: RefreshTokenWithUser | null = await this.prisma.refresh_tokens.findFirst({
      where: {
        token_hash: hashed,
        expires_at: { gt: now },
        OR: [
          { revoked: false },
          {
            revoked: true,
            revoked_at: {
              gte: new Date(now.getTime() - GRACE_WINDOW_MS),
            },
          },
        ],
      },
      include: { users: true },
    });

    if (!stored) {
      throw new UnauthorizedException('Refresh token invalido');
    }

    if (!stored.revoked) {
      await this.prisma.refresh_tokens.update({
        where: { id: stored.id },
        data: {
          revoked: true,
          revoked_at: now,
        },
      });
    }

    const user: AuthUser = {
      id: stored.users.id,
      name: stored.users.name,
      email: stored.users.email,
      role: stored.users.role,
      active: stored.users.active,
    };

    return this.generateTokens(user);
  }

  // =========================
  // LOGOUT
  // =========================
  async logout(refreshToken: string) {
    const hashed = this.hashToken(refreshToken);

    await this.prisma.refresh_tokens.updateMany({
      where: { token_hash: hashed },
      data: { revoked: true },
    });

    return { message: 'Logout exitoso' };
  }

  // =========================
  // LOGOUT ALL DEVICES
  // =========================
  async logoutAll(userId: string) {
    await this.prisma.refresh_tokens.updateMany({
      where: { user_id: userId },
      data: { revoked: true },
    });

    return { message: 'Todas las sesiones cerradas' };
  }

  // =========================
  // CHANGE PASSWORD
  // =========================
  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
    });

    if (!user || !user.password_hash) {
      throw new UnauthorizedException();
    }

    const valid = await bcrypt.compare(currentPassword, user.password_hash);
    if (!valid) {
      throw new UnauthorizedException('Password Incorrecto');
    }

    const newHash = await bcrypt.hash(newPassword, 10);

    await this.prisma.users.update({
      where: { id: userId },
      data: { password_hash: newHash },
    });

    // 🔐 Revocar TODAS las sesiones por seguridad
    await this.prisma.refresh_tokens.updateMany({
      where: { user_id: userId },
      data: { revoked: true },
    });

    return { message: 'Password actualizado. Todas las sesiones cerradas' };
  }

  async getMyCompanies(userId: string) {
    const prisma = this.db.getDefaultClient();

    return prisma.company_users.findMany({
      where: {
        user_id: userId,
      },
      include: {
        company: true,
      },
    });
  }

  async updateProfile(userId: string, dto: UpdateProfileDto, file?: Express.Multer.File) {
    if (file && dto.removeAvatar) throw new BadRequestException('Elegí entre cambiar o quitar la foto.');
    const activeAccount = { id: userId, deleted_at: null, OR: [{ active: true }, { active: null }] };
    const identity = { id: true, name: true, email: true } as const;
    const current = await this.prisma.users.findFirst({
      where: activeAccount,
      select: { ...identity, password_hash: true, profile_avatar: profileAvatarReference },
    });
    if (!current) throw new UnauthorizedException();

    const changedName = dto.name !== undefined && dto.name !== current.name ? dto.name : undefined;
    const changedEmail = dto.email !== undefined && dto.email !== current.email ? dto.email : undefined;
    const identityChanged = changedName !== undefined || changedEmail !== undefined;
    if (!identityChanged && !file && !dto.removeAvatar) {
      return { id: current.id, name: current.name, email: current.email, avatar: profileAvatarUrl(current.profile_avatar) };
    }

    if (changedEmail !== undefined) {
      if (!dto.currentPassword) throw new BadRequestException('Ingresá tu contraseña actual para cambiar el correo.');
      if (!current.password_hash || !await bcrypt.compare(dto.currentPassword, current.password_hash)) {
        throw new ForbiddenException('La contraseña actual es incorrecta.');
      }
      const [existing] = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM public.users
        WHERE id <> ${userId}::uuid AND lower(email) = ${changedEmail}
        LIMIT 1
      `;
      if (existing) throw new ConflictException('Ese correo electrónico ya está en uso.');
    }

    const nextAvatar = file ? await prepareProfileAvatar(file) : null;
    try {
      return await this.prisma.$transaction(async tx => {
        // Read and log only public profile fields, never credentials.
        const [updated] = await tx.users.updateManyAndReturn({
          where: {
            ...activeAccount,
            name: current.name,
            email: current.email,
            ...(changedEmail !== undefined ? { password_hash: current.password_hash } : {}),
          },
          data: {
            updated_at: new Date(),
            ...(changedName !== undefined ? { name: changedName } : {}),
            ...(changedEmail !== undefined ? { email: changedEmail } : {}),
          },
          select: identity,
        });
        if (!updated) throw new ConflictException('Los datos de la cuenta cambiaron. Recargá el perfil antes de volver a guardar.');

        let avatar = profileAvatarUrl(current.profile_avatar);
        if (nextAvatar) {
          await storeProfileAvatar(tx, userId, nextAvatar);
          avatar = profileAvatarUrl(nextAvatar);
        } else if (dto.removeAvatar) {
          await tx.user_profile_avatars.deleteMany({ where: { user_id: userId } });
          avatar = null;
        }

        if (identityChanged) {
          await tx.audit_logs_public.create({
            data: {
              table_name: 'users',
              record_id: userId,
              action: 'UPDATE',
              changed_by: userId,
              ip_address: requestContext.getStore()?.ip,
              old_data: { name: current.name, email: current.email },
              new_data: { name: updated.name, email: updated.email },
            },
          });
        }
        return { ...updated, avatar };
      });
    } catch (error) {
      if (changedEmail !== undefined && (error as { code?: string })?.code === 'P2002') {
        throw new ConflictException('Ese correo electrónico ya está en uso.');
      }
      throw error;
    }
  }

  async getCurrentUser(userId: string) {
    const publicPrisma = this.db.getDefaultClient();
    const user = await publicPrisma.users.findUnique({
      where: {
        id: userId,
      },
      include: {
        profile_avatar: profileAvatarReference,
        companyUsers: {
          include: {
            company: true,
          },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException();
    }

    return {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      avatar: profileAvatarUrl(user.profile_avatar),

      companies: user.companyUsers.map((cu) => ({
        id: cu.company.id,
        name: cu.company.name,
        subdomain: cu.company.subdomain,
        schemaName: cu.company.schema_name,
        role: cu.role,
      })),
    };
  }
}
