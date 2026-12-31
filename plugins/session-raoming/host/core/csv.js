import { RoamingError } from './errors.js';

/** Header of `workspace-paths.csv`; the file always has exactly two columns. */
export const WORKSPACE_PATHS_HEADER = Object.freeze(['machine', 'workspacePath']);

/**
 * @param {string} text
 * @returns {string}
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Parse RFC 4180 records into arrays of fields. Quoted fields may contain
 * commas, doubled quotes and line breaks. A lone CR, lone LF or CRLF all end
 * a record; tolerance here only affects malformed legacy files.
 *
 * @param {string} text
 * @returns {string[][]}
 */
function parseCsvRecords(text) {
  const records = [];
  let record = [];
  let field = '';
  let fieldStarted = false;
  let inQuotes = false;
  let index = 0;

  const endField = () => {
    record.push(field);
    field = '';
    fieldStarted = false;
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
  };

  while (index < text.length) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += char;
      index += 1;
      continue;
    }
    if (char === '"' && field === '' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      index += 1;
      continue;
    }
    if (char === ',') {
      endField();
      index += 1;
      continue;
    }
    if (char === '\r') {
      index += text[index + 1] === '\n' ? 2 : 1;
      endRecord();
      continue;
    }
    if (char === '\n') {
      endRecord();
      index += 1;
      continue;
    }
    field += char;
    fieldStarted = true;
    index += 1;
  }
  if (field !== '' || record.length > 0 || fieldStarted) {
    endRecord();
  }
  return records;
}

/**
 * Quote a CSV field only when needed (comma, quote, line break, or leading /
 * trailing whitespace that some parsers trim).
 *
 * @param {string} value
 * @returns {string}
 */
function formatField(value) {
  if (/[",\r\n]/.test(value) || value !== value.trim()) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Parse `workspace-paths.csv`. Tolerant of a UTF-8 BOM, CRLF and a missing
 * header. Only exactly-two-column rows with a non-empty machine and path are
 * returned; malformed/extra-column rows are ignored rather than guessed at.
 *
 * @param {string} text
 * @returns {{ machine: string, workspacePath: string }[]}
 */
export function parseWorkspacePathsCsv(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }
  const records = parseCsvRecords(stripBom(text));
  const rows = [];
  let awaitingHeader = true;
  for (const record of records) {
    if (record.length === 1 && record[0] === '') {
      continue;
    }
    if (
      awaitingHeader &&
      record.length === 2 &&
      record[0].trim().toLowerCase() === WORKSPACE_PATHS_HEADER[0] &&
      record[1].trim().toLowerCase() === WORKSPACE_PATHS_HEADER[1].toLowerCase()
    ) {
      awaitingHeader = false;
      continue;
    }
    awaitingHeader = false;
    if (record.length !== 2) {
      continue;
    }
    const [machine, workspacePath] = record;
    if (machine === '' || workspacePath === '') {
      continue;
    }
    rows.push({ machine, workspacePath });
  }
  return rows;
}

/**
 * Format the header plus rows as UTF-8 CSV with '\n' line endings, including a
 * trailing line break. Fields are quoted as needed; only the two contract
 * columns are ever written.
 *
 * @param {{ machine: string, workspacePath: string }[]} rows
 * @returns {string}
 */
export function formatWorkspacePathsCsv(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const lines = [WORKSPACE_PATHS_HEADER.join(',')];
  for (const row of list) {
    if (!row || typeof row.machine !== 'string' || typeof row.workspacePath !== 'string') {
      throw new TypeError('formatWorkspacePathsCsv() expects rows with string machine and workspacePath.');
    }
    lines.push(`${formatField(row.machine)},${formatField(row.workspacePath)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Add `{ machine, workspacePath }` unless the exact pair already exists.
 * Existing rows (including several rows for one machine) keep their order;
 * a new pair is appended. When the pair already exists the original text is
 * returned untouched, preserving BOM/CRLF and invalid legacy lines.
 *
 * @param {string} text
 * @param {{ machine: string, workspacePath: string }} row
 * @returns {{ text: string, changed: boolean, rows: { machine: string, workspacePath: string }[] }}
 */
export function upsertWorkspacePathCsv(text, row) {
  const machine = row && row.machine;
  const workspacePath = row && row.workspacePath;
  if (
    typeof machine !== 'string' ||
    machine.length === 0 ||
    typeof workspacePath !== 'string' ||
    workspacePath.length === 0
  ) {
    throw new RoamingError(
      'WORKSPACE_PATH_INVALID',
      'A workspace path row needs a non-empty machine and workspacePath.',
    );
  }
  const input = typeof text === 'string' ? text : '';
  const rows = parseWorkspacePathsCsv(input);
  if (rows.some((existing) => existing.machine === machine && existing.workspacePath === workspacePath)) {
    return { text: input, changed: false, rows };
  }
  const nextRows = [...rows, { machine, workspacePath }];
  return { text: formatWorkspacePathsCsv(nextRows), changed: true, rows: nextRows };
}
