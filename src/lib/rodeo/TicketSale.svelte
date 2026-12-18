<!--
  src/lib/rodeo/TicketSale.svelte

  Sell Holmdale Pro Rodeo 2027 tickets at the counter.

  Money: Holm Graphics' own WiFi reader, or cash/cheque. The shop API books it
  to "Due to Holmdale Rodeo" in QuickBooks (no HST on Holm Graphics' side) and
  makes the real ticket order on the rodeo server, so the QR scans at the gate.

  Printing: a gift prints the PVC card on the Seaory S25; anything else prints
  on the Epson receipt printer. Both can be reprinted from the done screen.
-->
<script>
  import { onMount, onDestroy } from 'svelte';
  import { api } from '$lib/api/client.js';
  import { collectOnReader, cancelOnReader, savedSmartReaderId } from '$lib/pos/smartReader.js';
  import { awaitSettlement } from '$lib/pos/terminal.js';
  import { getPrinterConfig, printRawBytes, openCashDrawer } from '$lib/pos/printer.js';
  import { buildAdmissionReceipt, printGiftCard } from './admission.js';

  const DAY_LABEL = { fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };

  let catalog = null;
  let loadError = '';
  let picks = {};            // day pick per day-ticket type
  let units = [];            // [{ key, code, day, seats: [{ kind, name, is19 }] }]
  let buyer = { name: '', postal: '', email: '', phone: '' };
  let gift = false;
  let copies = 1;
  let method = 'card';       // card | cash | cheque
  let chequeNo = '';

  let stage = 'entry';       // entry | paying | done
  let stageLabel = '';
  let error = '';
  let busy = false;
  let pending = null;        // { paymentId, paymentIntentId } while at the reader
  let offlineKey = null;     // kept until a cash sale is recorded, so a retry can't double it
  let done = null;           // { order, payment, method, offlineId, paymentId }
  let printMsg = '';

  const money = (c) => `$${((c || 0) / 100).toFixed(2)}`;
  const newKey = () => crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  $: types = catalog?.types || [];
  $: byCode = Object.fromEntries(types.map((t) => [t.code, t]));
  const priceOf = (t, day) => (t?.validFor === 'day' ? t.dayPrices?.[day] : t?.priceCents);
  $: totalCents = units.reduce((n, u) => n + (priceOf(byCode[u.code], u.day) || 0), 0);
  // Postal code on every sale, cash or card: Canadian A1A 1A1 or a US ZIP (same as the website).
  $: postalOk = /^[A-Z]\d[A-Z]\d[A-Z]\d$|^\d{5}(-?\d{4})?$/.test(buyer.postal.toUpperCase().replace(/\s+/g, ''));
  $: ready = units.length > 0 && buyer.name.trim() && postalOk && totalCents > 0 && (method !== 'cheque' || chequeNo.trim());

  onMount(load);
  onDestroy(() => { if (pending) cancelOnReader(); });

  async function load() {
    loadError = '';
    try {
      catalog = await api.rodeoCatalog();
      for (const t of catalog.types) {
        if (t.validFor === 'day') picks[t.code] = Object.keys(t.dayPrices || {}).find((d) => Number.isInteger(t.dayPrices[d])) || 'sat';
      }
    } catch (e) { loadError = e.message; }
  }

  function add(t) {
    const day = t.validFor === 'day' ? picks[t.code] : null;
    const seats = [
      ...Array(t.adults).fill(0).map(() => ({ kind: 'adult', name: '', is19: false })),
      ...Array(t.children).fill(0).map(() => ({ kind: 'child', name: '', is19: false })),
    ];
    units = [...units, { key: newKey(), code: t.code, day, seats }];
  }
  function remove(key) { units = units.filter((u) => u.key !== key); }

  function cart() {
    return {
      items: units.map((u) => ({
        code: u.code, day: u.day,
        attendees: u.seats.map((s) => ({ name: s.name.trim(), is19: s.kind === 'adult' && s.is19 })),
      })),
      buyer: { name: buyer.name.trim(), postal_code: buyer.postal.trim(), email: buyer.email.trim(), phone: buyer.phone.trim() },
    };
  }

  // ─── Pay ───────────────────────────────────────────────────────────────────
  async function pay() {
    if (!ready || busy) return;
    error = ''; printMsg = '';
    busy = true;
    try {
      if (method === 'card') await payCard();
      else await payCash();
    } catch (e) {
      error = e.message || String(e);
      if (stage === 'paying') stage = 'entry';
    } finally {
      busy = false; stageLabel = '';
    }
  }

  async function payCard() {
    if (!savedSmartReaderId()) throw new Error('No card reader is chosen on this computer. Pick one in Counter POS first.');
    stage = 'paying';
    stageLabel = 'Showing the rodeo order on the reader...';
    await showRodeoCart();
    stageLabel = 'Starting the sale...';
    const intent = await api.rodeoCard(cart(), totalCents);
    pending = { paymentId: intent.id, paymentIntentId: intent.paymentIntentId };
    await collectOnReader({
      paymentId: intent.id,
      onStage: (s) => { stageLabel = { sending: 'Sending it to the reader...', waiting: 'Ask the customer to tap, insert or swipe', done: 'Approved' }[s] || s; },
    });
    pending = null;
    stageLabel = 'Approved - making the tickets';
    const settled = await awaitSettlement(intent.id, { timeoutMs: 8000 });
    const order = await issueWithRetry({ paymentId: intent.id });
    finish({ order, method: 'card', payment: settled, paymentId: intent.id });
  }

  async function payCash() {
    stage = 'paying';
    stageLabel = 'Recording the payment...';
    offlineKey = offlineKey || newKey();
    const out = await api.rodeoCash({
      clientKey: offlineKey, method, cart: cart(), amountCents: totalCents,
      reference: method === 'cheque' ? chequeNo.trim() : null,
    });
    offlineKey = null;
    if (!out.order) {
      // The money is recorded; only the tickets are missing. Offer a retry.
      done = { order: null, method, payment: out.payment, offlineId: out.payment.id };
      stage = 'done';
      error = `Payment recorded, but the tickets were not made: ${out.orderError}. Press Make tickets to try again.`;
      return;
    }
    finish({ order: out.order, method, payment: out.payment, offlineId: out.payment.id });
  }

  // Stripe allows no picture per sale (the splash screen is the idle screen,
  // shared with Holm Graphics sales), so the rodeo "flash" is the reader's cart
  // screen: a HOLMDALE PRO RODEO header line, then each ticket, for a few
  // seconds before the payment screen. A failure here never stops the sale.
  const CART_MS = 3000;
  async function showRodeoCart() {
    const lines = [{ description: '*** HOLMDALE PRO RODEO 2027 ***', amount: 0, quantity: 1 }];
    const counts = new Map();
    for (const u of units) {
      const t = byCode[u.code];
      const label = `Rodeo - ${t?.label || u.code}${u.day ? ` (${DAY_LABEL[u.day]})` : ''}`;
      const c = counts.get(label) || { price: priceOf(t, u.day) || 0, n: 0 };
      c.n += 1; counts.set(label, c);
    }
    for (const [description, c] of counts) lines.push({ description, amount: c.price * c.n, quantity: c.n });
    try {
      await api.terminalReaderDisplay(savedSmartReaderId(), lines.slice(0, 10), totalCents);
      await new Promise((r) => setTimeout(r, CART_MS));
    } catch { /* go straight to payment */ }
  }

  // The webhook may be making the same order; the server returns whichever got there.
  async function issueWithRetry(body, tries = 4) {
    let last;
    for (let i = 0; i < tries; i++) {
      try { return await api.rodeoIssue(body); }
      catch (e) { last = e; await new Promise((r) => setTimeout(r, 1500)); }
    }
    throw new Error(`The card was charged, but the tickets were not made yet: ${last?.message}. Press Make tickets to try again.`);
  }

  async function cancelCard() {
    const p = pending;
    pending = null;
    await cancelOnReader();
    if (p?.paymentIntentId) { try { await api.terminalCancelPaymentIntent(p.paymentIntentId); } catch { /* may have gone through */ } }
    stage = 'entry'; busy = false; stageLabel = '';
  }

  async function retryIssue() {
    error = ''; busy = true;
    try {
      const order = await api.rodeoIssue(done.offlineId ? { offlinePaymentId: done.offlineId } : { paymentId: done.paymentId });
      finish({ ...done, order });
    } catch (e) { error = e.message; }
    finally { busy = false; }
  }

  function finish(d) {
    done = d;
    stage = 'done';
    error = '';
    if (gift) printCard(); else printReceipt(d.method !== 'card');
  }

  // ─── Print ─────────────────────────────────────────────────────────────────
  async function printReceipt(kick = false) {
    printMsg = 'Printing...';
    try {
      const cfg = getPrinterConfig();
      const p = done.payment || {};
      await printRawBytes(buildAdmissionReceipt(done.order, {
        width: cfg.width, method: done.method, kickDrawer: kick,
        card: { brand: p.card_brand, last4: p.card_last4 },
      }));
      printMsg = 'Tickets printed on the receipt printer.';
    } catch (e) { printMsg = `Paid, but the tickets did not print: ${e.message}`; }
  }

  async function printCard() {
    printMsg = 'Sending to the card printer...';
    try {
      await printGiftCard(done.order, Math.max(1, Math.min(10, copies | 0)));
      printMsg = `Gift card${copies > 1 ? 's' : ''} sent to the card printer.`;
      // The cash drawer is on the receipt printer; open it for a cash gift sale.
      if (done.method !== 'card') {
        try { await openCashDrawer(); } catch { /* */ }
      }
    } catch (e) { printMsg = `Paid, but the card did not print: ${e.message}`; }
  }

  function newSale() {
    units = []; buyer = { name: '', postal: '', email: '', phone: '' }; gift = false; copies = 1;
    method = 'card'; chequeNo = ''; done = null; error = ''; printMsg = ''; stage = 'entry';
  }
</script>

<section class="card">
  <h2>Sell tickets <span class="pill">2027</span></h2>
  <p class="hint">
    Money goes to Holm Graphics and is booked to <strong>Due to Holmdale Rodeo</strong> in QuickBooks.
    The tickets are real rodeo tickets: the QR scans at the gate like a web order.
  </p>

  {#if loadError}
    <div class="band warn">Could not load the rodeo tickets: {loadError} <button class="btn btn-secondary" on:click={load}>Try again</button></div>
  {:else if !catalog}
    <p>Loading tickets...</p>
  {:else if stage === 'done'}
    <!-- ─── Done ──────────────────────────────────────────────── -->
    {#if done?.order}
      <div class="band ok">
        <strong>Sold - {done.order.confirmationCode}</strong> · {money(done.order.totalCents)} · {done.order.tickets.length} ticket{done.order.tickets.length === 1 ? '' : 's'}
        {#if done.order.buyerEmail}· emailed to {done.order.buyerEmail}{/if}
      </div>
      <ul class="names">
        {#each done.order.tickets as t}
          <li>{t.name}{t.is19 ? ' (19+)' : ''} — {t.label}{t.day ? `, ${t.dayLabel}` : ''}</li>
        {/each}
      </ul>
      {#if printMsg}<p class="statline">{printMsg}</p>{/if}
      <div class="row">
        <button class="btn btn-secondary" on:click={() => printReceipt(false)}>Print on receipt printer</button>
        <label class="fld"><span>Cards</span><input type="number" min="1" max="10" bind:value={copies} /></label>
        <button class="btn btn-secondary" on:click={printCard}>Print gift card</button>
        <button class="btn btn-primary" on:click={newSale}>New sale</button>
      </div>
    {:else}
      <div class="row">
        <button class="btn btn-primary" disabled={busy} on:click={retryIssue}>Make tickets</button>
      </div>
    {/if}
  {:else}
    <!-- ─── Pick tickets ──────────────────────────────────────── -->
    <div class="types">
      {#each types as t}
        <div class="type">
          <div class="tname">{t.label}</div>
          {#if t.validFor === 'day'}
            <select bind:value={picks[t.code]} disabled={stage !== 'entry'}>
              {#each Object.keys(DAY_LABEL) as d}
                {#if Number.isInteger(t.dayPrices?.[d])}<option value={d}>{DAY_LABEL[d]} {money(t.dayPrices[d])}</option>{/if}
              {/each}
            </select>
          {:else}
            <div class="price">{money(t.priceCents)}</div>
          {/if}
          <button class="btn btn-secondary" disabled={stage !== 'entry'} on:click={() => add(t)}>Add</button>
        </div>
      {/each}
    </div>

    {#if units.length}
      <div class="cart">
        {#each units as u (u.key)}
          <div class="unit">
            <div class="uhead">
              <strong>{byCode[u.code]?.label}{u.day ? ` - ${DAY_LABEL[u.day]}` : ''}</strong>
              <span>{money(priceOf(byCode[u.code], u.day))}</span>
              <button class="link" disabled={stage !== 'entry'} on:click={() => remove(u.key)}>Remove</button>
            </div>
            {#each u.seats as s}
              <div class="seat">
                <input type="text" placeholder={s.kind === 'adult' ? 'Adult name (optional)' : 'Youth name (optional)'} bind:value={s.name} disabled={stage !== 'entry'} />
                {#if s.kind === 'adult'}
                  <label class="chk"><input type="checkbox" bind:checked={s.is19} disabled={stage !== 'entry'} /> 19+</label>
                {:else}
                  <span class="dim">youth</span>
                {/if}
              </div>
            {/each}
          </div>
        {/each}
      </div>

      <div class="row">
        <label class="fld grow"><span>Buyer name *</span><input type="text" bind:value={buyer.name} disabled={stage !== 'entry'} /></label>
        <label class="fld"><span>Postal code *</span><input type="text" class="postal" class:bad={buyer.postal.trim() && !postalOk} placeholder="N0G 2V0" maxlength="10" bind:value={buyer.postal} disabled={stage !== 'entry'} /></label>
        <label class="fld grow"><span>Email (sends the tickets)</span><input type="email" bind:value={buyer.email} disabled={stage !== 'entry'} /></label>
        <label class="fld"><span>Phone</span><input type="tel" bind:value={buyer.phone} disabled={stage !== 'entry'} /></label>
      </div>

      <div class="row">
        <div class="seg">
          <button class:on={!gift} disabled={stage !== 'entry'} on:click={() => (gift = false)}>Receipt printer</button>
          <button class:on={gift} disabled={stage !== 'entry'} on:click={() => (gift = true)}>Gift card (PVC)</button>
        </div>
        {#if gift}
          <label class="fld"><span>Cards</span><input type="number" min="1" max="10" bind:value={copies} disabled={stage !== 'entry'} /></label>
          <span class="dim">Load blank cards in the S25.</span>
        {/if}
      </div>

      <div class="row">
        <div class="seg">
          <button class:on={method === 'card'} disabled={stage !== 'entry'} on:click={() => (method = 'card')}>Card</button>
          <button class:on={method === 'cash'} disabled={stage !== 'entry'} on:click={() => (method = 'cash')}>Cash</button>
          <button class:on={method === 'cheque'} disabled={stage !== 'entry'} on:click={() => (method = 'cheque')}>Cheque</button>
        </div>
        {#if method === 'cheque'}
          <label class="fld"><span>Cheque #</span><input type="text" bind:value={chequeNo} disabled={stage !== 'entry'} /></label>
        {/if}
        <div class="total">Total {money(totalCents)} <span class="dim">HST included</span></div>
      </div>

      <div class="row">
        {#if stage === 'paying'}
          <span class="statline"><strong>{stageLabel}</strong></span>
          {#if pending}<button class="btn btn-secondary" on:click={cancelCard}>Cancel</button>{/if}
        {:else}
          <button class="btn btn-primary big" disabled={!ready || busy} on:click={pay}>
            {method === 'card' ? `Charge ${money(totalCents)} on the reader` : `Take ${money(totalCents)} ${method}`}
          </button>
        {/if}
      </div>
    {/if}
  {/if}

  {#if error}<div class="band warn">{error}</div>{/if}
</section>

<style>
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 18px; box-shadow: var(--shadow); }
  .card h2 { font-family: var(--font-display); font-size: 1.05rem; text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 10px; display: flex; align-items: center; gap: 10px; }
  .hint { font-size: 0.85rem; color: var(--text-dim); margin: 0 0 12px; }
  .pill { font-size: 0.7rem; letter-spacing: 0.08em; padding: 2px 8px; border-radius: 999px; background: var(--green); color: #fff; }
  .types { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; margin-bottom: 14px; }
  .type { border: 1px solid var(--border); border-radius: var(--radius); padding: 10px; display: flex; flex-direction: column; gap: 8px; }
  .tname { font-weight: 700; }
  .price { color: var(--text-dim); }
  .cart { display: flex; flex-direction: column; gap: 10px; margin-bottom: 14px; }
  .unit { border-left: 4px solid var(--green); padding: 6px 10px; background: color-mix(in srgb, var(--green) 6%, transparent); border-radius: var(--radius); }
  .uhead { display: flex; gap: 12px; align-items: center; margin-bottom: 6px; }
  .uhead span { color: var(--text-dim); }
  .seat { display: flex; gap: 10px; align-items: center; margin: 4px 0; }
  .seat input[type='text'] { flex: 1; max-width: 360px; }
  .chk { display: flex; align-items: center; gap: 4px; }
  .dim { color: var(--text-dim); font-size: 0.85rem; }
  .link { background: none; border: 0; color: var(--red); cursor: pointer; margin-left: auto; }
  .row { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; margin-bottom: 12px; }
  .fld { display: flex; flex-direction: column; gap: 4px; }
  .fld.grow { flex: 1; min-width: 200px; }
  .fld > span { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-dim); }
  .fld input[type='number'] { width: 70px; }
  .postal { width: 110px; text-transform: uppercase; }
  .postal.bad { outline: 2px solid var(--red); }
  .seg { display: inline-flex; border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
  .seg button { padding: 10px 16px; background: transparent; border: 0; cursor: pointer; font-weight: 600; }
  .seg button.on { background: var(--green); color: #fff; }
  .total { margin-left: auto; font-size: 1.3rem; font-weight: 700; }
  .big { padding: 14px 28px; font-size: 1.1rem; }
  .statline { margin: 0; }
  .band { padding: 10px 14px; border-radius: var(--radius); margin: 8px 0; }
  .band.ok { background: color-mix(in srgb, var(--green) 15%, transparent); }
  .band.warn { background: color-mix(in srgb, var(--red) 12%, transparent); }
  .names { margin: 6px 0 12px; padding-left: 20px; }
</style>
