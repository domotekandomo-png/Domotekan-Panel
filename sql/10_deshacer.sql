-- Deshace 10_ficha_casas.sql. OJO: borra las fichas y el registro guardados.
begin;
drop table if exists public.casa_ficha;
drop table if exists public.audit_log;
drop function if exists public.audit_log_no_se_toca();
commit;
notify pgrst, 'reload schema';
