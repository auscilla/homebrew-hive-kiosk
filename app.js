const SUPABASE_URL = 'https://tskbfytfjsiavwysecuk.supabase.co';
const SUPABASE_KEY = 'sb_publishable_I27CpcilWluOjUSSb6y_pQ_t9ylEjmB';
const supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

// Cache-busting: local images built in JS carry the same ?v= token as index.html's images.
const ASSET_VERSION = '23';
// The version this app.js was loaded as (from its own <script src="app.js?v=...">).
const RUNNING_APP_VERSION = (() => {
  try { return new URL(document.currentScript.src).searchParams.get('v'); } catch (e) { return null; }
})();

let GAMES_DATA = [];

// Tap tracking (fire-and-forget): never awaited, never throws, ~2s timeout, errors swallowed.
function logKioskEvent(eventType, gameId) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch (e) {} }, 2000);
    fetch(SUPABASE_URL + '/rest/v1/rpc/log_kiosk_event', {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ p_event_type: eventType, p_game_id: gameId == null ? null : String(gameId) }),
      keepalive: true,
      signal: controller.signal
    }).then(() => {}, () => {}).then(() => clearTimeout(timer));
  } catch (e) {
    // never let tap logging affect the kiosk
  }
}
let currentUser = null; // Gamer session
const DEFAULT_STORE_EMAIL = 'aaron@uscilla.com';
let currentStoreEmail = localStorage.getItem('kiosk_store_email') || DEFAULT_STORE_EMAIL;
let selectedGameForWishlist = null;
let currentCategory = 'all';
const TERMS_VERSION = '2026-11-15'; // bump when the Homebrew Hive Terms text changes
const ROWS_PER_PAGE = 4;     // 4 rows of big carts per page
const COLUMNS_PER_PAGE = 3;  // matches grid-cols-3 on #game-grid
const GAMES_PER_PAGE = ROWS_PER_PAGE * COLUMNS_PER_PAGE;
let filteredGames = [];
let currentPage = 0;
let labelEmailSubmitted = false;
let lastPrintLogId = null;
let pendingCustomerEmail = null; // email typed before the print log id came back
let emailSaveState = 'none';     // none | pending | saved | failed: drives the honest success copy
let printLogSeq = 0;              // bumps per print and on return home, so a late reply never lands on the next cart
const PRINT_LOG_WAIT_MS = 3000;   // longest the success screen waits on Supabase after a good flash
const FLASH_CLIENT_TIMEOUT_MS = 155000; // a bit longer than the bridge's 150 s FlashGBX timeout (4 MB ROMs)

// CART SERIALS (ON by default since Nov 30, Aaron's go). The customer types the number on the back
// of the cart before flashing, and billing goes through record_flash: the cart's first flash is the
// sale (one print_logs row), and re-flashes for 30 days after it are free swaps (no print_logs row).
// The success screen shows the free-swap deadline. Aaron's admin/test code is checked server-side
// (check_cart is_admin; never in this file): it passes this screen for any game, and record_flash logs
// nothing for it (no print_logs row, so no invoice and no buyer email). Staff can turn the screen off
// on one kiosk with localStorage.setItem('kiosk_cart_serials', 'off') (removeItem turns it back on).
// Live SQL: sticker_v4_minimal + cart_serials_v5 + cart_admin_code (Nov 30).
const CART_SERIALS_ENABLED = localStorage.getItem('kiosk_cart_serials') !== 'off';
const CART_SERIAL_MAX_MISSES = 3;
let currentCartSerial = null;     // normalized serial checked for this print
let cartSerialMisses = 0;
let pinStepShownAt = 0;           // ignore the second half of a double tap on NEXT landing on the PIN step buttons
const pinStepJustOpened = () => Date.now() - pinStepShownAt < 600;

// Lightbox variables
let currentLightboxImages = [];
let currentLightboxIndex = 0;

/* ==================== HELPER: URL & VIDEO FORMATTERS ==================== */

function formatImageUrl(url) {
  if (!url) return '';
  const driveMatch = url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (driveMatch && driveMatch[1]) {
    return `https://lh3.googleusercontent.com/d/${driveMatch[1]}`;
  }
  return url;
}

function getYouTubeEmbedUrl(url) {
  if (!url) return null;
  let videoId = null;

  if (url.includes('youtube.com/watch?v=')) {
    videoId = url.split('v=')[1]?.split('&')[0];
  } else if (url.includes('youtu.be/')) {
    videoId = url.split('youtu.be/')[1]?.split('?')[0];
  } else if (url.includes('youtube.com/embed/')) {
    videoId = url.split('embed/')[1]?.split('?')[0];
  }

  if (videoId) {
    return `https://www.youtube.com/embed/${videoId}?autoplay=0&mute=0&rel=0&controls=1&modestbranding=1`;
  }
  return null;
}

/* ==================== SUPABASE DATA LOADING ==================== */

async function loadGamesFromSupabase() {
  const { data, error } = await supabaseClient
    .from('games')
    .select('*');

  if (error) {
    console.error('Error fetching games from Supabase:', error);
    return;
  }

  GAMES_DATA = data.filter(game => !['capybara-village','akumanor-gaiden-dx','gb-corp','doomslinger-dungeon','the-boy-i-hated'].includes(game.id)).map(game => {
    const rawImageUrl = game.image_url || game.cover_url || game.cartridge_image_url || '';
    const imageUrl = formatImageUrl(rawImageUrl);

    let gallery = [];
    if (game.screenshots) {
      if (Array.isArray(game.screenshots)) {
        gallery = game.screenshots.map(formatImageUrl);
      } else if (typeof game.screenshots === 'string') {
        try {
          const parsed = JSON.parse(game.screenshots);
          gallery = (Array.isArray(parsed) ? parsed : [game.screenshots]).map(formatImageUrl);
        } catch (e) {
          gallery = game.screenshots.split(',').map(s => s.trim()).filter(Boolean).map(formatImageUrl);
        }
      }
    }

    if (gallery.length === 0) {
      gallery = [
        `assets/brand/snap.png?v=${ASSET_VERSION}`,
        `assets/brand/snap.png?v=${ASSET_VERSION}`,
        `assets/brand/snap.png?v=${ASSET_VERSION}`
      ];
    }

    return {
      ...game,
      image_url: imageUrl,
      rom_url: game.rom_url || '',
      screenshots: gallery,
      sort_order: game.sort_order || 999 
    };
  }).sort((a, b) => a.sort_order - b.sort_order);

  applyFilters();
}

function navigateTo(screenId) {
  if (screenId !== 'screen-progress') progressTween.stop(); // no frame loop left running off the progress screen
  if (screenId === 'screen-landing') {
    logoutUser();
    currentCartSerial = null;
    lastPrintLogId = null;
    pendingCustomerEmail = null;
    emailSaveState = 'none';
    printLogSeq++;
  }

  document.querySelectorAll('.screen').forEach(s => {
    s.classList.add('hidden');
    s.classList.remove('active');
  });
  const target = document.getElementById(screenId);
  if (target) {
    target.classList.remove('hidden');
    target.classList.add('active');
  }

  // HOME (back to landing) means the next customer starts on page 1.
  if (screenId === 'screen-landing') {
    currentPage = 0;
    renderPage();
  }

  // Every time the insert-cartridge screen opens, the terms box starts unticked.
  if (screenId === 'screen-insert-cartridge') resetTermsAgreement();
  if (screenId === 'screen-cart-serial') resetCartSerialScreen();
}

// Kiosk shows the short kiosk_description (what the game is and how it plays);
// the website keeps the full description with credits and licensing.
// Falls back to the full description when a game has no kiosk text yet.
function kioskDescription(game) {
  const short = game && typeof game.kiosk_description === 'string' ? game.kiosk_description.trim() : '';
  return short || (game && game.description) || '';
}

function renderGames(gamesList) {
  const grid = document.getElementById('game-grid');
  if (!grid) return;

  grid.innerHTML = gamesList.map(game => `
    <div onclick="openCheckout('${game.id}')" class="bg-zinc-800 border-2 border-zinc-700 rounded-xl p-3 flex flex-col justify-between cursor-pointer hover:border-amber-400 transition-colors">
      <img src="${game.image_url}" alt="${game.title || game.name}" class="w-full aspect-square object-cover rounded-lg mb-2 bg-zinc-950" />
      <div>
        <h4 class="text-[12px] font-bold text-amber-400 mb-1 leading-tight whitespace-nowrap overflow-hidden text-ellipsis block">${game.title || game.name}</h4>
        <p class="text-[8px] text-zinc-400 line-clamp-3 leading-relaxed mb-2">${kioskDescription(game)}</p>
      </div>
    </div>
  `).join('');
}

// Category tabs. Each key maps to a label stored in public.games.categories (text[]).
// 'all' shows every game in sort_order; 'a-z' shows every game sorted by title.
const CATEGORY_LABELS = {
  'top-rated': 'Top Rated',
  'long-plays': 'Long Plays',
  'rpgs': 'RPGs',
  'platformers': 'Platformers',
  'shmups': 'Shoot-em-ups'
};
const CATEGORY_BTN_ACTIVE = 'category-btn active shrink-0 whitespace-nowrap px-2.5 py-2 rounded-full bg-zinc-100 text-black font-bold text-[10px]';
const CATEGORY_BTN_IDLE = 'category-btn shrink-0 whitespace-nowrap px-2.5 py-2 rounded-full bg-zinc-800 text-zinc-300 font-bold text-[10px] border border-zinc-700';

