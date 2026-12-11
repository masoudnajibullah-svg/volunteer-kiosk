/**
 * Volunteer Kiosk backend (Google Apps Script web app).
 *
 * Production: paste into Extensions > Apps Script of the Google Sheet, then deploy
 * as a Web app (Execute as: Me, Who has access: Anyone). Access is NOT controlled by
 * the deployment setting; it is enforced here using two secrets stored in
 * Project Settings > Script Properties:
 *   KIOSK_KEY  - entered once on each kiosk device (clock in/out, read who is here)
 *   ADMIN_KEY  - entered by staff to open the admin area (edit, export, manage)
 * If a key is missing or shorter than MIN_KEY_LENGTH, every request is rejected
 * (fail closed).
 *
 * Demo: the public demo loads this same file in the browser together with
 * js/demo/fake-google.js, which imitates SpreadsheetApp etc. over localStorage.
 *
 * Sheet layout (row 1 = headers):
 *   Volunteers: Name | Added Date
 *   Logs:       Date | Volunteer Name | Clock In | Clock Out | Hours | Status
 */

const MIN_KEY_LENGTH = 16;
const LOCK_TIMEOUT_MS = 10000;
const MAX_NAME_LENGTH = 60;
const STATUS_IN = 'Clocked In';
const STATUS_DONE = 'Complete';
const COL = { DATE: 0, NAME: 1, IN: 2, OUT: 3, HOURS: 4, STATUS: 5 };

const ROLE = { KIOSK: 'kiosk', ADMIN: 'admin' };

// action -> { role required, whether it writes data, handler }
const ACTIONS = {
  ping:            { role: ROLE.KIOSK, write: false, run: () => ({}) },
  getKioskState:   { role: ROLE.KIOSK, write: false, run: getKioskState },
  clockIn:         { role: ROLE.KIOSK, write: true,  run: clockIn },
  clockOut:        { role: ROLE.KIOSK, write: true,  run: clockOut },
  verifyAdmin:     { role: ROLE.ADMIN, write: false, run: () => ({}) },
  getLogs:         { role: ROLE.ADMIN, write: false, run: getLogs },
  addVolunteer:    { role: ROLE.ADMIN, write: true,  run: addVolunteer },
  removeVolunteer: { role: ROLE.ADMIN, write: true,  run: removeVolunteer },
  addRecord:       { role: ROLE.ADMIN, write: true,  run: addRecord },
  updateRecord:    { role: ROLE.ADMIN, write: true,  run: updateRecord },
  deleteRecord:    { role: ROLE.ADMIN, write: true,  run: deleteRecord }
};

/** A rejected request. `code` lets the client react (e.g. AUTH -> ask for key). */
class RequestError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** GET no longer returns any data. All calls must be authenticated POSTs. */
function doGet() {
  return jsonResponse_({ success: false, code: 'METHOD', error: 'This endpoint only accepts POST requests.' });
}

function doPost(e) {
  let request;
  try {
    request = JSON.parse((e && e.postData && e.postData.contents) || '');
  } catch (err) {
    return jsonResponse_({ success: false, code: 'BAD_REQUEST', error: 'Request body must be JSON.' });
  }
  return jsonResponse_(handleRequest(request));
}

/** Authenticates, authorizes, locks (for writes) and dispatches one request. */
function handleRequest(request) {
  try {
    if (!request || typeof request !== 'object') throw new RequestError('BAD_REQUEST', 'Invalid request.');
    const action = ACTIONS.hasOwnProperty(request.action) ? ACTIONS[request.action] : null;
    if (!action) throw new RequestError('BAD_REQUEST', 'Unknown action.');

    const role = roleForKey_(request.key);
    if (!role || (action.role === ROLE.ADMIN && role !== ROLE.ADMIN)) {
      throw new RequestError('AUTH', 'Not authorized. Check the kiosk or admin key.');
    }

    if (!action.write) return Object.assign({ success: true }, action.run(request));

    // Serialize writes so two devices cannot interleave a read-check-write.
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
      throw new RequestError('BUSY', 'The system is busy. Please try again in a moment.');
    }
    try {
      return Object.assign({ success: true }, action.run(request));
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    if (err instanceof RequestError) return { success: false, code: err.code, error: err.message };
    console.error('Unexpected server error: ' + (err && err.stack ? err.stack : err));
    return { success: false, code: 'SERVER', error: 'Something went wrong on the server. Please try again.' };
  }
}

