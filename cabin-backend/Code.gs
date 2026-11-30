/**
 * The Lund Cabin guest site: backend.
 * One Google Sheet holds every list. Photos go to a Drive folder.
 * Run setup() once, then Deploy > New deployment > Web app
 * (Execute as: Me, Who has access: Anyone).
 */

const TABS = {
  Groceries:   ['id', 'text', 'note', 'checked', 'added', 'cleared_at'],
  Maintenance: ['id', 'what', 'where', 'urg', 'note', 'photo', 'added', 'cleared_at'],
  Inventory:   ['id', 'item', 'where', 'cat', 'common', 's', 'cleared_at'],
  Checkout:    ['id', 'text', 'checked', 'order'],
  Pantry:      ['key', 'place', 'label', 'src', 'at'],
  Amenities:   ['id', 'item', 'place', 'note', 'order'],
  Bring:       ['id', 'item', 'note', 'order', 'season'],
};
const LIST_TAB = { groceries: 'Groceries', maintenance: 'Maintenance', inventory: 'Inventory', checkout: 'Checkout', amenities: 'Amenities', bring: 'Bring' };
// Only the owners can change these. Their passcode lives in Project Settings > Script properties as EDIT_KEY.
const OWNER_LISTS = ['amenities', 'bring'];
// Starting rows, written once when a tab is first created. Edit them on the site or right in the Sheet.
const SEED = {
  Amenities: [
    ['WiFi', 'both', 'Same network in both'],
    ['Full kitchen', 'both', ''],
    ['Pots, pans, utensils and serving stuff', 'cabin', 'Plus mugs, a coffee grinder and a knife set'],
    ['Dishwasher', 'cabin', ''],
    ['Sheets and pillowcases', 'both', ''],
    ['Towels', 'both', ''],
    ['Wood stove and gas fireplace', 'cabin', ''],
    ['Firewood and kindling', 'cabin', 'Big stack on the east side of the cabin'],
    ['Board games, cards and cribbage', 'cabin', ''],
    ['Yard games and Jarts', 'cabin', 'Cabin garage'],
    ['Fish cleaning station and chest freezer', 'both', 'Back room of the detached garage'],
    ['First aid kit', 'both', ''],
    ['Fire extinguisher', 'cabin', 'Floor by the kitchen cabinets, wood stove side'],
  ],
  Bring: [
    ['Groceries', 'Check the pantry photos first', 'both'],
    ['Boots', 'For the peninsula until the boardwalk is done', 'both'],
    ['Blaze orange', 'During deer season', 'winter'],
    ['Lac du Flambeau fishing license', "If you're fishing. Sold at Lac du Flambeau Campground & Marina", 'both'],
  ],
};
const BOOL = ['checked', 'common'];
const KEEP_DAYS = 30;
const SITE = 'https://elliotlund.com/cabin/';

/* ---------- One-time setup ---------- */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let ss;
  const id = props.getProperty('SHEET_ID');
  if (id) ss = SpreadsheetApp.openById(id);
  else { ss = SpreadsheetApp.create('Lund Cabin Guest Site'); props.setProperty('SHEET_ID', ss.getId()); }

  const oldPantry = ss.getSheetByName('Pantry');
  if (oldPantry && oldPantry.getLastRow() > 0 && oldPantry.getRange(1, 2).getValue() !== 'place') oldPantry.clear();

  Object.keys(TABS).forEach(name => sheet_(name, ss));
  const blank = ss.getSheetByName('Sheet1');
  if (blank && ss.getSheets().length > 1) ss.deleteSheet(blank);

  const co = ss.getSheetByName('Checkout');
  if (co.getLastRow() === 1) {
    ['Strip the beds, sheets in the washer', 'Run the dishwasher', 'Open food out of the fridge',
     'Trash to the garage bin', 'Thermostat to ___°F', 'Windows shut, doors locked, garage closed']
      .forEach((t, i) => co.appendRow([uid_(), t, false, i + 1]));
  }
  const pa = ss.getSheetByName('Pantry');
  if (pa.getLastRow() === 1) {
    [['cabin_fridge', 'Cabin', 'Fridge'], ['cabin_freezer', 'Cabin', 'Freezer'], ['cabin_spice', 'Cabin', 'Spices'],
     ['bunk_fridge', 'Bunkhouse', 'Fridge'], ['bunk_freezer', 'Bunkhouse', 'Freezer'], ['bunk_spice', 'Bunkhouse', 'Spices']]
      .forEach(([k, pl, l]) => pa.appendRow([k, pl, l, '', '']));
  }
  if (!props.getProperty('FOLDER_ID')) {
    props.setProperty('FOLDER_ID', DriveApp.createFolder('Lund Cabin Photos').getId());
  }
  Logger.log('Sheet: ' + ss.getUrl());
}