function gameCategories(game) {
  const raw = game && game.categories;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) return parsed; } catch (e) {}
    return raw.replace(/^\{|\}$/g, '').split(',').map(c => c.replace(/"/g, '').trim()).filter(Boolean);
  }
  return [];
}

function filterCategory(categoryName) {
  currentCategory = categoryName;

  document.querySelectorAll('.category-btn').forEach(btn => {
    btn.className = btn.dataset.category === categoryName ? CATEGORY_BTN_ACTIVE : CATEGORY_BTN_IDLE;
  });

  applyFilters();
}

function applyFilters() {
  const query = document.getElementById('search-input')?.value.trim().toLowerCase() || '';
  const label = CATEGORY_LABELS[currentCategory];

  let filtered = GAMES_DATA.filter(game => {
    const gameTitle = (game.title || game.name || '').toLowerCase();
    const matchesCategory = !label || gameCategories(game).some(c => c.toLowerCase() === label.toLowerCase());
    const matchesSearch = !query || gameTitle.includes(query);

    return matchesCategory && matchesSearch;
  });

  if (currentCategory === 'a-z') {
    filtered = filtered.slice().sort((a, b) =>
      (a.title || a.name || '').localeCompare(b.title || b.name || '', undefined, { sensitivity: 'base', numeric: true }));
  }

  // A new search or category always starts again at page 1.
  filteredGames = filtered;
  currentPage = 0;
  renderPage();
}

// ==================== BROWSE PAGINATION ====================
// The grid keeps the original big cart tiles and still scrolls inside itself.
// Each page holds 4 rows x 3 carts. The page bar stays outside the grid so the
// Previous / Next arrows stay on the 800x480 kiosk screen.
function pageCount() {
  return Math.max(1, Math.ceil(filteredGames.length / GAMES_PER_PAGE));
}

function renderPage() {
  const grid = document.getElementById('game-grid');
  const bar = document.getElementById('page-bar');
  const pages = pageCount();
  currentPage = Math.min(Math.max(currentPage, 0), pages - 1);
  const start = currentPage * GAMES_PER_PAGE;
  renderGames(filteredGames.slice(start, start + GAMES_PER_PAGE));
  if (grid) grid.scrollTop = 0; // every page starts at the top
  if (!bar) return;

  const prev = document.getElementById('btn-page-prev');
  const next = document.getElementById('btn-page-next');
  const label = document.getElementById('page-indicator');
  bar.classList.toggle('is-hidden', pages <= 1);
  if (prev) prev.disabled = currentPage === 0;
  if (next) next.disabled = currentPage >= pages - 1;
  if (label) label.innerText = `PAGE ${currentPage + 1} / ${pages}`;
}

function changePage(delta) {
  const target = currentPage + delta;
  if (target < 0 || target >= pageCount()) return;
  currentPage = target;
  renderPage();
}

function openCheckout(gameId) {
  const selectedGame = GAMES_DATA.find(g => g.id === gameId);
  if (!selectedGame) return;

  logKioskEvent('game_tap', selectedGame.id);
  selectedGameForWishlist = selectedGame;
  document.getElementById('detail-title').innerText = selectedGame.title || selectedGame.name;
  document.getElementById('detail-price').innerText = `Price: ${selectedGame.price || '$0.00'}`;
  document.getElementById('detail-img').src = selectedGame.image_url;
  
  document.getElementById('detail-description').innerText = kioskDescription(selectedGame) || 'No description available for this game.';

  const video = document.getElementById('preview-video');
  const videoSrc = document.getElementById('preview-video-src');
  const iframe = document.getElementById('preview-iframe');
  const playIcon = document.getElementById('preview-play-icon');

  const videoUrl = selectedGame.video_url || '';
  const youtubeEmbedUrl = getYouTubeEmbedUrl(videoUrl);

  if (youtubeEmbedUrl) {
    if (video) video.classList.add('hidden');
    if (iframe) {
      iframe.src = youtubeEmbedUrl;
      iframe.classList.remove('hidden');
    }
    if (playIcon) playIcon.classList.add('hidden');
    setPreviewTitleGuard(true);
  } else if (videoUrl) {
    if (iframe) {
      iframe.src = '';
      iframe.classList.add('hidden');
    }
    if (video && videoSrc) {
      videoSrc.src = videoUrl;
      video.classList.remove('hidden');
      video.load();
    }
    if (playIcon) playIcon.classList.remove('hidden');
    setPreviewTitleGuard(false);
  } else {
    if (iframe) { iframe.src = ''; iframe.classList.add('hidden'); }
    if (video) video.classList.add('hidden');
    if (playIcon) playIcon.classList.remove('hidden');
    setPreviewTitleGuard(false);
  }

  currentLightboxImages = selectedGame.screenshots || [];
  const container = document.getElementById('screen-grabs-container');
  if (container) {
    container.innerHTML = currentLightboxImages.map((src, index) => `
      <img src="${src}" onclick="openLightbox(${index})" class="bg-zinc-900 rounded-lg aspect-square w-full object-cover border border-zinc-700 hover:border-amber-400 cursor-pointer transition-colors" alt="Grab" />
    `).join('');
  }

  updateWishlistButtonUI();
  navigateTo('modal-checkout');
}

/* ==================== WISHLIST BUTTON UI TOGGLE ==================== */

function isGameInUserWishlist(gameTitle) {
  if (!currentUser || !currentUser.wishlist) return false;
  const list = currentUser.wishlist.split(', ').filter(Boolean);
  return list.includes(gameTitle);
}

function updateWishlistButtonUI() {
  const wishlistBtn = document.getElementById('btn-wishlist');
  if (!wishlistBtn || !selectedGameForWishlist) return;

  const title = selectedGameForWishlist.title || selectedGameForWishlist.name;
  if (isGameInUserWishlist(title)) {
    wishlistBtn.className = 'bg-zinc-700 hover:bg-zinc-600 text-white py-2 rounded-xl font-bold text-xs transition-colors';
    wishlistBtn.innerText = 'Wishlist';
  } else {
    wishlistBtn.className = 'bg-amber-500 hover:bg-amber-400 text-black py-2 rounded-xl font-bold text-xs transition-colors';
    wishlistBtn.innerText = 'Wishlist';
  }
}

async function toggleGameWishlistStatus() {
  if (!selectedGameForWishlist) return;
  if (!currentUser) {
    openWishlistAuthModal(selectedGameForWishlist);
    return;
  }

  const title = selectedGameForWishlist.title || selectedGameForWishlist.name;
  let wishlistArray = currentUser.wishlist ? currentUser.wishlist.split(', ').filter(Boolean) : [];

  if (wishlistArray.includes(title)) {
    wishlistArray = wishlistArray.filter(t => t !== title);
  } else {
    wishlistArray.push(title);
  }

  const updatedWishlist = wishlistArray.join(', ');
  const { error } = await supabaseClient
    .from('users')
    .update({ wishlist: updatedWishlist })
    .eq('id', currentUser.id);

  if (!error) {
    currentUser.wishlist = updatedWishlist;
    updateWishlistButtonUI();
  } else {
    console.error('Failed to update wishlist:', error);
    alert('Failed to update wishlist. Please try again.');
  }
}

/* ==================== LIGHTBOX LOGIC ==================== */

function openLightbox(index) {
  if (!currentLightboxImages.length) return;
  currentLightboxIndex = index;
  const lightboxImg = document.getElementById('lightbox-img');
  if (lightboxImg) lightboxImg.src = currentLightboxImages[currentLightboxIndex];
  const lightbox = document.getElementById('modal-lightbox');
  if (lightbox) lightbox.classList.remove('hidden');
}

function closeLightbox() {
  const lightbox = document.getElementById('modal-lightbox');
  if (lightbox) lightbox.classList.add('hidden');
}

function lightboxNext() {
  if (!currentLightboxImages.length) return;
  currentLightboxIndex = (currentLightboxIndex + 1) % currentLightboxImages.length;
  document.getElementById('lightbox-img').src = currentLightboxImages[currentLightboxIndex];
}

function lightboxPrev() {
  if (!currentLightboxImages.length) return;
  currentLightboxIndex = (currentLightboxIndex - 1 + currentLightboxImages.length) % currentLightboxImages.length;
  document.getElementById('lightbox-img').src = currentLightboxImages[currentLightboxIndex];
}

/* ==================== SESSION LOGIC (STORE & GAMER) ==================== */

async function handleStoreLogin() {
  const emailInput = document.getElementById('store-login-email').value.trim().toLowerCase();
  const pinInput = document.getElementById('store-login-pin').value.trim();
  const errorMsg = document.getElementById('store-login-error');
  const loginBtn = document.getElementById('btn-store-login');

  if (!emailInput || !pinInput) {
    if (errorMsg) errorMsg.classList.remove('hidden');
    return;
  }

  loginBtn.disabled = true;
  loginBtn.innerText = 'AUTHENTICATING...';

  try {
    const { data: store, error } = await supabaseClient
      .from('users')
      .select('*')
      .eq('email', emailInput)
      .eq('pin', pinInput)
      .eq('account_type', 'store')
      .single();

    if (error || !store) {
      if (errorMsg) errorMsg.classList.remove('hidden');
      loginBtn.disabled = false;
      loginBtn.innerText = 'ACTIVATE KIOSK';
      return;
    }

    currentStoreEmail = store.email;
    localStorage.setItem('kiosk_store_email', store.email);
    
    document.getElementById('screen-store-login').classList.add('hidden');
    document.getElementById('screen-store-login').classList.remove('active');
    navigateTo('screen-landing');

  } catch (err) {
    console.error('Store login error:', err);
    if (errorMsg) errorMsg.classList.remove('hidden');
    loginBtn.disabled = false;
    loginBtn.innerText = 'ACTIVATE KIOSK';
  }
}

