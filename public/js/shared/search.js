// Product search (POS and other product pickers): case ignored, words in any order, part of a word is enough, extra
// spaces and punctuation ignored ("coca-cola 1.5", "cola coca", "cocacola" all find "Coca Cola 1.5 Ltr"). It looks in the
// name, SKU, barcode, category, brand and formula. Best matches first: an exact code or name, then names starting with
// what was typed, then names whose words start with each word typed, then the rest; ties keep the list's own order.
// The same file runs in the browser and in Node (tests).
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.ProductSearch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // lower case, accents and Urdu diacritics dropped, anything that is not a letter or digit → one space
    const norm = s => String(s === null || s === undefined ? '' : s).toLowerCase().normalize('NFKD').replace(/[̀-ًͯ-ٰٟ]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const compact = s => s.replace(/ /g, '');

    // what is searched in one product, worked out once per product object
    const cache = new WeakMap();
    function entry(p) {
        let e = cache.get(p);
        if (e && e.src === p.name) return e;
        const name = norm(p.name);
        const others = [p.sku, p.barcode, p.category, p.brand, p.formula].map(norm).filter(Boolean);
        const hay = [name, ...others].join(' ');
        e = { src: p.name, name, nameC: compact(name), words: name.split(' '), codes: [norm(p.sku), norm(p.barcode)].filter(Boolean).map(compact), hay, hayC: compact(hay) };
        cache.set(p, e);
        return e;
    }

    // 0 best … 6; -1 = no match
    function rank(e, q, qc, tokens) {
        for (const tk of tokens) if (!e.hay.includes(tk) && !e.hayC.includes(tk)) return -1;
        if (e.codes.includes(qc)) return 0;
        if (e.name === q || e.nameC === qc) return 1;
        if (e.name.startsWith(q) || e.nameC.startsWith(qc)) return 2;
        if (tokens.every(tk => e.words.some(w => w.startsWith(tk)))) return 3;
        if (e.name.includes(q)) return 4;
        if (tokens.every(tk => e.name.includes(tk) || e.nameC.includes(tk))) return 5;
        return 6; // found partly in the code, category, brand or formula
    }

    // the products matching q, best first (all of them, in their own order, when q is empty)
    function search(list, q) {
        const qn = norm(q);
        if (!qn) return list.slice();
        const qc = compact(qn), tokens = qn.split(' ');
        const hits = [];
        list.forEach((p, i) => { const r = rank(entry(p), qn, qc, tokens); if (r >= 0) hits.push([r, i, p]); });
        hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        return hits.map(h => h[2]);
    }
    const matches = (p, q) => { const qn = norm(q); return !qn || rank(entry(p), qn, compact(qn), qn.split(' ')) >= 0; };

    return { search, matches, norm };
});
