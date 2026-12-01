-- GUARD version: sticker_submit rejects route 'cart' (no row) until the bundle ships.
-- sticker.html v4 backend (MINIMAL subset of 20261130230000_cart_serials-v4.sql). Only what the live sticker page calls.
-- * public.normalize_cart_serial(text): same definition and grants as the bundle (create or replace, so the bundle re-runs cleanly).
-- * sticker_claims.cart_number (nullable) + route check gains 'cart' and 'forgot'.
-- * sticker_admin.find_match / public.sticker_check / public.sticker_submit: new trailing p_cart_number; routes 'cart' and 'forgot'.
--   Route 'cart' returns no_match until public.carts and public.cart_flashes exist (to_regclass guard), so no cart tables are
--   created here. sticker_check only reads public.cart_windows on a cart match, which cannot happen before the bundle ships.
-- NOT included (kiosk / bundle only): carts, cart_windows, cart_flashes, check_cart, record_flash, finalize_cart_windows,
--   cart_payouts_due. The full bundle later drops and recreates these three functions without the guard.
-- Security: no new tables, policies or wide grants; functions stay SECURITY DEFINER with search_path ''; grants match today's.

create or replace function public.normalize_cart_serial(p text)
returns text
language sql
immutable
set search_path to ''
as $$
  select nullif(upper(regexp_replace(coalesce(p, ''), '[^A-Za-z0-9]', '', 'g')), '')
$$;
revoke all on function public.normalize_cart_serial(text) from public;
grant execute on function public.normalize_cart_serial(text) to anon, authenticated, service_role;

alter table public.sticker_claims add column if not exists cart_number text;
alter table public.sticker_claims drop constraint if exists sticker_claims_route_check;
alter table public.sticker_claims add constraint sticker_claims_route_check
  check (route = any (array['shop'::text, 'email'::text, 'cart'::text, 'forgot'::text]));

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

  elsif p_route = 'forgot' then
    -- v4 "I forgot my code": game + one of the listed stores + the email typed at the kiosk.
    -- Game + store alone can match many carts, so the kiosk email is required to narrow it to the buyer.
    if p_shop_key is null or p_game is null or p_kiosk_email is null or btrim(p_kiosk_email) = '' then return; end if;
    select s.store_email, s.display_name into v_store, shop_name
      from public.sticker_shops s where s.shop_key = p_shop_key and s.active;
    if v_store is null then return; end if;
    -- newest unclaimed print of that game, at that store, for that email
    select pl.id, pl.game_title into print_log_id, game_title
      from public.print_logs pl
     where lower(btrim(pl.game_title)) = lower(btrim(p_game))
       and lower(pl.store_email) = lower(v_store)
       and lower(pl.customer_email) = lower(btrim(p_kiosk_email))
       and not exists (select 1 from public.sticker_claims c
                        where c.print_log_id = pl.id and c.status <> 'Declined')
     order by pl.created_at desc
     limit 1;
    if print_log_id is not null then result := 'match'; return; end if;
    if exists (select 1 from public.print_logs pl
                where lower(btrim(pl.game_title)) = lower(btrim(p_game))
                  and lower(pl.store_email) = lower(v_store)
                  and lower(pl.customer_email) = lower(btrim(p_kiosk_email))) then
      result := 'already_claimed';
    end if;

  elsif p_route = 'cart' then
    v_cart := public.normalize_cart_serial(p_cart_number);
    -- Cart tables ship later with the full cart_serials bundle. Until then every code is no_match
    -- (plpgsql only resolves the statements below when they run, so they are never reached).
    if to_regclass('public.carts') is null or to_regclass('public.cart_flashes') is null then return; end if;
    if v_cart is null or not exists (select 1 from public.carts c where c.serial = v_cart) then return; end if;
    -- the print from the cart's most recent flash (a re-flash with another game is a new print)
    select pl.id, f.game_title, s.display_name into print_log_id, game_title, shop_name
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
declare m record; v_until date;
begin
  select * into m from sticker_admin.find_match(p_route, p_game, p_shop_key, p_bought_on, p_kiosk_email, p_cart_number);
  if p_route = 'cart' and m.result = 'match' then
    select w.exchange_until into v_until from public.cart_windows w
     where w.print_log_id = m.print_log_id and w.ends_at > now() limit 1;
  end if;
  return json_build_object('result', m.result, 'game', m.game_title, 'shop', m.shop_name, 'free_swaps_until', v_until);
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
  if p_route = 'cart' then return json_build_object('ok', false, 'status', 'invalid'); end if; -- no cart claims until the cart_serials bundle ships

  -- basic validation (the page checks too)
  v_state := upper(btrim(coalesce(p_state,'')));
  if coalesce(p_route,'') not in ('shop','email','cart','forgot')
     or (p_route = 'cart' and (v_cart is null or length(p_cart_number) > 40))
     or (p_route = 'forgot' and (coalesce(btrim(p_game),'') = '' or length(p_game) > 200
                                 or coalesce(btrim(p_shop_key),'') = '' or length(p_shop_key) > 100
                                 or coalesce(btrim(p_kiosk_email),'') !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'
                                 or length(p_kiosk_email) > 200))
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
