import { Transform } from 'class-transformer';
import { IsBoolean, IsEmail, IsString, Length, MaxLength, ValidateIf } from 'class-validator';

export class UpdateProfileDto {
  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString({ message: 'Ingresá un nombre válido.' })
  @Length(1, 255, { message: 'El nombre debe tener entre 1 y 255 caracteres.' })
  name?: string;

  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => typeof value === 'string' ? value.trim().toLowerCase() : value)
  @IsEmail({}, { message: 'Ingresá un correo electrónico válido.' })
  @MaxLength(255, { message: 'El correo electrónico admite hasta 255 caracteres.' })
  email?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString({ message: 'Ingresá tu contraseña actual.' })
  @MaxLength(1024, { message: 'Ingresá una contraseña válida.' })
  currentPassword?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  removeAvatar?: boolean;
}