function checkStoreSession() {
  document.getElementById('screen-store-login')?.classList.add('hidden');
  document.getElementById('screen-store-login')?.classList.remove('active');
  navigateTo('screen-landing');
}

function setCurrentUser(user) {
  currentUser = user;
  localStorage.setItem('kiosk_user_email', user.email);

  const loginText = document.getElementById('login-text');
  if (loginText) loginText.innerText = user.email.split('@')[0];

  const wishlistBtn = document.getElementById('btn-user-wishlist');
  if (wishlistBtn) wishlistBtn.classList.remove('hidden');

  updateWishlistButtonUI();
}

// Bumped on every logout so a Log In / Sign Up reply that lands after the kiosk went
// home is ignored instead of logging someone back in.
let authSessionEpoch = 0;

function logoutUser() {
  authSessionEpoch++;
  currentUser = null;
  selectedGameForWishlist = null;
  localStorage.removeItem('kiosk_user_email');
  sessionStorage.removeItem('kiosk_user_email');
  // Clear every customer email / PIN field so the next person starts blank.
  ['wishlist-email-input', 'wishlist-pin-input', 'wishlist-pin-confirm-input',
   'label-email-input', 'label-pin-input'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const authModal = document.getElementById('modal-wishlist-auth');
  if (authModal) { authModal.classList.add('hidden'); authModal.style.paddingBottom = ''; }
  document.getElementById('wishlist-error-msg')?.classList.add('hidden');

  const loginText = document.getElementById('login-text');
  if (loginText) loginText.innerText = 'Login';

  const wishlistBtn = document.getElementById('btn-user-wishlist');
  if (wishlistBtn) wishlistBtn.classList.add('hidden');

  closeUserWishlistView();
  updateWishlistButtonUI();
}

async function checkSavedUserSession() {
  // A kiosk restart always starts logged out: drop any saved customer email.
  localStorage.removeItem('kiosk_user_email');
  return;
  // eslint-disable-next-line no-unreachable
  const savedEmail = null;
  try {
    const { data: user } = await supabaseClient
      .from('users')
      .select('*')
      .ilike('email', savedEmail)
      .eq('account_type', 'gamer')
      .single();

    if (user) setCurrentUser(user);
  } catch (err) {
    console.error('Session restore failed:', err);
  }
}

/* ==================== WISHLIST VIEW & AUTH MODALS ==================== */

async function removeFromWishlist(gameTitle) {
  if (!currentUser) return;

  let wishlistArray = currentUser.wishlist ? currentUser.wishlist.split(', ').filter(Boolean) : [];
  wishlistArray = wishlistArray.filter(t => t !== gameTitle);
  const updatedWishlist = wishlistArray.join(', ');

  const { error } = await supabaseClient
    .from('users')
    .update({ wishlist: updatedWishlist })
    .eq('id', currentUser.id);

  if (!error) {
    currentUser.wishlist = updatedWishlist;
    updateWishlistButtonUI();
    openUserWishlistView();
  } else {
    console.error('Failed to remove game from wishlist:', error);
    alert('Failed to remove game. Please try again.');
  }
}

async function openUserWishlistView() {
  if (!currentUser) return;
  const modal = document.getElementById('modal-wishlist-view');
  const container = document.getElementById('wishlist-items-container');
  if (!modal || !container) return;

  container.innerHTML = '<div class="col-span-3 text-center text-xs text-zinc-400 py-8">Loading wishlist...</div>';
  modal.classList.remove('hidden');

  try {
    const { data: user, error } = await supabaseClient
      .from('users')
      .select('wishlist')
      .eq('id', currentUser.id)
      .single();

    if (error || !user) {
      container.innerHTML = '<div class="col-span-3 text-center text-xs text-rose-500 py-8">Failed to load wishlist.</div>';
      return;
    }

    currentUser.wishlist = user.wishlist || '';
    const savedTitles = user.wishlist ? user.wishlist.split(', ').filter(Boolean) : [];

    if (savedTitles.length === 0) {
      container.innerHTML = '<div class="col-span-3 text-center text-xs text-zinc-400 py-8">Your wishlist is currently empty.</div>';
      return;
    }

    const wishlistGames = GAMES_DATA.filter(g => savedTitles.includes(g.title || g.name));
    container.innerHTML = wishlistGames.map(game => {
      const title = game.title || game.name;
      return `
        <div class="bg-zinc-900 border border-zinc-700 rounded-xl p-2.5 flex flex-col h-fit hover:border-amber-400 transition-colors">
          <div onclick="closeUserWishlistView(); openCheckout('${game.id}');" class="cursor-pointer">
            <img src="${game.image_url}" alt="${title}" class="w-full aspect-square object-cover rounded-lg mb-1.5 bg-zinc-950" />
            <h4 class="text-[10px] font-bold text-amber-400 leading-tight truncate">${title}</h4>
            <p class="text-[8px] text-zinc-400 leading-tight mb-2">${game.price || '$0.00'}</p>
          </div>
          <button onclick="event.stopPropagation(); removeFromWishlist('${title}');" class="w-full bg-rose-800 hover:bg-rose-700 text-white font-bold text-[9px] py-1 rounded-lg border border-rose-600 transition-colors">
            Remove
          </button>
        </div>
      `;
    }).join('');

  } catch (err) {
    console.error('Error opening user wishlist:', err);
    container.innerHTML = '<div class="col-span-3 text-center text-xs text-rose-500 py-8">Error loading wishlist.</div>';
  }
}

function closeUserWishlistView() {
  const modal = document.getElementById('modal-wishlist-view');
  if (modal) modal.classList.add('hidden');
}

/* ==================== LOG IN / SIGN UP MODAL ====================
   One box for both. Log In = email + 4-digit PIN. Sign Up = email + PIN twice; the
   two PINs must match before anything is sent. Opened from the Login button (plain
   account box) or from a wishlist save (wishlist wording, then the game is saved). */
let authMode = 'login'; // 'login' | 'signup'

const AUTH_TAB_ACTIVE = 'auth-tab py-2 rounded-lg font-bold text-xs bg-amber-500 text-black';
const AUTH_TAB_IDLE = 'auth-tab py-2 rounded-lg font-bold text-xs bg-transparent text-zinc-400';

function authSubmitLabel() {
  if (authMode === 'signup') return selectedGameForWishlist ? 'SIGN UP & SAVE' : 'CREATE ACCOUNT';
  return selectedGameForWishlist ? 'LOG IN & SAVE' : 'LOG IN';
}

function showAuthError(text) {
  const errorMsg = document.getElementById('wishlist-error-msg');
  if (!errorMsg) return;
  errorMsg.innerText = text;
  errorMsg.classList.remove('hidden');
}

function hideAuthError() {
  document.getElementById('wishlist-error-msg')?.classList.add('hidden');
}

function setAuthMode(mode) {
  authMode = mode === 'signup' ? 'signup' : 'login';
  const signup = authMode === 'signup';
  const gameTitle = selectedGameForWishlist?.title || selectedGameForWishlist?.name || '';

  const title = document.getElementById('auth-modal-title');
  if (title) {
    title.innerText = selectedGameForWishlist ? 'Save to Wishlist' : (signup ? 'Create Your Account' : 'Log In');
  }

  const subtitle = document.getElementById('auth-modal-subtitle');
  if (subtitle) {
    if (selectedGameForWishlist) {
      subtitle.innerText = signup
        ? `New here? Make a free account to save ${gameTitle || 'this game'}.`
        : `Log in to save ${gameTitle || 'this game'} to your wishlist.`;
    } else {
      subtitle.innerText = signup
        ? 'New here? Pick your email and a 4-digit PIN.'
        : 'Welcome back! Enter your email and 4-digit PIN.';
    }
  }

  const titleSpan = document.getElementById('wishlist-game-title');
  if (titleSpan) titleSpan.innerText = gameTitle;

  const pinLabel = document.getElementById('auth-pin-label');
  if (pinLabel) pinLabel.innerText = signup ? 'Choose a 4-Digit PIN' : '4-Digit PIN';

  const confirmRow = document.getElementById('auth-pin-confirm-row');
  if (confirmRow) {
    confirmRow.classList.toggle('hidden', !signup);
    confirmRow.classList.toggle('flex', signup);
  }

  const loginTab = document.getElementById('btn-auth-tab-login');
  const signupTab = document.getElementById('btn-auth-tab-signup');
  if (loginTab) { loginTab.className = signup ? AUTH_TAB_IDLE : AUTH_TAB_ACTIVE; loginTab.setAttribute('aria-selected', String(!signup)); }
  if (signupTab) { signupTab.className = signup ? AUTH_TAB_ACTIVE : AUTH_TAB_IDLE; signupTab.setAttribute('aria-selected', String(signup)); }

  const saveBtn = document.getElementById('btn-save-wishlist');
  if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = authSubmitLabel(); }

  hideAuthError();
}

