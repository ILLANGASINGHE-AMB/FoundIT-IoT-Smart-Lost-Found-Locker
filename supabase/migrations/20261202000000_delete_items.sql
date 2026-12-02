-- ════════════════════════════════════════════════════════════════════════
-- Allow owners/finders (and admins) to delete their own active/cancelled
-- lost or found reports when no active/completed claims exist.
-- ════════════════════════════════════════════════════════════════════════

create or replace function public.delete_lost_item(p_item_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item public.lost_items;
  v_affected_found uuid[];
begin
  select * into v_item from public.lost_items where id = p_item_id for update;
  if v_item.id is null or not (v_item.user_id = auth.uid() or public.is_admin()) then
    raise exception 'Report not found.' using errcode = 'P0002';
  end if;

  if not public.is_admin() and v_item.status not in ('LOST', 'MATCHED', 'CANCELLED') then
    raise exception 'This report can no longer be deleted (status %).', v_item.status
      using errcode = '42501';
  end if;

  if exists (
    select 1 from public.claims
    where lost_item_id = p_item_id
      and status in ('PENDING', 'UNDER_REVIEW', 'APPROVED', 'COMPLETED')
  ) then
    raise exception 'Cannot delete a report that has an active or completed claim.'
      using errcode = '42501';
  end if;

  select coalesce(array_agg(distinct found_item_id), '{}')
    into v_affected_found
  from public.match_candidates
  where lost_item_id = p_item_id and status = 'OPEN';

  insert into public.audit_logs (user_id, action, entity_type, entity_id, metadata)
  values (
    auth.uid(),
    'DELETED_LOST_ITEM',
    'lost_item',
    v_item.id,
    jsonb_build_object('title', v_item.title, 'status', v_item.status)
  );

  delete from public.lost_items where id = p_item_id;

  -- Roll back any found items that no longer have an OPEN match candidate.
  if array_length(v_affected_found, 1) is not null then
    update public.found_items fi
    set status = case when fi.collection_point_id is null then 'FOUND' else 'IN_STORAGE' end
    where fi.id = any(v_affected_found)
      and fi.status = 'MATCHED'
      and not exists (
        select 1 from public.match_candidates mc
        where mc.found_item_id = fi.id and mc.status = 'OPEN'
      );
  end if;
end;
$$;

create or replace function public.delete_found_item(p_item_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item public.found_items;
  v_affected_lost uuid[];
begin
  select * into v_item from public.found_items where id = p_item_id for update;
  if v_item.id is null or not (v_item.finder_id = auth.uid() or public.is_admin()) then
    raise exception 'Report not found.' using errcode = 'P0002';
  end if;

  if not public.is_admin() and v_item.status not in ('FOUND', 'IN_STORAGE', 'MATCHED', 'CLOSED') then
    raise exception 'This report can no longer be deleted (status %).', v_item.status
      using errcode = '42501';
  end if;

  if exists (
    select 1 from public.claims
    where found_item_id = p_item_id
      and status in ('PENDING', 'UNDER_REVIEW', 'APPROVED', 'COMPLETED')
  ) then
    raise exception 'Cannot delete a report that has an active or completed claim.'
      using errcode = '42501';
  end if;

  select coalesce(array_agg(distinct lost_item_id), '{}')
    into v_affected_lost
  from public.match_candidates
  where found_item_id = p_item_id and status = 'OPEN';

  insert into public.audit_logs (user_id, action, entity_type, entity_id, metadata)
  values (
    auth.uid(),
    'DELETED_FOUND_ITEM',
    'found_item',
    v_item.id,
    jsonb_build_object('title', v_item.title, 'status', v_item.status)
  );

  delete from public.found_items where id = p_item_id;

  -- Roll back any lost items that no longer have an OPEN match candidate.
  if array_length(v_affected_lost, 1) is not null then
    update public.lost_items li
    set status = 'LOST'
    where li.id = any(v_affected_lost)
      and li.status = 'MATCHED'
      and not exists (
        select 1 from public.match_candidates mc
        where mc.lost_item_id = li.id and mc.status = 'OPEN'
      );
  end if;
end;
$$;

revoke execute on function public.delete_lost_item(uuid) from public, anon;
grant execute on function public.delete_lost_item(uuid) to authenticated;

revoke execute on function public.delete_found_item(uuid) from public, anon;
grant execute on function public.delete_found_item(uuid) to authenticated;
