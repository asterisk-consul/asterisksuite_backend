CREATE TABLE public.user_interface_guides (
  user_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  resolution VARCHAR(20) NOT NULL CHECK (resolution IN ('completed', 'dismissed')),
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