function resetAuthFields() {
  ['wishlist-email-input', 'wishlist-pin-input', 'wishlist-pin-confirm-input'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
}

function showAuthModal(mode) {
  resetAuthFields();
  setAuthMode(mode);
  const modal = document.getElementById('modal-wishlist-auth');
  if (modal) { modal.classList.remove('hidden'); modal.scrollTop = 0; }
}

function openWishlistAuthModal(game = null) {
  if (game) selectedGameForWishlist = game;
  showAuthModal('login');
}

function openLoginModal() {
  selectedGameForWishlist = null;
  showAuthModal('login');
}

function closeWishlistAuthModal() {
  const modal = document.getElementById('modal-wishlist-auth');
  if (modal) { modal.classList.add('hidden'); modal.style.paddingBottom = ''; }
  document.getElementById('keyboard-wrapper')?.classList.add('hidden');
}

async function finishAuth(user, epoch = authSessionEpoch) {
  if (epoch !== authSessionEpoch) return; // kiosk went home meanwhile: stay logged out
  setCurrentUser(user);
  if (selectedGameForWishlist) await toggleGameWishlistStatus();
  closeWishlistAuthModal();
}

async function handleWishlistSubmission() {
  const email = document.getElementById('wishlist-email-input').value.trim().toLowerCase();
  const pin = document.getElementById('wishlist-pin-input').value.trim();
  const pinAgain = document.getElementById('wishlist-pin-confirm-input')?.value.trim() || '';
  const saveBtn = document.getElementById('btn-save-wishlist');
  const signup = authMode === 'signup';
  const epoch = authSessionEpoch;

  if (!isValidCustomerEmail(email)) { showAuthError('Please enter a valid email address.'); return; }
  if (!/^\d{4}$/.test(pin)) { showAuthError('Your PIN must be exactly 4 numbers.'); return; }
  if (signup && pin !== pinAgain) {
    showAuthError("Your PINs don't match. Enter the same 4-digit PIN in both boxes.");
    return;
  }
  hideAuthError();

  saveBtn.disabled = true;
  saveBtn.innerText = signup ? 'CREATING ACCOUNT...' : 'LOGGING IN...';

  try {
    if (!signup) {
      const { data: user, error } = await supabaseClient
        .from('users')
        .select('*')
        .eq('email', email)
        .eq('pin', pin)
        .eq('account_type', 'gamer')
        .maybeSingle();

      if (error || !user) {
        showAuthError("That email and PIN don't match an account. New here? Tap Sign Up.");
        return;
      }
      await finishAuth(user, epoch);
      return;
    }

    // Sign Up: one account per email.
    const { data: existing, error: lookupError } = await supabaseClient
      .from('users')
      .select('id')
      .ilike('email', email)
      .eq('account_type', 'gamer')
      .limit(1);

    if (lookupError) throw lookupError;
    if (existing && existing.length) {
      showAuthError('That email already has an account. Tap Log In instead.');
      return;
    }

    const { data: created, error: insertError } = await supabaseClient
      .from('users')
      .insert([{ email, pin, account_type: 'gamer' }])
      .select()
      .single();

    if (insertError || !created) throw insertError || new Error('No account returned');
    await finishAuth(created, epoch);
  } catch (err) {
    console.error('Login/Sign Up error:', err);
    showAuthError('Something went wrong. Please try again.');
  } finally {
    saveBtn.disabled = false;
    saveBtn.innerText = authSubmitLabel();
  }
}

/* ==================== TERMS AGREEMENT (INSERT CARTRIDGE SCREEN) ==================== */

function updateCartridgeTermsState() {
  const box = document.getElementById('terms-agree');
  const agreed = !!(box && box.checked);
  const done = document.getElementById('btn-cartridge-done');
  if (done) done.disabled = !agreed; // only DONE is gated; GO BACK is always enabled
  document.getElementById('cartridge-actions')?.classList.toggle('terms-pending', !agreed);
}

function resetTermsAgreement() {
  const box = document.getElementById('terms-agree');
  if (box) box.checked = false;
  updateCartridgeTermsState();
}

// Records the agreement in public.terms_agreements. Fire-and-forget: printing never
// waits for or depends on this insert; failures are only logged. No .select() here,
// because the table has an insert-only policy (no SELECT), so returning the row would fail.
function recordTermsAgreement(game) {
  try {
    if (!game) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    supabaseClient
      .from('terms_agreements')
      .insert([{
        game_id: String(game.id),
        game_slug: game.slug || null,
        agreed: true,
        terms_version: TERMS_VERSION
        // user_id is filled by the table default auth.uid(): the kiosk has no Supabase Auth
        // session (gamer logins use public.users), so it is NULL today.
      }])
      .abortSignal(controller.signal)
      .then((result) => {
        if (result && result.error) console.warn('Could not record terms agreement:', result.error);
      }, (err) => console.warn('Could not record terms agreement:', err))
      .finally(() => clearTimeout(timer));
  } catch (err) {
    console.warn('Could not record terms agreement:', err);
  }
}

/* ==================== ROM PRINTING & INVOICE LOGGING ==================== */

const CUSTOMER_EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

function isValidCustomerEmail(email) {
  return typeof email === 'string' && email.length <= 254 && CUSTOMER_EMAIL_RE.test(email);
}

function saveCustomerEmailToPrintLog(email) {
  try {
    if (!isValidCustomerEmail(email)) return;
    const customerEmail = email.toLowerCase();
    if (!lastPrintLogId) {
      if (!currentStoreEmail) return; // no store logged in: nothing to attach to
      // The print log may still be on its way (slow network): attach the email when it arrives.
      pendingCustomerEmail = customerEmail;
      emailSaveState = 'pending';
      return;
    }
    const logId = lastPrintLogId;
    const seq = printLogSeq;
    const settle = (state) => { if (seq === printLogSeq) emailSaveState = state; };
    emailSaveState = 'pending';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);

    supabaseClient
      .from('print_logs')
      .update({ customer_email: customerEmail })
      .eq('id', logId)
      .select('id')
      .abortSignal(controller.signal)
      .then((result) => {
        if (result && !result.error && Array.isArray(result.data) && result.data.length > 0) settle('saved');
        else { settle('failed'); console.warn('Could not save customer email:', (result && result.error) || 'no row updated'); }
      }, (err) => {
        settle('failed');
        console.warn('Could not save customer email:', err);
      })
      .finally(() => clearTimeout(timer));
  } catch (err) {
    console.warn('Could not save customer email:', err);
  }
}

function renderLabelEmailSuccessCopy() {
  const copy = emailSaveState === 'saved'
    ? ['Email saved!', 'Get your free sticker at homebrewhive.com/sticker']
    : (emailSaveState === 'pending' || emailSaveState === 'failed')
      ? ['Thanks!', 'You can still get your free sticker at homebrewhive.com/sticker']
      : ['Thanks!', 'Get your free game sticker at homebrewhive.com/sticker'];
  const title = document.getElementById('label-email-success-title');
  const msg = document.getElementById('label-email-success-msg');
  if (title) title.textContent = copy[0];
  if (msg) msg.textContent = copy[1];
}

async function logPrintToInvoice(game) {
  lastPrintLogId = null;
  pendingCustomerEmail = null;
  emailSaveState = 'none';
  const seq = ++printLogSeq;
  if (!currentStoreEmail) return;
  const gameTitle = game.title || game.name || 'Unknown Game';

  const insertDone = (async () => {
    try {
      const { data, error } = await supabaseClient
        .from('print_logs')
        .insert([{ 
          store_email: currentStoreEmail, 
          game_title: gameTitle 
        }])
        .select('id')
        .single();

      if (error) console.error('Failed to write invoice log:', error);
      else {
        console.log(`Invoiced print of ${gameTitle} to ${currentStoreEmail}`);
        if (seq === printLogSeq) {
          lastPrintLogId = data?.id ?? null;
          if (lastPrintLogId && pendingCustomerEmail) {
            const email = pendingCustomerEmail;
            pendingCustomerEmail = null;
            saveCustomerEmailToPrintLog(email);
          }
        }
      }
    } catch (err) {
      console.error('Error logging print to Supabase:', err);
    }
  })();

  await Promise.race([insertDone, new Promise((resolve) => setTimeout(resolve, PRINT_LOG_WAIT_MS))]);
}

/* ==================== CART SERIALS (behind CART_SERIALS_ENABLED) ==================== */

