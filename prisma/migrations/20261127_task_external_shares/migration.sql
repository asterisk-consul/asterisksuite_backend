BEGIN;

CREATE TABLE IF NOT EXISTS public.task_external_shares (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  recipient_company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  source_task_id UUID NOT NULL,
  source_party_id UUID NOT NULL,
  include_subtasks BOOLEAN NOT NULL DEFAULT TRUE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT task_external_shares_owner_recipient_task_key UNIQUE (owner_company_id, recipient_company_id, source_task_id)
);

CREATE INDEX IF NOT EXISTS task_external_shares_owner_task_active_idx
  ON public.task_external_shares(owner_company_id, source_task_id, active);
CREATE INDEX IF NOT EXISTS task_external_shares_recipient_active_updated_idx
  ON public.task_external_shares(recipient_company_id, active, updated_at);

CREATE TABLE IF NOT EXISTS public.task_external_share_users (
  share_id UUID NOT NULL REFERENCES public.task_external_shares(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT task_external_share_users_pkey PRIMARY KEY (share_id, user_id)
);

CREATE INDEX IF NOT EXISTS task_external_share_users_user_share_idx
  ON public.task_external_share_users(user_id, share_id);

COMMIT;
