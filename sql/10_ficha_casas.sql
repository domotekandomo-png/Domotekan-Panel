-- 10 · Ficha de cada casa y registro de cambios (2026-12-28)
-- Solo crea cosas nuevas: no modifica ni borra ninguna tabla existente.
-- El navegador no puede leer ni escribir en ellas: todo pasa por /api/casa-ficha.
-- NUNCA guardar contraseñas aquí. Se deshace con 10_deshacer.sql

begin;

create table if not exists public.casa_ficha (
  casa_id             uuid primary key references public.hardware_devices(id) on delete cascade,
  papeles_en          timestamptz,
  acceso_en           timestamptz,
  copia_en            timestamptz,
  restauracion_en     timestamptz,
  usuario_cliente_en  timestamptz,
  soporte_2fa_en      timestamptz,
  claves_gestor_en    timestamptz,
  acta_en             timestamptz,
  mantenimiento_hasta date,
  fase                text not null default 'resto'
                      check (fase in ('laboratorio', 'casa_ander', 'piloto', 'resto')),
  ha_version          text,
  ha_ultima           text,
  ultima_copia        timestamptz,
  acceso_remoto       boolean,
  comprobado_en       timestamptz,
  -- El acta solo se firma con todo lo anterior hecho
  constraint acta_al_final check (
    acta_en is null or (
      papeles_en is not null and acceso_en is not null and copia_en is not null and
      restauracion_en is not null and usuario_cliente_en is not null and
      soporte_2fa_en is not null and claves_gestor_en is not null))
);

-- Quién, qué y cuándo. El alta y la baja ya intentaban escribir aquí, pero no existía.
create table if not exists public.audit_log (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  user_email text,
  action     text not null,
  resource   text,
  detail     jsonb,
  ip         text
);
create index if not exists audit_log_resource on public.audit_log (resource, created_at desc);

create or replace function public.audit_log_no_se_toca()
returns trigger language plpgsql set search_path = ''
as $$ begin raise exception 'El registro no se puede modificar ni borrar'; end $$;

drop trigger if exists audit_log_bloqueo on public.audit_log;
create trigger audit_log_bloqueo before update or delete on public.audit_log
  for each row execute function public.audit_log_no_se_toca();

alter table public.casa_ficha enable row level security;
alter table public.audit_log  enable row level security;
revoke all on public.casa_ficha, public.audit_log from anon, authenticated;
revoke all on public.audit_log from service_role;
grant select, insert, update on public.casa_ficha to service_role;
grant select, insert on public.audit_log to service_role;

commit;

notify pgrst, 'reload schema';

-- Comprobación: deben salir 2 filas, con seguridad = true y permisos_navegador = 0
select c.relname as tabla, c.relrowsecurity as seguridad,
       (select count(*) from information_schema.role_table_grants g
        where g.table_schema = 'public' and g.table_name = c.relname
          and g.grantee in ('anon', 'authenticated')) as permisos_navegador
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname in ('casa_ficha', 'audit_log');