// Same rule as public.normalize_cart_serial(): ignore case, dashes, spaces and other symbols.
function normalizeCartSerial(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function setCartSerialMessage(text) {
  const el = document.getElementById('cart-serial-error');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

function resetCartSerialScreen() {
  currentCartSerial = null;
  cartSerialMisses = 0;
  const input = document.getElementById('cart-serial-input');
  if (input) input.value = '';
  liftCartSerialForKeyboard(false);
  setCartSerialMessage('');
  const next = document.getElementById('btn-cart-serial-next');
  if (next) { next.disabled = false; next.classList.remove('hidden'); }
  document.getElementById('cart-serial-staff')?.classList.add('hidden');
}

// Keep the centered cart-number box above the on-screen keyboard: pad the screen's bottom by the
// keyboard height so the content centers in the space that is still visible.
function liftCartSerialForKeyboard(on) {
  const screen = document.getElementById('screen-cart-serial');
  const kb = document.getElementById('keyboard-wrapper');
  if (!screen) return;
  screen.style.paddingBottom = on && kb && !kb.classList.contains('hidden') ? (kb.offsetHeight + 16) + 'px' : '';
}

function cartSerialLockout() {
  // 3 misses: no flash, ask for staff. Only GO BACK stays available.
  const next = document.getElementById('btn-cart-serial-next');
  if (next) { next.disabled = true; next.classList.add('hidden'); }
  setCartSerialMessage('');
  document.getElementById('cart-serial-staff')?.classList.remove('hidden');
  document.getElementById('keyboard-wrapper')?.classList.add('hidden');
  liftCartSerialForKeyboard(false);
  document.activeElement?.blur?.();
}

async function submitCartSerial() {
  const next = document.getElementById('btn-cart-serial-next');
  if (next?.disabled) return;
  const first = normalizeCartSerial(document.getElementById('cart-serial-input')?.value);
  if (!first) { setCartSerialMessage('Please type the number on the back of your cart.'); return; }
  if (!selectedGameForWishlist) { handleHardwareError({ error_type: 'NO_GAME_SELECTED', message: 'No game selected.' }); return; }

  if (next) next.disabled = true;
  setCartSerialMessage('Checking...');
  let row = null;
  try {
    const { data, error } = await supabaseClient.rpc('check_cart', {
      p_serial: first,
      p_game_id: String(selectedGameForWishlist.id)
    });
    if (error) throw error;
    row = Array.isArray(data) ? data[0] : data;
  } catch (err) {
    console.error('check_cart failed:', err);
    if (next) next.disabled = false;
    // A network problem is not the customer's fault: no miss counted, and no flash.
    setCartSerialMessage("We can't check that number right now. Please try again or ask a staff member.");
    return;
  }

  if (row && row.known) {
    currentCartSerial = first;
    setCartSerialMessage('');
    document.getElementById('keyboard-wrapper')?.classList.add('hidden');
  liftCartSerialForKeyboard(false);
    document.activeElement?.blur?.();
    navigateTo('screen-insert-cartridge');
    return;
  }

  cartSerialMisses++;
  if (cartSerialMisses >= CART_SERIAL_MAX_MISSES) { cartSerialLockout(); return; }
  if (next) next.disabled = false;
  setCartSerialMessage("We don't recognize that number. Please check it and try again.");
}

// "Free game swaps until Dec 30, 2026" under SUCCESS (Eastern last free-swap day = first flash + 30 days).
function showFreeSwapsUntil(isoDate, kind) {
  const el = document.getElementById('success-free-swaps');
  if (!el) return;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate || '');
  if (!m) { el.textContent = ''; el.classList.add('hidden'); return; }
  const when = new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  el.textContent = (kind === 'sale' ? '' : 'Game swapped! ') + `Free game swaps on this cart until ${when}.`;
  el.classList.remove('hidden');
}

// Serial path replacement for logPrintToInvoice: one record_flash call writes print_logs and
// cart_flashes and returns the print_logs id, so the customer email step works as before.
async function recordFlashToInvoice(game, serial) {
  showFreeSwapsUntil(null);
  lastPrintLogId = null;
  pendingCustomerEmail = null;
  emailSaveState = 'none';
  const seq = ++printLogSeq;
  if (!currentStoreEmail) return;
  const gameTitle = game.title || game.name || 'Unknown Game';

  const rpcDone = (async () => {
    // Retry a few times: the flash already happened, so it must not go unlogged.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const { data, error } = await supabaseClient.rpc('record_flash', {
          p_serial: serial,
          p_game_id: String(game.id),
          p_store_email: currentStoreEmail
        });
        if (error) throw error;
        const row = Array.isArray(data) ? data[0] : data;
        console.log(`Logged ${row?.flash_kind} flash of ${gameTitle} on cart ${serial} for ${currentStoreEmail} (billable: ${row?.is_billable})`);
        if (seq === printLogSeq) {
          showFreeSwapsUntil(row?.free_swaps_until, row?.flash_kind);
          lastPrintLogId = row?.print_log_id ?? null;
          if (lastPrintLogId && pendingCustomerEmail) {
            const email = pendingCustomerEmail;
            pendingCustomerEmail = null;
            saveCustomerEmailToPrintLog(email);
          }
        }
        return;
      } catch (err) {
        console.error(`record_flash failed (attempt ${attempt}):`, err);
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
    console.error(`UNLOGGED FLASH: ${gameTitle} on cart ${serial} for ${currentStoreEmail}`);
  })();

  await Promise.race([rpcDone, new Promise((resolve) => setTimeout(resolve, PRINT_LOG_WAIT_MS))]);
}

/* ==================== CART-WRITE PROGRESS BAR (smooth) ==================== */
// The bridge answers /flash with ONE reply when the whole write is done: it sends no progress
// messages while it writes. So the only real milestones are the ones prepareAndPrintGame already
// had: 10 (starting), 40 (request sent), 80 (reply received), 100 (success). Setting the width
// straight to those made the bar jump and then sit at 40% for the whole write (up to ~150 s).
// This tween only changes how the bar MOVES. The look (DOM, classes, honey image, size) is untouched.
//  - While the write runs (latest real milestone 40, next expected 80) the bar creeps almost
//    linearly from 40% to 78% over WRITE_MAX_S (150 s = the bridge's own FlashGBX timeout, the
//    longest a write can take), about 1.1 px/s on the 436 px honey bar. After that it eases toward
//    79.6%, a cap it never reaches, so it never gets to 80% before the reply really arrives.
//      t <= WRITE_MAX_S: 40 + 38 * t / WRITE_MAX_S
//      t >  WRITE_MAX_S: 78 + 1.6 * (1 - exp(-(t - WRITE_MAX_S) / 6.3))   (same speed at the join)
//  - Reply received -> eases to 80. Success -> quick ease to a full 100%. Nothing else reaches 100.
//  - Error / leaving the progress screen -> the frame loop is cancelled and the bar stays frozen.
const progressTween = (() => {
  const FOLLOW_TAU_S = 0.35;  // how quickly the shown width follows its target
  const FINISH_TAU_S = 0.08;  // quick ease to 100% on the completion event
  const WRITE_MAX_S = 150;    // longest a write can run: the bridge's FlashGBX timeout (the client waits 155 s)
  const LINEAR_END = 0.95;    // linear creep covers 95% of the gap (40 -> 78) by WRITE_MAX_S
  const CAP = 0.99;           // after WRITE_MAX_S it only eases toward 99% of the gap (79.6), never reaching it
  let raf = 0;
  let bar = null;
  let shown = 0;       // width currently shown, in %
  let floor = 0;       // latest real milestone, in %
  let ceil = 0;        // next expected milestone, in % (never reached until it really happens)
  let stageStart = 0;  // performance.now() when the latest milestone arrived
  let lastFrame = 0;
  let finishing = false;

  function paint() {
    if (bar) bar.style.width = `${shown.toFixed(3)}%`;
  }

  function targetAt(now) {
    if (finishing) return 100;
    const gap = ceil - floor;
    if (gap <= 0) return floor;
    const t = Math.max(0, now - stageStart) / 1000;
    if (t <= WRITE_MAX_S) return floor + gap * LINEAR_END * (t / WRITE_MAX_S);
    // Past the longest possible write: same speed as the linear part at the join, then slowing toward the cap.
    const room = gap * (CAP - LINEAR_END);
    const tau = room / (gap * LINEAR_END / WRITE_MAX_S); // = 6.3 s for these numbers
    return floor + gap * LINEAR_END + room * (1 - Math.exp(-(t - WRITE_MAX_S) / tau));
  }

  function frame(now) {
    raf = 0;
    if (!bar) return;
    const dt = Math.min(Math.max((now - lastFrame) / 1000, 0), 0.1);
    lastFrame = now;
    const target = targetAt(now);
    if (target > shown) {
      shown += (target - shown) * (1 - Math.exp(-dt / (finishing ? FINISH_TAU_S : FOLLOW_TAU_S)));
    }
    if (finishing && 100 - shown < 0.05) {
      shown = 100;
      paint();
      return; // done: the loop ends by itself
    }
    paint();
    raf = requestAnimationFrame(frame);
  }

  function ensureLoop() {
    if (!raf && bar) {
      lastFrame = performance.now();
      raf = requestAnimationFrame(frame);
    }
  }

  return {
    // New write: always cancel any earlier loop first, so a second write never runs two loops.
    start() {
      this.stop();
      bar = document.getElementById('progress-bar');
      if (!bar) return;
      bar.style.transition = 'none'; // the CSS width transition would fight the tween
      shown = 0; floor = 0; ceil = 0; finishing = false;
      stageStart = performance.now();
      paint();
      ensureLoop();
    },
    // A real milestone arrived. `next` is the next expected milestone (defaults to this one).
    milestone(pct, next = pct) {
      if (!bar || finishing) return;
      floor = Math.max(floor, pct);
      ceil = Math.max(floor, next);
      stageStart = performance.now();
      ensureLoop();
    },
    // The write really completed: quick ease to 100%.
    complete() {
      if (!bar) return;
      finishing = true;
      ensureLoop();
    },
    // Error, or the screen was left: cancel the loop and freeze the bar where it is.
    stop() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    }
  };
})();

