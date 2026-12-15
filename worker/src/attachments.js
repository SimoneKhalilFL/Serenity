// Files the owner attaches to guest emails. Metadata in D1 (`message_attachments`), bytes in R2 (binding AGREEMENTS)
// under message-attachments/<property>/<kind>/<random>-<filename>. Nothing here is served publicly.
import { listAttachments, insertAttachment, getAttachment, deleteAttachmentRow, ATTACH_KINDS } from './db.js';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_KIND = 5;
export const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
/** Upper bound for a whole upload request (one file plus form overhead). */
export const MAX_UPLOAD_BODY = MAX_FILE_BYTES + 512 * 1024;

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const TYPES = {
    pdf: { mime: 'application/pdf', declared: ['application/pdf'], magic: [0x25, 0x50, 0x44, 0x46] },
    png: { mime: 'image/png', declared: ['image/png'], magic: [0x89, 0x50, 0x4e, 0x47] },
    jpg: { mime: 'image/jpeg', declared: ['image/jpeg', 'image/jpg', 'image/pjpeg'], magic: [0xff, 0xd8, 0xff] },
    jpeg: { mime: 'image/jpeg', declared: ['image/jpeg', 'image/jpg', 'image/pjpeg'], magic: [0xff, 0xd8, 0xff] },
    docx: { mime: DOCX, declared: [DOCX, 'application/zip', 'application/x-zip-compressed'], magic: [0x50, 0x4b, 0x03, 0x04] }
};
export const ALLOWED_EXTENSIONS = Object.keys(TYPES);

export const KIND_LABELS = { checkin: 'Check-in', checkout: 'Check-out', thankyou: 'Thank-you' };

/** Keep letters, digits, dot, dash, underscore and spaces; drop any path; lower-case extension. Null if there is no usable extension. */
export function sanitizeFilename(name) {
    const base = String(name || '')
        .split(/[\\/]/)
        .pop()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Za-z0-9._ -]+/g, '_')
        .replace(/\s+/g, ' ')
        .replace(/^[. _-]+/, '')
        .trim();
    const dot = base.lastIndexOf('.');
    if (dot < 1) return null;
    const ext = base.slice(dot + 1).toLowerCase();
    if (!TYPES[ext]) return null;
    const stem = base.slice(0, dot).replace(/[. ]+$/, '').slice(0, 80) || 'file';
    return `${stem}.${ext}`;
}

function randomId() {
    const b = new Uint8Array(8);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function fmtSize(bytes) {
    return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Validate and store one uploaded file. Returns { ok, message }. */
export async function addAttachment(env, propertyId, kind, file) {
    if (!ATTACH_KINDS.includes(kind)) return { ok: false, message: 'Unknown message.' };
    if (!env.AGREEMENTS) return { ok: false, message: 'File storage (R2) is not set up, so files cannot be attached.' };
    if (!file || typeof file !== 'object' || typeof file.arrayBuffer !== 'function' || !file.name) {
        return { ok: false, message: 'Choose a file to attach first.' };
    }
    const filename = sanitizeFilename(file.name);
    if (!filename) return { ok: false, message: `That file type is not allowed. Use ${ALLOWED_EXTENSIONS.filter((e) => e !== 'jpeg').join(', ').toUpperCase()}.` };
    const type = TYPES[filename.split('.').pop()];
    const declared = String(file.type || '').toLowerCase();
    if (declared && declared !== 'application/octet-stream' && !type.declared.includes(declared)) {
        return { ok: false, message: `"${filename}" does not look like a ${filename.split('.').pop().toUpperCase()} file. Nothing was attached.` };
    }
    if (!(file.size > 0)) return { ok: false, message: `"${filename}" is empty. Nothing was attached.` };
    if (file.size > MAX_FILE_BYTES) return { ok: false, message: `"${filename}" is ${fmtSize(file.size)}. The limit is ${fmtSize(MAX_FILE_BYTES)} per file. Nothing was attached.` };

    const existing = await listAttachments(env, propertyId, kind);
    if (existing.length >= MAX_FILES_PER_KIND) {
        return { ok: false, message: `At most ${MAX_FILES_PER_KIND} files per message. Remove one first.` };
    }
    const total = existing.reduce((sum, r) => sum + Number(r.size || 0), 0);
    if (total + file.size > MAX_TOTAL_BYTES) {
        return { ok: false, message: `All files for one email can be at most ${fmtSize(MAX_TOTAL_BYTES)} together (now ${fmtSize(total)}). Remove one first.` };
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length !== file.size) return { ok: false, message: 'The upload was incomplete. Try again.' };
    if (!type.magic.every((v, i) => bytes[i] === v)) {
        return { ok: false, message: `"${filename}" is not a real ${filename.split('.').pop().toUpperCase()} file. Nothing was attached.` };
    }

    const r2Key = `message-attachments/${Number(propertyId)}/${kind}/${randomId()}-${filename.replace(/ /g, '_')}`;
    try {
        await env.AGREEMENTS.put(r2Key, bytes, { httpMetadata: { contentType: type.mime } });
    } catch (e) {
        console.error('R2 put failed', e && e.message);
        return { ok: false, message: 'The file could not be stored. Try again.' };
    }
    try {
        await insertAttachment(env, { property_id: propertyId, kind, filename, r2_key: r2Key, size: bytes.length, content_type: type.mime });
    } catch (e) {
        console.error('attachment insert failed', e && e.message);
        try {
            await env.AGREEMENTS.delete(r2Key);
        } catch {
            // best effort
        }
        return { ok: false, message: 'The file could not be saved. Try again.' };
    }
    return { ok: true, message: `Attached "${filename}" (${fmtSize(bytes.length)}).` };
}

/** Remove one attachment (row first, then the R2 object). The id must belong to this property. */
export async function removeAttachment(env, propertyId, id) {
    const row = await getAttachment(env, id);
    if (!row || Number(row.property_id) !== Number(propertyId)) return { ok: false, message: 'That file was already removed.' };
    await deleteAttachmentRow(env, row.id);
    try {
        if (env.AGREEMENTS) await env.AGREEMENTS.delete(row.r2_key);
    } catch (e) {
        console.error('R2 delete failed', e && e.message);
    }
    return { ok: true, message: `Removed "${row.filename}".` };
}