// ---------------------------------------------------------------------------
// Access control
// ---------------------------------------------------------------------------

function roleForKey_(key) {
  if (typeof key !== 'string' || key.length < MIN_KEY_LENGTH) return null;
  const props = PropertiesService.getScriptProperties();
  const adminKey = props.getProperty('ADMIN_KEY') || '';
  const kioskKey = props.getProperty('KIOSK_KEY') || '';
  if (adminKey.length >= MIN_KEY_LENGTH && safeEqual_(key, adminKey)) return ROLE.ADMIN;
  if (kioskKey.length >= MIN_KEY_LENGTH && safeEqual_(key, kioskKey)) return ROLE.KIOSK;
  return null;
}

/** Comparison whose running time does not depend on where the strings differ. */
function safeEqual_(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  }
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Kiosk actions
// ---------------------------------------------------------------------------

/** What a kiosk device needs: names, who is in, and today's total. No history. */
function getKioskState() {
  const today = formatDate_(new Date());
  const logs = readLogs_();
  let todayHours = 0;
  logs.forEach(l => {
    if (l.date === today && l.status === STATUS_DONE) todayHours += Number(l.hours) || 0;
  });
  return {
    volunteers: readVolunteers_().map(v => v.name),
    active: logs.filter(l => l.status === STATUS_IN).map(l => ({ name: l.name, date: l.date, clockIn: l.clockIn })),
    todayHours: round2_(todayHours)
  };
}

function clockIn(req) {
  const name = requireExistingVolunteer_(req.name);
  const open = findOpenShift_(readLogs_(), name);
  if (open) {
    throw new RequestError('ALREADY_IN', name + ' is already clocked in since ' + open.date + ' at ' + open.clockIn + '.');
  }
  const now = new Date();
  const date = formatDate_(now);
  const time = formatTime_(now);
  logsSheet_().appendRow([date, name, time, '', '', STATUS_IN]);
  return { name: name, date: date, time: time };
}

function clockOut(req) {
  const name = requireExistingVolunteer_(req.name);
  const open = findOpenShift_(readLogs_(), name);
  if (!open) throw new RequestError('NOT_IN', name + ' is not clocked in.');

  const now = new Date();
  const time = formatTime_(now);
  // Use the full date, so a shift left open overnight is measured correctly.
  const start = toDateTime_(open.date, open.clockIn);
  const hours = start ? round2_(Math.max(0, (now - start) / 3600000)) : 0;

  const sheet = logsSheet_();
  sheet.getRange(open.row, COL.OUT + 1).setValue(time);
  sheet.getRange(open.row, COL.HOURS + 1).setValue(hours);
  sheet.getRange(open.row, COL.STATUS + 1).setValue(STATUS_DONE);
  return { name: name, time: time, hours: hours };
}

// ---------------------------------------------------------------------------
// Admin actions
// ---------------------------------------------------------------------------

function getLogs() {
  return { logs: readLogs_().map(l => ({
    date: l.date, name: l.name, clockIn: l.clockIn, clockOut: l.clockOut, hours: l.hours, status: l.status
  })) };
}

function addVolunteer(req) {
  const name = validateName_(req.name);
  if (findVolunteer_(name)) throw new RequestError('DUPLICATE', 'A volunteer named ' + name + ' already exists.');
  volunteersSheet_().appendRow([name, formatDate_(new Date())]);
  return { name: name };
}

/** Removes the name from the list. Their past shift history is kept in Logs. */
function removeVolunteer(req) {
  const name = validateName_(req.name);
  const volunteer = findVolunteer_(name);
  if (!volunteer) throw new RequestError('NOT_FOUND', 'Volunteer not found.');
  if (findOpenShift_(readLogs_(), volunteer.name)) {
    throw new RequestError('ALREADY_IN', volunteer.name + ' is clocked in. Clock them out before removing them.');
  }
  volunteersSheet_().deleteRow(volunteer.row);
  return { name: volunteer.name };
}

/** Adds a shift by hand. req: { name, date, clockIn, clockOut? } */
function addRecord(req) {
  const name = requireExistingVolunteer_(req.name);
  const shift = validateShift_(req.date, req.clockIn, req.clockOut);
  const logs = readLogs_();
  checkShiftFits_(logs, name, shift, -1);
  const hours = shift.clockOut ? round2_((shift.end - shift.start) / 60) : '';
  logsSheet_().appendRow([shift.date, name, shift.clockIn, shift.clockOut, hours, shift.clockOut ? STATUS_DONE : STATUS_IN]);
  return {};
}