async function prepareAndPrintGame(game) {
  labelEmailSubmitted = false;
  if (!game?.rom_url) {
    handleHardwareError({
      error_type: 'NO_ROM',
      message: 'No ROM URL available for this game.'
    });
    return;
  }

  progressTween.start();
  progressTween.milestone(10, 40);

  // Client timeout (slightly over the bridge's own): guarantees the UI never hangs indefinitely
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FLASH_CLIENT_TIMEOUT_MS);

  try {
    console.log(`Sending flash request for ${game.title || game.name}...`);
    progressTween.milestone(40, 80); // request sent; the write runs until the reply, so creep toward 80

    const response = await fetch('http://127.0.0.1:5001/flash', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rom_url: game.rom_url }),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    progressTween.milestone(80, 80); // reply received
    const result = await response.json();

    if (response.ok && result.status === 'success') {
      progressTween.complete(); // the only path to 100%
      console.log('Flash Output:', result.output);
      
      if (CART_SERIALS_ENABLED && currentCartSerial) await recordFlashToInvoice(game, currentCartSerial);
      else { showFreeSwapsUntil(null); await logPrintToInvoice(game); }
      
      setTimeout(() => {
        navigateTo('screen-success');
      }, 1000);

    } else {
      console.error('Flashing failed:', result.message || result.error);
      progressTween.stop(); // freeze the bar; the existing error screen follows
      handleHardwareError(result);
    }

  } catch (err) {
    clearTimeout(timeoutId);
    progressTween.stop(); // freeze the bar; the existing error screen follows
    console.error('Network or hardware error during flash:', err);

    if (err.name === 'AbortError') {
      handleHardwareError({
        error_type: 'TIMEOUT',
        message: 'Flashing took too long and timed out. Please reseat your cartridge and try again.'
      });
    } else {
      handleHardwareError({
        error_type: 'NO_BRIDGE',
        message: 'Cannot connect to the local hardware bridge service.'
      });
    }
  }
}

function handleHardwareError(errorData) {
  const errorTitleEl = document.querySelector('#screen-error h1');
  const errorMsgEl = document.querySelector('#screen-error p');

  if (errorData.error_type === 'NO_HARDWARE') {
    if (errorTitleEl) errorTitleEl.innerText = 'HARDWARE UNPLUGGED';
    if (errorMsgEl) errorMsgEl.innerText = 'The game flasher is not connected to the system. Please ensure the USB cable is plugged in.';
  } else if (errorData.error_type === 'NO_CARTRIDGE') {
    if (errorTitleEl) errorTitleEl.innerText = 'NO CARTRIDGE DETECTED';
    if (errorMsgEl) errorMsgEl.innerText = 'Please insert a blank cartridge firmly into the slot before printing.';
  } else if (errorData.error_type === 'TIMEOUT') {
    if (errorTitleEl) errorTitleEl.innerText = 'FLASH TIMED OUT';
    if (errorMsgEl) errorMsgEl.innerText = errorData.message || 'The flasher timed out. Please remove and re-insert the cartridge, then try again.';
  } else if (errorData.error_type === 'NO_BRIDGE') {
    if (errorTitleEl) errorTitleEl.innerText = 'BRIDGE SERVICE DOWN';
    if (errorMsgEl) errorMsgEl.innerText = 'Cannot connect to the local bridge background service on the Pi.';
  } else {
    if (errorTitleEl) errorTitleEl.innerText = 'ERROR: PRINTING FAILED';
    if (errorMsgEl) errorMsgEl.innerText = errorData.message || 'Something went wrong while flashing. Please notify a team member.';
  }

  navigateTo('screen-error');
}

/* ==================== KIOSK LEAVE GUARD ==================== */
// External links, window.open, other-origin form posts, and the YouTube title strip
// show "You can't leave the kiosk app" with a 5-second countdown, then go home.

let leaveGuardTimer = null;
let leaveGuardActive = false;
let previewLeaveWatch = null;
let kioskLeaveGuardInstalled = false;

function setLeaveGuardVisible(on) {
  const modal = document.getElementById('modal-leave-guard');
  if (!modal) return;
  modal.classList.toggle('hidden', !on);
  modal.style.display = on ? 'flex' : 'none';
}

function setPreviewTitleGuard(on) {
  const guard = document.getElementById('preview-title-guard');
  if (!guard) return;
  guard.classList.toggle('hidden', !on);
  guard.style.display = on ? 'block' : 'none';
}

function anchorLeavesApp(anchor) {
  if (!anchor || anchor.tagName !== 'A') return false;
  const target = (anchor.getAttribute('target') || '').trim().toLowerCase();
  if (target === '_blank') return true;
  const hrefAttr = anchor.getAttribute('href');
  if (hrefAttr == null) return false;
  const href = hrefAttr.trim();
  if (href === '' || href.startsWith('#')) return false;
  let url;
  try {
    url = new URL(anchor.href, location.href);
  } catch (err) {
    return false;
  }
  if (url.protocol === 'javascript:') return false;
  return url.origin !== location.origin;
}

function formLeavesApp(form, submitter) {
  if (!form || form.tagName !== 'FORM') return false;
  // A submit button's formAction IDL is the document URL when formaction is omitted,
  // so only trust it when the attribute is actually set. Otherwise use the form action.
  const action = (submitter && typeof submitter.hasAttribute === 'function' && submitter.hasAttribute('formaction'))
    ? submitter.formAction
    : form.action;
  let url;
  try {
    url = new URL(action, location.href);
  } catch (err) {
    return false;
  }
  return url.origin !== location.origin;
}

function clearPreviewLeaveWatch() {
  if (!previewLeaveWatch) return;
  clearTimeout(previewLeaveWatch.timer);
  previewLeaveWatch = null;
}

// Same view as a fresh load of index.html: checkStoreSession() lands here too.
function returnToKioskHome() {
  clearPreviewLeaveWatch();
  const iframe = document.getElementById('preview-iframe');
  if (iframe) {
    iframe.src = '';
    iframe.classList.add('hidden');
  }
  const video = document.getElementById('preview-video');
  if (video) {
    try { video.pause(); } catch (err) { /* already stopped */ }
    video.classList.add('hidden');
  }
  setPreviewTitleGuard(false);
  [
    'modal-leave-guard',
    'modal-wishlist-view',
    'modal-lightbox',
    'modal-wishlist-auth',
    'modal-label-email',
    'modal-home-confirm',
    'keyboard-wrapper'
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.add('hidden');
    if (id === 'modal-leave-guard') el.style.display = 'none';
  });
  if (typeof navigateTo === 'function') navigateTo('screen-landing');
  else location.href = new URL('./', location.href).href;
}

function showKioskLeaveGuard() {
  const countEl = document.getElementById('leave-guard-count');
  if (!countEl || !document.getElementById('modal-leave-guard')) return;
  if (leaveGuardActive) return;
  leaveGuardActive = true;
  clearPreviewLeaveWatch();
  let remaining = 5;
  countEl.textContent = String(remaining);
  setLeaveGuardVisible(true);
  if (leaveGuardTimer) clearInterval(leaveGuardTimer);
  leaveGuardTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(leaveGuardTimer);
      leaveGuardTimer = null;
      leaveGuardActive = false;
      setLeaveGuardVisible(false);
      returnToKioskHome();
      return;
    }
    countEl.textContent = String(remaining);
  }, 1000);
}

function onPreviewTitleGuardActivate(e) {
  e.preventDefault();
  e.stopPropagation();
  showKioskLeaveGuard();
}

function installKioskLeaveGuard() {
  if (kioskLeaveGuardInstalled) return;
  if (!document.getElementById('modal-leave-guard')) return;
  kioskLeaveGuardInstalled = true;

  // (b) Any window.open is a leave attempt. Do not open the window.
  window.open = function () {
    showKioskLeaveGuard();
    return null;
  };

  // (a) Capture phase so we run before the link navigates or a target handler does.
  const onAnchorClick = (e) => {
    if (e.type === 'auxclick' && e.button !== 1) return;
    const anchor = e.target && e.target.closest ? e.target.closest('a') : null;
    if (!anchor || !anchorLeavesApp(anchor)) return;
    e.preventDefault();
    e.stopPropagation();
    showKioskLeaveGuard();
  };
  document.addEventListener('click', onAnchorClick, true);
  document.addEventListener('auxclick', onAnchorClick, true);

  // (c) Form posts that would leave this origin.
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!formLeavesApp(form, e.submitter || null)) return;
    e.preventDefault();
    e.stopPropagation();
    showKioskLeaveGuard();
  }, true);

  // (d) Title/channel strip. Transparent; only the top 60px, so playback controls stay usable.
  const titleGuard = document.getElementById('preview-title-guard');
  if (titleGuard) {
    titleGuard.addEventListener('click', onPreviewTitleGuardActivate);
    titleGuard.addEventListener('touchend', onPreviewTitleGuardActivate, { passive: false });
  }

  // (d) Fallback: a click inside the preview iframe that opens a new tab blurs this window
  // and hides the document within a second. Play/pause focuses the iframe but stays visible,
  // so it must not show the popup. Show it when the kiosk tab is visible again.
  window.addEventListener('blur', () => {
    const iframe = document.getElementById('preview-iframe');
    if (!iframe || iframe.classList.contains('hidden')) return;
    if (document.activeElement !== iframe) return;
    clearPreviewLeaveWatch();
    const watch = { pending: document.visibilityState === 'hidden' };
    watch.timer = setTimeout(() => {
      if (previewLeaveWatch === watch && !watch.pending) previewLeaveWatch = null;
    }, 1000);
    previewLeaveWatch = watch;
  });

  document.addEventListener('visibilitychange', () => {
    const watch = previewLeaveWatch;
    if (!watch) return;
    if (document.visibilityState === 'hidden') {
      watch.pending = true;
      return;
    }
    if (document.visibilityState === 'visible' && watch.pending) {
      clearPreviewLeaveWatch();
      showKioskLeaveGuard();
    }
  });
}

