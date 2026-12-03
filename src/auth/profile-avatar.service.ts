import { BadRequestException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { PrismaService, type PrismaTransactionClient } from '@/prisma/prisma.service';
import { profileAvatarUrl } from './profile-avatar-url';

export const MAX_PROFILE_AVATAR_BYTES = 1024 * 1024;
const MAX_INPUT_PIXELS = 16_000_000;
const AVATAR_SIZE = 256;
const SUPPORTED_FORMATS = ['jpeg', 'png', 'webp', 'gif'];

function hasSupportedSignature(buffer: Buffer) {
  const header = buffer.toString('hex', 0, 12);
  return header.startsWith('ffd8ff') || header.startsWith('89504e470d0a1a0a')
    || header.startsWith('474946383761') || header.startsWith('474946383961')
    || (header.startsWith('52494646') && header.slice(16) === '57454250');
}

export async function prepareProfileAvatar(file?: Express.Multer.File) {
  if (!file?.buffer.length || file.buffer.length > MAX_PROFILE_AVATAR_BYTES) {
    throw new BadRequestException('Elegí una imagen de hasta 1 MB.');
  }
  if (!hasSupportedSignature(file.buffer)) {
    throw new BadRequestException('Elegí una imagen JPG, PNG, WebP o GIF válida.');
  }
  try {
    const input = sharp(file.buffer, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 });
    const { format } = await input.metadata();
    if (!format || !SUPPORTED_FORMATS.includes(format)) {
      throw new Error('Formato de avatar no admitido');
    }
    const image = await input.rotate().resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover', withoutEnlargement: true })
      .webp({ quality: 85 }).toBuffer();
    return { revision: randomUUID(), image };
  } catch {
    throw new BadRequestException('Elegí una imagen JPG, PNG, WebP o GIF válida, de hasta 16 megapíxeles.');
  }
}

type PreparedAvatar = Awaited<ReturnType<typeof prepareProfileAvatar>>;

export function storeProfileAvatar(client: Pick<PrismaTransactionClient, 'user_profile_avatars'>, userId: string, avatar: PreparedAvatar) {
  return client.user_profile_avatars.upsert({
    where: { user_id: userId },
    create: { user_id: userId, ...avatar },
    update: avatar,
    select: { user_id: true },
  });
}

@Injectable()
export class ProfileAvatarService {
  constructor(private readonly db: PrismaService) {}

  async upload(userId: string, file?: Express.Multer.File) {
    const prisma = this.db.getDefaultClient();
    const user = await prisma.users.findFirst({
      where: { id: userId, deleted_at: null, OR: [{ active: true }, { active: null }] },
      select: { id: true },
    });
    if (!user) throw new UnauthorizedException();

    const avatar = await prepareProfileAvatar(file);
    await storeProfileAvatar(prisma, userId, avatar);
    return { avatar: profileAvatarUrl(avatar) };
  }

  async remove(userId: string) {
    await this.db.getDefaultClient().user_profile_avatars.deleteMany({ where: { user_id: userId } });
    return { avatar: null };
  }

  async read(revision: string) {
    const avatar = await this.db.getDefaultClient().user_profile_avatars.findUnique({
      where: { revision, user: { deleted_at: null, OR: [{ active: true }, { active: null }] } },
      select: { image: true },
    });
    if (!avatar) throw new NotFoundException('Imagen de perfil no encontrada.');
    return Buffer.from(avatar.image);
  }
}
