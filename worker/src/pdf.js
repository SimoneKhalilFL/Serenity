// Small dependency-free PDF writer for a Worker (Letter size, standard Helvetica fonts, ASCII text).
//
// buildTextPdf(blocks, options) lays out a list of blocks across pages. Plain blocks { text, size?, bold?, gap? }
// are still supported. Richer blocks give the document a designed look:
//   { type: 'banner', brand, title, subtitle, meta }         full-width header band (first page)
//   { type: 'heading', number?, text }                        numbered section heading with a rule
//   { type: 'para', text, label? }                            paragraph ("label?" bolds a leading "Label:")
//   { type: 'bullet', text, label? }                          bullet point
//   { type: 'kv', rows: [[label, value], ...] }               shaded details box
//   { type: 'table', rows: [{ label, value, strong? }] }      price table, amounts right-aligned
//   { type: 'note', text }                                    callout with an accent bar
//   { type: 'signature', name, rows: [[label, value], ...] }  signature box
//   { type: 'spacer', h }
// options.footer adds a footer on every page: the text on the left and "Page i of N" on the right.

const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 56;
const BOTTOM = 66;
const CONTENT_W = PAGE_W - MARGIN * 2;

const COLOR = {
    ink: '0.13 0.16 0.20',
    navy: '0.06 0.20 0.33',
    accent: '0.00 0.52 0.60',
    accentPale: '0.89 0.95 0.97',
    muted: '0.40 0.45 0.50',
    box: '0.96 0.97 0.98',
    rule: '0.80 0.84 0.87',
    white: '1 1 1',
    bannerSoft: '0.84 0.92 0.96',
    bannerMuted: '0.62 0.76 0.85',
    brand: '0.50 0.84 0.90'
};

// Helvetica advance widths (1/1000 em) for ASCII 32..126, so lines wrap and right-align accurately.
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
    667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
    278, 278, 278, 469, 556, 333,
    556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
    334, 260, 334, 584];
const HELV_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975,
    722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
    333, 278, 333, 584, 556, 333,
    556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500,
    389, 280, 389, 584];

function ascii(s) {
    return String(s)
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/\u2026/g, '...')
        .replace(/\u00A0/g, ' ')
        .replace(/[^\x20-\x7E]/g, '?');
}