/* ==================== INITIALIZATION & EVENT LISTENERS ==================== */

/* ==================== STARTUP UPDATE CHECK ==================== */
// The kiosk has no keyboard, so a stale cached page can't be refreshed by hand. At startup
// only, fetch index.html fresh; if it references a different app.js?v= than the one running,
// reload ONCE. A sessionStorage flag means it can never reload twice in one browser session,
// it is skipped once anyone touches the screen or leaves the landing screen, and any error
// (offline, timeout, parse) means do nothing.
const UPDATE_RELOAD_FLAG = 'hive_update_reload_done';

function startupUpdateCheck() {
  try {
    if (!RUNNING_APP_VERSION) return;
    if (sessionStorage.getItem(UPDATE_RELOAD_FLAG)) return;
    let touched = false;
    const markTouched = () => { touched = true; };
    window.addEventListener('pointerdown', markTouched, { once: true, capture: true });
    window.addEventListener('keydown', markTouched, { once: true, capture: true });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const url = new URL('index.html', location.href);
    url.searchParams.set('cb', Date.now());
    fetch(url.toString(), { cache: 'no-store', signal: controller.signal })
      .then((res) => (res.ok ? res.text() : ''))
      .then((html) => {
        const match = html && html.match(/app\.js\?v=([\w.-]+)/);
        if (!match || match[1] === RUNNING_APP_VERSION) return;
        const screen = document.querySelector('.screen.active');
        const idle = !screen || screen.id === 'screen-landing' || screen.id === 'screen-store-login';
        if (touched || !idle || sessionStorage.getItem(UPDATE_RELOAD_FLAG)) return;
        sessionStorage.setItem(UPDATE_RELOAD_FLAG, match[1]);
        location.reload();
      })
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  } catch (e) {
    // never let the update check affect the kiosk
  }
}

