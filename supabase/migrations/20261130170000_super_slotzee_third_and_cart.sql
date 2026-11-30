-- Aaron, Nov 30: Super Slotzee to 3rd on All Games (games at 3..35 move down one),
-- and its kiosk image becomes the Hive gray cartridge art like every other game.
-- Apply only after the site PR with cart-super-slotzee.png is live on homebrewhive.com.
-- UPDATE only: games has no Zapier trigger on UPDATE; games_set_slug keeps existing slugs.
begin;
update public.games set sort_order = sort_order + 1
  where sort_order >= 3 and sort_order < (select sort_order from public.games where id = 'super-slotzee');
update public.games set sort_order = 3,
  image_url = 'https://homebrewhive.com/cart-super-slotzee.png'
  where id = 'super-slotzee';
commit;
