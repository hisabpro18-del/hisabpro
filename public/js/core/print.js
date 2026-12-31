// Receipts and invoices: 80 / 58 mm thermal or A4, following the shop's Receipt & POS settings. The shop's own name, logo,
// address and NTN are printed (each client sees and prints its own business name, e.g. "Minha traders").
(function () {
    'use strict';
    const { html, raw } = HP;
    const S = () => (HP.session && HP.session.settings) || {};

    // after markup lands in the print root (or a preview), draw barcodes and QR codes
    function renderCodes(root) {
        root.querySelectorAll('svg[data-barcode]').forEach(svg => { try { window.JsBarcode(svg, svg.dataset.barcode, { format: 'CODE128', height: 36, width: 1.4, displayValue: false, margin: 0 }); } catch { } });
        root.querySelectorAll('[data-qr]').forEach(el => {
            try { const q = window.qrcode(0, 'M'); q.addData(el.dataset.qr); q.make(); el.innerHTML = q.createSvgTag({ cellSize: Number(el.dataset.qrCell) || 3, margin: Number(el.dataset.qrMargin) || 0 }); } catch { }
        });
    }
    HP.ui.afterPrintRender = renderCodes;

    // what the bill is: a saved bill, an estimate, a bill preview (POS → Preview Bill, not saved yet), an edited bill, a
    // cancelled bill. "TAX INVOICE" only while the shop prints its Tax ID / NTN (Receipt & POS → Show Tax ID): with it
    // switched off the slip says INVOICE and shows no tax number anywhere.
    function docOf(sale, opts, r, c) {
        const draft = !!opts.draft;
        const cancelled = !draft && (sale.status === 'CANCELLED' || !!sale.cancelledAt);
        return {
            draft, cancelled,
            title: draft ? 'BILL PREVIEW' : opts.estimate ? 'ESTIMATE / QUOTATION' : r.showTaxId === false ? 'INVOICE' : 'TAX INVOICE',
            number: draft ? '—' : sale.number,
            revised: !draft && Number(sale.revision) > 0 ? `Revised (edit ${Number(sale.revision)})` : '',
            ntn: r.showTaxId !== false && c.taxId ? c.taxId : '',
            codes: !draft && !opts.estimate, // barcode / QR codes: never on a preview or an estimate
        };
    }

    // sale: as returned by /api/pos/sales (money in paisa); opts: { estimate, draft, copyLabel, paper: 'A4' | 'A5' | 'THERMAL'
    // (A5 = half an A4 sheet, upright: the A4 layout on the smaller page, for bills too long for a slip)
    // (else the shop's Receipt & POS → paper) }
    function receipt(sale, opts = {}) {
        const st = S();
        const r = { ...(st.receipt || {}) }, c = st.company || {}, n = st.numbering || {};
        const m = v => HP.fmt.money(v, { noSym: true });
        const a4 = opts.paper ? opts.paper === 'A4' || opts.paper === 'A5' : shopA4(r);
        if (opts.paper) r.width = opts.paper === 'A5' ? 'A5' : opts.paper === 'A4' && r.width === 'A5' ? 'A4' : r.width; // Print A5 / Print A4 for this bill
        const width = a4 ? 'a4' : r.width === '58' ? 'w58' : 'w80';
        const items = sale.items || [];
        const totalQty = items.reduce((s, i) => s + Number(i.qty || 0), 0);
        const savings = items.reduce((s, i) => s + Math.max(0, Number(i.mrp || 0) * Number(i.qty || 0) - Number(i.total || 0)), 0);
        const pay = (sale.payments || []);
        const shopName = c.name || (HP.session.tenant && HP.session.tenant.name) || '';
        const doc = docOf(sale, opts, r, c);
        const title = doc.title;
        const brand = r.brandColor || '#4f46e5';
        const font = a4 ? `font-family:${r.font || 'Inter'}, Arial, sans-serif;` : '';

        if (a4 && r.a4Layout === 'CLASSIC') return a4Classic(sale, opts, { r, c, n, m, shopName, items, doc });
        if (a4) {
            return html`<div class="receipt a4 modern ${r.width === 'A5' ? 'pg-a5' : ''}" style="${font}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;border-top:6px solid ${brand};padding-top:12px">
                <div style="display:flex;gap:12px;align-items:center">${r.showLogo && c.logo ? html`<img src="${logoSrc(c.logo)}" style="height:64px;max-width:120px;object-fit:contain" alt="">` : ''}
                  <div><div style="font-size:22px;font-weight:700">${shopName}</div><div>${c.address || ''}</div><div>${c.phone ? 'Tel: ' + c.phone : ''}${c.email ? ' · ' + c.email : ''}</div>${doc.ntn ? html`<div>NTN: ${doc.ntn}</div>` : ''}</div></div>
                <div style="text-align:right"><div style="font-size:20px;font-weight:700;color:${brand}">${title}</div>${opts.estimate ? '' : html`<div>Invoice # <b>${doc.number}</b></div>`}${doc.revised ? html`<div>${doc.revised}</div>` : ''}<div>Date: ${HP.fmt.dateTime(sale.date || new Date())}</div>${opts.copyLabel ? html`<div>${opts.copyLabel}</div>` : ''}${a4Mark(doc, sale)}</div></div>
              ${r.showCustomer ? html`<div style="margin:14px 0;padding:10px;background:#f8fafc;border-radius:6px"><b>Bill to:</b> ${sale.customerName || 'Walk-in Customer'}</div>` : ''}
              <table style="width:100%;border-collapse:collapse;margin-top:8px"><thead><tr style="background:${brand};color:#fff"><th style="text-align:left;padding:6px">#</th><th style="text-align:left;padding:6px">Item</th><th style="text-align:right;padding:6px">Qty</th><th style="text-align:right;padding:6px">Rate</th><th style="text-align:right;padding:6px">Amount</th></tr></thead>
                <tbody>${items.map((i, k) => html`<tr style="border-bottom:1px solid #e5e7eb"><td style="padding:6px">${k + 1}</td><td style="padding:6px">${i.name}${i.serial ? html`<div style="font-size:11px;color:#555">S/N ${i.serial}</div>` : ''}</td><td style="text-align:right;padding:6px">${HP.fmt.qty(i.qty)} ${i.unitName || ''}</td><td style="text-align:right;padding:6px">${m(i.price)}</td><td style="text-align:right;padding:6px">${m(i.total)}</td></tr>`)}</tbody></table>
              <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-top:12px;gap:24px">
                <div style="flex:1">${r.amountInWords ? html`<div><b>Amount in words:</b> ${Calc.words(sale.total)}</div>` : ''}${r.showBank && r.bankDetails ? html`<div style="margin-top:8px;white-space:pre-line"><b>Bank details:</b>\n${r.bankDetails}</div>` : ''}${r.showTerms && n.terms ? html`<div style="margin-top:8px;font-size:11px;color:#555">${n.terms}</div>` : ''}</div>
                <table style="min-width:260px">${totalsRows(sale, m, savings, r)}</table></div>
              <div class="a4-foot" style="display:flex;justify-content:space-between;align-items:flex-end;margin-top:24px">${doc.codes ? html`<svg data-barcode="${sale.number}"></svg>` : html`<span></span>`}${doc.codes ? a4Qr(sale, c, r) : ''}${r.showSignature ? html`<div style="border-top:1px solid #000;width:180px;text-align:center;padding-top:4px">Authorised signature</div>` : ''}</div>
              <div style="text-align:center;margin-top:16px">${n.footer || ''}</div></div>`;
        }
        // the logo is a block centred with margins: the app's base styles make every <img> a block, so text-align alone
        // left it at the left edge of the paper. Width and height stay automatic, so it is never stretched.
        // (the thermal receipt prints one QR code: the WhatsApp one when the shop has a WhatsApp number, else Scan & Pay)
        const size = thermalSize(r);
        const cols = r.itemLayout === 'COLUMNS'; // Receipt & POS → Thermal bill layout
        return html`<div class="receipt ${width}${cols ? ' cols' : ''}${fontClass(r)}${r.darkText === true && r.boldText !== true ? ' dark' : ''}" style="padding:4px;${thermalStyle(r)}${cols ? `;font-family:${COLS_FONT}` : ''}">
            ${r.showLogo && c.logo ? thermalLogo(c.logo, r, cols) : ''}
            ${nameLine(r, c, shopName, size)}
            ${c.address ? html`<div style="text-align:center">${c.address}</div>` : ''}${c.phone ? html`<div style="text-align:center">Tel: ${c.phone}</div>` : ''}${doc.ntn ? html`<div style="text-align:center">NTN: ${doc.ntn}</div>` : ''}
            <div style="text-align:center;font-weight:700;margin-top:4px">${title}</div>${thermalMark(doc, sale)}
            <hr>${r.showCashier ? html`<div style="display:flex;justify-content:space-between"><span>Cashier</span><span>${sale.cashierName || (HP.session && HP.session.name) || ''}</span></div>` : ''}
            ${opts.estimate ? '' : html`<div style="display:flex;justify-content:space-between"><span>Bill No</span><b>${doc.number}</b></div>${doc.revised ? html`<div style="text-align:right">${doc.revised}</div>` : ''}`}
            <div style="display:flex;justify-content:space-between"><span>Date</span><span>${HP.fmt.date(sale.date || new Date())}</span></div>
            <div style="display:flex;justify-content:space-between"><span>Time</span><span>${HP.fmt.time(sale.date || new Date())}</span></div>
            ${r.showCustomer ? html`<div style="display:flex;justify-content:space-between"><span>Customer</span><span>${sale.customerName || 'Walk-in Customer'}</span></div>` : ''}
            ${opts.copyLabel ? html`<div style="text-align:center">${opts.copyLabel}</div>` : ''}
            ${cols ? html`<hr>${itemColumns(items, m, size, width, r.boldText === true)}` : html`<hr><div style="display:flex;justify-content:space-between;font-weight:700"><span>Qty | Rate</span><span>Amount</span></div><hr>
            ${items.map((i, k) => html`<div style="font-weight:700;font-size:${size + 1}px;margin-top:3px">${k + 1}. ${i.name}${i.serial ? html` <span style="font-size:${size}px">(S/N ${i.serial})</span>` : ''}</div><div style="display:flex;justify-content:space-between;padding-left:10px"><span>${HP.fmt.qty(i.qty)}${i.unitName ? ' ' + i.unitName : ''} | ${m(i.price)}</span><span>${m(i.total)}</span></div>`)}`}
            <hr><div style="display:flex;justify-content:space-between"><span>Total Item: ${items.length}</span><span>Total Qty: ${HP.fmt.qty(totalQty)}</span></div><hr>
            <table class="tot" style="width:100%">${totalsRows(sale, m, savings, r)}</table>
            ${r.amountInWords ? html`<hr><div><b>Amount in Words:</b> ${Calc.words(sale.total)}</div>` : ''}
            ${!opts.estimate && pay.length ? html`<hr>${pay.map(p => html`<div style="display:flex;justify-content:space-between"><span>${p.method === 'CASH' ? 'Cash Received' : p.method === 'CARD' ? 'Card' : 'Bank'}</span><span>${m(p.method === 'CASH' ? Number(p.amount) + Number(sale.change || 0) : p.amount)}</span></div>`)}${Number(sale.change) ? html`<div style="display:flex;justify-content:space-between"><span>Change</span><span>${m(sale.change)}</span></div>` : ''}` : ''}
            ${r.showBank && r.bankDetails ? html`<hr><div style="white-space:pre-line">${r.bankDetails}</div>` : ''}
            ${r.showTerms && n.terms ? html`<hr><div style="text-align:center">Terms & Conditions</div><div style="text-align:center">${n.terms}</div>` : ''}
            ${doc.codes && r.showBarcode ? html`<div style="text-align:center;margin-top:8px"><svg data-barcode="${sale.number}" style="display:block;margin:0 auto;max-width:100%"></svg><div>${sale.number}</div></div>` : ''}
            ${doc.codes && r.showQr && !whatsappBlock(c, r) ? html`<div style="display:flex;justify-content:center;margin-top:6px" data-qr="${qrPayload(sale, c, r)}"></div>` : ''}
            ${r.showSignature ? html`<div style="margin-top:24px;border-top:1px solid #000;text-align:center">Signature</div>` : ''}
            <div style="text-align:center;margin-top:6px">${n.footer || 'Thank you for shopping with us!'}</div>
            ${doc.draft ? '' : whatsappBlock(c, r)}</div>`;
    }

    // under the title: a bill preview says it is not saved; a cancelled bill says so in a box (with the reason)
    const thermalMark = (doc, sale) => (doc.draft ? html`<div style="text-align:center">(Not saved)</div>`
        : doc.cancelled ? html`<div style="text-align:center;font-weight:700;border:2px solid #000;margin:4px 0 0;padding:1px 0">CANCELLED</div>${sale.cancelReason ? html`<div style="text-align:center">${sale.cancelReason}</div>` : ''}` : '');
    // (A4 Classic is black and white like the rest of that layout; Modern marks a cancelled bill in red)
    const a4Mark = (doc, sale, ink = '#b91c1c') => (doc.draft ? html`<div style="margin-top:4px;font-weight:700;font-size:12px">Not saved</div>`
        : doc.cancelled ? html`<div style="display:inline-block;margin-top:6px;border:2px solid ${ink};color:${ink};font-weight:700;padding:2px 10px;letter-spacing:1px">CANCELLED</div>${sale.cancelReason ? html`<div style="font-size:11px;font-weight:400">${sale.cancelReason}</div>` : ''}` : '');

    // the shop's WhatsApp number in the form a wa.me link needs (923001234567), or '' when none is set
    function waDigits(c) {
        const raw = String((c || {}).whatsapp || '').trim();
        if (!raw) return '';
        const pk = HP.wa && HP.wa.number(raw);
        if (pk) return pk;
        if (!/^\s*(\+|00)/.test(raw)) return ''; // without a country code wa.me cannot open the chat
        const d = raw.replace(/\D/g, '').replace(/^00/, '');
        return d.length >= 10 && d.length <= 15 ? d : '';
    }
    // A4 bill QR: the shop's WhatsApp chat when Company Profile has a WhatsApp number (the same code as the thermal slip,
    // which any phone camera opens), else the Scan & Pay code when Show QR is on. A white border of 4 squares round it:
    // phone cameras need that quiet zone to find a code (2026-12-14: shops said the A4 code did not scan).
    function a4Qr(sale, c, r) {
        const n = r.showWhatsappQr === false ? '' : waDigits(c);
        if (n) return html`<div style="text-align:center;font-size:11px"><div data-qr="https://wa.me/${n}" data-qr-cell="4" data-qr-margin="4"></div><div>Scan to contact us on WhatsApp</div><div>+${n}</div></div>`;
        return r.showQr ? html`<div data-qr="${qrPayload(sale, c, r)}" data-qr-cell="3" data-qr-margin="4"></div>` : '';
    }
    // bottom of a thermal receipt: a QR code that opens a WhatsApp chat with the shop (scanned with any phone camera)
    function whatsappBlock(c, r) {
        const n = r.showWhatsappQr === false ? '' : waDigits(c);
        if (!n) return '';
        return html`<div style="text-align:center;margin-top:8px">Scan to contact us on WhatsApp</div>
            <div style="display:flex;justify-content:center;margin-top:4px" data-qr="https://wa.me/${n}" data-qr-cell="4"></div>
            <div style="text-align:center;margin-top:2px">WhatsApp: +${n}</div>`;
    }

    // ── the shop logo ──
    // Most logo files have a wide empty (white or see-through) border around the picture: printed as it is, the logo came
    // out small with a big gap under it. The border is cut off once per logo (kept in memory), so the picture itself fills
    // the space. The first receipt after start may still use the uncut file while it is being cut (a few milliseconds).
    const cut = new Map(); // original data URL → cut data URL ('' while cutting); only the current logo is kept
    const inked = new Set(); // logos that loaded and have a picture in them (Print Shop Name may then be left out)
    // (a little white is kept around the picture: 6 px above it, 4 px to the shop name)
    function trimLogo(src) {
        if (!src || cut.has(src)) return;
        cut.clear(); inked.clear(); // a new logo replaces the old one
        cut.set(src, '');
        const same = () => cut.set(src, src);
        const img = new Image();
        img.onload = () => {
            try {
                const w = img.naturalWidth, h = img.naturalHeight;
                const c = document.createElement('canvas'); c.width = w; c.height = h;
                const g = c.getContext('2d'); g.drawImage(img, 0, 0);
                const d = g.getImageData(0, 0, w, h).data;
                let x0 = w, y0 = h, x1 = -1, y1 = -1;
                for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                    const i = (y * w + x) * 4;
                    // ink = not see-through and not (near) white
                    if (d[i + 3] > 24 && (d[i] < 232 || d[i + 1] < 232 || d[i + 2] < 232)) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
                }
                if (x1 < 0) return void same();
                x0 = Math.max(0, x0 - 2); y0 = Math.max(0, y0 - 2); x1 = Math.min(w - 1, x1 + 2); y1 = Math.min(h - 1, y1 + 2);
                const W = x1 - x0 + 1, H = y1 - y0 + 1;
                const o = document.createElement('canvas'); o.width = W; o.height = H;
                const og = o.getContext('2d');
                og.fillStyle = '#fff'; og.fillRect(0, 0, W, H); // see-through → white paper
                og.drawImage(c, x0, y0, W, H, 0, 0, W, H);
                // only the empty border is cut: the picture itself stays exactly as the shop made it
                cut.set(src, W >= w - 4 && H >= h - 4 ? src : o.toDataURL('image/png'));
                inked.add(src);
            } catch { same(); }
        };
        img.onerror = same;
        img.src = src;
    }
    const logoSrc = src => { if (!cut.has(src)) trimLogo(src); return cut.get(src) || src; };
    // start cutting before the first receipt (POS and Sales call it when they open)
    const warm = () => { const c = S().company || {}; if (c.logo) trimLogo(c.logo); };
    // Receipt & POS → Logo size on thermal receipts: [most height in px, most width of the slip]
    const LOGO = { S: [52, '45%'], M: [80, '65%'], L: [110, '90%'] };
    // the logo is stretched to that width (a small file grows too) and kept in shape: when that would make it taller than
    // the most height, it is drawn as tall as allowed, centred
    // (tight: the Columns layout keeps the shop name close under the logo)
    const thermalLogo = (logo, r, tight) => { const [h, w] = LOGO[r.logoSize] || LOGO.M; return html`<img src="${logoSrc(logo)}" style="display:block;margin:${tight ? '2px auto 0' : '6px auto 4px'};width:${w};height:auto;max-height:${h}px;object-fit:contain" alt="">`; };

    // the shop name under the logo; left out when Print Shop Name is off and the logo (which shows the name) is printed
    // (a logo that did not load, has nothing in it, or is still being read: the name is printed anyway)
    const nameLine = (r, c, name, size) => (r.showShopName === false && r.showLogo && c.logo && inked.has(c.logo) ? '' : html`<div style="text-align:center;font-weight:700;font-size:${size + 2}px">${name}</div>`);

    // thermal text: thin with the product names bold, or every line bold; its size (Receipt & POS; 12 px by default)
    const thermalSize = r => Math.min(14, Math.max(12, Number(r.textSize) || 12));
    const thermalStyle = r => `font-size:${thermalSize(r)}px;font-weight:${r.boldText === true ? 700 : 400}`;
    const fontClass = r => (r.thermalFont === 'TYPEWRITER' ? ' typewriter' : ''); // Receipt & POS → Thermal font
    const shopA4 = r => r.paper === 'A4' || r.paper === 'STANDARD';
    const shopPaper = r => (shopA4(r) ? (r.width === 'A5' ? 'A5' : 'A4') : 'THERMAL');

    // ── Thermal bill layout "Columns" ──
    // Every product the same way, so a customer can read each one: its name on a line of its own in thin letters (never cut,
    // never "…"; a long name gets smaller letters, down to 2 px under the slip's size, before it would wrap), and under it
    // Qty | Rate | Amount in columns that line up down the bill, only the amount in bold (shop owner's ask, 2026-12-09:
    // bold names took the room and mixed the bill up; thin names, bold amounts and totals).
    const COLS_FONT = 'Arial, Helvetica, sans-serif'; // narrower than the classic monospace, so more of a name fits
    let measurer = null;
    const textW = (s, font) => { if (!measurer) measurer = document.createElement('canvas').getContext('2d'); measurer.font = font; return measurer.measureText(String(s)).width; };
    function itemColumns(items, m, size, width, boldAll) {
        const room = (width === 'w58' ? 54 : 72) * 96 / 25.4 - 8; // the slip (54 / 72 mm) less its 4 px padding each side
        const thin = boldAll ? 700 : 400;
        const font = (w, px = size) => `${w} ${px}px ${COLS_FONT}`;
        const qtyOf = i => `${HP.fmt.qty(i.qty)}${i.unitName ? ' ' + i.unitName : ''}`;
        const nameOf = (i, k) => `${k + 1}. ${i.name}${i.serial ? ` (S/N ${i.serial})` : ''}`;
        const GAP = 8, MIN = Math.max(9, size - 2);
        // a money column whose every value is whole rupees leaves out the ".00"
        const money = vals => (vals.every(v => Number(v) % 100 === 0) ? v => HP.fmt.money(v, { noSym: true, whole: true }) : m);
        const mr = money(items.map(i => i.price)), ma = money(items.map(i => i.total));
        const colW = (head, vals, w) => Math.ceil(Math.max(textW(head, font(700)), ...vals.map(v => textW(v, font(w))))) + GAP;
        const wq = colW('Qty', items.map(qtyOf), thin), wr = colW('Rate', items.map(i => mr(i.price)), thin), wa = colW('Amount', items.map(i => ma(i.total)), 700);
        // the biggest letters (at most the slip's size) at which the whole name fits on the line
        const fit = text => { const full = textW(text, font(thin)); return full <= room - 1 ? size : Math.floor(size * (room - 1) / full * 10) / 10; };
        const num = (v, b) => html`<td style="text-align:right;white-space:nowrap;padding-bottom:4px;${b ? 'font-weight:700' : ''}">${v}</td>`;
        const rows = items.map((i, k) => {
            const name = nameOf(i, k), px = fit(name);
            return html`<tr><td colspan="4" style="padding-top:3px;${px >= MIN ? `white-space:nowrap;font-size:${px}px` : `font-size:${MIN}px`}">${name}</td></tr>
              <tr><td></td>${num(qtyOf(i))}${num(mr(i.price))}${num(ma(i.total), true)}</tr>`;
        });
        return html`<table style="width:100%;border-collapse:collapse;table-layout:fixed"><colgroup><col><col style="width:${wq}px"><col style="width:${wr}px"><col style="width:${wa}px"></colgroup>
            <thead><tr style="font-weight:700"><td style="border-bottom:1px solid #000;padding-bottom:2px">Item</td><td style="text-align:right;border-bottom:1px solid #000">Qty</td><td style="text-align:right;border-bottom:1px solid #000">Rate</td><td style="text-align:right;border-bottom:1px solid #000">Amount</td></tr></thead>
            <tbody>${rows}</tbody></table>`;
    }

    function totalsRows(sale, m, savings, r) {
        const row = (l, v, b) => html`<tr><td style="${b ? 'font-weight:700' : ''}">${l}</td><td style="text-align:right;${b ? 'font-weight:700' : ''}">${v}</td></tr>`;
        return html`${row('Bill Amount', m(sale.subtotal))}${Number(sale.discount) ? row('Discount', '-' + m(sale.discount)) : ''}${Number(sale.tax) ? row('Tax', m(sale.tax)) : ''}${roundRow(sale, m, row)}
          ${row('Net Payable', m(sale.total), true)}${Number(sale.paid) && Number(sale.due) ? row('Paid', m(sale.paid)) : ''}${Number(sale.due) ? row('Due (Udhar)', m(sale.due), true) : ''}
          ${r.showSavings && savings > 0 ? row('You saved', m(savings)) : ''}
          ${r.showPrevBalance && sale.customerId && sale.customerBalance !== undefined ? html`${row('Previous Balance', m(Number(sale.customerBalance) - Number(sale.due || 0)))}${row('Current Balance', m(sale.customerBalance), true)}` : ''}`;
    }
    // POS → Round off: the bill taken down to a round figure; the difference shows just above the amount to pay
    const roundText = (v, m) => (Number(v) < 0 ? '-' + m(-Number(v)) : m(v));
    const roundRow = (sale, m, row) => (Number(sale.roundOff) ? row('Round Off', roundText(sale.roundOff, m)) : '');
    // ── A4 invoice layout "Classic" (Receipt & POS → A4 invoice layout) ──
    // Black and white like a distributor's bill: the shop at the top, Bill to on the left and the invoice number, date and
    // salesman on the right, a ruled table (CTN | Pcs when every line is in cartons or pieces, else Qty | Unit) with each
    // line's discount, and the totals with the amount in words at the foot of the page.
    const CTN = /^(ctn|ctns|carton|cartons)$/i, PCS = /^(pc|pcs|piece|pieces|no|nos)?$/i;
    function a4Classic(sale, opts, { r, c, n, m, shopName, items, doc }) {
        const B = 'border:1px solid #000;padding:4px 6px', H = `${B};font-weight:700;text-align:center;background:#fff`;
        const unit = i => String(i.unitName || '').trim();
        const split = items.length > 0 && items.every(i => CTN.test(unit(i)) || PCS.test(unit(i)));
        const gross = i => (i.gross !== undefined && i.gross !== null ? Number(i.gross) : Math.round(Number(i.qty || 0) * Number(i.price || 0)));
        const disc = i => (i.discount !== undefined && i.discount !== null ? Number(i.discount) : Math.max(0, gross(i) - Number(i.total || 0) + Number(i.tax || 0)));
        const pct = i => { const g = gross(i), d = disc(i); return g > 0 && d > 0 ? String(Math.round(d / g * 10000) / 100) : ''; };
        const tax = items.some(i => Number(i.tax));
        const q = v => HP.fmt.qty(v);
        const sumGross = items.reduce((t, i) => t + gross(i), 0), sumDisc = items.reduce((t, i) => t + disc(i), 0);
        const num = (v, extra = '') => html`<td style="${B};text-align:right;white-space:nowrap;${extra}">${v}</td>`;
        const who = sale.customerName || 'Walk-in Customer';
        const rows = items.map((i, k) => html`<tr>
            <td style="${B};text-align:center">${k + 1}</td>
            ${split ? html`${num(CTN.test(unit(i)) ? q(i.qty) : '')}${num(CTN.test(unit(i)) ? '' : q(i.qty))}` : html`${num(q(i.qty))}<td style="${B}">${unit(i)}</td>`}
            <td style="${B}">${i.name}${i.serial ? html` <span style="font-size:10px">(S/N ${i.serial})</span>` : ''}</td>
            ${num(m(i.price))}${num(pct(i))}${num(m(disc(i)))}${tax ? num(m(i.tax || 0)) : ''}${num(m(i.total), 'font-weight:700')}</tr>`);
        const cell = (label, v, big) => html`<div style="text-align:center;min-width:90px"><div style="font-size:11px">${label}</div><div style="font-weight:700;${big ? 'font-size:18px' : 'font-size:13px'}">${v}</div></div>`;
        const kv = (k, v) => html`<tr><td style="padding:1px 10px 1px 0">${k}</td><td style="text-align:right;font-weight:700">${v}</td></tr>`;
        const bal = r.showPrevBalance && sale.customerId && sale.customerBalance !== undefined;
        const me = (HP.session && (HP.session.name || (HP.session.user && HP.session.user.name))) || '';
        return html`<div class="receipt a4 classic ${r.width === 'A5' ? 'pg-a5' : ''}" style="font-family:Arial, Helvetica, 'HP Urdu', sans-serif;font-size:12px;color:#000">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px">
            <div>${r.showLogo && c.logo ? html`<img src="${logoSrc(c.logo)}" style="height:70px;max-width:160px;object-fit:contain" alt="">` : ''}</div>
            <div style="text-align:right"><div style="font-size:24px;font-weight:700">${shopName}</div>${c.address ? html`<div>${c.address}</div>` : ''}${c.phone ? html`<div>Phone: ${c.phone}</div>` : ''}${c.whatsapp ? html`<div>WhatsApp: ${c.whatsapp}</div>` : ''}${doc.ntn ? html`<div>NTN: ${doc.ntn}</div>` : ''}</div></div>
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:24px;margin-top:14px">
            <div>${r.showCustomer !== false ? html`<div style="font-size:11px">Bill to</div><div style="font-size:14px;font-weight:700;text-transform:uppercase">${who}</div>${sale.customerAddress ? html`<div>${sale.customerAddress}</div>` : ''}${sale.customerCity ? html`<div>City: ${sale.customerCity}</div>` : ''}${sale.customerPhone ? html`<div>Phone #: ${sale.customerPhone}</div>` : ''}` : ''}</div>
            <table style="border-collapse:collapse">${opts.estimate ? '' : kv('Invoice #:', doc.number)}${doc.revised ? kv('', doc.revised) : ''}${kv('Invoice Date:', HP.fmt.date(sale.date || new Date()))}${kv('Time:', HP.fmt.time(sale.date || new Date()))}${sale.cashierName || me ? kv('Salesman:', sale.cashierName || me) : ''}${opts.copyLabel ? kv('', opts.copyLabel) : ''}</table></div>
          <div style="text-align:center;font-size:20px;font-weight:700;margin:8px 0 6px">${doc.draft ? 'Bill Preview' : opts.estimate ? 'Estimate / Quotation' : 'Invoice'}${doc.draft || doc.cancelled ? html`<div>${a4Mark(doc, sale, '#000')}</div>` : ''}</div>
          <table style="width:100%;border-collapse:collapse">
            <thead><tr><th style="${H};width:32px" rowspan="2">Sr</th>${split ? html`<th style="${H};width:48px" rowspan="2">CTN</th><th style="${H};width:48px" rowspan="2">Pcs</th>` : html`<th style="${H};width:56px" rowspan="2">Qty</th><th style="${H};width:52px" rowspan="2">Unit</th>`}
              <th style="${H};text-align:left" rowspan="2">Product Name</th><th style="${H};width:80px" rowspan="2">Rate</th><th style="${H}" colspan="2">Discount</th>${tax ? html`<th style="${H};width:70px" rowspan="2">Tax</th>` : ''}<th style="${H};width:96px" rowspan="2">Total</th></tr>
              <tr><th style="${H};width:44px">%</th><th style="${H};width:72px">Amt.</th></tr></thead>
            <tbody>${rows}</tbody></table>
          <div style="flex:1"></div>
          <div style="margin-top:18px;border-top:1px solid #000;padding-top:8px">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px">
              <div style="display:flex;gap:14px;flex:none">${cell('Gross Amt', m(sumGross))}${cell('Discount', m(sumDisc))}${tax ? cell('Tax', m(sale.tax)) : ''}${Number(sale.roundOff) ? cell('Round Off', roundText(sale.roundOff, m)) : ''}${Number(sale.paid) && Number(sale.due) ? html`${cell('Paid', m(sale.paid))}${cell('Due (Udhar)', m(sale.due))}` : ''}</div>
              <div style="text-align:right;flex:1"><div style="display:flex;gap:16px;justify-content:flex-end;align-items:baseline"><span style="font-weight:700;font-size:14px">Net Amount</span><span style="font-weight:700;font-size:20px">${m(sale.total)}</span></div>
                <div style="font-weight:700;font-size:12px">${Calc.words(sale.total)}</div></div></div>
            ${bal ? html`<div style="display:flex;justify-content:flex-end;gap:18px;margin-top:6px">${cell('Previous Balance', m(Number(sale.customerBalance) - Number(sale.due || 0)))}${cell('This Bill (due)', m(sale.due || 0))}${cell('Current Balance', m(sale.customerBalance), true)}</div>` : ''}
            <div style="margin-top:8px;border-top:1px solid #000;padding-top:4px">Remarks: ${sale.note || ''}</div>
            ${r.showBank && r.bankDetails ? html`<div style="margin-top:4px;white-space:pre-line"><b>Bank details:</b> ${r.bankDetails}</div>` : ''}
            ${r.showTerms && n.terms ? html`<div dir="auto" style="margin-top:8px;border-top:1px solid #000;border-bottom:1px solid #000;padding:4px 0;text-align:center">${n.terms}</div>` : ''}
            ${r.showSignature ? html`<div style="display:flex;justify-content:flex-end;margin-top:28px"><div style="border-top:1px solid #000;width:180px;text-align:center;padding-top:2px">Authorised signature</div></div>` : ''}
            <div style="display:flex;justify-content:space-between;gap:12px;margin-top:8px;font-size:11px"><span>Prepared By: ${sale.cashierName || me}</span><span>Printed By: ${me}</span><span>Print Date: ${HP.fmt.date(new Date())}</span></div>
            ${n.footer ? html`<div style="text-align:center;margin-top:6px;font-size:11px">${n.footer}</div>` : ''}</div></div>`;
    }

    const qrPayload = (sale, c, r) => (r.qrType === 'PAYMENT' ? `pay:${c.name || ''}:${(Number(sale.total) / 100).toFixed(2)}:${sale.number}` : `${c.name || 'HisabPro'} | ${sale.number} | Rs ${(Number(sale.total) / 100).toFixed(2)} | ${sale.date ? new Date(sale.date).toISOString() : ''}`);

    // print n copies (Default Print Copies setting); labels per the spec: 1 customer, 2 + merchant, 3 + logistics
    function printSale(sale, opts = {}) {
        const copies = Math.max(1, Math.min(3, Number((S().receipt || {}).copies) || 1));
        const labels = ['Customer copy', 'Merchant copy', 'Logistics copy'];
        const parts = [];
        // opts.paper: Print A4 / A5 / Thermal chosen for this bill; on a paper other than the shop's own the printer is asked for
        const other = opts.paper && opts.paper !== shopPaper(S().receipt || {});
        for (let i = 0; i < (opts.estimate ? 1 : copies); i++) parts.push(html`<div style="${i ? 'page-break-before:always;' : ''}" ${other && !i ? HP.raw('data-pick-printer') : ''}>${receipt(sale, { ...opts, copyLabel: copies > 1 ? labels[i] : '' })}</div>`);
        HP.ui.print(html`${parts}`);
    }

    // the bill's item lines for a WhatsApp message (the {items} placeholder of the bill template)
    function itemsText(sale, lang) {
        const ur = lang === 'ur';
        const rs = v => HP.wa.ltr(HP.wa.rs(v));
        const lines = (sale.items || []).map((i, k) => `${k + 1}. ${i.name}${i.serial ? ` (S/N ${i.serial})` : ''}\n${HP.wa.ltr(`${HP.fmt.qty(i.qty)}${i.unitName ? ' ' + i.unitName : ''} × ${HP.wa.rs(i.price)} = ${HP.wa.rs(i.total)}`)}`);
        const more = [];
        if (Number(sale.discount)) more.push(`${ur ? '🏷️ رعایت' : 'Discount'}: ${HP.wa.ltr('-' + HP.wa.rs(sale.discount))}`);
        if (Number(sale.tax)) more.push(`${ur ? '🧮 ٹیکس' : 'Tax'}: ${rs(sale.tax)}`);
        if (Number(sale.roundOff)) more.push(`${ur ? '🔘 راؤنڈ آف' : 'Round Off'}: ${HP.wa.ltr((Number(sale.roundOff) < 0 ? '-' : '') + HP.wa.rs(Math.abs(Number(sale.roundOff))))}`);
        return [ur ? '🛒 اشیاء:' : 'Items:', ...lines, ...(more.length ? ['', `${ur ? '📋 ذیلی کل' : 'Subtotal'}: ${rs(sale.subtotal)}`, ...more] : [])].join('\n');
    }
    // the WhatsApp "Send bill" dialog: the bill itself goes, as it prints (picture / PDF), with a short message
    function sendWhatsApp(sale, phone) {
        if (HP.khata && HP.khata.sendBill) return HP.khata.sendBill(sale, { phone });
        const r = v => HP.wa.ltr(HP.wa.rs(v));
        return HP.khata.sendReminder({ id: sale.customerId || null, name: sale.customerName || 'Customer', phone: phone || sale.customerPhone || '', balance: sale.customerBalance !== undefined ? sale.customerBalance : Number(sale.due || 0) },
            { kind: 'RECEIPT', refId: sale.id, extra: lang => ({ number: HP.wa.ltr(sale.number), total: r(sale.total), paid: r(sale.paid), due: r(sale.due), items: itemsText(sale, lang) }), slip: HP.native ? () => slipImage(sale) : null });
    }
    // the bill drawn off screen exactly as it prints on `paper` ('A4' | 'THERMAL'; else the shop's own), handed to fn
    async function withBill(sale, opts, fn) {
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;left:-20000px;top:0';
        box.innerHTML = String(receipt(sale, opts));
        document.body.appendChild(box);
        try { renderCodes(box); return await fn(box.querySelector('.receipt')); }
        finally { box.remove(); }
    }
    // the bill as a PNG picture / a PDF, as printed (thermal slip, or the A4 page in the shop's A4 layout)
    const billPicture = (sale, { paper, estimate } = {}) => withBill(sale, { estimate, paper }, el => HP.native.receiptImage(el));
    const billPdf = (sale, { paper, estimate } = {}) => withBill(sale, { estimate, paper }, el => HP.native.receiptPdf(el));
    const slipImage = (sale, estimate) => billPicture(sale, { estimate });
    // a picture of the bill for the share sheet / clipboard
    async function sharePicture(sale, estimate, paper) {
        try { await withBill(sale, { estimate, paper }, el => HP.native.shareReceipt(el, sale.number || 'bill')); }
        catch (e) { HP.ui.fail(e); }
    }

    // a receipt preview inside a modal (white paper on grey)
    // draft: POS → Preview Bill before the sale is saved: the bill as it will print, marked "Bill preview (not saved)",
    // with Back to bill (correct it) and, when onFinal is given, Final Print (saves and prints)
    function preview(sale, { title, onNew, estimate, phone, draft, onFinal } = {}) {
        // Print Thermal / A5 / A4 for this bill whatever the shop's usual paper. A long bill suggests a page: A5 (half an A4
        // sheet, upright) up to about 22 lines, A4 above that.
        const n = (sale.items || []).length, many = n > 8, pageFor = n > 22 ? 'A4' : 'A5';
        const footer = draft
            ? html`<button class="btn btn-outline me-auto" data-close>${HP.icon('chevronLeft')}${HP.t('Back to bill')}</button>${onFinal ? html`<button class="btn btn-primary" data-final>${HP.icon('printer')}${HP.t('Final Print')}</button>` : ''}`
            : html`${!estimate && HP.khata ? html`<button class="btn btn-outline" data-wa>${HP.icon('arrowRight')}WhatsApp</button>` : ''}${HP.native ? html`<button class="btn btn-outline me-auto" data-pic title="Share the bill as a picture">${HP.icon('image')}Picture</button>` : ''}<button class="btn btn-outline" data-print="THERMAL">${HP.icon('printer')}${HP.t('Print Thermal')}</button><button class="btn ${many && pageFor === 'A5' ? 'btn-accent' : 'btn-outline'}" data-print="A5" title="${HP.t('Half an A4 sheet, upright')}">${HP.icon('printer')}${HP.t('Print A5')}</button><button class="btn ${many && pageFor === 'A4' ? 'btn-accent' : 'btn-outline'}" data-print="A4">${HP.icon('printer')}${HP.t('Print A4')}</button>${onNew ? html`<button class="btn btn-primary" data-new>New Sale</button>` : html`<button class="btn btn-primary" data-close>Close</button>`}`;
        const m = HP.ui.modal({
            title: title || (draft ? HP.t('Bill preview') : sale.number), width: 660, // Thermal / A5 / A4 in one row
            body: html`${many && !draft ? html`<div class="mb-2 flex items-center gap-1.5 text-xs text-muted">${HP.icon('info', 'w-3.5 h-3.5')}${n} ${HP.t(pageFor === 'A5' ? 'items: Print A5 is easier to read' : 'items: Print A4 is easier to read')}</div>` : ''}<div class="rounded-xl bg-slate-200 p-4 dark:bg-slate-800"><div class="mx-auto bg-white p-3 shadow" style="width:fit-content">${receipt(sale, { estimate, draft })}</div></div>`,
            footer,
            onClose: draft ? undefined : onNew,
        });
        renderCodes(m.el);
        m.el.querySelectorAll('[data-print]').forEach(b => b.addEventListener('click', () => printSale(sale, { estimate, paper: b.dataset.print })));
        const wa = m.el.querySelector('[data-wa]');
        if (wa) wa.addEventListener('click', () => sendWhatsApp(sale, phone));
        const pic = m.el.querySelector('[data-pic]');
        if (pic) pic.addEventListener('click', async () => { pic.disabled = true; try { await sharePicture(sale, estimate); } finally { pic.disabled = false; } });
        const nb = m.el.querySelector('[data-new]'); if (nb) nb.addEventListener('click', () => m.close());
        const fin = m.el.querySelector('[data-final]'); if (fin) fin.addEventListener('click', () => { m.close(); onFinal(); });
        return m;
    }

    // Payment In / Payment Out receipt (thermal width from the shop's settings): who, how much, and the party's balance
    // before and after it, so the remaining balance is never worked out by hand.
    // p: { direction IN|OUT, number, date, partyName, partyType CUSTOMER|VENDOR, partyPhone, method, accountName, reference,
    //      note, amount, balanceBefore, balance } (money in paisa; balances null when there is no party)
    function paymentReceipt(p) {
        const st = S();
        const r = st.receipt || {}, c = st.company || {}, n = st.numbering || {};
        const m = v => HP.fmt.money(v, { noSym: true });
        const width = r.width === '58' ? 'w58' : 'w80';
        const inn = p.direction === 'IN';
        const vendor = p.partyType === 'VENDOR';
        const shopName = c.name || (HP.session.tenant && HP.session.tenant.name) || '';
        const METHOD = { CASH: 'Cash', BANK: 'Bank', CARD: 'Card', WALLET: 'Wallet', CHEQUE: 'Cheque' };
        const row = (l, v, b) => html`<div style="display:flex;justify-content:space-between;gap:8px;${b ? `font-weight:700;font-size:${thermalSize(r) + 2}px` : ''}"><span>${l}</span><span>${v}</span></div>`;
        const hasBal = p.balance !== null && p.balance !== undefined;
        const balWord = vendor ? 'Payable' : 'Receivable';
        return html`<div class="receipt ${width}${fontClass(r)}${r.darkText === true && r.boldText !== true ? ' dark' : ''}" style="padding:4px;${thermalStyle(r)}">
            ${r.showLogo && c.logo ? thermalLogo(c.logo, r) : ''}
            ${nameLine(r, c, shopName, thermalSize(r))}
            ${c.address ? html`<div style="text-align:center">${c.address}</div>` : ''}${c.phone ? html`<div style="text-align:center">Tel: ${c.phone}</div>` : ''}
            <div style="text-align:center;font-weight:700;margin-top:4px">${inn ? 'PAYMENT RECEIPT' : 'PAYMENT VOUCHER'}</div><hr>
            ${row('Receipt No', html`<b>${p.number}</b>`)}${row('Date', HP.fmt.date(p.date || new Date()))}${row('Time', HP.fmt.time(p.date || new Date()))}
            ${row(vendor ? 'Vendor' : p.partyName ? 'Customer' : inn ? 'Received from' : 'Paid to', p.partyName || (inn ? 'Other income' : 'Other payout'))}${p.partyPhone ? row('Phone', p.partyPhone) : ''}
            ${row('Method', `${METHOD[p.method] || p.method || ''}${p.accountName ? ` (${p.accountName})` : ''}`)}${p.reference ? row('Ref', p.reference) : ''}${p.note ? html`<div>Note: ${p.note}</div>` : ''}<hr>
            ${hasBal ? row(`Previous Balance (${balWord})`, m(p.balanceBefore)) : ''}
            ${row(inn ? 'Payment Received' : 'Payment Paid', m(p.amount), !hasBal)}
            ${hasBal ? html`<hr>${row(`Remaining ${balWord}`, m(p.balance), true)}${p.balance < 0 ? html`<div style="text-align:right">(${vendor ? 'advance paid to vendor' : 'advance from customer'})</div>` : ''}` : ''}
            <div style="margin-top:4px">${window.Calc.words(p.amount)}</div><hr>
            <div style="margin-top:24px;border-top:1px solid #000;text-align:center;padding-top:2px">Signature</div>
            <div style="text-align:center;margin-top:6px">${n.footer || 'Thank you!'}</div></div>`;
    }
    const printPayment = p => HP.ui.print(paymentReceipt(p));
    // "Print receipt after saving" — remembered on this computer, on unless switched off
    const autoPayPrint = v => { try { if (v === undefined) return localStorage.getItem('hp.payPrint') !== '0'; localStorage.setItem('hp.payPrint', v ? '1' : '0'); } catch { return true; } };

    HP.receipt = { warm, logoSrc, receipt, printSale, preview, renderCodes, whatsappBlock, waDigits, sendWhatsApp, sharePicture, billPicture, billPdf, shopA4: () => shopA4(S().receipt || {}), itemsText, paymentReceipt, printPayment, autoPayPrint };
})();
