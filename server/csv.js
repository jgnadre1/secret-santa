'use strict';
const { LIMITS, HttpError, cleanName, nameKey, cleanEmail, cleanPhone } = require('./util');

const NAME_HEADERS = new Set(['name', 'names', 'nom', 'nombre', 'nome', 'participant', 'full name', 'fullname']);
const EMAIL_HEADERS = new Set(['email', 'e-mail', 'mail', 'email address']);
const PHONE_HEADERS = new Set(['phone', 'tel', 'telephone', 'mobile', 'whatsapp', 'phone number']);

function detectDelimiter(text) {
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let linesSeen = 0;
  let inQuotes = false;
  for (let i = 0; i < text.length && linesSeen < 5; i++) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === '\n' || ch === '\r') linesSeen++;
      else if (ch in counts) counts[ch]++;
    }
  }
  let best = ',';
  for (const d of [',', ';', '\t']) if (counts[d] > counts[best]) best = d;
  return best;
}

// Minimal RFC-4180-style parser (quotes, escaped quotes, CRLF/LF/CR, delimiters inside quotes).
function parseRecords(text, delim) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cell); cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
    if (rows.length > LIMITS.maxCsvRows) throw new HttpError(400, 'too_many_rows', `The file has more than ${LIMITS.maxCsvRows} rows.`);
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

/**
 * Parse CSV text into [{name, email, phone}] (raw, not yet validated).
 * Accepts a header row (name required; email, phone optional, any order) or a headerless file
 * (single column of names, or positional name,email,phone).
 */
function parseCsv(text) {
  if (typeof text !== 'string') throw new HttpError(400, 'bad_request', 'Missing CSV text.');
  if (Buffer.byteLength(text, 'utf8') > LIMITS.maxCsvBytes) {
    throw new HttpError(413, 'file_too_large', 'The file is larger than 1 MB.');
  }
  text = text.replace(/^\ufeff/, '');
  if (!text.trim()) return { rows: [], hasHeader: false, delimiter: ',' };

  const delimiter = detectDelimiter(text);
  const records = parseRecords(text, delimiter);

  let nameCol = 0, emailCol = 1, phoneCol = 2;
  let hasHeader = false;
  const first = (records[0] || []).map((c) => c.trim().toLowerCase());
  const looksLikeHeader = first.some((c) => NAME_HEADERS.has(c) || EMAIL_HEADERS.has(c) || PHONE_HEADERS.has(c));
  if (looksLikeHeader) {
    hasHeader = true;
    nameCol = first.findIndex((c) => NAME_HEADERS.has(c));
    emailCol = first.findIndex((c) => EMAIL_HEADERS.has(c));
    phoneCol = first.findIndex((c) => PHONE_HEADERS.has(c));
    if (nameCol === -1) throw new HttpError(400, 'no_name_column', 'The header row needs a "name" column.');
    records.shift();
  }
  const rows = records.map((r) => ({
    name: r[nameCol] ?? '',
    email: emailCol >= 0 ? r[emailCol] ?? '' : '',
    phone: phoneCol >= 0 ? r[phoneCol] ?? '' : '',
  }));
  return { rows, hasHeader, delimiter };
}

/**
 * Validate rows for import. Every row gets a status ("ok" | "skip") and a list of issues.
 * Rows flagged "skip" are never imported. Duplicate check is case-insensitive and trimmed,
 * both inside the file and against the people already in the event.
 */
function validateRows(rows, existingKeys, existingCount) {
  if (!Array.isArray(rows)) throw new HttpError(400, 'bad_request', 'rows must be an array.');
  if (rows.length > LIMITS.maxCsvRows) throw new HttpError(400, 'too_many_rows', `At most ${LIMITS.maxCsvRows} rows.`);
  const seen = new Map(); // key -> 1-based row number of first OK occurrence
  let room = LIMITS.maxParticipants - existingCount;
  return rows.map((raw, i) => {
    const rowNo = i + 1;
    const name = cleanName(raw && raw.name);
    const email = cleanEmail(raw && raw.email);
    const phone = cleanPhone(raw && raw.phone);
    const issues = [];
    let skip = false;
    const fail = (code, message) => { skip = true; issues.push({ code, message, level: 'error' }); };

    if (!name) fail('empty_name', 'Empty name – this row will be skipped.');
    else if ([...name].length > LIMITS.nameMax) fail('name_too_long', `Name is longer than ${LIMITS.nameMax} characters.`);
    else {
      const key = nameKey(name);
      if (existingKeys.has(key)) {
        fail('duplicate_existing', 'Already in this event. Use a distinguishing suffix, e.g. "Alex R.".');
      } else if (seen.has(key)) {
        fail('duplicate_in_file', `Duplicate of row ${seen.get(key)}. Use a distinguishing suffix, e.g. "Alex R.".`);
      } else if (room <= 0) {
        fail('over_limit', `Participant limit (${LIMITS.maxParticipants}) reached – this row will be skipped.`);
      } else {
        seen.set(key, rowNo);
        room--;
      }
    }
    if (email.invalid) issues.push({ code: 'bad_email', message: 'Invalid email – it will be ignored.', level: 'warn' });
    if (phone.invalid) issues.push({ code: 'bad_phone', message: 'Invalid phone – it will be ignored.', level: 'warn' });
    return { row: rowNo, name, email: email.value, phone: phone.value, status: skip ? 'skip' : 'ok', issues };
  });
}

// Fields that start with = + - @ can be executed as formulas by spreadsheet apps.
function csvField(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows) {
  // BOM so Excel opens accents/emojis correctly
  return '\ufeff' + rows.map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n';
}

const TEMPLATE = toCsv([
  ['name', 'email', 'phone'],
  ['Alex R.', 'alex@example.com', '+33612345678'],
  ['Alex M.', '', ''],
  ['María José', '', ''],
  ['Zoë 🎅', '', ''],
]);

module.exports = { parseCsv, validateRows, toCsv, TEMPLATE };
