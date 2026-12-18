<!--
  /vacuum — big-button control for the shop robot vacuum (V501 on Tuya cloud),
  so staff don't need the Smart Life app. Phone-first.
  Backend: holmgraphics-shop-api routes/vacuum.js. The API picks which Tuya
  codes to send; this page only shows the buttons the robot supports.
-->
<script>
  import { onMount, onDestroy } from 'svelte';
  import { goto } from '$app/navigation';
  import { auth, isStaff } from '$lib/stores/auth.js';
  import { api } from '$lib/api/client.js';

  const POLL_MS = 10000;

  let s = null;          // last status from the API
  let loadError = '';
  let actionError = '';
  let busy = '';         // which button is waiting
  let timer = null;

  const STATE_TEXT = {
    cleaning: 'Cleaning', going_home: 'Going home', charging: 'Charging',
    docked: 'Docked', paused: 'Paused', idle: 'Idle', error: 'Error',
    offline: 'Offline', unknown: 'Unknown',
  };

  async function refresh() {
    try {
      s = await api.vacuumStatus();
      loadError = '';
    } catch (e) {
      loadError = e.message;
    }
  }

  async function act(name, fn) {
    busy = name;
    actionError = '';
    try {
      await fn();
      await refresh();
    } catch (e) {
      actionError = e.message;
    } finally {
      busy = '';
    }
  }

  function startPolling() {
    stopPolling();
    timer = setInterval(refresh, POLL_MS);
  }
  function stopPolling() {
    if (timer) clearInterval(timer);
    timer = null;
  }
  // Don't spend Tuya API calls while the phone is in a pocket.
  function onVisibility() {
    if (document.hidden) stopPolling();
    else { refresh(); startPolling(); }
  }

  onMount(() => {
    if (!$auth || !$isStaff) { goto('/login?next=/vacuum'); return; }
    refresh();
    startPolling();
    document.addEventListener('visibilitychange', onVisibility);
  });
  onDestroy(() => {
    stopPolling();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
  });

  $: online   = !!s && s.online;
  $: caps     = (s && s.capabilities) || { start: false, pause: false, dock: false, suction: [], zones: [] };
  $: zones    = caps.zones || [];
  $: state    = s ? s.state : 'unknown';
  $: moving   = state === 'cleaning' || state === 'going_home';
  $: atBase   = state === 'docked' || state === 'charging';
  $: canStart = online && caps.start && state !== 'cleaning';
  $: canPause = online && caps.pause && moving;
  $: canDock  = online && caps.dock && !atBase && state !== 'going_home';
</script>

<svelte:head><title>Robot Vacuum — Holm Graphics</title></svelte:head>

<div class="wrap">
  <h1>Robot Vacuum</h1>

  <div class="card state-{state}">
    {#if !s && !loadError}
      <div class="big">Loading…</div>
    {:else if s && !s.online}
      <div class="big">Robot offline</div>
      <div class="sub">Check Wi-Fi</div>
    {:else if s}
      <div class="big">{STATE_TEXT[state] || state}</div>
      <div class="row">
        <span class="battery" class:low={s.battery != null && s.battery < 20}>
          🔋 {s.battery != null ? `${s.battery}%` : '—'}
        </span>
        {#if s.suction}<span class="sub">Suction: {(caps.suction.find((x) => x.value === s.suction) || { label: s.suction }).label}</span>{/if}
      </div>
      {#if s.fault}<div class="fault">⚠ {s.fault}</div>{/if}
    {/if}
    {#if loadError}<div class="fault">{loadError}</div>{/if}
  </div>

  {#if actionError}<div class="err">{actionError}</div>{/if}

  <div class="buttons">
    <button class="btn go" disabled={!canStart || !!busy} on:click={() => act('start', api.vacuumStart)}>
      {busy === 'start' ? '…' : 'Clean all'}
    </button>
    <button class="btn" disabled={!canPause || !!busy} on:click={() => act('pause', api.vacuumPause)}>
      {busy === 'pause' ? '…' : 'Pause'}
    </button>
    <button class="btn" disabled={!canDock || !!busy} on:click={() => act('dock', api.vacuumDock)}>
      {busy === 'dock' ? '…' : 'Go home'}
    </button>
  </div>

  {#if zones.length}
    <div class="zones">
      {#each zones as z}
        <button class="btn zone" disabled={!canStart || !!busy} on:click={() => act(`zone:${z.key}`, () => api.vacuumZone(z.key))}>
          {busy === `zone:${z.key}` ? '…' : z.label}
        </button>
      {/each}
    </div>
  {/if}

  {#if caps.suction.length}
    <div class="suction">
      <div class="label">Suction</div>
      <div class="seg">
        {#each caps.suction as lvl}
          <button
            class:on={s && s.suction === lvl.value}
            disabled={!online || !!busy}
            on:click={() => act('suction', () => api.vacuumSuction(lvl.value))}>
            {lvl.label}
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .wrap { max-width: 520px; margin: 0 auto; padding: 16px; }
  h1 { font-family: var(--font-display); font-size: 28px; margin: 0 0 14px; }

  .card {
    background: #1a1a1a; color: #fff; border-radius: var(--radius-lg);
    padding: 22px 20px; border-left: 8px solid #b8bcc2; box-shadow: var(--shadow);
  }
  .card.state-cleaning, .card.state-going_home { border-left-color: var(--green); }
  .card.state-error, .card.state-offline { border-left-color: var(--red); }
  .big { font-family: var(--font-display); font-size: 40px; font-weight: 700; line-height: 1.1; }
  .row { display: flex; gap: 18px; align-items: baseline; margin-top: 8px; flex-wrap: wrap; }
  .battery { font-size: 22px; font-weight: 600; }
  .battery.low { color: #ff6b5b; }
  .sub { color: #b8bcc2; font-size: 16px; }
  .fault { margin-top: 10px; color: #ff6b5b; font-weight: 600; }
  .err {
    margin-top: 12px; padding: 10px 12px; border-radius: var(--radius);
    background: var(--red-glow); color: var(--red-dark); font-weight: 600;
  }

  .buttons { display: grid; gap: 12px; margin-top: 18px; }
  .btn {
    min-height: 72px; font-size: 24px; font-family: var(--font-display); font-weight: 700;
    letter-spacing: .5px; text-transform: uppercase; border-radius: var(--radius-lg);
    border: 2px solid #b8bcc2; background: #e4e6e9; color: #1a1a1a; cursor: pointer;
  }
  .btn.go { background: var(--red); border-color: var(--red-dark); color: #fff; }
  .btn.zone { background: #1a1a1a; border-color: #1a1a1a; color: #fff; }
  .btn:disabled { opacity: .35; cursor: default; }
  .zones { display: grid; gap: 12px; margin-top: 12px; }

  .suction { margin-top: 22px; }
  .label { font-weight: 600; margin-bottom: 8px; color: var(--text-muted); }
  .seg { display: flex; border: 2px solid #1a1a1a; border-radius: var(--radius-lg); overflow: hidden; }
  .seg button {
    flex: 1; min-height: 56px; font-size: 18px; font-weight: 600; border: 0;
    border-right: 1px solid #b8bcc2; background: #fff; color: #1a1a1a; cursor: pointer;
  }
  .seg button:last-child { border-right: 0; }
  .seg button.on { background: #1a1a1a; color: #fff; }
  .seg button:disabled { opacity: .5; cursor: default; }
</style>
