/* ==========================================================================
   BiliLIST — prototype application logic
   Vanilla JS, no build step. State is persisted to localStorage.
   ========================================================================== */
(function () {
  'use strict';

  var D = window.BiliList;
  var STORE_KEY = 'bililist.prototype.v2';
  var OAUTH_PENDING_KEY = 'bililist.oauth.pending';
  var UI_KEY = 'bililist.ui.v1';
  var MIGRATE_KEY = 'bililist.migrated.';
  var GUIDE_KEY = 'bililist.guide.v1';
  var STARTER_KEY = 'bililist.starter.';
  var SIDENAV_KEY = 'bililist.sidenav.v1';
  var PURCHASE_KEY = 'bililist.purchases.v1';
  var BUDGET_KEY = 'bililist.budgets.v1';
  /* Hard ceilings per period. No cap can ever be saved above these values —
     they keep the chart scales, percentages and totals inside safe ranges. */
  var BUDGET_MAX = { w1: 10000, m1: 45000, m3: 135000, m6: 270000, y1: 500000 };
  /* A single logged item can never cost more than this. */
  var PRICE_MAX = 10000;

  /* When a Supabase session is active, this is the source of truth. The
     localStorage prototype state is only used for demo / offline mode. */
  var cloud = {
    active: false,
    ready: false,
    loading: false,
    userId: null,
    workspaceId: null,
    workspace: null,
    channel: null,
    channelSeq: 0,
    realtime: 'off',
    refreshTimer: null,
    refreshing: false,
    lastWriteAt: 0
  };

  /* ------------------------------------------------------------------ util */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function icon(name, cls) {
    return '<svg class="ic' + (cls ? ' ' + cls : '') + '"><use href="#i-' + name + '"/></svg>';
  }
  function peso(n) { return '₱' + Number(n).toLocaleString('en-PH'); }
  /* item prices always show two decimals, so ₱125.50 never renders as ₱125.5 */
  function money(n) {
    return '₱' + Number(n).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
  var DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var DOW_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MON_LEAD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  function longDate(d) { return DOW[d.getDay()] + ', ' + d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear(); }
  function shortDate(d) { return DOW_SHORT[d.getDay()] + ', ' + d.getDate() + ' ' + MONTHS[d.getMonth()].slice(0, 3); }
  function monthLabel(d) { return MONTHS[d.getMonth()] + ' ' + d.getFullYear(); }

  function memberById(id) {
    for (var i = 0; i < state.members.length; i++) if (state.members[i].id === id) return state.members[i];
    return { initials: '?', name: 'Unknown', role: 'Viewer' };
  }

  /* ----------------------------------------------------------------- state */
  var state = {
    route: 'dashboard',
    signedIn: false,
    user: null,
    workspaces: [],
    lists: JSON.parse(JSON.stringify(D.lists)),
    lifeAdmin: JSON.parse(JSON.stringify(D.lifeAdmin)),
    events: JSON.parse(JSON.stringify(D.events)),
    activity: JSON.parse(JSON.stringify(D.activity)),
    members: JSON.parse(JSON.stringify(D.members)),
    categories: JSON.parse(JSON.stringify(D.categories)),
    inventory: JSON.parse(JSON.stringify(D.pantry)),
    pending: [],
    activeListId: null,
    activeAisleTab: 'tobuy',
    spendingRange: 'w1',
    calMonth: new Date(D.TODAY.getFullYear(), D.TODAY.getMonth(), 1),
    selectedDay: D.iso(D.TODAY),
    addCategory: 'auto',
    addQty: { n: 1, u: 'pcs' },
    addQtyTouched: false,
    editUnit: 'pcs',
    searchQuery: '',
    highlightId: null,
    guideDismissed: false,
    addModal: { open: false, step: 'search', query: '', draft: null },
    editingId: null,
    catPanelOpen: false,
    expandedCats: {},
    /* the create-list / schedule-event dialog (one modal, two modes) */
    plan: { open: false, mode: 'list', kind: 'event', eventId: null },
    /* low-stock warnings derived from the pantry */
    alerts: [],
    /* cloud notifications + invites */
    notifications: [],
    invites: [],
    notifFilter: 'all',   /* all | low_stock | invite */
    inviteToken: '',      /* token from the emailed accept/reject link */
    /* spending: a ledger of priced check-offs + editable budget caps.
       Kept locally so it survives both demo mode and cloud mode. */
    purchases: [],
    budgets: null,
    pendingPurchase: null,
    breakdownMode: 'aisle'   /* 'aisle' | 'item' for "Where it went" */
  };

  /* ------------------------------------------------------- account boot-up */
  function initialsOf(name) {
    var parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    var first = parts[0].charAt(0);
    var second = parts.length > 1 ? parts[parts.length - 1].charAt(0) : (parts[0].charAt(1) || '');
    return (first + second).toUpperCase();
  }

  function prettyName(raw) {
    var pretty = String(raw || '').replace(/[._-]+/g, ' ').trim().replace(/\s+/g, ' ') || 'You';
    return pretty.replace(/\b[a-z]/g, function (ch) { return ch.toUpperCase(); });
  }

  function isUuid(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
  }

  /* There are no demo accounts any more: the household, its members and the
     greeting are all derived from whoever is signed in. */
  function applyUser(user) {
    state.user = user || null;
    state.searchQuery = '';
    state.highlightId = null;

    var email = (user && user.email) || '';
    var meta = (user && user.user_metadata) || {};
    var raw = meta.full_name || meta.name || meta.username || (email ? email.split('@')[0] : 'You');
    var pretty = prettyName(raw);

    state.members = [{
      id: 'me',
      name: pretty,
      email: email,
      initials: initialsOf(pretty),
      role: 'Owner',
      online: true,
      you: true
    }];

    state.workspaces = [{
      id: 'w1',
      name: pretty.split(' ')[0] + "'s household",
      sub: "1 member · You're the owner",
      icon: 'house',
      active: true
    }];

    /* Signed-in accounts get their list from the cloud snapshot. Only demo /
       offline mode seeds a local draft, otherwise the import step would see
       it as data worth migrating into Supabase. */
    if (!S || !S.client) ensureStarterState();
  }

  /* everybody needs at least one list to land on, and a brand-new household
     should see how the dashboard works instead of an empty page */
  function ensureStarterState() {
    if (!state.lists.length) {
      state.lists = [starterList()];
      if (!state.inventory.length) state.inventory = starterPantry();
    }
    var found = false;
    for (var i = 0; i < state.lists.length; i++) {
      if (state.lists[i].id === state.activeListId) found = true;
    }
    if (!found) state.activeListId = state.lists[0].id;
    seedDashboardSamples();
  }

  /* the starter shop is built from D.starter so dates and ids stay fresh */
  function starterList() {
    var owner = (state.members.filter(function (m) { return m.you; })[0] || state.members[0] || { id: 'me' }).id;
    return {
      id: 'l1',
      name: D.starter.listName,
      kind: 'grocery',
      icon: 'cart',
      tint: 'green',
      shared: true,
      items: D.starter.items.map(function (it, i) {
        return {
          id: 'l1i' + (i + 1),
          name: it.name,
          qty: { n: it.n, u: it.u },
          cat: it.cat,
          aisle: catName(it.cat),
          owner: owner,
          done: false,
          pantryAdded: null
        };
      })
    };
  }

  function starterPantry() {
    return D.starter.pantry.map(function (p, i) {
      return {
        id: 'inv-s' + (i + 1),
        name: p.name,
        qty: { n: p.n, u: p.u },
        cat: p.cat,
        expiry: p.expiry || 'On the shelf',
        level: p.level || 'full'
      };
    });
  }

  /* life admin, events and activity are dashboard context, so keep them
     populated even when the cloud workspace only stores lists and items */
  function seedDashboardSamples() {
    var me = you();
    if (!state.lifeAdmin.length) {
      state.lifeAdmin = D.starter.lifeAdmin.map(function (t, i) {
        return { id: 'life-s' + (i + 1), name: t.name, when: t.when, done: false, owner: me.id };
      });
    }
    if (!state.events.length) {
      var linkedList = state.lists[0] ? state.lists[0].id : null;
      state.events = D.starter.events.map(function (e, i) {
        return {
          id: 'ev-s' + (i + 1),
          title: e.title,
          date: D.iso(D.dayOffset(e.dayOffset)),
          time: e.time,
          chip: e.chip,
          kind: e.kind,
          listId: e.listLink ? linkedList : null
        };
      });
    }
    if (!state.activity.length) {
      state.activity = D.starter.activity.map(function (a, i) {
        return {
          id: 'act-s' + (i + 1),
          who: i === 0 ? me.name.split(' ')[0] : 'BiliLIST',
          initials: i === 0 ? me.initials : 'BL',
          text: a.text,
          when: a.when
        };
      });
    }
  }

  function you() {
    for (var i = 0; i < state.members.length; i++) {
      if (state.members[i].you) return state.members[i];
    }
    return state.members[0] || { id: 'me', name: 'You', email: '', initials: '?', role: 'Owner', you: true };
  }

  /* ------------------------------------------------------- category helpers */
  function catById(id) {
    for (var i = 0; i < state.categories.length; i++) {
      if (state.categories[i].id === id) return state.categories[i];
    }
    return null;
  }
  function catName(id, fallback) {
    var c = catById(id);
    return c ? c.name : (fallback || 'Other');
  }
  function catTone(id) {
    var c = catById(id);
    return c ? (c.tone || 'grey') : 'grey';
  }
  function otherCatId() {
    var c = catById('other');
    if (c) return c.id;
    /* Cloud categories use UUID ids, so also look for the category by name. */
    for (var i = 0; i < state.categories.length; i++) {
      if (String(state.categories[i].name || '').toLowerCase() === 'other') return state.categories[i].id;
    }
    return state.categories[0] ? state.categories[0].id : 'other';
  }
  /* longest keyword wins, so "dish soap" beats "soap" */
  function guessCategory(name) {
    var n = String(name || '').toLowerCase();
    var best = null;
    state.categories.forEach(function (c) {
      (c.keywords || []).forEach(function (k) {
        if (k && n.indexOf(k.toLowerCase()) !== -1) {
          if (!best || k.length > best.len) best = { id: c.id, len: k.length };
        }
      });
    });
    return best ? best.id : otherCatId();
  }
  /* the category a new item will land in right now */
  function targetCategory() {
    return state.addCategory === 'auto' ? null : state.addCategory;
  }
  function targetCategoryLabel() {
    if (state.addCategory === 'auto') return 'Auto';
    return catName(state.addCategory);
  }

  /* ---------------------------------------------------------- unit helpers */
  var UNIT_INDEX = null;
  function unitIndex() {
    if (UNIT_INDEX) return UNIT_INDEX;
    UNIT_INDEX = {};
    D.units.forEach(function (g) {
      g.units.forEach(function (u) {
        UNIT_INDEX[u.k.toLowerCase()] = u.k;
        UNIT_INDEX[u.l.toLowerCase()] = u.k;
      });
    });
    return UNIT_INDEX;
  }
  function unitLabel(k) {
    var key = unitIndex()[String(k || '').toLowerCase()] || k;
    for (var i = 0; i < D.units.length; i++) {
      for (var j = 0; j < D.units[i].units.length; j++) {
        if (D.units[i].units[j].k === key) return D.units[i].units[j].l;
      }
    }
    return k || '';
  }
  /* the full definition (limits + step) for a unit */
  function unitDef(k) {
    var key = unitIndex()[String(k || '').toLowerCase()] || k;
    for (var i = 0; i < D.units.length; i++) {
      for (var j = 0; j < D.units[i].units.length; j++) {
        if (D.units[i].units[j].k === key) return D.units[i].units[j];
      }
    }
    return { k: key, l: key, min: 1, max: 99, step: 1 };
  }
  /* validate an amount against its unit. No letters, no nonsense ranges. */
  function validateQty(raw, unitKey) {
    var u = unitDef(unitKey);
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return { ok: false, msg: 'Enter how many you need.' };
    if (/[a-z]/i.test(s)) return { ok: false, msg: 'Numbers only — no letters.' };
    if (!/^\d*\.?\d+$/.test(s)) return { ok: false, msg: 'Enter a number, e.g. 2 or 1.5.' };
    var n = parseFloat(s);
    if (isNaN(n)) return { ok: false, msg: 'Enter a number, e.g. 2 or 1.5.' };
    if (n <= 0) return { ok: false, msg: 'Must be more than 0.' };
    if (n < u.min) return { ok: false, msg: 'Minimum is ' + unitQty(u, u.min) + '.' };
    if (n > u.max) return { ok: false, msg: 'Maximum is ' + unitQty(u, u.max) + ' in one trip.' };
    return { ok: true, n: n, msg: '' };
  }
  /* a sensible example amount for this unit */
  function unitExample(u) {
    if (u.k === 'kg') return '1.5 kg';
    if (u.k === 'g') return '250 g';
    if (u.k === 'L') return '1.5 L';
    if (u.k === 'ml') return '500 ml';
    return '2 ' + u.l;
  }
  /* "1 bottle" / "24 bottles" */
  function unitQty(u, n) {
    var l = u.l;
    if (n === 1) return '1 ' + l;
    if (/^(kg|g|L|ml|pcs)$/.test(l)) return n + ' ' + l;
    if (/(s|x|ch|sh)$/.test(l)) return n + ' ' + l + 'es';
    if (/[^s]$/.test(l)) return n + ' ' + l + 's';
    return n + ' ' + l;
  }
  /* a flat row of unit chips — no native dropdown, so nothing can overflow */
  function unitPicker(selected, id) {
    return '<div class="unit-picker" id="' + id + '">' + D.units.map(function (g) {
      return '<div class="up-group">' +
        '<span class="up-label">' + esc(g.group) + '</span>' +
        '<div class="up-chips">' + g.units.map(function (u) {
          return '<button type="button" class="unit-chip' + (u.k === selected ? ' is-active' : '') + '" data-unit="' + u.k + '">' + esc(u.l) + '</button>';
        }).join('') + '</div>' +
      '</div>';
    }).join('') + '</div>';
  }
  /* {n: 2, u: 'pcs'} -> "2 pcs" */
  function qtyText(q) {
    if (q == null) return '';
    if (typeof q === 'string') return q;
    return unitQty(unitDef(q.u), q.n);
  }
  /* "250 g" -> {n: 250, u: 'g'} */
  function parseQty(str) {
    var m = String(str == null ? '' : str).trim().match(/^([\d]*\.?\d+)\s*(.*)$/);
    if (!m) return { n: 1, u: 'pcs' };
    var rest = (m[2] || '').trim();
    var u = unitIndex()[rest.toLowerCase()] || (rest || 'pcs');
    var n = parseFloat(m[1]);
    return { n: isNaN(n) ? 1 : n, u: u };
  }

  /* ------------------------------------------------------------ suggestions */
  function scoreMatch(query, fields) {
    if (!query) return 0;
    var q = query.toLowerCase();
    var best = 0;
    fields.forEach(function (f) {
      var v = String(f || '').toLowerCase();
      if (!v) return;
      if (v === q) best = Math.max(best, 100);
      else if (v.indexOf(q) === 0) best = Math.max(best, 70);
      else if (v.indexOf(q) !== -1) best = Math.max(best, 50);
      else {
        v.split(/[\s,\-]+/).forEach(function (w) {
          if (w === q) best = Math.max(best, 40);
          else if (w.indexOf(q) === 0) best = Math.max(best, 25);
        });
      }
    });
    return best;
  }

  function suggestionsFor(query, catFilter) {
    var q = query.trim();
    var inCat = function (c) { return !catFilter || catFilter === 'auto' || c === catFilter; };

    var history = D.history.map(function (h) {
      return {
        name: h.name, cat: h.cat, n: h.n, u: h.u,
        meta: 'bought ' + h.times + '× · ' + h.when,
        score: scoreMatch(q, [h.name, h.cat, h.u])
      };
    }).filter(function (h) { return inCat(h.cat) && h.score > 0; })
      .sort(function (a, b) { return b.score - a.score; });

    var catalogue = D.catalogue.map(function (c) {
      return {
        name: c.name, cat: c.cat, n: c.n, u: c.u,
        meta: c.alt || '',
        score: scoreMatch(q, [c.name, c.alt, c.cat, c.u])
      };
    }).filter(function (c) { return inCat(c.cat) && c.score > 0; })
      .sort(function (a, b) { return b.score - a.score; });

    /* already on the active list */
    var list = activeList();
    var onList = list.items.map(function (it) {
      return {
        name: it.name, cat: it.cat, n: it.qty.n, u: it.qty.u,
        meta: it.done ? 'already bought' : 'already on this list',
        score: scoreMatch(q, [it.name])
      };
    }).filter(function (o) { return inCat(o.cat) && o.score > 0; });

    /* no query yet → show what this household buys most often */
    if (!q) {
      history = D.history.slice().sort(function (a, b) { return b.times - a.times; })
        .filter(function (h) { return inCat(h.cat); }).slice(0, 5)
        .map(function (h) {
          return { name: h.name, cat: h.cat, n: h.n, u: h.u, meta: 'bought ' + h.times + '× · ' + h.when, score: 0 };
        });
      catalogue = [];
    }

    /* de-dupe by name, keeping the best entry */
    var seen = {}, merged = [];
    history.concat(onList, catalogue).forEach(function (s) {
      var k = s.name.toLowerCase();
      if (seen[k]) return;
      seen[k] = true;
      merged.push(s);
    });
    return { history: merged.slice(0, 6), all: merged };
  }

  /* the sensible default amount + unit for something the user is typing */
  function defaultQtyFor(name) {
    var res = suggestionsFor(name, null);
    if (res.all.length) {
      var s = res.all[0];
      return { n: s.n, u: s.u };
    }
    return { n: 1, u: 'pc' };
  }

  function readUiState() {
    try {
      return JSON.parse(localStorage.getItem(UI_KEY) || '{}') || {};
    } catch (e) { return {}; }
  }

  function readGuideDismissed() {
    try { return localStorage.getItem(GUIDE_KEY) === '1'; } catch (e) { return false; }
  }

  /* =============================== THEME =================================
     The chosen theme is stored in localStorage and applied to <html> by a
     tiny inline script in index.html before the first paint. This layer only
     flips it at runtime, updates the toggle labels and animates the colours. */
  var THEME_KEY = 'bililist.theme';

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  function themeMedia() {
    return window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  }

  function applyTheme(theme, opts) {
    opts = opts || {};
    var root = document.documentElement;

    if (opts.animate) {
      /* the class enables the colour transition for one switch only */
      root.classList.add('theme-switching');
      window.clearTimeout(applyTheme._timer);
      applyTheme._timer = window.setTimeout(function () {
        root.classList.remove('theme-switching');
      }, 360);
    }

    if (theme === 'dark') root.setAttribute('data-theme', 'dark');
    else root.removeAttribute('data-theme');

    if (opts.persist !== false) {
      try { localStorage.setItem(THEME_KEY, theme); } catch (e) { /* ignore */ }
    }

    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0B624B' : '#FEF0CB');

    var label = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    $$('[data-theme-toggle]').forEach(function (btn) {
      btn.setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
    });
  }

  function toggleTheme() {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark', { animate: true });
  }

  function bindTheme() {
    $$('[data-theme-toggle]').forEach(function (btn) {
      btn.addEventListener('click', toggleTheme);
    });

    /* follow the system preference until the user picks a side */
    var media = themeMedia();
    if (media && media.addEventListener) {
      media.addEventListener('change', function (e) {
        var saved = null;
        try { saved = localStorage.getItem(THEME_KEY); } catch (err) { /* ignore */ }
        if (!saved) applyTheme(e.matches ? 'dark' : 'light', { animate: true, persist: false });
      });
    }
  }

  function saveUiState() {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify({
        activeListId: state.activeListId,
        route: state.route,
        spendingRange: state.spendingRange
      }));
    } catch (e) { /* storage may be unavailable */ }
  }

  function save() {
    /* Signed-in users are persisted in Supabase. Only keep a little UI
       preference locally so a refresh can reopen the same list. */
    if (cloud.active) {
      saveUiState();
      return;
    }
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        signedIn: state.signedIn,
        lists: state.lists,
        lifeAdmin: state.lifeAdmin,
        events: state.events,
        members: state.members,
        categories: state.categories,
        inventory: state.inventory,
        pending: state.pending,
        activeListId: state.activeListId
      }));
    } catch (e) { /* prototype: storage may be unavailable */ }
  }

  function load() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      var data = JSON.parse(raw);
      if (data.lists) state.lists = data.lists;
      if (data.lifeAdmin) state.lifeAdmin = data.lifeAdmin;
      if (data.events) state.events = data.events;
      if (data.members) state.members = data.members;
      if (data.categories) state.categories = data.categories;
      if (data.inventory) state.inventory = data.inventory;
      if (data.pending) state.pending = data.pending;
      if (data.activeListId) state.activeListId = data.activeListId;
      state.signedIn = !!data.signedIn;
      migrateItems();
    } catch (e) { /* ignore malformed state */ }
  }

  /* ------------------------------------------------------- spending store */
  function defaultBudgets() {
    var out = {};
    D.spending.rangeOrder.forEach(function (k) {
      out[k] = D.spending.ranges[k].budget;
    });
    return out;
  }

  function loadSpending() {
    try {
      var raw = localStorage.getItem(PURCHASE_KEY);
      var data = raw ? JSON.parse(raw) : null;
      /* even a corrupted / hand-edited save cannot inject an oversized price */
      state.purchases = Array.isArray(data) ? data.map(function (p) {
        var copy = Object.assign({}, p);
        var n = Number(copy.amount);
        copy.amount = isFinite(n) && n > 0 ? Math.min(n, PRICE_MAX) : 0;
        if (typeof copy.qty === 'string') copy.qty = copy.qty.replace(/\bcarton\b/g, 'box');
        return copy;
      }) : [];
    } catch (e) { state.purchases = []; }

    try {
      var braw = localStorage.getItem(BUDGET_KEY);
      var saved = braw ? JSON.parse(braw) : null;
      state.budgets = defaultBudgets();
      if (saved && typeof saved === 'object') {
        D.spending.rangeOrder.forEach(function (k) {
          var n = Number(saved[k]);
          if (isFinite(n) && n > 0) state.budgets[k] = Math.min(n, BUDGET_MAX[k]);
        });
      }
    } catch (e) { state.budgets = defaultBudgets(); }
  }

  function persistPurchases() {
    try { localStorage.setItem(PURCHASE_KEY, JSON.stringify(state.purchases)); } catch (e) { /* ignore */ }
  }

  function persistBudgets() {
    try { localStorage.setItem(BUDGET_KEY, JSON.stringify(state.budgets)); } catch (e) { /* ignore */ }
  }

  function budgetFor(key) {
    if (!state.budgets) state.budgets = defaultBudgets();
    var n = Number(state.budgets[key]) || D.spending.ranges[key].budget;
    return Math.min(n, BUDGET_MAX[key]);
  }

  /* Older saves stored the aisle as a label and the quantity as free text.
     Move them onto category ids and {n, u} quantity objects. */
  function migrateItems() {
    state.lists.forEach(function (l) {
      l.items.forEach(function (it) {
        if (!it.cat) {
          var match = null;
          state.categories.forEach(function (c) {
            if (c.name.toLowerCase() === String(it.aisle || '').toLowerCase()) match = c.id;
          });
          it.cat = match || otherCatId();
        }
        if (typeof it.qty === 'string') it.qty = parseQty(it.qty);
        if (!it.qty || typeof it.qty !== 'object') it.qty = { n: 1, u: 'pcs' };
        if (it.qty.u === 'run') it.qty.u = 'pcs';
        /* "carton" was retired in favour of the existing "box" unit */
        if (it.qty.u === 'carton') it.qty.u = 'box';
      });
    });
    state.inventory.forEach(function (p) {
      if (typeof p.qty === 'string') p.qty = parseQty(p.qty);
      if (!p.qty || typeof p.qty !== 'object') p.qty = { n: 1, u: 'pcs' };
      if (p.qty.u === 'carton') p.qty.u = 'box';
      if (!p.cat) p.cat = guessCategory(p.name);
    });
  }

  function resetDemo() {
    localStorage.removeItem(STORE_KEY);
    localStorage.removeItem(UI_KEY);
    localStorage.removeItem(GUIDE_KEY);
    localStorage.removeItem(PURCHASE_KEY);
    localStorage.removeItem(BUDGET_KEY);
    location.reload();
  }

  /* ======================================================================
     SUPABASE DATA STORE
     ----------------------------------------------------------------------
     Signed-in accounts read and write the shared workspace in Supabase:
       To Buy / Pantry  -> public.items (done = false / true)
       Inventory        -> public.pantry
       Lists            -> public.lists
       Categories       -> public.categories
     localStorage is only used in demo mode, or as a one-time import source.
     ====================================================================== */
  function cloudMode() { return !!(cloud.active && S.client); }

  function cloudData(res, label) {
    if (!res || res.error) {
      var err = (res && res.error) || new Error('Could not load ' + (label || 'data'));
      throw err;
    }
    return res.data || [];
  }

  function cloudError(prefix, err) {
    console.error(prefix, err);
    var detail = err && (err.message || err.error_description || err.details || err.hint);
    toast(prefix + (detail ? ' — ' + detail : ''));
  }

  function cloudListVisual(kind) {
    if (kind === 'tasks') return { icon: 'tasks', tint: 'gold' };
    if (kind === 'event') return { icon: 'cake', tint: 'blue' };
    if (kind === 'inventory') return { icon: 'box', tint: 'navy' };
    return { icon: 'cart', tint: 'green' };
  }

  function mapCloudCategory(row) {
    return {
      id: row.id,
      name: row.name,
      tone: row.tone || 'grey',
      custom: !!row.is_custom,
      keywords: row.keywords || [],
      sort_order: Number(row.sort_order) || 0
    };
  }

  /* Number(0) || 1 would silently refill an emptied pantry row on refresh */
  function safeQtyNumber(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    var n = Number(value);
    return isFinite(n) && n >= 0 ? n : fallback;
  }

  function mapCloudItem(row) {
    var cat = row.category_id || otherCatId();
    return {
      id: row.id,
      name: row.name,
      qty: { n: safeQtyNumber(row.qty_amount, 1), u: row.qty_unit || 'pcs' },
      cat: cat,
      aisle: catName(cat),
      owner: row.assigned_to === cloud.userId ? 'me' : (row.assigned_to || 'me'),
      done: !!row.done,
      boughtAt: row.bought_at || null,
      pantryAdded: null
    };
  }

  function mapCloudPantry(row) {
    var cat = row.category_id || guessCategory(row.name);
    return {
      id: row.id,
      name: row.name,
      qty: { n: safeQtyNumber(row.qty_amount, 1), u: row.qty_unit || 'pcs' },
      cat: cat,
      expiry: row.expiry || 'On the shelf',
      level: row.level || 'full'
    };
  }

  function mapCloudList(row, items) {
    var visual = cloudListVisual(row.kind);
    return {
      id: row.id,
      name: row.name,
      kind: row.kind || 'grocery',
      icon: visual.icon,
      tint: visual.tint,
      shared: row.is_shared !== false,
      items: items || []
    };
  }

  /* Calendar rows -> the render shape the client calendar already draws:
     { id, title, date:'YYYY-MM-DD', time, chip, kind:'list'|'event', listId } */
  function mapCloudEvent(row) {
    var starts = String(row.starts_at || '');
    /* the household works in one timezone (UTC+8), so the UTC date part does
       not drift across midnight for the times this app schedules */
    var date = starts.slice(0, Math.min(10, starts.length)) || D.iso(D.TODAY);
    var hhmm = starts.slice(11, Math.min(16, starts.length)) || '';
    var timeLabel = row.time_label || (hhmm ? prettyTime(hhmm) : 'All day');
    return {
      id: row.id,
      title: row.title,
      date: date,
      time: timeLabel,
      chip: row.chip || 'Reminder',
      kind: row.kind === 'list' ? 'list' : 'event',
      listId: row.list_id || null
    };
  }

  function prettyTime(hhmm) {
    /* '08:30' -> '8:30 AM' for the cards */
    var parts = String(hhmm || '').split(':');
    var h = parseInt(parts[0], 10), m = parseInt(parts[1], 10) || 0;
    if (isNaN(h)) return '';
    var suffix = h >= 12 ? 'PM' : 'AM';
    var hr = h % 12; if (hr === 0) hr = 12;
    return hr + ':' + String(m).padStart(2, '0') + ' ' + suffix;
  }

  /* a stored label like '5:00 PM' -> the 24h value a time input expects */
  function toTimeInput(label) {
    var s = String(label || '').trim();
    if (!s || /all\s*day/i.test(s)) return '';
    var m = s.match(/^(\d{1,2}):?(\d{2})?\s*(am|pm)?$/i);
    if (!m) return '';
    var h = Number(m[1]);
    var min = Number(m[2] || 0);
    var mer = (m[3] || '').toLowerCase();
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    if (h > 23 || min > 59) return '';
    return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
  }

  /* an event created in the plan dialog -> a starts_at timestamp */
  function eventStartsAt(date, timeLabel) {
    /* the time input gives 24h 'HH:MM'; legacy labels are parsed too */
    var hhmm = String(timeLabel || '').trim();
    var m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
    if (!m) {
      m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(hhmm);
      if (m) {
        var h = parseInt(m[1], 10) % 12;
        if (/PM/i.test(m[3])) h += 12;
        hhmm = String(h).padStart(2, '0') + ':' + m[2];
      } else {
        hhmm = '08:00';
      }
    }
    var d = new Date(date + 'T' + hhmm + ':00');
    if (isNaN(d.getTime())) d = new Date(date + 'T08:00:00');
    return d.toISOString();
  }


  function capRole(role) {
    var r = String(role || 'viewer').toLowerCase();
    return r.charAt(0).toUpperCase() + r.slice(1);
  }

  function mapCloudMembers(rows, profiles, user) {
    var byId = {};
    (profiles || []).forEach(function (p) { byId[p.id] = p; });
    var list = (rows || []).map(function (m) {
      var p = byId[m.user_id] || {};
      var isYou = m.user_id === user.id;
      var name = prettyName(p.full_name || p.username || (isYou ? user.email : 'Member'));
      return {
        id: isYou ? 'me' : m.user_id,
        name: name,
        email: isYou ? (user.email || '') : '',
        initials: initialsOf(name),
        role: capRole(m.role),
        online: !!m.online,
        you: isYou
      };
    });
    if (!list.some(function (m) { return m.you; })) {
      var name = prettyName(user.email || 'You');
      list.unshift({
        id: 'me',
        name: name,
        email: user.email || '',
        initials: initialsOf(name),
        role: 'Owner',
        online: true,
        you: true
      });
    }
    return list;
  }

  function ensureCloudWorkspace(user) {
    return S.client.rpc('ensure_user_workspace').then(function (r) {
      if (r.error) throw r.error;
      var wsId = r.data;
      if (!wsId) throw new Error('No workspace returned');
      return S.client.from('workspaces').select('*').eq('id', wsId).single().then(function (wr) {
        if (wr.error) throw wr.error;
        return wr.data;
      });
    }).catch(function (rpcError) {
      /* If the RPC has not been deployed yet, fall back to an existing
         membership. This keeps older databases usable until schema.sql is run. */
      return S.client.from('workspace_members')
        .select('workspace_id, workspaces(*)')
        .eq('user_id', user.id)
        .limit(1)
        .then(function (r) {
          if (r.error) throw rpcError;
          var row = (r.data || [])[0];
          if (!row || !row.workspaces) throw rpcError;
          return row.workspaces;
        });
    });
  }

  function fetchCloudSnapshot(user, knownWorkspace) {
    var start = knownWorkspace ? Promise.resolve(knownWorkspace) : ensureCloudWorkspace(user);
    return start.then(function (workspace) {
      cloud.workspace = workspace;
      cloud.workspaceId = workspace.id;
      return Promise.all([
        S.client.from('categories').select('*').eq('workspace_id', workspace.id).order('sort_order', { ascending: true }),
        S.client.from('lists').select('*').eq('workspace_id', workspace.id).order('created_at', { ascending: true }),
        S.client.from('pantry').select('*').eq('workspace_id', workspace.id).order('name', { ascending: true }),
        S.client.from('workspace_members').select('user_id, role, online, joined_at').eq('workspace_id', workspace.id),
        S.client.from('events').select('*').eq('workspace_id', workspace.id).order('starts_at', { ascending: true }),
        /* the two new tables may not exist until schema.sql is re-run */
        S.client.from('notifications').select('*').eq('user_id', user.id).order('created_at', { ascending: false }),
        S.client.from('workspace_invites').select('*').eq('workspace_id', workspace.id).order('created_at', { ascending: false }),
        /* all households this account belongs to, for the switcher */
        S.client.rpc('my_workspaces')
      ]).then(function (res) {
        var categories = cloudData(res[0], 'categories');
        var lists = cloudData(res[1], 'lists');
        var pantry = cloudData(res[2], 'pantry');
        var members = cloudData(res[3], 'members');
        var events = cloudData(res[4], 'events');
        var notifications = cloudData(res[5], 'notifications');
        var invites = cloudData(res[6], 'workspace_invites');
        var myWorkspaces = (res[7] && res[7].data) || [];

        /* An account should always have somewhere to put an item. */
        var listsPromise = lists.length
          ? Promise.resolve(lists)
          : S.client.from('lists')
              .insert({ workspace_id: workspace.id, name: 'The weekly shop', kind: 'grocery' })
              .select('*').single()
              .then(function (lr) {
                if (lr.error) throw lr.error;
                return [lr.data];
              });

        return listsPromise.then(function (finalLists) {
          var listIds = finalLists.map(function (l) { return l.id; });
          var itemsPromise = listIds.length
            ? S.client.from('items').select('*').in('list_id', listIds).order('created_at', { ascending: true })
            : Promise.resolve({ data: [], error: null });

          return itemsPromise.then(function (ir) {
            var items = cloudData(ir, 'items');
            var memberIds = members.map(function (m) { return m.user_id; });
            var profilesPromise = memberIds.length
              ? S.client.from('profiles').select('id, username, full_name, avatar').in('id', memberIds)
              : Promise.resolve({ data: [], error: null });

            return profilesPromise.then(function (pr) {
              return {
                workspace: workspace,
                categories: categories,
                lists: finalLists,
                pantry: pantry,
                items: items,
                members: members,
                events: events,
                notifications: notifications,
                invites: invites,
                myWorkspaces: myWorkspaces,
                profiles: cloudData(pr, 'profiles')
              };
            });
          });
        });
      });
    });
  }

  /* -------------------------------------------------- cloud starter data */
  /* A brand-new workspace can still arrive empty: the database only seeds
     categories and one list. Fill it once with the same starter shop the
     demo uses, then read a fresh snapshot so the dashboard is populated. */
  function starterSeeded(workspaceId) {
    try { return localStorage.getItem(STARTER_KEY + workspaceId) === '1'; } catch (e) { return false; }
  }

  function markStarterSeeded(workspaceId) {
    try { localStorage.setItem(STARTER_KEY + workspaceId, '1'); } catch (e) { /* ignore */ }
  }

  function cloudCategoryId(slug, categories) {
    var name = localCategoryName(slug);
    var other = null;
    for (var i = 0; i < categories.length; i++) {
      var cn = String(categories[i].name || '').toLowerCase();
      if (name && cn === name.toLowerCase()) return categories[i].id;
      if (cn === 'other') other = categories[i].id;
    }
    return other;
  }

  function seedCloudStarter(snapshot) {
    if (!snapshot || !snapshot.workspace || !snapshot.lists.length) return Promise.resolve(snapshot);
    if (snapshot.items.length || snapshot.pantry.length) return Promise.resolve(snapshot);

    var workspaceId = snapshot.workspace.id;
    if (starterSeeded(workspaceId)) return Promise.resolve(snapshot);

    var list = snapshot.lists[0];
    var items = D.starter.items.map(function (it) {
      return {
        list_id: list.id,
        name: it.name,
        category_id: cloudCategoryId(it.cat, snapshot.categories),
        qty_amount: it.n,
        qty_unit: it.u,
        done: false,
        assigned_to: cloud.userId
      };
    });
    var pantry = D.starter.pantry.map(function (p) {
      return {
        workspace_id: workspaceId,
        name: p.name,
        category_id: cloudCategoryId(p.cat, snapshot.categories),
        qty_amount: p.n,
        qty_unit: p.u,
        expiry: p.expiry || 'On the shelf',
        level: p.level || 'full'
      };
    });

    return S.client.from('items').insert(items).then(function (r) {
      if (r.error) throw r.error;
      return S.client.from('pantry').insert(pantry);
    }).then(function (r) {
      if (r.error) throw r.error;
      markStarterSeeded(workspaceId);
      return fetchCloudSnapshot(null, snapshot.workspace);
    }).catch(function (err) {
      console.warn('Starter dashboard content skipped', err);
      /* some rows may have landed before the error; show whatever is there */
      return fetchCloudSnapshot(null, snapshot.workspace).catch(function () { return snapshot; });
    });
  }

  function applyCloudSnapshot(snapshot) {
    state.categories = snapshot.categories.length
      ? snapshot.categories.map(mapCloudCategory)
      : JSON.parse(JSON.stringify(D.categories));

    state.inventory = snapshot.pantry.map(mapCloudPantry);
    state.members = mapCloudMembers(snapshot.members, snapshot.profiles, state.user);

    var memberCount = state.members.length;
    var rows = (snapshot.myWorkspaces && snapshot.myWorkspaces.length)
      ? snapshot.myWorkspaces
      : [{ id: snapshot.workspace.id, name: snapshot.workspace.name, kind: snapshot.workspace.kind, role: 'owner', member_count: memberCount }];

    /* the snapshot's data belongs to snapshot.workspace — keep that active;
       clicking another entry in the switcher reloads its own snapshot */
    var activeId = snapshot.workspace.id;

    state.workspaces = rows.map(function (w) {
      var roleText = String(w.role || '').toLowerCase();
      var sub = Number(w.member_count || 1) + ' member' + (Number(w.member_count || 1) === 1 ? '' : 's') + ' · ' +
        (roleText === 'owner' ? "You're the owner" : "You're " + (roleText || 'a member'));
      return {
        id: w.id,
        name: w.name,
        sub: sub,
        icon: w.kind === 'friend_group' ? 'friends' : 'house',
        active: w.id === activeId
      };
    });

    var byList = {};
    snapshot.items.forEach(function (row) {
      if (!byList[row.list_id]) byList[row.list_id] = [];
      byList[row.list_id].push(mapCloudItem(row));
    });
    state.lists = snapshot.lists.map(function (row) {
      return mapCloudList(row, byList[row.id] || []);
    });

    /* the calendar is cloud-authoritative in workspace mode; demo browsers
       keep their seeded examples */
    state.events = (snapshot.events || []).map(mapCloudEvent);
    state.notifications = snapshot.notifications || [];
    state.invites = snapshot.invites || [];
    /* pending rows in the drawer come from the cloud invites table */
    state.pending = state.invites.filter(function (i) {
      return (i.status || 'pending') === 'pending';
    }).map(function (i) {
      return { email: i.email, role: i.role, token: i.token, id: i.id, created_at: i.created_at };
    });

    ensureStarterState();
    var ui = readUiState();
    if (ui.activeListId) {
      for (var i = 0; i < state.lists.length; i++) {
        if (state.lists[i].id === ui.activeListId) { state.activeListId = ui.activeListId; break; }
      }
    }

    cloud.workspace = snapshot.workspace;
    cloud.workspaceId = snapshot.workspace.id;
    cloud.active = true;
    cloud.ready = true;

    /* Cloud data is authoritative. Remove the old prototype blob so a stale
       To Buy / Pantry copy is never left behind in this browser. */
    try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
  }

  function localCategoryName(cat) {
    var c = catById(cat);
    if (c) return c.name;
    for (var i = 0; i < D.categories.length; i++) {
      if (D.categories[i].id === cat) return D.categories[i].name;
    }
    return '';
  }

  function mappedCategoryId(cat, byName) {
    if (isUuid(cat) && catById(cat)) return cat;
    var name = localCategoryName(cat);
    if (name && byName[name.toLowerCase()]) return byName[name.toLowerCase()];
    return byName.other || null;
  }

  /* Normal writes use the UUIDs already in state.categories. This also handles
     old slug ids left in a browser save. */
  function categoryIdFor(cat) {
    var byName = {};
    state.categories.forEach(function (c) { byName[String(c.name || '').toLowerCase()] = c.id; });
    return mappedCategoryId(cat, byName);
  }

  function markMigrated(userId) {
    try { localStorage.setItem(MIGRATE_KEY + userId, '1'); } catch (e) { /* ignore */ }
  }

  function alreadyMigrated(userId) {
    try { return localStorage.getItem(MIGRATE_KEY + userId) === '1'; } catch (e) { return false; }
  }

  /* One-time import of the old localStorage prototype data. It only runs when
     the cloud workspace is still empty, so it can never overwrite real data. */
  function maybeMigrateLocal(user, snapshot) {
    if (alreadyMigrated(user.id)) return Promise.resolve(false);

    var localItems = [];
    state.lists.forEach(function (l) {
      (l.items || []).forEach(function (it) { localItems.push({ list: l, item: it }); });
    });
    var localPantry = state.inventory.slice();

    if (!localItems.length && !localPantry.length) {
      markMigrated(user.id);
      return Promise.resolve(false);
    }
    if (snapshot.items.length || snapshot.pantry.length) {
      markMigrated(user.id);
      return Promise.resolve(false);
    }

    var byName = {};
    snapshot.categories.forEach(function (c) { byName[String(c.name || '').toLowerCase()] = c.id; });

    var chain = Promise.resolve();
    state.categories.forEach(function (c) {
      if (byName[String(c.name || '').toLowerCase()]) return;
      chain = chain.then(function () {
        return S.client.from('categories').insert({
          workspace_id: snapshot.workspace.id,
          name: c.name,
          tone: c.tone || 'grey',
          keywords: c.keywords || [],
          is_custom: true,
          sort_order: 100
        }).select('*').single().then(function (r) {
          if (r.error) throw r.error;
          byName[String(r.data.name || '').toLowerCase()] = r.data.id;
        });
      });
    });

    var emptyCloudLists = snapshot.lists.filter(function (l) {
      return !snapshot.items.some(function (it) { return it.list_id === l.id; });
    });

    return chain.then(function () {
      var plans = [];
      var used = {};
      state.lists.forEach(function (localList, index) {
        var target = null;
        if (index === 0 && emptyCloudLists.length && !used[emptyCloudLists[0].id]) {
          target = emptyCloudLists[0];
          used[target.id] = true;
        }
        plans.push({ local: localList, cloud: target });
      });

      var listChain = Promise.resolve();
      plans.forEach(function (plan) {
        listChain = listChain.then(function () {
          if (plan.cloud) {
            return S.client.from('lists').update({
              name: plan.local.name,
              kind: plan.local.kind || 'grocery'
            }).eq('id', plan.cloud.id).select('*').single().then(function (r) {
              if (r.error) throw r.error;
              plan.cloud = r.data;
            });
          }
          return S.client.from('lists').insert({
            workspace_id: snapshot.workspace.id,
            name: plan.local.name,
            kind: plan.local.kind || 'grocery'
          }).select('*').single().then(function (r) {
            if (r.error) throw r.error;
            plan.cloud = r.data;
          });
        });
      });

      return listChain.then(function () {
        var itemChain = Promise.resolve();
        plans.forEach(function (plan) {
          (plan.local.items || []).forEach(function (item) {
            itemChain = itemChain.then(function () {
              return S.client.from('items').insert({
                list_id: plan.cloud.id,
                name: item.name,
                category_id: mappedCategoryId(item.cat, byName),
                qty_amount: item.qty.n,
                qty_unit: item.qty.u,
                done: !!item.done,
                assigned_to: user.id
              });
            }).then(function (r) {
              if (r.error) throw r.error;
            });
          });
        });

        return itemChain.then(function () {
          var pantryChain = Promise.resolve();
          localPantry.forEach(function (p) {
            pantryChain = pantryChain.then(function () {
              return S.client.from('pantry')
                .select('id, qty_amount, qty_unit')
                .eq('workspace_id', snapshot.workspace.id)
                .ilike('name', p.name)
                .limit(1)
                .then(function (r) {
                  if (r.error) throw r.error;
                  var existing = (r.data || [])[0];
                  var payload = {
                    workspace_id: snapshot.workspace.id,
                    name: p.name,
                    category_id: mappedCategoryId(p.cat, byName),
                    qty_amount: p.qty.n,
                    qty_unit: p.qty.u,
                    expiry: p.expiry || 'On the shelf',
                    level: p.level || 'full'
                  };
                  if (existing) {
                    return S.client.from('pantry').update(payload).eq('id', existing.id);
                  }
                  return S.client.from('pantry').insert(payload);
                });
            }).then(function (r) {
              if (r.error) throw r.error;
            });
          });

          return pantryChain.then(function () {
            markMigrated(user.id);
            try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
            toast('Your local lists were copied to your account.');
            return true;
          });
        });
      });
    }).catch(function (err) {
      console.warn('Local data migration skipped', err);
      return false;
    });
  }

  function hydrateCloud(user) {
    cloud.active = true;
    cloud.loading = true;
    cloud.userId = user.id;
    cloud.ready = false;

    return fetchCloudSnapshot(user).then(function (snapshot) {
      return maybeMigrateLocal(user, snapshot).then(function (migrated) {
        return migrated ? fetchCloudSnapshot(user) : snapshot;
      });
    }).then(function (snapshot) {
      /* only after migration, so real imported data always wins */
      return seedCloudStarter(snapshot);
    }).then(function (snapshot) {
      applyCloudSnapshot(snapshot);
      cloud.loading = false;
      try { startRealtime(); } catch (e) { console.warn('Realtime unavailable', e); }
      return snapshot;
    }).catch(function (err) {
      stopRealtime();
      cloud.loading = false;
      cloud.active = false;
      cloud.ready = false;
      throw err;
    });
  }

  /* Switch to another household the account belongs to. Fetch its workspace
     row first, then run the normal snapshot pipeline against it. */
  function switchWorkspace(id, label) {
    if (!S.client || !id || id === cloud.workspaceId) {
      closeDrawer();
      return;
    }
    cloud.loading = true;
    showAppLoading('Switching to ' + (label || 'household') + '…');
    S.client.from('workspaces').select('*').eq('id', id).single().then(function (r) {
      if (r.error) throw r.error;
      return fetchCloudSnapshot(state.user || { id: cloud.userId }, r.data);
    }).then(function (snapshot) {
      applyCloudSnapshot(snapshot);
      cloud.loading = false;
      hideAppLoading();
      try { startRealtime(); } catch (e) { console.warn('Realtime unavailable', e); }
      closeDrawer();
      render();
      toast('Now in ' + (label || 'that household'));
    }).catch(function (err) {
      cloud.loading = false;
      hideAppLoading();
      cloudError('Could not switch household', err);
    });
  }

  /* ---------------------------------------------------------- realtime sync */
  /* Changes from another device (or another tab) arrive here. They are
     debounced into one snapshot fetch and postponed while the user is typing
     or has a dialog open, so a background refresh never closes an editor. */
  function noteCloudWrite() {
    cloud.lastWriteAt = Date.now();
  }

  function realtimeBusy() {
    if (document.querySelector('#add-modal.show') ||
        document.querySelector('#cat-modal.show') ||
        document.querySelector('#drawer.show') ||
        document.querySelector('#profile-menu.show') ||
        document.querySelector('.item-pop')) {
      return true;
    }
    var ae = document.activeElement;
    return !!(ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName));
  }

  function liveBadgeHtml() {
    if (!cloud.active || cloud.realtime === 'off') return '';
    var live = cloud.realtime === 'SUBSCRIBED';
    return '<span class="live-badge' + (live ? ' is-live' : '') + '" id="live-badge"' +
      ' title="' + (live ? 'Live — changes appear on every device' : 'Connecting to live sync…') + '">' +
      '<i></i><span>' + (live ? 'Live' : 'Connecting') + '</span></span>';
  }

  function updateLiveBadge() {
    var badge = document.getElementById('live-badge');
    if (!badge) return;
    if (cloud.realtime === 'off') { badge.style.display = 'none'; return; }
    badge.style.display = '';
    var live = cloud.realtime === 'SUBSCRIBED';
    badge.classList.toggle('is-live', live);
    badge.setAttribute('title', live ? 'Live — changes appear on every device' : 'Connecting to live sync…');
    var label = badge.querySelector('span');
    if (label) label.textContent = live ? 'Live' : 'Connecting';
  }

  function realtimeRelevant(payload) {
    var row = (payload.new && Object.keys(payload.new).length) ? payload.new : (payload.old || {});
    var i, j;

    if (payload.table === 'items') {
      if (payload.eventType === 'DELETE') {
        for (i = 0; i < state.lists.length; i++) {
          for (j = 0; j < state.lists[i].items.length; j++) {
            if (state.lists[i].items[j].id === row.id) return true;
          }
        }
        return false;
      }
      for (i = 0; i < state.lists.length; i++) {
        if (state.lists[i].id === row.list_id) return true;
      }
      return false;
    }

    if (payload.table === 'lists') {
      if (payload.eventType === 'DELETE') {
        for (i = 0; i < state.lists.length; i++) if (state.lists[i].id === row.id) return true;
        return false;
      }
      return row.workspace_id === cloud.workspaceId;
    }

    if (payload.table === 'pantry') {
      if (payload.eventType === 'DELETE') {
        for (i = 0; i < state.inventory.length; i++) if (state.inventory[i].id === row.id) return true;
        return false;
      }
      return row.workspace_id === cloud.workspaceId;
    }

    if (payload.table === 'categories') {
      if (payload.eventType === 'DELETE') {
        for (i = 0; i < state.categories.length; i++) if (state.categories[i].id === row.id) return true;
        return false;
      }
      return row.workspace_id === cloud.workspaceId;
    }

    if (payload.table === 'workspace_members') {
      return row.workspace_id === cloud.workspaceId;
    }

    return false;
  }

  function onRealtimeEvent(payload) {
    if (!cloud.active || !payload || !realtimeRelevant(payload)) return;
    queueCloudRefresh();
  }

  function queueCloudRefresh() {
    if (!cloud.active || !S.client) return;
    var wait = 250;
    var sinceWrite = Date.now() - (cloud.lastWriteAt || 0);
    if (sinceWrite < 900) wait = 900 - sinceWrite;
    clearTimeout(cloud.refreshTimer);
    cloud.refreshTimer = setTimeout(runCloudRefresh, wait);
  }

  function runCloudRefresh() {
    if (!cloud.active || !S.client) return;
    if (cloud.refreshing) {
      cloud.refreshTimer = setTimeout(runCloudRefresh, 400);
      return;
    }
    if (realtimeBusy()) {
      cloud.refreshTimer = setTimeout(runCloudRefresh, 700);
      return;
    }
    cloud.refreshing = true;
    Promise.resolve()
      .then(function () {
        return fetchCloudSnapshot(state.user || { id: cloud.userId }, cloud.workspace);
      })
      .then(function (snapshot) {
        if (!cloud.active || !state.signedIn) return;
        applyCloudSnapshot(snapshot);
        render();
      })
      .catch(function (err) {
        console.warn('Realtime refresh skipped', err);
      })
      .then(function () {
        cloud.refreshing = false;
      });
  }

  function stopRealtime() {
    if (cloud.refreshTimer) {
      clearTimeout(cloud.refreshTimer);
      cloud.refreshTimer = null;
    }
    var channel = cloud.channel;
    cloud.channel = null;
    cloud.realtime = 'off';
    if (channel && S.client) {
      try { S.client.removeChannel(channel); } catch (e) { /* ignore */ }
    }
    updateLiveBadge();
  }

  function startRealtime() {
    stopRealtime();
    if (!S.client || typeof S.client.channel !== 'function' || !cloud.active || !cloud.workspaceId) return;

    try {
      cloud.channelSeq += 1;
      var channel = S.client.channel('bililist-ws-' + cloud.workspaceId + '-' + cloud.channelSeq);
      ['items', 'lists', 'pantry', 'categories', 'events', 'workspace_members', 'workspace_invites', 'notifications'].forEach(function (table) {
        channel.on('postgres_changes', { event: '*', schema: 'public', table: table }, onRealtimeEvent);
      });

      cloud.channel = channel;
      cloud.realtime = 'connecting';
      updateLiveBadge();

      channel.subscribe(function (status) {
        if (cloud.channel !== channel) return;
        cloud.realtime = status;
        updateLiveBadge();
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          setTimeout(function () {
            if (cloud.active && cloud.channel === channel) startRealtime();
          }, 4000);
        }
      });
    } catch (e) {
      console.warn('Realtime unavailable', e);
      stopRealtime();
    }
  }

  function cloudInsertItem(listId, item) {
    noteCloudWrite();
    return S.client.from('items').insert({
      list_id: listId,
      name: item.name,
      category_id: categoryIdFor(item.cat),
      qty_amount: item.qty.n,
      qty_unit: item.qty.u,
      done: !!item.done,
      assigned_to: cloud.userId
    }).select('*').single().then(function (r) {
      if (r.error) throw r.error;
      return mapCloudItem(r.data);
    });
  }

  function cloudUpdateItem(item) {
    noteCloudWrite();
    return S.client.from('items').update({
      name: item.name,
      category_id: categoryIdFor(item.cat),
      qty_amount: item.qty.n,
      qty_unit: item.qty.u
    }).eq('id', item.id).select('*').single().then(function (r) {
      if (r.error) throw r.error;
      return mapCloudItem(r.data);
    });
  }

  function cloudToggleItem(item, done) {
    noteCloudWrite();
    return S.client.from('items').update({ done: done }).eq('id', item.id).select('*').single().then(function (r) {
      if (r.error) throw r.error;
      return mapCloudItem(r.data);
    });
  }

  function cloudDeleteItem(item) {
    noteCloudWrite();
    return S.client.from('items').delete().eq('id', item.id).then(function (r) {
      if (r.error) throw r.error;
      return true;
    });
  }

  function cloudRefreshPantry() {
    if (!cloud.active) return Promise.resolve();
    return S.client.from('pantry')
      .select('*')
      .eq('workspace_id', cloud.workspaceId)
      .order('name', { ascending: true })
      .then(function (r) {
        if (r.error) throw r.error;
        state.inventory = (r.data || []).map(mapCloudPantry);
      });
  }

  function cloudInsertList(name, kind) {
    noteCloudWrite();
    return S.client.from('lists').insert({
      workspace_id: cloud.workspaceId,
      name: name,
      kind: kind || 'grocery'
    }).select('*').single().then(function (r) {
      if (r.error) throw r.error;
      return mapCloudList(r.data, []);
    });
  }

  /* ---- calendar events ------------------------------------------------------ */
  function cloudInsertEvent(ev) {
    noteCloudWrite();
    return S.client.from('events').insert({
      workspace_id: cloud.workspaceId,
      list_id: ev.listId || null,
      title: ev.title,
      starts_at: eventStartsAt(ev.date, ev.time),
      time_label: ev.time,
      chip: ev.chip,
      kind: ev.kind === 'list' ? 'list' : 'event'
    }).select('*').single().then(function (r) {
      if (r.error) throw r.error;
      return mapCloudEvent(r.data);
    });
  }

  function cloudUpdateEvent(id, ev) {
    noteCloudWrite();
    var patch = {
      title: ev.title,
      starts_at: eventStartsAt(ev.date, ev.time),
      time_label: ev.time,
      chip: ev.chip,
      kind: ev.kind === 'list' ? 'list' : 'event',
      list_id: ev.listId || null
    };
    return S.client.from('events').update(patch).eq('id', id).then(function (r) {
      if (r.error) throw r.error;
      return true;
    });
  }

  function cloudDeleteEvent(id) {
    noteCloudWrite();
    return S.client.from('events').delete().eq('id', id).then(function (r) {
      if (r && r.error) throw r.error;
      return true;
    });
  }

  function cloudInsertCategory(cat) {
    noteCloudWrite();
    var maxOrder = 0;
    state.categories.forEach(function (c) { maxOrder = Math.max(maxOrder, Number(c.sort_order) || 0); });
    return S.client.from('categories').insert({
      workspace_id: cloud.workspaceId,
      name: cat.name,
      tone: cat.tone || 'green',
      keywords: cat.keywords || [],
      is_custom: true,
      sort_order: maxOrder + 1
    }).select('*').single().then(function (r) {
      if (r.error) throw r.error;
      return mapCloudCategory(r.data);
    });
  }

  function cloudUpdateCategory(cat) {
    noteCloudWrite();
    return S.client.from('categories').update({
      name: cat.name,
      tone: cat.tone || 'grey',
      keywords: cat.keywords || []
    }).eq('id', cat.id).then(function (r) {
      if (r.error) throw r.error;
      return true;
    });
  }

  function cloudDeleteCategory(id, fallbackId) {
    noteCloudWrite();
    var chain = Promise.resolve();
    if (fallbackId) {
      chain = chain
        .then(function () { return S.client.from('items').update({ category_id: fallbackId }).eq('category_id', id); })
        .then(function (r) { if (r.error) throw r.error; })
        .then(function () { return S.client.from('pantry').update({ category_id: fallbackId }).eq('category_id', id); })
        .then(function (r) { if (r.error) throw r.error; });
    }
    return chain.then(function () {
      return S.client.from('categories').delete().eq('id', id);
    }).then(function (r) {
      if (r.error) throw r.error;
      return true;
    });
  }

  function cloudAddPantry(entry) {
    noteCloudWrite();
    return S.client.from('pantry')
      .select('id, qty_amount, qty_unit')
      .eq('workspace_id', cloud.workspaceId)
      .ilike('name', entry.name)
      .limit(1)
      .then(function (r) {
        if (r.error) throw r.error;
        var existing = (r.data || [])[0];
        var qty = { n: entry.qty.n, u: entry.qty.u };
        if (existing && existing.qty_unit === entry.qty.u) {
          qty.n = Number(existing.qty_amount) + entry.qty.n;
        }
        var payload = {
          workspace_id: cloud.workspaceId,
          name: entry.name,
          category_id: categoryIdFor(entry.cat),
          qty_amount: qty.n,
          qty_unit: qty.u,
          expiry: entry.expiry || 'On the shelf',
          level: entry.level || 'full'
        };
        if (existing) {
          return S.client.from('pantry').update(payload).eq('id', existing.id).select('*').single();
        }
        return S.client.from('pantry').insert(payload).select('*').single();
      }).then(function (r) {
        if (r.error) throw r.error;
        return mapCloudPantry(r.data);
      });
  }

  function cloudUpdatePantry(entry) {
    noteCloudWrite();
    return S.client.from('pantry').update({
      name: entry.name,
      category_id: categoryIdFor(entry.cat),
      qty_amount: entry.qty.n,
      qty_unit: entry.qty.u,
      expiry: entry.expiry || 'On the shelf',
      level: entry.level || 'full'
    }).eq('id', entry.id).select('*').single().then(function (r) {
      if (r.error) throw r.error;
      return mapCloudPantry(r.data);
    });
  }

  function cloudDeletePantry(entry) {
    noteCloudWrite();
    return S.client.from('pantry').delete().eq('id', entry.id).then(function (r) {
      if (r.error) throw r.error;
      return true;
    });
  }

  /* ----------------------------------------------------------------- toast */
  var toastWrap = null;
  function toast(message) {
    if (!toastWrap) toastWrap = $('#toast-wrap');
    var el = document.createElement('div');
    el.className = 'toast';
    el.innerHTML = icon('check-thin') + '<span>' + esc(message) + '</span>';
    toastWrap.appendChild(el);
    setTimeout(function () {
      el.classList.add('out');
      setTimeout(function () { el.remove(); }, 240);
    }, 2400);
  }

  /* =============================== TOPBAR ================================ */
  function renderTopbar() {
    $$('.sidenav-item').forEach(function (t) {
      var on = t.dataset.route === state.route;
      t.classList.toggle('is-active', on);
      if (on) t.setAttribute('aria-current', 'page');
      else t.removeAttribute('aria-current');
    });
    $$('.mnav-item').forEach(function (t) {
      var on = t.dataset.route === state.route;
      t.classList.toggle('is-active', on);
      if (on) t.setAttribute('aria-current', 'page');
      else t.removeAttribute('aria-current');
    });
    var me = you();
    var ws = activeWorkspace();
    $('#chip-avatar').textContent = me.initials;
    var householdChip = $('#chip-household');
    if (householdChip) householdChip.textContent = ws.name;
    var subChip = $('#chip-sub');
    if (subChip) subChip.textContent = me.name.split(' ')[0] + ' · Household ' + me.role.toLowerCase();
    renderProfileMenu(me, ws);
  }

  /* =============================== SIDENAV =============================== */
  function readSidenavPreference() {
    try {
      var v = localStorage.getItem(SIDENAV_KEY);
      return v === '1' ? true : (v === '0' ? false : null);
    } catch (e) { return null; }
  }

  function applySidenav(collapsed, persist) {
    var nav = $('#sidenav');
    if (!nav) return;
    collapsed = !!collapsed;
    nav.classList.toggle('is-collapsed', collapsed);

    var btn = $('#sidenav-toggle');
    if (btn) {
      var label = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
      btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
    }

    if (persist) {
      try { localStorage.setItem(SIDENAV_KEY, collapsed ? '1' : '0'); } catch (e) { /* ignore */ }
    }
  }

  function bindSidenav() {
    var nav = $('#sidenav');
    if (!nav) return;

    /* no stored choice: collapse on tablet-sized windows so the content
       still has room, but keep the full labels on a desktop */
    var saved = readSidenavPreference();
    applySidenav(saved === null ? window.innerWidth < 1180 : saved, false);

    var btn = $('#sidenav-toggle');
    if (btn) {
      btn.addEventListener('click', function () {
        applySidenav(!nav.classList.contains('is-collapsed'), true);
      });
    }

    var resizeTimer = null;
    window.addEventListener('resize', function () {
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(function () {
        if (readSidenavPreference() === null) applySidenav(window.innerWidth < 1180, false);
      }, 120);
    });
  }

  function activeWorkspace() {
    for (var i = 0; i < state.workspaces.length; i++) {
      if (state.workspaces[i].active) return state.workspaces[i];
    }
    return state.workspaces[0] || { id: 'w1', name: 'My household', sub: '', icon: 'house' };
  }

  function renderProfileMenu(me, ws) {
    $('#pmenu-avatar').textContent = me.initials;
    $('#pmenu-name').textContent = me.name;
    $('#pmenu-mail').textContent = me.email || 'Not signed in';

    $('#pmenu-workspaces').innerHTML = state.workspaces.map(function (w) {
      var ico = w.icon === 'house' ? 'house' : 'friends';
      return '<button class="pmenu-ws' + (w.active ? ' is-active' : '') + '" data-ws="' + w.id + '">' +
        '<span class="pmenu-ws-ico"><svg class="ic"><use href="#i-' + ico + '"/></svg></span>' +
        '<span class="pmenu-ws-text">' +
          '<span class="pmenu-ws-name">' + esc(w.name) + '</span>' +
          '<span class="pmenu-ws-sub">' + esc(w.sub) + '</span>' +
        '</span>' +
        (w.active ? '<span class="pmenu-ws-check"><svg class="ic"><use href="#i-check-thin"/></svg></span>' : '') +
      '</button>';
    }).join('');
  }

  function toggleProfileMenu(force) {
    var pm = $('#profile-menu');
    var open = pm.classList.contains('is-open');
    var next = (force === undefined) ? !open : force;
    pm.classList.toggle('is-open', next);
    $('#btn-profile').setAttribute('aria-expanded', next ? 'true' : 'false');
    syncTopbarMenus();
    return next;
  }

  /* ================================ SEARCH =============================== */
  /* The top search looks through every list plus the pantry. It also filters
     the open list card, so typing never feels detached from the page. */
  function itemMatchesQuery(it, q) {
    if (!q) return true;
    return String(it.name || '').toLowerCase().indexOf(q) !== -1 ||
           qtyText(it.qty).toLowerCase().indexOf(q) !== -1;
  }

  function searchMatches(q) {
    var query = String(q || '').trim().toLowerCase();
    var hits = { lists: [], pantry: [] };
    if (!query) return hits;
    state.lists.forEach(function (l) {
      l.items.forEach(function (it) {
        if (itemMatchesQuery(it, query)) hits.lists.push({ list: l, item: it });
      });
    });
    state.inventory.forEach(function (p) {
      if (itemMatchesQuery(p, query)) hits.pantry.push(p);
    });
    return hits;
  }

  function searchResultHtml() {
    var raw = state.searchQuery.trim();
    if (!raw) return '';
    var hits = searchMatches(raw);
    var total = hits.lists.length + hits.pantry.length;

    var html = '<div class="search-panel-head">' +
      '<span>' + (total
        ? '<b>' + total + '</b> match' + (total === 1 ? '' : 'es') + ' for “' + esc(raw) + '”'
        : 'Nothing matches “' + esc(raw) + '” yet') + '</span>' +
      '<button class="search-add" data-act="add-named" data-name="' + esc(raw) + '">' +
        icon('plus') + 'Add “' + esc(raw) + '”</button>' +
    '</div>';

    if (hits.lists.length) {
      html += '<div class="search-group">' +
        '<div class="search-group-title">On your lists</div>' +
        hits.lists.slice(0, 6).map(function (row) {
          var it = row.item;
          return '<button class="search-result" data-act="goto-item" data-goto-list="' + esc(row.list.id) + '" data-goto-item="' + esc(it.id) + '" data-goto-tab="' + (it.done ? 'pantry' : 'tobuy') + '">' +
            '<span class="sr-ico' + (it.done ? ' is-done' : '') + '">' + icon(it.done ? 'check-thin' : 'cart') + '</span>' +
            '<span class="sr-main">' +
              '<span class="sr-name">' + esc(it.name) + '</span>' +
              '<span class="sr-sub">' + esc(qtyText(it.qty)) + ' · ' + esc(row.list.name) + '</span>' +
            '</span>' +
            '<span class="sr-state' + (it.done ? ' is-done' : '') + '">' + (it.done ? 'Bought' : 'To buy') + '</span>' +
          '</button>';
        }).join('') +
        (hits.lists.length > 6 ? '<div class="search-more">+' + (hits.lists.length - 6) + ' more on your lists</div>' : '') +
      '</div>';
    }

    if (hits.pantry.length) {
      html += '<div class="search-group">' +
        '<div class="search-group-title">In the pantry &amp; inventory</div>' +
        hits.pantry.slice(0, 4).map(function (p) {
          return '<button class="search-result" data-act="goto-pantry" data-goto-item="' + esc(p.id) + '">' +
            '<span class="sr-ico is-done">' + icon(p.level === 'low' ? 'bulb' : 'box') + '</span>' +
            '<span class="sr-main">' +
              '<span class="sr-name">' + esc(p.name) + '</span>' +
              '<span class="sr-sub">' + esc(qtyText(p.qty)) + ' · ' + esc(p.expiry || 'On the shelf') + '</span>' +
            '</span>' +
            '<span class="sr-state' + (p.level === 'low' ? ' is-low' : '') + '">' + (p.level === 'low' ? 'Running low' : 'In stock') + '</span>' +
          '</button>';
        }).join('') +
        (hits.pantry.length > 4 ? '<div class="search-more">+' + (hits.pantry.length - 4) + ' more in the pantry</div>' : '') +
      '</div>';
    }

    return html;
  }

  function renderSearch() {
    var input = $('#global-search');
    var panel = $('#search-results');
    if (!input || !panel) return;

    if (input.value !== state.searchQuery) input.value = state.searchQuery;
    var q = state.searchQuery.trim();
    var clear = $('#search-clear');
    if (clear) clear.hidden = !q;

    if (!q) {
      panel.hidden = true;
      panel.innerHTML = '';
      input.setAttribute('aria-expanded', 'false');
      return;
    }

    panel.innerHTML = searchResultHtml();
    panel.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  function focusFound(id) {
    if (!id) return;
    setTimeout(function () {
      var node = document.querySelector('.item-row[data-id="' + id + '"], .inv-row[data-inv="' + id + '"]');
      if (!node) return;
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(function () {
        node.classList.remove('is-found');
        /* drop the flag too, so re-rendering does not re-highlight forever */
        if (state.highlightId === id) state.highlightId = null;
      }, 2200);
    }, 90);
  }

  /* =============================== DASHBOARD ============================= */
  function activeList() {
    for (var i = 0; i < state.lists.length; i++) if (state.lists[i].id === state.activeListId) return state.lists[i];
    return state.lists[0];
  }
  function toBuyCount(list) {
    return list.items.filter(function (i) { return !i.done; }).length;
  }



  function spaceCard() {
    var icons = { grocery: 'cart', tasks: 'tasks', event: 'cake', inventory: 'box' };
    var tints = {
      grocery:  'background:var(--green-100);color:var(--green-600)',
      tasks:    'background:var(--gold-100);color:var(--gold-600)',
      event:    'background:var(--blue-100);color:#3B7BB5',
      inventory:'background:#E7E9F6;color:var(--navy-600)'
    };
    var rows = state.lists.map(function (l) {
      var n = l.items.length;
      return '<button class="space-item' + (l.id === state.activeListId ? ' is-active' : '') + '" data-list="' + l.id + '">' +
        '<span class="si-ico" style="' + tints[l.kind] + '">' + icon(icons[l.kind] || 'list') + '</span>' +
        '<span class="si-name">' + esc(l.name) + '</span>' +
        '<span class="si-count">' + n + '</span>' +
      '</button>';
    }).join('');

    return '<section class="card space-card">' +
      '<div class="card-head">' +
        '<span class="eyebrow">Your space</span>' +
        '<button class="card-more" data-route="lists">View all ' + icon('arrow-right') + '</button>' +
      '</div>' +
      '<div class="space-list">' + rows + '</div>' +
    '</section>';
  }

  /* ======================= SPENDING (live data) ========================== */
  /* Purchases are captured when an item is checked off (see the price modal).
     Everything below is derived from that ledger, so the mini card, the full
     page and the budget caps always stay in sync. */

  function startOfWeek(d) {
    var x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    x.setHours(0, 0, 0, 0);
    x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); /* Monday */
    return x;
  }

  function spendingWindow(key) {
    var now = new Date();
    var y = now.getFullYear(), m = now.getMonth();
    var start, end;
    switch (key) {
      case 'w1': start = startOfWeek(now); end = new Date(start); end.setDate(end.getDate() + 7); break;
      case 'm1': start = new Date(y, m, 1); end = new Date(y, m + 1, 1); break;
      case 'm3': start = new Date(y, m - 2, 1); end = new Date(y, m + 1, 1); break;
      case 'm6': start = new Date(y, m - 5, 1); end = new Date(y, m + 1, 1); break;
      default:   start = new Date(y, m - 11, 1); end = new Date(y, m + 1, 1); break;
    }
    return { start: start, end: end };
  }

  function purchasesIn(key) {
    var w = spendingWindow(key);
    var from = w.start.getTime(), to = w.end.getTime();
    return state.purchases.filter(function (p) {
      var t = new Date(p.date).getTime();
      return isFinite(t) && t >= from && t < to;
    });
  }

  function sumAmounts(list) {
    return list.reduce(function (n, p) { return n + (Number(p.amount) || 0); }, 0);
  }

  function rangeTotals(key) {
    var amount = sumAmounts(purchasesIn(key));
    var budget = budgetFor(key);
    var meta = D.spending.ranges[key];
    return {
      amount: amount,
      budget: budget,
      left: budget - amount,
      pct: budget > 0 ? Math.min(100, Math.round((amount / budget) * 100)) : 0,
      label: meta.label,
      period: meta.period
    };
  }

  function bucketIndex(p, key) {
    var d = new Date(p.date);
    var day = d.getDay();
    var dow = (day + 6) % 7;                 /* 0 = Monday */
    var dom = d.getDate();
    var monthDiff = (d.getFullYear() - new Date().getFullYear()) * 12 + d.getMonth() - new Date().getMonth();
    switch (key) {
      case 'w1': return dow;
      case 'm1': return Math.min(3, Math.floor((dom - 1) / 7));
      case 'm3': return Math.min(2, 2 + monthDiff);
      case 'm6': return Math.min(5, 5 + monthDiff);
      default:   return Math.min(3, Math.floor(d.getMonth() / 3));
    }
  }

  function bucketLabels(key) {
    if (key === 'w1') return ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
    if (key === 'm1') return ['Wk 1', 'Wk 2', 'Wk 3', 'Wk 4'];
    if (key === 'y1') return ['Q1', 'Q2', 'Q3', 'Q4'];
    var now = new Date(), out = [], count = key === 'm3' ? 3 : 6;
    for (var i = count - 1; i >= 0; i--) {
      var d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      out.push(MONTHS[d.getMonth()].slice(0, 3));
    }
    return out;
  }

  function computeMini(key) {
    var labels = bucketLabels(key);
    var values = labels.map(function () { return 0; });
    purchasesIn(key).forEach(function (p) {
      var i = bucketIndex(p, key);
      if (i >= 0 && i < values.length) values[i] += Number(p.amount) || 0;
    });
    var now = new Date();
    var hot = key === 'w1' ? (now.getDay() + 6) % 7 : -1;
    return { labels: labels, values: values, hot: hot };
  }

  function computeChart(key) {
    var labels = bucketLabels(key);
    if (key === 'w1') labels = D.spending.chart.labels.slice();
    var produce = labels.map(function () { return 0; });
    var dairy = labels.map(function () { return 0; });
    var other = labels.map(function () { return 0; });
    purchasesIn(key).forEach(function (p) {
      var i = bucketIndex(p, key);
      if (i < 0 || i >= labels.length) return;
      var amt = Number(p.amount) || 0;
      if (p.cat === 'produce') produce[i] += amt;
      else if (p.cat === 'dairy') dairy[i] += amt;
      else other[i] += amt;
    });
    return { labels: labels, produce: produce, dairy: dairy, other: other };
  }

  function catLabel(id) {
    for (var i = 0; i < state.categories.length; i++) {
      if (state.categories[i].id === id) return state.categories[i].name;
    }
    return id || 'Other';
  }

  /* keeps the breakdown dots in the same colour family as the chart stacks */
  function toneForCat(name) {
    if (name === 'Produce') return 'green';
    if (name === 'Dairy & eggs') return 'gold';
    return 'wheat';
  }

  function computeBreakdown(key, mode) {
    var byItem = mode === 'item';
    var groups = {};
    purchasesIn(key).forEach(function (p) {
      /* fall back to "Everything else" if an old purchase has no category */
      var cat = p.cat && catLabel(p.cat) !== p.cat ? p.cat : 'other';
      var name = byItem ? (p.name || 'Item') : catLabel(cat);
      if (!groups[name]) groups[name] = { amount: 0, cat: cat, qty: byItem ? (p.qty || '') : '' };
      groups[name].amount += Number(p.amount) || 0;
    });
    var total = 0;
    Object.keys(groups).forEach(function (k) { total += groups[k].amount; });
    return Object.keys(groups).map(function (k) {
      return {
        name: k,
        amount: groups[k].amount,
        pct: total ? Math.round((groups[k].amount / total) * 100) : 0,
        tone: toneForCat(catLabel(groups[k].cat)),
        qty: groups[k].qty
      };
    }).sort(function (a, b) { return b.amount - a.amount; });
  }

  function localDayKey(dateStr) {
    var d = new Date(dateStr);
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  function computeStats(key) {
    var week = purchasesIn('w1');
    var weekAmount = sumAmounts(week);
    var trips = {};
    week.forEach(function (p) {
      var dk = localDayKey(p.date);
      trips[dk] = (trips[dk] || 0) + (Number(p.amount) || 0);
    });
    var perTrip = Object.keys(trips).map(function (k) { return trips[k]; });
    var avg = perTrip.length ? weekAmount / perTrip.length : 0;
    var current = purchasesIn(key);
    var t = rangeTotals(key);
    var noun = function (n, s) { return n + ' ' + s + (n === 1 ? '' : 's'); };

    return [
      { label: 'This week', value: peso(weekAmount),
        delta: week.length ? noun(week.length, 'item') + ' checked off' : 'No shopping logged yet',
        dir: week.length ? 'down' : 'flat', icon: 'wallet' },
      { label: 'Average trip', value: peso(Math.round(avg)),
        delta: perTrip.length ? noun(perTrip.length, 'trip') + ' this week' : 'No trips yet',
        dir: perTrip.length ? 'down' : 'flat', icon: 'cart' },
      { label: 'Items bought', value: String(current.length),
        delta: current.length ? 'Logged in ' + t.label.toLowerCase() : 'Nothing checked off yet',
        dir: current.length ? 'down' : 'flat', icon: 'box' },
      { label: 'Budget left', value: peso(t.left),
        delta: t.left >= 0 ? t.pct + '% of cap used' : 'Over cap for ' + t.period,
        dir: t.left >= 0 ? 'down' : 'up', icon: 'chart' }
    ];
  }

  function spendMiniCard() {
    var sp = D.spending;
    var r = rangeTotals(state.spendingRange);
    var mini = computeMini(state.spendingRange);

    var tabs = sp.rangeOrder.map(function (k) {
      return '<button class="spend-tab' + (state.spendingRange === k ? ' is-active' : '') + '" data-srange="' + k + '">' + sp.rangeLabels[k] + '</button>';
    }).join('');

    var max = Math.max.apply(null, mini.values) || 1;
    var bars = mini.values.map(function (v, i) {
      var cls = i === mini.hot ? 'is-hot' : (v > 0 ? 'is-past' : '');
      var h = v > 0 ? Math.max(6, Math.round((v / max) * 100)) : 2;
      return '<div class="bar-wrap" title="' + mini.labels[i] + ': ' + peso(v) + '">' +
        '<div class="bar ' + cls + '" style="height:' + h + '%"></div>' +
        '<div class="day">' + mini.labels[i] + '</div></div>';
    }).join('');

    var left = r.left;
    var pct = r.pct;

    return '<section class="card spend-card spend-card--click" data-route="spending" role="button" tabindex="0" ' +
        'aria-label="Open the full spending insights module">' +
      '<div class="spend-head">' +
        '<span class="card-title">Spending insights</span>' +
        '<span class="spend-expand">' + icon('arrow-up-right') + '</span>' +
      '</div>' +
      '<div class="spend-tabs" role="tablist">' + tabs + '</div>' +
      '<div class="spend-total"><span class="amt">' + peso(r.amount) + '</span><span class="of">of ' + peso(r.budget) + '</span></div>' +
      '<div class="spend-label">' + esc(r.label) + ' · household budget</div>' +
      '<div class="spend-meter"><i style="width:' + pct + '%"></i></div>' +
      '<div class="mini-chart">' + bars + '</div>' +
      '<div class="spend-note"><span class="dot"></span> ' +
        (left >= 0 ? peso(left) + ' left to spend ' + r.period : peso(Math.abs(left)) + ' over budget for ' + r.period) + '</div>' +
      '<div class="spend-link">Open full spending insights ' + icon('arrow-right') + '</div>' +
    '</section>';
  }

  function tipCard() {
    return '<section class="tip-card">' +
      '<span class="tip-ico">' + icon('bulb') + '</span>' +
      '<div>' +
        '<div class="tip-title">Check before you shop</div>' +
        '<div class="tip-body">A quick peek in your pantry can save a second trip.</div>' +
      '</div>' +
    '</section>';
  }

  /* ------------------------------------------------------ grocery list card */
  function aisleGroups(items) {
    var order = [], map = {};
    items.forEach(function (it) {
      var key = it.cat || otherCatId();
      var label = catName(key, it.aisle);
      /* items that fall back to "Other" keep their own heading (Chores, Party…) */
      if (key === otherCatId() && it.aisle && String(it.aisle).toLowerCase() !== 'other' && it.aisle !== label) {
        key = 'label:' + it.aisle;
        label = it.aisle;
      }
      if (!map[key]) { map[key] = { key: key, name: label, items: [] }; order.push(map[key]); }
      map[key].items.push(it);
    });
    return order;
  }

  function itemRow(it) {
    var m = memberById(it.owner);
    var open = state.editingId === it.id;
    var hit = state.highlightId === it.id;
    return '<div class="item-row' + (it.done ? ' done' : '') + (open ? ' is-open' : '') + (hit ? ' is-found' : '') + '" data-id="' + it.id + '">' +
      '<button class="tick' + (it.done ? ' on' : '') + '" data-act="toggle" aria-label="Toggle ' + esc(it.name) + '"' +
        (it.price ? ' title="Logged at ' + esc(money(it.price)) + '"' : '') + '>' + icon('check') + '</button>' +
      '<span class="item-name"><span class="item-name-txt">' + esc(it.name) + '</span>' +
        (it.price ? '<span class="item-price" title="Price paid">' + esc(money(it.price)) + '</span>' : '') + '</span>' +
      '<span class="item-qty">' + esc(qtyText(it.qty)) + '</span>' +
      '<span class="item-owner"><span class="avatar avatar-sm" title="' + esc(m.name) + '">' + esc(m.initials) + '</span></span>' +
      '<button class="item-edit" data-act="edit-item" aria-label="Edit ' + esc(it.name) + '" title="Edit item">' + icon('pencil') + '</button>' +
      '<button class="item-del" data-act="del" aria-label="Remove ' + esc(it.name) + '">' + icon('trash') + '</button>' +
      (open ? itemPopover(it) : '') +
    '</div>';
  }

  /* the edit popover — opens from the pencil so the row itself stays calm */
  function itemPopover(it) {
    var catOptions = state.categories.map(function (c) {
      return '<option value="' + c.id + '"' + (c.id === it.cat ? ' selected' : '') + '>' + esc(c.name) + '</option>';
    }).join('');
    var ud = unitDef(it.qty.u);
    return '<div class="item-pop" data-pop="' + it.id + '">' +
      '<div class="pop-head">' +
        '<span>Edit item</span>' +
        '<button class="pop-x" data-act="cancel-edit" aria-label="Close">' + icon('x') + '</button>' +
      '</div>' +
      '<label class="pop-label">Name</label>' +
      '<input class="input" id="edit-name" value="' + esc(it.name) + '" aria-label="Item name">' +
      '<label class="pop-label">Quantity</label>' +
      '<div class="pop-qty">' +
        '<input class="input pop-n" id="edit-qty-n" type="text" inputmode="decimal" value="' + it.qty.n + '" aria-label="Amount">' +
        unitPicker(state.editUnit || it.qty.u, 'edit-unit-picker') +
      '</div>' +
      '<p class="qty-hint">Up to ' + unitQty(ud, ud.max) + ' in one trip. Decimals are fine — ' + unitExample(ud) + ' works.</p>' +
      '<p class="qty-error" id="edit-error" hidden></p>' +
      '<label class="pop-label">Category</label>' +
      '<select class="role-select pop-cat" id="edit-cat" aria-label="Category">' + catOptions + '</select>' +
      '<div class="pop-foot">' +
        '<button class="pop-del" data-act="del">Remove</button>' +
        '<span class="grow"></span>' +
        '<button class="pop-cancel" data-act="cancel-edit">Cancel</button>' +
        '<button class="pop-save" data-act="save-item">Save</button>' +
      '</div>' +
    '</div>';
  }

  function showEditError(msg) {
    var el = $('#edit-error');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
  }
  function clearEditError() {
    var el = $('#edit-error');
    if (el) { el.hidden = true; el.textContent = ''; }
  }

  /* ------------------------------------------------------ suggestion panel */
  function suggestPanelHtml(query) {
    var res = suggestionsFor(query, state.addCategory);
    var q = query.trim();

    var catChips = '<button class="sug-cat is-auto' + (state.addCategory === 'auto' ? ' is-active' : '') + '" data-scat="auto">Auto-detect</button>' +
      state.categories.map(function (c) {
        return '<button class="sug-cat tone-' + (c.tone || 'grey') + (state.addCategory === c.id ? ' is-active' : '') + '" data-scat="' + c.id + '">' +
          '<i></i>' + esc(c.name) + '</button>';
      }).join('');

    var rows = res.all.slice(0, 8).map(function (s) {
      var c = catById(s.cat);
      return '<button class="sug-item" data-sug-name="' + esc(s.name) + '" data-sug-cat="' + esc(s.cat) + '" data-sug-n="' + s.n + '" data-sug-u="' + esc(s.u) + '">' +
        '<span class="sug-ico tone-' + (c ? c.tone : 'grey') + '">' + icon('cart') + '</span>' +
        '<span class="sug-text">' +
          '<span class="sug-name">' + esc(s.name) + '</span>' +
          '<span class="sug-meta">' + esc(s.n + ' ' + unitLabel(s.u)) + (s.meta ? ' · ' + esc(s.meta) : '') + '</span>' +
        '</span>' +
        '<span class="sug-cat-label tone-' + (c ? c.tone : 'grey') + '">' + esc(c ? c.name : 'Other') + '</span>' +
      '</button>';
    }).join('');

    var empty = !res.all.length
      ? '<div class="sug-empty">No match yet — you can still add it under a category of your choice.</div>'
      : '';

    var dest = state.addCategory === 'auto' ? catName(guessCategory(q)) : catName(state.addCategory);
    var addRow = q
      ? '<button class="sug-add" data-act="add-query">' + icon('plus') +
          '<span>Add “<b>' + esc(q) + '</b>” to <b>' + esc(dest) + '</b></span>' +
        '</button>'
      : '';

    var ud = unitDef(state.addQty.u);
    var qtyRow = '<div class="sug-qty">' +
      '<div class="sug-qty-top">' +
        '<span class="sug-qty-label">Add as</span>' +
        '<input class="input sug-qty-n" id="sug-qty-n" type="text" inputmode="decimal" value="' + state.addQty.n + '" aria-label="Amount">' +
        '<span class="sug-qty-hint">max ' + unitQty(ud, ud.max) + '</span>' +
      '</div>' +
      unitPicker(state.addQty.u, 'sug-qty-u') +
    '</div>';

    return '<div class="sug-cats">' + catChips + '</div>' +
      qtyRow +
      '<div class="sug-list">' +
        (res.all.length ? '<div class="sug-group-title">' + (q ? 'Suggestions' : 'Frequent in your household') + '</div>' : '') +
        rows + empty + addRow +
      '</div>';
  }

  /* ============================ ADD ITEM MODAL =========================== */
  function openAddModal(seed) {
    state.addModal = {
      open: true,
      step: 'search',
      query: seed || '',
      draft: null
    };
    state.addCategory = 'auto';
    state.addQtyTouched = false;
    state.addQty = defaultQtyFor(seed || '');
    renderAddModal();
    $('#add-modal').classList.add('show');
    document.body.style.overflow = 'hidden';
    setTimeout(function () {
      var el = $('#add-search');
      if (el) { el.focus(); el.select(); }
    }, 60);
  }

  function closeAddModal() {
    state.addModal = { open: false, step: 'search', query: '', draft: null };
    $('#add-modal').classList.remove('show');
    document.body.style.overflow = '';
  }

  /* the second step: review the product before it goes on the list */
  function reviewStep(draft) {
    var catOptions = state.categories.map(function (c) {
      return '<option value="' + c.id + '"' + (c.id === draft.cat ? ' selected' : '') + '>' + esc(c.name) + '</option>';
    }).join('');
    var ud = unitDef(draft.u);
    return '<div class="review">' +
      '<div class="review-head">' + icon('pencil') + '<span>Review before adding</span></div>' +
      '<label class="pop-label">Product name</label>' +
      '<input class="input" id="rv-name" value="' + esc(draft.name) + '" aria-label="Product name">' +
      '<label class="pop-label">How much</label>' +
      '<div class="pop-qty">' +
        '<input class="input pop-n" id="rv-n" type="text" inputmode="decimal" value="' + draft.n + '" aria-label="Amount">' +
        unitPicker(draft.u, 'rv-unit-picker') +
      '</div>' +
      '<p class="qty-hint">Up to ' + unitQty(ud, ud.max) + ' in one trip. Decimals are fine — ' + unitExample(ud) + ' works.</p>' +
      '<p class="qty-error" id="rv-error" hidden></p>' +
      '<label class="pop-label">Category</label>' +
      '<select class="role-select pop-cat" id="rv-cat" aria-label="Category">' + catOptions + '</select>' +
      '<div class="pop-foot">' +
        '<button class="pop-cancel" data-act="add-back">Back to search</button>' +
        '<span class="grow"></span>' +
        '<button class="pop-cancel" data-act="close-add">Cancel</button>' +
        '<button class="pop-save" data-act="confirm-add">Add to list</button>' +
      '</div>' +
    '</div>';
  }

  function renderAddModal() {
    var m = state.addModal;
    if (!m || !m.open) return;
    var box = $('#add-modal-body');
    if (!box) return;

    var head = '<div class="modal-head">' +
      '<div>' +
        '<span class="eyebrow">' + (m.step === 'review' ? 'Step 2 of 2' : 'Step 1 of 2') + ' · ' + esc(activeList().name) + '</span>' +
        '<h2>' + (m.step === 'review' ? 'Check the details' : 'Add an item') + '</h2>' +
      '</div>' +
      '<button class="drawer-close" data-act="close-add" aria-label="Close">' + icon('x') + '</button>' +
    '</div>';

    if (m.step === 'review') {
      box.innerHTML = head + '<div class="modal-body">' + reviewStep(m.draft) + '</div>';
      return;
    }

    var searchBox = '<div class="add-search">' +
      '<div class="add-input">' +
        '<svg class="ic"><use href="#i-search"/></svg>' +
        '<input class="input" id="add-search" placeholder="Search ' + D.catalogue.length + '+ Filipino products — e.g. dishwashing liquid" value="' + esc(m.query) + '" autocomplete="off">' +
      '</div>' +
    '</div>';

    box.innerHTML = head +
      '<div class="modal-body modal-body--add">' +
        searchBox +
        '<div id="add-suggestions">' + suggestPanelHtml(m.query) + '</div>' +
      '</div>';
  }

  /* only the suggestions part changes, so the search box keeps focus */
  function renderAddSuggestions() {
    var host = $('#add-suggestions');
    if (!host) return;
    host.innerHTML = suggestPanelHtml(state.addModal.query);
  }

  /* ---------------------------------------------------------- pantry */
  /* The "Pantry & Inventory" tab is the household inventory: what is already
     on the shelves. Checking an item off in To Buy tops it up. */
  function pantryAddAttrs(p) {
    return 'data-pantry="' + esc(p.name) + '" data-pantry-cat="' + esc(p.cat || '') +
      '" data-pantry-n="' + p.qty.n + '" data-pantry-u="' + esc(p.qty.u) + '"';
  }

  function qtyStepFor(u) {
    var key = String(u || 'pcs');
    if (key === 'kg' || key === 'L') return 0.1;
    if (key === 'g' || key === 'ml') return 50;
    return 1;
  }

  function restockAmount(q) {
    var t = lowThreshold(q);
    var step = qtyStepFor(q && q.u);
    return Math.max(Number(q && q.n) || 0, t * 2, step);
  }

  function pantryStepperHtml(p) {
    return '<span class="qty-stepper">' +
      '<button class="qty-btn" data-act="pantry-down" data-pantry-id="' + esc(p.id) + '" aria-label="Use some ' + esc(p.name) + '">−</button>' +
      '<span class="qty-val">' + esc(qtyText(p.qty)) + '</span>' +
      '<button class="qty-btn" data-act="pantry-up" data-pantry-id="' + esc(p.id) + '" aria-label="Add more ' + esc(p.name) + '">+</button>' +
    '</span>';
  }

  function pantryLevelBtn(p) {
    var low = !!lowStockReason(p);
    return '<button class="p-level' + (low ? ' is-low' : '') + '" data-act="pantry-level" data-pantry-id="' + esc(p.id) + '" ' +
      'title="' + (low ? 'Mark as restocked' : 'Mark as running low') + '" aria-label="' + (low ? 'Mark as restocked' : 'Mark as running low') + '">' +
      icon(low ? 'check-thin' : 'bulb') + '<span>' + (low ? 'Mark full' : 'Mark low') + '</span></button>';
  }

  function inventoryRows(filtered) {
    var rows = filtered || state.inventory;
    if (!rows.length) {
      return '<div class="empty-state">' +
        (state.searchQuery.trim()
          ? 'Nothing in the pantry matches “' + esc(state.searchQuery.trim()) + '”.'
          : 'Nothing in the pantry yet.<br>Check items off your list and they will land here.') +
      '</div>';
    }
    return rows.map(function (p) {
      var reason = lowStockReason(p);
      var low = !!reason;
      var shelf = reason === 'Out' ? 'Out of stock'
        : reason === 'Expired' ? 'Expired'
        : reason === 'Low' ? 'Running low'
        : (p.expiry || 'On the shelf');
      return '<div class="inv-row' + (state.highlightId === p.id ? ' is-found' : '') +
        (low ? ' is-low' : '') + (reason === 'Out' ? ' is-out' : '') + '" data-inv="' + esc(p.id) + '">' +
        '<span class="inv-ico' + (low ? ' is-low' : '') + '">' + icon(low ? 'bulb' : 'box') + '</span>' +
        '<span class="inv-name">' + esc(p.name) + '</span>' +
        '<span class="inv-qty">' + pantryStepperHtml(p) + '</span>' +
        '<span class="inv-exp' + (low ? ' is-low' : '') + '">' + esc(shelf) + '</span>' +
        '<span class="inv-actions">' +
          pantryLevelBtn(p) +
          '<button class="inv-add" ' + pantryAddAttrs(p) + ' aria-label="Add ' + esc(p.name) + ' to the list">' + icon('plus') + ' Add</button>' +
        '</span>' +
      '</div>';
    }).join('');
  }

  function findPantry(id) {
    for (var i = 0; i < state.inventory.length; i++) {
      if (state.inventory[i].id === id) return state.inventory[i];
    }
    return null;
  }

  function lowStockItems() {
    return state.inventory.filter(function (p) { return !!lowStockReason(p); });
  }

  function adjustPantryQty(id, direction) {
    var p = findPantry(id);
    if (!p) return;
    var step = qtyStepFor(p.qty.u);
    var next = Number(p.qty.n) + direction * step;
    var n = Math.max(0, Math.round(next * 1000) / 1000);
    p.qty.n = n;
    if (n <= 0) {
      /* an emptied item stays at zero until it is actively restocked */
      p.level = 'empty';
      p.expiry = 'Out of stock';
    } else {
      p.level = computedLow(p) ? 'low' : 'full';
      if (p.level === 'low') p.expiry = 'Running low';
      else if (/running low|out of stock/i.test(p.expiry || '')) p.expiry = 'Just restocked';
    }
    save();
    render();
    if (cloudMode()) {
      cloudUpdatePantry(p).then(function (saved) {
        var index = state.inventory.indexOf(p);
        if (index !== -1) state.inventory[index] = saved;
        render();
      }).catch(function (err) {
        cloudError('Could not update that pantry item', err);
      });
    }
  }

  function togglePantryLevel(id) {
    var p = findPantry(id);
    if (!p) return;
    var low = !!lowStockReason(p);
    if (low) {
      p.qty.n = restockAmount(p.qty);
      p.level = 'full';
      p.expiry = 'Just restocked';
      toast('“' + p.name + '” marked as restocked');
    } else {
      p.level = 'low';
      p.expiry = 'Running low';
      toast('“' + p.name + '” marked as running low');
    }
    save();
    render();
    if (cloudMode()) {
      cloudUpdatePantry(p).then(function (saved) {
        var index = state.inventory.indexOf(p);
        if (index !== -1) state.inventory[index] = saved;
        render();
      }).catch(function (err) {
        cloudError('Could not update that pantry item', err);
      });
    }
  }

  function addAllLowToList() {
    var lows = lowStockItems();
    if (!lows.length) { toast('Nothing is running low'); return; }
    var list = activeList();
    if (!list) { toast('Create a list first'); return; }
    var added = 0;
    lows.forEach(function (p) {
      var exists = list.items.some(function (it) {
        return !it.done && String(it.name || '').toLowerCase() === String(p.name || '').toLowerCase();
      });
      if (exists) return;
      /* an out-of-stock row has 0 on the shelf — add a sensible restock amount */
      var n = Number(p.qty && p.qty.n) > 0 ? p.qty.n : restockAmount(p.qty);
      pushItem(p.name, { n: n, u: (p.qty && p.qty.u) || 'pcs' }, p.cat);
      added += 1;
    });
    render();
    toast(added
      ? 'Added ' + added + ' low-stock item' + (added === 1 ? '' : 's') + ' to “' + list.name + '”'
      : 'Those items are already on “' + list.name + '”');
  }

  function lowStockCard() {
    var lows = lowStockItems();
    if (!lows.length) return '';
    var shown = lows.slice(0, 3).map(function (p) {
      return '<div class="lowstock-row">' +
        '<span class="inv-ico is-low">' + icon('bulb') + '</span>' +
        '<div class="lowstock-text">' +
          '<b>' + esc(p.name) + '</b>' +
          '<small>' + esc(qtyText(p.qty)) + ' left · ' + esc(p.expiry || 'On the shelf') + '</small>' +
        '</div>' +
        '<button class="p-add" ' + pantryAddAttrs(p) + '>' + icon('plus') + ' Add</button>' +
      '</div>';
    }).join('');
    return '<section class="card lowstock-card">' +
      '<div class="card-head">' +
        '<span class="card-title">' + icon('bell') + ' Running low</span>' +
        '<button class="card-more" data-act="open-alerts">View all ' + lows.length + '</button>' +
      '</div>' +
      '<p class="lowstock-copy">These are almost out. Add them before the next trip.</p>' +
      '<div class="lowstock-rows">' + shown + '</div>' +
      '<button class="lowstock-all" data-act="add-all-low">' + icon('plus') + ' Add all ' + lows.length + ' to this list</button>' +
    '</section>';
  }

  /* checking an item off puts it in the pantry: top up an existing line,
     or create a new one */
  function addToInventory(item) {
    var key = item.name.toLowerCase().trim();
    var existing = null;
    state.inventory.forEach(function (p) {
      if (!existing && p.name.toLowerCase().trim() === key) existing = p;
    });
    if (existing) {
      if (existing.qty.u === item.qty.u) existing.qty.n += item.qty.n;
      else existing.qty = { n: existing.qty.n, u: existing.qty.u };
      /* a top-up must also lift a row that had emptied to zero */
      if (existing.qty.n > 0 && !computedLow(existing)) {
        existing.level = 'full';
        if (/running low|out of stock/i.test(existing.expiry || '')) existing.expiry = 'Just restocked';
      } else if (existing.qty.n > 0 && existing.level === 'empty') {
        existing.level = 'low';
        existing.expiry = 'Running low';
      }
      item.pantryAdded = { merged: true, n: item.qty.n, u: item.qty.u, name: existing.name };
      return existing.name + ' topped up to ' + qtyText(existing.qty);
    }
    var entry = {
      id: 'inv' + Date.now(),
      name: item.name,
      qty: { n: item.qty.n, u: item.qty.u },
      cat: item.cat,
      expiry: 'Just bought',
      level: 'full'
    };
    state.inventory.push(entry);
    item.pantryAdded = { merged: false, n: item.qty.n, u: item.qty.u, id: entry.id };
    return item.name + ' added to the pantry';
  }

  /* and un-checking takes it back out again */
  function removeFromInventory(item) {
    var a = item.pantryAdded;
    if (!a) return;
    if (a.merged) {
      state.inventory.forEach(function (p) {
        if (p.name === a.name && p.qty.u === a.u) {
          p.qty.n = Math.max(0, p.qty.n - a.n);
          if (computedLow(p)) {
            p.level = 'low';
            p.expiry = 'Running low';
          }
        }
      });
    } else {
      state.inventory = state.inventory.filter(function (p) { return p.id !== a.id; });
    }
    item.pantryAdded = null;
  }

  function listCard() {
    var list = activeList();
    var all = list.items;
    var toBuy = all.filter(function (i) { return !i.done; });
    var bought = all.filter(function (i) { return i.done; });
    var tab = state.activeAisleTab;

    var done = bought.length;
    var total = all.length;
    var pct = total ? Math.round((done / total) * 100) : 0;

    /* the top search filters this list too, across every tab. Name and
       quantity only — matching the category name gave false positives
       (searching "egg" matched everything in "Dairy & eggs"). */
    var q = state.searchQuery.trim().toLowerCase();
    var matches = function (it) { return itemMatchesQuery(it, q); };

    /* if the active tab has no hits but another tab does, jump there */
    if (q) {
      var here = (tab === 'pantry' ? bought : toBuy).filter(matches).length;
      var elsewhere = 0;
      if (!here) {
        elsewhere = (tab === 'pantry' ? toBuy : bought).filter(matches).length;
        if (elsewhere) {
          state.activeAisleTab = (tab === 'pantry' ? 'tobuy' : 'pantry');
          tab = state.activeAisleTab;
          toast('No match here — showing the ' + (tab === 'pantry' ? 'Pantry' : 'To Buy') + ' tab instead');
        }
      }
    }

    var body = '';
    var shown = 0;
    var shownTotal = total;
    if (tab === 'inventory') {
      var invItems = state.inventory.filter(function (p) { return itemMatchesQuery(p, q); });
      shown = invItems.length;
      shownTotal = state.inventory.length;
      body = '<div class="inv-head"><span>Item</span><span>On hand</span><span>Shelf life</span><span></span></div>' +
        '<div class="inv-body">' + inventoryRows(invItems) + '</div>';
    } else {
      var items = (tab === 'pantry' ? bought : toBuy).filter(matches);
      shown = items.length;
      var groups = aisleGroups(items).map(function (g) {
        return '<div class="aisle-group">' +
          '<div class="aisle-head">' +
            '<span class="aisle-name"><i class="a-dot"></i>' + esc(g.name) + '</span>' +
            '<span class="aisle-cols"><span>Quantity</span><span>Assigned to</span></span>' +
          '</div>' +
          '<div class="aisle-body">' + g.items.map(itemRow).join('') + '</div>' +
        '</div>';
      }).join('');

      if (!groups) {
        body = '<div class="empty-state">' +
          (q
            ? 'Nothing on this list matches “' + esc(state.searchQuery.trim()) + '”.<br>' +
              '<button class="empty-cta" data-act="add-named" data-name="' + esc(state.searchQuery.trim()) + '">+ Add it to the list</button>'
            : (tab === 'pantry'
              ? 'Nothing in the pantry yet. Items you check off land here automatically.'
              : (list.items.length === 0
                ? 'No items yet. Press “Add item” to start your list.'
                : 'Everything is bought. Nice work — nothing left to pick up.'))) +
        '</div>';
      } else {
        body = groups;
      }
    }

    var nextRun = nextEventForList(list.id, true) || nextEventForList(list.id);
    var nextLabel = 'Not scheduled';
    if (nextRun) nextLabel = dayLabel(nextRun.date) + ' · ' + nextRun.time;
    var occasion = occasionForList(list.id);

    var tabs = [
      { id: 'tobuy', label: 'To Buy', n: toBuy.length },
      { id: 'pantry', label: 'Pantry', n: bought.length },
      { id: 'inventory', label: 'Inventory', n: state.inventory.length }
    ].map(function (t) {
      return '<button class="ls-pill' + (tab === t.id ? ' is-active' : '') + '" data-tab="' + t.id + '">' +
        t.label + ' <span class="pill-count">' + t.n + '</span></button>';
    }).join('');

    return '<section class="card list-card">' +
      '<div class="list-head">' +
        '<div class="list-title-row">' +
          '<div>' +
            '<span class="eyebrow">' +
              (list.kind === 'event' ? 'Occasion list' : list.kind === 'tasks' ? 'Shared task list' : 'Shared grocery list') +
              liveBadgeHtml() +
            '</span>' +
            '<h2>' + esc(list.name) + '</h2>' +
            (occasion
              ? '<div class="list-occasion">' + icon('cake') + ' ' + esc(occasion.occasion) +
                  ' · ' + esc(dayLabel(occasion.date)) + '</div>'
              : '') +
          '</div>' +
          '<div class="list-actions">' +
            '<button class="sq-btn" data-act="open-categories" title="Customize categories" aria-label="Customize categories">' + icon('tag') + '</button>' +
            '<button class="sq-btn" aria-label="More options">' + icon('more') + '</button>' +
            '<button class="btn-share" data-act="share">' + icon('share') + ' Share list</button>' +
          '</div>' +
        '</div>' +
        '<div class="list-meta">' +
          '<span class="m">' + icon('calendar') + ' Next run: <b>' + esc(nextLabel) + '</b>' +
            '<button class="schedule-btn" data-act="schedule-list" data-list-id="' + esc(list.id) + '">' +
              icon(nextRun ? 'calendar' : 'cal-plus') + (nextRun ? ' Reschedule' : ' Schedule') +
            '</button>' +
          '</span>' +
          '<span class="m">' + icon('box') + ' <b>' + total + '</b> items</span>' +
          '<span class="m">' + icon('check') + ' <b>' + done + '</b> done</span>' +
        '</div>' +
        '<div class="list-switch" role="tablist">' + tabs + '</div>' +
      '</div>' +

      '<div class="list-toolbar">' +
        (q
          ? '<span class="find-chip">' + icon('search') +
              'Showing ' + shown + ' of ' + shownTotal + ' for “' + esc(state.searchQuery.trim()) + '”' +
              '<button class="find-chip-x" data-act="clear-search" aria-label="Clear search">' + icon('x') + '</button>' +
            '</span>'
          : '<span class="toolbar-hint">' + icon('search') + 'Search finds any item on your list.</span>') +
        /* you only add shopping items from the To Buy list */
        (tab === 'tobuy'
          ? '<button class="btn-add" data-act="open-add">' + icon('plus') + '<span>Add item</span></button>'
          : '') +
      '</div>' +

      body +

      '<div class="list-foot">' +
        icon('check') +
        '<b>' + done + ' of ' + total + '</b> in the bag' +
        '<span class="bar"><i style="width:' + pct + '%"></i></span>' +
      '</div>' +
    '</section>';
  }

  function lifeCard() {
    var rows = state.lifeAdmin.map(function (t) {
      var m = memberById(t.owner);
      return '<div class="life-item' + (t.done ? ' done' : '') + '" data-life="' + t.id + '">' +
        '<button class="tick' + (t.done ? ' on' : '') + '" data-act="toggle-life">' + icon('check') + '</button>' +
        '<span class="li-name">' + esc(t.name) + '</span>' +
        '<span class="li-when"><b>' + esc(t.when) + '</b> · ' + esc(m.initials) + '</span>' +
      '</div>';
    }).join('');

    return '<section class="card life-card">' +
      '<div class="card-head">' +
        '<span class="card-title">A little life admin</span>' +
        '<button class="card-more" data-route="lists">View tasks ' + icon('arrow-right') + '</button>' +
      '</div>' +
      '<div class="life-items">' + (rows || '<p class="empty-line">Nothing on the list yet.</p>') + '</div>' +
    '</section>';
  }

  /* -------------------------------------------------------------- calendar */
  function eventsOn(dateStr) {
    return state.events.filter(function (e) { return e.date === dateStr; });
  }

  function listById(id) {
    for (var i = 0; i < state.lists.length; i++) if (state.lists[i].id === id) return state.lists[i];
    return null;
  }

  function dayLabel(dateStr) {
    var d = new Date(String(dateStr) + 'T00:00:00');
    if (isNaN(d.getTime())) return dateStr;
    return shortDate(d);
  }

  function sortEvents(a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    var ta = parseTimeLabel(a.time);
    var tb = parseTimeLabel(b.time);
    return (ta.h * 60 + ta.m) - (tb.h * 60 + tb.m);
  }

  function parseTimeLabel(label) {
    var s = String(label || '').trim();
    if (!s || /all\s*day/i.test(s)) return { h: 0, m: 0 };
    var m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!m) return { h: 0, m: 0 };
    var h = Number(m[1]);
    var min = Number(m[2] || 0);
    var mer = (m[3] || '').toLowerCase();
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    return { h: Math.max(0, Math.min(23, h)), m: Math.max(0, Math.min(59, min)) };
  }

  function eventsForList(listId) {
    return state.events.filter(function (e) { return e.listId === listId; }).sort(sortEvents);
  }

  function nextEventForList(listId, onlyTrips) {
    var todayKey = D.iso(D.TODAY);
    var linked = eventsForList(listId).filter(function (e) {
      return !onlyTrips || e.kind === 'list';
    });
    var upcoming = linked.filter(function (e) { return e.date >= todayKey; });
    return upcoming[0] || linked[linked.length - 1] || null;
  }

  function occasionForList(listId) {
    var ev = eventsForList(listId)[0];
    return ev ? { occasion: ev.chip || ev.title, date: ev.date, time: ev.time } : null;
  }

  function openPlanForList(listId) {
    var list = listById(listId);
    if (!list) return;
    openPlanModal('event', null, state.selectedDay);
    var shopping = list.kind === 'grocery' || list.kind === 'event';
    state.plan.name = list.name;
    state.plan.trip = shopping;
    state.plan.listId = shopping ? listId : '';
    state.plan.chip = 'Reminder';
    renderPlanModal();
  }

  function dayAgendaHtml() {
    var day = state.selectedDay || D.iso(D.TODAY);
    var events = eventsOn(day).slice().sort(sortEvents);

    var rows = events.map(function (e) {
      var linked = e.listId ? listById(e.listId) : null;
      var tone = e.kind === 'list' ? 'chip-green' : 'chip-gold';
      return '<div class="agenda-item">' +
        '<span class="agenda-time">' + esc(e.time || 'All day') + '</span>' +
        '<div class="agenda-body">' +
          '<div class="agenda-title">' + esc(e.title) + '</div>' +
          '<div class="agenda-meta">' +
            (linked
              ? '<button class="ci-link" data-list="' + esc(linked.id) + '">' + icon('list') + ' ' + esc(linked.name) + '</button>'
              : '<span class="chip ' + tone + '">' + esc(e.chip || 'Reminder') + '</span>') +
          '</div>' +
        '</div>' +
        '<button class="agenda-del" data-act="del-event" data-event-id="' + esc(e.id) + '" aria-label="Delete ' + esc(e.title) + '">' + icon('trash') + '</button>' +
      '</div>';
    }).join('');

    return '<div class="cal-agenda">' +
      '<div class="ca-head">' +
        '<span>' + esc(dayLabel(day)) + '</span>' +
        '<button class="ca-add" data-act="new-event" data-date="' + esc(day) + '">' + icon('plus') + ' Add</button>' +
      '</div>' +
      (rows || '<p class="ca-empty">Nothing planned yet. Schedule a grocery trip or a reminder.</p>') +
    '</div>';
  }

  function calCard() {
    var m = state.calMonth;
    var first = new Date(m.getFullYear(), m.getMonth(), 1);
    var days = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
    var lead = (first.getDay() + 6) % 7;

    var cells = '';
    for (var i = 0; i < lead; i++) cells += '<div class="cal-day empty"></div>';
    for (var d = 1; d <= days; d++) {
      var date = new Date(m.getFullYear(), m.getMonth(), d);
      var key = D.iso(date);
      var has = eventsOn(key).length > 0;
      var isToday = key === D.iso(D.TODAY);
      var cls = 'cal-day' + (has ? ' has-event' : '') + (isToday ? ' today' : '') + (key === state.selectedDay ? ' selected' : '');
      cells += '<div class="' + cls + '" data-day="' + key + '">' + d + '</div>';
    }

    return '<section class="card cal-card">' +
      '<div class="cal-head">' +
        '<span class="cal-month">' + esc(monthLabel(m)) + '</span>' +
        '<span class="cal-nav">' +
          '<button data-cal="prev" aria-label="Previous month">' + icon('arrow-left') + '</button>' +
          '<button data-cal="next" aria-label="Next month">' + icon('arrow-right') + '</button>' +
          '<button data-cal="add" aria-label="Add event">' + icon('cal-plus') + '</button>' +
        '</span>' +
      '</div>' +
      '<div class="cal-grid">' +
        MON_LEAD.map(function (d) { return '<div class="cal-dow">' + d + '</div>'; }).join('') +
        cells +
      '</div>' +
      '<div class="cal-legend">' +
        '<span><i class="today-dot"></i> Today</span>' +
        '<span><i></i> Scheduled</span>' +
      '</div>' +
      dayAgendaHtml() +
    '</section>';
  }

  function comingCard() {
    var todayKey = D.iso(D.TODAY);
    var upcoming = state.events
      .filter(function (e) { return e.date >= todayKey; })
      .sort(sortEvents)
      .slice(0, 5);

    var rows = upcoming.map(function (e) {
      var d = new Date(e.date + 'T00:00:00');
      var isToday = e.date === todayKey;
      var link = e.listId
        ? '<button class="ci-link" data-list="' + e.listId + '">' + icon('list') + ' ' + esc(e.chip) + '</button>'
        : '<span class="chip ' + (e.kind === 'list' ? 'chip-green' : 'chip-gold') + '">' + esc(e.chip) + '</span>';
      return '<div class="coming-item">' +
        '<div class="ci-date' + (isToday ? ' is-today' : '') + '">' +
          '<span class="d">' + d.getDate() + '</span><span class="m">' + MONTHS[d.getMonth()].slice(0, 3) + '</span>' +
        '</div>' +
        '<div class="ci-body">' +
          '<div class="ci-title" data-act="edit-event" data-event="' + esc(e.id) + '" title="Edit or remove this schedule">' + esc(e.title) + '</div>' +
          '<div class="ci-time">' + icon('clock') + esc(DOW[d.getDay()]) + ' · ' + esc(e.time) + '</div>' +
          '<div class="ci-chips">' + link + '</div>' +
        '</div>' +
      '</div>';
    }).join('');

    return '<section class="card coming-card">' +
      '<div class="card-head">' +
        '<span class="card-title">Coming up</span>' +
        '<button class="card-more" data-act="new-event">' + icon('plus') + '</button>' +
      '</div>' +
      '<div class="coming-list">' + (rows || '<p class="empty-line">Nothing scheduled yet.</p>') + '</div>' +
    '</section>';
  }

  function effortCard() {
    var rows = state.activity.map(function (a) {
      var icons = { share: 'share', check: 'check-thin', push: 'arrow-up-right', join: 'users' };
      return '<div class="effort-item">' +
        '<span class="avatar avatar-sm avatar-muted">' + esc(a.initials) + '</span>' +
        '<div class="ei-text">' +
          '<div>' + esc(a.who) + ' <span style="color:var(--muted)">' + esc(a.text) + '</span></div>' +
          '<div class="ei-when">' + esc(a.when) + '</div>' +
        '</div>' +
      '</div>';
    }).join('');

    return '<section class="card effort-card">' +
      '<div class="card-head">' +
        '<span class="card-title">A shared effort</span>' +
        '<button class="card-more">View all</button>' +
      '</div>' +
      '<div class="effort-list">' + (rows || '<p class="empty-line">No activity yet.</p>') + '</div>' +
    '</section>';
  }

  /* first-time orientation: what the three columns are for */
  function guideCard() {
    if (state.guideDismissed) return '';
    return '<section class="dash-guide" aria-label="Getting started">' +
      '<div class="dg-copy">' +
        '<span class="eyebrow">Getting started</span>' +
        '<h2>Your dashboard, in three steps</h2>' +
        '<p>We added a sample shop so you can see how BiliLIST works. Edit or delete anything you like.</p>' +
      '</div>' +
      '<ol class="dg-steps">' +
        '<li><span class="dg-num">1</span><div><b>Add what you need</b>' +
          '<span>Search for any item, or press “Add item” on your list.</span></div></li>' +
        '<li><span class="dg-num">2</span><div><b>Tick items off as you shop</b>' +
          '<span>Enter the price you paid, then check it off — it moves to your pantry and counts towards spending.</span></div></li>' +
        '<li><span class="dg-num">3</span><div><b>Check your spending</b>' +
          '<span>Open Spending insights to see where the budget went.</span></div></li>' +
      '</ol>' +
      '<div class="dg-actions">' +
        '<button class="btn-new" data-act="open-add">' + icon('plus') + ' Add your first item</button>' +
        '<button class="dg-dismiss" data-act="dismiss-guide">Got it</button>' +
      '</div>' +
    '</section>';
  }

  function renderDashboard() {
    /* the search lives beside the "Shopping & tasks" label instead of as its
       own full-width strip — one shorter box, right where it is used */
    var search =
      '<div class="dash-search" role="search">' +
        '<div class="search-box search-box--dash">' +
          '<svg class="ic" aria-hidden="true"><use href="#i-search"/></svg>' +
          '<input class="input" id="global-search" type="search" placeholder="Search items and pantry…" autocomplete="off" spellcheck="false" aria-label="Search items and pantry" aria-controls="search-results" aria-expanded="false">' +
          '<button class="search-clear" id="search-clear" data-act="clear-search" aria-label="Clear search" hidden>' +
            '<svg class="ic"><use href="#i-x"/></svg>' +
          '</button>' +
        '</div>' +
        '<div class="search-results" id="search-results" role="region" aria-label="Search results" aria-live="polite" hidden></div>' +
      '</div>';

    return '<div class="page">' +
      guideCard() +
      '<div class="dash">' +
        '<div class="dash-col dash-left">' +
          '<span class="dash-label">At a glance</span>' +
          lowStockCard() + spaceCard() + spendMiniCard() + tipCard() +
        '</div>' +
        '<div class="dash-col dash-center">' +
          '<span class="dash-label dash-label-row"><span>Shopping &amp; tasks</span>' +
            '<span class="dash-tools">' + search +
              '<button class="btn-new btn-new-sm" data-act="new-list">' + icon('plus') + ' Add List</button>' +
            '</span>' +
          '</span>' +
          listCard() + lifeCard() +
        '</div>' +
        '<div class="dash-col dash-right">' +
          '<span class="dash-label">Schedule &amp; activity</span>' +
          calCard() + comingCard() + effortCard() +
        '</div>' +
      '</div>' +
    '</div>';
  }

  /* =============================== LISTS PAGE ============================= */
  function listTile(l) {
    var done = l.items.filter(function (i) { return i.done; }).length;
    var pct = l.items.length ? Math.round((done / l.items.length) * 100) : 0;
    var occ = occasionForList(l.id);
    var tints = {
      grocery:  'background:var(--green-100);color:var(--green-600)',
      tasks:    'background:var(--gold-100);color:var(--gold-600)',
      event:    'background:var(--blue-100);color:#3B7BB5',
      inventory:'background:#E7E9F6;color:var(--navy-600)'
    };
    var icons = { grocery: 'cart', tasks: 'tasks', event: 'cake', inventory: 'box' };
    var who = l.items.slice(0, 3).map(function (i) { return memberById(i.owner).initials; })
      .filter(function (v, i, a) { return a.indexOf(v) === i; });

    return '<button class="list-tile" data-list="' + l.id + '">' +
      '<div class="tile-top">' +
        '<span class="tile-ico" style="' + tints[l.kind] + '">' + icon(icons[l.kind] || 'list') + '</span>' +
        '<span class="chip chip-green">' + (l.shared ? 'Shared' : 'Private') + '</span>' +
      '</div>' +
      '<div class="tile-title">' + esc(l.name) + '</div>' +
      (occ
        ? '<div class="tile-event">' + icon('calendar') + ' ' + esc(occ.occasion) + ' · ' + esc(dayLabel(occ.date)) + '</div>'
        : '') +
      '<div class="tile-meta">' + l.items.length + ' items · ' + toBuyCount(l) + ' still to buy</div>' +
      '<div class="tile-bar"><i style="width:' + pct + '%"></i></div>' +
      '<div class="tile-foot">' +
        '<span>' + done + ' of ' + l.items.length + ' done</span>' +
        '<span class="tile-members">' + who.map(function (w) { return '<span class="avatar avatar-sm">' + w + '</span>'; }).join('') + '</span>' +
      '</div>' +
    '</button>';
  }

  function renderLists() {
    var pantryRows = state.inventory.map(function (p) {
      var reason = lowStockReason(p);
      var low = !!reason;
      var shelf = reason === 'Out' ? 'Out of stock'
        : reason === 'Expired' ? 'Expired'
        : reason === 'Low' ? 'Running low'
        : p.expiry;
      return '<div class="pantry-row' + (low ? ' is-low' : '') +
        (reason === 'Out' ? ' is-out' : '') + '" data-inv="' + esc(p.id) + '">' +
        '<span class="pantry-ico' + (low ? ' is-low' : '') + '">' + icon(low ? 'bulb' : 'box') + '</span>' +
        '<div class="p-name">' + esc(p.name) + '</div>' +
        '<div class="p-qty">' + pantryStepperHtml(p) + '</div>' +
        '<div class="p-exp' + (low ? ' is-low' : '') + '">' + esc(shelf) + '</div>' +
        '<div class="p-actions">' +
          pantryLevelBtn(p) +
          (low
            ? '<button class="p-add" ' + pantryAddAttrs(p) + '>' + icon('plus') + ' Add</button>'
            : '<span class="p-ok">' + icon('check-thin') + ' In stock</span>') +
        '</div>' +
      '</div>';
    }).join('');

    return '<div class="page">' +
      '<div class="page-head">' +
        '<div>' +
          '<h1>My lists</h1>' +
          '<p>Every grocery run, chore and event in one place.</p>' +
        '</div>' +

      '</div>' +
      '<div class="list-grid">' + state.lists.map(listTile).join('') + '</div>' +

      '<div class="page-head" style="margin-top:30px">' +
        '<div>' +
          '<h1 style="font-size:19px">Pantry &amp; inventory</h1>' +
          '<p>What you already have at home, so nobody buys it twice.</p>' +
        '</div>' +
        '<div class="page-head-actions">' +
          '<button class="btn-new" data-act="new-pantry">' + icon('plus') + ' Add an item</button>' +
        '</div>' +
      '</div>' +
      '<section class="card pantry-card">' +
        '<div class="pantry-head">' +
          '<span>Item</span><span>On hand</span><span>Shelf life</span><span></span>' +
        '</div>' +
        pantryRows +
      '</section>' +
    '</div>';
  }

  /* ============================= SPENDING PAGE ============================ */
  function renderSpending() {
    var sp = D.spending;
    var key = state.spendingRange;
    var r = rangeTotals(key);
    var ch = computeChart(key);
    var totals = ch.labels.map(function (_, i) { return ch.produce[i] + ch.dairy[i] + ch.other[i]; });
    var rawMax = Math.max.apply(null, totals) || 0;
    /* round the scale up to a tidy number so the bars never touch the ceiling */
    var step = rawMax <= 100 ? 50 : rawMax <= 500 ? 100 : rawMax <= 2000 ? 500 : 1000;
    var scale = rawMax > 0 ? Math.ceil(rawMax / step) * step : step;
    var capNames = { w1: 'weekly', m1: 'monthly', m3: '3-month', m6: '6-month', y1: '12-month' };
    var todayIdx = key === 'w1' ? (new Date().getDay() + 6) % 7 : -1;

    var cols = ch.labels.map(function (label, i) {
      var pv = ch.produce[i], dv = ch.dairy[i], ov = ch.other[i];
      /* flex-column stacks top-to-bottom, so draw produce first (top segment) */
      var segs = [];
      if (pv > 0) segs.push('<div class="seg s1" style="height:' +
        Math.max(5, Math.round(pv / scale * 100)) + '%" title="Produce: ' + money(pv) + '"></div>');
      if (dv > 0) segs.push('<div class="seg s2" style="height:' +
        Math.max(5, Math.round(dv / scale * 100)) + '%" title="Dairy &amp; eggs: ' + money(dv) + '"></div>');
      if (ov > 0) segs.push('<div class="seg s3" style="height:' +
        Math.max(5, Math.round(ov / scale * 100)) + '%" title="Everything else: ' + money(ov) + '"></div>');
      if (segs.length) segs[0] = segs[0].replace('class="seg ', 'class="seg seg-top ');
      return '<div class="chart-col' + (i === todayIdx ? ' is-today' : '') + '">' +
        '<span class="val">' + (totals[i] > 0 ? peso(totals[i]) : '') + '</span>' +
        '<div class="stack">' + segs.join('') + '</div>' +
        '<div class="bar-base"></div>' +
        '<span class="lbl">' + label + '</span>' +
      '</div>';
    }).join('');

    var chartPlot =
      '<div class="chart-plot">' +
        '<div class="chart-y"><span>' + peso(scale) + '</span><span>' + peso(scale / 2) + '</span><span>₱0</span></div>' +
        '<div class="chart-lines"><i></i><i></i><i></i></div>' +
        '<div class="chart-area">' + cols + '</div>' +
      '</div>';

    var stats = computeStats(key).map(function (s) {
      return '<div class="stat' + (s.label === 'Budget left' ? ' stat--budget" data-act="edit-budget" role="button" tabindex="0" title="Edit budget caps' : '') + '">' +
        '<div class="s-label">' + icon(s.icon) + esc(s.label) +
          (s.label === 'Budget left' ? '<span class="stat-edit">' + icon('pencil') + '</span>' : '') + '</div>' +
        '<div class="s-value">' + esc(s.value) + '</div>' +
        '<div class="s-delta ' + s.dir + '">' + esc(s.delta) + '</div>' +
      '</div>';
    }).join('');

    var rows = computeBreakdown(key, state.breakdownMode);
    var breakdown = rows.length
      ? rows.map(function (b) {
          return '<div class="breakdown-row">' +
            '<div class="bd-top"><span class="bd-name"><i class="bd-dot tone-' + b.tone + '"></i>' +
              '<b>' + esc(b.name) + '</b>' + (b.qty ? '<small class="bd-qty">' + esc(b.qty) + '</small>' : '') +
              '</span><span>' + money(b.amount) + '</span></div>' +
            '<div class="bd-bar"><i style="width:' + b.pct + '%"></i></div>' +
            '<div class="bd-pct">' + b.pct + '% of household spending</div>' +
          '</div>';
        }).join('')
      : '<div class="empty-note">No purchases logged yet. Check off an item and enter its price to see it here.</div>';

    var recent = purchasesIn(key).slice().sort(function (a, b) {
      return new Date(b.date) - new Date(a.date);
    }).slice(0, 8);
    var recentHtml = recent.length
      ? '<section class="card recent-buys">' +
          '<div class="card-head"><span class="card-title">Logged purchases</span>' +
            '<span class="card-more">' + recent.length + ' in ' + esc(r.label.toLowerCase()) + '</span></div>' +
          recent.map(function (p) {
            var d = new Date(p.date);
            return '<div class="buy-row">' +
              '<span class="buy-date">' + DOW_SHORT[d.getDay()] + ' ' + d.getDate() + '</span>' +
              '<span class="buy-name">' + esc(p.name) +
                (p.qty ? '<small>' + esc(p.qty) + '</small>' : '') + '</span>' +
              '<span class="buy-cat">' + esc(catLabel(p.cat)) + '</span>' +
              '<span class="buy-amt">' + money(p.amount) + '</span>' +
            '</div>';
          }).join('') +
        '</section>'
      : '';

    return '<div class="page">' +
      '<div class="page-head">' +
        '<div>' +
          '<h1>Spending insights</h1>' +
          '<p>' + esc(r.label) + ' · household of 4 · shared across every list</p>' +
        '</div>' +
        '<div class="page-head-actions">' +
          '<button class="btn-new" data-act="edit-budget">' + icon('pencil') + ' Edit budget</button>' +
          '<button class="btn-new" data-act="export">' + icon('arrow-up-right') + ' Export</button>' +
        '</div>' +
      '</div>' +

      '<div class="stat-grid">' + stats + '</div>' +

      '<div class="spend-layout">' +
        '<section class="card big-chart">' +
          '<div class="big-chart-head">' +
            '<div>' +
              '<div class="big-amount">' + peso(r.amount) + '</div>' +
              '<div class="sub">of ' + peso(r.budget) + ' ' + (capNames[key] || '') + ' budget · ' +
                (r.left >= 0 ? peso(r.left) + ' left' : peso(Math.abs(r.left)) + ' over') + '</div>' +
              '<button class="budget-edit" data-act="edit-budget">' + icon('pencil') + ' Edit cap</button>' +
            '</div>' +
            '<div class="spend-tabs">' +
              sp.rangeOrder.map(function (k) {
                return '<button class="spend-tab' + (key === k ? ' is-active' : '') + '" data-srange="' + k + '">' + sp.rangeLabels[k] + '</button>';
              }).join('') +
            '</div>' +
          '</div>' +
          chartPlot +
          '<div class="legend-row">' +
            '<span><i style="background:var(--green-600)"></i> Produce</span>' +
            '<span><i style="background:var(--green-400)"></i> Dairy &amp; eggs</span>' +
            '<span><i style="background:var(--green-200)"></i> Everything else</span>' +
          '</div>' +
        '</section>' +

        '<section class="card breakdown">' +
          '<div class="card-head"><span class="card-title">Where it went</span>' +
            '<button class="card-more breakdown-toggle" data-act="breakdown-mode" ' +
              'title="Switch grouping" aria-label="Switch between aisle and item grouping">' +
              (state.breakdownMode === 'aisle' ? 'By aisle' : 'By item') + ' ' + icon('chevron-down') +
            '</button></div>' +
          breakdown +
        '</section>' +
      '</div>' +

      (recentHtml ? '<div class="recent-wrap">' + recentHtml + '</div>' : '') +
    '</div>';
  }

  /* =============================== CATEGORIES ============================= */
  var TONES = ['green', 'gold', 'wheat', 'red', 'blue', 'pink', 'navy', 'violet', 'teal', 'lime', 'brown', 'grey'];

  function countInCategory(catId) {
    var n = 0;
    var list = activeList();
    list.items.forEach(function (it) { if (it.cat === catId) n++; });
    return n;
  }

  function renderCategoriesPanel() {
    var box = $('#cat-panel-body');
    if (!box) return;

    var rows = state.categories.map(function (c) {
      var kws = c.keywords || [];
      var expanded = !!state.expandedCats[c.id];
      var shown = expanded ? kws : kws.slice(0, 3);
      var hidden = kws.length - shown.length;

      var chips = shown.map(function (k) {
        return '<span class="kw-chip">' + esc(k) +
          '<button data-rmkw="' + c.id + '" data-kw="' + esc(k) + '" aria-label="Remove keyword ' + esc(k) + '">&times;</button>' +
        '</span>';
      }).join('');

      var toggle = hidden > 0
        ? '<button class="kw-more" data-toggle-kw="' + c.id + '">+' + hidden + ' more</button>'
        : (expanded && kws.length > 3 ? '<button class="kw-more" data-toggle-kw="' + c.id + '">Show less</button>' : '');

      var input = expanded
        ? '<input class="kw-input" id="kw-' + c.id + '" placeholder="+ keyword" aria-label="Add a keyword">' : '';

      return '<div class="cat-row' + (expanded ? ' is-open' : '') + '" data-cat="' + c.id + '">' +
        '<span class="cat-dot tone-' + (c.tone || 'grey') + '"></span>' +
        '<input class="input cat-name" id="catname-' + c.id + '" value="' + esc(c.name) + '" aria-label="Category name">' +
        '<span class="cat-count">' + countInCategory(c.id) + ' item' + (countInCategory(c.id) === 1 ? '' : 's') + '</span>' +
        '<div class="cat-kws">' + (kws.length ? chips + toggle : '<span class="kw-none">No keywords yet</span>') + '</div>' +
        '<button class="cat-del" data-delcat="' + c.id + '" title="Delete category" aria-label="Delete ' + esc(c.name) + '">' + icon('trash') + '</button>' +
        (expanded ? '<div class="cat-kw-panel"><div class="cat-kws">' + chips + input + '</div></div>' : '') +
      '</div>';
    }).join('');

    box.innerHTML =
      '<p class="cat-copy">These are the categories your household shops by. Rename one, give it new keywords so the ' +
      'search recognises those products, or create a category of your own. Your changes appear in the add-item ' +
      'search, in the list, and in the reports.</p>' +
      '<div class="cat-list">' + rows + '</div>' +
      '<div class="cat-new">' +
        '<span class="cat-new-label">New category</span>' +
        '<input class="input" id="new-cat-name" placeholder="e.g. Household staples" aria-label="New category name">' +
        '<div class="tone-picker" id="tone-picker">' +
          TONES.map(function (t) {
            return '<button class="tone-dot tone-' + t + (t === 'green' ? ' is-active' : '') + '" data-tone="' + t + '" aria-label="' + t + '"></button>';
          }).join('') +
        '</div>' +
        '<input class="input" id="new-cat-kw" placeholder="keywords, comma separated (optional)" aria-label="New category keywords">' +
        '<button class="btn-invite" data-act="add-category">' + icon('plus') + ' Add category</button>' +
      '</div>';
  }

  function openCategories() {
    state.catPanelOpen = true;
    renderCategoriesPanel();
    $('#cat-modal').classList.add('show');
    document.body.style.overflow = 'hidden';
  }
  function closeCategories() {
    state.catPanelOpen = false;
    $('#cat-modal').classList.remove('show');
    document.body.style.overflow = '';
  }

  function addCategory() {
    var nameEl = $('#new-cat-name');
    var kwEl = $('#new-cat-kw');
    var name = (nameEl.value || '').trim();
    if (!name) { nameEl.classList.add('invalid'); nameEl.focus(); return; }
    nameEl.classList.remove('invalid');

    var id = 'c_' + Date.now().toString(36);
    var kws = (kwEl.value || '').split(',').map(function (k) { return k.trim().toLowerCase(); })
      .filter(function (k) { return k.length > 1; });
    var toneEl = $('#tone-picker .is-active');
    var category = { id: id, name: name, tone: toneEl ? toneEl.dataset.tone : 'green', custom: true, keywords: kws };
    state.categories.push(category);

    save();
    renderCategoriesPanel();
    render();
    toast('Category “' + name + '” created');

    if (cloudMode()) {
      cloudInsertCategory(category).then(function (saved) {
        var index = state.categories.indexOf(category);
        if (index !== -1) state.categories[index] = saved;
        if (state.addCategory === id) state.addCategory = saved.id;
        renderCategoriesPanel();
        render();
      }).catch(function (err) {
        state.categories = state.categories.filter(function (x) { return x !== category; });
        renderCategoriesPanel();
        render();
        cloudError('Could not create that category', err);
      });
    }
  }

  function renameCategory(id, name) {
    var c = catById(id);
    if (!c) return;
    var clean = String(name || '').trim();
    if (!clean) { renderCategoriesPanel(); return; }
    c.name = clean;
    save();
    render();
    if (cloudMode()) {
      cloudUpdateCategory(c).catch(function (err) { cloudError('Could not rename that category', err); });
    }
  }

  function deleteCategory(id) {
    var c = catById(id);
    if (!c) return;
    if (state.categories.length <= 1) { toast('Keep at least one category'); return; }
    var fallback = otherCatId() === id ? (state.categories.filter(function (x) { return x.id !== id; })[0] || {}).id : otherCatId();
    state.categories = state.categories.filter(function (x) { return x.id !== id; });
    state.lists.forEach(function (l) {
      l.items.forEach(function (it) { if (it.cat === id) it.cat = fallback; });
    });
    state.inventory.forEach(function (p) { if (p.cat === id) p.cat = fallback; });
    if (state.addCategory === id) state.addCategory = 'auto';
    save();
    renderCategoriesPanel();
    render();
    toast('Category “' + c.name + '” deleted — its items moved to ' + catName(fallback));

    if (cloudMode()) {
      cloudDeleteCategory(id, fallback).catch(function (err) {
        cloudError('Could not delete that category', err);
      });
    }
  }

  function addKeyword(catId, kw) {
    var c = catById(catId);
    if (!c) return;
    var k = String(kw || '').trim().toLowerCase();
    if (!k) return;
    c.keywords = c.keywords || [];
    if (c.keywords.indexOf(k) === -1) c.keywords.push(k);
    save();
    if (cloudMode()) {
      cloudUpdateCategory(c).catch(function (err) { cloudError('Could not save that keyword', err); });
    }
  }

  function removeKeyword(catId, kw) {
    var c = catById(catId);
    if (!c) return;
    c.keywords = (c.keywords || []).filter(function (k) { return k !== kw; });
    save();
    if (cloudMode()) {
      cloudUpdateCategory(c).catch(function (err) { cloudError('Could not save that keyword', err); });
    }
  }

  /* =============================== RENDERER =============================== */
  function render() {
    refreshAlerts();
    updateBellBadge();
    /* the search box lives inside the page now, so it would lose focus on
       every render — remember where the caret was and put it back after */
    var focused = document.activeElement;
    var keep = focused && focused.id === 'global-search';
    var selStart = null, selEnd = null;
    if (keep) { selStart = focused.selectionStart; selEnd = focused.selectionEnd; }

    var root = $('#page-root');
    if (state.route === 'lists') root.innerHTML = renderLists();
    else if (state.route === 'spending') root.innerHTML = renderSpending();
    else root.innerHTML = renderDashboard();
    renderTopbar();
    renderSearch();
    if (keep) {
      var input = $('#global-search');
      if (input) {
        input.focus({ preventScroll: true });
        if (selStart !== null) {
          try { input.setSelectionRange(selStart, selEnd); } catch (e) { /* type=search does not guarantee this */ }
        }
      }
    }
    updateLiveBadge();
  }

  /* =============================== DRAWER ================================ */
  function renderDrawer() {
    var me = you();
    var online = state.members.filter(function (m) { return m.online; }).length;

    var ws = state.workspaces.map(function (w) {
      var ico = w.icon === 'house' ? 'house' : 'friends';
      return '<button class="ws-item' + (w.active ? ' is-active' : '') + '" data-ws="' + w.id + '">' +
        '<span class="ws-ico">' + icon(ico) + '</span>' +
        '<span>' +
          '<span class="ws-name">' + esc(w.name) + '</span>' +
          '<span class="ws-sub">' + esc(w.sub) + '</span>' +
        '</span>' +
        (w.active ? '<span class="ws-check">' + icon('check-thin') + '</span>' : '') +
      '</button>';
    }).join('');

    var memberRows = state.members.map(function (m) {
      return '<div class="member-row">' +
        '<span class="avatar">' + esc(m.initials) + '</span>' +
        '<div>' +
          '<div class="m-name">' + esc(m.name) + (m.you ? ' (you)' : '') + '</div>' +
          '<div class="m-sub">' + esc(m.email) + '</div>' +
        '</div>' +
        '<div class="m-right">' +
          '<span class="status-dot' + (m.online ? '' : ' off') + '"></span>' +
          '<select class="role-select" data-member="' + m.id + '"' + (m.role === 'Owner' ? ' disabled' : '') + '>' +
            '<option' + (m.role === 'Owner' ? ' selected' : '') + '>Owner</option>' +
            '<option' + (m.role === 'Editor' ? ' selected' : '') + '>Editor</option>' +
            '<option' + (m.role === 'Viewer' ? ' selected' : '') + '>Viewer</option>' +
          '</select>' +
        '</div>' +
      '</div>';
    }).join('');

    var pendingRows = state.pending.map(function (p) {
      return '<div class="pending-row">' +
        '<div class="spread">' +
          '<div>' +
            '<div class="m-name">' + esc(p.email) + '</div>' +
            '<div class="m-sub">Invited as ' + esc(p.role) + ' · sent ' + esc(p.sent || 'just now') + '</div>' +
          '</div>' +
          '<div class="pending-actions">' +
            '<button class="btn-resend" data-copylink="' + esc(p.token || '') + '">Copy link</button>' +
            '<button class="btn-resend" data-resend="' + esc(p.email) + '">Resend</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    }).join('');

    $('#drawer-content').innerHTML = '' +
      '<div class="drawer-head">' +
        '<h2>Your household, together.</h2>' +
        '<button class="drawer-close" data-act="close-drawer" aria-label="Close">' + icon('x') + '</button>' +
      '</div>' +

      '<div class="profile-card">' +
        '<span class="avatar avatar-lg">' + esc(me.initials) + '</span>' +
        '<div class="grow">' +
          '<div class="pc-name">' + esc(me.name) + '</div>' +
          '<div class="pc-mail">' + esc(me.email) + '</div>' +
        '</div>' +
        '<a class="pc-my" href="#" onclick="return false;">My profile</a>' +
      '</div>' +

      '<span class="eyebrow ws-label">Switch workspace</span>' + ws +

      '<button class="drawer-link-row" data-act="manage-members">' +
        '<span class="dl-ico">' + icon('users') + '</span>' +
        '<span class="dl-text">Manage Members<small>' + state.members.length + ' members · ' + online + ' online now</small></span>' +
        '<span class="dl-arrow">' + icon('chevron-right') + '</span>' +
      '</button>' +

      '<div class="drawer-split">' +
        '<button class="drawer-link-row" data-act="household-settings">' +
          '<span class="dl-ico">' + icon('settings') + '</span>' +
          '<span class="dl-text">Household settings</span>' +
        '</button>' +
        '<button class="btn-signout" data-act="signout">Sign out</button>' +
      '</div>' +

      '<div class="divider"></div>' +

      '<div id="members-block">' +
        '<div class="members-head">' +
          '<h3>Manage Members</h3>' +
          '<span class="online-now"><i></i> ' + online + ' online now</span>' +
        '</div>' +
        '<p class="members-copy">Share the shopping, share the to-dos. Invite someone to ' + esc(activeWorkspace().name) + '.</p>' +

        '<label class="invite-label">Invite by email</label>' +
        '<div class="invite-row">' +
          '<input class="input" id="invite-email" placeholder="mika.santos@email.com" autocomplete="off">' +
          '<select class="role-select" id="invite-role">' +
            '<option>Editor</option><option>Viewer</option>' +
          '</select>' +
          '<button class="btn-invite" data-act="invite">' + icon('mail') + ' Send invite</button>' +
        '</div>' +
        '<p class="invite-error" id="invite-error" hidden></p>' +
        '<p class="hint">Editors can add items, set purchases and manage tasks.</p>' +

        '<div style="margin-top:6px">' + memberRows + '</div>' +
        pendingRows +
      '</div>' +

      '<p class="drawer-foot">Owners manage members and settings. Editors update lists and tasks. Viewers can follow without making changes.</p>';
  }

  function openDrawer() {
    renderDrawer();
    $('#drawer').classList.add('show');
    $('#scrim').classList.add('show');
    document.body.style.overflow = 'hidden';
  }
  function closeDrawer() {
    $('#drawer').classList.remove('show');
    $('#scrim').classList.remove('show');
    document.body.style.overflow = '';
    if (location.hash === '#/profile') {
      history.replaceState(null, '', '#/' + state.route);
    }
  }

  /* =============================== ROUTER ================================ */
  function go(route) {
    if (route === 'profile') { openDrawer(); return; }
    state.route = route;
    render();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function onHashChange() {
    var h = (location.hash || '').replace('#/', '');
    if (h === 'profile') { openDrawer(); return; }
    if (['dashboard', 'lists', 'spending'].indexOf(h) !== -1) {
      state.route = h;
      render();
    }
  }

  /* =============================== ACTIONS =============================== */
  function tidyName(name) {
    var s = String(name || '').trim();
    if (!s) return s;
    /* keep the user's own capitals, just lift the first letter */
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  /* push an item onto the active list (no validation — callers do that) */
  function pushItem(name, qty, cat) {
    var list = activeList();
    var item = {
      id: 'n' + Date.now() + Math.floor(Math.random() * 100),
      name: tidyName(name),
      qty: qty,
      cat: cat,
      aisle: catName(cat),
      owner: ((state.members.filter(function (m) { return m.you; })[0] || state.members[0]) || {}).id || null,
      done: false
    };
    list.items.push(item);

    if (cloudMode()) {
      cloudInsertItem(list.id, item).then(function (saved) {
        var index = list.items.indexOf(item);
        if (index !== -1) list.items[index] = saved;
        render();
      }).catch(function (err) {
        list.items = list.items.filter(function (it) { return it !== item; });
        render();
        cloudError('Could not add that item', err);
      });
    } else {
      save();
    }
    return item;
  }

  /* step 2 -> actually put it on the list */
  function confirmAdd() {
    var m = state.addModal;
    if (!m || !m.draft) return;
    var name = (($('#rv-name') || {}).value || '').trim();
    if (!name) { showQtyError('Give the product a name.'); return; }

    var v = validateQty(($('#rv-n') || {}).value, m.draft.u);
    if (!v.ok) { showQtyError(v.msg); return; }

    pushItem(name, { n: v.n, u: m.draft.u }, $('#rv-cat') ? $('#rv-cat').value : m.draft.cat);
    closeAddModal();
    render();
    toast('Added “' + tidyName(name) + '” · ' + v.n + ' ' + unitLabel(m.draft.u) + ' → ' + catName(m.draft.cat));
  }

  function showQtyError(msg) {
    var el = $('#rv-error');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    var n = $('#rv-n');
    if (n) { n.classList.add('invalid'); n.focus(); }
  }

  function clearQtyError() {
    var el = $('#rv-error');
    if (el) { el.hidden = true; el.textContent = ''; }
    var n = $('#rv-n');
    if (n) n.classList.remove('invalid');
  }

  /* a suggestion was picked -> go to the review step, never add straight away */
  function reviewSuggestion(name, cat, n, u) {
    var useCat = cat || (state.addCategory !== 'auto' ? state.addCategory : guessCategory(name));
    state.addModal.step = 'review';
    state.addModal.draft = {
      name: name,
      cat: useCat,
      n: (n === undefined || n === '' ? 1 : Number(n)),
      u: u || 'pcs'
    };
    renderAddModal();
  }

  /* typed something that is not in the catalogue -> review it too */
  function reviewTyped() {
    var q = (state.addModal.query || '').trim();
    if (!q) return;
    var v = validateQty(state.addQty.n, state.addQty.u);
    state.addModal.step = 'review';
    state.addModal.draft = {
      name: q,
      cat: state.addCategory !== 'auto' ? state.addCategory : guessCategory(q),
      n: v.ok ? v.n : state.addQty.n,
      u: state.addQty.u
    };
    renderAddModal();
  }

  function saveItemEdit(id) {
    var nameEl = $('#edit-name'), nEl = $('#edit-qty-n'), catEl = $('#edit-cat');
    if (!nameEl || !catEl) return;
    var name = (nameEl.value || '').trim();
    if (!name) { nameEl.classList.add('invalid'); nameEl.focus(); return; }
    nameEl.classList.remove('invalid');

    var unit = state.editUnit || 'pcs';
    var v = validateQty(nEl ? nEl.value : '', unit);
    if (!v.ok) {
      nEl.classList.add('invalid');
      showEditError(v.msg);
      return;
    }
    nEl.classList.remove('invalid');
    clearEditError();

    var list = activeList();
    var edited = null;
    list.items.forEach(function (it) {
      if (it.id === id) {
        it.name = name;
        it.qty = { n: v.n, u: unit };
        it.cat = catEl.value;
        it.aisle = catName(catEl.value);
        edited = it;
      }
    });
    state.editingId = null;
    save();
    render();
    toast('Item updated');

    if (cloudMode() && edited) {
      cloudUpdateItem(edited).then(function (saved) {
        list.items = list.items.map(function (it) { return it.id === saved.id ? saved : it; });
        render();
      }).catch(function (err) {
        cloudError('Could not save that edit', err);
      });
    }
  }

  function showInviteError(message) {
    var el = $('#invite-error');
    if (el) { el.textContent = message; el.hidden = false; }
    toast(message);
  }

  function invite() {
    var emailEl = $('#invite-email');
    var roleEl = $('#invite-role');
    var errEl = $('#invite-error');
    if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
    if (!emailEl) return;
    var email = (emailEl.value || '').trim().toLowerCase();
    var problem = emailProblem(email);
    if (problem) {
      showInviteError(problem);
      emailEl.classList.add('invalid');
      emailEl.focus();
      return;
    }
    emailEl.classList.remove('invalid');
    var role = roleEl ? String(roleEl.value || 'editor').toLowerCase() : 'editor';

    if (state.pending.some(function (p) { return p.email.toLowerCase() === email; })) {
      showInviteError('An invite to ' + email + ' is already pending');
      return;
    }

    /* in cloud mode, insert the invite — the database trigger emails it and
       files an in-app Notification, so no Edge Function / CLI is needed */
    if (cloudMode() && S.client) {
      if (!cloud.workspaceId || !state.user) {
        showInviteError('Your session is not ready — refresh the page and try again.');
        return;
      }
      toast('Sending invite…');
      S.client.from('workspace_invites').insert({
        workspace_id: cloud.workspaceId,
        email: email,
        role: role,
        invited_by: state.user.id
      }).select('*').single().then(function (r) {
        if (r.error) throw r.error;
        state.pending.push({ email: email, role: role, token: r.data.token, id: r.data.id, created_at: r.data.created_at });
        renderDrawer();
        toast('Invite created — use Copy link if email delivery is not set up yet');
        runCloudRefresh();
      }).catch(function (err) {
        var detail = (err && (err.message || err.details)) || 'Check the email and try again.';
        /* a pending invite already in the database is shown as a plain message */
        if (/duplicate|unique/i.test(detail)) detail = 'An invite to this email is already pending.';
        showInviteError('Could not send invite: ' + detail);
        console.error('invite failed', err);
      });
      return;
    }

    /* demo mode: keep it local */
    state.pending.push({ email: email, role: role, sent: 'just now' });
    save();
    renderDrawer();
    toast('Invite sent to ' + email);
  }

  /* An emailed invite opens the app with ?invite=<token>. Show a clear
     Accept / Reject screen; the server RPC enforces the email match. */
  function showInviteScreen(token) {
    if (!token) return;
    state.inviteToken = token;
    var modal = $('#invite-modal');
    var body = $('#invite-body');
    if (!modal || !body) return;
    body.innerHTML =
      '<div class="invite-hero">' + icon('users') +
        '<p>You were invited to join a BiliLIST household. Accepting adds you as a member with the role below — rejecting changes nothing.</p>' +
      '</div>' +
      '<p class="invite-status" id="invite-status"></p>';

    /* find the invite details in the snapshot if they are visible */
    if (S.client) {
      S.client.from('workspace_invites').select('role,email,status,workspace_id,invited_by')
        .eq('token', token).maybeSingle().then(function (r) {
          if (r && r.data && body) {
            var d = r.data;
            /* resolve the names separately so the invite screen still works
               even if PostgREST relationship embedding is not configured */
            var wsName = (state.workspaces.filter(function (w) { return w.id === d.workspace_id; })[0] || {}).name || 'a BiliLIST household';
            var inviterName = (state.members.filter(function (m) { return m.id === d.invited_by; })[0] || {}).name || 'A household member';
            body.innerHTML =
              '<div class="invite-hero">' + icon('users') +
                '<p><b>' + esc(inviterName) + '</b> invited <b>' + esc(d.email) + '</b> to join <b>' + esc(wsName) + '</b> as <b>' + esc(d.role) + '</b>.</p>' +
              '</div>' +
              '<p class="invite-status" id="invite-status"></p>';
          }
          modal.classList.add('show');
        });
    } else {
      modal.classList.add('show');
    }
  }

  function setInviteStatus(msg, kind) {
    var el = $('#invite-status');
    if (!el) return;
    el.textContent = msg;
    el.className = 'invite-status ' + (kind || '');
  }

  function respondToInvite(token, accept, fromScreen) {
    var statusEl = $('#invite-status');
    if (statusEl) { statusEl.textContent = accept ? 'Joining household…' : 'Declining invitation…'; statusEl.className = 'invite-status'; }
    if (!S.client) {
      showInviteScreen(token);
      toast('Connect to Supabase to answer the invitation');
      return;
    }
    S.client.rpc('respond_to_invite', { p_token: token, p_accept: !!accept })
      .then(function (r) {
        if (r && r.error) throw r.error;
        var data = (r && r.data) || {};
        setInviteStatus(accept ? 'You joined the household! Opening your lists…' : 'Invitation rejected.', 'ok');
        /* mark the matching notification read */
        state.notifications.forEach(function (n) {
          if (n.kind === 'invite' && n.data && n.data.inviteId === (data.inviteId || n.data.inviteId)) n.is_read = true;
        });
        setTimeout(function () {
          closeInviteScreen();
          if (state.signedIn) {
            runCloudRefresh();
          } else {
            showLogin();
          }
        }, 900);
      }).catch(function (e) {
        var m = (e && e.message) || 'Could not answer the invitation.';
        setInviteStatus(m, 'err');
        toast(m);
      });
  }

  function closeInviteScreen() {
    var modal = $('#invite-modal');
    if (modal) modal.classList.remove('show');
    state.inviteToken = '';
    /* remove the token from the URL so a refresh does not re-open the screen */
    try {
      var url = new URL(window.location.href);
      url.searchParams.delete('invite');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch (e) { /* ignore */ }
  }

  function bindInviteModal() {
    var modal = $('#invite-modal');
    if (!modal) return;
    modal.addEventListener('click', function (e) {
      var close = e.target.closest('[data-invite="close"]');
      var accept = e.target.closest('[data-invite="accept"]');
      var reject = e.target.closest('[data-invite="reject"]');
      if (e.target.id === 'invite-modal' || close) { closeInviteScreen(); return; }
      if (accept) { respondToInvite(state.inviteToken, true, true); return; }
      if (reject) { respondToInvite(state.inviteToken, false, true); return; }
    });
  }


  function newPantryItem() {
    var rawName = prompt('What did you add to the pantry?', '');
    if (rawName === null) return;
    var name = tidyName(String(rawName).trim());
    if (!name) return;

    var rawQty = prompt('How much? For example: 2 pcs, 1 kg, 500 ml', '1 pcs');
    if (rawQty === null) return;
    var qty = parseQty(rawQty);
    var cat = guessCategory(name);
    var entry = {
      id: 'inv' + Date.now(),
      name: name,
      qty: qty,
      cat: cat,
      expiry: 'On the shelf',
      level: 'full'
    };

    state.inventory.push(entry);
    save();
    render();
    toast('“' + name + '” added to the pantry');

    if (cloudMode()) {
      cloudAddPantry(entry).then(function (saved) {
        var index = state.inventory.indexOf(entry);
        if (index !== -1) state.inventory[index] = saved;
        render();
      }).catch(function (err) {
        state.inventory = state.inventory.filter(function (p) { return p !== entry; });
        render();
        cloudError('Could not save that pantry item', err);
      });
    }
  }

  /* ===================================================================== */
  /*  Plan dialog: create a list (grocery / tasks / event) and schedule or  */
  /*  edit the calendar entries connected to those lists. Event lists and   */
  /*  the trip they belong to are written to public.lists + public.events.  */
  /* ===================================================================== */

  var OCCASION_CHIPS = ['Reminder', 'Family', 'Party', 'Holiday', 'Errand'];

  function evById(id) {
    for (var i = 0; i < state.events.length; i++) {
      if (state.events[i].id === id) return state.events[i];
    }
    return null;
  }

  function openPlanModal(mode, eventId, presetDate) {
    var editing = eventId ? evById(eventId) : null;
    if (editing) {
      state.plan = {
        open: true,
        mode: 'event',
        eventId: eventId,
        name: editing.title,
        date: editing.date,
        time: toTimeInput(editing.time),
        chip: editing.chip,
        trip: editing.kind === 'list',
        listId: editing.listId || ''
      };
    } else if (mode === 'event') {
      state.plan = {
        open: true, mode: 'event', eventId: null,
        name: '', date: presetDate || state.selectedDay || D.iso(D.TODAY),
        time: '08:00', chip: 'Reminder', trip: false, listId: ''
      };
    } else {
      state.plan = {
        open: true, mode: 'list', eventId: null,
        name: '', listKind: 'grocery',
        date: state.selectedDay || D.iso(D.TODAY),
        time: '08:00', chip: 'Birthday'
      };
    }
    var m = $('#plan-modal');
    if (m) m.classList.add('show');
    renderPlanModal();
  }

  function closePlanModal() {
    state.plan = { open: false, mode: 'list', eventId: null };
    var m = $('#plan-modal');
    if (m) m.classList.remove('show');
  }

  function planChip(label, active, attrs) {
    return '<button type="button" class="plan-chip' + (active ? ' is-on' : '') + '" ' + attrs + '>' + esc(label) + '</button>';
  }

  function renderPlanModal() {
    var p = state.plan;
    var titleEl = $('#plan-title'), eyebrow = $('#plan-eyebrow');
    var body = $('#plan-body');
    if (!p.open || !body) return;

    var html = '<div class="plan-err" id="plan-err"></div>';

    if (p.mode === 'list') {
      titleEl.textContent = 'Create a list';
      eyebrow.textContent = 'New shared list';
      $('#plan-submit-btn').textContent = 'Create';
      $('#plan-delete-btn').hidden = true;

      html +=
        '<label class="plan-label">What is this list for?</label>' +
        '<input class="plan-input" id="plan-name" type="text" maxlength="60" value="' + esc(p.name || '') + '" placeholder="e.g. Rain\'s birthday" />';

      var kinds = [
        { k: 'grocery', label: 'Groceries', hint: 'A shopping run with aisles and a pantry.', icon: 'cart' },
        { k: 'event',   label: 'Event',      hint: 'A birthday or occasion with its own List and a date on the calendar.', icon: 'cake' },
        { k: 'tasks',   label: 'Tasks',      hint: 'A simple checklist — no amounts, just checkboxes.', icon: 'list' }
      ];
      html += '<div class="plan-kinds">' + kinds.map(function (k) {
        return '<button type="button" data-plan="pick-kind" data-kind="' + k.k + '" class="plan-kind' + (p.listKind === k.k ? ' is-on' : '') + '">' +
          '<span class="pk-ico">' + icon(k.icon) + '</span><span class="pk-name">' + k.label + '</span>' +
          '<span class="pk-hint">' + k.hint + '</span></button>';
      }).join('') + '</div>';

      if (p.listKind === 'event') {
        html +=
          '<div class="plan-grid">' +
            '<div><label class="plan-label" for="plan-date">Date</label>' +
            '<input class="plan-input" id="plan-date" type="date" value="' + esc(p.date || '') + '" /></div>' +
            '<div><label class="plan-label" for="plan-time">Time</label>' +
            '<input class="plan-input" id="plan-time" type="time" value="' + esc(p.time || '08:00') + '" /></div>' +
          '</div>' +
          '<label class="plan-label">Occasion</label>' +
          '<div class="plan-chips">' + OCCASION_CHIPS.map(function (c) {
            return planChip(c, p.chip === c, 'data-plan="pick-chip" data-chip="' + c + '"');
          }).join('') + '</div>' +
          '<p class="plan-hint">' + icon('cal-plus') + ' A reminder for this occasion is added to the calendar, and the list opens from it later.</p>';
      }
    } else {
      var editing = !!p.eventId;
      titleEl.textContent = editing ? 'Edit schedule' : 'Schedule a date';
      eyebrow.textContent = 'Calendar';
      $('#plan-submit-btn').textContent = editing ? 'Save' : 'Schedule';
      $('#plan-delete-btn').hidden = !editing;

      html +=
        '<label class="plan-label" for="plan-name">' + (p.trip ? 'What run is this?' : 'What is happening?') + '</label>' +
        '<input class="plan-input" id="plan-name" type="text" maxlength="60" value="' + esc(p.name || '') + '" placeholder="' + (p.trip ? 'e.g. Weekend grocery run' : 'e.g. Rain&#39;s birthday') + '" />' +

        '<label class="plan-label">Type</label>' +
        '<div class="plan-chips">' +
          planChip('Shopping trip', !!p.trip, 'data-plan="pick-trip" data-trip="1"') +
          planChip('Occasion', !p.trip, 'data-plan="pick-trip" data-trip="0"') +
        '</div>';

      if (p.trip) {
        var options = state.lists.filter(function (l) { return l.kind === 'grocery' || l.kind === 'event'; });
        if (!options.length) {
          html += '<p class="plan-hint">' + icon('list') + ' No lists yet — the event will link to your first list.</p>';
        } else {
          var sel = '';
          var defaultId = p.listId || activeList().id || '';
          for (var i = 0; i < options.length; i++) {
            var ok = options[i].id === defaultId;
            sel += '<option value="' + esc(options[i].id) + '"' + (ok ? ' selected' : '') + '>' + esc(options[i].name) + '</option>';
          }
          html += '<label class="plan-label" for="plan-list">The list it opens</label>' +
                  '<select class="plan-input" id="plan-list">' + sel + '</select>';
        }
      }

      html += '<div class="plan-grid">' +
        '<div><label class="plan-label" for="plan-date">Date</label>' +
        '<input class="plan-input" id="plan-date" type="date" value="' + esc(p.date || '') + '" /></div>' +
        '<div><label class="plan-label" for="plan-time">Time</label>' +
        '<input class="plan-input" id="plan-time" type="time" value="' + esc(p.time || '08:00') + '" /></div>' +
      '</div>' +
      '<label class="plan-label">Label</label>' +
      '<div class="plan-chips">' + OCCASION_CHIPS.map(function (c) {
        return planChip(c, p.chip === c, 'data-plan="pick-chip" data-chip="' + c + '"');
      }).join('') + '</div>';
    }

    body.innerHTML = html;
    var focusEl = body.querySelector('#plan-name') || body.querySelector('#plan-date');
    if (focusEl) focusEl.focus();
  }

  function planProblem() {
    var p = state.plan;
    var name = String(p.name || '').trim();
    if (!name) return 'Give it a name.';
    if (p.mode === 'list' ? p.listKind === 'event' || p.mode === 'event' : true) {
      if (!p.date || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)) return 'Pick a date.';
    }
    var d = new Date(p.date + 'T00:00:00');
    if (isNaN(d.getTime())) return 'That date is not valid.';
    return null;
  }

  function showPlanProblem(msg) {
    var el = $('#plan-err');
    if (el) { el.textContent = msg; el.classList.add('show'); }
  }

  /* local list ids -> the cloud row once insert confirms */
  function replaceLocalList(local, saved) {
    var index = state.lists.indexOf(local);
    if (index !== -1) state.lists[index] = saved;
    if (state.activeListId === local.id) state.activeListId = saved.id;
  }

  function createListFromPlan() {
    var p = state.plan;
    var clean = p.name.trim();
    var kind = p.listKind === 'event' ? 'event' : (p.listKind === 'tasks' ? 'tasks' : 'grocery');
    var visual = cloudListVisual(kind);

    var list = { id: 'l' + Date.now(), name: clean, kind: kind, icon: visual.icon, tint: visual.tint, shared: true, items: [] };
    state.lists.push(list);
    state.activeListId = list.id;

    var ev = null;
    if (kind === 'event') {
      ev = {
        id: 'e' + Date.now(),
        title: clean,
        date: p.date,
        time: prettyTime(p.time) || 'All day',
        chip: p.chip,
        kind: 'list',
        listId: list.id
      };
      state.events.push(ev);
      state.selectedDay = p.date;
    }

    save();
    closePlanModal();
    render();
    toast(kind === 'event' ? '“' + clean + '” created and scheduled' : 'List “' + clean + '” created');

    if (!cloudMode()) return;

    cloudInsertList(clean, kind).then(function (saved) {
      replaceLocalList(list, saved);
      var chain = Promise.resolve();
      if (ev) {
        var localEv = ev;
        chain = cloudInsertEvent({
          title: clean, date: p.date, time: prettyTime(p.time) || 'All day', chip: p.chip,
          kind: 'list', listId: saved.id
        }).then(function (savedEv) {
          var index = state.events.indexOf(localEv);
          if (index !== -1) state.events[index] = savedEv;
        });
      }
      return chain.then(function () {
        save();
        render();
      });
    }).catch(function (err) {
      state.lists = state.lists.filter(function (l) { return l !== list; });
      if (ev) state.events = state.events.filter(function (e) { return e !== ev; });
      if (state.activeListId === list.id) ensureStarterState();
      render();
      cloudError('Could not create that list', err);
    });
  }

  function saveEventFromPlan() {
    var p = state.plan;
    var ev = {
      title: p.name.trim() || 'Untitled',
      date: p.date,
      time: prettyTime(p.time) || 'All day',
      chip: p.chip,
      kind: p.trip ? 'list' : 'event',
      listId: p.trip ? (p.listId || activeList().id || null) : null
    };

    if (p.eventId) {
      var old = evById(p.eventId);
      if (!old) { closePlanModal(); return; }
      var backup = { title: old.title, date: old.date, time: old.time, chip: old.chip, kind: old.kind, listId: old.listId };
      old.title = ev.title; old.date = ev.date; old.time = ev.time;
      old.chip = ev.chip; old.kind = ev.kind; old.listId = ev.listId;
      save(); closePlanModal(); render();
      toast('Schedule updated');

      if (cloudMode()) {
        var id = old.id;
        /* an id in state.events is a cloud uuid in workspace mode */
        if (!isUuid(id)) return;
        cloudUpdateEvent(id, ev).catch(function (err) {
          old.title = backup.title; old.date = backup.date; old.time = backup.time;
          old.chip = backup.chip; old.kind = backup.kind; old.listId = backup.listId;
          render();
          cloudError('Could not save that schedule change', err);
        });
      }
      return;
    }

    var created = { id: 'e' + Date.now(), title: ev.title, date: ev.date, time: ev.time, chip: ev.chip, kind: ev.kind, listId: ev.listId };
    state.events.push(created);
    state.selectedDay = ev.date;
    save(); closePlanModal(); render();
    toast('Scheduled for ' + DOW[new Date(ev.date + 'T00:00:00').getDay()] + ' · ' + ev.time);

    if (cloudMode()) {
      cloudInsertEvent(ev).then(function (saved) {
        var index = state.events.indexOf(created);
        if (index !== -1) state.events[index] = saved;
      }).catch(function (err) {
        state.events = state.events.filter(function (e) { return e !== created; });
        render();
        cloudError('Could not schedule that event', err);
      });
    }
  }

  function deletePlanEvent() {
    var p = state.plan;
    var old = evById(p.eventId);
    if (!old) { closePlanModal(); return; }
    state.events = state.events.filter(function (e) { return e !== old; });
    save(); closePlanModal(); render();
    toast('Removed from the schedule');

    if (cloudMode() && isUuid(old.id)) {
      cloudDeleteEvent(old.id).catch(function (err) {
        state.events.push(old);
        render();
        cloudError('Could not delete that event', err);
      });
    }
  }

  /* delete straight from the calendar agenda, without opening the dialog */
  function deleteEvent(id) {
    var old = evById(id);
    if (!old) return;
    state.events = state.events.filter(function (e) { return e !== old; });
    save();
    render();
    toast('Removed “' + old.title + '”');

    if (cloudMode() && isUuid(id)) {
      cloudDeleteEvent(id).catch(function (err) {
        state.events.push(old);
        state.events.sort(sortEvents);
        save();
        render();
        cloudError('Could not remove that event', err);
      });
    }
  }

  function onPlanClick(e) {
    var closeBtn = e.target.closest('[data-plan="close"]');
    var pick = e.target.closest('[data-plan="pick-kind"],[data-plan="pick-chip"],[data-plan="pick-trip"]');
    var submitBtn = e.target.closest('[data-plan="submit"]');
    var deleteBtn = e.target.closest('[data-plan="delete"]');
    if (e.target.id === 'plan-modal') { closePlanModal(); return; }
    if (closeBtn) { closePlanModal(); return; }

    if (pick) {
      e.preventDefault();
      if (pick.dataset.kind) {
        state.plan.listKind = pick.dataset.kind;
      } else if (pick.dataset.chip) {
        state.plan.chip = pick.dataset.chip;
      } else if (pick.dataset.trip !== undefined) {
        state.plan.trip = pick.dataset.trip === '1';
        if (state.plan.trip && !state.plan.listId) {
          /* default the trip to the list the person is looking at */
          var al = activeList();
          state.plan.listId = al && al.id ? al.id : '';
        }
      }
      renderPlanModal();
      return;
    }
    if (submitBtn) {
      e.preventDefault();
      syncPlanInputs();
      var problem = planProblem();
      if (problem) { showPlanProblem(problem); return; }
      if (state.plan.mode === 'list') createListFromPlan();
      else saveEventFromPlan();
      return;
    }
    if (deleteBtn) {
      e.preventDefault();
      deletePlanEvent();
      return;
    }
  }

  /* typed values live in the DOM between renders; park them in state so a
     chip click does not lose what the person wrote */
  function syncPlanInputs() {
    var p = state.plan;
    var name = $('#plan-name');
    if (name) p.name = name.value;
    var date = $('#plan-date');
    if (date) p.date = date.value;
    var time = $('#plan-time');
    if (time) p.time = time.value;
    var list = $('#plan-list');
    if (list) p.listId = list.value;
  }

  /* ===================================================================== */
  /*  Low-stock alerts. The pantry is the household inventory; when one of  */
  /*  its lines reads low/empty, that becomes an alert in the bell panel   */
  /*  and — with permission — a browser notification. The check runs on    */
  /*  every render, so realtime pantry updates from housemates trip it     */
  /*  automatically without any polling.                                   */
  /* ===================================================================== */

  var ALERT_SEEN_KEY = 'bililist.alertsSeen.v1';
  var ALERT_FIRED_KEY = 'bililist.alertsFired.v1';

  function readStoredMap(key) {
    try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (e) { return {}; }
  }
  function writeStoredMap(key, map) {
    try { localStorage.setItem(key, JSON.stringify(map)); } catch (e) { /* ignore */ }
  }

  function unitFamily(u) {
    var key = String(u || 'pcs');
    if (/^(kg|g)$/.test(key)) return 'weight';
    if (/^(L|ml)$/.test(key)) return 'volume';
    return 'count';
  }

  function lowThreshold(q) {
    var u = q && q.u;
    if (u === 'kg' || u === 'L') return 0.25;
    if (u === 'g' || u === 'ml') return 250;
    return 1;
  }

  function computedLow(p) {
    var q = p && p.qty ? p.qty : { n: 0, u: 'pcs' };
    return (Number(q.n) || 0) <= lowThreshold(q);
  }

  function lowStockReason(p) {
    var lvl = String(p.level || '').toLowerCase();
    var exp = String(p.expiry || '').toLowerCase();
    if (lvl === 'empty' || /out of|empty|none left/.test(exp)) return 'Out';
    if (lvl === 'low') return 'Low';
    if (/expired/.test(exp)) return 'Expired';
    if (/running low|almost|getting low|low/.test(exp)) return 'Low';
    /* quantity fallback for rows that were imported without a level: one
       retail unit, 250 g or 250 ml is treated as running low. Explicit
       level/expiry above always wins. */
    if (computedLow(p)) return 'Low';
    return '';
  }

  function refreshAlerts() {
    var rows = [];
    state.inventory.forEach(function (p) {
      var reason = lowStockReason(p);
      if (!reason) return;
      rows.push({
        id: p.id,
        name: p.name,
        cat: p.cat,
        qty: p.qty,
        expiry: p.expiry,
        level: p.level,
        reason: reason
      });
    });
    state.alerts = rows;

    /* browser notifications: once per signature until the user looks at the
       panel or the item recovers */
    if (typeof Notification === 'undefined') return;
    if (Notification.permission !== 'granted') {
      /* if permission was granted and then revoked, forget old fire marks */
      return;
    }
    var fired = readStoredMap(ALERT_FIRED_KEY);
    var alive = {};
    rows.forEach(function (a) {
      var sig = a.id + '|' + a.reason + '|' + (a.expiry || '');
      alive[sig] = true;
      if (fired[sig]) return;
      fired[sig] = true;
      sendStockNotification(
        'BiliLIST — ' + a.reason + ' stock: ' + a.name,
        'Your household is running out of ' + a.name.toLowerCase() + '. Add it to the next grocery run.',
        'bililist-' + a.id
      );
    });
    /* a signature that disappeared (restocked / deleted) clears its mark so a
       future low-stock episode alerts again */
    for (var key in fired) {
      if (!alive[key]) delete fired[key];
    }
    writeStoredMap(ALERT_FIRED_KEY, fired);
  }

  /* Prefer the service worker: its notifications survive the tab losing focus.
     Fall back to the plain Notification constructor on browsers without one. */
  function sendStockNotification(title, body, tag) {
    var options = {
      body: body,
      tag: tag,
      icon: 'assets/img/icons/icon-192.png',
      badge: 'assets/img/icons/icon-192.png'
    };
    function fallback() {
      try {
        var n = new Notification(title, options);
        n.onclick = function () { try { window.focus(); } catch (e) { /* ignore */ } };
      } catch (e) { /* some browsers restrict Notification construction */ }
    }
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(function (reg) {
          if (reg && reg.showNotification) return reg.showNotification(title, options);
          throw new Error('No service worker registration');
        }).catch(fallback);
      } else {
        fallback();
      }
    } catch (e) {
      fallback();
    }
  }

  function unreadAlertCount() {
    var seen = readStoredMap(ALERT_SEEN_KEY);
    var count = 0;
    state.alerts.forEach(function (a) { if (!seen['stock-' + a.id]) count++; });
    state.notifications.forEach(function (n) {
      if (n.kind === 'invite' && !n.is_read) count++;
    });
    return count;
  }

  function updateBellBadge() {
    var dot = document.querySelector('#btn-bell .dot');
    if (!dot) return;
    var unread = unreadAlertCount();
    dot.classList.toggle('is-on', unread > 0);
    var bell = $('#btn-bell');
    if (bell) bell.title = unread
      ? unread + ' notification' + (unread === 1 ? '' : 's') + ' — click to view'
      : 'Nothing new — all caught up';
  }

  function openNotifDropdown() {
    var menu = $('#notif-menu');
    if (!menu) return;
    renderNotifPanel();
    menu.hidden = false;
    var bell = $('#btn-bell');
    if (bell) bell.setAttribute('aria-expanded', 'true');
    syncTopbarMenus();
  }

  function closeNotifDropdown() {
    var menu = $('#notif-menu');
    if (!menu) return;
    menu.hidden = true;
    var bell = $('#btn-bell');
    if (bell) bell.setAttribute('aria-expanded', 'false');
    syncTopbarMenus();
  }

  /* the header dims when idle, but a panel hanging out of it must stay
     fully opaque — otherwise the page bleeds through the dropdown */
  function syncTopbarMenus() {
    var tb = $('.topbar');
    if (!tb) return;
    var notif = $('#notif-menu');
    var profile = $('#profile-menu');
    var open = (notif && !notif.hidden) || (profile && profile.classList.contains('is-open'));
    tb.classList.toggle('menu-open', !!open);
  }

  function toggleNotifDropdown() {
    var menu = $('#notif-menu');
    if (!menu) return;
    if (menu.hidden) openNotifDropdown();
    else closeNotifDropdown();
  }

  function markAlertSeen(id) {
    var map = readStoredMap(ALERT_SEEN_KEY);
    map['stock-' + id] = true;
    writeStoredMap(ALERT_SEEN_KEY, map);
    updateBellBadge();
  }

  function markNotificationRead(id) {
    state.notifications.forEach(function (n) { if (n.id === id) n.is_read = true; });
    if (cloudMode() && S.client && id) {
      S.client.from('notifications').update({ is_read: true }).eq('id', id).then(function () {});
    }
    updateBellBadge();
    renderNotifPanel();
  }

  /* One unified feed: low-stock rows from the pantry plus cloud invite rows.
     state.notifFilter switches between all / low_stock / invite. */
  function notificationItems() {
    var items = [];
    state.alerts.forEach(function (a) {
      items.push({
        key: 'stock-' + a.id,
        kind: 'low_stock',
        id: a.id,
        title: a.name + (a.reason === 'Out' || a.reason === 'Expired'
          ? ' · ' + a.reason : ' · ' + a.reason + ' stock'),
        sub: a.expiry || 'Running low',
        chip: a.reason === 'Out' || a.reason === 'Expired' ? 'chip-red' : 'chip-gold',
        urgent: a.reason === 'Out' || a.reason === 'Expired',
        pantry: a
      });
    });
    state.notifications.forEach(function (n) {
      if (n.kind !== 'invite') return;
      items.push({
        key: 'invite-' + n.id,
        kind: 'invite',
        id: n.id,
        title: n.title || 'Household invitation',
        sub: n.body || 'You were invited to a household',
        chip: 'chip-green',
        urgent: false,
        data: n.data || {},
        isRead: !!n.is_read
      });
    });
    return items;
  }

  function renderNotifPanel() {
    var body = $('#notif-body');
    if (!body) return;
    var permBtn = $('#notif-permission-btn');
    var supported = typeof Notification !== 'undefined';
    var granted = supported && Notification.permission === 'granted';
    if (permBtn) {
      permBtn.hidden = !supported || granted;
      permBtn.textContent = supported && Notification.permission === 'denied'
        ? 'Browser alerts are blocked — enable them in your browser settings'
        : 'Turn on browser alerts';
      permBtn.disabled = supported && Notification.permission === 'denied';
    }

    var filter = state.notifFilter || 'all';
    $$('[data-notif-filter]').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.dataset.notifFilter === filter);
    });

    var seenMap = readStoredMap(ALERT_SEEN_KEY);
    var items = notificationItems().filter(function (i) {
      return filter === 'all' || i.kind === filter;
    });
    var anyUnread = items.some(function (i) {
      return i.kind === 'invite' ? !i.isRead : !seenMap[i.key];
    });
    var readAll = $('#notif-mark-read');
    if (readAll) readAll.disabled = !anyUnread;

    var html = '';
    if (granted) {
      html += '<p class="notif-ok">' + icon('check') + ' Browser alerts are on — warnings pop up even when this tab is closed in the background.</p>';
    }

    if (!items.length) {
      html += '<div class="notif-empty">' + icon('bell') +
        '<p>' + (filter === 'invite' ? 'No invitations yet.' : filter === 'low_stock' ? 'All stocked up — nothing is running low.' : 'Nothing new right now.') + '</p>' +
        '<p class="notif-sub">Low stock and household invitations will appear here.</p></div>';
    } else {
      html += items.map(function (i) {
        var isRead = i.kind === 'invite' ? i.isRead : !!seenMap[i.key];
        var row;
        if (i.kind === 'invite') {
          row = '<div class="notif-item notif-goto' + (isRead ? ' is-read' : '') + '" role="button" tabindex="0" data-notif="open-invite" data-item="' + esc(i.data.inviteId || i.id) + '" data-token="' + esc(i.data.token || '') + '" title="Open invitation">' +
            '<div class="ni-main">' +
              '<div class="ni-title">' + esc(i.title) + ' <span class="chip chip-green">Invite</span></div>' +
              '<div class="ni-sub">' + icon('mail') + esc(i.sub) + '</div>' +
            '</div>' +
            '<button class="btn-primary-sm notif-add" data-notif="accept-invite" data-token="' + esc(i.data.token || '') + '">Accept</button>' +
          '</div>';
        } else {
          var a = i.pantry;
          row = '<div class="notif-item notif-goto' + (i.urgent ? ' is-urgent' : '') + (isRead ? ' is-read' : '') + '" role="button" tabindex="0" data-notif="goto" data-item="' + esc(a.id) + '" title="Show in Inventory">' +
            '<div class="ni-main">' +
              '<div class="ni-title">' + esc(i.title) + ' <span class="chip ' + i.chip + '">' + esc(a.reason) + '</span></div>' +
              '<div class="ni-sub">' + icon('clock') + esc(i.sub) + '</div>' +
            '</div>' +
            '<button class="btn-primary-sm notif-add" data-pantry="' + esc(a.name) + '" data-pantry-cat="' + esc(a.cat || '') + '" data-pantry-n="' + (a.qty ? a.qty.n : 1) + '" data-pantry-u="' + esc(a.qty ? a.qty.u : 'pcs') + '">' + icon('plus') + ' Add</button>' +
          '</div>';
        }
        return row;
      }).join('');
      html += '<p class="notif-sub">Tap a notification to open it. Low stock clears itself when the household restocks.</p>';
    }
    body.innerHTML = html;
  }

  function onNotifClick(e) {
    var filterBtn = e.target.closest('[data-notif-filter]');
    if (filterBtn) {
      state.notifFilter = filterBtn.dataset.notifFilter;
      renderNotifPanel();
      return;
    }
    var acceptBtn = e.target.closest('[data-notif="accept-invite"]');
    if (acceptBtn) {
      e.preventDefault();
      e.stopPropagation();
      respondToInvite(acceptBtn.dataset.token, true);
      return;
    }
    var openInvite = e.target.closest('[data-notif="open-invite"]');
    if (openInvite) {
      e.preventDefault();
      e.stopPropagation();
      markNotificationRead(openInvite.dataset.item);
      closeNotifDropdown();
      showInviteScreen(openInvite.dataset.token);
      return;
    }
    /* the Add button does the shopping-list part through the shared app
       handler; the alert itself is marked read but the menu stays open */
    var add = e.target.closest('[data-pantry]');
    if (add) {
      var gotoAdd = e.target.closest('[data-notif="goto"]');
      if (gotoAdd) { markAlertSeen(gotoAdd.dataset.item); renderNotifPanel(); }
      return;
    }
    var read = e.target.closest('[data-notif="read"]');
    if (read) {
      var map = {};
      state.alerts.forEach(function (a) { map['stock-' + a.id] = true; });
      writeStoredMap(ALERT_SEEN_KEY, map);
      state.notifications.forEach(function (n) { n.is_read = true; });
      if (cloudMode() && S.client) {
        S.client.from('notifications').update({ is_read: true }).eq('user_id', state.user.id).then(function () {});
      }
      updateBellBadge();
      renderNotifPanel();
      toast('All notifications marked as read');
      return;
    }
    var goto = e.target.closest('[data-notif="goto"]');
    if (goto) {
      var id = goto.dataset.item;
      markAlertSeen(id);
      closeNotifDropdown();
      state.activeAisleTab = 'inventory';
      state.searchQuery = '';
      state.highlightId = id;
      state.route = 'dashboard';
      try { history.replaceState(null, '', '#/dashboard'); } catch (e2) { /* ignore */ }
      save();
      render();
      focusFound(id);
      return;
    }
    if (e.target.closest('[data-notif="close"]')) { closeNotifDropdown(); return; }
    if (e.target.id === 'notif-menu') { closeNotifDropdown(); return; }
    var perm = e.target.closest('[data-notif="permission"]');
    if (perm) {
      if (typeof Notification === 'undefined') return;
      Notification.requestPermission().then(function () { renderNotifPanel(); }).catch(function () { /* ignore */ });
      return;
    }
    /* the "Add to list" buttons are plain data-pantry rows handled by the
       shared app handler, bound to this modal too */
  }



  function resetLocalState() {
    state.lists = [];
    state.inventory = [];
    state.categories = JSON.parse(JSON.stringify(D.categories));
    state.members = [];
    state.workspaces = [];
    state.pending = [];
    state.activeListId = null;
    state.lifeAdmin = JSON.parse(JSON.stringify(D.lifeAdmin));
    state.events = JSON.parse(JSON.stringify(D.events));
    state.activity = JSON.parse(JSON.stringify(D.activity));
    state.searchQuery = '';
    state.highlightId = null;
  }

  function signOut() {
    var wasCloud = cloud.active;
    cloud.active = false;
    cloud.ready = false;
    cloud.loading = false;
    cloud.userId = null;
    cloud.workspaceId = null;
    cloud.workspace = null;
    stopRealtime();

    state.signedIn = false;
    auth.user = null;
    setOAuthPending(false);
    hideAppLoading();

    if (wasCloud) {
      /* Never leave one account's cloud data visible in another account's
         browser storage. It will be fetched fresh from Supabase next time. */
      try { localStorage.removeItem(STORE_KEY); localStorage.removeItem(UI_KEY); } catch (e) { /* ignore */ }
      resetLocalState();
    } else {
      save();
    }

    closeDrawer();
    /* a half-finished Google verification must not be resumed later */
    setPendingVerify('');
    if (S.client) {
      /* clear the Supabase session too, so a refresh cannot sign you back in */
      S.client.auth.signOut().catch(function () { /* offline: local state is already cleared */ });
    }
    setAuthStep('signin');
    showLogin();
    toast('Signed out');
  }

  /* =============================== AUTH ================================== */
  var S = window.BiliSupabase || { client: null, isConfigured: false, mode: 'demo' };

  /* step: signin | signup | verify | newpass | onboard | onboard-pass
     "verify" is not a tab — it is the email-confirmation step that follows a
     sign-up, and also the step used by "Forgot password?". "onboard" and
     "onboard-pass" are the two steps for a Google account that has not
     completed BiliLIST: confirm the name, then choose a password so the
     account also works with the normal email form. */
  var auth = {
    step: 'signin',
    purpose: 'signup',      /* signup | recovery | google */
    pendingEmail: '',
    user: null
  };

  /* while a Google account awaits its emailed code, this marker parks the
     session: no path into the app until the code (or the emailed link) lands */
  var VERIFY_KEY = 'bililist.pendingVerify';
  function readPendingVerify() {
    try { return sessionStorage.getItem(VERIFY_KEY) || ''; } catch (e) { return ''; }
  }
  function setPendingVerify(email) {
    try {
      if (email) sessionStorage.setItem(VERIFY_KEY, String(email).toLowerCase());
      else sessionStorage.removeItem(VERIFY_KEY);
    } catch (e) { /* private browsing: the in-memory flow still works */ }
  }

  function showLogin() {
    setGoogleBusy(false);
    var loginBtn = $('#btn-login');
    if (loginBtn) loginBtn.disabled = false;
    $('#view-app').classList.add('hidden');
    $('#view-login').classList.remove('hidden');
    setupGoogleButton();
    updateGoogleButton();
  }
  function showApp() {
    $('#view-login').classList.add('hidden');
    $('#view-app').classList.remove('hidden');
    render();
  }
  function showAppLoading(message) {
    var el = $('#app-loading');
    if (!el) return;
    var text = $('#app-loading-text');
    if (text && message) text.textContent = message;
    el.classList.remove('hidden');
  }
  function hideAppLoading() {
    var el = $('#app-loading');
    if (el) el.classList.add('hidden');
  }

  /* ------------------------------------------------------ auth screen UI */
  function setAuthStep(step) {
    auth.step = step;

    var isSignin = step === 'signin';
    var isSignup = step === 'signup';
    var isVerify = step === 'verify';
    var isNewPass = step === 'newpass';
    var isOnboard = step === 'onboard';
    var isOnboardPass = step === 'onboard-pass';

    /* Google and the email form share the entry point; the verification,
       reset and Google-onboarding steps do not need the Google button. */
    var googleWrap = $('#google-auth');
    if (googleWrap) googleWrap.hidden = isVerify || isNewPass || isOnboard || isOnboardPass;

    var orLine = $('.or-line');
    if (orLine) orLine.textContent = isSignup ? 'or create an account with Google' : 'or log in with Google';

    /* the top-right shortcut mirrors the current step */
    var topLabel = $('#login-top-label');
    var topSignup = $('#link-signup-top');
    var topSignin = $('#link-signin-top');
    if (isOnboard || isOnboardPass) {
      if (topLabel) topLabel.textContent = 'Signed in with Google';
      if (topSignup) topSignup.hidden = true;
      if (topSignin) topSignin.hidden = true;
    } else {
      if (topLabel) {
        topLabel.textContent = isSignin ? 'New around here?'
          : (isSignup ? 'Already have an account?' : 'Changed your mind?');
      }
      if (topSignup) topSignup.hidden = !isSignin;
      if (topSignin) topSignin.hidden = isSignin;
    }

    /* which fields are on screen */
    var showNames = isSignup || isOnboard;
    $('#field-first').hidden = !showNames;
    $('#field-middle').hidden = !showNames;
    $('#field-last').hidden = !showNames;
    $('#field-suffix').hidden = !showNames;
    $('#field-birthday').hidden = !showNames;
    $('#field-password').hidden = isVerify || isOnboard;
    $('#field-confirm').hidden = !(isSignup || isNewPass || isOnboardPass);
    $('#field-code').hidden = !isVerify;
    $('#row-remember').hidden = !isSignin;

    var heading = $('#login-heading'), sub = $('#login-sub'), btn = $('#btn-login');
    var label = $('#pass-label'), hint = $('#pass-hint');

    if (isSignin) {
      heading.textContent = 'Welcome back';
      sub.textContent = 'Your groceries, to-dos, and everyday plans. Right where you left them.';
      btn.querySelector('span').textContent = 'Log in';
      label.textContent = 'Password';
      hint.textContent = '8 characters minimum.';
      $('#f-pass').placeholder = 'Enter your password';
      $('#auth-secondary').innerHTML = '<span>Don\'t have an account?</span> <a class="link-green" href="#" id="link-signup">Sign up for free</a>';
    } else if (isSignup) {
      heading.textContent = 'Create your account';
      sub.textContent = 'Use your full name so your household knows who you are. We will email a 6-digit code to verify your address.';
      btn.querySelector('span').textContent = 'Create account';
      label.textContent = 'Password';
      hint.textContent = '8 characters minimum, with at least one letter and one number.';
      $('#f-pass').placeholder = 'At least 8 characters';
      $('#auth-secondary').innerHTML = '<span>Already have an account?</span> <a class="link-green" href="#" id="link-signin">Sign in</a>';
    } else if (isVerify) {
      heading.textContent = auth.purpose === 'recovery' ? 'Reset your password' : 'Verify your email';
      sub.textContent = auth.purpose === 'recovery'
        ? 'Enter the code we emailed you, then choose a new password.'
        : auth.purpose === 'google'
          ? 'One last step — we emailed a code to prove this inbox is yours. Enter it below to open BiliLIST.'
          : 'One last step — enter the code we emailed you to confirm your account.';
      btn.querySelector('span').textContent = auth.purpose === 'recovery' ? 'Continue' : 'Verify email';
      $('#code-hint').textContent = auth.pendingEmail
        ? 'We sent a code to ' + auth.pendingEmail
        : 'We sent you a code.';
      $('#auth-secondary').innerHTML = '<span>Changed your mind?</span> <a class="link-green" href="#" id="link-signin">Back to sign in</a>';
    } else if (isOnboard) {
      heading.textContent = 'Create your BiliLIST account';
      sub.textContent = 'Confirm your name and add an optional birthday. You will choose a password on the next step.';
      btn.querySelector('span').textContent = 'Continue';
      $('#auth-secondary').innerHTML = '<span>Not you?</span> <a class="link-green" href="#" id="link-cancel-onboard">Sign out</a>';
    } else if (isOnboardPass) {
      var emi = $('#f-email').value;
      heading.textContent = 'Create your password';
      sub.textContent = emi
        ? 'Choose a password so you can also log in with ' + emi + ' and the email form.'
        : 'Choose a password so you can also log in with the email form.';
      btn.querySelector('span').textContent = 'Create account';
      label.textContent = 'Password';
      hint.textContent = '8 characters minimum, with at least one letter and one number.';
      $('#f-pass').placeholder = 'At least 8 characters';
      $('#auth-secondary').innerHTML = '<span>Not you?</span> <a class="link-green" href="#" id="link-cancel-onboard">Sign out</a>';
    } else {
      heading.textContent = 'Set a new password';
      sub.textContent = 'Your code checked out. Pick a new password for your account.';
      btn.querySelector('span').textContent = 'Save password';
      label.textContent = 'New password';
      hint.textContent = '8 characters minimum, with at least one letter and one number.';
      $('#auth-secondary').innerHTML = '';
    }

    /* the email is locked while a code is outstanding */
    var em = $('#f-email');
    var locked = isVerify || isNewPass || isOnboard || isOnboardPass;
    em.readOnly = locked;
    $('#field-email').classList.toggle('is-readonly', locked);

    /* keep the Google button in step with the chosen mode */
    if (isSignin || isSignup) updateGoogleButton();

    clearAuthErrors();
  }

  function clearAuthErrors() {
    ['err-first', 'err-middle', 'err-last', 'err-suffix', 'err-birthday', 'err-email', 'err-pass', 'err-pass2', 'err-code'].forEach(function (id) {
      var el = $('#' + id); if (el) el.classList.remove('show');
    });
    ['f-first', 'f-middle', 'f-last', 'f-suffix', 'f-bday-month', 'f-bday-day', 'f-bday-year', 'f-email', 'f-pass', 'f-pass2', 'f-code'].forEach(function (id) {
      var el = $('#' + id); if (el) el.classList.remove('invalid');
    });
    var note = $('#auth-note');
    if (note) { note.hidden = true; note.textContent = ''; note.className = 'auth-note'; }
  }

  function authError(field, message) {
    var el = $('#' + field);
    if (!el) return;
    var input = {
      'err-first': 'f-first', 'err-middle': 'f-middle', 'err-last': 'f-last',
      'err-suffix': 'f-suffix',
      'err-birthday': 'f-bday-month', 'err-email': 'f-email',
      'err-pass': 'f-pass', 'err-pass2': 'f-pass2', 'err-code': 'f-code'
    }[field];
    if (field === 'err-first') el.textContent = message || 'Enter your first name.';
    if (field === 'err-middle') el.textContent = message || 'Use letters only for your middle name.';
    if (field === 'err-last') el.textContent = message || 'Enter your last name.';
    if (field === 'err-suffix') el.textContent = message || 'Use letters, numbers or periods, e.g. Jr. or III.';
    if (field === 'err-birthday') el.textContent = message || 'Enter a birthday between 1926 and 2010.';
    if (field === 'err-email') el.textContent = message || 'Enter a valid email address, e.g. you@example.com';
    if (field === 'err-pass') el.textContent = message || 'Enter your password.';
    if (field === 'err-pass2') el.textContent = message || 'The two passwords do not match.';
    if (field === 'err-code') el.textContent = message || 'That code is not right. Check your email and try again.';
    el.classList.add('show');
    if (input) { var i = $('#' + input); if (i) i.classList.add('invalid'); }
  }

  function authNote(message, kind) {
    var note = $('#auth-note');
    if (!note) return;
    note.textContent = message;
    note.className = 'auth-note' + (kind ? ' is-' + kind : '');
    note.hidden = false;
  }

  /* shown when the project URL is known but the public key is not */
  function showConnectBox() {
    var box = $('#connect-box');
    if (!box) return;
    box.hidden = false;
  }

  /* Email: a real address needs a recognised ending. "gmail.co" is a common
     typo of gmail.com, so bare ".co" is deliberately not accepted. */
  var EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  function emailProblem(v) {
    var s = String(v || '').trim();
    if (!EMAIL_SHAPE.test(s)) return 'Enter a valid email address, e.g. you@example.com';
    var domain = s.slice(s.lastIndexOf('@') + 1).toLowerCase();
    if (/^gmail\.co$/i.test(domain)) return 'Did you mean gmail.com?';
    /* this project accepts .com addresses only */
    if (!/\.com$/.test(domain)) return 'Use an email address ending in .com';
    return '';
  }

  function validEmail(v) { return !emailProblem(v); }

  function passwordProblems(pw) {
    var out = [];
    var raw = String(pw == null ? '' : pw);
    var trimmed = raw.trim();
    if (!trimmed) out.push('Enter your password.');
    else {
      /* NO whitespace anywhere — a space is not a real password character
         for this app. Catch leading, trailing AND interior spaces. */
      if (/\s/.test(raw)) out.push('Spaces are not allowed in the password.');
      if (trimmed.length < 8) out.push('Use at least 8 characters.');
      if (!/[a-zA-Z]/.test(trimmed)) out.push('Include a letter.');
      if (!/[0-9]/.test(trimmed)) out.push('Include a number.');
    }
    return out;
  }

  /* Full names are what identify people in a shared household, so the
     sign-up form uses first / optional middle / last name instead of a
     nickname. The check is deliberately permissive about accents, spaces,
     hyphens and apostrophes. */
  var NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}' .-]*[\p{L}\p{M}.]$/u;
  var NAME_MAX = 20;

  function nameProblem(value, label, required) {
    var raw = String(value == null ? '' : value);
    if (!raw) return required === false ? '' : 'Enter your ' + label + '.';
    /* a space is not a name — and no leading/trailing padding either */
    if (raw !== raw.trim()) return 'Remove the space at the start or end of your ' + label + '.';
    var v = raw;
    if (!v) return required === false ? '' : 'Enter your ' + label + '.';
    if (v.length > NAME_MAX) return 'Keep your ' + label + ' under ' + NAME_MAX + ' characters.';
    if (v.length < 2 && required !== false) return 'Your ' + label + ' must be at least 2 characters.';
    if (/\s{2,}/.test(v)) return 'Use a single space between words in your ' + label + '.';
    if (/\d/.test(v)) return 'Names cannot include numbers.';
    /* must start and end with a real letter (single letters allowed as middle) */
    if (!/^\p{L}\p{M}*$/u.test(v[0]) || !/^\p{L}\p{M}*$/u.test(v[v.length - 1])) {
      return 'Your ' + label + ' must start and end with a letter.';
    }
    if (!NAME_RE.test(v) && v.length !== 1) return 'Use letters, spaces, hyphens or apostrophes only.';
    return '';
  }

  /* Suffix: Jr., Sr., II, III, IV, letters, periods and optional digits —
     deliberately its own rule because suffixes are not plain names. */
  var SUFFIX_RE = /^[\p{L}\p{M}0-9.']+$/u;
  var SUFFIX_MAX = 10;

  function suffixProblem(value) {
    var raw = String(value == null ? '' : value);
    if (!raw) return '';
    if (raw !== raw.trim()) return 'Remove the space at the start or end of your suffix.';
    var v = raw;
    if (v.length > SUFFIX_MAX) return 'Keep your suffix under ' + SUFFIX_MAX + ' characters.';
    if (!SUFFIX_RE.test(v)) return 'Use letters, numbers or periods only, e.g. Jr. or III.';
    return '';
  }

  /* birthdays are accepted only from 1926 through 2010 (inclusive) */
  var BIRTHDAY_MIN = '1926-01-01';
  var BIRTHDAY_MAX = '2010-12-31';

  /* a fixed Month / Day / Year picker — the native <input type=date> follows
     the device locale (it showed 29-Dec-1999 on some phones), so three plain
     selects keep one format everywhere */
  function initBirthdaySelects() {
    var day = $('#f-bday-day');
    var year = $('#f-bday-year');
    if (day) {
      var d = '<option value="">Day</option>';
      for (var i = 1; i <= 31; i++) d += '<option value="' + String(i).padStart(2, '0') + '">' + i + '</option>';
      day.innerHTML = d;
    }
    if (year) {
      var y = '<option value="">Year</option>';
      for (var n = 2010; n >= 1926; n--) y += '<option value="' + n + '">' + n + '</option>';
      year.innerHTML = y;
    }
  }

  function readBirthday() {
    var m = $('#f-bday-month'), d = $('#f-bday-day'), y = $('#f-bday-year');
    if (!m || !d || !y) return '';
    if (!m.value || !d.value || !y.value) return '';
    return y.value + '-' + m.value + '-' + d.value;
  }

  function setBirthday(value) {
    var parts = String(value || '').split('-');
    var m = $('#f-bday-month'), d = $('#f-bday-day'), y = $('#f-bday-year');
    if (!m || !d || !y) return;
    m.value = parts.length === 3 ? parts[1] : '';
    d.value = parts.length === 3 ? parts[2] : '';
    y.value = parts.length === 3 ? parts[0] : '';
  }

  function birthdayProblem(value) {
    if (!value) return '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return 'Enter a valid birthday.';
    var d = new Date(value + 'T00:00:00');
    if (isNaN(d.getTime())) return 'Enter a valid birthday.';
    if (value < BIRTHDAY_MIN || value > BIRTHDAY_MAX) {
      return 'Enter a birthday between 1926 and 2010.';
    }
    return '';
  }

  function fullNameOf(first, middle, last, suffix) {
    return [first, middle, last, suffix]
      .map(function (p) { return String(p || '').trim(); })
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /* After the Google password step, prove the inbox with a real emailed
     code. The session that Google handed over is dropped on purpose: kept
     alive, a page reload would restore it and the step could be skipped. */
  function startGoogleVerify(user) {
    var email = (user && user.email) || '';

    var btn = $('#btn-login');
    if (btn) btn.disabled = false;

    auth.purpose = 'google';
    auth.pendingEmail = email;
    auth.user = user || null;
    setPendingVerify(email);
    setOAuthPending(false);
    showLogin();
    setAuthStep('verify');
    $('#f-code').value = '';
    $('#f-code').focus();

    if (!S.client) return;

    /* dropped before sending: even if the email fails, no session survives */
    S.client.auth.signOut({ scope: 'local' }).catch(function () {});
    otp().auth.signInWithOtp({ email: email, options: { shouldCreateUser: false, redirectTo: redirectTo() } })
      .then(function (r) {
        if (r && r.error) throw r.error;
        authNote('Your account is created. A code was sent to ' + email + ' — enter it above.', 'ok');
      })
      .catch(function (e) {
        authNote('Your account was created, but the verification email could not be sent (' + e.message + '). Use "Resend code" below.', 'error');
      });
  }

  /* Finish a Google sign-up: save the confirmed name and optional birthday,
     set the password the person just chose (so the account also works on the
     email form), mark the profile complete, then ask for the emailed code. */
  function completeOnboarding(details, pw) {
    if (!S.client || !auth.user) {
      authNote('Your session expired. Please sign in with Google again.', 'error');
      return;
    }

    var btn = $('#btn-login');
    if (btn) btn.disabled = true;
    authNote('Creating your BiliLIST account…', 'info');

    var meta = {
      first_name: details.firstName,
      middle_name: details.middleName || '',
      last_name: details.lastName,
      suffix: details.suffix || '',
      full_name: details.fullName,
      birthday: details.birthday || null,
      /* the marker read by routeAfterAuth: onboarding is done; only the
         emailed code still stands between this account and the app */
      password_set: true
    };

    /* No profile row exists yet on purpose — the database creates it (and
       the household) only after the emailed code/link is verified. For now
       keep the chosen details and password on the auth user itself. */
    S.client.auth.updateUser({ password: pw, data: meta })
      .then(function (r) {
        if (r && r.error) throw r.error;

        var user = auth.user;
        user.user_metadata = user.user_metadata || {};
        for (var k in meta) user.user_metadata[k] = meta[k];
        auth.user = user;

        /* The account exists, but the inbox still has to be proven with the
           emailed code before any path leads into the app. */
        startGoogleVerify(user);
      }).catch(function (e) {
        if (btn) btn.disabled = false;
        var m = (e && e.message) || 'Could not create your account. Please try again.';
        if (/profile_complete|column .* does not exist/i.test(m)) {
          m = 'The database needs the new profile fields. Run supabase/schema.sql, then try again.';
        }
        var note = $('#auth-note');
        if (note) { note.hidden = true; note.textContent = ''; note.className = 'auth-note'; }
        authError('err-pass', m);
        $('#f-pass').focus();
      });
  }

  /* ---------------------------------------------------------- supabase ops */
  /* OTP codes (Google verification / password reset) must NOT go through the
     PKCE client — PKCE ties the emailed code to a verifier and verifyOtp then
     fails with "otp_expired" even for a fresh, correct code. This second
     client uses the implicit flow strictly for email OTPs; Google OAuth keeps
     using the secure PKCE client above. */
  var otpClient = null;
  function otp() {
    if (otpClient && otpClient.auth) return otpClient;
    var create = globalSupabaseCreateClient();
    if (!S.client || !create) return S.client;
    try {
      /* globalSupabaseCreateClient() hands back the factory — it has to be
         CALLED to produce a client. Skipping that left otp().auth undefined
         and every OTP call threw a silent TypeError ("nothing happens"). */
      otpClient = create(S.url, S.anonKey || configKey(), {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, flowType: 'implicit' }
      });
    } catch (e) { otpClient = S.client; }
    if (!otpClient || !otpClient.auth) otpClient = S.client;
    return otpClient;
  }
  function globalSupabaseCreateClient() {
    return (typeof window !== 'undefined' && window.supabase && window.supabase.createClient) || null;
  }
  function configKey() {
    return (typeof window !== 'undefined' && window.BILILIST_CONFIG && window.BILILIST_CONFIG.supabaseAnonKey) || '';
  }

  /* Boolean-only lookup of whether an email already has an account.
     If the RPC has not been deployed yet, fall back to letting Supabase
     handle it (it still blocks a real duplicate server-side). */
  function emailInUse(email) {
    if (!S.client) return Promise.resolve(false);
    return S.client.rpc('email_in_use', { p_email: email })
      .then(function (r) { return !!(r && r.data); })
      .catch(function () { return false; });
  }

  var APP_URL = 'https://secret2po.github.io/BiliList/';
  function redirectTo() {
    /* Always use the real deployed URL. Deriving it from the current page
       used to produce bare secret2po.github.io (a 404) when someone opened
       the site from a shortened link or a redirect. Local tests still use
       localhost so verification works during development. */
    if (/localhost|127\.0\.0\.1/i.test(window.location.hostname)) {
      return window.location.origin + window.location.pathname;
    }
    return APP_URL;
  }

  /* -------------------------------------------------- Google Identity Services
     The Google button uses Google's official GIS button. Google returns an ID
     token straight to this page, and Supabase exchanges it for a session. The
     account chooser therefore shows the app's own domain instead of the
     Supabase project ref. The older Supabase OAuth redirect below stays as a
     fallback for browsers where the GIS script cannot load. */
  var googleReady = false;
  var googleInitTried = false;
  var googleButtonStep = null;   /* which mode the rendered button says */
  var googlePollTimer = null;
  var googlePollTries = 0;

  function googleButtonWidth() {
    var col = $('.login-form-col');
    var w = col ? col.clientWidth : 320;
    return Math.max(200, Math.min(400, Math.floor(w || 320)));
  }

  function whenGoogleReady(cb) {
    if (window.google && window.google.accounts && window.google.accounts.id) { cb(); return; }
    if (googlePollTimer) return;
    googlePollTries = 0;
    googlePollTimer = window.setInterval(function () {
      googlePollTries++;
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.clearInterval(googlePollTimer);
        googlePollTimer = null;
        cb();
      } else if (googlePollTries >= 100) {
        window.clearInterval(googlePollTimer);
        googlePollTimer = null;
      }
    }, 100);
  }

  function handleGoogleCredential(response) {
    clearAuthErrors();

    if (!response || !response.credential) {
      authNote('Google did not return a sign-in token. Please try again.', 'error');
      return;
    }
    if (!S.client) {
      authNote('Google sign-in needs a live Supabase connection. Check assets/js/config.js and refresh.', 'error');
      return;
    }

    setOAuthPending(false);
    setGoogleBusy(true);

    Promise.resolve().then(function () {
      return S.client.auth.signInWithIdToken({
        provider: 'google',
        token: response.credential
      });
    }).then(function (r) {
      if (r && r.error) throw r.error;
      var data = (r && r.data) || {};
      var session = data.session || null;
      var user = data.user || (session && session.user) || null;
      if (!user) throw new Error('Google sign-in returned no user.');
      setGoogleBusy(false);
      routeAfterAuth(user, { google: true });
    }).catch(function (e) {
      setGoogleBusy(false);
      var m = (e && e.message) || 'Google sign-in failed. Please try again.';
      if (/origin_mismatch|origin.*not.*allowed|unauthorized.*origin/i.test(m)) {
        m = 'Google rejected this site. Add ' + window.location.origin +
            ' to Authorized JavaScript origins in Google Cloud → Credentials → your OAuth client.';
      } else if (/nonce/i.test(m)) {
        m = 'Google sign-in failed the nonce check. In Supabase → Authentication → Providers → Google, turn on "Skip nonce checks", then try again.';
      } else if (/provider is not enabled|unsupported provider/i.test(m)) {
        m = 'Google sign-in is not enabled in Supabase → Authentication → Providers → Google.';
      }
      authNote(m, 'error');
    });
  }

  /* Google's own button is the one most people see. Its label follows the
     log-in / create-account mode, and its shape has to stay a pill in both
     themes (the wrapper is also clipped in CSS, so a stale Google render
     cannot turn it into a rectangle). */
  function googleButtonOptions() {
    var isSignup = auth.step === 'signup';
    return {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      text: isSignup ? 'signup_with' : 'signin_with',
      shape: 'pill',
      logo_alignment: 'left',
      width: googleButtonWidth()
    };
  }

  function googleFallbackLabel() {
    return auth.step === 'signup' ? 'Create account with Google' : 'Log in with Google';
  }

  function updateGoogleButton() {
    var custom = $('#btn-google');
    if (custom) {
      var label = custom.querySelector('.btn-google-label');
      if (label) label.textContent = googleFallbackLabel();
    }

    var host = $('#google-signin-button');
    if (!host || host.hidden || !googleReady) return;
    if (googleButtonStep === auth.step) return;
    try {
      window.google.accounts.id.renderButton(host, googleButtonOptions());
      googleButtonStep = auth.step;
    } catch (e) {
      /* keep whichever button is already on screen */
    }
  }

  function setupGoogleButton() {
    if (googleInitTried) { updateGoogleButton(); return; }
    if (!$('#view-login') || $('#view-login').classList.contains('hidden')) return;

    var host = $('#google-signin-button');
    var custom = $('#btn-google');
    var cfg = window.BILILIST_CONFIG || {};
    var clientId = String(cfg.googleClientId || '').trim();

    if (!host || !clientId || !S.client) return;
    if (!window.google || !window.google.accounts || !window.google.accounts.id) {
      whenGoogleReady(setupGoogleButton);
      return;
    }

    googleInitTried = true;
    try {
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: handleGoogleCredential,
        ux_mode: 'popup',
        auto_select: false,
        cancel_on_tap_outside: true,
        use_fedcm_for_prompt: true
      });
      host.hidden = false;
      window.google.accounts.id.renderButton(host, googleButtonOptions());
      if (custom) {
        custom.hidden = true;
        var label = custom.querySelector('.btn-google-label');
        if (label) label.textContent = googleFallbackLabel();
      }
      googleButtonStep = auth.step;
      googleReady = true;
    } catch (e) {
      googleInitTried = false;
      host.hidden = true;
      if (custom) custom.hidden = false;
    }
  }

  /* ------------------------------------------------------ Google sign-in */
  /* We flag the moment we leave for Google, so when the browser comes back we
     can tell "an account was chosen" apart from "the prompt was cancelled".
     Cancel must never fall through to a saved session or demo login. */
  function setOAuthPending(on) {
    try {
      if (on) sessionStorage.setItem(OAUTH_PENDING_KEY, '1');
      else sessionStorage.removeItem(OAUTH_PENDING_KEY);
    } catch (e) { /* private browsing: the in-memory flow still works */ }
  }

  function isOAuthPending() {
    try { return sessionStorage.getItem(OAUTH_PENDING_KEY) === '1'; }
    catch (e) { return false; }
  }

  /* Supabase returns OAuth failures in the hash (#error=…) or the query
     string (?error=…). Read both before the SDK tidies the URL up. */
  function authParamsFromUrl() {
    var out = {};
    function read(raw) {
      var s = String(raw || '').replace(/^[?#]/, '');
      if (!s || s.charAt(0) === '/') return;   /* an app route, not an auth result */
      s.split('&').forEach(function (pair) {
        var i = pair.indexOf('=');
        if (i < 1) return;
        var k, v;
        try { k = decodeURIComponent(pair.slice(0, i).replace(/\+/g, ' ')); } catch (e) { k = pair.slice(0, i); }
        try { v = decodeURIComponent(pair.slice(i + 1).replace(/\+/g, ' ')); } catch (e) { v = pair.slice(i + 1); }
        out[k] = v;
      });
    }
    read(window.location.hash);
    read(window.location.search);
    return out;
  }

  function googleErrorMessage(p) {
    var code = String(p.error_code || p.error || '').toLowerCase();
    var desc = String(p.error_description || p.error_message || '');
    var low = desc.toLowerCase();

    if (/provider is not enabled|unsupported provider|not enabled/.test(low)) {
      return 'Google sign-in is not enabled yet. Turn it on in Supabase → Authentication → Providers → Google.';
    }
    /* Google uses "access_denied" for both a cancelled chooser and a blocked
       app, so look at the description before assuming the user cancelled. */
    if (/access blocked|not verified|verification|test user|app is blocked/.test(low)) {
      return 'Google blocked this sign-in. In Google Cloud → OAuth consent screen, add this Google account as a Test user (or publish the app), then try again.';
    }
    if (/redirect|uri_mismatch|invalid request/.test(low)) {
      return 'Google rejected the redirect URL. Add ' + redirectTo() +
        ' to Supabase → Authentication → URL Configuration → Redirect URLs. ' +
        'If you are opening a 192.168.x.x address, use the public HTTPS URL instead.';
    }
    if (code === 'access_denied' || /access[_ ]denied|cancel|denied|closed/.test(low)) {
      return 'Google sign-in was canceled. Choose a Google account to continue — you are not signed in.';
    }
    if (/forbidden/.test(low)) {
      return 'Google blocked this sign-in. Check the OAuth consent screen and test-user list in Google Cloud.';
    }
    return 'Google sign-in failed' + (desc ? ': ' + desc : '. Please try again.');
  }

  function cleanAuthUrl() {
    var raw = (window.location.hash || '') + '&' + (window.location.search || '');
    if (!/error=|error_code=|error_description=/.test(raw)) return;
    try { window.history.replaceState(null, '', window.location.pathname); }
    catch (e) { /* older browsers: a stale error in the URL is harmless */ }
  }

  /* Called once on boot. Returns whether this page load is an OAuth return. */
  function readOAuthReturn() {
    var p = authParamsFromUrl();
    var failed = !!(p.error || p.error_code);
    var pending = isOAuthPending();

    if (failed) {
      var code = String(p.error_code || p.error || '').toLowerCase();
      var desc = String(p.error_description || p.error_message || '');
      var message;
      if (pending) {
        message = googleErrorMessage(p);
      } else if (code === 'access_denied' || /access[_ ]denied|cancel/i.test(desc)) {
        message = 'That sign-in was canceled. You are not signed in — please try again.';
      } else {
        message = 'That sign-in link is invalid or has expired. Please start over.';
      }
      setOAuthPending(false);
      cleanAuthUrl();
      return { failed: true, pending: false, message: message };
    }
    return { failed: false, pending: pending, message: '' };
  }

  function setGoogleBusy(busy) {
    var btn = $('#btn-google');
    if (btn) {
      btn.disabled = !!busy;
      btn.classList.toggle('is-busy', !!busy);
      var label = btn.querySelector('.btn-google-label');
      if (label) label.textContent = busy ? 'Connecting to Google…' : googleFallbackLabel();
    }
    var host = $('#google-signin-button');
    if (host) host.classList.toggle('is-busy', !!busy);
  }

  function continueWithGoogle() {
    clearAuthErrors();

    if (!S.client) {
      authNote('Google sign-in needs a live Supabase connection. Add your supabaseUrl and publishable key in assets/js/config.js, then refresh.', 'error');
      return;
    }

    setGoogleBusy(true);

    /* One quick check against the project settings: if the provider is off we
       can explain that instantly instead of sending the user to a dead end. */
    var gate = (typeof S.googleEnabled === 'function') ? S.googleEnabled() : Promise.resolve(null);

    gate.then(function (enabled) {
      if (enabled === false) {
        setGoogleBusy(false);
        authNote('Google sign-in is not enabled yet. Turn it on in Supabase → Authentication → Providers → Google, then try again.', 'error');
        return null;
      }

      /* Drop any leftover local session first. If the user cancels on Google's
         screen there will be no new session, and this guarantees we do not
         silently restore the old one. */
      var ready = Promise.resolve();
      try {
        ready = S.client.auth.signOut({ scope: 'local' }).catch(function () { /* no session */ });
      } catch (e) { ready = Promise.resolve(); }

      return ready.then(function () {
        setOAuthPending(true);
        return S.client.auth.signInWithOAuth({
          provider: 'google',
          options: {
            redirectTo: redirectTo(),
            skipBrowserRedirect: true,
            queryParams: { prompt: 'select_account', access_type: 'online' }
          }
        });
      }).then(function (r) {
        if (r && r.error) throw r.error;
        if (!r || !r.data || !r.data.url) throw new Error('Google did not return a sign-in URL.');
        window.location.assign(r.data.url);
      });
    }).catch(function (e) {
      setOAuthPending(false);
      setGoogleBusy(false);
      var m = (e && e.message) || 'Could not start Google sign-in. Check your connection and try again.';
      if (/provider is not enabled|unsupported provider/i.test(m)) {
        m = 'Google sign-in is not enabled yet. Turn it on in Supabase → Authentication → Providers → Google.';
      }
      authNote(m, 'error');
    });
  }

  /* "Forgot password?" -> email a reset code, then ask for it */
  function startRecovery(email) {
    /* every entry point into the reset flow must pass the same .com rule —
       this also covers any stale cached script or a future caller */
    var problem = emailProblem(email);
    if (problem) { authError('err-email', problem); $('#f-email').focus(); return; }

    auth.purpose = 'recovery';
    auth.pendingEmail = email;
    setAuthStep('verify');
    $('#f-code').value = '';
    $('#f-code').focus();

    if (!S.client) {
      authNote('Demo mode — no reset email was sent. Add your Supabase keys in assets/js/config.js to enable real emails.', 'info');
      return;
    }
    otp().auth.resetPasswordForEmail(email, { redirectTo: redirectTo() })
      .then(function (r) {
        if (r && r.error) { authNote('We could not send the reset code: ' + r.error.message, 'error'); return; }
        authNote('If an account exists for ' + email + ', a reset code is on its way.', 'ok');
      }).catch(function (e) { authNote('We could not send the reset code: ' + e.message, 'error'); });
  }

  function resendCode() {
    var email = auth.pendingEmail;
    if (!email) return;
    if (!S.client) { authNote('Demo mode — no email was sent.', 'info'); return; }

    var req;
    /* an OAuth account has no signUp OTP to replay, so its resend also goes
       through signInWithOtp */
    if (auth.purpose === 'google') {
      req = otp().auth.signInWithOtp({ email: email, options: { shouldCreateUser: false, redirectTo: redirectTo() } });
    } else if (auth.purpose === 'recovery') {
      req = otp().auth.resetPasswordForEmail(email, { redirectTo: redirectTo() });
    } else {
      req = otp().auth.resend({ type: 'signup', email: email });
    }

    req.then(function (r) {
      if (r && r.error) { authNote('We could not send a new code: ' + r.error.message, 'error'); return; }
      authNote('Sent a new code to ' + email + '.', 'ok');
    }).catch(function (e) { authNote('We could not send a new code: ' + e.message, 'error'); });
  }

  function verifyCode(email, token) {
    if (!S.client) { signInDemo(); return; }

    /* Supabase accepts an OTP under more than one type depending on how the
       email was generated. Try the likely ones in order so a valid code is
       never rejected purely because of the type label. Never try extra types
       for signup / recovery — those have a single correct one. */
    var types = auth.purpose === 'recovery' ? ['recovery']
              : auth.purpose === 'google' ? ['magiclink', 'email']
              : ['signup'];

    otp().auth.verifyOtp({ email: email, token: token, type: types[0] })
      .then(function (r) {
        if (r.error && types.length > 1 && /invalid|incorrect|expired/i.test(r.error.message)) {
          /* retry with the next candidate type before giving up */
          return otp().auth.verifyOtp({ email: email, token: token, type: types[1] });
        }
        return r;
      })
      .then(function (r) {
        if (!r) return;
        if (r.error) {
          if (/expired|invalid|incorrect/i.test(r.error.message)) {
            authError('err-code', 'That code is not right or has expired. Ask for a new one.');
          } else {
            authError('err-code', r.error.message);
          }
          return;
        }

        /* The OTP client is separate (implicit flow), so copy the verified
           session into the main PKCE client the rest of the app uses. */
        var verifiedSession = r.data && r.data.session;
        var adoptSession = function () {
          if (!verifiedSession || !S.client) return Promise.resolve();
          return S.client.auth.setSession({
            access_token: verifiedSession.access_token,
            refresh_token: verifiedSession.refresh_token
          });
        };

        if (auth.purpose === 'recovery') {
          auth.user = r.data.user || null;
          $('#f-pass').value = '';
          $('#f-pass2').value = '';
          setAuthStep('newpass');
          authNote('Email verified. Choose a new password to finish.', 'ok');
          $('#f-pass').focus();
          return;
        }

        /* only a checked code releases the parking marker */
        if (auth.purpose === 'google') setPendingVerify('');
        adoptSession().then(function () {
          routeAfterAuth(r.data.user || (verifiedSession && verifiedSession.user));
        });
      }).catch(function (e) { authError('err-code', e.message); });
  }

  function saveNewPassword(pw) {
    if (!S.client) { signInDemo(); return; }
    S.client.auth.updateUser({ password: pw })
      .then(function (r) {
        if (r.error) { authError('err-pass', r.error.message); return; }
        routeAfterAuth(r.data.user);
      }).catch(function (e) { authError('err-pass', e.message); });
  }

  function signInWithPassword(email, pw) {
    if (!S.client) { signInDemo(); return; }
    S.client.auth.signInWithPassword({ email: email, password: pw })
      .then(function (r) {
        if (r.error) {
          var msg = r.error.message || '';
          if (/not confirmed/i.test(msg)) {
            auth.purpose = 'signup';
            auth.pendingEmail = email;
            setAuthStep('verify');
            $('#f-code').value = '';
            resendCode();
            return;
          }
          if (/invalid login credentials/i.test(msg)) {
            msg = 'Email or password is incorrect. Check both and try again.';
          } else if (/rate limit|too many/i.test(msg)) {
            msg = 'Too many attempts. Wait a minute, then try again.';
          } else if (/failed to fetch|network/i.test(msg)) {
            msg = 'Could not reach the server. Check your connection and try again.';
          }
          authError('err-pass', msg);
          return;
        }
        routeAfterAuth(r.data.user);
      }).catch(function (e) { authError('err-pass', (e && e.message) || 'Could not sign in. Try again.'); });
  }

  function signUpWithPassword(details, email, pw) {
    if (!S.client) { signInDemo(); return; }

    /* Supabase masks duplicate emails as a success when confirmation is on,
       so ask the server first whether this address is already registered. */
    emailInUse(email).then(function (taken) {
      if (taken) {
        authError('err-email', 'An account already uses this email. Sign in instead.');
        $('#f-email').focus();
        return;
      }
      doSignUp();
    });

    function doSignUp() {
      var data = {
        first_name: details.firstName,
        middle_name: details.middleName || '',
        last_name: details.lastName,
        suffix: details.suffix || '',
        full_name: details.fullName,
        birthday: details.birthday || ''
      };

      S.client.auth.signUp({
        email: email,
        password: pw,
        options: { data: data, emailRedirectTo: redirectTo() }
      }).then(function (r) {
        if (r.error) {
          var m = r.error.message || '';
          if (/already registered|duplicate/i.test(m)) {
            authError('err-email', 'An account already uses this email. Sign in instead.');
          } else {
            authError('err-pass', m);
          }
          return;
        }

        /* Email verification is part of registration. If Supabase hands back
           a session, confirmation is turned off in the project settings; do
           not let the account in without the emailed code. */
        if (r.data.session) {
          try { S.client.auth.signOut({ scope: 'local' }).catch(function () {}); } catch (e) { /* ignore */ }
          authNote('Email verification is required, but this Supabase project auto-confirmed the account. In Supabase → Authentication → Sign In / Providers → User Signups, turn on “Confirm email”, then sign up again.', 'error');
          return;
        }

        auth.purpose = 'signup';
        auth.pendingEmail = email;
        setAuthStep('verify');
        $('#f-code').value = '';
        authNote('Account created. We emailed a verification message to ' + email + '. Enter the code, or open the confirmation link in that email.', 'ok');
        $('#f-code').focus();
      }).catch(function (e) { authError('err-pass', e.message); });
    }
  }

  function enterApp(user, opts) {
    opts = opts || {};
    setGoogleBusy(false);

    /* getSession() and the auth listener can both report the same sign-in.
       Only the first call should start hydration and show the toast. */
    if (state.signedIn && (cloud.loading || ($('#view-app') && !$('#view-app').classList.contains('hidden')))) {
      auth.user = user || auth.user;
      setOAuthPending(false);
      return;
    }

    auth.user = user || null;
    state.signedIn = true;
    setOAuthPending(false);
    applyUser(user);

    /* if the person followed an emailed invite link, ask them now */
    if (state.inviteToken) setTimeout(function () { showInviteScreen(state.inviteToken); }, 400);

    var hash = (window.location.hash || '').replace('#/', '');
    state.route = opts.route || (['dashboard', 'lists', 'spending'].indexOf(hash) !== -1 ? hash : 'dashboard');
    try { window.history.replaceState(null, '', '#/' + state.route); } catch (e) { /* ignore */ }

    if (S.client && user) {
      showAppLoading('Loading your saved lists…');
      hydrateCloud(user).then(function () {
        hideAppLoading();
        showApp();
        var first = you().name.split(' ')[0];
        toast(opts.google ? 'Signed in with Google — welcome, ' + first + '!' : 'Welcome back, ' + first + '!');
      }).catch(function (err) {
        hideAppLoading();
        cloudError('Could not load your saved lists', err);
        /* offline fallback: still give the dashboard something to show */
        if (!state.lists.length) ensureStarterState();
        showApp();
      });
      return;
    }

    save();
    showApp();
    var first = you().name.split(' ')[0];
    toast(opts.google ? 'Signed in with Google — welcome, ' + first + '!' : 'Welcome, ' + first + '!');
  }

  /* Read the signed-in user's profile. New Google accounts get one more step
     before they can enter the app; e-mail accounts are completed by the
     sign-up form and their e-mail verification. */
  function loadProfile(user) {
    if (!S.client || !user) return Promise.resolve(null);
    return S.client.from('profiles')
      .select('*')
      .eq('id', user.id)
      .maybeSingle()
      .then(function (r) {
        if (r && r.error) throw r.error;
        return (r && r.data) || null;
      });
  }

  function profileNeedsSetup(profile) {
    if (!profile) return false;
    if (profile.profile_complete === true) return false;
    if (profile.profile_complete === false) return true;
    /* Older databases without the flag: a username or full name means the
       account was already set up. */
    return !String(profile.username || '').trim() && !String(profile.full_name || '').trim();
  }

  function routeAfterAuth(user, opts) {
    opts = opts || {};

    /* A Google account that just created its password must first enter the
       emailed code. The marker survives reloads, so the restored session —
       or signing in with Google again — can never bypass the check. */
    var pendingVerify = readPendingVerify();
    if (user && pendingVerify && pendingVerify === String(user.email || '').toLowerCase()) {
      state.signedIn = false;
      setOAuthPending(false);
      auth.purpose = 'google';
      auth.pendingEmail = user.email;
      auth.user = user;
      showLogin();
      setAuthStep('verify');
      $('#f-code').value = '';
      $('#f-code').focus();
      return Promise.resolve();
    }

    /* E-mail accounts must confirm their address before they can enter. */
    var provider = (user && user.app_metadata && user.app_metadata.provider) || '';
    if (user && !user.email_confirmed_at && provider === 'email') {
      state.signedIn = false;
      showLogin();
      authNote('Please verify your email before signing in. Check your inbox for the code.', 'error');
      return Promise.resolve();
    }

    return loadProfile(user).then(function (profile) {
      /* E-mail sign-ups already gave their name and password on the form and
         have just proved the address with the code — they go straight in.
         Only a Google account that has not finished onboarding is held back
         here (its password_set flag lives in the metadata). Without this
         branch a verified e-mail user was sent to the Google onboarding
         screen, which then demanded a second code. */
      if (provider === 'email') {
        onSignedIn(user, opts);
        return;
      }

      /* Deferred creation means no profile row exists until the person enters
         the app. Two cases with no row:
           - onboarding details are already in metadata -> verified, let them in
           - otherwise -> brand new Google account, force the onboarding steps
         The pending-verify check above already stopped the in-between case. */
      if (!profile) {
        var meta = user.user_metadata || {};
        if (meta.first_name && meta.last_name && meta.password_set) {
          onSignedIn(user, opts);
        } else {
          showOnboarding(user);
        }
        return;
      }
      if (profileNeedsSetup(profile)) {
        showOnboarding(user);
        return;
      }
      onSignedIn(user, opts);
    }).catch(function () {
      /* A profile read failure must not create a back door past onboarding. */
      var meta = (user && user.user_metadata) || {};
      if (provider === 'email' || (meta.first_name && meta.last_name && meta.password_set)) onSignedIn(user, opts);
      else showOnboarding(user);
    });
  }

  function onSignedIn(user, opts) {
    opts = opts || {};

    /* both getSession() and the auth listener can report the same sign-in;
       only the first one should move the screen and show the toast */
    if (state.signedIn && (cloud.loading || ($('#view-app') && !$('#view-app').classList.contains('hidden')))) {
      auth.user = user || auth.user;
      setOAuthPending(false);
      return;
    }

    enterApp(user, opts);
  }

  /* A Google account can authenticate before it has a completed BiliLIST
     profile. Show the account-creation step instead of dropping the person
     straight into the dashboard. */
  function showOnboarding(user) {
    /* A restored session and the OAuth listener can both report the same
       sign-in; do not wipe details the person is already typing. */
    if (auth.step === 'onboard' && auth.user && user && auth.user.id === user.id) return;

    auth.user = user || null;
    showLogin();
    setAuthStep('onboard');

    var email = (user && user.email) || '';
    var meta = (user && user.user_metadata) || {};
    var first = meta.first_name || meta.given_name || '';
    var middle = meta.middle_name || '';
    var last = meta.last_name || meta.family_name || '';
    var full = meta.full_name || meta.name || '';
    var suffix = meta.suffix || '';

    if ((!first || !last) && full) {
      var parts = String(full).trim().split(/\s+/).filter(Boolean);
      if (parts.length === 1) {
        first = first || parts[0];
      } else if (parts.length > 1) {
        first = first || parts[0];
        last = last || parts[parts.length - 1];
        if (!middle) middle = parts.slice(1, -1).join(' ');
      }
    }

    $('#f-first').value = first;
    $('#f-middle').value = middle;
    $('#f-last').value = last;
    $('#f-suffix').value = suffix;
    setBirthday(meta.birthday || '');
    $('#f-email').value = email;
    $('#f-pass').value = '';
    $('#f-pass2').value = '';
    $('#f-code').value = '';

    authNote(
      email
        ? 'Signed in with Google as ' + email + '. Confirm your name, then choose a password to create your BiliLIST account.'
        : 'Confirm your name, then choose a password to create your BiliLIST account.',
      'info'
    );

    var input = $('#f-first');
    if (input) input.focus();
  }

  /* demo mode: no backend, everything stays in the browser */
  function signInDemo() {
    enterApp(null, { demo: true });
  }

  function submitAuth(e) {
    e.preventDefault();
    clearAuthErrors();

    /* keep the raw values so nameProblem can catch leading/trailing spaces */
    var first = $('#f-first').value || '';
    var middle = $('#f-middle').value || '';
    var last = $('#f-last').value || '';
    var suffix = $('#f-suffix').value || '';
    var birthday = readBirthday();
    var email = ($('#f-email').value || '').trim();
    var pw = ($('#f-pass').value || '').trim();
    var pw2 = ($('#f-pass2').value || '').trim();
    var code = ($('#f-code').value || '').replace(/\D/g, '');

    function validateNameFields() {
      var fp = nameProblem(first, 'first name');
      if (fp) { authError('err-first', fp); $('#f-first').focus(); return false; }
      if (middle) {
        var mp = nameProblem(middle, 'middle name', false);
        if (mp) { authError('err-middle', mp); $('#f-middle').focus(); return false; }
      }
      var lp = nameProblem(last, 'last name');
      if (lp) { authError('err-last', lp); $('#f-last').focus(); return false; }
      var sp = suffixProblem(suffix);
      if (sp) { authError('err-suffix', sp); $('#f-suffix').focus(); return false; }
      var bp = birthdayProblem(birthday);
      if (bp) { authError('err-birthday', bp); $('#f-bday-month').focus(); return false; }
      return true;
    }

    function details() {
      var f = first.trim(), m = middle.trim(), l = last.trim(), s = suffix.trim();
      return {
        firstName: f,
        middleName: m,
        lastName: l,
        suffix: s,
        birthday: birthday,
        fullName: fullNameOf(f, m, l, s)
      };
    }

    /* ---- step 2 of sign-up: the emailed code ---- */
    if (auth.step === 'verify') {
      if (!code) { authError('err-code', 'Enter the code from your email.'); $('#f-code').focus(); return; }
      if (!/^\d{6,8}$/.test(code)) { authError('err-code', 'The code is 6–8 digits long.'); $('#f-code').focus(); return; }
      verifyCode(auth.pendingEmail, code);
      return;
    }

    /* ---- step 3 of a password reset: the new password ---- */
    if (auth.step === 'newpass') {
      var np = passwordProblems(pw);
      if (np.length) { authError('err-pass', np[0]); $('#f-pass').focus(); return; }
      if (pw !== pw2) { authError('err-pass2'); $('#f-pass2').focus(); return; }
      saveNewPassword(pw);
      return;
    }

    /* ---- first Google sign-in: confirm the BiliLIST profile ---- */
    if (auth.step === 'onboard') {
      if (!validateNameFields()) return;
      /* field values stay in the DOM, so details() still reads them later */
      setAuthStep('onboard-pass');
      authNote('One more step — choose a password for ' + ($('#f-email').value || 'your email') + '.', 'info');
      return;
    }

    /* ---- second step of Google onboarding: the password ---- */
    if (auth.step === 'onboard-pass') {
      var op = passwordProblems(pw);
      if (op.length) { authError('err-pass', op[0]); $('#f-pass').focus(); return; }
      if (pw !== pw2) { authError('err-pass2'); $('#f-pass2').focus(); return; }
      completeOnboarding(details(), pw);
      return;
    }

    var emailErr = emailProblem(email);
    if (emailErr) { authError('err-email', emailErr); $('#f-email').focus(); return; }

    if (auth.step === 'signup') {
      if (!validateNameFields()) return;

      var sp = passwordProblems(pw);
      if (sp.length) { authError('err-pass', sp[0]); $('#f-pass').focus(); return; }
      if (pw !== pw2) { authError('err-pass2'); $('#f-pass2').focus(); return; }

      signUpWithPassword(details(), email, pw);
      return;
    }

    var problems = passwordProblems(pw);
    if (problems.length) { authError('err-pass', problems[0]); $('#f-pass').focus(); return; }

    signInWithPassword(email, pw);
  }

  /* =============================== EVENTS ================================= */
  function bind() {
    /* ---- auth ---- */
    $('#login-form').addEventListener('submit', submitAuth);

    var googleBtn = $('#btn-google');
    if (googleBtn) googleBtn.addEventListener('click', continueWithGoogle);

    function bindReveal(btnId, inputId) {
      var b = $('#' + btnId);
      if (!b) return;
      b.addEventListener('click', function () {
        var p = $('#' + inputId);
        var showing = p.type === 'text';
        p.type = showing ? 'password' : 'text';
        this.innerHTML = icon(showing ? 'eye' : 'eye-off');
        this.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
      });
    }
    bindReveal('toggle-pass', 'f-pass');
    bindReveal('toggle-pass2', 'f-pass2');

    /* ---- connect box: paste the Supabase public key ---- */
    var connectBtn = $('#connect-save');
    if (connectBtn) {
      var finishConnect = function () { window.location.reload(); };

      connectBtn.addEventListener('click', function () {
        var hint = $('#connect-hint');
        var projectUrl = S.url || 'https://xsjwhwrnseevlntxwjeg.supabase.co';
        var k = ($('#connect-key').value || '').trim();

        hint.className = 'connect-hint';

        if (k.length < 20) {
          hint.textContent = 'That does not look like a key — copy the whole value from the dashboard.';
          hint.className = 'connect-hint is-error';
          return;
        }
        if (/^sb_secret_/.test(k)) {
          hint.textContent = 'That is the secret key. Use the publishable (or anon) key instead.';
          hint.className = 'connect-hint is-error';
          return;
        }

        connectBtn.disabled = true;
        connectBtn.textContent = 'Connecting…';
        hint.textContent = 'Checking the key with Supabase…';

        S.testConnection(projectUrl, k).then(function (ok) {
          if (!ok) {
            connectBtn.disabled = false;
            connectBtn.textContent = 'Connect';
            hint.textContent = 'Supabase rejected that key. Make sure it belongs to project xsjwhwrnseevlntxwjeg and is the publishable / anon key.';
            hint.className = 'connect-hint is-error';
            return;
          }
          S.saveConfig(projectUrl, k);
          hint.textContent = 'Key accepted. Reloading…';
          hint.className = 'connect-hint is-ok';
          finishConnect();
        });
      });

      $('#connect-key').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); connectBtn.click(); }
      });
    }

    document.addEventListener('click', function (e) {
      var su = e.target.closest('#link-signup') || e.target.closest('#link-signup-top');
      if (su) {
        e.preventDefault();
        if (auth.step === 'verify' || auth.step === 'newpass') {
          /* "start over" — abandon the pending code */
          auth.purpose = 'signup';
          auth.pendingEmail = '';
          $('#f-code').value = '';
        }
        setAuthStep('signup');
        return;
      }

      var si = e.target.closest('#link-signin') || e.target.closest('#link-signin-top');
      if (si) {
        e.preventDefault();
        auth.purpose = 'signup';
        auth.pendingEmail = '';
        $('#f-code').value = '';
        $('#f-pass').value = '';
        $('#f-pass2').value = '';
        setAuthStep('signin');
        return;
      }

      var co = e.target.closest('#link-cancel-onboard');
      if (co) {
        e.preventDefault();
        signOut();
        return;
      }

      var rs = e.target.closest('#link-resend');
      if (rs) {
        e.preventDefault();
        resendCode();
        return;
      }

      var fg = e.target.closest('#link-forgot');
      if (fg) {
        e.preventDefault();
        var em = ($('#f-email').value || '').trim();
        var emErr = emailProblem(em);
        if (emErr) { authError('err-email', emErr); $('#f-email').focus(); return; }
        startRecovery(em);
        return;
      }
    });

    /* ---- topbar ---- */
    $('#btn-profile').addEventListener('click', function (e) {
      e.stopPropagation();
      toggleProfileMenu();
    });
    $('#btn-bell').addEventListener('click', function () {
      refreshAlerts();
      toggleNotifDropdown();
    });
    $('#mnav-profile').addEventListener('click', function (e) {
      e.preventDefault();
      openDrawer();
    });

    /* ---- profile menu ---- */
    $('#pmenu').addEventListener('click', function (e) {
      var wsBtn = e.target.closest('.pmenu-ws');
      if (wsBtn) {
        var targetWs = state.workspaces.filter(function (w) { return w.id === wsBtn.dataset.ws; })[0] || {};
        switchWorkspace(wsBtn.dataset.ws, targetWs.name);
        renderTopbar();
        toggleProfileMenu(false);
        toast('Switched to ' + activeWorkspace().name);
        return;
      }
      var item = e.target.closest('[data-pm]');
      if (!item) return;
      switch (item.dataset.pm) {
        case 'my-profile':
          toggleProfileMenu(false);
          openDrawer();
          break;
        case 'manage-members':
          toggleProfileMenu(false);
          openDrawer();
          setTimeout(function () {
            var block = $('#members-block');
            if (block) {
              block.scrollIntoView({ behavior: 'smooth', block: 'center' });
              block.animate(
                [{ boxShadow: '0 0 0 0 rgba(60,148,89,0)' }, { boxShadow: '0 0 0 6px rgba(60,148,89,.22)' }, { boxShadow: '0 0 0 0 rgba(60,148,89,0)' }],
                { duration: 900, easing: 'ease-out' }
              );
            }
          }, 320);
          break;
        case 'settings':
          toggleProfileMenu(false);
          toast('Household settings is part of the next build');
          break;
        case 'signout':
          toggleProfileMenu(false);
          signOut();
          break;
      }
    });

    document.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('#profile-menu')) return;
      toggleProfileMenu(false);
    });
    /* same outside-click behaviour for the bell dropdown */
    document.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('#bell-wrap')) return;
      closeNotifDropdown();
    });
    /* close the item popover when clicking anywhere else */
    document.addEventListener('click', function (e) {
      if (!state.editingId) return;
      if (e.target.closest && (e.target.closest('.item-pop') || e.target.closest('[data-act="edit-item"]'))) return;
      state.editingId = null;
      render();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        closeDrawer();
        toggleProfileMenu(false);
        closePlanModal();
        closeNotifDropdown();
        if (state.searchQuery) {
          state.searchQuery = '';
          state.highlightId = null;
          render();
        } else {
          var focused = $('#global-search');
          if (focused && document.activeElement === focused) focused.blur();
        }
        return;
      }
      /* "/" jumps to the search bar when the app is open */
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        var tag = (document.activeElement && document.activeElement.tagName) || '';
        var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) ||
                     (document.activeElement && document.activeElement.isContentEditable);
        var appOpen = $('#view-app') && !$('#view-app').classList.contains('hidden');
        if (typing || !appOpen) return;
        var searchBox = $('#global-search');
        if (searchBox) { e.preventDefault(); searchBox.focus(); searchBox.select(); }
      }
    });

    /* Enter on the top search opens the first match, or adds what was typed */
    var globalSearch = $('#global-search');
    if (globalSearch) {
      globalSearch.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        var q = state.searchQuery.trim();
        if (!q) return;
        var first = document.querySelector('#search-results .search-result');
        if (first) { first.click(); return; }
        openAddModal(q);
      });
    }

    /* ---- global click delegation (app) ---- */
    $('#view-app').addEventListener('click', onAppClick);
    $('#view-app').addEventListener('input', onAppInput);
    $('#view-app').addEventListener('change', onAppChange);
    $('#add-modal').addEventListener('click', onAppClick);
    $('#add-modal').addEventListener('input', onAppInput);
    /* the price capture and budget editor are plain onAppClick dialogs */
    $('#price-modal').addEventListener('click', onAppClick);
    $('#budget-modal').addEventListener('click', onAppClick);
    /* block an oversized item price as it is typed */
    $('#price-modal').addEventListener('input', function (e) {
      if (!e.target || e.target.id !== 'price-input') return;
      var err = $('#price-error');
      var n = Number(e.target.value);
      if (e.target.value !== '' && (!isFinite(n) || n <= 0)) {
        if (err) { err.textContent = 'Enter a price greater than zero.'; err.hidden = false; }
        e.target.classList.add('is-invalid');
      } else if (n > PRICE_MAX) {
        if (err) { err.textContent = 'Maximum allowed is ' + peso(PRICE_MAX) + '.'; err.hidden = false; }
        e.target.classList.add('is-invalid');
      } else {
        if (err) { err.hidden = true; err.textContent = ''; }
        e.target.classList.remove('is-invalid');
      }
    });
    /* warn immediately when a cap goes past its safety ceiling */
    $('#budget-modal').addEventListener('input', function (e) {
      if (!e.target || !e.target.id || e.target.id.indexOf('budget-') !== 0) return;
      var k = e.target.id.slice('budget-'.length);
      if (!(k in BUDGET_MAX)) return;
      var max = BUDGET_MAX[k];
      var err = $('#budget-error-' + k);
      var n = Number(e.target.value);
      if (e.target.value !== '' && (!isFinite(n) || n <= 0)) {
        if (err) { err.textContent = 'Enter an amount greater than zero.'; err.hidden = false; }
        e.target.classList.add('is-invalid');
      } else if (n > max) {
        if (err) { err.textContent = 'Maximum allowed is ' + peso(max) + '.'; err.hidden = false; }
        e.target.classList.add('is-invalid');
      } else {
        if (err) { err.hidden = true; err.textContent = ''; }
        e.target.classList.remove('is-invalid');
      }
    });
    $('#cat-modal').addEventListener('click', onCatPanelClick);
    $('#cat-modal').addEventListener('change', onCatPanelChange);
    $('#cat-modal').addEventListener('keydown', onCatPanelKeydown);
    /* the plan and alerts dialogs have their own actions; the alerts panel
       also hosts plain data-pantry "Add to list" buttons, so the shared app
       handler is bound there as well */
    $('#plan-modal').addEventListener('click', onPlanClick);
    $('#plan-modal').addEventListener('input', syncPlanInputs);
    $('#plan-modal').addEventListener('change', syncPlanInputs);
    $('#notif-menu').addEventListener('click', onNotifClick);
    $('#notif-menu').addEventListener('click', onAppClick);
    /* pressing Enter/Space on a tabbed alert jumps to the item */
    $('#notif-menu').addEventListener('keydown', function (e) {
      var row = e.target && e.target.closest && e.target.closest('[data-notif="goto"]');
      if (row && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        onNotifClick({ target: row, preventDefault: function () {} });
      }
    });
    $('#drawer-content').addEventListener('click', onDrawerClick);
    $('#drawer-content').addEventListener('change', onDrawerChange);
    $('#scrim').addEventListener('click', closeDrawer);
    window.addEventListener('hashchange', onHashChange);

    /* If the browser restores this page from its back/forward cache after the
       user backed out of Google, the load handler never runs. Reset the button
       and confirm there is no session before showing the cancelled message. */
    window.addEventListener('pageshow', function (e) {
      if (!e.persisted) return;
      setGoogleBusy(false);
      /* a restored page must not show stale half-typed form values either */
      if (auth.step === 'signin' || auth.step === 'signup') {
        ['f-first', 'f-middle', 'f-last', 'f-suffix', 'f-email', 'f-pass', 'f-pass2', 'f-code'].forEach(function (id) {
          var field = $('#' + id);
          if (field) field.value = '';
        });
        setBirthday('');
      }
      if (!isOAuthPending()) return;

      var cancelled = function () {
        setOAuthPending(false);
        showLogin();
        authNote('Google sign-in was canceled. Choose a Google account to continue — you are not signed in.', 'error');
      };

      if (!S.client) { cancelled(); return; }
      S.client.auth.getSession().then(function (r) {
        var session = r && r.data ? r.data.session : null;
        if (session && session.user) onSignedIn(session.user, { google: true });
        else cancelled();
      }).catch(cancelled);
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target && e.target.id === 'add-search') {
        e.preventDefault();
        reviewTyped();
        return;
      }
      if (e.key === 'Enter' && e.target && e.target.id === 'price-input') {
        e.preventDefault();
        confirmPrice();
        return;
      }
      if (e.key === 'Enter' && e.target && e.target.id && e.target.id.indexOf('budget-') === 0) {
        e.preventDefault();
        confirmBudgets();
        return;
      }
      if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.classList &&
          e.target.classList.contains('stat--budget')) {
        e.preventDefault();
        openBudgetModal();
        return;
      }
      if (e.key === 'Escape') {
        closeDrawer();
        toggleProfileMenu(false);
        if (state.catPanelOpen) closeCategories();
        if (state.addModal && state.addModal.open) closeAddModal();
        if ($('#price-modal') && $('#price-modal').classList.contains('show')) closePriceModal();
        if ($('#budget-modal') && $('#budget-modal').classList.contains('show')) closeBudgetModal();
      }
    });

    /* ---- brand artwork: prefer the supplied JPG, fall back to the SVG ---- */
    fetch('assets/img/BiliLIST_logo2.jpg', { method: 'HEAD' })
      .then(function (res) {
        if (!res.ok) return;
        $$('[data-brand-art]').forEach(function (el) { el.src = 'assets/img/BiliLIST_logo2.jpg'; });
      })
      .catch(function () { /* the SVG fallback is already in place */ });
  }

  /* ========================= PRICE / BUDGET MODALS ======================= */
  function removeLastPurchase(itemId) {
    for (var i = state.purchases.length - 1; i >= 0; i--) {
      if (state.purchases[i].itemId === itemId) {
        state.purchases.splice(i, 1);
        persistPurchases();
        return;
      }
    }
  }

  /* the old toggle body, extracted so the price modal can finish it later */
  function commitToggle(item, list) {
    var msg = null;
    item.done = !item.done;
    if (cloudMode()) {
      /* Supabase keeps the pantry in sync with a trigger. */
      msg = item.name + (item.done ? ' moved to the pantry' : ' moved back to To Buy');
    } else if (item.done) {
      msg = addToInventory(item);
    } else {
      removeFromInventory(item);
      msg = item.name + ' moved back to To Buy';
    }
    save(); render();
    if (msg) toast(msg);

    if (cloudMode()) {
      var nextDone = item.done;
      cloudToggleItem(item, nextDone).then(function (saved) {
        /* keep the locally captured price even though the cloud row has no price column */
        list.items = list.items.map(function (it) {
          if (it.id !== saved.id) return it;
          return Object.assign({}, saved, { price: it.price, purchasedAt: it.purchasedAt });
        });
        return cloudRefreshPantry().then(render).catch(function (err) {
          render();
          cloudError('Item saved, but the pantry could not refresh', err);
        });
      }).catch(function (err) {
        item.done = !nextDone;
        render();
        cloudError('Could not update that item', err);
      });
    }
  }

  /* Numeric fields use text + inputmode so every keystroke can be inspected.
     A digit that would take the value past the ceiling is discarded, so the
     number physically stops at the limit instead of only showing an error. */
  function bindNumberLimit(input, max, decimals) {
    if (!input) return;
    decimals = decimals || 0;
    input.setAttribute('inputmode', decimals ? 'decimal' : 'numeric');

    function clean(raw) {
      var s = String(raw == null ? '' : raw);
      if (decimals) {
        s = s.replace(/[^0-9.]/g, '');
        var dot = s.indexOf('.');
        if (dot !== -1) {
          s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, '');
          s = s.slice(0, dot + 1) + s.slice(dot + 1).slice(0, decimals);
        }
      } else {
        s = s.replace(/[^0-9]/g, '');
      }
      s = s.replace(/^0+(?=\d)/, '');      /* no "00012" */
      if (s === '' || s === '.') return s;
      var n = Number(s);
      if (!isFinite(n)) return '';
      if (n > max) return String(max);     /* <- hard stop */
      return s;
    }

    /* block unwanted characters before they are entered */
    input.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.length !== 1) return;                    /* navigation keys */
      var allowed = decimals ? /^[0-9.]$/ : /^[0-9]$/;
      if (!allowed.test(e.key)) e.preventDefault();
    });
    /* clamp pasted / autofilled / spinner values too */
    input.addEventListener('input', function () {
      var c = clean(input.value);
      if (c !== input.value) {
        input.value = c;
        try { input.setSelectionRange(c.length, c.length); } catch (err) { /* ignore */ }
      }
    });
  }

  function openPriceModal(item) {
    var body = $('#price-body');
    if (!body) return;
    state.pendingPurchase = { itemId: item.id };
    var qty = qtyText(item.qty);
    body.innerHTML =
      '<div class="buy-preview">' +
        '<span class="buy-preview-ico">' + icon('cart') + '</span>' +
        '<span class="buy-preview-txt"><b>' + esc(item.name) + '</b>' +
          '<small>' + esc(qty) + ' · ' + esc(catLabel(item.cat)) + '</small></span>' +
      '</div>' +
      '<p class="price-hint">Enter the price for this ' + esc(qty) + ' of ' + esc(item.name) +
        '. Maximum ' + peso(PRICE_MAX) + ' per item.</p>' +
      '<label class="pop-label" for="price-input">Price paid (₱)</label>' +
      '<div class="price-field"><span class="cur">₱</span>' +
        '<input class="input" id="price-input" type="text" inputmode="decimal" ' +
        'maxlength="8" placeholder="0.00" autocomplete="off"></div>' +
      '<p class="price-error" id="price-error" hidden></p>';
    bindNumberLimit($('#price-input'), PRICE_MAX, 2);
    $('#price-modal').classList.add('show');
    setTimeout(function () {
      var el = $('#price-input');
      if (el) { el.focus(); el.select(); }
    }, 40);
  }

  function closePriceModal() {
    var m = $('#price-modal');
    if (m) m.classList.remove('show');
    state.pendingPurchase = null;
  }

  function confirmPrice() {
    var pending = state.pendingPurchase;
    var input = $('#price-input');
    if (!pending || !input) return;
    var err = $('#price-error');
    var amount = Number(input.value);
    if (!isFinite(amount) || amount <= 0) {
      if (err) { err.textContent = 'Enter a price greater than zero.'; err.hidden = false; }
      input.focus();
      return;
    }
    if (amount > PRICE_MAX) {
      if (err) { err.textContent = 'Maximum allowed is ' + peso(PRICE_MAX) + '.'; err.hidden = false; }
      input.classList.add('is-invalid');
      input.focus();
      return;
    }
    amount = Math.round(amount * 100) / 100;

    var item = null, list = null;
    state.lists.forEach(function (l) {
      l.items.forEach(function (it) { if (it.id === pending.itemId) { item = it; list = l; } });
    });
    if (!item || !list) { closePriceModal(); return; }

    item.price = amount;
    item.purchasedAt = new Date().toISOString();
    state.purchases.push({
      id: 'p' + Date.now() + Math.floor(Math.random() * 100),
      itemId: item.id,
      name: item.name,
      cat: item.cat,
      qty: qtyText(item.qty),
      amount: amount,
      date: item.purchasedAt
    });
    persistPurchases();
    closePriceModal();
    commitToggle(item, list);
    toast(money(amount) + ' logged for ' + item.name);
  }

  function openBudgetModal() {
    var body = $('#budget-body');
    if (!body) return;
    var sp = D.spending;
    body.innerHTML =
      '<p class="price-hint">Set the cap for each period. Each cap has a maximum to keep your budget data safe.</p>' +
      '<div class="budget-grid">' +
        sp.rangeOrder.map(function (k) {
          var max = BUDGET_MAX[k];
          return '<div class="budget-field' + (k === 'w1' ? ' is-primary' : '') + '">' +
            '<label for="budget-' + k + '">' + esc(sp.ranges[k].label) + '</label>' +
            '<span class="budget-input"><b>₱</b>' +
              '<input class="input" id="budget-' + k + '" type="text" inputmode="numeric" ' +
              'maxlength="' + String(max).length + '" value="' + budgetFor(k) + '"></span>' +
            '<small class="budget-limit">Max ' + peso(max) + '</small>' +
            '<p class="budget-error" id="budget-error-' + k + '" hidden></p>' +
          '</div>';
        }).join('') +
      '</div>';
    sp.rangeOrder.forEach(function (k) {
      bindNumberLimit($('#budget-' + k), BUDGET_MAX[k], 0);
    });
    $('#budget-modal').classList.add('show');
  }

  function closeBudgetModal() {
    var m = $('#budget-modal');
    if (m) m.classList.remove('show');
  }

  function budgetError(k, msg) {
    var el = $('#budget-error-' + k);
    if (el) { el.textContent = msg; el.hidden = false; }
    var input = $('#budget-' + k);
    if (input) { input.classList.add('is-invalid'); input.focus(); }
  }

  function clearBudgetErrors() {
    D.spending.rangeOrder.forEach(function (k) {
      var el = $('#budget-error-' + k);
      if (el) { el.hidden = true; el.textContent = ''; }
      var input = $('#budget-' + k);
      if (input) input.classList.remove('is-invalid');
    });
  }

  function confirmBudgets() {
    var sp = D.spending;
    var next = defaultBudgets();
    var bad = null;
    clearBudgetErrors();
    sp.rangeOrder.forEach(function (k) {
      if (bad) return;
      var el = $('#budget-' + k);
      if (!el) return;
      var n = Number(el.value);
      var max = BUDGET_MAX[k];
      if (!isFinite(n) || n <= 0) {
        budgetError(k, 'Enter an amount greater than zero.');
        bad = k; return;
      }
      if (n > max) {
        budgetError(k, 'Maximum allowed is ' + peso(max) + '.');
        bad = k; return;
      }
      next[k] = Math.round(n);
    });
    if (bad) return;
    state.budgets = next;
    persistBudgets();
    closeBudgetModal();
    render();
    toast('Budget caps updated');
  }

  function resetBudgets() {
    state.budgets = defaultBudgets();
    persistBudgets();
    closeBudgetModal();
    render();
    toast('Budget caps reset to defaults');
  }

  function onAppClick(e) {
    /* clicking the backdrop closes the add modal */
    if (e.target && e.target.id === 'add-modal') { closeAddModal(); return; }
    if (e.target && e.target.id === 'price-modal') { closePriceModal(); return; }
    if (e.target && e.target.id === 'budget-modal') { closeBudgetModal(); return; }
    var el = e.target.closest ? e.target.closest('[data-act],[data-route],[data-list],[data-tab],[data-cal],[data-day],[data-srange],[data-pantry],[data-scat],[data-sug-name],[data-unit],[data-price],[data-budget]') : null;
    if (!el) return;

    /* --- add-item suggestions --- */
    /* --- unit chips (no dropdown, so nothing can overflow) --- */
    if (el.dataset.unit) {
      var picker = el.closest('.unit-picker');
      if (!picker) return;
      $$('.unit-chip', picker).forEach(function (c) { c.classList.toggle('is-active', c === el); });
      if (picker.id === 'edit-unit-picker') {
        state.editUnit = el.dataset.unit;
        var eu = unitDef(el.dataset.unit);
        var eh = document.querySelector('.item-pop .qty-hint');
        if (eh) eh.textContent = 'Up to ' + unitQty(eu, eu.max) + ' in one trip. Decimals are fine — ' + unitExample(eu) + ' works.';
        clearEditError();
      } else if (picker.id === 'rv-unit-picker') {
        if (state.addModal && state.addModal.draft) state.addModal.draft.u = el.dataset.unit;
        var ru = unitDef(el.dataset.unit);
        var rh = document.querySelector('.review .qty-hint');
        if (rh) rh.textContent = 'Up to ' + unitQty(ru, ru.max) + ' in one trip. Decimals are fine — ' + unitExample(ru) + ' works.';
        clearQtyError();
      } else {
        state.addQty.u = el.dataset.unit;
        state.addQtyTouched = true;
        var su = unitDef(el.dataset.unit);
        var sh = document.querySelector('.sug-qty-hint');
        if (sh) sh.textContent = 'max ' + unitQty(su, su.max);
        var sn = $('#sug-qty-n');
        if (sn) {
          var sv = validateQty(sn.value, el.dataset.unit);
          sn.classList.toggle('invalid', !sv.ok && sn.value.trim() !== '');
        }
      }
      return;
    }

    if (el.dataset.scat) {
      state.addCategory = el.dataset.scat;
      if (state.addModal && state.addModal.open) {
        if (!state.addQtyTouched) state.addQty = defaultQtyFor(state.addModal.query);
        renderAddSuggestions();
      }
      return;
    }
    if (el.dataset.sugName) {
      reviewSuggestion(el.dataset.sugName, el.dataset.sugCat, el.dataset.sugN, el.dataset.sugU);
      return;
    }

    if (el.dataset.pantry) {
      var pcat = el.dataset.pantryCat || guessCategory(el.dataset.pantry);
      var pn = el.dataset.pantryN ? Number(el.dataset.pantryN) : 1;
      var pu = el.dataset.pantryU || 'pcs';
      pushItem(el.dataset.pantry, { n: pn, u: pu }, pcat);
      render();
      toast('“' + el.dataset.pantry + '” added to ' + catName(pcat));
      return;
    }

    if (el.dataset.route) { go(el.dataset.route); return; }
    if (el.dataset.list) {
      var target = null;
      state.lists.forEach(function (l) { if (l.id === el.dataset.list) target = l; });
      state.activeListId = el.dataset.list;
      save();
      if (state.route === 'lists') { go('dashboard'); }
      else render();
      if (target) toast('Now viewing “' + target.name + '”');
      return;
    }
    if (el.dataset.tab) { state.activeAisleTab = el.dataset.tab; render(); return; }
    if (el.dataset.srange) { state.spendingRange = el.dataset.srange; render(); return; }

    /* --- price capture + budget editor --- */
    if (el.dataset.price) {
      if (el.dataset.price === 'close') closePriceModal();
      else if (el.dataset.price === 'confirm') confirmPrice();
      return;
    }
    if (el.dataset.budget) {
      if (el.dataset.budget === 'close') closeBudgetModal();
      else if (el.dataset.budget === 'reset') resetBudgets();
      else if (el.dataset.budget === 'confirm') confirmBudgets();
      return;
    }
    if (el.dataset.cal) {
      if (el.dataset.cal === 'prev') state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() - 1, 1);
      else if (el.dataset.cal === 'next') state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() + 1, 1);
      else { openPlanModal('event', null, state.selectedDay); return; }
      render();
      return;
    }
    if (el.dataset.day) { state.selectedDay = el.dataset.day; render(); return; }

    switch (el.dataset.act) {
      case 'edit-budget': openBudgetModal(); break;
      case 'breakdown-mode':
        state.breakdownMode = state.breakdownMode === 'aisle' ? 'item' : 'aisle';
        render();
        break;
      case 'toggle': {
        var row = el.closest('.item-row');
        var list = activeList();
        var item = null;
        list.items.forEach(function (it) { if (it.id === row.dataset.id) item = it; });
        if (!item) break;

        /* Buying: ask for the price first so the purchase can be logged.
           Unchecking: roll back the matching purchase, no prompt needed. */
        if (!item.done) { openPriceModal(item); break; }
        removeLastPurchase(item.id);
        commitToggle(item, list);
        break;
      }
      case 'del': {
        var r2 = el.closest('.item-row');
        var l2 = activeList();
        var removed = l2.items.filter(function (i) { return i.id === r2.dataset.id; })[0];
        l2.items = l2.items.filter(function (i) { return i.id !== r2.dataset.id; });
        save(); render();
        if (removed) toast('Removed “' + removed.name + '”');

        if (cloudMode() && removed) {
          cloudDeleteItem(removed).then(function () {
            return cloudRefreshPantry().then(render).catch(function (err) {
              render();
              cloudError('Item removed, but the pantry could not refresh', err);
            });
          }).catch(function (err) {
            l2.items.push(removed);
            render();
            cloudError('Could not remove that item', err);
          });
        }
        break;
      }
      case 'toggle-life': {
        var li = el.closest('.life-item');
        state.lifeAdmin.forEach(function (t) { if (t.id === li.dataset.life) t.done = !t.done; });
        save(); render();
        break;
      }
      case 'edit-item': {
        var er = el.closest('.item-row');
        var l0 = activeList();
        var target = l0.items.filter(function (i) { return i.id === er.dataset.id; })[0];
        if (state.editingId === er.dataset.id) {
          state.editingId = null;
          render();
        } else {
          state.editingId = er.dataset.id;
          state.editUnit = target ? target.qty.u : 'pcs';
          render();
          /* flip the popover upward when the row sits near the bottom */
          setTimeout(function () {
            var pop = document.querySelector('.item-pop');
            if (!pop) return;
            var row = pop.closest('.item-row').getBoundingClientRect();
            if (row.bottom + 320 > window.innerHeight) pop.classList.add('pop-up');
          }, 0);
        }
        break;
      }
      case 'save-item': {
        var sr = el.closest('.item-row');
        saveItemEdit(sr.dataset.id);
        break;
      }
      case 'cancel-edit':
        state.editingId = null; render();
        break;
      case 'open-add': openAddModal(''); break;
      case 'close-add': closeAddModal(); break;
      case 'add-back':
        state.addModal.step = 'search';
        state.addModal.draft = null;
        renderAddModal();
        break;
      case 'confirm-add': confirmAdd(); break;
      case 'add-query': reviewTyped(); break;
      case 'add-named': openAddModal(el.dataset.name || ''); break;
      case 'clear-search': {
        state.searchQuery = '';
        state.highlightId = null;
        render();
        var searchInput = $('#global-search');
        if (searchInput) searchInput.focus();
        break;
      }
      case 'goto-item': {
        var gotoId = el.dataset.gotoItem;
        state.activeListId = el.dataset.gotoList;
        state.activeAisleTab = el.dataset.gotoTab || 'tobuy';
        state.searchQuery = '';
        state.highlightId = gotoId;
        state.route = 'dashboard';
        try { history.replaceState(null, '', '#/dashboard'); } catch (e) { /* ignore */ }
        save();
        render();
        focusFound(gotoId);
        break;
      }
      case 'goto-pantry': {
        var pantryId = el.dataset.gotoItem;
        state.activeAisleTab = 'inventory';
        state.searchQuery = '';
        state.highlightId = pantryId;
        state.route = 'dashboard';
        try { history.replaceState(null, '', '#/dashboard'); } catch (e) { /* ignore */ }
        save();
        render();
        focusFound(pantryId);
        break;
      }
      case 'dismiss-guide':
        state.guideDismissed = true;
        try { localStorage.setItem(GUIDE_KEY, '1'); } catch (e) { /* ignore */ }
        render();
        break;
      case 'new-list': openPlanModal('list'); break;
      case 'new-pantry': newPantryItem(); break;
      case 'new-event': openPlanModal('event', null, el.dataset.date || state.selectedDay); break;
      case 'edit-event': {
        if (el.dataset.event) openPlanModal('event', el.dataset.event);
        break;
      }
      case 'schedule-list': openPlanForList(el.dataset.listId); break;
      case 'del-event': deleteEvent(el.dataset.eventId); break;
      case 'pantry-up': adjustPantryQty(el.dataset.pantryId, 1); break;
      case 'pantry-down': adjustPantryQty(el.dataset.pantryId, -1); break;
      case 'pantry-level': togglePantryLevel(el.dataset.pantryId); break;
      case 'open-alerts': toggleNotifDropdown(); break;
      case 'add-all-low': addAllLowToList(); break;
      case 'share': toast('Share link copied to clipboard'); break;
      case 'export': toast('Spending report exported as CSV'); break;
      case 'open-categories': openCategories(); break;
    }
  }

  /* keeps the "Add to X" button label in sync with the chosen category */
  function renderListFooterBits() {
    var btn = $('#btn-add-item');
    if (btn) {
      btn.innerHTML = icon('plus') + '<span>' +
        (state.addCategory === 'auto' ? 'Add item' : 'Add to ' + esc(catName(state.addCategory))) + '</span>';
    }
  }

  /* live search in the add-item field */
  function onAppInput(e) {
    var t = e.target;
    if (!t) return;
    var id = t.id;

    /* the top search looks across every list and the pantry */
    if (id === 'global-search') {
      state.searchQuery = t.value;
      state.highlightId = null;
      render();
      return;
    }

    /* the add modal's product search */
    if (id === 'add-search') {
      state.addModal.query = t.value;
      if (!state.addQtyTouched) state.addQty = defaultQtyFor(t.value);
      renderAddSuggestions();
      return;
    }

    /* amount fields — validate as you type, no letters allowed */
    if (id === 'sug-qty-n' || id === 'rv-n' || id === 'edit-qty-n') {
      var unitKey = id === 'rv-n' ? (state.addModal.draft ? state.addModal.draft.u : 'pcs')
                : id === 'edit-qty-n' ? (state.editUnit || 'pcs')
                : state.addQty.u;
      var v = validateQty(t.value, unitKey);
      t.classList.toggle('invalid', !v.ok && t.value.trim() !== '');
      t.setAttribute('aria-invalid', v.ok ? 'false' : 'true');
      if (id === 'rv-n') { if (v.ok) clearQtyError(); else showQtyError(v.msg); }
      if (id === 'edit-qty-n') { if (v.ok) clearEditError(); else showEditError(v.msg); }
      if (id === 'sug-qty-n' && v.ok) {
        state.addQty.n = v.n;
        state.addQtyTouched = true;
      }
      return;
    }
  }

  function onAppChange(e) {
    /* app inputs are handled live in onAppInput */
  }

  /* =============================== CATEGORY PANEL ======================== */
  function onCatPanelClick(e) {
    var close = e.target.closest('[data-act="close-categories"]');
    if (close) { closeCategories(); return; }

    if (e.target.id === 'cat-modal') { closeCategories(); return; }

    var tone = e.target.closest('.tone-dot');
    if (tone) {
      $$('#tone-picker .tone-dot').forEach(function (b) { b.classList.remove('is-active'); });
      tone.classList.add('is-active');
      return;
    }

    var rm = e.target.closest('[data-rmkw]');
    if (rm) { removeKeyword(rm.dataset.rmkw, rm.dataset.kw); renderCategoriesPanel(); return; }

    var toggleKw = e.target.closest('[data-toggle-kw]');
    if (toggleKw) {
      var kid = toggleKw.dataset.toggleKw;
      state.expandedCats[kid] = !state.expandedCats[kid];
      renderCategoriesPanel();
      return;
    }

    var del = e.target.closest('[data-delcat]');
    if (del) { deleteCategory(del.dataset.delcat); return; }

    var add = e.target.closest('[data-act="add-category"]');
    if (add) { addCategory(); return; }

    var reset = e.target.closest('[data-act="reset-categories"]');
    if (reset) {
      if (cloudMode()) {
        toast('Categories are shared with your household — rename or remove them instead.');
        return;
      }
      state.categories = JSON.parse(JSON.stringify(D.categories));
      state.addCategory = 'auto';
      save(); renderCategoriesPanel(); render();
      toast('Categories reset to default');
      return;
    }
  }

  function onCatPanelChange(e) {
    if (e.target.classList && e.target.classList.contains('cat-name')) {
      renameCategory(e.target.id.replace('catname-', ''), e.target.value);
    }
  }

  function onCatPanelKeydown(e) {
    if (e.key !== 'Enter') return;
    if (e.target.classList && e.target.classList.contains('kw-input')) {
      e.preventDefault();
      addKeyword(e.target.id.replace('kw-', ''), e.target.value);
      e.target.value = '';
      renderCategoriesPanel();
      return;
    }
    if (e.target.id === 'new-cat-name' || e.target.id === 'new-cat-kw') {
      e.preventDefault();
      addCategory();
    }
  }

  function onDrawerClick(e) {
    var el = e.target.closest ? e.target.closest('[data-act],[data-ws],[data-resend],[data-copylink]') : null;
    if (!el) return;

    if (el.dataset.copylink) {
      var link = APP_URL + '?invite=' + encodeURIComponent(el.dataset.copylink) + '#/dashboard';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(function () { toast('Invite link copied — send it to them'); })
          .catch(function () { toast('Copy this link: ' + link); });
      } else {
        toast('Copy this link: ' + link);
      }
      return;
    }

    if (el.dataset.ws) {
      var target = state.workspaces.filter(function (w) { return w.id === el.dataset.ws; })[0] || {};
      switchWorkspace(el.dataset.ws, target.name);
      return;
    }
    if (el.dataset.resend) {
      var resendEmail = el.dataset.resend;
      var invite = state.pending.filter(function (i) { return i.email.toLowerCase() === resendEmail.toLowerCase(); })[0];
      var token = invite && invite.token;
      if (cloudMode() && token && S.client) {
        toast('Re-sending invite…');
        S.client.rpc('resend_invite_email', { p_token: token }).then(function (r) {
          if (r && r.error) throw r.error;
          toast('Invite re-sent to ' + resendEmail);
        }).catch(function (e) {
          cloudError('Could not resend that invite', e);
        });
      } else {
        toast('Invite re-sent to ' + resendEmail);
      }
      return;
    }

    switch (el.dataset.act) {
      case 'close-drawer': closeDrawer(); break;
      case 'manage-members': {
        var block = $('#members-block');
        if (block) {
          block.scrollIntoView({ behavior: 'smooth', block: 'center' });
          block.animate(
            [{ boxShadow: '0 0 0 0 rgba(60,148,89,0)' }, { boxShadow: '0 0 0 6px rgba(60,148,89,.22)' }, { boxShadow: '0 0 0 0 rgba(60,148,89,0)' }],
            { duration: 900, easing: 'ease-out' }
          );
        }
        break;
      }
      case 'invite': invite(); break;
      case 'household-settings': toast('Household settings is part of the next build'); break;
      case 'signout': signOut(); break;
    }
  }

  function onDrawerChange(e) {
    if (e.target.dataset && e.target.dataset.member) {
      var id = e.target.dataset.member;
      var newRole = String(e.target.value).toLowerCase();
      state.members.forEach(function (m) { if (m.id === id) m.role = e.target.value; });
      save();
      toast('Role updated to ' + e.target.value);

      if (cloudMode() && S.client && cloud.workspaceId && id !== 'me') {
        S.client.from('workspace_members')
          .update({ role: newRole })
          .eq('workspace_id', cloud.workspaceId)
          .eq('user_id', id)
          .then(function (r) {
            if (r && r.error) cloudError('Could not save that role change', r.error);
          });
      }
    }
  }

  /* =============================== INIT ================================== */
  function init() {
    load();
    loadSpending();
    state.guideDismissed = readGuideDismissed();
    initBirthdaySelects();
    bindInviteModal();
    /* an emailed invite link carries ?invite=<token> */
    try {
      var inviteParam = new URL(window.location.href).searchParams.get('invite');
      if (inviteParam) state.inviteToken = inviteParam;
    } catch (e) { /* ignore */ }
    bindTheme();
    bindSidenav();
    applyTheme(currentTheme(), { persist: false });

    /* A tiny worker lets low-stock notifications outlive the tab; the app
       still falls back to new Notification() when it is unavailable. */
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(function (err) {
        console.warn('BiliLIST service worker did not register', err);
      });
    }

    /* Read the OAuth result before Supabase touches the URL. An error here
       means no account was chosen, so we deliberately do not sign anyone in. */
    var oauth = readOAuthReturn();

    bind();

    if (S.client) {
      /* catch the sign-in event for OAuth returns; e-mail/password is handled
         by its own promise, so only act while an OAuth round trip is pending */
      S.client.auth.onAuthStateChange(function (event, session) {
        if (event === 'SIGNED_IN' && session && session.user && !state.signedIn && isOAuthPending()) {
          routeAfterAuth(session.user, { google: true });
        }
      });

      S.client.auth.getSession().then(function (r) {
        var session = r && r.data ? r.data.session : null;
        var user = session ? session.user : null;

        if (oauth.failed) {
          /* belt and braces: a cancelled prompt must not revive an old session */
          try { S.client.auth.signOut({ scope: 'local' }).catch(function () {}); } catch (e) { /* ignore */ }
          state.signedIn = false;
          showLogin();
          authNote(oauth.message, 'error');
          return;
        }

        if (session && user) {
          /* startGoogleVerify() drops the local session, so if a session is
             here now the person just followed the emailed verify link (or
             checked the code in another tab). Release the marker so they
             are not sent straight back to the verify screen. */
          if (readPendingVerify() === String(user.email || '').toLowerCase()) setPendingVerify('');
          var h = (window.location.hash || '').replace('#/', '');
          var route = ['lists', 'spending'].indexOf(h) !== -1 ? h : 'dashboard';
          routeAfterAuth(user, { google: !!oauth.pending, route: route });
          return;
        }

        state.signedIn = false;
        showLogin();
        if (oauth.pending) {
          setOAuthPending(false);
          authNote('Google sign-in was canceled. Choose a Google account to continue — you are not signed in.', 'error');
        }
      }).catch(function () {
        state.signedIn = false;
        showLogin();
        if (oauth.pending) setOAuthPending(false);
      });
    } else {
      var hh = (window.location.hash || '').replace('#/', '');
      if (['dashboard', 'lists', 'spending'].indexOf(hh) !== -1) state.route = hh;
      if (oauth.failed) {
        state.signedIn = false;
        showLogin();
        authNote(oauth.message, 'error');
      } else if (state.signedIn) {
        applyUser(null);
        showApp();
      } else {
        showLogin();
      }
    }

    setAuthStep('signin');
    /* A fresh page load (or a device restart) always starts with an empty
       sign-in form. The browser used to restore half-typed names/emails from
       its back-forward cache, which looked like the app "remembered" them. */
    ['f-first', 'f-middle', 'f-last', 'f-suffix', 'f-email', 'f-pass', 'f-pass2', 'f-code'].forEach(function (id) {
      var field = $('#' + id);
      if (field) field.value = '';
    });
    setBirthday('');
    auth.pendingEmail = '';
    auth.user = null;
    auth.purpose = 'signup';

    if (!S.client) {
      if (S.hasUrl && !S.hasKey) {
        showConnectBox();
      } else if (S.initError) {
        authNote(S.initError, 'error');
      } else if (S.hasUrl && S.hasKey) {
        authNote('The Supabase SDK did not load. Check your internet connection, then refresh the page.', 'error');
      } else {
        authNote('Demo mode — data is stored in this browser only. Add your Supabase URL and anon key in assets/js/config.js to turn on real accounts.', 'info');
      }
    }

    window.__bililist = {
      state: state,
      reset: resetDemo,
      D: D,
      auth: auth,
      supabase: S,
      setAuthStep: setAuthStep,
      applyUser: applyUser,
      showApp: showApp,
      enterApp: enterApp,
      sidenav: applySidenav,
      cloud: cloud,
      realtime: {
        start: startRealtime,
        stop: stopRealtime,
        event: onRealtimeEvent,
        relevant: realtimeRelevant,
        refresh: runCloudRefresh
      }
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
