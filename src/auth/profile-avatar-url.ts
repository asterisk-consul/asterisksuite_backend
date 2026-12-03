export const profileAvatarReference = { select: { revision: true } } as const;
export const profileIdentitySelection = { id: true, name: true, profile_avatar: profileAvatarReference } as const;

export function profileAvatarUrl(reference?: { revision: string } | null): string | null {
  return reference ? `/api/auth/avatars/${reference.revision}` : null;
}

export function withAvatar<T extends { profile_avatar?: { revision: string } | null }>({ profile_avatar, ...user }: T) {
  return { ...user, avatar: profileAvatarUrl(profile_avatar) };
}

type ProfileIdentity = { id: string; name: string; profile_avatar?: { revision: string } | null };

export function indexProfileIdentities(users: ProfileIdentity[]) {
  return new Map(users.map(user => [user.id, withAvatar(user)] as const));
}
