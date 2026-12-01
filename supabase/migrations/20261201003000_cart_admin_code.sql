-- cart admin code (Aaron, Nov 30): one admin/test code passes the kiosk cart screen and the sticker page cart route,
-- for any game, and never counts as a buyer cart. Builds on live cart_serials_v5 (20261201002942).
-- * The code itself is NOT in this file or any public JS: only its sha256 is stored, in sticker_admin.admin_codes
--   (schema not exposed to the API, RLS on, no anon/authenticated grants). Checked server-side by sticker_admin.is_admin_code.
-- * check_cart: known = true for the admin code; new column is_admin.
-- * record_flash: admin code => no print_logs row (no invoice webhook, no buyer-email trigger), no cart_windows/cart_flashes
--   rows; returns print_log_id null, flash_kind 'admin'. (Choice: skip logging, since print_logs has no test/admin column.)
-- * sticker_check (route cart): admin code => result 'match', game 'Admin test', admin true.
-- * sticker_submit (route cart): admin code => ok/received, admin true, and NO sticker_claims row.
-- Same signatures as live except check_cart (one added output column; dropped and recreated with the same grants).

create table if not exists sticker_admin.admin_codes (
  code_hash   text primary key check (code_hash ~ '^[0-9a-f]{64}$'),
  label       text not null,
  created_at  timestamptz not null default now()
);
alter table sticker_admin.admin_codes enable row level security;
revoke all on table sticker_admin.admin_codes from public, anon, authenticated;
insert into sticker_admin.admin_codes (code_hash, label)
values ('d7da6caa27948d250f1ea385bf587f9d348c7334b23fa1766016b503572a73a8', 'Aaron admin/test cart code')
on conflict (code_hash) do nothing;

create or replace function sticker_admin.is_admin_code(p text)
returns boolean
language sql
stable security definer
set search_path to ''
as $$
  select coalesce(exists (
    select 1 from sticker_admin.admin_codes a
     where a.code_hash = encode(sha256(convert_to(public.normalize_cart_serial(p), 'UTF8')), 'hex')
  ), false)
$$;
revoke all on function sticker_admin.is_admin_code(text) from public, anon, authenticated;

drop function if exists public.check_cart(text, text);
create function public.check_cart(p_serial text, p_game_id text default null)
returns table (known boolean, flash_count int, free_swaps_until date, is_admin boolean)
language sql
stable security definer
set search_path to ''
as $$
  select exists (select 1 from public.carts c where c.serial = public.normalize_cart_serial(p_serial))
           or sticker_admin.is_admin_code(p_serial),
         (select count(*)::int from public.cart_flashes f where f.serial = public.normalize_cart_serial(p_serial)),
         (select w.exchange_until from public.cart_windows w
           where w.serial = public.normalize_cart_serial(p_serial) and w.ends_at > now()
           order by w.window_no desc limit 1),
         sticker_admin.is_admin_code(p_serial)
$$;

revoke all on function public.check_cart(text, text) from public;
grant execute on function public.check_cart(text, text) to anon, authenticated, service_role;

create or replace function public.record_flash(p_serial text, p_game_id text, p_store_email text)
returns table (print_log_id bigint, flash_kind text, is_billable boolean, free_swaps_until date)
language plpgsql
security definer
set search_path to ''
as $function$
declare v_serial text; v_title text; v_win public.cart_windows%rowtype; v_last text; v_kind text;
        v_id bigint; v_day date;
begin
  v_serial := public.normalize_cart_serial(p_serial);
  -- Admin/test code: never a sale. No print_logs row (so no invoice webhook and no buyer email), no window, no flash row.
  if sticker_admin.is_admin_code(v_serial) then
    return query select null::bigint, 'admin'::text, false, null::date;
    return;
  end if;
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

  -- the cart's current window, if it is still inside its free-swap period
  select * into v_win from public.cart_windows w
   where w.serial = v_serial and w.ends_at > now()
   order by w.window_no desc limit 1;

  if v_win.id is null then
    -- a sale: first flash ever, or (proposed rule) the first flash after the last window ended
    insert into public.print_logs (store_email, game_title)
    values (p_store_email, v_title)
    returning id into v_id;
    v_day := (now() at time zone 'America/New_York')::date;
    insert into public.cart_windows (serial, window_no, opened_at, exchange_until, ends_at, print_log_id, store_email)
    values (v_serial,
            coalesce((select max(w.window_no) from public.cart_windows w where w.serial = v_serial), 0) + 1,
            now(), v_day + 30, ((v_day + 31)::timestamp at time zone 'America/New_York'), v_id, p_store_email)
    returning * into v_win;
    v_kind := 'sale';
  else
    -- a free swap inside the window: no print_logs row, so no invoice line and no Hive print alert
    select f.game_id into v_last from public.cart_flashes f
     where f.window_id = v_win.id order by f.created_at desc, f.id desc limit 1;
    v_kind := case when v_last = p_game_id then 'same_game' else 'swap' end;
    v_id := v_win.print_log_id;
  end if;

  insert into public.cart_flashes (serial, window_id, game_id, game_title, store_email, print_log_id, flash_kind, is_billable)
  values (v_serial, v_win.id, p_game_id, v_title, p_store_email, v_id, v_kind, v_kind = 'sale');

  return query select v_id, v_kind, v_kind = 'sale', v_win.exchange_until;
end $function$;


create or replace function public.sticker_check(p_route text, p_game text default null, p_shop_key text default null,
  p_bought_on date default null, p_kiosk_email text default null, p_cart_number text default null)
returns json
language plpgsql
stable security definer
set search_path to ''
as $function$
declare m record; v_until date;
begin
  -- Admin/test code (Aaron): passes the cart route, flagged admin; nothing is ever saved for it.
  if p_route = 'cart' and sticker_admin.is_admin_code(p_cart_number) then
    return json_build_object('result', 'match', 'game', 'Admin test', 'shop', null, 'free_swaps_until', null, 'admin', true);
  end if;
  select * into m from sticker_admin.find_match(p_route, p_game, p_shop_key, p_bought_on, p_kiosk_email, p_cart_number);
  if p_route = 'cart' and m.result = 'match' then
    select w.exchange_until into v_until from public.cart_windows w
     where w.print_log_id = m.print_log_id and w.ends_at > now() limit 1;
  end if;
  return json_build_object('result', m.result, 'game', m.game_title, 'shop', m.shop_name, 'free_swaps_until', v_until);
end $function$;


create or replace function public.sticker_submit(p_route text, p_game text default null, p_shop_key text default null,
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
  -- Admin/test code: report success but save NO sticker_claims row (no claim, no status-change emails).
  if p_route = 'cart' and sticker_admin.is_admin_code(v_cart) then
    return json_build_object('ok', true, 'status', 'received', 'admin', true);
  end if;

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