function esc(s) {
    return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function textWidth(s, size, bold) {
    const table = bold ? HELV_BOLD : HELV;
    let t = 0;
    for (let i = 0; i < s.length; i++) {
        const w = table[s.charCodeAt(i) - 32];
        t += w === undefined ? 556 : w;
    }
    return (t * size) / 1000;
}

const num = (n) => Number(n.toFixed(2));

/**
 * Split text into wrapped lines. Each line is an array of words { t, b } (b = bold).
 * Newlines are split BEFORE ascii(): ascii() turns every non-printable character (including "\n") into "?".
 * With opts.label, a leading short "Label:" is made bold.
 */
function wrapParagraphs(text, size, maxWidth, opts = {}) {
    const lines = [];
    const space = textWidth(' ', size, false);
    for (const rawPara of String(text).replace(/\r\n?/g, '\n').split('\n')) {
        const para = ascii(rawPara).trim();
        if (para === '') {
            lines.push([]);
            continue;
        }
        let words = [];
        let rest = para;
        if (opts.label) {
            const m = /^([A-Z][^.:]{1,44}):\s+(?=\S)/.exec(para);
            if (m) {
                words = `${m[1]}:`.split(/\s+/).map((t) => ({ t, b: true }));
                rest = para.slice(m[0].length);
            }
        }
        for (const t of rest.split(/\s+/)) if (t) words.push({ t, b: !!opts.bold });
        let cur = [];
        let curW = 0;
        for (const word of words) {
            const w = textWidth(word.t, size, word.b);
            if (cur.length && curW + space + w > maxWidth) {
                lines.push(cur);
                cur = [word];
                curW = w;
            } else {
                curW += (cur.length ? space : 0) + w;
                cur.push(word);
            }
        }
        if (cur.length) lines.push(cur);
    }
    return lines;
}

export function buildTextPdf(blocks, options = {}) {
    const pages = [];
    let ops = [];
    let y = PAGE_H - MARGIN;

    const flush = () => {
        pages.push(ops);
        ops = [];
        y = PAGE_H - MARGIN;
    };
    const ensure = (h) => {
        if (y - h < BOTTOM && ops.length) flush();
    };

    const rect = (x, yb, w, h, col) => ops.push(`${col} rg ${num(x)} ${num(yb)} ${num(w)} ${num(h)} re f`);
    const box = (x, yb, w, h, strokeCol, lw = 0.6) => ops.push(`${strokeCol} RG ${lw} w ${num(x)} ${num(yb)} ${num(w)} ${num(h)} re S`);
    const hline = (x1, x2, yy, col, lw = 0.6) => ops.push(`${col} RG ${lw} w ${num(x1)} ${num(yy)} m ${num(x2)} ${num(yy)} l S`);
    const dot = (cx, cy, r, col) => {
        const k = r * 0.5523;
        ops.push(`${col} rg ${num(cx + r)} ${num(cy)} m ` +
            `${num(cx + r)} ${num(cy + k)} ${num(cx + k)} ${num(cy + r)} ${num(cx)} ${num(cy + r)} c ` +
            `${num(cx - k)} ${num(cy + r)} ${num(cx - r)} ${num(cy + k)} ${num(cx - r)} ${num(cy)} c ` +
            `${num(cx - r)} ${num(cy - k)} ${num(cx - k)} ${num(cy - r)} ${num(cx)} ${num(cy - r)} c ` +
            `${num(cx + k)} ${num(cy - r)} ${num(cx + r)} ${num(cy - k)} ${num(cx + r)} ${num(cy)} c f`);
    };
    // Tc (character spacing) lives in the graphics state and survives ET, so every run sets it explicitly;
    // otherwise the letter-spaced banner brand would spread out all text that follows.
    const txt = (s, x, yy, size, font, col, extra = '0 Tc') => {
        ops.push(`${col} rg BT /${font} ${size} Tf ${extra} ${num(x)} ${num(yy)} Td (${esc(ascii(s))}) Tj ET`);
    };
    /** Draw one wrapped line made of words; consecutive words with the same weight share one text run. */
    const drawLine = (line, x, yy, size, col, baseFont = 'F1') => {
        const space = textWidth(' ', size, false);
        let cx = x;
        let i = 0;
        while (i < line.length) {
            const bold = line[i].b;
            let j = i;
            const parts = [];
            while (j < line.length && line[j].b === bold) parts.push(line[j++].t);
            const run = parts.join(' ');
            txt(run, cx, yy, size, bold ? 'F2' : baseFont, col);
            cx += textWidth(run, size, bold) + space;
            i = j;
        }
    };
    /** Write a paragraph at x with the given width; returns nothing, moves y. */
    const writeLines = (lines, x, size, lead, col, baseFont = 'F1', onFirst) => {
        let first = true;
        for (const line of lines) {
            ensure(lead);
            y -= lead;
            if (line.length) drawLine(line, x, y, size, col, baseFont);
            if (first && onFirst) onFirst(y);
            first = false;
        }
    };

    for (const block of blocks) {
        const type = block.type || 'plain';

        if (type === 'banner') {
            const h = 126;
            rect(0, PAGE_H - h, PAGE_W, h, COLOR.navy);
            rect(0, PAGE_H - h - 4, PAGE_W, 4, COLOR.accent);
            if (block.brand) txt(String(block.brand).toUpperCase(), MARGIN, PAGE_H - 40, 9, 'F2', COLOR.brand, '2.2 Tc');
            txt(block.title || '', MARGIN, PAGE_H - 74, 25, 'F2', COLOR.white);
            if (block.subtitle) txt(block.subtitle, MARGIN, PAGE_H - 95, 11.5, 'F1', COLOR.bannerSoft);
            if (block.meta) txt(block.meta, MARGIN, PAGE_H - 112, 8.5, 'F1', COLOR.bannerMuted);
            y = PAGE_H - h - 4 - 14;
            continue;
        }

        if (type === 'heading') {
            ensure(62);
            y -= 18;
            const size = 13;
            const baseline = y - 6;
            let tx = MARGIN;
            if (block.number !== undefined) {
                const r = 10.5;
                dot(MARGIN + r, baseline + 4.6, r, COLOR.accent);
                const label = String(block.number);
                txt(label, MARGIN + r - textWidth(label, 9.5, true) / 2, baseline + 1.4, 9.5, 'F2', COLOR.white);
                tx = MARGIN + 2 * r + 9;
            }
            txt(block.text, tx, baseline, size, 'F2', COLOR.navy);
            hline(MARGIN, PAGE_W - MARGIN, baseline - 7, COLOR.rule, 0.8);
            y = baseline - 7 - 3;
            continue;
        }

        if (type === 'para' || type === 'bullet') {
            const size = block.size || 9.6;
            const lead = size * 1.42;
            const indent = type === 'bullet' ? 16 : 0;
            const lines = wrapParagraphs(block.text, size, CONTENT_W - indent, { label: block.label, bold: block.bold });
            writeLines(lines, MARGIN + indent, size, lead, COLOR.ink, 'F1', type === 'bullet'
                ? (baseline) => dot(MARGIN + 6.5, baseline + size * 0.33, 1.9, COLOR.accent)
                : undefined);
            y -= block.after === undefined ? 4 : block.after;
            continue;
        }

        if (type === 'kv') {
            const pad = 13;
            const labelW = 96;
            const size = 9.8;
            const lead = 13.6;
            const valueW = CONTENT_W - pad * 2 - labelW;
            const rows = block.rows.map(([label, value]) => {
                const lines = wrapParagraphs(value, size, valueW);
                return { label, lines, h: Math.max(lines.length, 1) * lead + 7 };
            });
            const total = 10 + rows.reduce((a, r) => a + r.h, 0) + 3;
            ensure(total + 6);
            rect(MARGIN, y - total, CONTENT_W, total, COLOR.box);
            box(MARGIN, y - total, CONTENT_W, total, COLOR.rule);
            rect(MARGIN, y - total, 3.5, total, COLOR.accent);
            let cy = y - 10;
            for (const r of rows) {
                txt(String(r.label).toUpperCase(), MARGIN + pad, cy - 10, 7.6, 'F2', COLOR.muted, '0.5 Tc');
                r.lines.forEach((line, i) => drawLine(line, MARGIN + pad + labelW, cy - 10 - i * lead, size, COLOR.ink));
                cy -= r.h;
            }
            y -= total + 10;
            continue;
        }

        if (type === 'table') {
            const rowH = 22;
            const total = block.rows.length * rowH;
            ensure(total + 8);
            const x1 = MARGIN;
            const x2 = PAGE_W - MARGIN;
            box(x1, y - total, CONTENT_W, total, COLOR.rule);
            block.rows.forEach((row, i) => {
                const top = y - i * rowH;
                if (row.strong) rect(x1 + 0.3, top - rowH + 0.3, CONTENT_W - 0.6, rowH - 0.6, COLOR.accentPale);
                else if (i > 0) hline(x1, x2, top, COLOR.rule, 0.4);
                const base = top - 14.8;
                const font = row.strong ? 'F2' : 'F1';
                txt(row.label, x1 + 12, base, 10, font, row.strong ? COLOR.navy : COLOR.ink);
                const v = ascii(row.value);
                txt(v, x2 - 12 - textWidth(v, 10, !!row.strong), base, 10, font, row.strong ? COLOR.navy : COLOR.ink);
            });
            y -= total + 10;
            continue;
        }

        if (type === 'note') {
            const size = 9.4;
            const lead = 13.2;
            const lines = wrapParagraphs(block.text, size, CONTENT_W - 30, { label: block.label });
            const total = lines.length * lead + 16;
            ensure(total + 6);
            rect(MARGIN, y - total, CONTENT_W, total, COLOR.accentPale);
            rect(MARGIN, y - total, 3.5, total, COLOR.accent);
            let ly = y - 8;
            for (const line of lines) {
                ly -= lead;
                if (line.length) drawLine(line, MARGIN + 16, ly + 3.4, size, COLOR.navy);
            }
            y -= total + 10;
            continue;
        }

        if (type === 'signature') {
            const rows = block.rows || [];
            const total = 62 + rows.length * 14 + 12;
            ensure(total + 6);
            rect(MARGIN, y - total, CONTENT_W, total, COLOR.white);
            box(MARGIN, y - total, CONTENT_W, total, COLOR.accent, 1.1);
            txt('SIGNED BY (TYPED NAME)', MARGIN + 16, y - 18, 7.6, 'F2', COLOR.muted, '0.5 Tc');
            txt(block.name || '', MARGIN + 16, y - 46, 20, 'F3', COLOR.navy);
            hline(MARGIN + 16, MARGIN + CONTENT_W - 16, y - 54, COLOR.rule, 0.8);
            let ry = y - 54;
            for (const [label, value] of rows) {
                ry -= 14;
                txt(String(label), MARGIN + 16, ry - 1, 8.6, 'F2', COLOR.muted);
                txt(String(value), MARGIN + 16 + 118, ry - 1, 8.6, 'F1', COLOR.ink);
            }
            y -= total + 10;
            continue;
        }

        if (type === 'spacer') {
            y -= block.h || 8;
            continue;
        }

        // Plain block (original format).
        const size = block.size || 10;
        const lead = size * 1.35;
        if (block.gap) y -= block.gap;
        writeLines(wrapParagraphs(block.text, size, CONTENT_W, { bold: block.bold }), MARGIN, size, lead, COLOR.ink);
    }
    if (ops.length || pages.length === 0) pages.push(ops);

    // Footer with page numbers on every page.
    if (options.footer) {
        pages.forEach((pageOps, i) => {
            const saved = ops;
            ops = pageOps;
            hline(MARGIN, PAGE_W - MARGIN, 48, COLOR.rule, 0.6);
            txt(options.footer, MARGIN, 34, 7.8, 'F1', COLOR.muted);
            const label = `Page ${i + 1} of ${pages.length}`;
            txt(label, PAGE_W - MARGIN - textWidth(label, 7.8, false), 34, 7.8, 'F1', COLOR.muted);
            ops = saved;
        });
    }
    const streams = pages.map((p) => p.join('\n'));

    // Objects: 1 catalog, 2 pages, 3-5 fonts (regular, bold, oblique), then per page: content + page object.
    const pageObjs = [];
    const contentObjs = [];
    const pageIds = [];
    let nextId = 6;
    for (const content of streams) {
        const contentId = nextId++;
        const pageId = nextId++;
        contentObjs.push({ id: contentId, body: `<< /Length ${content.length} >>\nstream\n${content}\nendstream` });
        pageIds.push(pageId);
        pageObjs.push({
            id: pageId,
            body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${contentId} 0 R >>`
        });
    }
    const font = (name) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
    const all = [
        { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { id: 2, body: `<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>` },
        { id: 3, body: font('Helvetica') },
        { id: 4, body: font('Helvetica-Bold') },
        { id: 5, body: font('Helvetica-Oblique') },
        ...contentObjs,
        ...pageObjs
    ].sort((a, b) => a.id - b.id);

    let pdf = '%PDF-1.4\n';
    const offsets = [];
    for (const obj of all) {
        offsets[obj.id] = pdf.length;
        pdf += `${obj.id} 0 obj\n${obj.body}\nendobj\n`;
    }
    const xrefStart = pdf.length;
    pdf += `xref\n0 ${all.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= all.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    pdf += `trailer\n<< /Size ${all.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    // All characters are ASCII, so string length == byte length.
    const bytes = new Uint8Array(pdf.length);
    for (let i = 0; i < pdf.length; i++) bytes[i] = pdf.charCodeAt(i);
    return bytes;
}
