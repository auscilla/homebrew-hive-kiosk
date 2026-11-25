-- 001 cart serials: the number on the back of each Hive cart (kiosk PR #15 + sticker.html 'cart' route).
-- NOT APPLIED. Ship order: this migration, then sticker.html, then the kiosk (flag still off until carts is seeded).
--
-- * public.normalize_cart_serial(text): uppercase, keep only A-Z and 0-9 (same rule as app.js normalizeCartSerial).
-- * public.carts: the official list of cart numbers. Ships EMPTY; seeded later from Aaron's list.
--   Only serials listed here pass check_cart.
-- * public.cart_flashes: one row per kiosk flash on a serial, linked to the print_logs row it created.
-- * check_cart(p_serial, p_game_id)                  -> (known boolean, flash_count int)
-- * record_flash(p_serial, p_game_id, p_store_email) -> (print_log_id bigint, flash_kind text, is_billable boolean)
--   Inserts print_logs exactly like the kiosk does today (store_email, game_title), so the existing
--   invoice webhook and every print_logs trigger fire unchanged, then records the cart_flashes row.
--   flash_kind: 'first' (first flash on this cart), 'same_game' (re-flash of the cart's last game),
--   'new_game' (different game). is_billable is TRUE for every flash, same as today's billing;
--   change it only on Aaron's word.
-- * Sticker page: find_match / sticker_check / sticker_submit get p_cart_number (route 'cart'), which looks up the
--   cart's latest flash and reuses the one-claim-per-print already_claimed rule.
-- Security: both new tables have RLS on, no policies, and no grants to anon/authenticated (only these
-- SECURITY DEFINER functions with search_path '' touch them). Same callers as the existing RPCs.

create or replace function public.normalize_cart_serial(p text)
returns text
language sql
immutable
set search_path to ''
as $$
  select nullif(upper(regexp_replace(coalesce(p, ''), '[^A-Za-z0-9]', '', 'g')), '')
$$;

create table if not exists public.carts (
  serial      text primary key check (serial = public.normalize_cart_serial(serial) and length(serial) <= 32),
  created_at  timestamptz not null default now(),
  note        text
);
alter table public.carts enable row level security;
revoke all on table public.carts from anon, authenticated;
comment on table public.carts is 'Official Hive cart numbers (back-of-cart sticker). Only these pass check_cart. Seed from Aaron''s list.';

create table if not exists public.cart_flashes (
  id            bigint generated always as identity primary key,
  created_at    timestamptz not null default now(),
  serial        text not null references public.carts(serial) on update cascade,
  game_id       text not null,
  game_title    text not null,
  store_email   text not null,
  print_log_id  bigint references public.print_logs(id) on delete set null,
  flash_kind    text not null check (flash_kind in ('first','same_game','new_game')),
  is_billable   boolean not null default true
);
alter table public.cart_flashes enable row level security;
revoke all on table public.cart_flashes from anon, authenticated;
create index if not exists cart_flashes_serial_created_idx on public.cart_flashes (serial, created_at desc);
create index if not exists cart_flashes_print_log_idx on public.cart_flashes (print_log_id);

-- Seed template (run later with Aaron's official list; normalize first):
-- insert into public.carts (serial)
-- select public.normalize_cart_serial(s) from unnest(array['HIVE-0001','HIVE-0002']) as s
-- on conflict do nothing;

create or replace function public.check_cart(p_serial text, p_game_id text default null)
returns table (known boolean, flash_count int)
language sql
stable security definer
set search_path to ''
as $$
  select exists (select 1 from public.carts c where c.serial = public.normalize_cart_serial(p_serial)),
         (select count(*)::int from public.cart_flashes f where f.serial = public.normalize_cart_serial(p_serial))
$$;

create or replace function public.record_flash(p_serial text, p_game_id text, p_store_email text)
returns table (print_log_id bigint, flash_kind text, is_billable boolean)
language plpgsql
security definer
set search_path to ''
as $function$
declare v_serial text; v_title text; v_last text; v_kind text; v_id bigint;
begin
  v_serial := public.normalize_cart_serial(p_serial);
  if v_serial is null or not exists (select 1 from public.carts c where c.serial = v_serial) then
    raise exception 'unknown cart' using errcode = '22023';
  end if;
  if coalesce(btrim(p_store_email), '') = '' or length(p_store_email) > 254 then
    raise exception 'missing store' using errcode = '22023';
  end if;
  select g.title into v_title from public.games g where g.id = p_game_id;
  if v_title is null then
    raise exception 'unknown game' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('record_flash:' || v_serial));
  select f.game_id into v_last from public.cart_flashes f
   where f.serial = v_serial order by f.created_at desc, f.id desc limit 1;
  v_kind := case when v_last is null then 'first' when v_last = p_game_id then 'same_game' else 'new_game' end;

  -- same row the kiosk writes today, so invoice hooks behave the same
  insert into public.print_logs (store_email, game_title)
  values (p_store_email, v_title)
  returning id into v_id;

  insert into public.cart_flashes (serial, game_id, game_title, store_email, print_log_id, flash_kind, is_billable)
  values (v_serial, p_game_id, v_title, p_store_email, v_id, v_kind, true);

  return query select v_id, v_kind, true;
end $function$;

revoke all on function public.normalize_cart_serial(text) from public;
revoke all on function public.check_cart(text, text) from public;
revoke all on function public.record_flash(text, text, text) from public;
grant execute on function public.normalize_cart_serial(text) to anon, authenticated, service_role;
grant execute on function public.check_cart(text, text) to anon, authenticated, service_role;
grant execute on function public.record_flash(text, text, text) to anon, authenticated, service_role;

alter table public.sticker_claims add column if not exists cart_number text;
alter table public.sticker_claims drop constraint if exists sticker_claims_route_check;
alter table public.sticker_claims add constraint sticker_claims_route_check
  check (route = any (array['shop'::text, 'email'::text, 'cart'::text]));

-- Signatures change (new trailing p_cart_number), so drop the old ones first.
drop function if exists public.sticker_check(text, text, text, date, text);
drop function if exists public.sticker_submit(text, text, text, date, text, text, text, text, text, text, text, text, text, text);
drop function if exists sticker_admin.find_match(text, text, text, date, text);
-- (and the new signatures, so the file can be re-run safely)
drop function if exists public.sticker_check(text, text, text, date, text, text);
drop function if exists public.sticker_submit(text, text, text, date, text, text, text, text, text, text, text, text, text, text, text);
drop function if exists sticker_admin.find_match(text, text, text, date, text, text);

create function sticker_admin.find_match(p_route text, p_game text, p_shop_key text, p_bought_on date,
  p_kiosk_email text, p_cart_number text default null,
  out result text, out print_log_id bigint, out game_title text, out shop_name text)
returns record
language plpgsql
stable security definer
set search_path to ''
as $function$
declare v_store text; v_any_claimed boolean; v_cart text;
begin
  result := 'no_match';
  if p_route = 'shop' then
    if p_shop_key is null or p_shop_key = 'not_listed' then
      result := 'shop_not_listed'; return;
    end if;
    select s.store_email, s.display_name into v_store, shop_name
      from public.sticker_shops s where s.shop_key = p_shop_key and s.active;
    if v_store is null or p_game is null or p_bought_on is null then return; end if;

    -- closest unclaimed print of that game at that shop within +/- 3 days (Eastern dates)
    select pl.id, pl.game_title into print_log_id, game_title
      from public.print_logs pl
     where lower(btrim(pl.game_title)) = lower(btrim(p_game))
       and lower(pl.store_email) = lower(v_store)
       and (pl.created_at at time zone 'America/New_York')::date between p_bought_on - 3 and p_bought_on + 3
       and not exists (select 1 from public.sticker_claims c
                        where c.print_log_id = pl.id and c.status <> 'Declined')
     order by abs((pl.created_at at time zone 'America/New_York')::date - p_bought_on), pl.created_at
     limit 1;
    if print_log_id is not null then result := 'match'; return; end if;

    -- was there a print in the window that is already claimed?
    select exists (select 1 from public.print_logs pl
                    where lower(btrim(pl.game_title)) = lower(btrim(p_game))
                      and lower(pl.store_email) = lower(v_store)
                      and (pl.created_at at time zone 'America/New_York')::date between p_bought_on - 3 and p_bought_on + 3)
      into v_any_claimed;
    if v_any_claimed then result := 'already_claimed'; end if;

  elsif p_route = 'email' then
    if p_kiosk_email is null or btrim(p_kiosk_email) = '' then return; end if;
    select pl.id, pl.game_title, s.display_name into print_log_id, game_title, shop_name
      from public.print_logs pl
      left join public.sticker_shops s on lower(s.store_email) = lower(pl.store_email)
     where lower(pl.customer_email) = lower(btrim(p_kiosk_email))
       and not exists (select 1 from public.sticker_claims c
                        where c.print_log_id = pl.id and c.status <> 'Declined')
     order by pl.created_at
     limit 1;
    if print_log_id is not null then result := 'match'; return; end if;
    if exists (select 1 from public.print_logs pl
                where lower(pl.customer_email) = lower(btrim(p_kiosk_email))) then
      result := 'already_claimed';
    end if;

  elsif p_route = 'cart' then
    v_cart := public.normalize_cart_serial(p_cart_number);
    if v_cart is null or not exists (select 1 from public.carts c where c.serial = v_cart) then return; end if;
    -- the print from the cart's most recent flash (a re-flash with another game is a new print)
    select pl.id, pl.game_title, s.display_name into print_log_id, game_title, shop_name
      from public.cart_flashes f
      join public.print_logs pl on pl.id = f.print_log_id
      left join public.sticker_shops s on lower(s.store_email) = lower(pl.store_email)
     where f.serial = v_cart
     order by f.created_at desc, f.id desc
     limit 1;
    if print_log_id is null then return; end if;
    -- same one-claim-per-print rule as the other routes
    if exists (select 1 from public.sticker_claims c
                where c.print_log_id = find_match.print_log_id and c.status <> 'Declined') then
      result := 'already_claimed';
      print_log_id := null;
      return;
    end if;
    result := 'match';
  end if;
end $function$;
revoke all on function sticker_admin.find_match(text, text, text, date, text, text) from public, anon, authenticated;

create function public.sticker_check(p_route text, p_game text default null, p_shop_key text default null,
  p_bought_on date default null, p_kiosk_email text default null, p_cart_number text default null)
returns json
language plpgsql
stable security definer
set search_path to ''
as $function$
declare m record;
begin
  select * into m from sticker_admin.find_match(p_route, p_game, p_shop_key, p_bought_on, p_kiosk_email, p_cart_number);
  return json_build_object('result', m.result, 'game', m.game_title, 'shop', m.shop_name);
end $function$;

create function public.sticker_submit(p_route text, p_game text default null, p_shop_key text default null,
  p_bought_on date default null, p_kiosk_email text default null, p_name text default null,
  p_email text default null, p_street text default null, p_apt text default null, p_city text default null,
  p_state text default null, p_zip text default null, p_note text default null, p_trap text default null,
  p_cart_number text default null)
returns json
language plpgsql
security definer
set search_path to ''
as $function$
declare
  m record; v_status text; v_reason text; v_hash text; v_ip text; v_state text; v_cart text;
  v_daily_cap constant int := 25;
  v_household_max constant int := 3;
begin
  -- spam trap: bots fill the hidden field; pretend success, save nothing
  if coalesce(btrim(p_trap), '') <> '' then
    return json_build_object('ok', true, 'status', 'received');
  end if;

  v_cart := public.normalize_cart_serial(p_cart_number);

  -- basic validation (the page checks too)
  v_state := upper(btrim(coalesce(p_state,'')));
  if coalesce(p_route,'') not in ('shop','email','cart')
     or (p_route = 'cart' and (v_cart is null or length(p_cart_number) > 40))
     or coalesce(btrim(p_name),'') = '' or length(p_name) > 120
     or coalesce(btrim(p_email),'') !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(p_email) > 200
     or coalesce(btrim(p_street),'') = '' or length(p_street) > 200
     or length(coalesce(p_apt,'')) > 60
     or coalesce(btrim(p_city),'') = '' or length(p_city) > 100
     or v_state not in ('AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA',
                        'KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM',
                        'NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA',
                        'WV','WI','WY')
     or coalesce(btrim(p_zip),'') !~ '^\d{5}(-\d{4})?$'
     or length(coalesce(p_note,'')) > 1000 then
    return json_build_object('ok', false, 'status', 'invalid');
  end if;

  -- One submit at a time, so the caps and the one-claim-per-cart check
  -- cannot be raced by parallel requests (lock is released at commit).
  perform pg_advisory_xact_lock(hashtext('sticker_submit'));

  -- site-wide daily cap (25 claims per rolling 24 h; the 26th is refused)
  if (select count(*) from public.sticker_claims where created_at > now() - interval '24 hours') >= v_daily_cap then
    return json_build_object('ok', false, 'status', 'busy');
  end if;

  -- per-visitor cap: 3 claims per 24 h from the same visitor IP (hashed); the 4th is refused
  v_ip := sticker_admin.request_ip_hash();
  if v_ip is not null and (select count(*) from public.sticker_claims
                            where ip_hash = v_ip and created_at > now() - interval '24 hours') >= 3 then
    return json_build_object('ok', false, 'status', 'busy');
  end if;

  -- server-side re-match
  select * into m from sticker_admin.find_match(p_route, p_game, p_shop_key, p_bought_on, p_kiosk_email, p_cart_number);
  if m.result = 'match' then
    v_status := 'Matched';
  else
    v_status := 'Needs Review'; v_reason := m.result;   -- no_match / shop_not_listed / already_claimed
  end if;

  -- household limit: max 3 per normalized address per 90 days; the 4th goes to review, not refused
  v_hash := sticker_admin.household_hash(p_street, p_apt, p_zip);
  if (select count(*) from public.sticker_claims
       where household_hash = v_hash and status <> 'Declined'
         and created_at > now() - interval '90 days') >= v_household_max then
    v_status := 'Needs Review'; v_reason := 'household_limit';
  end if;

  begin
    insert into public.sticker_claims (route, game_title, shop_key, bought_on, kiosk_email, cart_number, print_log_id,
      name, email, address_street, address_apt, address_city, address_state, address_zip,
      household_hash, note, review_reason, status, ip_hash)
    values (p_route, coalesce(m.game_title, p_game), nullif(p_shop_key,'not_listed'), p_bought_on,
      nullif(btrim(p_kiosk_email),''), v_cart,
      case when v_status = 'Matched' then m.print_log_id end,
      btrim(p_name), lower(btrim(p_email)), btrim(p_street), nullif(btrim(p_apt),''), btrim(p_city),
      v_state, btrim(p_zip), v_hash, nullif(btrim(p_note),''), v_reason, v_status, v_ip);
  exception when unique_violation then
    -- someone claimed the same cart a moment earlier: save for review instead
    insert into public.sticker_claims (route, game_title, shop_key, bought_on, kiosk_email, cart_number,
      name, email, address_street, address_apt, address_city, address_state, address_zip,
      household_hash, note, review_reason, status, ip_hash)
    values (p_route, coalesce(m.game_title, p_game), nullif(p_shop_key,'not_listed'), p_bought_on,
      nullif(btrim(p_kiosk_email),''), v_cart,
      btrim(p_name), lower(btrim(p_email)), btrim(p_street), nullif(btrim(p_apt),''), btrim(p_city),
      v_state, btrim(p_zip), v_hash, nullif(btrim(p_note),''), 'already_claimed', 'Needs Review', v_ip);
    v_status := 'Needs Review';
  end;

  -- page shows the same "You're all set!" either way; status is for Aaron
  return json_build_object('ok', true, 'status', 'received');
end $function$;

-- Same callers as before (the sticker page calls these with the public key).
revoke all on function public.sticker_check(text, text, text, date, text, text) from public;
revoke all on function public.sticker_submit(text, text, text, date, text, text, text, text, text, text, text, text, text, text, text) from public;
grant execute on function public.sticker_check(text, text, text, date, text, text) to anon, authenticated, service_role;
grant execute on function public.sticker_submit(text, text, text, date, text, text, text, text, text, text, text, text, text, text, text) to anon, authenticated, service_role;