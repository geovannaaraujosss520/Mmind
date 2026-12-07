-- Insight SSS · colaborador do franqueado
-- Novo papel "colaborador": vê só as lojas marcadas e só as telas liberadas em "modulos".
-- A franqueadora cria o acesso (tela Usuários); o franqueado escolhe as telas (tela Meus colaboradores).
-- Supabase → SQL Editor → New query → cole → Run. Pode rodar mais de uma vez.

alter table public.usuarios_painel add column if not exists modulos text[] not null default '{}';

alter table public.usuarios_painel drop constraint if exists usuarios_painel_papel_check;
alter table public.usuarios_painel add constraint usuarios_painel_papel_check
  check (papel in ('admin', 'equipe', 'franqueado', 'colaborador'));
