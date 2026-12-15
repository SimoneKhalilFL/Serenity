// Lively, mobile-friendly HTML for the owner-written check-in and check-out emails.
// Plain tables and inline CSS only (no JS, no external images). The stored text is plain text from D1; it is
// split into sections by its UPPERCASE heading lines and every piece of it is HTML-escaped before it is used.
import { escapeHtml as h } from './util.js';

export const PHONE = '(281) 706-1652';
export const PHONE_TEL = 'tel:+12817061652';

const TEAL = '#2f7f86';
const SUN = '#e0a800';
const INK = '#1d2b2f';
const GREY = '#6b7478';
const ACCENTS = ['#2f7f86', '#e0a800', '#d9694a', '#5b8bd6', '#7a5cc2', '#3f9a6b'];

// ---------------------------------------------------------------- parsing the stored text
const GREETING_RE = /^(hi|hello|hey|dear)\b[^.!?\n]{0,60}[,!:]?\s*$/i;

/** { core, sub } when the line is an UPPERCASE heading (optionally ending in a "(note)"), else null. */
export function splitHeading(line) {
    const t = String(line || '').trim();
    if (!t || t.length > 70) return null;
    const m = /^(.*?)(\s*\(([^()]*)\))?$/.exec(t);
    const core = (m[1] || '').replace(/:\s*$/, '').trim();
    if (!/^[A-Z][A-Z0-9 &'/,:-]*$/.test(core)) return null;
    if ((core.match(/[A-Z]/g) || []).length < 3) return null;
    return { core, sub: (m[3] || '').trim() };
}

/** "BEFORE YOU ARRIVE: RESORT REGISTRATION" -> "Before you arrive: Resort registration" (first word and the word after a colon are capitalised). */
export function headingTitle(core) {
    let capitalise = true;
    return String(core)
        .split(' ')
        .map((word) => {
            let out;
            if (/^WI-?FI$/.test(word)) out = 'Wi-Fi';
            else {
                const lower = word.toLowerCase();
                out = capitalise ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
            }
            if (word) capitalise = word.endsWith(':');
            return out;
        })
        .join(' ');
}

const EMOJI = [
    [/WI-?FI|INTERNET/, '\u{1F4F6}'],
    [/^(WHERE|ADDRESS|LOCATION)\b/, '\u{1F4CD}'],
    [/BEFORE YOU ARRIVE|REGISTRATION/, '\u{1F4DD}'],
    [/WRISTBAND/, '\u{1F39F}\u{FE0F}'],
    [/PARKING/, '\u{1F17F}\u{FE0F}'],
    [/WHEN YOU ARRIVE|GETTING IN|ARRIVAL|HOW TO GET IN|CHECK-?IN/, '\u{1F511}'],
    [/CODE|ACCESS/, '\u{1F510}'],
    [/BEACH|POOL/, '\u{1F3D6}\u{FE0F}'],
    [/GOOD TO KNOW|HOUSE RULES|RULES|NOTES/, '\u{1F4A1}'],
    [/WRONG|PROBLEM|HELP|EMERGENC|TROUBLE/, '\u{1F198}'],
    [/CHECK-?OUT|LEAVE|DEPARTURE/, '\u{1F9F3}']
];
export const GENERIC_EMOJI = '\u{1F4CC}';

export function headingEmoji(core) {
    const c = String(core || '').toUpperCase();
    for (const [re, emoji] of EMOJI) if (re.test(c)) return emoji;
    return GENERIC_EMOJI;
}

/**
 * Split the (already placeholder-filled) text into { intro, sections, signoff }.
 * - a leading greeting line ("Hi Jane,") is dropped (the email has its own greeting)
 * - a closing block ending in "Simone..." is the sign-off
 * - text with no headings becomes ONE section with core = null
 */
export function parseMessage(text) {
    let lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/\s+$/, ''));
    while (lines.length && !lines[0].trim()) lines.shift();
    if (lines.length && GREETING_RE.test(lines[0].trim())) {
        lines.shift();
        while (lines.length && !lines[0].trim()) lines.shift();
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();

    // Sign-off: the last blank-line separated block, when it is short and ends with the host's name.
    let signoff = [];
    let cut = lines.length;
    while (cut > 0 && lines[cut - 1].trim()) cut--;
    const lastBlock = lines.slice(cut).map((l) => l.trim()).filter(Boolean);
    if (lastBlock.length && lastBlock.length <= 4 && /^simone\b/i.test(lastBlock[lastBlock.length - 1]) && !splitHeading(lastBlock[0])) {
        signoff = lastBlock;
        lines = lines.slice(0, cut);
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    }

    const sections = [];
    let intro = [];
    let current = null;
    let prevBlank = true;
    for (const line of lines) {
        const head = prevBlank ? splitHeading(line) : null;
        if (head) {
            current = { core: head.core, sub: head.sub, lines: [] };
            sections.push(current);
        } else if (current) {
            current.lines.push(line);
        } else {
            intro.push(line);
        }
        prevBlank = !line.trim();
    }
    const trim = (arr) => {
        const a = arr.slice();
        while (a.length && !a[0].trim()) a.shift();
        while (a.length && !a[a.length - 1].trim()) a.pop();
        return a.join('\n');
    };
    if (!sections.length) {
        const body = trim(intro);
        return { intro: '', sections: body ? [{ core: null, sub: '', body }] : [], signoff };
    }
    return { intro: trim(intro), sections: sections.map((s) => ({ core: s.core, sub: s.sub, body: trim(s.lines) })), signoff };
}

/** Wi-Fi name / password lines, if the text has them. */
export function extractWifi(text) {
    const src = String(text || '');
    const net = /^[ \t]*(?:wi-?fi[ \t]+)?(?:network(?:[ \t]+name)?|ssid)[ \t]*:[ \t]*(\S.*?)[ \t]*$/im.exec(src);
    const pw = /^[ \t]*(?:wi-?fi[ \t]+)?password[ \t]*:[ \t]*(\S.*?)[ \t]*$/im.exec(src);
    if (!net && !pw) return null;
    return { network: net ? net[1] : '', password: pw ? pw[1] : '' };
}

// ---------------------------------------------------------------- rendering pieces
const BODY_P = 'font-size:16px;line-height:1.6;margin:0 0 14px;color:' + INK;

/** Turn phone numbers into tap-to-call links. Runs on text that is ALREADY escaped (it only matches digits). */
export function linkifyPhones(escaped) {
    return String(escaped).replace(/(\(\d{3}\)\s?\d{3}-\d{4}|\b\d{3}-\d{3}-\d{4}\b)/g, (m) => {
        const digits = m.replace(/\D/g, '');
        return `<a href="tel:+1${digits}" style="color:${TEAL};font-weight:bold;text-decoration:underline">${m}</a>`;
    });
}

const LABEL_RE = /^([A-Za-z][A-Za-z0-9'/ -]{0,38}?):[ \t]+(\S.*)$/;

/** One line of stored text as safe HTML: "Label: value" gets a bold label, phone numbers become links. */
function inlineLine(line) {
    const m = LABEL_RE.exec(line);
    let out;
    if (m && m[1].trim().split(/\s+/).length <= 4 && !/[.!?]/.test(m[1])) {
        out = `<strong>${h(m[1])}:</strong> ${h(m[2])}`;
    } else {
        out = h(line);
    }
    return linkifyPhones(out);
}

const NUM_RE = /^\s*(\d{1,3})[.)]\s+(\S.*)$/;
const BUL_RE = /^\s*[-*\u2022]\s+(\S.*)$/;

function renderBlock(lines) {
    let out = '';
    let para = [];
    const flush = () => {
        if (para.length) out += `<p style="${BODY_P}">${para.join('<br>')}</p>`;
        para = [];
    };
    let i = 0;
    while (i < lines.length) {
        const num = NUM_RE.exec(lines[i]);
        if (num) {
            flush();
            const start = Number(num[1]);
            const items = [];
            let m;
            while (i < lines.length && (m = NUM_RE.exec(lines[i]))) {
                const parts = [inlineLine(m[2].trim())];
                i++;
                while (i < lines.length && !NUM_RE.test(lines[i]) && !BUL_RE.test(lines[i])) {
                    parts.push(inlineLine(lines[i].trim()));
                    i++;
                }
                items.push(parts.join('<br>'));
            }
            out += `<ol start="${start}" style="margin:0 0 14px;padding-left:26px;font-size:16px;line-height:1.6;color:${INK}">${items
                .map((li) => `<li style="margin:0 0 10px;padding-left:4px">${li}</li>`)
                .join('')}</ol>`;
            continue;
        }
        if (BUL_RE.test(lines[i])) {
            flush();
            const items = [];
            let m;
            while (i < lines.length && (m = BUL_RE.exec(lines[i]))) {
                items.push(inlineLine(m[1].trim()));
                i++;
            }
            out += `<ul style="margin:0 0 14px;padding-left:24px;font-size:16px;line-height:1.6;color:${INK}">${items
                .map((li) => `<li style="margin:0 0 8px">${li}</li>`)
                .join('')}</ul>`;
            continue;
        }
        para.push(inlineLine(lines[i].trim()));
        i++;
    }
    flush();
    return out;
}

/** Section body text -> HTML. Blank lines separate blocks (paragraphs, numbered lists, bullet lists). */
export function renderBody(text) {
    const blocks = String(text || '')
        .split(/\n[ \t]*\n/)
        .map((b) => b.split('\n').filter((l) => l.trim()))
        .filter((b) => b.length);
    return blocks.map(renderBlock).join('');
}

function card(inner, accent) {
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;background:#ffffff;border:1px solid #e3ddd0;border-left:6px solid ${accent};border-radius:12px;margin:0 0 16px"><tr><td style="padding:18px 18px 6px">${inner}</td></tr></table>`;
}

function cardHeading(emoji, title, sub) {
    return `<h2 style="font-size:20px;line-height:1.3;margin:0 0 12px;color:${INK}"><span style="font-size:22px">${emoji}</span>&nbsp;${h(title)}${
        sub ? `<br><span style="font-size:13px;font-weight:normal;color:${GREY}">${h(sub)}</span>` : ''
    }</h2>`;
}

/** The big boxed door code / personal note. */
export function noteCallout(note) {
    return `<div style="background:#fff6dc;border:2px solid ${SUN};border-radius:12px;padding:16px 18px;margin:0 0 16px;text-align:center">
<div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#8a6500;font-weight:bold;margin:0 0 8px">Your door code / note from Simone</div>
<div style="font-size:24px;line-height:1.4;font-weight:bold;color:${INK}">${h(note).replace(/\n/g, '<br>')}</div></div>`;
}

function fact(label, valueHtml) {
    return `<div style="margin:0 0 14px"><div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;color:${GREY};font-weight:bold">${h(label)}</div><div style="font-size:18px;line-height:1.4;font-weight:bold;color:${INK}">${valueHtml}</div></div>`;
}

function wifiBoxes(wifi) {
    const box = (label, value) =>
        `<div style="background:#eaf4f5;border:2px solid ${TEAL};border-radius:10px;padding:10px 14px;margin:0 0 10px"><div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;color:${TEAL};font-weight:bold">${h(label)}</div><div style="font-size:20px;line-height:1.4;font-weight:bold;color:${INK};word-break:break-all">${h(value)}</div></div>`;
    return (wifi.network ? box('Wi-Fi network', wifi.network) : '') + (wifi.password ? box('Wi-Fi password', wifi.password) : '');
}

function mapsLink(addressLines) {
    const q = encodeURIComponent(addressLines.join(', '));
    return `<div style="font-size:15px;font-weight:normal;margin-top:4px"><a href="https://www.google.com/maps/search/?api=1&amp;query=${q}" style="color:${TEAL};font-weight:bold;text-decoration:underline">Open in Maps</a></div>`;
}

/**
 * Quick facts card. facts: [[label, valueHtml]], plus optional note (door code), wifi and booking number.
 * `addressLines` (plain text lines) adds the address with a maps link.
 */
export function quickFactsCard({ facts, note, addressLines, wifi, bookingId }) {
    let inner = cardHeading('\u{1F4CB}', 'Quick facts');
    if (note) inner += noteCallout(note);
    inner += facts.map(([l, v]) => fact(l, v)).join('');
    if (addressLines && addressLines.length) inner += fact('Address', addressLines.map((l) => h(l)).join('<br>') + mapsLink(addressLines));
    if (wifi) inner += wifiBoxes(wifi);
    if (bookingId) inner += `<div style="font-size:12px;color:${GREY};margin:0 0 12px">Booking ${h(bookingId)}</div>`;
    return card(inner, TEAL);
}

/** One card per section, accent colour rotating for a livelier look. */
export function sectionCards(sections, { fallbackTitle, fallbackEmoji }) {
    return sections
        .map((s, i) => {
            const accent = ACCENTS[(i + 1) % ACCENTS.length];
            const title = s.core ? headingTitle(s.core) : fallbackTitle;
            const emoji = s.core ? headingEmoji(s.core) : fallbackEmoji;
            return card(cardHeading(emoji, title, s.sub) + renderBody(s.body), accent);
        })
        .join('');
}

/** Warm closing card: the owner's own closing lines when the text has them, then a tap-to-call button. */
export function signoffCard(signoffLines) {
    let lines = (signoffLines || []).filter(Boolean);
    if (!lines.length) lines = ['Safe travels, and see you soon!', 'Simone, StayAtFlorida'];
    const rendered = lines
        .map((l, i) =>
            /^simone\b/i.test(l)
                ? `<p style="font-size:16px;line-height:1.5;margin:0 0 14px;font-weight:bold;color:${INK}">${h(l)}</p>`
                : `<p style="font-size:18px;line-height:1.5;margin:0 0 ${i === lines.length - 1 ? 14 : 8}px;color:${INK}">${h(l)}</p>`
        )
        .join('');
    return card(
        `${rendered}<p style="margin:0 0 14px"><a href="${PHONE_TEL}" style="display:inline-block;background:${TEAL};color:#ffffff;text-decoration:none;font-size:17px;font-weight:bold;padding:13px 22px;border-radius:8px">Call or text Simone: ${PHONE}</a></p>`,
        SUN
    );
}

/** Whole page: coloured header band, content cards, footer. Body starts with a plain <body ...> tag. */
export function livelyPage({ brand, heading, subheading, greetingHtml, inner, footerNote }) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f1ea;font-family:Arial,Helvetica,sans-serif;color:${INK}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;background:#f4f1ea"><tr><td align="center" style="padding:12px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:620px">
<tr><td style="background:${TEAL};border-bottom:5px solid ${SUN};border-radius:14px 14px 0 0;padding:26px 22px;color:#ffffff">
<div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;font-weight:bold;color:#d4ecee">${h(brand)}</div>
<h1 style="font-size:26px;line-height:1.25;margin:8px 0 6px;color:#ffffff">${h(heading)}</h1>
<div style="font-size:16px;line-height:1.4;color:#ffffff">${h(subheading)}</div></td></tr>
<tr><td style="padding:18px 0 0">${greetingHtml}${inner}</td></tr>
<tr><td style="padding:4px 8px 16px;font-size:12px;line-height:1.5;color:${GREY};text-align:center">${footerNote}</td></tr>
</table></td></tr></table></body></html>`;
}

export function greetingBlock(html) {
    return `<div style="padding:0 4px 4px">${html}</div>`;
}

export function greetingParagraph(html) {
    return `<p style="font-size:18px;line-height:1.55;margin:0 0 14px;color:${INK}">${html}</p>`;
}

export { BODY_P };
