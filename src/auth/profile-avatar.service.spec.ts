jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));

import sharp from 'sharp';
import type { PrismaService } from '@/prisma/prisma.service';
import { MAX_PROFILE_AVATAR_BYTES, ProfileAvatarService } from './profile-avatar.service';

describe('Foto de perfil', () => {
  const userId = '00000000-0000-4000-8000-000000000001';
  const file = (buffer: Buffer) => ({ buffer, mimetype: 'image/png' }) as Express.Multer.File;

  function setup() {
    const avatars = new Map<string, { revision: string; image: Buffer }>();
    const avatarModel = {
      upsert: jest.fn(async ({ where, update }) => avatars.set(where.user_id, update)),
      findUnique: jest.fn(async ({ where }) => [...avatars.values()].find(row => row.revision === where.revision) ?? null),
      deleteMany: jest.fn(async ({ where }) => avatars.delete(where.user_id)),
    };
    const users = { findFirst: jest.fn().mockResolvedValue({ id: userId }) };
    const db = { getDefaultClient: () => ({ users, user_profile_avatars: avatarModel }) } as unknown as PrismaService;
    return { service: new ProfileAvatarService(db), avatarModel, avatars, users };
  }

  it('guarda una versión WebP acotada y permite reemplazarla y quitarla', async () => {
    const { service, avatars } = setup();
    const png = await sharp({ create: { width: 480, height: 360, channels: 3, background: '#224466' } }).png().toBuffer();

    const first = await service.upload(userId, file(png));
    const oldRevision = first.avatar!.split('/').at(-1)!;
    const image = await service.read(oldRevision);
    await expect(sharp(image).metadata()).resolves.toMatchObject({ format: 'webp', width: 256, height: 256 });

    const replacement = await service.upload(userId, file(png));
    const newRevision = replacement.avatar!.split('/').at(-1)!;
    expect(replacement.avatar).not.toEqual(first.avatar);
    expect(avatars.size).toBe(1);
    await expect(service.read(oldRevision)).rejects.toMatchObject({ status: 404 });

    await expect(service.remove(userId)).resolves.toEqual({ avatar: null });
    await expect(service.read(newRevision)).rejects.toMatchObject({ status: 404 });
  });

  it('rechaza archivos vacíos, sobredimensionados, no válidos y rásteres demasiado grandes', async () => {
    const { service, avatarModel } = setup();
    const invalidInputs = [
      Buffer.alloc(0),
      Buffer.alloc(MAX_PROFILE_AVATAR_BYTES + 1),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      Buffer.from('89504e470d0a1a0a', 'hex'),
      await sharp({ create: { width: 5000, height: 3500, channels: 3, background: 'white' } }).png().toBuffer(),
    ];

    for (const input of invalidInputs) {
      await expect(service.upload(userId, file(input))).rejects.toMatchObject({ status: 400 });
    }
    expect(avatarModel.upsert).not.toHaveBeenCalled();
  });

  it('impide guardar una foto para una cuenta eliminada o desactivada', async () => {
    const { service, avatarModel, users } = setup();
    users.findFirst.mockResolvedValueOnce(null);
    const png = await sharp({ create: { width: 24, height: 24, channels: 3, background: 'white' } }).png().toBuffer();

    await expect(service.upload(userId, file(png))).rejects.toMatchObject({ status: 401 });
    expect(avatarModel.upsert).not.toHaveBeenCalled();
  });
});
