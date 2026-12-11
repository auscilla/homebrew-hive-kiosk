-- Kiosk tap tracking: new table, insert-only RPC for the kiosk (anon), daily-counts view.
-- Touches no existing table, policy, RLS setting, function or key.

create table if not exists public.kiosk_events (
  id bigserial primary key,
  event_type text not null check (event_type in ('home_tap', 'game_tap')),
  game_id text null check (game_id is null or char_length(game_id) <= 80),
  created_at timestamptz not null default now()
);
create index if not exists kiosk_events_created_at_idx on public.kiosk_events (created_at);

alter table public.kiosk_events enable row level security;
revoke all on table public.kiosk_events from anon, authenticated;
revoke all on sequence public.kiosk_events_id_seq from anon, authenticated;

create or replace function public.log_kiosk_event(p_event_type text, p_game_id text default null)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  if p_event_type is null or p_event_type not in ('home_tap', 'game_tap') then
    return;
  end if;
  insert into public.kiosk_events (event_type, game_id)
  values (p_event_type, nullif(left(btrim(coalesce(p_game_id, '')), 80), ''));
end;
$$;

revoke all on function public.log_kiosk_event(text, text) from public;
grant execute on function public.log_kiosk_event(text, text) to anon, authenticated, service_role;

create or replace view public.kiosk_tap_daily
with (security_invoker = true) as
select (created_at at time zone 'America/New_York')::date as day,
       event_type,
       game_id,
       count(*) as taps
from public.kiosk_events
group by 1, 2, 3;

revoke all on public.kiosk_tap_daily from anon, authenticated;
