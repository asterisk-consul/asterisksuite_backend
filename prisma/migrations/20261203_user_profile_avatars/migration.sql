-- Aplicar en la base central que contiene los usuarios de la plataforma.
CREATE TABLE IF NOT EXISTS "public"."user_profile_avatars" (
    "user_id" UUID NOT NULL PRIMARY KEY REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "revision" UUID NOT NULL UNIQUE,
    "image" BYTEA NOT NULL
);
