jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));

import { plainToInstance } from 'class-transformer';
import { hashSync } from 'bcrypt';
import sharp from 'sharp';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '@/prisma/prisma.service';
import { AuthService } from './auth.service';
import { UpdateProfileDto } from './dto/update-profile.dto';

describe('Guardar cambios del perfil', () => {
  const userId = '00000000-0000-4000-8000-000000000001';
  const password = 'mi contraseña actual';
  const original = {
    id: userId,
    name: 'Nombre anterior',
    email: 'anterior@example.com',
    password_hash: hashSync(password, 4),
    profile_avatar: { revision: 'foto-anterior' },
  };

  function setup() {
    const audit = jest.fn();
    const upsertAvatar = jest.fn();
    const removeAvatar = jest.fn();
    const update = jest.fn(async ({ data }: { data: { name?: string; email?: string }; where: { password_hash?: string } }) => [{
      id: userId,
      name: data.name ?? original.name,
      email: data.email ?? original.email,
    }]);
    const tx = {
      users: { updateManyAndReturn: update },
      user_profile_avatars: { upsert: upsertAvatar, deleteMany: removeAvatar },
      audit_logs_public: { create: audit },
    };
    const findFirst = jest.fn().mockResolvedValue(original);
    const findEmailConflict = jest.fn().mockResolvedValue([]);
    const transaction = jest.fn(async work => work(tx));
    const client = { users: { findFirst }, $queryRaw: findEmailConflict, $transaction: transaction };
    const db = { getDefaultClient: () => client } as unknown as PrismaService;
    return { service: new AuthService(db, {} as JwtService), findEmailConflict, update, upsertAvatar, removeAvatar, audit, transaction };
  }

  it('edita el nombre sin contraseña y conserva el correo y la foto', async () => {
    const { service, update, upsertAvatar, audit } = setup();
    await expect(service.updateProfile(userId, { name: 'Nombre nuevo' })).resolves.toEqual({
      id: userId, name: 'Nombre nuevo', email: original.email, avatar: '/api/auth/avatars/foto-anterior',
    });
    expect(update.mock.calls[0][0].data).not.toHaveProperty('email');
    expect(upsertAvatar).not.toHaveBeenCalled();
    expect(audit.mock.calls[0][0].data.old_data).toEqual({ name: original.name, email: original.email });
    expect(audit.mock.calls[0][0].data.new_data).toEqual({ name: 'Nombre nuevo', email: original.email });
  });

  it('guarda el correo y la foto en la misma transacción al confirmar la contraseña', async () => {
    const { service, update, upsertAvatar, transaction } = setup();
    const dto = plainToInstance(UpdateProfileDto, { email: ' Nuevo@Example.com ', currentPassword: password });
    const image = await sharp({ create: { width: 96, height: 96, channels: 3, background: 'white' } }).png().toBuffer();

    const updated = await service.updateProfile(userId, dto, { buffer: image } as Express.Multer.File);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].data.email).toBe('nuevo@example.com');
    expect(update.mock.calls[0][0].where.password_hash).toBe(original.password_hash);
    await expect(sharp(upsertAvatar.mock.calls[0][0].update.image).metadata()).resolves.toMatchObject({ format: 'webp' });
    expect(updated).toMatchObject({ email: 'nuevo@example.com', avatar: `/api/auth/avatars/${upsertAvatar.mock.calls[0][0].update.revision}` });
  });

  it('no guarda el correo si falta la contraseña o es incorrecta', async () => {
    const missing = setup();
    await expect(missing.service.updateProfile(userId, { email: 'nuevo@example.com' })).rejects.toMatchObject({ status: 400 });
    expect(missing.transaction).not.toHaveBeenCalled();

    const wrong = setup();
    await expect(wrong.service.updateProfile(userId, { email: 'nuevo@example.com', currentPassword: 'incorrecta' })).rejects.toMatchObject({ status: 403 });
    expect(wrong.transaction).not.toHaveBeenCalled();
  });

  it('impide cambiar a un correo ocupado incluso si el otro registro usa mayúsculas', async () => {
    const { service, findEmailConflict, transaction } = setup();
    findEmailConflict.mockResolvedValueOnce([{ id: 'otra-cuenta' }]);
    await expect(service.updateProfile(userId, { email: 'correo_ocupado@example.com', currentPassword: password })).rejects.toMatchObject({ status: 409 });
    expect(findEmailConflict).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining('lower(email) =')]), userId, 'correo_ocupado@example.com');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('no modifica el nombre cuando la foto enviada es inválida', async () => {
    const { service, transaction } = setup();
    const file = { buffer: Buffer.from('no es una foto') } as Express.Multer.File;
    await expect(service.updateProfile(userId, { name: 'Nombre nuevo' }, file)).rejects.toMatchObject({ status: 400 });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('permite quitar la foto como único cambio', async () => {
    const { service, removeAvatar, audit } = setup();
    await expect(service.updateProfile(userId, { removeAvatar: true })).resolves.toMatchObject({ avatar: null });
    expect(removeAvatar).toHaveBeenCalledWith({ where: { user_id: userId } });
    expect(audit).not.toHaveBeenCalled();
  });
});