/* Run this once from the editor to approve email and get a test message. */
function testNotify() {
  notify_('Test from the cabin site', 'Notifications are working. You will get an email when a guest reports something broken, marks a garage supply low or missing, or finishes the checkout list.');
}

/* ---------- Web app ---------- */
function doGet(e) {
  if (e && e.parameter && e.parameter.cam) return json_(cam_());
  return json_(state_());
}

/* ---------- Cabin Cam ----------
   The site asks here for the latest snapshot so the camera's own address never
   appears in the page. The page checks the picture for people before showing it. */
const CAM_ID = 'zOG4ez';
function cam_() {
  try {
    const r = UrlFetchApp.fetch('https://webcam.io/webcams/' + CAM_ID + '/latest_hd.jpg', { muteHttpExceptions: true, followRedirects: true });
    if (r.getResponseCode() !== 200) return { ok: false };
    const bytes = r.getContent();
    const verdict = peopleCheck_(bytes);           // 'yes', 'no', or null when no Claude key is set
    if (verdict === 'yes') return { ok: true, people: true, at: Date.now() };   // the picture never leaves the server
    return { ok: true, img: 'data:image/jpeg;base64,' + Utilities.base64Encode(bytes), checked: verdict === 'no', at: Date.now() };
  } catch (err) { return { ok: false }; }
}

// Asks Claude whether anyone is in the picture. Needs ANTHROPIC_KEY in Project Settings > Script properties.
// Each new snapshot is checked once; the answer is remembered for 6 hours. Any error counts as "yes".
function peopleCheck_(bytes) {
  const key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_KEY');
  if (!key) return null;
  const id = 'cam2:' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, bytes));
  const cache = CacheService.getScriptCache(), hit = cache.get(id);
  if (hit) return hit;
  let verdict = 'yes', answered = false;
  try {
    const res = claudeCall_(key, bytes);
    if (res.getResponseCode() === 200) {
      const text = (JSON.parse(res.getContentText()).content || []).map(c => c.text || '').join('').trim().toUpperCase();
      if (/^(YES|NO)\b/.test(text)) { verdict = text.startsWith('NO') ? 'no' : 'yes'; answered = true; }
    }
  } catch (err) { verdict = 'yes'; }
  if (answered) cache.put(id, verdict, 21600);   // errors aren't remembered, so the next look tries again
  return verdict;
}
function claudeCall_(key, bytes) {
    return UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      payload: JSON.stringify({
        model: 'claude-haiku-5-5', max_tokens: 1024,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Utilities.base64Encode(bytes) } },
          { type: 'text', text: 'This is a still from a cabin yard camera. At night it is black-and-white infrared. ' +
            'Is any person, or any part of a person, visible anywhere in it? Include people far away, partly hidden, ' +
            'inside windows, in shadow, or lit only by a headlamp, flashlight or fire. Ignore statues and decorations. ' +
            'Answer with only YES or NO. If you are unsure, answer YES.' }
        ] }]
      })
    });
}
// Run from the editor to see Claude's raw answer for the current snapshot.
function testClaude() {
  const key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_KEY');
  if (!key) return Logger.log('No ANTHROPIC_KEY set');
  const img = UrlFetchApp.fetch('https://webcam.io/webcams/' + CAM_ID + '/latest_hd.jpg', { followRedirects: true }).getContent();
  const res = claudeCall_(key, img);
  const body = JSON.parse(res.getContentText());
  Logger.log(res.getResponseCode() + ' answer: ' + (body.content || []).filter(c => c.type === 'text').map(c => c.text).join(' ') + ' | stop: ' + body.stop_reason + ' | ' + JSON.stringify(body.usage || body.error));
}

function testCam() { Logger.log(cam_().ok ? 'Cam OK' : 'Cam failed'); }

