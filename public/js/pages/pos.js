// POS Terminal — layout and behaviour from reference/REFERENCE.md "POS Terminal": product browser on the left (Visual / Touch
// grid or Retail / Barcode table), Current Sale panel on the right. Works the same online and on the offline desktop PC.
const { html, raw, icon, api, ui, fmt, t } = HP;

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); }));
// this device's own choices; what is not chosen here yet comes from Settings → Receipt & POS (Wholesale Mode, Default POS screen)
const prefs = () => { try { return JSON.parse(localStorage.getItem('hp.pos') || '{}') || {}; } catch { return {}; } };
const savePrefs = p => { try { localStorage.setItem('hp.pos', JSON.stringify(p)); } catch { } };
// an unfinished cart survives leaving the screen in the app and the re-draw done by night mode / English–اردو
let posDraft = null;

HP.page('/pos', {
    title: 'POS Terminal', perm: 'sales.create',
    async render(el, params, query = {}) {
        if (HP.receipt && HP.receipt.warm) HP.receipt.warm();
        const [boot, catalog] = await Promise.all([api.get('/api/pos/bootstrap'), api.get('/api/inventory/catalog')]);
        const P = prefs();
        if (P.wholesale === undefined) P.wholesale = !!(boot.pos && boot.pos.wholesaleMode);
        if (P.view === undefined) P.view = boot.pos && boot.pos.defaultMode === 'BARCODE' ? 'RETAIL' : 'VISUAL';
        let cat = 'ALL', q = '', hi = -1; // hi: the search result picked with the ↓ ↑ keys (Enter adds it)
        // edit: { id, number, date, cashierName, revision, updatedAt } while a saved bill is being changed (Sales → Edit bill)
        const fresh = () => ({ clientId: uuid(), lines: [], mode: 'WALKIN', customer: null, customerName: 'Walk-in Customer', priceMode: P.wholesale ? 'WHOLESALE' : 'RETAIL', discountType: 'AMOUNT', discountValue: '', round: false, split: false, payments: [{ method: 'CASH', amount: '' }], splitAmounts: { CASH: '', CARD: '', BANK: '' }, edit: null });
        const roundTo = Number(boot.pos && boot.pos.roundTo) || 0;
        const discountLimit = Number(boot.pos && boot.pos.discountLimit) || 0;
        const isOwner = HP.session.role === 'OWNER';
        const seeBalances = boot.canSeeBalances !== false;
        // a cart from before per-line prices (kept draft, held sale) gets the bill's mode on every line
        const normalize = c => { if (!c.priceMode) c.priceMode = P.wholesale || (c.customer && c.customer.group === 'WHOLESALE') ? 'WHOLESALE' : 'RETAIL'; for (const l of c.lines) if (!l.pm) l.pm = c.priceMode; return c; };
        let cart = normalize(posDraft || fresh());
        posDraft = null;
        let busy = false;
        let sel = -1; // the bill line picked with ↑ ↓ (+ − Delete act on it); the line added last is picked
        // keyboard shortcut labels (not on a phone / tablet, which has no keyboard)
        const touchOnly = !!(HP.native && HP.native.isApp());
        const kbd = (k, extra = '') => (touchOnly ? '' : html`<span class="kbd ${extra}">${k}</span>`);
        // the left menu can be hidden on wide screens: the products then use its width (this computer remembers it)
        const navHidden = () => !!P.navHidden;
        if (HP.shell.setNavHidden) HP.shell.setNavHidden(navHidden());
        const byId = Object.fromEntries(catalog.map(p => [p.id, p]));
        // Prices: each line is sold at Retail or Wholesale (the W button on the line); the Retail / Wholesale switch sets
        // every line of the bill at once. A product without a wholesale price is sold at its retail price.
        const hasWholesale = p => !!(p && Number(p.wholesalePrice) > 0);
        const basePrice = (p, mode = cart.priceMode) => (mode === 'WHOLESALE' && hasWholesale(p) ? p.wholesalePrice : p.retailPrice);
        const unitPrice = (p, unitId, mode = cart.priceMode) => {
            if (!unitId || unitId === p.baseUnitId) return basePrice(p, mode);
            const u = (p.altUnits || []).find(x => x.unitId === unitId);
            const wholesale = mode === 'WHOLESALE' && hasWholesale(p);
            return u && u.price && !wholesale ? u.price : basePrice(p, mode) / (u ? Number(u.factor) || 1 : 1); // exact: the line total is rounded, not the unit price
        };
        const lineMode = l => l.pm || cart.priceMode;
        // the bill's switch shows Retail or Wholesale when every line agrees, neither when they are mixed
        const billMode = () => (!cart.lines.length ? cart.priceMode : cart.lines.every(l => lineMode(l) === 'WHOLESALE') ? 'WHOLESALE' : cart.lines.every(l => lineMode(l) === 'RETAIL') ? 'RETAIL' : 'MIXED');

        // ── totals (the same maths the server uses) ──
        const totals = () => {
            const b = Calc.bill(cart.lines.map(l => ({ qty: l.qty, price: l.price, lineDiscount: l.lineDiscount || 0, taxRate: l.taxRate, fixedRate: !!l.fixedRate })), {
                discountType: cart.discountType, discountValue: cart.discountType === 'PERCENT' ? Number(cart.discountValue) || 0 : Number(cart.discountValue) || 0, defaultRate: boot.defaultRate,
                round: !!cart.round && roundTo > 0, roundTo,
            });
            const pays = cart.split ? Object.entries(cart.splitAmounts).map(([method, a]) => ({ method, amount: fmt.toPaisa(a) })) : cart.payments.map(p => ({ method: p.method, amount: fmt.toPaisa(p.amount) }));
            const s = Calc.settle(b.total, pays.filter(p => p.amount > 0));
            // the discount the bill really gives against the list prices (line + bill discounts, a lower typed price, round
            // off): the server measures it the same way for the discount limit
            const eff = Calc.listDiscount(cart.lines.map(l => { const p = byId[l.productId]; return Calc.round(l.qty * (p ? unitPrice(p, l.unitId, lineMode(l)) : l.price)); }), b);
            return { ...b, ...s, pays, eff };
        };

        // ── layout ──
        // side by side from tablet width; on a phone the products come first and the sale below them (one scrolling page)
        ui.mount(el, html`<div class="-mx-4 -my-6 flex flex-col sm:-mx-6 md:h-[calc(100%+3rem)] md:min-h-[560px] md:flex-row" data-pos>
            <section class="min-w-0 flex-1 px-4 py-6 sm:px-6 md:overflow-y-auto thin-scroll" data-left></section>
            <aside class="flex w-full shrink-0 flex-col border-t border-line bg-surface md:max-w-[440px] md:overflow-y-auto md:border-s md:border-t-0 lg:max-w-[500px] xl:max-w-[560px] 2xl:max-w-[620px] thin-scroll" data-right></aside>
          </div>
          <div class="fixed inset-x-0 bottom-0 z-30 hidden border-t border-line bg-surface/95 px-4 py-2.5 shadow-lg backdrop-blur md:!hidden" data-cartbar></div>`);
        const left = el.querySelector('[data-left]'), right = el.querySelector('[data-right]'), cartbar = el.querySelector('[data-cartbar]');
        // phone only: item count, total and a button that scrolls down to the sale (hidden while the sale is on screen)
        function drawCartBar(tt) {
            const n = cart.lines.length;
            cartbar.classList.toggle('hidden', !n || cartbarHidden);
            if (!n) return;
            cartbar.innerHTML = String(html`<div class="flex items-center gap-3"><div class="min-w-0 flex-1"><div class="text-xs text-muted">${n} ${n === 1 ? t('item') : t('items')}</div><div class="text-lg font-bold">${fmt.money(tt.total)}</div></div>
                <button type="button" class="btn btn-primary h-11 px-5" data-gocart>${icon('cart')}${t('Cart')}</button></div>`);
        }
        let cartbarHidden = false;
        const seen = 'IntersectionObserver' in window ? new IntersectionObserver(es => { cartbarHidden = es.some(e => e.isIntersecting); drawCartBar(totals()); }, { threshold: 0.15 }) : null;
        if (seen) seen.observe(right);
        cartbar.addEventListener('click', e => { if (e.target.closest('[data-gocart]')) right.scrollIntoView({ behavior: 'smooth', block: 'start' }); });

        // search: words in any order, part of a word, extra spaces / punctuation ignored, best matches first (shared/search.js)
        let memo = { key: null, list: null };
        const filtered = () => {
            const key = `${cat}\u0000${q}\u0000${catalog.length}`;
            if (memo.key !== key) memo = { key, list: ProductSearch.search(cat === 'ALL' ? catalog : catalog.filter(p => p.categoryId === cat), q) };
            return memo.list;
        };
        // while a saved bill is edited its own quantities are still out of stock: they count as free again
        const inCart = id => cart.lines.filter(l => l.productId === id).reduce((s, l) => s + l.qty / (l.factor || 1), 0)
            - (cart.edit ? (cart.edit.items || []).filter(i => i.productId === id).reduce((s, i) => s + i.baseQty, 0) : 0);

        function drawLeft() {
            const cats = boot.categories.filter(c => catalog.some(p => p.categoryId === c.id));
            const list = filtered();
            left.innerHTML = String(html`<div class="mb-4 flex flex-wrap items-center justify-between gap-3">
                <div class="flex items-center gap-2"><button type="button" class="btn-icon hidden lg:inline-flex" data-navtoggle aria-pressed="${navHidden() ? 'true' : 'false'}" aria-label="${navHidden() ? t('Show menu') : t('Hide menu')}" title="${navHidden() ? t('Show menu') : t('Hide menu')}">${icon(navHidden() ? 'menu' : 'panelLeft', 'w-5 h-5 rtl:-scale-x-100')}</button>
                  <h1 class="text-2xl font-bold">${t('POS Terminal')}</h1></div>
                <div class="flex flex-wrap items-center gap-2"><span class="flex items-center gap-1">${ui.seg('price', [['RETAIL', 'Retail price'], ['WHOLESALE', 'Wholesale price']], billMode())}${kbd('F2')}</span>${ui.seg('view', [['VISUAL', 'Visual / Touch'], ['RETAIL', 'Retail / Barcode']], P.view)}
                  <button class="btn btn-outline" data-custom title="${t('Write an item that is not in your product list')}">${icon('plus')}${t('Other item')}</button>
                  <button class="btn btn-outline" data-held>${t('View Held Sales')}${kbd('F5', 'ms-1')}</button></div></div>
              <div class="relative mb-3"><span class="absolute inset-y-0 start-3 flex items-center text-muted">${icon('search')}</span>
                <input class="input h-11 ps-9 pe-12" placeholder="${t('Search / Barcode / Formula — 24*code adds 24')}" data-search value="${q}" autocomplete="off">${HP.native && HP.native.isApp() ? html`<button type="button" class="btn-icon absolute end-1 top-1 !h-9 !w-9 border-0" data-camscan aria-label="${t('Scan with camera')}" title="${t('Scan with camera')}">${icon('camera')}</button>` : html`<span class="kbd absolute end-3 top-3">F1</span>`}</div>
              <div class="thin-scroll -mx-4 mb-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0"><button class="chip shrink-0 ${cat === 'ALL' ? 'chip-on' : ''}" data-cat="ALL">${t('All')}</button>${cats.map(c => html`<button class="chip shrink-0 ${cat === c.id ? 'chip-on' : ''}" data-cat="${c.id}">${c.name}</button>`)}</div>
              <div data-products>${productsHtml(list)}</div>`);
        }
        function productsHtml(list) {
            if (!list.length && q.trim()) return html`${ui.empty({ iconName: 'package', title: 'No products match', text: 'Try another search, or write it straight onto the bill.' })}<div class="text-center"><button class="btn btn-primary" data-custom="${q.trim()}">${icon('plus')}${t('Add to bill')}: ${q.trim()}</button></div>`;
            if (!list.length) return ui.empty({ iconName: 'package', title: catalog.length ? 'No products match' : 'No products yet', text: catalog.length ? 'Try another search or category.' : 'Add products under Inventory → Products.' });
            if (P.view === 'RETAIL') return html`<div class="card overflow-hidden"><table class="tbl" data-nopage><thead><tr><th>SKU / Barcode</th><th>Name</th><th class="!text-right">Price</th><th class="!text-right">Stock</th></tr></thead><tbody>${list.map((p, k) => html`<tr class="cursor-pointer ${p.type !== 'SERVICE' && p.stock <= 0 ? 'text-muted' : ''} ${k === hi ? 'bg-accent-soft outline-2 outline-accent' : ''}" data-add="${p.id}" ${k === hi ? raw('data-hi') : ''}><td class="font-mono text-xs text-muted">${p.barcode || p.sku || '—'}</td><td class="font-semibold">${p.name}</td><td class="num whitespace-nowrap">${fmt.money(basePrice(p))}</td><td class="num ${p.type !== 'SERVICE' && p.stock <= 0 ? 'text-bad' : ''}">${p.type === 'SERVICE' ? '—' : fmt.qty(p.stock - inCart(p.id))}</td></tr>`)}</tbody></table></div>`;
            return html`<div class="@container"><div class="grid grid-cols-2 gap-3 @lg:grid-cols-3 @3xl:grid-cols-4 @5xl:grid-cols-5 @7xl:grid-cols-6">${list.map((p, k) => {
                const left2 = p.type === 'SERVICE' ? null : Calc.q3(p.stock - inCart(p.id));
                const out = left2 !== null && left2 <= 0;
                const n = cart.lines.filter(l => l.productId === p.id).length;
                return html`<button type="button" class="group relative flex flex-col overflow-hidden rounded-xl border bg-surface text-left transition hover:border-slate-400 hover:shadow-md focus:outline-none focus:ring-2 focus:ring-primary/30 ${k === hi ? 'border-accent ring-2 ring-accent' : 'border-line'}" data-add="${p.id}" ${k === hi ? raw('data-hi') : ''}>
                  <div class="relative flex h-24 items-center justify-center bg-surface-2">${p.imageUrl ? html`<img src="${p.imageUrl}" class="h-full w-full object-cover" alt="" loading="lazy">` : icon('box', 'w-9 h-9 text-faint')}
                    ${left2 === null ? '' : out ? html`<span class="absolute end-2 top-2 rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-600">Out</span>` : html`<span class="absolute end-2 top-2 rounded-full border border-line bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700">${fmt.qty(left2)} in stock</span>`}
                    ${n ? html`<span class="absolute bottom-2 start-2 rounded-full bg-accent px-2 py-0.5 text-[11px] font-semibold text-white">${n} in cart</span>` : ''}</div>
                  <div class="flex flex-1 flex-col p-3"><div class="line-clamp-2 text-sm font-semibold uppercase ${out ? 'text-faint' : ''}">${p.name}</div>
                    <div class="mt-0.5 truncate text-[11px] uppercase text-muted">${p.parentId ? '—' : p.category || ' '}</div>
                    <div class="mt-auto pt-2 font-bold ${out ? 'text-faint' : ''}">${fmt.money(basePrice(p))}</div></div></button>`;
            })}</div></div>`;
        }
        const refreshProducts = () => { const box = left.querySelector('[data-products]'); if (box) box.innerHTML = String(productsHtml(filtered())); };

        function drawRight() {
            if (sel >= cart.lines.length) sel = cart.lines.length - 1;
            const tt = totals();
            drawCartBar(tt);
            const credit = cart.mode === 'CREDIT';
            const has = cart.lines.length > 0;
            const ed = cart.edit;
            // a discount above the shop's limit needs the admin's password when the bill is saved (owners are never asked)
            const overLimit = !isOwner && discountLimit > 0 && tt.eff.pct > discountLimit && !(ed && tt.eff.pct <= (ed.origPct || 0) + 0.01);
            const cu = cart.customer;
            right.innerHTML = String(html`
              ${ed ? html`<div class="flex flex-wrap items-center gap-2 border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200" data-editbar>${icon('edit', 'w-4 h-4')}<span class="min-w-0 flex-1"><b>${t('Editing')} ${ed.number}</b> <span class="text-xs opacity-80">· ${fmt.dateTime(ed.date)}${ed.cashierName ? ` · ${ed.cashierName}` : ''}${canEditAlone() ? '' : ` · ${t('needs the admin password')}`}</span></span><button class="btn btn-sm btn-outline" data-canceledit>${icon('x')}${t('Cancel edit')}</button></div>` : ''}
              <div class="flex items-center justify-between px-5 pt-5"><h2 class="text-lg font-semibold">${ed ? t('Edit bill') : t('Current Sale')}</h2>
                <div class="flex items-center gap-1">${has ? html`${ed ? '' : html`<button class="btn btn-sm btn-ghost" data-hold>${icon('pause')}${t('Hold')}</button>`}<button class="btn btn-sm btn-ghost" data-estimate>${icon('printer')}Print Estimate</button>${ed ? '' : html`<button class="btn-icon !w-8 !h-8 border-0 !text-rose-600" data-clear aria-label="Clear cart">${icon('trash')}</button>`}` : ''}
                <button class="btn-icon !w-8 !h-8" data-settings aria-label="POS settings">${icon('settings')}</button></div></div>
              <div class="px-5 pt-2">${credit ? html`<span class="badge border-amber-300 bg-amber-50 text-amber-700">${cu ? `Credit (Udhar) — ${cu.name}` : 'Credit (Udhar) — no customer'}</span>` : html`<span class="badge badge-gray">Walk-in</span>`}</div>
              <div class="flex items-center justify-between gap-2 px-5 pt-3"><span class="text-xs text-muted">${t('Prices for the whole bill')}</span><span class="flex items-center gap-1">${ui.seg('price', [['RETAIL', t('Retail')], ['WHOLESALE', t('Wholesale')]], billMode())}${kbd('F2')}</span></div>
              <div class="flex items-center gap-1 px-5 pt-3"><div class="min-w-0 flex-1">${ui.seg('mode', [['WALKIN', t('Walk-in Customer')], ['CREDIT', t('Credit (Udhar)')]], cart.mode)}</div>${kbd('F3')}</div>
              <div class="px-5 pt-3">${credit ? html`<div class="relative"><input class="input pe-10" placeholder="Customer…" data-cust value="${cu ? cu.name : ''}" autocomplete="off"><span class="kbd absolute end-2 top-2.5">F3</span></div>
                  ${cu ? html`<div class="mt-1.5 flex items-center justify-between text-xs"><span class="text-muted">${cu.phone || ''}${cu.group === 'WHOLESALE' ? html` · <span class="font-semibold text-accent">${t('Wholesale customer')}</span>` : ''}</span>${seeBalances && cu.balance !== undefined ? html`<span>Balance <b class="${cu.balance > 0 ? 'text-warn' : ''}">${fmt.money(cu.balance)}</b>${cu.creditLimit ? html` · limit ${fmt.money(cu.creditLimit)}` : ''}</span>` : ''}</div>
                  ${seeBalances ? html`<div class="mt-1.5 flex gap-2"><button class="btn btn-sm btn-outline" data-recvcust>${icon('handCoins')}Receive udhaar</button><button class="btn btn-sm btn-ghost" data-promcust>${icon('calendar')}Promise</button></div>` : ''}${cu.notes ? html`<div class="mt-1 rounded-lg bg-amber-50 px-2 py-1 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-200">${icon('info', 'w-3.5 h-3.5 inline')} ${cu.notes}</div>` : ''}` : ''}
                  <button class="mt-1.5 text-xs font-medium text-accent" data-newcust>+ Add Credit Customer</button>`
                : html`<div class="flex items-center gap-2"><label class="shrink-0 text-xs text-muted" for="pos-cname">${t('Customer name (receipt only)')}</label><input class="input h-9 min-w-0 flex-1" id="pos-cname" data-cname value="${cart.customerName}"></div>`}</div>
              <div class="mt-3 min-h-[120px] flex-1 overflow-y-auto thin-scroll border-t border-line px-5 py-1 md:min-h-[32vh]" data-lines>
                ${has ? cart.lines.map((l, i) => html`<div class="-mx-2 border-b border-line-soft px-2 py-2 ${i === sel ? 'rounded-lg bg-accent-soft outline-2 outline-accent' : ''}" data-line="${i}" ${i === sel ? raw('data-sel') : ''}>
                    <div class="flex items-start gap-3"><div class="min-w-0 flex-1 text-sm font-semibold leading-snug break-words"><span class="text-muted font-normal">${i + 1}.</span> ${l.name}${l.variantLabel || l.serial ? html`<span class="ms-1 text-xs font-normal text-muted">${l.variantLabel && !String(l.name).includes(l.variantLabel) ? l.variantLabel : ''}${l.serial ? ` S/N ${l.serial}` : ''}</span>` : ''}</div>
                      <div class="shrink-0 text-right text-sm font-bold tabular-nums">${fmt.money(tt.lines[i].total)}</div></div>
                    <div class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                      <div class="flex items-center gap-1"><button class="btn-icon !h-7 !w-7" data-dec="${i}" aria-label="Less">${icon('minus', 'w-3.5 h-3.5')}</button>
                        <div class="min-w-[3.5rem] text-center"><div class="text-sm font-semibold tabular-nums">${fmt.qty(l.qty)}</div>${l.unitName ? html`<div class="text-[10px] leading-none text-muted">${l.unitName}</div>` : ''}</div>
                        <button class="btn-icon !h-7 !w-7" data-inc="${i}" aria-label="More">${icon('plus', 'w-3.5 h-3.5')}</button></div>
                      <span class="text-xs text-muted tabular-nums">× ${fmt.money(l.price)}${lineMode(l) === 'WHOLESALE' && hasWholesale(byId[l.productId]) && !l.custom ? ` · ${t('wholesale')}` : ''}${l.custom && !l.adhoc ? ` · ${t('own price')}` : ''}${l.lineDiscount ? ` · disc ${fmt.money(l.lineDiscount)}` : ''}</span>
                      <div class="ms-auto flex items-center gap-1">
                        ${l.adhoc ? '' : html`<button class="flex h-7 w-7 items-center justify-center rounded-full border text-[11px] font-bold ${lineMode(l) === 'WHOLESALE' && hasWholesale(byId[l.productId]) ? 'border-accent bg-accent text-white' : 'border-line text-muted hover:bg-surface-2'}" data-ws="${i}" aria-pressed="${lineMode(l) === 'WHOLESALE' ? 'true' : 'false'}" title="${lineMode(l) === 'WHOLESALE' ? 'Wholesale price: click for the retail price' : hasWholesale(byId[l.productId]) ? `Retail price: click for the wholesale price (${fmt.money(unitPrice(byId[l.productId], l.unitId, 'WHOLESALE'))})` : 'No wholesale price is saved for this product'}">W</button>
                        <button class="flex h-7 w-7 items-center justify-center rounded-full border border-line text-[10px] font-bold text-muted hover:bg-surface-2" data-w="${i}" title="Sell by amount / weight">Rs</button>`}
                        <button class="flex h-7 items-center rounded-full border border-line px-2 text-[11px] text-muted hover:bg-surface-2 hover:text-ink" data-note="${i}" title="${t('Note / discount')}">${icon('percent', 'w-3 h-3')}</button>
                        <button class="flex h-7 w-7 items-center justify-center text-muted hover:text-rose-600" data-rm="${i}" aria-label="Remove item">${icon('trash', 'w-4 h-4')}</button></div></div>
                    ${l.note || (cu && lastPrices[`${l.productId}:${l.unitId || ''}`]) ? html`<div class="mt-0.5 text-[11px] text-muted">${l.note ? html`<span>${l.note}</span>` : ''}${cu && lastPrices[`${l.productId}:${l.unitId || ''}`] ? html`${l.note ? ' · ' : ''}<button class="text-accent" data-lastrate="${i}" title="Use this customer's last rate">last ${fmt.money(lastPrices[`${l.productId}:${l.unitId || ''}`].price)}</button>` : ''}</div>` : ''}</div>`)
                : html`<div class="flex h-full min-h-[120px] items-center justify-center text-sm text-muted">${t('Tap a product to begin')}</div>`}
              </div>
              ${has && !touchOnly ? html`<div class="hidden border-t border-line-soft px-5 py-1.5 text-[11px] text-muted md:block">${kbd('↑')}${kbd('↓')} ${t('select item')} · ${kbd('+')}${kbd('−')} ${t('quantity')} · ${kbd('Del')} ${t('remove')} · ${kbd('Esc')} ${t('cancel sale')}</div>` : ''}
              <div class="border-t border-line px-5 py-2.5 space-y-1.5 text-sm">
                <div class="flex justify-between"><span class="text-muted">${t('Subtotal')}</span><span class="tabular-nums">${fmt.money(tt.subtotal)}</span></div>
                <div class="flex items-center justify-between gap-3"><span class="text-muted">${t('Discount')}${kbd('F8', 'ms-1')}</span><div class="flex items-center gap-2"><div class="seg !p-0.5" data-seg="dtype"><button data-v="PERCENT" class="${cart.discountType === 'PERCENT' ? 'on' : ''} !h-6 !px-2">%</button><button data-v="AMOUNT" class="${cart.discountType === 'AMOUNT' ? 'on' : ''} !h-6 !px-2">Rs</button></div><input class="input h-8 w-24 text-right" type="number" min="0" step="0.01" placeholder="0" data-disc value="${cart.discountValue}"></div></div>
                ${overLimit ? html`<div class="flex items-center gap-1.5 rounded-lg bg-amber-50 px-2 py-1 text-xs text-amber-800 dark:bg-amber-500/10 dark:text-amber-200" data-overlimit>${icon('lock', 'w-3.5 h-3.5')}${t('Discount')} ${tt.eff.pct}% (${fmt.money(tt.eff.amount)}) ${t('is above')} ${discountLimit}% — ${t('the admin password is asked when you save')}</div>` : ''}
                <div class="flex justify-between"><button class="flex items-center gap-1 text-muted hover:text-ink" data-taxes>${t('Tax')} ${icon('chevronDown', 'w-3.5 h-3.5')}</button><span class="tabular-nums">${fmt.money(tt.tax)}</span></div>
                ${roundTo > 0 && has ? html`<div class="flex items-center justify-between"><button class="flex items-center gap-1.5 ${cart.round ? 'font-medium text-ink' : 'text-muted hover:text-ink'}" data-round aria-pressed="${cart.round ? 'true' : 'false'}" title="${roundTo === 1 ? t('Drop the paisa') : `${t('Down to a multiple of')} Rs ${roundTo}`}"><span class="flex h-4 w-4 items-center justify-center rounded border ${cart.round ? 'border-accent bg-accent text-white' : 'border-line'}">${cart.round ? icon('check', 'w-3 h-3') : ''}</span>${t('Round off')}</button><span class="tabular-nums ${tt.roundOff ? '' : 'text-muted'}">${tt.roundOff ? fmt.money(tt.roundOff) : '—'}</span></div>` : ''}
                <div class="flex items-center justify-between pt-1"><span class="text-xl font-bold text-accent">${t('Total')}</span><span class="text-2xl font-bold text-accent tabular-nums">${fmt.money(tt.total)}</span></div>
              </div>
              <div class="mx-5 rounded-lg bg-surface-2 p-3">
                <div class="mb-2 flex items-center justify-between"><span class="text-sm font-semibold">${t('Payment')}${kbd('F9', 'ms-1')}</span><button class="rounded-full border px-2.5 py-0.5 text-xs font-medium ${cart.split ? 'border-slate-800 bg-slate-800 text-white' : 'border-line bg-surface'}" data-split>${t('Split Payment')}</button></div>
                ${cart.split ? html`<div class="space-y-2">${['CASH', 'CARD', 'BANK'].map(mth => html`<div class="flex items-center gap-2"><span class="w-14 text-sm">${t(mth === 'CASH' ? 'Cash' : mth === 'CARD' ? 'Card' : 'Bank')}</span><input class="input h-9 text-right" type="number" min="0" step="0.01" placeholder="0" data-splitamt="${mth}" value="${cart.splitAmounts[mth]}"></div>`)}</div>`
                : html`${cart.payments.map((p, i) => html`<div class="mb-2 flex items-center gap-2"><select class="input h-9 w-28" data-pmethod="${i}">${['CASH', 'CARD', 'BANK'].map(mth => html`<option value="${mth}" ${p.method === mth ? raw('selected') : ''}>${t(mth === 'CASH' ? 'Cash' : mth === 'CARD' ? 'Card' : 'Bank')}</option>`)}</select><input class="input h-9 text-right" type="number" min="0" step="0.01" placeholder="0" data-pamt="${i}" value="${p.amount}">${i ? html`<button class="btn-icon !h-9 !w-9" data-prm="${i}" aria-label="Remove payment">${icon('x')}</button>` : ''}</div>`)}
                  ${cart.payments.length < 3 ? html`<button class="text-xs text-muted hover:text-ink" data-addpay>+ Add Payment</button>` : ''}`}
                ${ed && ed.paidBefore ? html`<div class="mt-2 text-[11px] text-muted">${t('Paid on this bill before the edit')}: ${fmt.money(ed.paidBefore)}</div>` : ''}
              </div>
              <div class="px-5 pt-2 space-y-1 text-sm">
                <div class="flex justify-between"><span class="text-muted">${t('Paid')}</span><span class="tabular-nums">${fmt.money(tt.paid)}</span></div>
                ${has && tt.change > 0 ? html`<div class="flex justify-between font-semibold text-good"><span>${t('Change')}</span><span class="tabular-nums">${fmt.money(tt.change)}</span></div>` : ''}
                ${has && tt.due > 0 ? html`<div class="flex justify-between font-semibold text-orange-600"><span>${credit ? 'Due (Credit (Udhar))' : t('Remaining Balance')}</span><span class="tabular-nums">${fmt.money(tt.due)}</span></div>` : ''}
              </div>
              <div class="flex flex-wrap gap-2 px-5 pt-2">${[['exact', 'Exact'], [50000, 'Rs 500.00'], [100000, 'Rs 1,000.00'], [500000, 'Rs 5,000.00']].map(([v, l]) => html`<button class="rounded-full bg-surface-2 px-3 py-1 text-xs font-semibold hover:bg-line" data-tender="${v}">${l}</button>`)}</div>
              <div class="grid grid-cols-3 gap-2 px-5 pt-3">
                ${ed ? html`<button class="btn btn-outline h-12 flex-col !gap-0" data-canceledit>${t('Cancel edit')}</button>` : html`<button class="btn btn-outline h-12 flex-col !gap-0" data-hold ${has ? '' : raw('disabled')}>${t('Hold')}${kbd('F4', 'mt-0.5')}</button>`}
                <button class="btn btn-outline h-12 flex-col !gap-0 !whitespace-normal leading-tight" data-estimate ${has ? '' : raw('disabled')}><span>Print Estimate</span>${kbd('F10', 'mt-0.5')}</button>
                <button class="btn btn-outline h-12 flex-col !gap-0 !whitespace-normal leading-tight" data-preview title="${t('See the whole bill as it will print, before saving')}" ${has ? '' : raw('disabled')}><span class="inline-flex items-center gap-1">${icon('eye', 'w-4 h-4')}${t('Preview Bill')}</span>${kbd('F6', 'mt-0.5')}</button>
              </div>
              <div class="px-5 pb-4 pt-2">
                <button class="btn btn-primary h-14 w-full text-base" data-charge title="F12 / Ctrl + Enter" ${has && !busy ? '' : raw('disabled')}>${busy ? ui.spinner('w-5 h-5 text-white') : ''}${ed ? t('Update bill') : t('Charge')} ${fmt.money(tt.total)}<span class="kbd ms-1 !bg-white/20 !text-white !border-white/30">F12</span></button>
              </div>`);
            // the price switch above the products shows the same as the bill's (a wholesale customer, W buttons)
            left.querySelectorAll('[data-seg=price] button').forEach(b => b.classList.toggle('on', b.dataset.v === billMode()));
            // the right panel is redrawn on every keystroke in an amount box: drop the old suggestion list first
            if (custAc) { custAc.destroy(); custAc = null; }
            const ci = right.querySelector('[data-cust]');
            if (ci) custAc = ui.autocomplete(ci, {
                search: async qq => (await api.get('/api/pos/customers', { q: qq })).map(c => ({ ...c, label: c.name, sub: [c.phone || '', c.group === 'WHOLESALE' ? t('Wholesale') : '', c.balance !== undefined ? `balance ${fmt.money(c.balance)}` : '', c.creditLimit ? 'limit ' + fmt.money(c.creditLimit) : ''].filter(Boolean).join(' · ') })),
                onPick: c => { cart.customer = c; customerPrices(); drawRight(); refreshProducts(); loadLastPrices(c.id); },
            });
        }
        let custAc = null;
        const draw = () => { drawLeft(); drawRight(); };

        // ── cart actions ──
        function addLine(p, { unitId, qty = 1, serial, price } = {}) {
            unitId = unitId || p.baseUnitId || null;
            const u = (p.altUnits || []).find(x => x.unitId === unitId);
            const factor = u ? Number(u.factor) || 1 : 1;
            const unitName = u ? u.name : p.baseUnit || '';
            if (p.type !== 'SERVICE' && !boot.pos.allowNegativeStock && Calc.q3(p.stock - inCart(p.id) - qty / factor) < 0) { ui.toast(`Not enough stock of "${p.name}".`, 'error'); return; }
            if (p.type !== 'SERVICE' && Calc.q3(p.stock - inCart(p.id) - qty / factor) < 0) ui.toast(`"${p.name}" is out of stock — selling anyway (stock goes negative).`, 'info');
            const same = !serial && cart.lines.find(l => l.productId === p.id && (l.unitId || null) === unitId && !l.weighed && lineMode(l) === cart.priceMode);
            if (same && price === undefined) { same.qty = Calc.q3(same.qty + qty); sel = cart.lines.indexOf(same); }
            else { sel = cart.lines.length; cart.lines.push({ key: uuid(), productId: p.id, name: p.name, variantLabel: p.variantLabel, unitId, unitName, factor, qty: Calc.q3(qty), price: price ?? unitPrice(p, unitId), pm: cart.priceMode, taxRate: p.taxRate, lineDiscount: 0, note: '', serial: serial || '', weighed: price !== undefined || qty % 1 !== 0 }); }
            // the search box is not redrawn: the cursor stays in it, ready for the next scan
            refreshProducts(); drawRight();
        }
        // an item that is not in the product list: its name and price are written here and printed on the bill (no stock)
        function customDialog(name = '') {
            ui.formDrawer({ title: t('Other item'), subtitle: t('Not in your product list: it goes on this bill only, stock does not change'), submit: t('Add to bill'),
                body: ui.grid(ui.field({ label: 'Item name', name: 'name', value: name, required: true }), ui.field({ label: 'Qty', name: 'qty', type: 'number', value: 1, half: true, required: true }), ui.field({ label: 'Price of one (Rs)', name: 'price', money: true, half: true, required: true })),
                onSubmit(v, d) {
                    const nm = String(v.name || '').trim(), qty = Calc.q3(Number(v.qty));
                    if (!nm || !(qty > 0) || !(Number(v.price) > 0)) return ui.toast(t('Write the name, quantity and price.'), 'error');
                    sel = cart.lines.length;
                    cart.lines.push({ key: uuid(), adhoc: true, custom: true, productId: null, name: nm.slice(0, 120), variantLabel: '', unitId: null, unitName: '', factor: 1, qty, price: Number(v.price), pm: cart.priceMode, taxRate: 0, lineDiscount: 0, note: '', serial: '', weighed: false });
                    d.close(); draw(); focusSearch();
                } });
        }
        const focusSearch = () => setTimeout(() => { if (!document.querySelector('#overlay-root .modal, #overlay-root .drawer')) left.querySelector('[data-search]')?.focus(); }, 40);
        let lastPrices = {};
        async function loadLastPrices(id) {
            lastPrices = {};
            try { for (const x of await api.get(`/api/pos/customers/${id}/last-prices`)) lastPrices[`${x.productId}:${x.unitId || ''}`] = x; } catch { }
            drawRight();
        }
        function repriceAll() { for (const l of cart.lines) { const p = byId[l.productId]; if (p && !l.custom) l.price = unitPrice(p, l.unitId, lineMode(l)); } }
        // every line of the bill to one price (auto: chosen because of a wholesale customer, undone when they leave)
        function setAll(mode, auto = false) {
            cart.priceMode = mode; cart.autoMode = auto;
            for (const l of cart.lines) l.pm = mode;
            repriceAll();
        }
        // a WHOLESALE group customer gets wholesale prices; another customer / walk-in goes back to this counter's choice
        function customerPrices() {
            if (cart.customer && cart.customer.group === 'WHOLESALE') { if (cart.priceMode !== 'WHOLESALE' || billMode() !== 'WHOLESALE') setAll('WHOLESALE', true); }
            else if (cart.autoMode) setAll(P.wholesale ? 'WHOLESALE' : 'RETAIL');
        }
        // the W button of a line: this one product at its wholesale price (or back to retail)
        function toggleLineWholesale(i) {
            const l = cart.lines[i], p = byId[l.productId];
            if (!l || !p) return;
            const toW = lineMode(l) !== 'WHOLESALE' || !hasWholesale(p);
            if (toW && !hasWholesale(p)) return ui.toast(`"${p.name}" has no wholesale price yet. Add it under Inventory → Stock & Price Management.`, 'error');
            l.pm = toW ? 'WHOLESALE' : 'RETAIL';
            l.custom = false; // the list price of the chosen kind replaces a typed special price
            l.price = unitPrice(p, l.unitId, l.pm);
            drawRight();
        }

        async function pick(p) {
            const qn = pendingQty; pendingQty = null;
            if (p.type === 'SERIAL') return pickSerial(p);
            if (qn && !p.weighed) return addLine(p, { qty: qn });
            if (p.weighed) return weighDialog(p);
            if ((p.altUnits || []).length) return qtyDialog(p);
            addLine(p);
        }
        // CTN / PCS: one box per unit, the cursor already in the biggest unit's box (the carton). Tab or the arrow keys move
        // between the boxes, Enter adds to the bill (an empty box adds 1) and the cursor goes back to the search box.
        function qtyDialog(p) {
            const units = [{ unitId: p.baseUnitId || '', name: p.baseUnit || 'Unit', factor: 1 }, ...(p.altUnits || []).map(u => ({ unitId: u.unitId, name: u.name, factor: Number(u.factor) || 1 }))];
            const size = u => 1 / (u.factor || 1); // in base units (1 base = factor of this unit)
            const order = [...units].sort((a, b) => size(b) - size(a)); // CTN first, then loose PCS
            const small = order[order.length - 1];
            const per = u => Calc.q3(size(u) / size(small)); // how many of the smallest unit one of this unit holds
            const left2 = p.type === 'SERVICE' ? null : Calc.q3(p.stock - inCart(p.id));
            const m = ui.modal({
                width: order.length > 2 ? 680 : 520, title: p.name, onClose: focusSearch,
                subtitle: `${t('Type the quantity')} · Tab / ← → ${t('switch')} ${order.map(u => u.name).join(' / ')} · Enter ${t('adds to the bill')}${left2 === null ? '' : ` · ${fmt.qty(left2)} ${p.baseUnit || ''} ${t('in stock')}`}`,
                body: html`<div class="grid gap-3 ${order.length > 2 ? 'sm:grid-cols-3' : 'grid-cols-2'}">${order.map((u, k) => html`<label class="block rounded-xl border border-line p-3 focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/30">
                    <span class="flex items-center justify-between gap-2"><span class="text-base font-bold uppercase">${u.name}</span><span class="text-xs text-muted">${fmt.money(unitPrice(p, u.unitId || null))} ${t('each')}</span></span>
                    <input class="input mt-2 h-14 text-2xl font-bold tabular-nums" inputmode="decimal" autocomplete="off" placeholder="0" data-uq="${k}" ${k === 0 ? raw('autofocus') : ''}>
                    <span class="mt-1 block h-4 text-xs text-muted" data-eq="${k}">${u === small ? '' : `1 ${u.name} = ${fmt.qty(per(u))} ${small.name}`}</span></label>`)}</div>`,
                footer: html`<span class="me-auto text-sm font-semibold" data-sum></span><button class="btn btn-outline" data-close>${t('Cancel')}</button><button class="btn btn-primary" data-ok>${t('Add to bill')}<span class="kbd ms-1 !bg-white/20 !text-white !border-white/30">Enter</span></button>`,
            });
            const inputs = [...m.el.querySelectorAll('[data-uq]')];
            const raw2 = i => String(inputs[i].value).trim().replace(',', '.');
            const val = i => { const n = Number(raw2(i)); return raw2(i) && Number.isFinite(n) && n > 0 ? Calc.q3(n) : 0; };
            const update = () => {
                const parts = order.map((u, i) => [u, val(i)]).filter(([, v]) => v);
                order.forEach((u, i) => { if (u !== small) m.el.querySelector(`[data-eq="${i}"]`).textContent = val(i) ? `= ${fmt.qty(Calc.q3(val(i) * per(u)))} ${small.name}` : `1 ${u.name} = ${fmt.qty(per(u))} ${small.name}`; });
                const pcs = Calc.q3(parts.reduce((s, [u, v]) => s + v * per(u), 0));
                const amount = parts.reduce((s, [u, v]) => s + Calc.round(v * unitPrice(p, u.unitId || null)), 0);
                m.el.querySelector('[data-sum]').textContent = parts.length ? `${parts.map(([u, v]) => `${fmt.qty(v)} ${u.name}`).join(' + ')}${parts.length > 1 || parts[0][0] !== small ? ` = ${fmt.qty(pcs)} ${small.name}` : ''} · ${fmt.money(amount)}` : '';
            };
            const done = () => {
                const bad = inputs.findIndex((x, i) => raw2(i) && !(Number(raw2(i)) > 0));
                if (bad >= 0) { inputs[bad].focus(); inputs[bad].select(); return ui.toast(t('Type a quantity such as 2 or 1.5.'), 'error'); }
                let parts = order.map((u, i) => [u, val(i)]).filter(([, v]) => v > 0);
                if (!parts.length) { const i = Math.max(0, inputs.indexOf(document.activeElement)); parts = [[order[i], 1]]; }
                m.close();
                for (const [u, v] of parts) addLine(p, { unitId: u.unitId || null, qty: v });
                focusSearch();
            };
            m.el.addEventListener('input', update);
            m.el.addEventListener('keydown', e => {
                const k = inputs.indexOf(e.target);
                if (e.key === 'Enter') { e.preventDefault(); done(); return; }
                if (k < 0) return;
                const el2 = e.target, atStart = el2.selectionStart === 0 && el2.selectionEnd === 0, atEnd = el2.selectionStart === el2.value.length;
                const step = e.key === 'ArrowDown' || (e.key === 'ArrowRight' && atEnd) ? 1 : e.key === 'ArrowUp' || (e.key === 'ArrowLeft' && atStart) ? -1 : 0;
                if (step) { e.preventDefault(); const n = (k + step + inputs.length) % inputs.length; inputs[n].focus(); inputs[n].select(); }
            });
            m.el.querySelector('[data-ok]').addEventListener('click', done);
            setTimeout(() => { inputs[0].focus(); inputs[0].select(); }, 40);
        }
        async function pickSerial(p) {
            let serials;
            try { serials = await api.get(`/api/inventory/products/${p.id}/serials`); } catch (err) { return ui.fail(err); }
            const used = new Set(cart.lines.filter(l => l.productId === p.id).map(l => l.serial));
            const free = serials.filter(s => !used.has(s.serial));
            if (!free.length) return ui.toast(`No serial of "${p.name}" left in stock.`, 'error');
            const m = ui.modal({ title: p.name, subtitle: 'Pick the serial / IMEI being sold', width: 420, body: html`<input class="input mb-3" placeholder="Search or scan serial" data-sf autofocus><div class="max-h-72 overflow-y-auto thin-scroll space-y-1" data-sl>${free.map(s => html`<button class="block w-full rounded-lg border border-line px-3 py-2 text-left font-mono text-sm hover:bg-surface-2" data-s="${s.serial}">${s.serial}</button>`)}</div>` });
            m.el.addEventListener('click', e => { const b = e.target.closest('[data-s]'); if (b) { m.close(); addLine(p, { serial: b.dataset.s }); focusSearch(); } });
            m.el.querySelector('[data-sf]').addEventListener('input', e => m.el.querySelectorAll('[data-s]').forEach(b => b.classList.toggle('hidden', !b.dataset.s.toLowerCase().includes(e.target.value.toLowerCase()))));
            m.el.querySelector('[data-sf]').addEventListener('keydown', e => { if (e.key === 'Enter') { const hit = free.find(s => s.serial.toLowerCase() === e.target.value.trim().toLowerCase()); if (hit) { m.close(); addLine(p, { serial: hit.serial }); focusSearch(); } } });
        }
        // Weighed sale @ price / unit: type the amount → quantity is worked out (or type the quantity)
        function weighDialog(p, line) {
            const units = [{ unitId: p.baseUnitId || '', name: p.baseUnit || 'unit', factor: 1, label: `${p.baseUnit || 'Unit'} (base)` }, ...(p.altUnits || []).map(u => ({ unitId: u.unitId, name: u.name, factor: u.factor, label: `${u.name} (1 ${p.baseUnit || 'base'} = ${u.factor} ${u.name})` }))];
            let unitId = line ? line.unitId || '' : units[0].unitId;
            const priceOf = uid => unitPrice(p, uid || null, line ? lineMode(line) : cart.priceMode);
            const m = ui.modal({
                width: 680, title: p.name, subtitle: `Weighed sale @ ${fmt.money(basePrice(p, line ? lineMode(line) : cart.priceMode), { noSym: true })} / ${p.baseUnit || 'unit'}`,
                headerExtra: html`<div><div class="eyebrow mb-1">SELECT UNIT</div><select class="input h-9 w-56" data-u>${units.map(u => html`<option value="${u.unitId}" ${u.unitId === unitId ? raw('selected') : ''}>${u.label}</option>`)}</select></div>`,
                body: html`<div class="grid grid-cols-2 gap-4"><div><div class="eyebrow mb-1">TOTAL AMOUNT (RS)</div><input class="input h-16 text-2xl" type="number" min="0" step="0.01" placeholder="0" data-amt autofocus></div>
                  <div><div class="eyebrow mb-1" data-ql>QUANTITY (${(units.find(u => u.unitId === unitId) || units[0]).name.toUpperCase()})</div><input class="input h-16 text-2xl" type="number" min="0" step="any" placeholder="0" data-qty value="${line ? line.qty : ''}"></div></div>`,
                footer: html`<span class="me-auto text-sm text-muted">Quantity auto-calculated</span><b class="me-4 text-sm" data-lt>Line total: ${fmt.money(0, { whole: true })}</b><button class="btn btn-outline" data-close>${t('Cancel')}</button><button class="btn btn-primary" data-ok disabled>${line ? 'Update' : 'Add to cart'}</button>`,
            });
            const amt = m.el.querySelector('[data-amt]'), qty = m.el.querySelector('[data-qty]'), lt = m.el.querySelector('[data-lt]'), ok = m.el.querySelector('[data-ok]');
            const sync = from => {
                const price = priceOf(unitId);
                if (from === 'amt') { const a = fmt.toPaisa(amt.value); qty.value = price ? Calc.q3(a / price) || '' : ''; }
                else if (from === 'qty') { amt.value = qty.value ? (Calc.round(Number(qty.value) * price) / 100).toFixed(2) : ''; }
                const total = amt.value ? fmt.toPaisa(amt.value) : Calc.round((Number(qty.value) || 0) * price);
                lt.textContent = `Line total: ${fmt.money(total, { whole: total % 100 === 0 })}`;
                ok.disabled = !(Number(qty.value) > 0);
            };
            if (line) sync('qty');
            amt.addEventListener('input', () => sync('amt'));
            qty.addEventListener('input', () => sync('qty'));
            m.el.querySelector('[data-u]').addEventListener('change', e => { unitId = e.target.value; m.el.querySelector('[data-ql]').textContent = `QUANTITY (${(units.find(u => u.unitId === unitId) || units[0]).name.toUpperCase()})`; sync(amt.value ? 'amt' : 'qty'); });
            const done = () => {
                const qv = Calc.q3(Number(qty.value) || 0);
                if (!(qv > 0)) return;
                const price = priceOf(unitId);
                // when an amount was typed, keep that exact amount as the line total (price per unit adjusted to the paisa)
                const a = amt.value ? fmt.toPaisa(amt.value) : null;
                const exactPrice = a !== null && Calc.round(qv * price) !== a ? a / qv : price;
                if (line) { Object.assign(line, { unitId: unitId || null, qty: qv, price: Math.round(exactPrice * 10000) / 10000, factor: (units.find(u => u.unitId === unitId) || units[0]).factor, unitName: (units.find(u => u.unitId === unitId) || units[0]).name, weighed: true }); draw(); }
                else addLine(p, { unitId: unitId || null, qty: qv, price: Math.round(exactPrice * 10000) / 10000 });
                m.close();
                focusSearch();
            };
            ok.addEventListener('click', done);
            m.el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); done(); } });
        }
        function lineNote(i) {
            const l = cart.lines[i];
            ui.formDrawer({ title: l.name, subtitle: 'Line note and discount', submit: 'Apply',
                body: ui.grid(ui.field({ label: 'Unit price', name: 'price', money: true, value: Math.round(l.price), help: 'Change only for a special price.' }), ui.field({ label: 'Line discount (Rs)', name: 'lineDiscount', money: true, value: l.lineDiscount }), ui.field({ label: 'Note (printed)', name: 'note', value: l.note })),
                onSubmit(v, d) { if (v.price !== Math.round(l.price)) { l.price = v.price; l.custom = true; } l.lineDiscount = v.lineDiscount; l.note = v.note; d.close(); drawRight(); } });
        }

        // ── charge (a new sale) or Update bill (an edit of a saved bill) ──
        const canEditAlone = () => isOwner || Perms.has(HP.session, 'sales.edit');
        function saleBody() {
            const t2 = totals();
            return {
                clientId: cart.clientId, mode: cart.mode, priceMode: billMode() === 'WHOLESALE' ? 'WHOLESALE' : 'RETAIL', customerId: cart.customer ? cart.customer.id : null, customerName: cart.customerName,
                items: cart.lines.map(l => ({ productId: l.productId, ...(l.adhoc ? { custom: true, name: l.name } : {}), unitId: l.unitId, qty: l.qty, priceMode: lineMode(l), price: l.custom || l.weighed ? Math.round(l.price * 10000) / 10000 : undefined, lineDiscount: l.lineDiscount || 0, serial: l.serial, note: l.note })),
                discountType: cart.discountType, discountValue: cart.discountType === 'PERCENT' ? Number(cart.discountValue) || 0 : fmt.toPaisa(cart.discountValue),
                roundOff: cart.round && roundTo > 0 ? t2.roundOff || true : 0,
                payments: t2.pays.filter(p => p.amount > 0),
            };
        }
        // the checks a bill needs before it is sent (or previewed): an udhaar customer, a walk-in paid in full
        function readyToSave() {
            const tt = totals();
            if (cart.mode === 'CREDIT' && !cart.customer) { ui.toast('Choose the credit (udhar) customer first (F3).', 'error'); right.querySelector('[data-cust]')?.focus(); return false; }
            if (cart.mode === 'WALKIN' && tt.due > 0) {
                // nothing typed: a walk-in sale is taken as exact cash
                if (!tt.tendered && !cart.split) { cart.payments = [{ method: 'CASH', amount: (tt.total / 100).toFixed(2) }]; }
                else { ui.toast(`${t('Remaining Balance')} ${fmt.money(tt.due)}: take the full amount, or switch to Credit (Udhar).`, 'error'); return false; }
            }
            return true;
        }
        // Update bill: why it changes (kept with the bill's history)
        function askReason() {
            return new Promise(resolve => {
                let done = false;
                const finish = v => { if (!done) { done = true; resolve(v); } };
                const m = ui.modal({
                    title: `${t('Update bill')} ${cart.edit.number}`, subtitle: t('Why is this bill being changed? It is kept with the bill\'s history.'), width: 460,
                    body: html`<form data-rf><label class="label">${t('Reason')} *</label><input class="input" name="reason" maxlength="300" autocomplete="off" autofocus placeholder="${t('e.g. wrong quantity, customer changed an item')}"></form>`,
                    footer: html`<button class="btn btn-outline" data-close>${t('Back')}</button><button class="btn btn-primary" data-ok>${icon('check')}${t('Update bill')}</button>`,
                    onClose: () => finish(null),
                });
                const go = e => { if (e) e.preventDefault(); const i = m.el.querySelector('[name=reason]'); const v = i.value.trim(); if (!v) { i.focus(); return; } finish(v); m.close(); };
                m.el.querySelector('[data-rf]').addEventListener('submit', go);
                m.el.querySelector('[data-ok]').addEventListener('click', go);
            });
        }
        async function charge(opts = {}) {
            if (busy || !cart.lines.length) return;
            if (!readyToSave()) return;
            const body = saleBody();
            const ed = cart.edit;
            let reason = '';
            if (ed) { reason = await askReason(); if (reason === null) return focusSearch(); }
            busy = true; drawRight();
            try {
                // a user without the permission (edit) or above the discount limit: the admin types their password once
                const send = extra => HP.approve.run(ticket => (ed
                    ? api.put('/api/pos/sales/' + ed.id, { ...body, ...extra, reason, baseUpdatedAt: ed.updatedAt, ...(ticket ? { approval: ticket } : {}) })
                    : api.post('/api/pos/sales', { ...body, ...extra, ...(ticket ? { approval: ticket } : {}) })),
                ed ? 'SALE_EDIT' : 'DISCOUNT', a => (a === 'DISCOUNT' ? { pct: totals().eff.pct, amount: totals().eff.amount, ref: ed ? ed.number : '', message: `${t('The bill gives')} ${totals().eff.pct}% ${t('off the list prices; the limit is')} ${discountLimit}%.` } : { refId: ed && ed.id, ref: ed && ed.number, reason }));
                let sale;
                try { sale = await send({}); }
                catch (e) {
                    if (e.data && e.data.code === 'CREDIT_LIMIT' && boot.canOverrideLimit && await ui.confirm({ title: 'Over the credit limit', message: e.message + ' Sell anyway?', ok: 'Sell anyway' })) sale = await send({ overrideLimit: true });
                    else throw e;
                }
                // stock on screen: an edit first gives back what the bill had taken
                if (ed) for (const it of ed.items || []) if (byId[it.productId] && byId[it.productId].type !== 'SERVICE') byId[it.productId].stock = Calc.q3(byId[it.productId].stock + it.baseQty);
                for (const it of sale.items) if (byId[it.productId] && byId[it.productId].type !== 'SERVICE') byId[it.productId].stock = Calc.q3(byId[it.productId].stock - it.baseQty);
                const lastCustomerPhone = cart.customer ? cart.customer.phone : '';
                cart = fresh(); lastPrices = {};
                if (ed) leaveEditUrl();
                busy = false; draw();
                if (sale.customerId) { try { const full = await api.get('/api/pos/sales/' + sale.id); for (const k of ['customerBalance', 'customerPhone', 'customerAddress', 'customerCity']) sale[k] = full[k]; } catch { } }
                if (boot.receipt.autoPrint || opts.print) HP.receipt.printSale(sale);
                if (ed) ui.toast(`${sale.number} ${t('updated')}${sale.approvedBy ? ` · ${t('approved by')} ${sale.approvedBy}` : ''}`);
                HP.receipt.preview(sale, { phone: lastCustomerPhone, title: `${sale.number}${ed ? ` · ${t('updated')}` : ''} · ${fmt.money(sale.total)}${sale.change ? ` · change ${fmt.money(sale.change)}` : ''}`, onNew: () => left.querySelector('[data-search]')?.focus() });
            } catch (e) {
                busy = false; drawRight();
                if (e && e.cancelled) return ui.toast(t('Not saved: the admin password was not given.'), 'info');
                ui.fail(e);
            }
        }

        // ── Preview Bill (F6): the whole bill exactly as it will print, before it is saved ──
        function draftSale() {
            const tt = totals();
            const cu = cart.customer || {};
            const ed = cart.edit;
            return {
                id: ed ? ed.id : null, number: ed ? ed.number : 'PREVIEW', date: ed ? ed.date : new Date(), status: 'PREVIEW', draft: true, mode: cart.mode,
                customerId: cu.id || null, customerName: cart.customer ? cart.customer.name : cart.customerName, customerPhone: cu.phone || '', customerAddress: cu.address || '', customerCity: cu.city || '',
                ...(cart.mode === 'CREDIT' && cu.balance !== undefined ? { customerBalance: cu.balance + tt.due } : {}),
                items: cart.lines.map((l, i) => {
                    const p = byId[l.productId];
                    return { productId: l.productId, name: l.name, variantLabel: l.variantLabel, qty: l.qty, unitName: l.unitName, price: Math.round(l.price), mrp: p ? Math.round(unitPrice(p, l.unitId, 'RETAIL')) : Math.round(l.price), gross: tt.lines[i].gross, discount: tt.lines[i].discount, tax: tt.lines[i].tax, total: tt.lines[i].total, serial: l.serial, note: l.note };
                }),
                subtotal: tt.subtotal, discount: tt.discount, tax: tt.tax, roundOff: tt.roundOff, total: tt.total, paid: tt.paid, tendered: tt.tendered, change: tt.change, due: tt.due,
                payments: tt.pays.filter(p => p.amount > 0), cashierName: ed ? ed.cashierName : (HP.session.name || HP.session.email || ''), revision: ed ? ed.revision + 1 : 0,
            };
        }
        function previewBill() {
            if (busy || !cart.lines.length) return;
            if (!readyToSave()) return;
            drawRight();
            const sale = draftSale();
            let paper;
            try { paper = HP.receipt.receipt(sale, { draft: true }); }
            catch (e) { paper = html`<div class="p-6 text-sm text-bad">${e.message}</div>`; }
            const a4 = boot.receipt && (boot.receipt.paper === 'A4' || boot.receipt.paper === 'STANDARD');
            const m = ui.modal({
                title: html`<span class="inline-flex items-center gap-2">${icon('eye', 'w-4 h-4')}${t('Bill preview')}${cart.edit ? ` · ${cart.edit.number}` : ''}</span>`,
                subtitle: t('Not saved yet: check the customer, items, prices, discount and total. Back to bill to correct anything.'), width: a4 ? 880 : 560,
                body: html`<div class="rounded-xl bg-slate-200 p-4 dark:bg-slate-800"><div class="mx-auto overflow-x-auto bg-white p-3 shadow" style="width:fit-content;max-width:100%">${paper}</div></div>`,
                footer: html`<button class="btn btn-outline me-auto" data-back>${t('Back to bill')}${kbd('Esc', 'ms-1')}</button><button class="btn btn-primary" data-final>${icon('printer')}${cart.edit ? t('Update & Print') : t('Final Print')}${touchOnly ? '' : html`<span class="kbd ms-1 !bg-white/20 !text-white !border-white/30">Enter</span>`}</button>`,
                onClose: focusSearch,
            });
            if (HP.receipt.renderCodes) try { HP.receipt.renderCodes(m.el); } catch { }
            const final = () => { m.close(); charge({ print: true }); };
            m.el.querySelector('[data-back]').addEventListener('click', () => m.close());
            m.el.querySelector('[data-final]').addEventListener('click', final);
            m.el.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); final(); } });
            setTimeout(() => m.el.querySelector('[data-final]')?.focus(), 40);
        }

        // ── Edit bill (Sales → Edit): the saved bill in the cart; Update bill saves it under the same number ──
        const leaveEditUrl = () => { if (/[?&]edit=/.test(location.search)) history.replaceState(history.state, '', '/pos'); };
        // the bill's own prices stay; line discounts are worked out again from the saved lines and the bill discount
        function cartFromSale(s, customer) {
            const c = fresh();
            c.edit = { id: s.id, number: s.number, date: s.date, cashierName: s.cashierName, revision: s.revision || 0, updatedAt: s.updatedAt, paidBefore: Number(s.paid) || 0, items: s.items.map(i => ({ productId: i.productId, baseQty: Number(i.baseQty) || 0 })) };
            c.mode = s.mode === 'CREDIT' && customer ? 'CREDIT' : 'WALKIN';
            c.customer = c.mode === 'CREDIT' ? customer : null;
            c.customerName = s.customerName || 'Walk-in Customer';
            c.priceMode = s.priceMode || 'RETAIL';
            c.discountType = s.discountType || 'AMOUNT';
            c.discountValue = Number(s.discountValue) ? String(c.discountType === 'PERCENT' ? Number(s.discountValue) : Number(s.discountValue) / 100) : '';
            c.round = Number(s.roundOff) !== 0;
            c.lines = s.items.map(i => {
                const p = byId[i.productId];
                const qty = Number(i.qty);
                const adhoc = String(i.productId).startsWith('custom-item-');
                const price = qty ? Math.round(Number(i.gross) / qty * 10000) / 10000 : Number(i.price);
                // the bill's price stays; it is marked as its own price only when it is not the product's list price
                const list = p ? unitPrice(p, i.unitId || null, c.priceMode) : null;
                // the bill keeps the tax rate it was made with (the server keeps the bill's own rate, cost and name too)
                return { key: uuid(), adhoc, productId: i.productId, name: i.name, variantLabel: i.variantLabel || '', unitId: i.unitId || null, unitName: i.unitName || '', factor: Number(i.factor) || 1, qty, price, pm: c.priceMode, taxRate: Number(i.taxRate) || 0, fixedRate: true, lineDiscount: 0, note: i.note || '', serial: i.serial || '', custom: list === null || Math.abs(Calc.round(qty * list) - Number(i.gross)) > 0, weighed: false };
            });
            // each saved line's discount = its own line discount + its share of the bill discount: take the shares off
            const opts = { discountType: c.discountType, discountValue: Number(c.discountValue) || 0, defaultRate: boot.defaultRate };
            const shares = Calc.bill(c.lines.map(l => ({ qty: l.qty, price: l.price, lineDiscount: 0, taxRate: l.taxRate, fixedRate: true })), opts).lines.map(x => x.discount);
            c.lines.forEach((l, k) => { l.lineDiscount = Math.max(Number(s.items[k].discount) - shares[k], 0); });
            const again = Calc.bill(c.lines.map(l => ({ qty: l.qty, price: l.price, lineDiscount: l.lineDiscount, taxRate: l.taxRate, fixedRate: true })), opts);
            if (again.lines.some((x, k) => x.discount !== Number(s.items[k].discount))) {
                // could not be split back: every line keeps its full saved discount, the bill discount becomes 0
                c.lines.forEach((l, k) => { l.lineDiscount = Number(s.items[k].discount) || 0; });
                c.discountType = 'AMOUNT'; c.discountValue = '';
            }
            // the discount the saved bill already gives (an edit is asked for the admin's password only when it gives more)
            c.edit.origPct = Calc.listDiscount(s.items.map(i => { const p = byId[i.productId]; return p ? Calc.round(Number(i.qty) * unitPrice(p, i.unitId || null, c.priceMode)) : Number(i.total) - Number(i.tax); }), { lines: s.items.map(i => ({ total: Number(i.total), tax: Number(i.tax) })) }).pct;
            const byMethod = {};
            for (const p of s.payments || []) byMethod[p.method] = (byMethod[p.method] || 0) + Number(p.amount);
            const pays = Object.entries(byMethod).filter(([, a]) => a > 0).slice(0, 3).map(([method, a]) => ({ method, amount: (a / 100).toFixed(2) }));
            c.payments = pays.length ? pays : [{ method: 'CASH', amount: '' }];
            return c;
        }
        async function loadEdit(id) {
            let s;
            try { s = await api.get('/api/pos/sales/' + id); } catch (e) { leaveEditUrl(); return ui.fail(e); }
            if (s.status === 'CANCELLED') { leaveEditUrl(); return ui.toast(`${s.number} ${t('is cancelled: it cannot be edited.')}`, 'error'); }
            if (Number(s.returnedTotal) > 0) { leaveEditUrl(); return ui.toast(`${s.number} ${t('has a return (credit note), so it cannot be edited. Use Sales Return.')}`, 'error'); }
            // made on another PC / on the web, or its day is closed: the server says where it can be changed
            if (s.changeBlock) { leaveEditUrl(); return ui.toast(`${s.number}: ${t(s.changeBlock)}`, 'error'); }
            let customer = null;
            if (s.customerId) {
                try { customer = (await api.get('/api/pos/customers', { q: s.customerName })).find(c => c.id === s.customerId) || null; } catch { }
                if (!customer) customer = { id: s.customerId, name: s.customerName, phone: s.customerPhone || '', group: 'RETAIL', notes: '' };
            }
            if (cart.lines.length && !(cart.edit && cart.edit.id === s.id) && !(await ui.confirm({ title: t('Replace the current cart?'), message: `${t('The cart on screen will be cleared to edit')} ${s.number}.`, ok: t('Edit bill') }))) { leaveEditUrl(); return; }
            cart = cartFromSale(s, customer);
            sel = -1; draw();
            if (cart.customer) loadLastPrices(cart.customer.id);
            ui.toast(`${t('Editing')} ${s.number}: ${t('change the bill, then Update bill')}`, 'info');
        }
        async function cancelEdit() {
            if (!cart.edit) return;
            if (!(await ui.confirm({ title: `${t('Stop editing')} ${cart.edit.number}?`, message: t('The bill stays as it was saved.'), ok: t('Cancel edit') }))) return focusSearch();
            cart = fresh(); sel = -1; leaveEditUrl(); draw(); focusSearch();
        }

        async function hold() {
            if (busy || !cart.lines.length) return; // not while the same cart is being charged
            if (cart.edit) return ui.toast(t('Update the bill or cancel the edit first.'), 'info');
            const tt = totals();
            try {
                await api.post('/api/pos/held', { label: cart.customer ? cart.customer.name : cart.customerName !== 'Walk-in Customer' ? cart.customerName : `Held ${fmt.time(new Date())}`, total: tt.total, cart });
                cart = fresh(); draw(); ui.toast('Sale held');
            } catch (e) { ui.fail(e); }
        }
        async function heldDrawer() {
            let list;
            try { list = await api.get('/api/pos/held'); } catch (err) { return ui.fail(err); }
            const d = ui.drawer({ title: 'Held Sales', body: html`<div class="eyebrow mb-3">SERVER HELD (${list.length})</div>${list.length ? html`<div class="space-y-2">${list.map(h => html`<div class="flex items-center gap-3 rounded-xl border border-line p-3"><div class="min-w-0 flex-1"><div class="font-medium truncate">${h.label || 'Held sale'}</div><div class="text-xs text-muted">${fmt.dateTime(h.createdAt)} · ${h.userName} · ${(h.cart.lines || []).length} items</div></div><div class="font-semibold">${fmt.money(h.total)}</div><button class="btn btn-sm btn-primary" data-resume="${h.id}">Resume</button><button class="btn-icon !h-8 !w-8" data-delheld="${h.id}" aria-label="Delete">${icon('trash')}</button></div>`)}</div>` : html`<div class="py-16 text-center text-sm text-muted">No held sales</div>`}` });
            d.el.addEventListener('click', async e => {
                const r = e.target.closest('[data-resume]'), x = e.target.closest('[data-delheld]');
                if (r) {
                    if (cart.lines.length && !(await ui.confirm({ title: 'Replace the current cart?', message: 'The cart on screen will be cleared.', ok: 'Resume held sale' }))) return;
                    const h = list.find(z => z.id === r.dataset.resume);
                    try { await api.del('/api/pos/held/' + h.id); cart = normalize({ ...fresh(), priceMode: undefined, ...h.cart, clientId: uuid() }); repriceAll(); d.close(); draw(); if (cart.customer) loadLastPrices(cart.customer.id); } catch (err) { ui.fail(err); }
                }
                if (x) {
                    if (!(await ui.confirm({ title: 'Delete this held sale?', message: 'Its items are thrown away. This cannot be undone.', ok: 'Delete', danger: true }))) return;
                    try { await api.del('/api/pos/held/' + x.dataset.delheld); d.close(); heldDrawer(); } catch (err) { ui.fail(err); }
                }
            });
        }
        function estimate() {
            if (!cart.lines.length) return;
            const tt = totals();
            const cu = cart.customer || {};
            const sale = { number: 'ESTIMATE', date: new Date(), customerName: cart.customer ? cart.customer.name : cart.customerName, customerPhone: cu.phone || '', customerAddress: cu.address || '', customerCity: cu.city || '', items: cart.lines.map((l, i) => ({ name: l.name, qty: l.qty, unitName: l.unitName, price: Math.round(l.price), mrp: Math.round(l.price), gross: tt.lines[i].gross, discount: tt.lines[i].discount, tax: tt.lines[i].tax, total: tt.lines[i].total, serial: l.serial })), subtotal: tt.subtotal, discount: tt.discount, tax: tt.tax, roundOff: tt.roundOff, total: tt.total, payments: [] };
            HP.receipt.printSale(sale, { estimate: true });
        }
        function newCustomer() {
            ui.formDrawer({ title: 'Add Credit Customer', subtitle: 'Quick add — full details under Parties → Customers', submit: 'Add customer',
                body: ui.grid(ui.field({ label: 'Name', name: 'name', required: true }), ui.field({ label: 'Phone', name: 'phone', half: true }), boot.canSetCreditLimit !== false ? ui.field({ label: 'Credit Limit', name: 'creditLimit', money: true, half: true, help: 'Set to 0 for unlimited credit' }) : '', ui.field({ label: 'Customer Group', name: 'group', type: 'select', options: [['RETAIL', 'Retail'], ['WHOLESALE', 'Wholesale'], ['VIP', 'VIP']], help: 'Wholesale customers get wholesale prices' })),
                async onSubmit(v, d) { const c = await api.post('/api/pos/customers', v); cart.customer = c; cart.mode = 'CREDIT'; d.close(); customerPrices(); draw(); ui.toast('Customer added'); } });
        }
        function posSettings() {
            const d = ui.drawer({ title: 'POS settings', subtitle: 'Saved on this device',
                body: html`<div class="grid grid-cols-12 gap-3">${ui.field({ name: 'wholesale', label: 'Wholesale Mode', help: 'Sell at wholesale prices (where a product has one). Wholesale customers always get them.', type: 'switch', value: P.wholesale })}${ui.field({ name: 'retail', label: 'Start in Retail / Barcode view', type: 'switch', value: P.view === 'RETAIL' })}</div>
                  <div class="mt-6 rounded-xl bg-surface-2 p-4 text-sm"><div class="font-semibold mb-1">Active taxes</div>${boot.taxes.length ? boot.taxes.map(x => html`<div class="flex justify-between"><span>${x.name}${x.combine ? ' (compound)' : ''}</span><span>${x.rate}%</span></div>`) : html`<span class="text-muted">No taxes configured.</span>`}<div class="mt-2 text-xs text-muted">Receipt layout, auto-print and copies: Administration → Settings → Receipt & POS.</div></div>` });
            d.el.addEventListener('change', () => { const v = ui.readForm(d.el); const was = P.wholesale; P.wholesale = v.wholesale; P.view = v.retail ? 'RETAIL' : 'VISUAL'; savePrefs(P); if (was !== P.wholesale) setAll(P.wholesale ? 'WHOLESALE' : 'RETAIL'); draw(); });
        }
        function taxesPopover(anchor) {
            ui.menu(anchor, boot.taxes.length ? boot.taxes.map(x => ({ label: `${x.name} — ${x.rate}%${x.combine ? ' (compound)' : ''}`, iconName: 'percent', onClick() { } })) : [{ label: 'No taxes configured. Add them in Finance → Taxes & Duties.', iconName: 'info', onClick() { } }]);
        }

        // barcode / search: Enter adds an exact code match, else the single result
        let pendingQty = null;
        const QTY = /^\s*(\d+(?:\.\d+)?)\s*[*xX×]\s*(.*)$/;
        function scan(code, fromBox) {
            const mq = String(code || '').match(QTY);
            if (mq) {
                pendingQty = Number(mq[1]);
                if (!mq[2].trim()) { ui.toast(`Next item × ${pendingQty}`, 'info'); return true; }
                code = mq[2];
            }
            const c = String(code || '').trim().toLowerCase();
            if (!c) return false;
            const hit = catalog.find(p => (p.barcode && p.barcode.toLowerCase() === c) || (p.sku && p.sku.toLowerCase() === c));
            if (hit) { pick(hit); return true; }
            const list = filtered();
            if (list.length === 1) { pick(list[0]); return true; }
            // several products match what was typed: the first is picked out; ↓ ↑ choose another, Enter adds it
            if (fromBox && list.length > 1) {
                pendingQty = null; // Enter on the picked one reads the "24*" from the box again
                hi = 0; refreshProducts();
                ui.toast(`${list.length} ${t('products match: choose with ↓ ↑ and press Enter')}`, 'info');
                return false;
            }
            // nothing added: a "24*" typed with an unknown code must not carry over to the next product tapped
            pendingQty = null;
            if (Perms.has(HP.session, 'inventory.add') && HP.inventory && /^[A-Za-z0-9\-]{4,}$/.test(String(code).trim())) {
                ui.confirm({ title: `No product with code "${code}"`, message: 'Add it as a new product now? The barcode is filled in for you.', ok: 'Add product' }).then(yes => {
                    if (yes) HP.inventory.productDrawer(null, async () => { const fresh = await api.get('/api/inventory/catalog'); catalog.length = 0; catalog.push(...fresh); for (const p of fresh) byId[p.id] = p; const hit2 = fresh.find(p => p.barcode === String(code).trim()); draw(); if (hit2) pick(hit2); }, { barcode: String(code).trim() });
                });
            } else ui.toast(`No product with code "${code}".`, 'error');
            return false;
        }

        // ── actions shared by the buttons and the keyboard ──
        function setBillPrice(v) { P.wholesale = v === 'WHOLESALE'; savePrefs(P); setAll(v); draw(); ui.toast(v === 'WHOLESALE' ? t('Wholesale prices for every item of this bill') : t('Retail prices for every item of this bill'), 'info'); }
        function setMode(v) { cart.mode = v; if (v === 'WALKIN') { cart.customer = null; customerPrices(); refreshProducts(); } drawRight(); if (v === 'CREDIT') right.querySelector('[data-cust]')?.focus(); }
        const focusBox = sel2 => { const i = right.querySelector(sel2); if (i) { i.scrollIntoView({ block: 'nearest' }); i.focus(); try { i.select(); } catch { } } };
        const focusPaid = () => focusBox(cart.split ? '[data-splitamt="CASH"]' : '[data-pamt="0"]');
        // the picked bill line: ↑ ↓ move, + − change its quantity, Delete removes it
        function moveSel(step) {
            if (!cart.lines.length) return;
            sel = sel < 0 ? (step > 0 ? 0 : cart.lines.length - 1) : Math.max(0, Math.min(cart.lines.length - 1, sel + step));
            drawRight();
            right.querySelector('[data-sel]')?.scrollIntoView({ block: 'nearest' });
        }
        function bumpSel(step) {
            if (!cart.lines.length) return;
            if (sel < 0) sel = cart.lines.length - 1;
            const l = cart.lines[sel];
            if (l.serial) return ui.toast(t('A serial / IMEI item is sold one at a time.'), 'info');
            if (step < 0 && l.qty <= 1) return ui.toast(t('Press Delete to remove the item.'), 'info');
            l.qty = Calc.q3(l.qty + step);
            draw();
        }
        function removeSel() {
            if (!cart.lines.length) return;
            if (sel < 0) sel = cart.lines.length - 1;
            cart.lines.splice(sel, 1);
            draw();
        }
        async function cancelSale() {
            if (!cart.lines.length || document.querySelector('#overlay-root .modal, #overlay-root .drawer')) return;
            await new Promise(r => setTimeout(r)); // the Esc that asked must not reach "Esc closes the top window" and shut this one
            if (cart.edit) return cancelEdit();
            if (!(await ui.confirm({ title: t('Cancel this sale?'), message: t('Every item is removed from the bill.'), ok: t('Cancel sale'), danger: true }))) return focusSearch();
            cart = fresh(); sel = -1; draw(); focusSearch();
        }

        // ── events ──
        el.addEventListener('click', async e => {
            const ln = e.target.closest('[data-line]');
            if (ln && sel !== +ln.dataset.line) { sel = +ln.dataset.line; if (!e.target.closest('button')) { drawRight(); return; } }
            const b = e.target.closest('button, [data-add]');
            if (!b) return;
            const d = b.dataset;
            if (d.add) return pick(byId[d.add]);
            if (d.custom !== undefined) return customDialog(d.custom);
            if (d.cat) { cat = d.cat; drawLeft(); return; }
            if (b.closest('[data-camscan]')) { HP.native.scan().then(code => { if (code && scan(code)) refreshProducts(); }).catch(err => ui.fail(err)); return; }
            if (b.closest('[data-seg=view]') && d.v) { P.view = d.v; savePrefs(P); drawLeft(); return; }
            if (b.closest('[data-seg=price]') && d.v) return setBillPrice(d.v);
            if (d.navtoggle !== undefined) { P.navHidden = !navHidden(); savePrefs(P); HP.shell.setNavHidden(P.navHidden); drawLeft(); return; }
            if (d.recvcust !== undefined && cart.customer) return HP.khata.receiveDialog(cart.customer, r => { cart.customer.balance = r.balance; drawRight(); });
            if (d.promcust !== undefined && cart.customer) return HP.khata.promiseDialog(cart.customer, () => ui.toast('Promise saved'));
            if (b.closest('[data-seg=mode]') && d.v) return setMode(d.v);
            if (b.closest('[data-seg=dtype]') && d.v) { cart.discountType = d.v; drawRight(); return; }
            if (d.held !== undefined) return heldDrawer();
            if (d.inc !== undefined) { const l = cart.lines[+d.inc]; if (l.serial) return; l.qty = Calc.q3(l.qty + 1); draw(); return; }
            if (d.dec !== undefined) { const l = cart.lines[+d.dec]; if (l.qty > 1) l.qty = Calc.q3(l.qty - 1); else cart.lines.splice(+d.dec, 1); draw(); return; }
            if (d.rm !== undefined) { cart.lines.splice(+d.rm, 1); draw(); return; }
            if (d.ws !== undefined) return toggleLineWholesale(+d.ws);
            if (d.w !== undefined) { const l = cart.lines[+d.w]; if (!l.serial && byId[l.productId]) weighDialog(byId[l.productId], l); return; }
            if (d.note !== undefined) return lineNote(+d.note);
            if (d.lastrate !== undefined) { const l = cart.lines[+d.lastrate]; const lp = lastPrices[`${l.productId}:${l.unitId || ''}`]; if (lp) { l.price = lp.price; l.custom = true; drawRight(); } return; }
            if (d.split !== undefined) { cart.split = !cart.split; drawRight(); return; }
            if (d.addpay !== undefined) { cart.payments.push({ method: cart.payments.some(p => p.method === 'CARD') ? 'BANK' : 'CARD', amount: '' }); drawRight(); return; }
            if (d.prm !== undefined) { cart.payments.splice(+d.prm, 1); drawRight(); return; }
            if (d.tender !== undefined) {
                const tt = totals();
                // Exact = what is still to pay after the card / bank amounts already typed (no change to give back)
                const others = cart.split ? fmt.toPaisa(cart.splitAmounts.CARD) + fmt.toPaisa(cart.splitAmounts.BANK) : cart.payments.slice(1).reduce((s, x) => s + fmt.toPaisa(x.amount), 0);
                const v = d.tender === 'exact' ? Math.max(tt.total - others, 0) : Number(d.tender);
                if (cart.split) cart.splitAmounts.CASH = (v / 100).toFixed(2); else cart.payments[0] = { method: 'CASH', amount: (v / 100).toFixed(2) };
                drawRight(); return;
            }
            if (d.charge !== undefined) return charge();
            if (d.preview !== undefined) return previewBill();
            if (d.round !== undefined) { cart.round = !cart.round; drawRight(); return; }
            if (d.canceledit !== undefined) return cancelEdit();
            if (d.hold !== undefined) return hold();
            if (d.estimate !== undefined) return estimate();
            if (d.clear !== undefined) { if (await ui.confirm({ title: 'Clear the cart?', ok: 'Clear', danger: true })) { cart = fresh(); sel = -1; draw(); } return; }
            if (d.newcust !== undefined) return newCustomer();
            if (d.settings !== undefined) return posSettings();
            if (d.taxes !== undefined) return taxesPopover(b);
        });
        el.addEventListener('input', e => {
            const d = e.target.dataset;
            if (d.search !== undefined) { q = e.target.value.replace(/^\s*\d+(\.\d+)?\s*[*xX×]\s*/, ''); hi = -1; clearTimeout(searchTimer); searchTimer = setTimeout(refreshProducts, 120); return; }
            if (d.cname !== undefined) { cart.customerName = e.target.value; return; }
            if (d.disc !== undefined) { cart.discountValue = e.target.value; updateTotalsOnly(); return; }
            if (d.pamt !== undefined) { cart.payments[+d.pamt].amount = e.target.value; updateTotalsOnly(); return; }
            if (d.splitamt !== undefined) { cart.splitAmounts[d.splitamt] = e.target.value; updateTotalsOnly(); }
        });
        el.addEventListener('change', e => { if (e.target.dataset.pmethod !== undefined) { cart.payments[+e.target.dataset.pmethod].method = e.target.value; drawRight(); } });
        // search box: ↓ ↑ walk through the results, Enter adds the one picked (or the scanned / typed code), Esc clears.
        // With the box empty, ↑ ↓ pick a line of the bill, + − change its quantity, Delete removes it, Esc cancels the sale.
        // Enter in the Discount box goes to the Paid box; Enter in the Paid box completes the sale.
        el.addEventListener('keydown', e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) return; // Ctrl + Enter: complete the sale (below)
            if (e.key === 'Enter' && e.target.matches('[data-pamt], [data-splitamt]')) { e.preventDefault(); charge(); return; }
            if (e.key === 'Enter' && e.target.matches('[data-disc]')) { e.preventDefault(); focusPaid(); return; }
            if (!e.target.matches('[data-search]')) return;
            if (document.querySelector('#overlay-root .modal, #overlay-root .drawer')) return; // a window is open in front: its keys are its own
            const box = e.target;
            const empty = !box.value.trim();
            const clear = () => { clearTimeout(searchTimer); q = ''; hi = -1; box.value = ''; refreshProducts(); };
            if (empty && cart.lines.length) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveSel(e.key === 'ArrowDown' ? 1 : -1); return; }
                if (e.key === '+' || e.key === '-') { e.preventDefault(); bumpSel(e.key === '+' ? 1 : -1); return; }
                if (e.key === 'Delete') { e.preventDefault(); removeSel(); return; }
                if (e.key === 'Escape' && hi < 0) { e.preventDefault(); pendingQty = null; cancelSale(); return; }
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                clearTimeout(searchTimer);
                const list = filtered();
                if (!list.length) return;
                e.preventDefault();
                hi = hi < 0 ? 0 : Math.max(0, Math.min(list.length - 1, hi + (e.key === 'ArrowDown' ? 1 : -1)));
                refreshProducts();
                left.querySelector('[data-hi]')?.scrollIntoView({ block: 'nearest' });
                return;
            }
            if (e.key === 'Escape') { pendingQty = null; if (q || hi >= 0) { e.preventDefault(); clear(); } return; }
            if (e.key !== 'Enter') return;
            e.preventDefault();
            const list = filtered();
            if (hi >= 0 && list[hi]) {
                const mq = box.value.match(QTY);
                pendingQty = mq ? Number(mq[1]) : null;
                const p = list[hi];
                clear(); pick(p); return;
            }
            if (scan(box.value, true)) clear();
        });
        // re-render the right panel while typing amounts without losing the cursor
        function updateTotalsOnly() {
            const focus = document.activeElement;
            const key = focus && Object.keys(focus.dataset || {})[0], val = focus && focus.dataset[key];
            const pos = focus && focus.selectionStart;
            drawRight();
            if (key) { const again = right.querySelector(`[data-${key.replace(/[A-Z]/g, m => '-' + m.toLowerCase())}="${val}"]`) || right.querySelector(`[data-${key}]`); if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { } } }
        }
        // keyboard: F1 search · F2 retail / wholesale · F3 walk-in / credit · F4 hold · F5 held sales · F8 discount · F9 paid ·
        // F6 preview bill · F10 estimate · F12 or Ctrl + Enter complete the sale. A hardware scanner typing fast anywhere adds the product.
        let buf = '', last = 0, searchTimer = null;
        const FKEYS = new Set(['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F8', 'F9', 'F10', 'F12']);
        const onKey = e => {
            if (!document.body.contains(el)) return;
            const overlay = document.querySelector('#overlay-root .modal, #overlay-root .drawer');
            const complete = e.key === 'Enter' && (e.ctrlKey || e.metaKey);
            if (FKEYS.has(e.key) || complete) {
                e.preventDefault(); // F5 must not reload the page, F10 not open the menu, F12 not open the developer tools
                // a window (customer form, weighing, receipt …) is open: the keys must not act on the sale behind it
                if (overlay || e.repeat) return;
                if (e.key === 'F1') left.querySelector('[data-search]')?.focus();
                else if (e.key === 'F2') setBillPrice(billMode() === 'WHOLESALE' ? 'RETAIL' : 'WHOLESALE');
                else if (e.key === 'F3') setMode(cart.mode === 'CREDIT' ? 'WALKIN' : 'CREDIT');
                else if (e.key === 'F4') hold();
                else if (e.key === 'F5') heldDrawer();
                else if (e.key === 'F6') previewBill();
                else if (e.key === 'F8') focusBox('[data-disc]');
                else if (e.key === 'F9') focusPaid();
                else if (e.key === 'F10') estimate();
                else charge(); // F12, Ctrl + Enter
                return;
            }
            const typing = e.target.matches && e.target.matches('input, textarea, select');
            if (overlay) return;
            const now = Date.now();
            // not in a box (e.g. after a click on the bill): ↑ ↓ + − Delete act on the picked bill line, Esc cancels the sale
            // (a "-" inside a code a scanner is typing fast stays part of the code)
            if (!typing && cart.lines.length && !e.ctrlKey && !e.metaKey && !e.altKey) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveSel(e.key === 'ArrowDown' ? 1 : -1); return; }
                if ((e.key === '+' || e.key === '-') && now - last > 80) { e.preventDefault(); bumpSel(e.key === '+' ? 1 : -1); return; }
                if (e.key === 'Delete') { e.preventDefault(); removeSel(); return; }
                if (e.key === 'Escape') { e.preventDefault(); cancelSale(); return; }
            }
            if (typing) return;
            if (e.key === 'Enter') { if (buf.length >= 4 && now - last < 80) { e.preventDefault(); scan(buf); } buf = ''; return; }
            if (e.key.length === 1) { buf = now - last > 80 ? e.key : buf + e.key; last = now; }
        };
        document.addEventListener('keydown', onKey);
        draw();
        if (cart.customer) loadLastPrices(cart.customer.id);
        if (query && query.edit) loadEdit(String(query.edit));
        setTimeout(() => left.querySelector('[data-search]')?.focus(), 50);
        return () => { document.removeEventListener('keydown', onKey); clearTimeout(searchTimer); if (HP.shell.setNavHidden) HP.shell.setNavHidden(false); if (seen) seen.disconnect(); if (custAc) custAc.destroy(); posDraft = cart.lines.length ? cart : null; };
    },
});