document.addEventListener('DOMContentLoaded', () => {
  installKioskLeaveGuard();
  startupUpdateCheck();
  checkStoreSession(); 
  loadGamesFromSupabase();
  checkSavedUserSession();

  document.getElementById('btn-store-login')?.addEventListener('click', handleStoreLogin);
  document.getElementById('search-input')?.addEventListener('input', applyFilters);
  document.getElementById('btn-page-prev')?.addEventListener('click', () => changePage(-1));
  document.getElementById('btn-page-next')?.addEventListener('click', () => changePage(1));

  document.getElementById('screen-landing')?.addEventListener('click', () => {
    logKioskEvent('home_tap');
    navigateTo('screen-browse');
  });

  document.getElementById('btn-cancel')?.addEventListener('click', () => {
    navigateTo('screen-browse');
  });

  document.getElementById('btn-error-reset')?.addEventListener('click', () => {
    navigateTo('screen-landing');
  });

  // --- LABEL EMAIL & PIN MODAL LOGIC ---
  document.getElementById('btn-success-label')?.addEventListener('click', () => {
    document.getElementById('modal-label-email').classList.remove('hidden');
    document.getElementById('label-email-form').classList.remove('hidden');
    document.getElementById('label-pin-form').classList.add('hidden');
    document.getElementById('label-email-success').classList.add('hidden');
    document.getElementById('label-email-input').value = '';
    document.getElementById('label-pin-input').value = '';
    document.getElementById('label-email-error')?.classList.add('hidden');
  });

  document.getElementById('btn-cancel-label')?.addEventListener('click', () => {
    document.getElementById('modal-label-email').classList.add('hidden');
  });

  document.getElementById('btn-submit-label-email')?.addEventListener('click', () => {
    const emailInput = document.getElementById('label-email-input').value.trim();
    const emailError = document.getElementById('label-email-error');
    if (!emailInput) return;
    if (!isValidCustomerEmail(emailInput)) {
      if (emailError) emailError.classList.remove('hidden');
      return;
    }
    if (emailError) emailError.classList.add('hidden');

    saveCustomerEmailToPrintLog(emailInput);

    // Move to PIN Step
    document.getElementById('label-email-form').classList.add('hidden');
    document.getElementById('label-pin-form').classList.remove('hidden');
    pinStepShownAt = Date.now();
    // Put the on-screen keyboard away so it does not cover Skip / Back on the PIN step.
    document.getElementById('keyboard-wrapper')?.classList.add('hidden');
    const labelModal = document.getElementById('modal-label-email');
    labelModal.style.overflowY = ''; labelModal.style.paddingBottom = ''; labelModal.scrollTop = 0;
    document.activeElement?.blur?.();
  });

  // --- PIN FORM Handlers ---
  document.getElementById('btn-back-pin')?.addEventListener('click', () => {
    if (pinStepJustOpened()) return;
    document.getElementById('label-pin-form').classList.add('hidden');
    document.getElementById('label-email-form').classList.remove('hidden');
  });

  document.getElementById('btn-skip-pin')?.addEventListener('click', () => {
    if (pinStepJustOpened()) return;
    labelEmailSubmitted = true;
    renderLabelEmailSuccessCopy();
    document.getElementById('label-pin-form').classList.add('hidden');
    document.getElementById('label-email-success').classList.remove('hidden');
  });

  document.getElementById('btn-submit-label-pin')?.addEventListener('click', async () => {
    if (pinStepJustOpened()) return;
    const pinInput = document.getElementById('label-pin-input').value.trim();
    const emailInput = document.getElementById('label-email-input').value.trim();
    const errorMsg = document.getElementById('label-pin-error');
    
    if (!/^\d{4}$/.test(pinInput)) {
      if (errorMsg) errorMsg.classList.remove('hidden');
      return;
    }
    if (errorMsg) errorMsg.classList.add('hidden');

    labelEmailSubmitted = true;
    renderLabelEmailSuccessCopy();
    document.getElementById('label-pin-form').classList.add('hidden');
    document.getElementById('label-email-success').classList.remove('hidden');
  });

  // --- CLOSE FINAL SUCCESS STATE ---
  document.getElementById('btn-close-label-success')?.addEventListener('click', () => {
    document.getElementById('modal-label-email').classList.add('hidden');
    labelEmailSubmitted = false; 
    navigateTo('screen-landing'); // Return home
  });

  // --- HOME CONFIRMATION MODAL LOGIC ---
  document.getElementById('btn-success-home')?.addEventListener('click', () => {
    if (!labelEmailSubmitted) {
      document.getElementById('modal-home-confirm').classList.remove('hidden');
    } else {
      labelEmailSubmitted = false;
      navigateTo('screen-landing');
    }
  });

  document.getElementById('btn-home-confirm-stay')?.addEventListener('click', () => {
    document.getElementById('modal-home-confirm').classList.add('hidden');
    
    document.getElementById('modal-label-email').classList.remove('hidden');
    document.getElementById('label-email-form').classList.remove('hidden');
    document.getElementById('label-pin-form').classList.add('hidden');
    document.getElementById('label-email-success').classList.add('hidden');
    document.getElementById('label-email-error')?.classList.add('hidden');
  });

  document.getElementById('btn-home-confirm-leave')?.addEventListener('click', () => {
    document.getElementById('modal-home-confirm').classList.add('hidden');
    labelEmailSubmitted = false; 
    navigateTo('screen-landing');
  });

  document.getElementById('btn-user-wishlist')?.addEventListener('click', openUserWishlistView);
  document.getElementById('btn-close-wishlist-view')?.addEventListener('click', closeUserWishlistView);

  document.getElementById('btn-wishlist')?.addEventListener('click', toggleGameWishlistStatus);
  document.getElementById('btn-cancel-wishlist')?.addEventListener('click', closeWishlistAuthModal);
  document.getElementById('btn-save-wishlist')?.addEventListener('click', handleWishlistSubmission);
  document.getElementById('btn-auth-tab-login')?.addEventListener('click', () => setAuthMode('login'));
  document.getElementById('btn-auth-tab-signup')?.addEventListener('click', () => setAuthMode('signup'));

  document.getElementById('btn-lightbox-close')?.addEventListener('click', closeLightbox);
  document.getElementById('btn-lightbox-next')?.addEventListener('click', lightboxNext);
  document.getElementById('btn-lightbox-prev')?.addEventListener('click', lightboxPrev);

  document.getElementById('btn-login')?.addEventListener('click', () => {
    if (currentUser) {
      if (confirm(`Logged in as ${currentUser.email}. Do you want to log out?`)) {
        logoutUser();
      }
    } else {
      openLoginModal();
    }
  });

  document.getElementById('btn-start-print')?.addEventListener('click', () => {
    navigateTo(CART_SERIALS_ENABLED ? 'screen-cart-serial' : 'screen-insert-cartridge');
  });

  document.getElementById('btn-cart-serial-next')?.addEventListener('click', submitCartSerial);
  document.getElementById('btn-cart-serial-back')?.addEventListener('click', () => {
    document.getElementById('keyboard-wrapper')?.classList.add('hidden');
    navigateTo('modal-checkout');
  });

  document.getElementById('terms-agree')?.addEventListener('change', updateCartridgeTermsState);

  document.getElementById('btn-cartridge-done')?.addEventListener('click', async () => {
    if (!document.getElementById('terms-agree')?.checked) return; // terms not agreed: DONE is disabled
    if (CART_SERIALS_ENABLED && !currentCartSerial) { navigateTo('screen-cart-serial'); return; } // never flash without a checked serial
    recordTermsAgreement(selectedGameForWishlist);
    const cartTitle = document.getElementById('printing-cart-title');
    if (cartTitle && selectedGameForWishlist) {
      cartTitle.innerText = selectedGameForWishlist.title || selectedGameForWishlist.name;
    }

    navigateTo('screen-progress');

    if (selectedGameForWishlist) {
      await prepareAndPrintGame(selectedGameForWishlist);
    } else {
      handleHardwareError({
        error_type: 'NO_GAME_SELECTED',
        message: 'No game selected.'
      });
    }

    logoutUser();
  });

  document.getElementById('btn-cartridge-back')?.addEventListener('click', () => {
    navigateTo('modal-checkout');
  });

  /* ==================== PIN RESET LOGIC ==================== */
  document.getElementById('btn-show-reset')?.addEventListener('click', () => {
    document.getElementById('reset-pin-container').classList.remove('hidden');
    document.getElementById('reset-pin-container').classList.add('flex');
    document.getElementById('login-fields-container').classList.add('hidden');
    document.getElementById('reset-msg').classList.add('hidden');
  });

  document.getElementById('btn-cancel-reset')?.addEventListener('click', () => {
    document.getElementById('reset-pin-container').classList.add('hidden');
    document.getElementById('reset-pin-container').classList.remove('flex');
    document.getElementById('login-fields-container').classList.remove('hidden');
  });

  document.getElementById('btn-submit-reset')?.addEventListener('click', async () => {
    const email = document.getElementById('reset-email').value.trim().toLowerCase();
    const newPin = document.getElementById('reset-new-pin').value.trim();
    const msgEl = document.getElementById('reset-msg');

    if (!email || !/^\d{4}$/.test(newPin)) {
      msgEl.innerText = 'Enter a valid email and 4-digit PIN.';
      msgEl.className = 'text-[10px] font-bold text-rose-500';
      msgEl.classList.remove('hidden');
      return;
    }

    msgEl.innerText = 'Verifying account...';
    msgEl.className = 'text-[10px] font-bold text-amber-400';
    msgEl.classList.remove('hidden');

    const { data, error } = await supabaseClient
      .from('users')
      .select('id')
      .eq('email', email)
      .eq('account_type', 'store')
      .single();

    if (error || !data) {
      msgEl.innerText = 'Store email not found in database.';
      msgEl.className = 'text-[10px] font-bold text-rose-500';
      return;
    }

    const { error: updateError } = await supabaseClient
      .from('users')
      .update({ pin: newPin })
      .eq('id', data.id);

    if (updateError) {
      msgEl.innerText = 'System error. Failed to update PIN.';
      msgEl.className = 'text-[10px] font-bold text-rose-500';
    } else {
      msgEl.innerText = 'Success! You can now log in with your new PIN.';
      msgEl.className = 'text-[10px] font-bold text-emerald-400';
      document.getElementById('reset-email').value = '';
      document.getElementById('reset-new-pin').value = '';
      
      setTimeout(() => {
        document.getElementById('reset-pin-container').classList.add('hidden');
        document.getElementById('reset-pin-container').classList.remove('flex');
        document.getElementById('login-fields-container').classList.remove('hidden');
        msgEl.classList.add('hidden');
      }, 3000);
    }
  });

  /* ==================== VIRTUAL KEYBOARD LOGIC ==================== */
  let activeInput = null;
  const Keyboard = window.SimpleKeyboard.default;
  
  function updatePreviewBar(text) {
    const previewBar = document.getElementById("keyboard-preview-bar");
    if (!previewBar || !activeInput) return;

    if (activeInput.type === 'password') {
      previewBar.value = '•'.repeat(text.length);
    } else {
      previewBar.value = text;
    }
  }

  const kioskKeyboard = new Keyboard({
    onChange: input => onChange(input),
    onKeyPress: button => onKeyPress(button),
    theme: "hg-theme-default hg-layout-default dark-theme",
    layout: {
      default: [
        "1 2 3 4 5 6 7 8 9 0 {bksp}",
        "q w e r t y u i o p",
        "a s d f g h j k l @ .com",
        "{shift} z x c v b n m _ - .",
        "{space}"
      ],
      shift: [
        "! @ # $ % ^ & * ( ) {bksp}",
        "Q W E R T Y U I O P",
        "A S D F G H J K L",
        "{shift} Z X C V B N M + -",
        "{space}"
      ]
    },
    display: {
      "{bksp}": "⌫",
      "{shift}": "⇧",
      "{space}": "SPACE"
    }
  });

  function liftLabelEmailForKeyboard(on) {
    const modal = document.getElementById('modal-label-email');
    if (!modal) return;
    const kb = document.getElementById('keyboard-wrapper');
    modal.style.overflowY = on ? 'auto' : '';
    modal.style.paddingBottom = on && kb ? kb.offsetHeight + 'px' : '';
    if (!on || !kb) { modal.scrollTop = 0; return; }
    const next = document.getElementById('btn-submit-label-email');
    const overlap = next ? next.getBoundingClientRect().bottom + 8 - kb.getBoundingClientRect().top : 0;
    if (overlap > 0) modal.scrollTop += overlap;
  }

  // Log In / Sign Up box: keep the focused field (and the button under it) above the keyboard.
  function liftAuthModalForKeyboard(input) {
    const modal = document.getElementById('modal-wishlist-auth');
    const kb = document.getElementById('keyboard-wrapper');
    if (!modal || !kb || modal.classList.contains('hidden') || !modal.contains(input)) return;
    modal.style.paddingBottom = kb.offsetHeight + 'px';
    requestAnimationFrame(() => {
      const kbTop = kb.getBoundingClientRect().top;
      const r = input.getBoundingClientRect();
      const btn = document.getElementById('btn-save-wishlist')?.getBoundingClientRect();
      // Prefer showing the submit button too, but never push the focused field off the top.
      let shift = btn ? Math.min(btn.bottom + 8 - kbTop, r.top - 8) : 0;
      shift = Math.max(shift, r.bottom + 12 - kbTop);
      if (shift > 0 || r.top < 8) modal.scrollTop += shift > 0 ? shift : r.top - 8;
    });
  }

  function onChange(input) {
    if (activeInput) {
      activeInput.value = input;
      activeInput.dispatchEvent(new Event("input", { bubbles: true }));
      updatePreviewBar(input);
    }
  }

  function onKeyPress(button) {
    if (button === "{shift}") {
      let currentLayout = kioskKeyboard.options.layoutName;
      let shiftToggle = currentLayout === "default" ? "shift" : "default";
      kioskKeyboard.setOptions({ layoutName: shiftToggle });
    }
  }

  // Only text-entry fields get the on-screen keyboard. Checkboxes and every other input type
  // (and anything marked data-no-keyboard) must never open it.
  const KEYBOARD_INPUT_TYPES = ['text', 'email', 'password', 'search', 'number'];
  document.querySelectorAll("input, textarea").forEach(input => {
    if (input.id === "keyboard-preview-bar") return;
    if (input.hasAttribute('data-no-keyboard')) return;
    if (input.tagName === 'INPUT' && !KEYBOARD_INPUT_TYPES.includes((input.type || 'text').toLowerCase())) return;

    input.addEventListener("input", (e) => {
      if (activeInput && activeInput.id === e.target.id) {
        kioskKeyboard.setInput(e.target.value, activeInput.id);
        updatePreviewBar(e.target.value);
      }
    });

    input.addEventListener("focus", (e) => {
      activeInput = e.target;
      kioskKeyboard.setOptions({
        inputName: activeInput.id
      });
      kioskKeyboard.setInput(activeInput.value, activeInput.id);
      
      updatePreviewBar(activeInput.value);
      
      document.getElementById("keyboard-wrapper").classList.remove("hidden");
      if (activeInput.id === 'label-email-input') liftLabelEmailForKeyboard(true);
      if (activeInput.id === 'cart-serial-input') liftCartSerialForKeyboard(true);
      liftAuthModalForKeyboard(activeInput);
    });
  });

  document.getElementById("btn-close-keyboard").addEventListener("click", () => {
    document.getElementById("keyboard-wrapper").classList.add("hidden");
    liftLabelEmailForKeyboard(false);
    liftCartSerialForKeyboard(false);
    const authModal = document.getElementById('modal-wishlist-auth');
    if (authModal) { authModal.style.paddingBottom = ''; authModal.scrollTop = 0; }
    if (activeInput) activeInput.blur();
  });

});

installKioskLeaveGuard();
