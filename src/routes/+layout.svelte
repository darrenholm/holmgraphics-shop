<!-- src/routes/+layout.svelte -->
<script>
  import '../lib/styles/global.css';
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  import { auth, isStaff, isAdmin } from '$lib/stores/auth.js';
  import CustomLabelModal from '$lib/components/CustomLabelModal.svelte';
  import CallPop from '$lib/components/CallPop.svelte';

  // Global "Print Custom Label" modal — opened from the sidebar entry below.
  // Lives at the layout level so it's reachable from every authed page.
  let showCustomLabel = false;

  // Exact-match public pages + prefix-matched public sections.
  // "/" is public because +page.svelte does its own hostname-based
  // redirect (apex → /home.html, subdomain → /dashboard or /login)
  // and we don't want the auth guard intercepting it first.
  const publicRoutes = ['/', '/login'];
  // /upload/<token> is the public client-upload portal — token IS the auth.
  // /portal is the customer hub — auth lives in the CUSTOMER realm
  //   ($customer / hg_customer_token), not the staff $auth this layout
  //   guards. Without it here, the layout sees `!$auth` and renders nothing,
  //   leaving customers staring at a blank page after a successful sign-in.
  // /advertise was already in for the same reason (rental booking + my-ads
  //   are customer-realm flows).
  // /proofs/<token> is the customer-facing proof approval page —
  // tokenized, no login required. /pay/<token> is a card payment link, same idea.
  const publicPrefixes = ['/shop', '/quote', '/upload', '/tv-display', '/advertise', '/portal', '/proofs', '/pay'];

  function isPublicPath(path) {
    // The static build serves /login/ as well as /login. Without trimming the
    // slash, /login/ counted as a private page with nobody signed in, so the
    // layout rendered nothing — a blank white screen where the sign-in form
    // should be (counter tablet, 2026-09-14).
    if (path.length > 1) path = path.replace(/\/+$/, '');
    if (publicRoutes.includes(path)) return true;
    return publicPrefixes.some((p) => path === p || path.startsWith(p + '/'));
  }

  onMount(() => {
    const path = $page.url.pathname;
    if (!isPublicPath(path) && !$auth) {
      window.location.replace('/login');
      return;
    }
  });


  // Admin-assigned temporary password: pin the user to /profile until they
  // change it. Reactive so it also catches in-app navigation attempts.
  $: if ($auth?.must_change_password
         && !isPublicPath($page.url.pathname)
         && !$page.url.pathname.startsWith('/profile')) {
    goto('/profile');
  }

  $: onPage = (path) => $page.url.pathname.startsWith(path);
</script>

<svelte:head>
  <!-- PWA / iOS web app tags. SEO + OG tags live in app.html because
       most routes export `ssr = false` which means the layout's
       svelte:head never makes it into the prerendered HTML. -->
  <link rel="manifest" href="/manifest.json" />
  <meta name="theme-color" content="#c0392b" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="HG Shop" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
</svelte:head>