function doPost(e) {
  const req = JSON.parse(e.postData.contents || '{}');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const out = handle_(req);
    return json_(Object.assign({ ok: true }, out || {}));
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function handle_(r) {
  const now = Date.now();
  if (r.op === 'signin' || r.op === 'setkey' || OWNER_LISTS.indexOf(r.list) >= 0) owner_(r.key);
  switch (r.op) {
    case 'signin':
      return {};
    case 'rename': {   // name a custom photo spot (keys starting with x)
      if (!/^x/.test(String(r.key || ''))) throw new Error('Not allowed');
      const sh = ss_().getSheetByName('Pantry'), vals = sh.getDataRange().getValues();
      for (let i = 1; i < vals.length; i++) if (vals[i][0] === r.key) sh.getRange(i + 1, 3).setValue(String(r.label || '').slice(0, 30));
      return {};
    }
    case 'unspot': {   // delete a custom photo spot (keys starting with x)
      if (!/^x/.test(String(r.key || ''))) throw new Error('Not allowed');
      const sh = ss_().getSheetByName('Pantry'), vals = sh.getDataRange().getValues();
      for (let i = vals.length - 1; i >= 1; i--) if (vals[i][0] === r.key) sh.deleteRow(i + 1);
      return {};
    }
    case 'setkey': {
      const k = String(r.newKey || '').trim();
      if (k.length < 4) throw new Error('Use at least 4 characters');
      PropertiesService.getScriptProperties().setProperty('EDIT_KEY', k);
      return {};
    }
    case 'remove': {
      if (OWNER_LISTS.indexOf(r.list) < 0) throw new Error('Not allowed');
      const sh = tab_(r.list), ids = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
      for (let i = ids.length - 1; i >= 1; i--) if (String(ids[i][0]) === String(r.id)) sh.deleteRow(i + 1);
      return {};
    }
    case 'add': {
      const sh = tab_(r.list), cols = TABS[sh.getName()];
      const item = Object.assign({}, r.item, { added: now, cleared_at: '' });
      sh.appendRow(cols.map(c => item[c] === undefined ? '' : item[c]));
      if (r.list === 'maintenance') {
        notify_('Something broke: ' + (item.what || 'new report'),
          [item.what, item.where ? 'Where: ' + item.where : '', item.urg ? 'Urgency: ' + item.urg : '',
           item.note ? 'Note: ' + item.note : '', item.photo ? 'Photo: ' + item.photo : ''].filter(String).join('\n'));
      }
      return {};
    }
    case 'update':
      if (r.list === 'inventory' && r.fields && (r.fields.s === 'low' || r.fields.s === 'missing')) {
        const row = findRow_('inventory', r.id);
        if (row) notify_(row.item + ' is ' + (r.fields.s === 'low' ? 'running low' : 'missing'),
          row.item + (row.where ? ' (' + row.where + ')' : '') + ' was marked ' + r.fields.s + ' in the garage list.');
      }
      setFields_(r.list, r.id, r.fields);
      return {};
    case 'clear':
      (r.ids || []).forEach(id => setFields_(r.list, id, { cleared_at: now }));
      return {};
    case 'restore':
      (r.ids || []).forEach(id => setFields_(r.list, id, r.list === 'groceries' ? { cleared_at: '', checked: false } : { cleared_at: '' }));
      return {};
    case 'checkoutSet': {
      const before = rows_('Checkout');
      const wasDone = before.length > 0 && before.every(x => x.checked);
      (r.items || []).forEach(x => setFields_('checkout', x.id, { checked: !!x.checked }));
      const after = rows_('Checkout');
      if (!wasDone && after.length > 0 && after.every(x => x.checked)) {
        notify_('Guests finished the checkout list', after.map(x => '✓ ' + x.text).join('\n'));
      }
      return {};
    }
    case 'photo': {
      const src = savePhoto_(r.dataUrl, (r.key || 'photo') + '-' + Utilities.formatDate(new Date(), 'America/Chicago', 'yyyy-MM-dd-HHmm'));
      if (r.key) {
        const sh = ss_().getSheetByName('Pantry'), vals = sh.getDataRange().getValues();
        let found = false;
        for (let i = 1; i < vals.length; i++) if (vals[i][0] === r.key) { sh.getRange(i + 1, 4, 1, 2).setValues([[src, now]]); found = true; }
        // A new photo spot someone added and named on the site
        if (!found && r.label) sh.appendRow([r.key, String(r.place || 'Cabin'), String(r.label).slice(0, 30), src, now]);
      }
      return { src: src, at: now };
    }
    default:
      throw new Error('Unknown op: ' + r.op);
  }
}

/* ---------- Owner passcode ---------- */
function owner_(key) {
  const want = PropertiesService.getScriptProperties().getProperty('EDIT_KEY');
  if (!want) { newPasscode_(); throw new Error('Passcode emailed to the owner'); }
  if (String(key || '') !== want) { Utilities.sleep(1500); throw new Error('Wrong passcode'); }
}

// First sign-in attempt with no passcode set: make one and email it to the owner.
// To change it later, edit or delete EDIT_KEY in Project Settings > Script properties.
function newPasscode_() {
  const words = ['loon', 'pine', 'walleye', 'birch', 'canoe', 'muskie', 'cedar', 'otter', 'aspen', 'heron', 'maple', 'eagle', 'trout', 'spruce', 'moose', 'perch'];
  const pick = () => words[Math.floor(Math.random() * words.length)];
  const code = pick() + '-' + pick() + '-' + (1000 + Math.floor(Math.random() * 9000));
  PropertiesService.getScriptProperties().setProperty('EDIT_KEY', code);
  notify_('Your owner passcode', 'Owner passcode for editing What to bring and What\'s provided:\n\n' + code +
    '\n\nOn the site, open either panel, tap Owner sign-in at the bottom and enter it. Share it with Grace.' +
    '\nTo change it, edit EDIT_KEY in the Apps Script project under Project Settings > Script properties.');
}

/* ---------- Email to the owner (best effort) ---------- */
function notify_(subject, body) {
  try {
    const to = Session.getEffectiveUser().getEmail();
    if (!to) return;
    MailApp.sendEmail(to, '[Lund Cabin] ' + subject, body + '\n\n' + SITE);
  } catch (err) {
    console.log('notify failed: ' + err);
  }
}

/* ---------- Reading ---------- */
function state_() {
  const cutoff = Date.now() - KEEP_DAYS * 864e5;
  const out = { groceries: [], maintenance: [], inventory: [], checkout: [], pantry: {}, cleared: [], amenities: [], bring: [] };
  ['groceries', 'maintenance', 'inventory'].forEach(list => {
    rows_(LIST_TAB[list]).forEach(o => {
      const c = o.cleared_at;
      delete o.cleared_at;
      if (!c) out[list].push(o);
      else if (c >= cutoff) out.cleared.push({ list: list, at: c, data: o });
    });
  });
  out.cleared.sort((a, b) => b.at - a.at);
  out.checkout = rows_('Checkout').sort((a, b) => (a.order || 0) - (b.order || 0));
  rows_('Pantry').forEach(p => out.pantry[p.key] = { place: p.place, label: p.label, src: p.src || null, at: p.at || null });
  out.amenities = rows_('Amenities').sort((a, b) => (a.order || 0) - (b.order || 0));
  out.bring = rows_('Bring').sort((a, b) => (a.order || 0) - (b.order || 0));
  return out;
}

function rows_(name) {
  const vals = sheet_(name).getDataRange().getValues();
  const head = vals.shift();
  return vals.filter(r => r[0] !== '').map(r => {
    const o = {};
    head.forEach((h, i) => {
      let v = r[i];
      if (v instanceof Date) v = v.getTime();
      if (BOOL.indexOf(h) >= 0) v = v === true || String(v).toUpperCase() === 'TRUE';
      o[h] = v;
    });
    o.id = String(o.id || o.key || '');
    return o;
  });
}

function findRow_(list, id) {
  return rows_(LIST_TAB[list]).filter(o => o.id === String(id))[0] || null;
}

/* ---------- Writing helpers ---------- */
function setFields_(list, id, fields) {
  const sh = tab_(list), cols = TABS[sh.getName()];
  const vals = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
  for (let i = 1; i < vals.length; i++) {
    if (String(vals[i][0]) === String(id)) {
      Object.entries(fields || {}).forEach(([k, v]) => {
        const c = cols.indexOf(k);
        if (c >= 0) sh.getRange(i + 1, c + 1).setValue(v);
      });
      return;
    }
  }
}

function savePhoto_(dataUrl, name) {
  const m = String(dataUrl).match(/^data:(image\/[a-z]+);base64,(.+)$/);
  if (!m) throw new Error('Bad image');
  const blob = Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], name + '.jpg');
  const folder = DriveApp.getFolderById(PropertiesService.getScriptProperties().getProperty('FOLDER_ID'));
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w1200';
}

