-- Phase 13: the newest bill photo is saved on the invoice; every earlier photo is kept in history (nothing is deleted).
-- Run on STAGING first. Safe to run twice.

create table if not exists public.gm_accounts_invoice_photos (
 id uuid primary key default gen_random_uuid(),
 invoice_id uuid not null references public.gm_accounts_invoices(id) on delete cascade,
 old_path text not null, new_path text not null,
 changed_by text not null, changed_at timestamptz not null default now()
);
alter table public.gm_accounts_invoice_photos enable row level security;
create index if not exists gm_accounts_invoice_photos_invoice_idx on public.gm_accounts_invoice_photos(invoice_id, changed_at desc);

create or replace function public.gm_accounts_set_invoice_photo(
 p_invoice_id uuid, p_evidence_path text, p_changed_by text
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v gm_accounts_invoices%rowtype;
begin
 if coalesce(trim(p_evidence_path),'')='' or coalesce(trim(p_changed_by),'')='' then raise exception 'Bill photo and user are required'; end if;
 select * into v from gm_accounts_invoices where id=p_invoice_id for update;
 if not found then raise exception 'Invoice not found'; end if;
 if v.evidence_path = trim(p_evidence_path) then return jsonb_build_object('changed',false); end if;
 insert into gm_accounts_invoice_photos(invoice_id,old_path,new_path,changed_by) values(v.id,v.evidence_path,trim(p_evidence_path),trim(p_changed_by));
 update gm_accounts_invoices set evidence_path=trim(p_evidence_path) where id=v.id;
 return jsonb_build_object('changed',true,'old_path',v.evidence_path,'new_path',trim(p_evidence_path));
end; $$;

revoke all on function public.gm_accounts_set_invoice_photo(uuid,text,text) from public,anon,authenticated;
grant execute on function public.gm_accounts_set_invoice_photo(uuid,text,text) to service_role;