{#if isPublicPath($page.url.pathname)}

  <slot />
{:else if $auth}
  <div class="shell">

    <!-- Desktop sidebar -->
    <nav class="sidebar">
      <div class="sidebar-logo">
        <span class="logo-text">HOLM</span>
        <span class="logo-sub">GRAPHICS</span>
      </div>

      <ul class="nav-links">
        <li>
          <a href="/dashboard" class:active={onPage('/dashboard')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
            Job Board
          </a>
        </li>
        {#if $isStaff}
        <li>
          <a href="/clients" class:active={onPage('/clients')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
            Clients
          </a>
        </li>
        <li>
          <a href="/jobs/new" class:active={onPage('/jobs/new')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>
            New Job
          </a>
        </li>
        <li>
          <a href="/jobs/from-email" class:active={onPage('/jobs/from-email')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m2 7 10 6 10-6"/></svg>
            Job from Email
          </a>
        </li>
        <li>
          <a href="/schedule" class:active={onPage('/schedule')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
            Schedule
          </a>
        </li>
        <li>
          <a href="/inventory/media" class:active={onPage('/inventory/media') || onPage('/inventory')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 7h-7L9 3H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2Z"/><circle cx="12" cy="14" r="3"/></svg>
            Inventory
          </a>
        </li>
        <li>
          <!-- LED module shelf inventory: part numbers, counts, the signs each
               one works in, and DYMO shelf labels. -->
          <a href="/modules" class:active={onPage('/modules')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1"/><circle cx="12" cy="8" r="1"/><circle cx="16" cy="8" r="1"/><circle cx="8" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="16" cy="12" r="1"/><circle cx="8" cy="16" r="1"/><circle cx="12" cy="16" r="1"/><circle cx="16" cy="16" r="1"/></svg>
            LED Modules
          </a>
        </li>
        <li>
          <!-- Counter POS: card reader status, receipt printer setup and the
               QuickBooks reconciliation view for front-desk sales. -->
          <a href="/pos" class:active={onPage('/pos')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>
            Counter POS
          </a>
        </li>
        <li>
          <!-- Gift & loyalty cards: tap a card on the USB RFID reader (or type
               its printed code) to issue or redeem value. -->
          <a href="/gift-cards" class:active={onPage('/gift-cards')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="13" rx="2"/><path d="M12 8v13"/><path d="M3 12h18"/><path d="M12 8c-1.5-3-5-3.5-5-1.5S9.5 8 12 8c2.5 0 5-.5 5-1.5S13.5 5 12 8Z"/></svg>
            Gift Cards
          </a>
        </li>
        <li>
          <!-- Rodeo Test Bed: try Holmdale Pro Rodeo gear (bar ticket kiosk,
               and more to come) on the shop network before event day. -->
          <a href="/rodeo" class:active={onPage('/rodeo')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8a2 2 0 0 0 2-2h14a2 2 0 0 0 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 0-2 2H5a2 2 0 0 0-2-2v-2a2 2 0 0 0 0-4Z"/><line x1="9" y1="6" x2="9" y2="18" stroke-dasharray="2 2"/></svg>
            Rodeo Test Bed
          </a>
        </li>
        <li>
          <!-- Accounts Payable: supplier invoices and month-end statements
               read automatically, reviewed here, then posted to QuickBooks. -->
          <a href="/admin/ap" class:active={onPage('/admin/ap')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/></svg>
            Accounts Payable
          </a>
        </li>
        <li>
          <a href="/time" class:active={onPage('/time')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
            Time Clock
          </a>
        </li>
        <li>
          <a href="/vacuum" class:active={onPage('/vacuum')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/><path d="M12 3v3"/></svg>
            Robot Vacuum
          </a>
        </li>
        <li>
          <a href="/fleet-admin" class:active={onPage('/fleet-admin') || onPage('/fleet-docs')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 17h4V5H2v12h3"/><path d="M20 17h2v-3.34a4 4 0 0 0-1.17-2.83L19 9h-5"/><path d="M14 17h1"/><circle cx="7.5" cy="17.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/></svg>
            Fleet
          </a>
        </li>
        <li>
          <!--
            LED Screens lives on a separate app (led.holmgraphics.ca on
            Railway). We forward the current staff JWT via URL hash so the
            LED app /sso route can sign the user in without a second
            password prompt. Hash (not query string) because hashes don't
            leave the browser — the token never appears in server logs.
            target="_blank" + rel="noopener" because the destination is
            a different origin.
          -->
          <a
            href="https://led.holmgraphics.ca/sso"
            target="_blank"
            rel="noopener noreferrer"
            on:click={(e) => {
              const t = typeof localStorage !== 'undefined' ? localStorage.getItem('hg_token') : null;
              // The shop session lasts 8h, but a tab left open overnight
              // never hits the API, so nothing clears the stale token and
              // the LED app rejects it. Check exp here and re-login instead.
              let expired = false;
              try {
                const exp = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp;
                expired = !exp || exp * 1000 < Date.now() + 60000;
              } catch { expired = true; }
              if (t && expired) {
                e.preventDefault();
                localStorage.removeItem('hg_token');
                localStorage.removeItem('hg_user');
                window.location.href = '/login';
                return;
              }
              if (t) {
                e.preventDefault();
                window.open(`https://led.holmgraphics.ca/sso#shopToken=${encodeURIComponent(t)}`, '_blank', 'noopener,noreferrer');
              }
              // If no token (shouldn't happen — sidebar only renders for
              // signed-in staff), fall through to the plain href and let
              // the user log in directly on the LED app.
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
            LED Screens
            <span style="margin-left:auto;font-size:10px;opacity:0.55;">↗</span>
          </a>
        </li>
        {/if}
        <li>
          <a href="/profile" class:active={onPage('/profile')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>
            Profile
          </a>
        </li>
	<a href="/upload" class="nav-link">📷 Upload Photos</a>
        {#if $isStaff}
        <li>
          <button type="button" class="nav-button" on:click={() => showCustomLabel = true}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>
            Print Custom Label
          </button>
        </li>
        {/if}
        {#if $isAdmin}
        <li>
          <a href="/admin/timesheets" class:active={onPage('/admin/timesheets') && !onPage('/admin/timesheets/export')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
            Timesheets
          </a>
        </li>
        <li>
          <a href="/admin/pay-periods" class:active={onPage('/admin/pay-periods')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>
            Pay Periods
          </a>
        </li>
        <li>
          <a href="/admin/staff" class:active={onPage('/admin/staff')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
            Staff
          </a>
        </li>
        <li>
          <a href="/admin/led-quote" class:active={onPage('/admin/led-quote')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>
            LED Quote
          </a>
        </li>
        <li>
          <a href="/admin/gallery-curate" class:active={onPage('/admin/gallery-curate')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
            Gallery
          </a>
        </li>
        {/if}
      </ul>

      <div class="sidebar-footer">
        <div class="user-chip">
          <div class="user-avatar">{$auth.name?.[0]?.toUpperCase() || '?'}</div>
          <div class="user-info">
            <span class="user-name">{$auth.name}</span>
            <span class="user-role">{$auth.role}</span>
          </div>
        </div>
        <button class="logout-btn" on:click={() => { auth.logout(); goto('/login'); }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
        </button>
      </div>
    </nav>

    <!-- Mobile top bar -->
    <header class="mobile-header">
      <span class="mobile-logo">HOLM <span>GRAPHICS</span></span>
      <div class="mobile-user">
        {#if $isStaff}
          <!-- Fleet is not in the bottom nav either (six items already fills
               the bar at 375px), and the sidebar is hidden below 768px — so
               without this a driver could not reach the vehicle documents or
               the circle check from a phone at all, which is the only device
               either of them is used on. Goes to /fleet-docs, the driver hub;
               the circle check and the locations map link on from there. -->
          <a href="/fleet-docs" class="staff-btn-sm"
             class:active={onPage('/fleet-docs') || onPage('/fleet')}
             title="Fleet" aria-label="Fleet">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 3h15v13H1z"/><path d="M16 8h4l3 3v5h-7V8z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>
          </a>
          <!-- Robot vacuum: run from a phone on the shop floor. -->
          <a href="/vacuum" class="staff-btn-sm"
             class:active={onPage('/vacuum')}
             title="Robot Vacuum" aria-label="Robot Vacuum">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/><path d="M12 3v3"/></svg>
          </a>
          <!-- LED Modules: the shelf stocktake and labels are done from a
               phone in the storage room, so it needs a way in here too. -->
          <a href="/modules" class="staff-btn-sm"
             class:active={onPage('/modules')}
             title="LED Modules" aria-label="LED Modules">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1"/><circle cx="12" cy="8" r="1"/><circle cx="16" cy="8" r="1"/><circle cx="8" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="16" cy="12" r="1"/><circle cx="8" cy="16" r="1"/><circle cx="12" cy="16" r="1"/><circle cx="16" cy="16" r="1"/></svg>
          </a>
        {/if}
        {#if $isAdmin}
          <!-- Admin pages aren't in the bottom nav (no room) — surface Staff here -->
          <a href="/admin/staff" class="staff-btn-sm" class:active={onPage('/admin/staff')} title="Staff" aria-label="Staff">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
          </a>
        {/if}
        <span class="user-avatar-sm">{$auth.name?.[0]?.toUpperCase() || '?'}</span>
        <button class="logout-btn-sm" on:click={() => { auth.logout(); goto('/login'); }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
        </button>
      </div>
    </header>

    <main class="main-content">
      <slot />
    </main>

    <!-- Mobile bottom nav -->
    <nav class="mobile-nav">
      <a href="/dashboard" class="mobile-nav-item" class:active={onPage('/dashboard')}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
        <span>Jobs</span>
      </a>
      <a href="/profile" class="mobile-nav-item" class:active={onPage('/profile')}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>
        <span>Profile</span>
      </a>
      {#if $isStaff}
      <a href="/jobs/new" class="mobile-nav-item mobile-nav-center" class:active={onPage('/jobs/new')}>
        <div class="mobile-nav-plus">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        </div>
        <span>New Job</span>
      </a>
      <a href="/time" class="mobile-nav-item" class:active={onPage('/time')}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        <span>Clock</span>
      </a>
      <a href="/upload" class="mobile-nav-item" class:active={onPage('/upload')}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
        <span>Upload</span>
      </a>
      {/if}
      <button class="mobile-nav-item" on:click={() => { auth.logout(); goto('/login'); }}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
        <span>Logout</span>
      </button>
    </nav>

    <!-- Global Print Custom Label modal -->
    <CustomLabelModal bind:open={showCustomLabel} />

    <!-- Inbound call screen pop. Mounted at the shell level so a ringing
         phone reaches whoever is on whatever page. Staff-only: the SSE
         stream behind it is requireStaff, and a client-role login holding
         the connection open would just collect 403s. -->
    {#if $isStaff}
      <CallPop />
    {/if}

  </div>
{/if}

<style>
  .shell { display: flex; min-height: 100vh; }

  .sidebar {
    width: 200px; min-height: 100vh;
    background: var(--surface); border-right: 1px solid var(--border);
    display: flex; flex-direction: column;
    position: fixed; top: 0; left: 0; bottom: 0; z-index: 100;
  }
  .sidebar-logo { padding: 24px 20px 20px; border-bottom: 1px solid var(--border); }
  .logo-text {
    display: block; font-family: Impact, 'Arial Black', sans-serif;
    font-size: 1.6rem; letter-spacing: 0.08em; color: var(--red); line-height: 1;
  }
  .logo-sub {
    display: block; font-family: var(--font-display); font-size: 0.65rem;
    letter-spacing: 0.3em; color: var(--text-muted); text-transform: uppercase; margin-top: 2px;
  }
  .nav-links { list-style: none; padding: 12px 10px; flex: 1; }
  .nav-links a {
    display: flex; align-items: center; gap: 10px; padding: 10px 12px;
    border-radius: var(--radius); color: var(--text-muted);
    font-family: var(--font-display); font-weight: 600; font-size: 0.9rem;
    letter-spacing: 0.04em; text-transform: uppercase; transition: all 0.15s;
  }
  .nav-links a:hover { color: var(--text); background: var(--surface-2); }
  .nav-links a.active { color: var(--red); background: var(--red-glow); }
  /* Buttons styled to match the anchor nav items (used for actions like
     "Print Custom Label" that open a modal rather than navigate). */
  .nav-links .nav-button {
    width: 100%;
    display: flex; align-items: center; gap: 10px; padding: 10px 12px;
    border: none; background: none; cursor: pointer;
    border-radius: var(--radius); color: var(--text-muted);
    font-family: var(--font-display); font-weight: 600; font-size: 0.9rem;
    letter-spacing: 0.04em; text-transform: uppercase; text-align: left;
    transition: all 0.15s;
  }
  .nav-links .nav-button:hover { color: var(--text); background: var(--surface-2); }

  .sidebar-footer {
    padding: 12px 10px; border-top: 1px solid var(--border);
    display: flex; align-items: center; gap: 8px;
  }
  .user-chip { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
  .user-avatar {
    width: 30px; height: 30px; background: var(--red); border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    font-family: var(--font-display); font-weight: 900; font-size: 0.85rem;
    color: #fff; flex-shrink: 0;
  }
  .user-info { display: flex; flex-direction: column; min-width: 0; }
  .user-name {
    font-family: var(--font-display); font-weight: 700; font-size: 0.82rem; color: var(--text);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .user-role { font-size: 0.68rem; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.08em; }
  .logout-btn {
    background: none; border: none; cursor: pointer;
    color: var(--text-dim); padding: 4px; transition: color 0.15s; flex-shrink: 0;
  }
  .logout-btn:hover { color: var(--red); }

  .main-content { margin-left: 200px; flex: 1; min-height: 100vh; background: var(--black); }

  .mobile-header { display: none; }
  .mobile-nav    { display: none; }

  @media (max-width: 768px) {
    .sidebar { display: none; }
    .main-content { margin-left: 0; padding-bottom: 70px; padding-top: 56px; }

    .mobile-header {
      display: flex; align-items: center; justify-content: space-between;
      position: fixed; top: 0; left: 0; right: 0; height: 56px;
      background: var(--surface); border-bottom: 1px solid var(--border);
      padding: 0 16px; z-index: 100;
    }
    .mobile-logo {
      font-family: Impact, 'Arial Black', sans-serif;
      font-size: 1.3rem; letter-spacing: 0.08em; color: var(--red);
    }
    .mobile-logo span {
      font-size: 0.7rem; font-family: var(--font-display);
      letter-spacing: 0.2em; color: var(--text-muted);
      margin-left: 6px; vertical-align: middle;
    }
    .mobile-user { display: flex; align-items: center; gap: 10px; }
    .user-avatar-sm {
      width: 28px; height: 28px; background: var(--red); border-radius: 50%;
      display: flex; align-items: center; justify-content: center;
      font-family: var(--font-display); font-weight: 900; font-size: 0.8rem; color: #fff;
    }
    .logout-btn-sm { background: none; border: none; cursor: pointer; color: var(--text-muted); padding: 4px; }
    .staff-btn-sm { display: inline-flex; color: var(--text-muted); padding: 4px; margin-right: 2px; }
    .staff-btn-sm.active { color: var(--accent, #c0392b); }

    .mobile-nav {
      display: flex; position: fixed; bottom: 0; left: 0; right: 0; height: 64px;
      background: var(--surface); border-top: 1px solid var(--border);
      z-index: 100; align-items: center; justify-content: space-around;
      padding: 0 8px; padding-bottom: env(safe-area-inset-bottom);
    }
    .mobile-nav-item {
      display: flex; flex-direction: column; align-items: center; gap: 3px;
      padding: 6px 12px; background: none; border: none; cursor: pointer;
      color: var(--text-muted); text-decoration: none;
      font-family: var(--font-display); font-size: 0.68rem; font-weight: 600;
      letter-spacing: 0.05em; text-transform: uppercase; transition: color 0.15s; flex: 1;
    }
    .mobile-nav-item.active { color: var(--red); }
    .mobile-nav-item:hover  { color: var(--text); }

    .mobile-nav-center { flex: 0 0 auto; }
    .mobile-nav-plus {
      width: 48px; height: 48px; background: var(--red); border-radius: 50%;
      display: flex; align-items: center; justify-content: center;
      color: #fff; margin-bottom: 2px; box-shadow: 0 2px 8px rgba(192,57,43,0.4);
    }
    .mobile-nav-center span { font-size: 0.62rem; color: var(--text-muted); }
    .mobile-nav-center.active .mobile-nav-plus { background: var(--red-dark); }
  }
</style>