function tab_(list) {
  const name = LIST_TAB[list];
  if (!name) throw new Error('Unknown list: ' + list);
  return sheet_(name);
}
// Gets a tab, creating it with its header row if it doesn't exist yet.
function sheet_(name, ss) {
  ss = ss || ss_();
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0 && TABS[name]) {
    sh.appendRow(TABS[name]);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, TABS[name].length).setFontWeight('bold');
    (SEED[name] || []).forEach((row, i) => sh.appendRow(name === 'Bring' ? [uid_(), row[0], row[1], i + 1, row[2]] : [uid_()].concat(row, [i + 1])));
  } else if (TABS[name] && sh.getLastColumn() < TABS[name].length) {
    // A column was added to this tab since it was made: add its header.
    TABS[name].forEach((h, i) => { if (i >= sh.getLastColumn()) sh.getRange(1, i + 1).setValue(h).setFontWeight('bold'); });
    if (name === 'Bring') {
      const vals = sh.getDataRange().getValues(), col = TABS.Bring.indexOf('season') + 1;
      for (let i = 1; i < vals.length; i++) if (vals[i][0] !== '') sh.getRange(i + 1, col).setValue(vals[i][1] === 'Blaze orange' ? 'winter' : 'both');
    }
  }
  return sh;
}
function ss_() { return SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('SHEET_ID')); }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function uid_() { return Math.random().toString(36).slice(2, 9); }
