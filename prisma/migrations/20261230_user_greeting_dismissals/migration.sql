-- Solo en la base pública de identidad, compartida entre empresas.
CREATE TABLE IF NOT EXISTS public.user_greeting_dismissals (
  year SMALLINT NOT NULL,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  PRIMARY KEY (year, user_id)
);
