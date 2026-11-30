<!-- src/routes/gift-cards/+page.svelte -->
<!--
  Gift & loyalty cards (printed on the S25, read by the USB RFID reader).

  The RFID reader acts like a keyboard: a tap types the chip ID and presses
  Enter. So the page keeps the scan box focused, and anything that lands in
  it is looked up — a chip ID or the 8-character code printed on the card.

  Counter flow:
    Sell a gift card  : tap it here, "Sell / add value", take the money in the
                        Take Payment window (card, cash or cheque). QuickBooks
                        books it to Gift Card Liability, no HST.
    Donated card      : tick Donated instead - QuickBooks books it as a
                        donation expense.
    Spend a gift card : on the JOB, Take Payment → Gift card. QuickBooks takes
                        it off the job's invoice and out of the liability.
    Loyalty points    : added and redeemed here; never go to QuickBooks.

  Backend: routes/gift-cards.js, routes/terminal.js. Amounts go to the API as
  integers — cents for gift cards, points for loyalty cards.
-->
<script>
  import { onMount, tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { api } from '$lib/api/client.js';
  import { isStaff, isAdmin } from '$lib/stores/auth.js';
  import TakePaymentModal from '$lib/components/TakePaymentModal.svelte';

  // ─── Scan / lookup ─────────────────────────────────────────────────────────
  let scanEl;
  let scan = '';
  let busy = false;
  let error = '';
  let notice = '';

  let card = null;           // the card on screen
  let history = [];
  let unknownChip = null;    // chip ID that isn't linked to a card yet

  // ─── Forms ────────────────────────────────────────────────────────────────
  let redeemAmt = '', redeemJob = '', redeemNote = '';
  let addAmt = '', addHolder = '', addJob = '', addNote = '', addDonated = false;

  // Selling a gift card goes through the Take Payment window.
  let sale = null;            // { card, amountCents, holderName } while it's open
  let linking = false, linkEl, linkInput = '';
  let voidOpen = false, voidNote = '';
  let adjustAmt = '', adjustNote = '';

  // New card on the spot (for an unlinked chip, or no chip at all)
  let newOpen = false;
  let newKind = 'gift', newAmt = '', newHolder = '', newNote = '', newRfid = '', newDonated = false;
  // Link an unknown chip to a card that was printed from a batch
  let linkCode = '';

  // Print run
  let batchKind = 'gift', batchCount = 50, batchName = '';
  let batchMade = [];

  // Card list
  let list = [];
  let listSearch = '';
  let listStatus = '';
  let listLoading = false;

  onMount(() => {
    if (!$isStaff) { goto('/dashboard'); return; }
    loadList();
    focusScan();
  });

  async function focusScan() { await tick(); scanEl?.focus(); }

  // ─── Units ────────────────────────────────────────────────────────────────
  const money = (cents) =>
    (cents / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' });
  function fmt(kind, n) {
    return kind === 'loyalty' ? `${n.toLocaleString('en-CA')} pts` : money(n);
  }
  // Typed amount → integer the API wants, or null if it doesn't parse.
  function toUnits(kind, s) {
    const t = String(s ?? '').replace(/[$,\s]/g, '');
    if (!t) return null;
    if (kind === 'loyalty') return /^-?\d+$/.test(t) ? Number(t) : null;
    if (!/^-?\d+(\.\d{1,2})?$/.test(t)) return null;
    return Math.round(Number(t) * 100);
  }
  const unitWord = (kind) => (kind === 'loyalty' ? 'points' : '$');
  const jobId = (s) => (String(s || '').replace(/\D/g, '') || null);

  const TYPE_LABEL = { issue: 'Issued', load: 'Added', redeem: 'Redeemed', adjust: 'Adjusted', void: 'Voided' };

  // ─── Actions ──────────────────────────────────────────────────────────────
  function clearForms() {
    redeemAmt = redeemJob = redeemNote = '';
    addAmt = addHolder = addJob = addNote = ''; addDonated = false;
    linking = false; linkInput = '';
    voidOpen = false; voidNote = '';
    adjustAmt = adjustNote = '';
    linkCode = '';
  }

  function show(out, msg = '') {
    card = out.card;
    history = out.transactions || [];
    unknownChip = null;
    newOpen = false;
    notice = msg;
    error = '';
    clearForms();
    loadList();
  }

  async function lookup(q = scan) {
    q = String(q || '').trim();
    scan = '';
    if (!q) return;
    busy = true; error = ''; notice = '';
    try {
      show(await api.giftCardLookup(q));
    } catch (e) {
      card = null; history = []; clearForms();
      if (e.data?.reason === 'unknown_chip') {
        unknownChip = e.data.rfid;
        newRfid = e.data.rfid;
        newOpen = false;
      } else {
        unknownChip = null;
        error = e.message;
      }
    } finally {
      busy = false;
      focusScan();
    }
  }

  async function run(fn, msg) {
    busy = true; error = ''; notice = '';
    try {
      const out = await fn();
      show(out, typeof msg === 'function' ? msg(out) : msg);
    } catch (e) {
      error = e.message;
    } finally {
      busy = false;
      if (!linking) focusScan();
    }
  }

  function redeem() {
    const n = toUnits(card.kind, redeemAmt);
    if (!n || n <= 0) { error = `Enter the amount to take off (${unitWord(card.kind)}).`; return; }
    if (n > card.balance) {
      error = `Only ${fmt(card.kind, card.balance)} on the card. Redeem that, and ring up the rest on the till.`;
      return;
    }
    run(() => api.giftCardRedeem(card.id, { amount: n, project_id: jobId(redeemJob), note: redeemNote }),
      (out) => `Took ${fmt(out.card.kind, n)} off. ${fmt(out.card.kind, out.card.balance)} left on the card.`);
  }

  function useWholeBalance() {
    redeemAmt = card.kind === 'loyalty' ? String(card.balance) : (card.balance / 100).toFixed(2);
  }

  function addValue() {
    const first = card.status === 'blank';
    const n = toUnits(card.kind, addAmt);
    const zeroOk = first && card.kind === 'loyalty';
    if (n === null || n < 0 || (n === 0 && !zeroOk)) {
      error = `Enter the amount to put on the card (${unitWord(card.kind)}).`; return;
    }
    // A gift card that's being paid for: take the money first. The card is
    // loaded by the payment itself, so QuickBooks and the balance can't differ.
    if (card.kind === 'gift' && !addDonated) {
      error = '';
      sale = { card, amountCents: n, holderName: addHolder.trim() || null };
      return;
    }
    run(() => api.giftCardIssue(card.id, {
      amount: n, holder_name: addHolder, project_id: jobId(addJob), note: addNote,
      donated: card.kind === 'gift',
    }), (out) => `${first ? 'Issued' : 'Added'} ${fmt(out.card.kind, n)}`
      + (card.kind === 'gift' ? ' as a donation' : '')
      + `. Card now has ${fmt(out.card.kind, out.card.balance)}.`);
  }

  // The Take Payment window closed. A card payment loads the card a few
  // seconds later (when Stripe confirms), so look again after a moment.
  async function saleClosed() {
    const id = sale?.card?.id;
    sale = null;
    if (!id) return;
    try { show(await api.giftCard(id)); } catch { /* shows on next lookup */ }
    setTimeout(async () => {
      if (card?.id !== id) return;
      try { show(await api.giftCard(id), notice); } catch { /* ignore */ }
    }, 4000);
    focusScan();
  }

  async function retryQbo(t) {
    run(() => api.giftCardResync(card.id, t.id), 'Sent to QuickBooks again.');
  }

  function howPaid(t) {
    if (t.type === 'redeem') return t.project_id ? 'On job' : '';
    return { cash: 'Cash', cheque: 'Cheque', card: 'Card', donated: 'Donated' }[t.paid_by] || '';
  }
  // QuickBooks state of a history line: the payment's, or the donation's own.
  function qboState(t) {
    if (card.kind !== 'gift') return '';
    if (t.qbo_synced_at || t.payment_qbo_synced_at) return 'In QuickBooks';
    if (t.qbo_error || t.payment_qbo_error) return 'Not in QuickBooks';
    if (t.paid_by || t.type === 'redeem') return 'Waiting';
    return '';
  }

  async function startLink() {
    linking = true; linkInput = '';
    await tick(); linkEl?.focus();
  }
  function finishLink() {
    const rfid = linkInput.trim();
    if (!rfid) return;
    linking = false;
    run(() => api.giftCardLink(card.id, rfid), 'Chip linked. Tapping this card now brings it up.');
  }

  function voidCard() {
    run(() => api.giftCardVoid(card.id, voidNote), 'Card voided.');
  }

  function adjust() {
    const n = toUnits(card.kind, adjustAmt);
    if (!n) { error = 'Enter a plus or minus amount.'; return; }
    if (!adjustNote.trim()) { error = 'Say why in the note.'; return; }
    run(() => api.giftCardAdjust(card.id, { amount: n, note: adjustNote }), 'Balance adjusted.');
  }

  function openNewCard(withChip) {
    card = null; history = []; error = ''; notice = '';
    newOpen = true;
    newRfid = withChip ? unknownChip : '';
    newKind = 'gift'; newAmt = ''; newHolder = ''; newNote = ''; newDonated = false;
  }

  async function createCard() {
    const n = toUnits(newKind, newAmt);
    const zeroOk = newKind === 'loyalty';
    if (n === null || n < 0 || (n === 0 && !zeroOk)) {
      error = `Enter the starting amount (${unitWord(newKind)}).`; return;
    }
    const sell = newKind === 'gift' && !newDonated;
    const holder = newHolder.trim();
    await run(() => api.giftCardCreate({
      kind: newKind, amount: n, rfid: newRfid || undefined, holder_name: newHolder, note: newNote,
      donated: newKind === 'gift' && newDonated,
    }), (out) => sell
      ? `New card ${out.card.code_display} made. Take the payment to load it.`
      : `New card ${out.card.code_display} issued with ${fmt(out.card.kind, n)}`
        + (newKind === 'gift' ? ' as a donation' : '') + '.'
        + (out.card.rfid_uid ? '' : ' Write or print this code on the card.'));
    // Paid gift card: the card exists (blank) - now take the money for it.
    if (sell && card && card.status === 'blank') {
      sale = { card, amountCents: n, holderName: holder || null };
    }
  }

  // Unknown chip → the printed code on the same card → link them.
  async function linkUnknownToCode() {
    const chip = unknownChip;
    const code = linkCode.trim();
    if (!code) return;
    busy = true; error = '';
    try {
      const found = await api.giftCardLookup(code);
      if (found.card.rfid_uid && found.card.rfid_uid !== chip) {
        error = `Card ${found.card.code_display} already has a different chip. Void it and issue a new card if the old one was lost.`;
        return;
      }
      show(await api.giftCardLink(found.card.id, chip), `Chip linked to card ${found.card.code_display}.`);
    } catch (e) {
      error = e.message;
    } finally {
      busy = false;
      focusScan();
    }
  }

  // ─── Print run ────────────────────────────────────────────────────────────
  async function makeBatch() {
    const count = Number(batchCount);
    if (!Number.isInteger(count) || count < 1 || count > 500) { error = 'Make 1 to 500 cards at a time.'; return; }
    busy = true; error = ''; notice = '';
    try {
      const out = await api.giftCardBatch({ kind: batchKind, count, batch: batchName });
      batchMade = out.cards;
      downloadCsv(batchMade);
      notice = `Made ${batchMade.length} ${batchKind} card codes. The CSV has downloaded for the S25 print run.`;
      loadList();
    } catch (e) {
      error = e.message;
    } finally {
      busy = false;
      focusScan();
    }
  }

  function downloadCsv(cards) {
    if (!cards.length) return;
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [['code', 'kind', 'batch', 'card_id']]
      .concat(cards.map((c) => [c.code_display, c.kind, c.batch, c.id]));
    const csv = rows.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
    const blob = new Blob([csv], { type: 'text/csv' });
    const a = document.createElement('a');
    const name = (cards[0].batch || 'cards').replace(/[^\w-]+/g, '_');
    a.href = URL.createObjectURL(blob);
    a.download = `gift-cards-${name}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ─── List ─────────────────────────────────────────────────────────────────
  async function loadList() {
    listLoading = true;
    try {
      const params = { limit: 100 };
      if (listSearch.trim()) params.search = listSearch.trim();
      if (listStatus) params.status = listStatus;
      list = (await api.giftCards(params)).cards;
    } catch (e) {
      error = e.message;
    } finally {
      listLoading = false;
    }
  }

  async function openCard(id) {
    busy = true; error = ''; notice = '';
    try { show(await api.giftCard(id)); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    catch (e) { error = e.message; }
    finally { busy = false; focusScan(); }
  }

  const when = (d) => new Date(d).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' });
</script>

<svelte:head><title>Gift & Loyalty Cards — Holm Graphics</title></svelte:head>

<div class="page">
  <h1>Gift &amp; Loyalty Cards</h1>

  <section class="card scan">
    <form on:submit|preventDefault={() => lookup()}>
      <label class="fld grow">
        <span>Tap a card on the reader, or type the code printed on it</span>
        <input bind:this={scanEl} bind:value={scan} class="scan-input"
               placeholder="Tap card or type 7K3M-9QXP" autocomplete="off" disabled={busy || linking} />
      </label>
      <button class="btn" type="submit" disabled={busy || linking || !scan.trim()}>Look up</button>
      <button class="btn btn-ghost" type="button" on:click={() => openNewCard(false)} disabled={busy}>
        New card (no chip)
      </button>
    </form>
    {#if error}<div class="band error">{error}</div>{/if}
    {#if notice}<div class="band ok">{notice}</div>{/if}
  </section>

  {#if unknownChip}
    <section class="card">
      <h2>Chip not linked yet</h2>
      <p class="muted">Chip ID <code>{unknownChip}</code> isn't on any card.</p>
      <form class="row" on:submit|preventDefault={linkUnknownToCode}>
        <label class="fld grow">
          <span>Printed card? Type the code on its face to link this chip</span>
          <input bind:value={linkCode} placeholder="7K3M-9QXP" autocomplete="off" />
        </label>
        <button class="btn" type="submit" disabled={busy || !linkCode.trim()}>Link chip</button>
      </form>
      <button class="btn btn-ghost" on:click={() => openNewCard(true)} disabled={busy}>
        Or make a new card for this chip
      </button>
    </section>
  {/if}

  {#if newOpen}
    <section class="card">
      <h2>New card</h2>
      {#if newRfid}<p class="muted">Chip <code>{newRfid}</code> will be linked. A code is made automatically.</p>
      {:else}<p class="muted">A code is made automatically. Write or print it on the card.</p>{/if}
      <form on:submit|preventDefault={createCard}>
        <div class="row">
          <label class="fld">
            <span>Type</span>
            <select bind:value={newKind}>
              <option value="gift">Gift card ($)</option>
              <option value="loyalty">Loyalty (points)</option>
            </select>
          </label>
          <label class="fld">
            <span>{newKind === 'loyalty' ? 'Starting points' : 'Amount $'}</span>
            <input bind:value={newAmt} inputmode="decimal" placeholder={newKind === 'loyalty' ? '0' : '50.00'} />
          </label>
          <label class="fld grow">
            <span>Name on card (optional)</span>
            <input bind:value={newHolder} />
          </label>
        </div>
        <div class="row">
          <label class="fld grow">
            <span>Note (optional)</span>
            <input bind:value={newNote} />
          </label>
          {#if newKind === 'gift'}
            <label class="check">
              <input type="checkbox" bind:checked={newDonated} />
              Donated / free (no money taken)
            </label>
          {/if}
          <button class="btn" type="submit" disabled={busy}>
            {newKind === 'gift' && !newDonated ? 'Make card + take payment' : 'Issue card'}
          </button>
          <button class="btn btn-ghost" type="button" on:click={() => { newOpen = false; focusScan(); }}>Cancel</button>
        </div>
      </form>
    </section>
  {/if}

  {#if card}
    <section class="card">
      <div class="head">
        <div>
          <div class="code">{card.code_display}</div>
          <div class="muted">
            {card.kind === 'loyalty' ? 'Loyalty card' : 'Gift card'}
            {#if card.holder_name} · {card.holder_name}{/if}
            {#if card.client_name} · {card.client_name}{/if}
            {#if card.batch} · batch {card.batch}{/if}
          </div>
          <div class="muted">
            {#if card.rfid_uid}Chip {card.rfid_uid}{:else}<b>No chip linked</b>{/if}
          </div>
        </div>
        <div class="bal">
          <span class="pill {card.status}">{card.status === 'blank' ? 'not issued' : card.status}</span>
          <div class="amount">{fmt(card.kind, card.balance)}</div>
        </div>
      </div>

      {#if card.status === 'active' && card.kind === 'gift'}
        <div class="action">
          <h3>Spend it</h3>
          <p class="muted">
            Open the job and press <b>Take Payment</b> → <b>Gift card</b>, then tap this card.
            That takes it off the job's invoice in QuickBooks too.
          </p>
        </div>
      {:else if card.status === 'active'}
        <form class="action" on:submit|preventDefault={redeem}>
          <h3>Redeem</h3>
          <div class="row">
            <label class="fld">
              <span>{card.kind === 'loyalty' ? 'Points' : 'Amount $'}</span>
              <input bind:value={redeemAmt} inputmode="decimal" />
            </label>
            <button class="btn btn-ghost btn-sm" type="button" on:click={useWholeBalance}>Use all</button>
            <label class="fld"><span>Job # (optional)</span><input bind:value={redeemJob} inputmode="numeric" /></label>
            <label class="fld grow"><span>Note (optional)</span><input bind:value={redeemNote} /></label>
            <button class="btn" type="submit" disabled={busy}>Redeem</button>
          </div>
        </form>
      {/if}

      {#if card.status !== 'void'}
        <form class="action" on:submit|preventDefault={addValue}>
          <h3>
            {#if card.kind === 'loyalty'}{card.status === 'blank' ? 'Issue this card' : 'Add points'}
            {:else}{card.status === 'blank' ? 'Sell this card' : 'Sell / add value'}{/if}
          </h3>
          <div class="row">
            <label class="fld">
              <span>{card.kind === 'loyalty' ? 'Points' : 'Amount $'}</span>
              <input bind:value={addAmt} inputmode="decimal" />
            </label>
            {#if card.status === 'blank' || !card.holder_name}
              <label class="fld"><span>Name on card</span><input bind:value={addHolder} /></label>
            {/if}
            {#if card.kind === 'loyalty' || addDonated}
              <label class="fld"><span>Job # (optional)</span><input bind:value={addJob} inputmode="numeric" /></label>
              <label class="fld grow"><span>Note</span><input bind:value={addNote}
                placeholder={addDonated ? 'e.g. Rodeo raffle prize' : ''} /></label>
            {/if}
            {#if card.kind === 'gift'}
              <label class="check">
                <input type="checkbox" bind:checked={addDonated} />
                Donated / free (no money taken)
              </label>
            {/if}
            <button class="btn" type="submit" disabled={busy}>
              {#if card.kind === 'gift' && !addDonated}Take payment…
              {:else if card.kind === 'gift'}Issue as donated
              {:else}{card.status === 'blank' ? 'Issue' : 'Add'}{/if}
            </button>
          </div>
        </form>

        <div class="tools">
          {#if !linking}
            <button class="btn btn-ghost btn-sm" on:click={startLink} disabled={busy}>
              {card.rfid_uid ? 'Replace chip' : 'Link chip'}
            </button>
          {:else}
            <form class="row inline" on:submit|preventDefault={finishLink}>
              <label class="fld">
                <span>Tap the card on the reader now</span>
                <input bind:this={linkEl} bind:value={linkInput} autocomplete="off" />
              </label>
              <button class="btn btn-sm" type="submit" disabled={!linkInput.trim()}>Save</button>
              <button class="btn btn-ghost btn-sm" type="button" on:click={() => { linking = false; focusScan(); }}>Cancel</button>
            </form>
          {/if}

          {#if !voidOpen}
            <button class="btn btn-ghost btn-sm danger" on:click={() => (voidOpen = true)}>Void card…</button>
          {:else}
            <form class="row inline" on:submit|preventDefault={voidCard}>
              <label class="fld grow">
                <span>Why? ({fmt(card.kind, card.balance)} will be written off)</span>
                <input bind:value={voidNote} placeholder="lost / misprint / replaced by …" />
              </label>
              <button class="btn btn-sm danger-solid" type="submit" disabled={busy}>Void</button>
              <button class="btn btn-ghost btn-sm" type="button" on:click={() => (voidOpen = false)}>Cancel</button>
            </form>
          {/if}
        </div>

        {#if $isAdmin && card.status === 'active'}
          <details class="advanced">
            <summary>Correct the balance (admin)</summary>
            <form class="row" on:submit|preventDefault={adjust}>
              <label class="fld">
                <span>+/- {card.kind === 'loyalty' ? 'points' : '$'}</span>
                <input bind:value={adjustAmt} placeholder="-5.00" />
              </label>
              <label class="fld grow"><span>Why</span><input bind:value={adjustNote} /></label>
              <button class="btn btn-sm" type="submit" disabled={busy}>Adjust</button>
            </form>
          </details>
        {/if}
      {/if}

      <h3>History</h3>
      {#if history.length}
        <table class="hist">
          <thead><tr>
            <th>When</th><th>What</th><th class="num">Amount</th><th class="num">Balance</th>
            <th>How</th><th>Job</th><th>By</th><th>Note</th>{#if card.kind === 'gift'}<th>QuickBooks</th>{/if}
          </tr></thead>
          <tbody>
            {#each history as t (t.id)}
              <tr>
                <td>{when(t.created_at)}</td>
                <td>{TYPE_LABEL[t.type] || t.type}</td>
                <td class="num" class:neg={t.amount < 0}>{t.amount > 0 ? '+' : ''}{fmt(card.kind, t.amount)}</td>
                <td class="num">{fmt(card.kind, t.balance_after)}</td>
                <td>{howPaid(t)}</td>
                <td>{#if t.project_id}<a href="/jobs/{t.project_id}">{t.project_id}</a>{/if}</td>
                <td>{t.staff_name || ''}</td>
                <td>{t.note || ''}</td>
                {#if card.kind === 'gift'}
                  <td title={t.qbo_error || t.payment_qbo_error || ''}>
                    {qboState(t)}
                    {#if t.paid_by === 'donated' && t.qbo_error}
                      <button class="btn btn-ghost btn-sm" on:click={() => retryQbo(t)} disabled={busy}>Retry</button>
                    {/if}
                  </td>
                {/if}
              </tr>
            {/each}
          </tbody>
        </table>
      {:else}
        <p class="muted">Nothing yet.</p>
      {/if}
    </section>
  {/if}

  <section class="card">
    <h2>Print run for the S25</h2>
    <p class="muted">
      Makes blank card codes and downloads a CSV to merge onto the card design.
      After printing, tap each card and type its printed code once to link the chip,
      or wait and link it the first time the card is sold.
    </p>
    <form class="row" on:submit|preventDefault={makeBatch}>
      <label class="fld">
        <span>Type</span>
        <select bind:value={batchKind}>
          <option value="gift">Gift cards</option>
          <option value="loyalty">Loyalty cards</option>
        </select>
      </label>
      <label class="fld"><span>How many</span><input type="number" min="1" max="500" bind:value={batchCount} /></label>
      <label class="fld grow"><span>Batch name (optional)</span><input bind:value={batchName} placeholder="2026 Christmas" /></label>
      <button class="btn" type="submit" disabled={busy}>Make codes + CSV</button>
    </form>
    {#if batchMade.length}
      <button class="btn btn-ghost btn-sm" on:click={() => downloadCsv(batchMade)}>Download the CSV again</button>
    {/if}
  </section>

  <section class="card">
    <h2>All cards</h2>
    <form class="row" on:submit|preventDefault={loadList}>
      <label class="fld grow"><span>Search name, client, batch or code</span><input bind:value={listSearch} /></label>
      <label class="fld">
        <span>Status</span>
        <select bind:value={listStatus} on:change={loadList}>
          <option value="">Any</option>
          <option value="active">Active</option>
          <option value="blank">Not issued</option>
          <option value="void">Void</option>
        </select>
      </label>
      <button class="btn btn-ghost" type="submit">Search</button>
    </form>
    {#if listLoading && !list.length}
      <p class="muted">Loading…</p>
    {:else if !list.length}
      <p class="muted">No cards yet.</p>
    {:else}
      <table class="hist">
        <thead><tr><th>Code</th><th>Type</th><th>Status</th><th class="num">Balance</th><th>Name</th><th>Chip</th><th>Batch</th></tr></thead>
        <tbody>
          {#each list as c (c.id)}
            <tr class="click" on:click={() => openCard(c.id)}>
              <td><b>{c.code_display}</b></td>
              <td>{c.kind}</td>
              <td><span class="pill {c.status}">{c.status === 'blank' ? 'not issued' : c.status}</span></td>
              <td class="num">{fmt(c.kind, c.balance)}</td>
              <td>{c.holder_name || c.client_name || ''}</td>
              <td>{c.rfid_uid ? '✓' : ''}</td>
              <td>{c.batch || ''}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>
</div>

{#if sale}
  <TakePaymentModal project={null} open={true} giftCardSale={sale} on:close={saleClosed} />
{/if}

<style>
  .check { display: flex; align-items: center; gap: 6px; font-size: 0.9rem; align-self: flex-end; padding-bottom: 8px; }
  .page { max-width: 1100px; margin: 0 auto; padding: 20px; display: flex; flex-direction: column; gap: 18px; }
  h1 { font-family: var(--font-display); text-transform: uppercase; letter-spacing: 0.05em; margin: 0; }
  .card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius-lg); padding: 18px; box-shadow: var(--shadow);
  }
  .card h2, .card h3 {
    font-family: var(--font-display); text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 10px;
  }
  .card h2 { font-size: 1.05rem; }
  .card h3 { font-size: 0.9rem; margin-top: 16px; }

  .scan form { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; }
  .scan-input { font-size: 1.3rem; padding: 12px 14px !important; letter-spacing: 0.05em; }

  .band { padding: 10px 12px; border-radius: var(--radius); font-size: 0.9rem; margin-top: 10px; }
  .band.error { background: #fee2e2; color: #991b1b; }
  .band.ok { background: #dcfce7; color: #166534; }
  .muted { color: var(--text-dim); font-size: 0.85rem; }
  code { font-size: 0.9em; }

  .row { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; margin-bottom: 10px; }
  .row.inline { margin: 0; }
  .fld { display: flex; flex-direction: column; gap: 4px; }
  .fld.grow { flex: 1; min-width: 200px; }
  .fld > span { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-dim); }
  .fld select, .fld input {
    padding: 8px 10px; border: 1px solid var(--border-mid);
    border-radius: var(--radius); background: var(--surface); min-width: 0;
  }

  .head { display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  .code { font-family: ui-monospace, Consolas, monospace; font-size: 1.6rem; font-weight: 700; letter-spacing: 0.08em; }
  .bal { text-align: right; }
  .amount { font-size: 2rem; font-weight: 700; margin-top: 4px; }

  .action { border-top: 1px solid var(--border); margin-top: 12px; }
  .tools { display: flex; gap: 10px; flex-wrap: wrap; align-items: flex-end; margin-top: 12px; }
  .danger { color: var(--red); }
  .danger-solid { background: var(--red); color: #fff; border-color: var(--red); }

  .pill {
    font-size: 0.7rem; letter-spacing: 0.08em; padding: 2px 8px; border-radius: 999px;
    text-transform: uppercase; background: var(--text-dim); color: #fff;
  }
  .pill.active { background: var(--green); }
  .pill.blank { background: var(--amber); }
  .pill.void { background: var(--red); }

  .advanced { margin-top: 12px; }
  .advanced summary { cursor: pointer; font-size: 0.8rem; color: var(--text-dim); padding: 4px 0; }

  .hist { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
  .hist th, .hist td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); }
  .hist th { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-dim); }
  .hist .num { text-align: right; white-space: nowrap; }
  .hist .neg { color: var(--red); }
  .hist tr.click { cursor: pointer; }
  .hist tr.click:hover { background: var(--surface-3); }

  @media (max-width: 640px) {
    .page { padding: 12px; }
    .hist { display: block; overflow-x: auto; }
  }
</style>