/** Changes the times of one shift. req: { name, date, origClockIn, clockIn, clockOut? } */
function updateRecord(req) {
  const name = validateName_(req.name);
  const date = validateDate_(req.date);
  const logs = readLogs_();
  const target = findRecord_(logs, name, date, req.origClockIn);
  const shift = validateShift_(date, req.clockIn, req.clockOut);
  checkShiftFits_(logs, target.name, shift, target.row);

  const hours = shift.clockOut ? round2_((shift.end - shift.start) / 60) : '';
  const sheet = logsSheet_();
  sheet.getRange(target.row, COL.IN + 1).setValue(shift.clockIn);
  sheet.getRange(target.row, COL.OUT + 1).setValue(shift.clockOut);
  sheet.getRange(target.row, COL.HOURS + 1).setValue(hours);
  sheet.getRange(target.row, COL.STATUS + 1).setValue(shift.clockOut ? STATUS_DONE : STATUS_IN);
  return {};
}

/** Deletes one shift. req: { name, date, clockIn } */
function deleteRecord(req) {
  const name = validateName_(req.name);
  const date = validateDate_(req.date);
  const target = findRecord_(readLogs_(), name, date, req.clockIn);
  logsSheet_().deleteRow(target.row);
  return {};
}

// ---------------------------------------------------------------------------
// Validation and business rules
// ---------------------------------------------------------------------------

/**
 * Names must start with a letter and contain only letters, spaces, apostrophes,
 * periods and hyphens. Starting with a letter also blocks spreadsheet formula
 * injection (values beginning with = + - @), and the character set blocks HTML.
 */
function validateName_(raw) {
  const name = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!name) throw new RequestError('INVALID', 'Please enter a name.');
  if (name.length > MAX_NAME_LENGTH) throw new RequestError('INVALID', 'Names must be ' + MAX_NAME_LENGTH + ' characters or fewer.');
  if (!/^\p{L}[\p{L}\p{M} .'\u2019-]*$/u.test(name)) {
    throw new RequestError('INVALID', 'Names can only use letters, spaces, apostrophes, periods and hyphens, and must start with a letter.');
  }
  return name;
}

/** "M/D/YYYY", a real calendar date, not in the future. Returns the normalized form. */
function validateDate_(raw) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(raw == null ? '' : raw).trim());
  const d = m ? new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2])) : null;
  if (!d || d.getMonth() !== Number(m[1]) - 1 || d.getDate() !== Number(m[2]) || d.getFullYear() < 2000) {
    throw new RequestError('INVALID', 'Please enter a valid date.');
  }
  const today = new Date();
  today.setHours(23, 59, 59, 999);
  if (d > today) throw new RequestError('INVALID', 'Shifts cannot be added for future dates.');
  return formatDate_(d);
}

/** "h:mm AM/PM" -> minutes since midnight, or null. */
function parseTime_(raw) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(normalizeSpaces_(raw));
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 1 || h > 12 || min > 59) return null;
  const pm = m[3].toUpperCase() === 'PM';
  if (h === 12) h = 0;
  return (pm ? h + 12 : h) * 60 + min;
}

function validateShift_(rawDate, rawIn, rawOut) {
  const date = validateDate_(rawDate);
  const start = parseTime_(rawIn);
  if (start === null) throw new RequestError('INVALID', 'Please enter a valid clock-in time.');
  const hasOut = rawOut != null && String(rawOut).trim() !== '';
  const end = hasOut ? parseTime_(rawOut) : null;
  if (hasOut && end === null) throw new RequestError('INVALID', 'Please enter a valid clock-out time.');
  if (hasOut && end <= start) throw new RequestError('INVALID', 'Clock-out time must be after clock-in time.');
  return {
    date: date,
    start: start,
    end: end,
    clockIn: minutesToTime_(start),
    clockOut: hasOut ? minutesToTime_(end) : ''
  };
}

/**
 * A shift may not overlap another shift of the same person on the same day, and a
 * person may have only one open (not clocked out) shift. An open shift is treated
 * as lasting until the end of its day. Back-to-back shifts (9-12 then 12-3) are allowed.
 */
