-- Phase 14: "Paid on" date for a collection (the day the customer really paid). Nothing is deleted.
-- Run on STAGING first. Safe to run twice.
alter table public.gm_accounts_collections add column if not exists paid_on date;

create table if not exists public.gm_accounts_collection_paid_on_log (
 id uuid primary key default gen_random_uuid(),
 collection_id uuid not null references public.gm_accounts_collections(id) on delete cascade,
 old_paid_on date, new_paid_on date not null,
 changed_by text not null, changed_at timestamptz not null default now()
);
alter table public.gm_accounts_collection_paid_on_log enable row level security;

create or replace function public.gm_accounts_set_collection_paid_on(
 p_collection_id uuid, p_paid_on date, p_changed_by text
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v gm_accounts_collections%rowtype; v_bill date;
begin
 if p_paid_on is null or coalesce(trim(p_changed_by),'')='' then raise exception 'Paid on date and user are required'; end if;
 if p_paid_on > (now() at time zone 'Asia/Kolkata')::date then raise exception 'Paid on cannot be in the future'; end if;
 select * into v from gm_accounts_collections where id=p_collection_id for update;
 if not found then raise exception 'Collection not found'; end if;
 select max(i.invoice_date) into v_bill from gm_accounts_collection_allocations a join gm_accounts_invoices i on i.id=a.invoice_id where a.collection_id=v.id;
 if v_bill is not null and p_paid_on < v_bill then raise exception 'Paid on cannot be before the bill date (%)', v_bill; end if;
 insert into gm_accounts_collection_paid_on_log(collection_id,old_paid_on,new_paid_on,changed_by) values(v.id,v.paid_on,p_paid_on,trim(p_changed_by));
 update gm_accounts_collections set paid_on=p_paid_on where id=v.id;
 return jsonb_build_object('ok',true,'paidOn',p_paid_on);
end; $$;

revoke all on function public.gm_accounts_set_collection_paid_on(uuid,date,text) from public,anon,authenticated;
grant execute on function public.gm_accounts_set_collection_paid_on(uuid,date,text) to service_role;