function checkShiftFits_(logs, name, shift, ignoreRow) {
  const key = name.toLowerCase();
  const newEnd = shift.end === null ? 24 * 60 : shift.end;
  logs.forEach(l => {
    if (l.row === ignoreRow || l.name.toLowerCase() !== key) return;
    if (shift.end === null && l.status === STATUS_IN) {
      throw new RequestError('ALREADY_IN', name + ' already has an open shift on ' + l.date + '. Close it first.');
    }
    if (l.date !== shift.date) return;
    const exStart = parseTime_(l.clockIn);
    if (exStart === null) return;
    const exOut = parseTime_(l.clockOut);
    const exEnd = exOut === null ? 24 * 60 : exOut;
    if (shift.start < exEnd && exStart < newEnd) {
      throw new RequestError('OVERLAP', name + ' already has a shift that overlaps this time (' +
        l.clockIn + (l.clockOut ? ' to ' + l.clockOut : ', still clocked in') + ').');
    }
  });
}

function requireExistingVolunteer_(raw) {
  const volunteer = findVolunteer_(validateName_(raw));
  if (!volunteer) throw new RequestError('NOT_FOUND', 'That volunteer is not on the list.');
  return volunteer.name;
}

// ---------------------------------------------------------------------------
// Sheet access
// ---------------------------------------------------------------------------

function volunteersSheet_() { return sheet_('Volunteers'); }
function logsSheet_() { return sheet_('Logs'); }

function sheet_(name) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet) throw new Error('Missing sheet tab: ' + name);
  return sheet;
}

/** Display values are what the sheet shows, so dates and times come back as text. */
function readVolunteers_() {
  return volunteersSheet_().getDataRange().getDisplayValues().slice(1)
    .map((r, i) => ({ row: i + 2, name: normalizeSpaces_(r[0]) }))
    .filter(v => v.name);
}

function readLogs_() {
  return logsSheet_().getDataRange().getDisplayValues().slice(1)
    .map((r, i) => ({
      row: i + 2,
      date: normalizeSpaces_(r[COL.DATE]),
      name: normalizeSpaces_(r[COL.NAME]),
      clockIn: normalizeSpaces_(r[COL.IN]),
      clockOut: normalizeSpaces_(r[COL.OUT]),
      hours: normalizeSpaces_(r[COL.HOURS]),
      status: normalizeSpaces_(r[COL.STATUS])
    }))
    .filter(l => l.date && l.name);
}

function findVolunteer_(name) {
  const key = name.toLowerCase();
  return readVolunteers_().find(v => v.name.toLowerCase() === key) || null;
}

/** Most recent open shift for a person, or null. */
function findOpenShift_(logs, name) {
  const key = name.toLowerCase();
  for (let i = logs.length - 1; i >= 0; i--) {
    if (logs[i].status === STATUS_IN && logs[i].name.toLowerCase() === key) return logs[i];
  }
  return null;
}

/** A shift is identified by person + date + clock-in time (unique, since overlaps are rejected). */
function findRecord_(logs, name, date, rawClockIn) {
  const start = parseTime_(rawClockIn);
  const key = name.toLowerCase();
  const record = start === null ? null : logs.find(l =>
    l.name.toLowerCase() === key && l.date === date && parseTime_(l.clockIn) === start);
  if (!record) throw new RequestError('NOT_FOUND', 'That shift was not found. It may have been changed on another device; please reload.');
  return record;
}

// ---------------------------------------------------------------------------
// Formatting helpers (built by hand so output never depends on locale quirks,
// e.g. some browsers put a narrow no-break space before "PM")
// ---------------------------------------------------------------------------

function formatDate_(d) {
  return (d.getMonth() + 1) + '/' + d.getDate() + '/' + d.getFullYear();
}

function formatTime_(d) {
  return minutesToTime_(d.getHours() * 60 + d.getMinutes());
}

function minutesToTime_(total) {
  const h24 = Math.floor(total / 60);
  const min = total % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return h12 + ':' + (min < 10 ? '0' : '') + min + ' ' + (h24 >= 12 ? 'PM' : 'AM');
}

function toDateTime_(date, time) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date);
  const minutes = parseTime_(time);
  if (!m || minutes === null) return null;
  return new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2]), Math.floor(minutes / 60), minutes % 60);
}

function normalizeSpaces_(value) {
  return String(value == null ? '' : value).replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function round2_(n) {
  return Math.round(n * 100) / 100;
}

function jsonResponse_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
