// ==UserScript==
// @name         Incident Range Counter + QA Logger (v6)
// @namespace    incident-range-scraper
// @version      6.0
// @description  Admin site: count incidents in a date/time range, and log QA notes from a panel that opens beside the "Edit Incident Code" popup. incidentcode.com: original QA logger, kept so older saved entries can still be exported.
// @match        https://admin.policepriority.com/*
// @match        https://incidentcode.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // SHARED HELPERS
  // =========================================================================

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function makeDraggable(panel, handle, onDragStart) {
    let dragging = false, offX = 0, offY = 0;
    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('[data-nodrag]')) return;
      dragging = true;
      const r = panel.getBoundingClientRect();
      offX = e.clientX - r.left;
      offY = e.clientY - r.top;
      if (onDragStart) onDragStart();
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      panel.style.left = `${e.clientX - offX}px`;
      panel.style.top = `${e.clientY - offY}px`;
      panel.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => { dragging = false; });
  }

  function basePanelStyle() {
    return `
      position: fixed; top: 80px; right: 20px; z-index: 999999;
      background: #fff; border: 1px solid #ccc; border-radius: 8px;
      box-shadow: 0 4px 16px rgba(0,0,0,0.2); padding: 14px; width: 300px;
      font-family: -apple-system, Segoe UI, Arial, sans-serif; font-size: 13px; color: #222;
      max-height: 90vh; overflow-y: auto; box-sizing: border-box; text-align: left;
    `;
  }

  // Tab-separated text pastes into Excel/Sheets as proper columns.
  // includeHeaders=false when pasting under an existing header row.
  function toTSV(headers, rows, includeHeaders = true) {
    const clean = (v) => String(v || '').replace(/\t/g, ' ').replace(/\r?\n/g, ' ');
    const lines = includeHeaders ? [headers.join('\t')] : [];
    for (const r of rows) {
      lines.push(headers.map((h) => clean(r[h])).join('\t'));
    }
    return lines.join('\n');
  }

  function downloadCSV(filenamePrefix, headers, rows) {
    const esc = (v) => `"${String(v || '').replace(/"/g, '""')}"`;
    const lines = [headers.join(',')];
    for (const r of rows) {
      lines.push(headers.map((h) => esc(r[h])).join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${filenamePrefix}-${Date.now()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // Matches a site label like "7 - Eleven - 40841 [656-15147]".
  const SITE_LABEL_PATTERN = /\[[^\[\]]{2,20}\]\s*$/;

  function scrapeSiteLabel(root) {
    const scope = root || document;
    const candidates = scope.querySelectorAll('h1, h2, h3, h4, strong, b, div, span, p, a, td');
    for (const el of candidates) {
      if (el.children.length > 0) continue; // text-only leaves
      const text = (el.textContent || '').trim();
      if (!text || text.length > 120) continue;
      if (SITE_LABEL_PATTERN.test(text)) return text;
    }
    return '';
  }

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  }

  function escapeHTML(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // =========================================================================
  // ADMIN SITE — incident table helpers (shared by counter + QA panel)
  // =========================================================================

  // Fallback column positions if a header can't be found:
  // # | Location Name | URL | Comments | Incd Code | Created At | Videos
  const DEFAULT_COLS = { '#': 0, 'location name': 1, 'url': 2, 'comments': 3, 'incd code': 4, 'created at': 5, 'videos': 6 };

  function colIndex(tr, name) {
    const want = name.toLowerCase();
    const isMatch = (th) => th.textContent.replace(/\s+/g, ' ').trim().toLowerCase() === want;
    const table = tr.closest('table');
    let th = table ? Array.from(table.querySelectorAll('th')).find(isMatch) : null;
    if (!th) th = Array.from(document.querySelectorAll('th')).find(isMatch);
    if (th && th.cellIndex >= 0) return th.cellIndex;
    return want in DEFAULT_COLS ? DEFAULT_COLS[want] : -1;
  }

  function cellOf(tr, name) {
    const i = colIndex(tr, name);
    return i >= 0 ? (tr.cells[i] || null) : null;
  }

  // Incident rows have a "Public Link". This excludes the
  // "Last 25 Incident Views" side table.
  function isIncidentRow(tr) {
    return Array.from(tr.querySelectorAll('td a')).some((a) => a.textContent.trim() === 'Public Link');
  }

  function getIncidentRows() {
    return Array.from(document.querySelectorAll('tr')).filter(isIncidentRow);
  }

  // Parses what the table shows, e.g. "12/2/2026 12:09:05am", as LOCAL time,
  // the same clock the datetime pickers in the panel use.
  const SHOWN_DATE_RE = /(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i;

  function parseShownDate(text) {
    const m = SHOWN_DATE_RE.exec(text || '');
    if (!m) return null;
    let h = parseInt(m[4], 10);
    const ap = (m[7] || '').toLowerCase().replace(/\./g, '');
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    const d = new Date(+m[3], +m[1] - 1, +m[2], h, +m[5], +(m[6] || 0));
    return isNaN(d.getTime()) ? null : d;
  }

  function rowDate(tr) {
    const c = cellOf(tr, 'Created At');
    if (c) {
      const d = parseShownDate(c.textContent);
      if (d) return d;
      const t = c.querySelector('time[datetime]');
      if (t) {
        const d2 = new Date(t.getAttribute('datetime'));
        if (!isNaN(d2.getTime())) return d2;
      }
    }
    const t = tr.querySelector('time[datetime]');
    if (t) {
      const d = parseShownDate(t.textContent) || new Date(t.getAttribute('datetime'));
      if (d && !isNaN(d.getTime())) return d;
    }
    // Last resort: scan cells right-to-left, skipping Comments (agents type dates in there).
    const commentsIdx = colIndex(tr, 'Comments');
    for (let i = tr.cells.length - 1; i >= 0; i--) {
      if (i === commentsIdx) continue;
      const d = parseShownDate(tr.cells[i].textContent);
      if (d) return d;
    }
    return null;
  }

  function rowId(tr) {
    const c = cellOf(tr, '#') || tr.cells[0];
    return c ? c.textContent.trim() : '';
  }

  function rowInfo(tr) {
    const loc = cellOf(tr, 'Location Name');
    const codeCell = cellOf(tr, 'Incd Code');
    const pub = Array.from(tr.querySelectorAll('a')).find((a) => a.textContent.trim() === 'Public Link');
    let url = '';
    if (pub) {
      const href = pub.getAttribute('href') || '';
      if (href && href !== '#' && !/^javascript:/i.test(href)) url = pub.href;
    }
    const codeMatch = codeCell ? codeCell.textContent.match(/\d{4,}/) : null;
    return {
      rowId: rowId(tr),
      siteLabel: loc ? loc.textContent.trim() : '',
      url,
      code: codeMatch ? codeMatch[0] : '',
      at: Date.now(),
    };
  }

  function fmtDate(d) {
    return d ? d.toLocaleString([], { month: 'numeric', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '—';
  }

  // =========================================================================
  // PANEL 1: ADMIN SITE — Incident Range Counter
  // =========================================================================

  function buildCounterPanel() {
    let running = false;
    let stopRequested = false;
    let resumable = null; // state kept so a stalled run can be continued

    const POLL_MS = 250;
    // Timeouts are counted in polls, not wall-clock time. Chrome slows timers
    // in background tabs, and a wall-clock timeout made v5 give up early.
    const PAGE_LOAD_POLLS = 60;   // about 15 s in a visible tab
    const SETTLE_MS = 250;
    const MAX_CLICK_CYCLES = 3;
    const MAX_PAGES = 3000;

    const isOurs = (el) => !!el.closest('#irs-panel, #qaa-panel');
    const isVisible = (el) => el.getClientRects().length > 0;

    function findPagerButton(label) {
      const want = label.toLowerCase();
      const els = Array.from(document.querySelectorAll('button, a, span[role="button"], li > span'));
      return els.find((el) =>
        (el.textContent || '').trim().toLowerCase() === want &&
        !isOurs(el) && isVisible(el) && !el.disabled &&
        !el.closest('.disabled') && el.getAttribute('aria-disabled') !== 'true'
      ) || null;
    }

    function findPageInput() {
      const anchor = findPagerButton('next') || findPagerButton('previous');
      let n = anchor ? anchor.parentElement : null;
      for (let i = 0; n && i < 5; i++, n = n.parentElement) {
        const inp = Array.from(n.querySelectorAll('input')).find((x) => /^\d+$/.test(x.value.trim()) && !isOurs(x));
        if (inp) return inp;
      }
      return null;
    }

    function readPage() {
      const inp = findPageInput();
      return inp ? parseInt(inp.value, 10) : null;
    }

    function readTotalPages() {
      const inp = findPageInput();
      let n = inp ? inp.parentElement : null;
      for (let i = 0; n && i < 4; i++, n = n.parentElement) {
        const m = /\bof\s*([\d,]+)/i.exec(n.textContent || '');
        if (m) return parseInt(m[1].replace(/,/g, ''), 10);
      }
      return null;
    }

    function currentIds() {
      return getIncidentRows().map(rowId);
    }

    // Wait until the row list stops changing between polls.
    async function settle() {
      let prev = currentIds().join(',');
      for (let i = 0; i < 8; i++) {
        await sleep(SETTLE_MS);
        const now = currentIds().join(',');
        if (now && now === prev) return;
        prev = now;
      }
    }

    // Best-effort jump using the page-number box (the old React UI reads Enter).
    async function jumpToPage(n) {
      const inp = findPageInput();
      if (!inp) return false;
      const beforeIds = currentIds().join(',');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      inp.focus();
      setter.call(inp, String(n));
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      for (const type of ['keydown', 'keypress', 'keyup']) {
        const ev = new KeyboardEvent(type, { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
        try {
          Object.defineProperty(ev, 'keyCode', { get: () => 13 });
          Object.defineProperty(ev, 'which', { get: () => 13 });
          Object.defineProperty(ev, 'charCode', { get: () => (type === 'keypress' ? 13 : 0) });
        } catch (_) { /* ignore */ }
        inp.dispatchEvent(ev);
      }
      inp.blur();
      for (let i = 0; i < PAGE_LOAD_POLLS; i++) {
        await sleep(POLL_MS);
        const ids = currentIds();
        if (readPage() === n && ids.length && ids.join(',') !== beforeIds) {
          await settle();
          return true;
        }
      }
      return false;
    }

    // Returns 'ok' | 'reset' | 'last-page' | 'no-next' | 'timeout' | 'stopped'.
    async function goNext() {
      const before = currentIds();
      const nums = before.map(Number);
      const numeric = before.length > 0 && nums.every((x) => Number.isFinite(x) && x > 0);
      const minBefore = numeric ? Math.min(...nums) : null;
      const pageBefore = readPage();
      const totalPages = readTotalPages();
      if (pageBefore != null && totalPages != null && pageBefore >= totalPages) return 'last-page';

      let clicks = 0;
      for (let cycle = 0; cycle < MAX_CLICK_CYCLES; cycle++) {
        const pageNow = readPage();
        const pageAlreadyMoved = pageBefore != null && pageNow != null && pageNow > pageBefore;
        // Only click again if we can see the earlier click didn't land.
        // A blind second click could skip a page and undercount.
        const safeToClick = clicks === 0 || (pageBefore != null && pageNow === pageBefore);
        if (!pageAlreadyMoved && safeToClick) {
          const btn = findPagerButton('next');
          if (!btn) return clicks ? 'timeout' : 'no-next';
          btn.click();
          clicks++;
        }

        for (let i = 0; i < PAGE_LOAD_POLLS; i++) {
          await sleep(POLL_MS);
          if (stopRequested) return 'stopped';
          const ids = currentIds();
          if (!ids.length) continue;
          const p = readPage();

          // The page jumped backwards (e.g. auto-update reset the list).
          if (pageBefore != null && p != null && p < pageBefore) {
            const ok = await jumpToPage(pageBefore + 1);
            return ok ? 'ok' : 'reset';
          }

          // Moved deeper = at least one row with a lower # than anything on the
          // previous page. New incidents inserted at the top don't fool this.
          const moved = numeric
            ? ids.some((id) => Number(id) < minBefore)
            : ids[0] !== before[0];
          const pageOk = pageBefore == null || p == null || p > pageBefore;
          if (moved && pageOk) {
            await settle();
            return 'ok';
          }
        }
      }
      return 'timeout';
    }

    function status(msg) {
      const el = document.getElementById('irs-status');
      if (el) el.textContent = msg;
    }

    function showCount(n) {
      const el = document.getElementById('irs-count');
      if (el) el.textContent = `${n} incidents in range`;
    }

    function setButtons() {
      document.getElementById('irs-start').disabled = running;
      document.getElementById('irs-continue').disabled = running || !resumable;
      document.getElementById('irs-stop').disabled = !running;
    }

    function summary(s) {
      return `${s.total} incidents · ${s.pages} pages scanned` +
        (s.dupes ? ` · ${s.dupes} duplicates skipped` : '') +
        (s.unparsed ? ` · ${s.unparsed} rows had no readable date` : '') +
        `\nNewest counted: ${fmtDate(s.newestCounted)}\nOldest counted: ${fmtDate(s.oldestCounted)}`;
    }

    async function runCount(s) {
      running = true;
      stopRequested = false;
      resumable = null;
      setButtons();
      showCount(s.total);
      let finished = false;

      try {
        while (s.pages < MAX_PAGES) {
          if (stopRequested) { status(`Stopped by user.\n${summary(s)}`); break; }

          const rows = getIncidentRows();
          if (!rows.length) { status('No incident rows found on the page. Is the incident list showing?'); break; }

          let matchedHere = 0;
          for (const tr of rows) {
            const d = rowDate(tr);
            if (!d) { s.unparsed++; continue; }
            if (s.newest && d > s.newest) continue;
            if (d < s.oldest) continue;
            matchedHere++;
            const id = rowId(tr);
            if (s.seen.has(id)) { s.dupes++; continue; }
            s.seen.add(id);
            s.total++;
            if (!s.newestCounted || d > s.newestCounted) s.newestCounted = d;
            if (!s.oldestCounted || d < s.oldestCounted) s.oldestCounted = d;
          }
          s.pages++;
          showCount(s.total);

          // Stop once the page ends past the oldest bound and has no in-range
          // rows. The page holding the boundary is never the last one scanned,
          // so slightly out-of-order timestamps near the edge still count.
          const lastDate = rowDate(rows[rows.length - 1]);
          if (lastDate && lastDate < s.oldest && matchedHere === 0) {
            finished = true;
            status(`Done — reached the oldest bound.\n${summary(s)}`);
            break;
          }

          status(`Scanned page ${s.pages} (site page ${readPage() ?? '?'}), ${s.total} so far. Loading next page…`);
          const r = await goNext();

          if (r === 'ok') continue;
          if (r === 'reset') {
            status(`The list jumped back to an earlier page (auto-update?). Continuing, and already-counted incidents won't be counted twice…`);
            continue;
          }
          if (r === 'stopped') { status(`Stopped by user.\n${summary(s)}`); break; }
          if (r === 'last-page' || r === 'no-next') {
            finished = true;
            status(`Done — reached the last page.\n${summary(s)}`);
            break;
          }
          // timeout
          status(`Paused: the next page didn't load. Press "Continue" to pick up from the page showing now; counted incidents won't be counted twice.\n${summary(s)}`);
          break;
        }
        if (s.pages >= MAX_PAGES) status(`Stopped at the ${MAX_PAGES}-page safety cap.\n${summary(s)}`);
      } catch (err) {
        console.error('[Incident Range Counter]', err);
        status(`Error: ${err.message}. Press "Continue" to resume.\n${summary(s)}`);
      } finally {
        running = false;
        if (!finished) resumable = s;
        setButtons();
      }
    }

    function parseLocalDatetime(value) {
      if (!value) return null;
      const d = new Date(value);
      return isNaN(d.getTime()) ? null : d;
    }

    const panel = document.createElement('div');
    panel.id = 'irs-panel';
    panel.style.cssText = basePanelStyle();
    panel.innerHTML = `
      <div style="font-weight:600; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; cursor:move;" id="irs-drag-handle">
        <span>Incident Range Counter</span>
        <span id="irs-close" data-nodrag style="cursor:pointer; font-weight:normal; font-size:16px;">&times;</span>
      </div>
      <label style="display:block; margin-bottom:4px;">Newest (top of range)</label>
      <input type="datetime-local" step="1" id="irs-newest" style="width:100%; margin-bottom:8px; box-sizing:border-box;">
      <label style="display:block; margin-bottom:4px;">Oldest (bottom of range)</label>
      <input type="datetime-local" step="1" id="irs-oldest" style="width:100%; margin-bottom:10px; box-sizing:border-box;">
      <div style="display:flex; gap:6px; margin-bottom:10px;">
        <button id="irs-start" style="flex:1; padding:6px; cursor:pointer;">Start</button>
        <button id="irs-continue" style="flex:1; padding:6px; cursor:pointer;" disabled>Continue</button>
        <button id="irs-stop" style="flex:1; padding:6px; cursor:pointer;" disabled>Stop</button>
      </div>
      <div id="irs-count" style="font-weight:600; margin-bottom:4px;">0 incidents in range</div>
      <div id="irs-status" style="color:#555; min-height:2.4em; white-space:pre-line;">Idle.</div>
    `;
    document.body.appendChild(panel);

    document.getElementById('irs-close').onclick = () => panel.remove();

    document.getElementById('irs-start').onclick = async () => {
      if (running) return;
      const newest = parseLocalDatetime(document.getElementById('irs-newest').value);
      const oldest = parseLocalDatetime(document.getElementById('irs-oldest').value);
      if (!oldest) {
        alert('Please set at least the "Oldest" bound so the script knows when to stop.');
        return;
      }
      if (newest && newest <= oldest) {
        alert('"Newest" must be later than "Oldest".');
        return;
      }

      // v5 started from whatever page was showing, so in-range incidents on
      // earlier pages were silently missed.
      const page = readPage();
      const rows = getIncidentRows();
      const firstDate = rows.length ? rowDate(rows[0]) : null;
      if (page && page > 1 && firstDate && (!newest || firstDate <= newest)) {
        const goFirst = confirm(
          `You're on page ${page}, and the first incident here is already inside your range, ` +
          `so in-range incidents on earlier pages would be missed.\n\n` +
          `OK = jump to page 1 first\nCancel = count from this page anyway`
        );
        if (goFirst) {
          status('Jumping to page 1…');
          const ok = await jumpToPage(1);
          if (!ok) {
            status('Could not jump to page 1 automatically. Go to page 1 yourself, then press Start.');
            return;
          }
        }
      }

      runCount({
        newest, oldest,
        seen: new Set(), total: 0, dupes: 0, unparsed: 0, pages: 0,
        newestCounted: null, oldestCounted: null,
      });
    };

    document.getElementById('irs-continue').onclick = () => {
      if (running || !resumable) return;
      runCount(resumable);
    };

    document.getElementById('irs-stop').onclick = () => { stopRequested = true; };

    makeDraggable(panel, document.getElementById('irs-drag-handle'));
  }

  // =========================================================================
  // PANEL 2: ADMIN SITE — QA Logger beside the "Edit Incident Code" popup
  // =========================================================================

  const ADMIN_QA_KEY = 'irs_qa_entries_admin_v1';
  const ADMIN_QA_HEADERS = ['url', 'siteLabel', 'issue', 'agent', 'notes', 'savedAt', 'incidentCode'];

  function buildAdminQAPanel() {
    const PANEL_W = 300;
    const GAP = 14;

    let entries = loadJSON(ADMIN_QA_KEY, []);
    let lastClickedRow = null; // row captured when an "Edit" link is clicked
    let shownCode = null;
    let modalWasOpen = false;
    let dismissed = false;
    let userMoved = false;

    // --- Capture the table row when "Edit :" is clicked (capture phase, so
    // it runs before React opens the popup). Nothing is blocked.
    document.addEventListener('click', (e) => {
      const link = e.target && e.target.closest ? e.target.closest('a') : null;
      if (!link) return;
      const isEdit = link.getAttribute('title') === 'Click to edit comments.' ||
        /^edit\s*:?$/i.test(link.textContent.trim());
      if (!isEdit) return;
      const tr = link.closest('tr');
      if (tr) lastClickedRow = rowInfo(tr);
    }, true);

    // --- Find the open popup by its title text, whatever its class names are.
    function findEditModal() {
      const snap = document.evaluate(
        "//*[contains(normalize-space(text()),'Edit Incident Code')]",
        document.body, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null
      );
      for (let i = 0; i < snap.snapshotLength; i++) {
        const el = snap.snapshotItem(i);
        if (panel.contains(el) || !el.getClientRects().length) continue;
        let box = el.closest('.modal-content') || el.closest('.modal-dialog');
        if (!box) {
          for (let n = el; n && n !== document.body; n = n.parentElement) {
            const r = n.getBoundingClientRect();
            if (r.width >= 400 && r.height >= 200) { box = n; break; }
          }
        }
        if (!box) continue;
        const r = box.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (getComputedStyle(box).visibility === 'hidden') continue;
        return { header: el, box };
      }
      return null;
    }

    function readModalCode(m) {
      const fromHeader = /Edit Incident Code\s*(\d{3,})/i.exec((m.header.parentElement || m.header).textContent || '');
      if (fromHeader) return fromHeader[1];
      const fromBox = /Edit Incident Code\s*(\d{3,})/i.exec(m.box.textContent || '');
      return fromBox ? fromBox[1] : '';
    }

    function readModalCounts(box) {
      const text = (box.textContent || '').replace(/\s+/g, ' ');
      const media = /Videos\s*&\s*Images\s*(\d+)/i.exec(text);
      const notes = /Incident Notes\s*(\d+)/i.exec(text);
      return {
        media: media ? parseInt(media[1], 10) : null,
        notes: notes ? parseInt(notes[1], 10) : (text.match(/Incident Comment/g) || []).length,
      };
    }

    // --- Panel
    const panel = document.createElement('div');
    panel.id = 'qaa-panel';
    panel.style.cssText = basePanelStyle() + `width:${PANEL_W}px; display:none; z-index:2147483000;`;
    panel.innerHTML = `
      <div id="qaa-drag" style="font-weight:600; margin-bottom:6px; display:flex; justify-content:space-between; align-items:center; cursor:move;">
        <span>QA Logger · <span id="qaa-code" style="color:#2a7ab8;"></span></span>
        <span id="qaa-close" data-nodrag title="Hide for this incident" style="cursor:pointer; font-weight:normal; font-size:16px;">&times;</span>
      </div>
      <div id="qaa-hint" style="font-size:12px; color:#555; margin-bottom:10px;"></div>

      <label style="display:block; margin-bottom:4px;">Incident Code Link</label>
      <div style="display:flex; gap:6px; margin-bottom:10px;">
        <input type="text" id="qaa-url" style="flex:1; min-width:0; box-sizing:border-box; background:#f5f5f5;" placeholder="Public Link not found, paste if needed">
        <button id="qaa-recapture" title="Re-capture link + site label" style="padding:4px 8px; cursor:pointer;">↻</button>
      </div>

      <label style="display:block; margin-bottom:4px;">Site Label (auto-captured)</label>
      <input type="text" id="qaa-site" style="width:100%; margin-bottom:10px; box-sizing:border-box; background:#f5f5f5;" placeholder="Edit here if auto-capture missed it">

      <label style="display:block; margin-bottom:4px;">What was incorrect?</label>
      <div style="margin-bottom:10px;">
        <label style="display:block; margin-bottom:2px;"><input type="radio" name="qaa-issue" value="No Comment/Incomplete"> No Comment / Incomplete</label>
        <label style="display:block; margin-bottom:2px;"><input type="radio" name="qaa-issue" value="No Picture"> No Picture</label>
        <label style="display:block;"><input type="radio" name="qaa-issue" value="Both"> Both</label>
      </div>

      <label style="display:block; margin-bottom:4px;">Agent's Name</label>
      <input type="text" id="qaa-agent" style="width:100%; margin-bottom:10px; box-sizing:border-box;">

      <label style="display:block; margin-bottom:4px;">Any Notes <span style="color:#888; font-weight:normal;">(Ctrl+Enter saves)</span></label>
      <textarea id="qaa-notes" rows="3" style="width:100%; margin-bottom:10px; box-sizing:border-box; resize:vertical;"></textarea>

      <button id="qaa-save" style="width:100%; padding:7px; cursor:pointer; margin-bottom:6px;">Save Entry</button>
      <div id="qaa-last" style="font-size:12px; color:#555; min-height:1.2em; margin-bottom:8px;"></div>

      <div id="qaa-count" style="font-weight:600; margin-bottom:8px;">0 entries saved</div>
      <button id="qaa-copy" style="width:100%; padding:7px; cursor:pointer; margin-bottom:6px;">Copy All (for Excel)</button>
      <div style="display:flex; gap:6px;">
        <button id="qaa-csv" style="flex:1; padding:6px; cursor:pointer;">Download CSV</button>
        <button id="qaa-clear" style="flex:1; padding:6px; cursor:pointer;">Clear All</button>
      </div>
    `;
    // Mounted on <body>, not inside the popup: this React version can break
    // when outside code inserts elements into the markup it manages.
    document.body.appendChild(panel);

    // The popup may pull focus back to itself whenever anything outside it is
    // focused, which would make these fields impossible to type in. Window
    // capture runs before any document-level focus trap, so stop those events
    // here when they target this panel.
    for (const type of ['focus', 'focusin']) {
      window.addEventListener(type, (e) => {
        if (e.target && e.target.nodeType === 1 && panel.contains(e.target)) e.stopImmediatePropagation();
      }, true);
    }
    // Keep clicks/keys in the panel from reaching the popup's handlers
    // (outside-click close, Esc close, Ctrl+Enter submit).
    for (const type of ['mousedown', 'click', 'keydown', 'keyup', 'keypress']) {
      panel.addEventListener(type, (e) => e.stopPropagation());
    }

    const $ = (id) => document.getElementById(id);
    const urlField = $('qaa-url');
    const siteField = $('qaa-site');

    function updateCount() {
      $('qaa-count').textContent = `${entries.length} entries saved`;
    }

    function lookupRow(code) {
      if (lastClickedRow && code && lastClickedRow.code === code) return lastClickedRow;
      if (code) {
        const tr = getIncidentRows().find((r) => rowInfo(r).code === code);
        if (tr) return rowInfo(tr);
      }
      // Code cell couldn't be read but Edit was just clicked: trust that row.
      if (lastClickedRow && !lastClickedRow.code && Date.now() - lastClickedRow.at < 10000) return lastClickedRow;
      return null;
    }

    function fill(m, code, resetForm) {
      const info = lookupRow(code);
      urlField.value = (info && info.url) || '';
      siteField.value = (info && info.siteLabel) || scrapeSiteLabel(m.box) || '';
      $('qaa-code').textContent = code || '?';
      if (resetForm) {
        const checked = panel.querySelector('input[name="qaa-issue"]:checked');
        if (checked) checked.checked = false;
        $('qaa-notes').value = '';
        $('qaa-last').textContent = '';
      }
    }

    function updateHint(box, code) {
      const c = readModalCounts(box);
      const media = c.media == null ? '?' : c.media;
      const mediaTxt = `${media} video/image${media === 1 ? '' : 's'}`;
      const notesTxt = `${c.notes} note${c.notes === 1 ? '' : 's'}`;
      const warn = (t, bad) => bad ? `<span style="color:#c0392b; font-weight:600;">${t}</span>` : t;
      const logged = code && entries.some((e) => e.incidentCode === code);
      $('qaa-hint').innerHTML =
        `${warn(mediaTxt, c.media === 0)} · ${warn(notesTxt, c.notes === 0)}` +
        (logged ? ` · <span style="color:#27ae60; font-weight:600;">already logged</span>` : '');
    }

    function position(box) {
      const r = box.getBoundingClientRect();
      const w = panel.offsetWidth || PANEL_W;
      let left = r.left - w - GAP;
      if (left < 8) left = 8;
      const top = Math.max(8, r.top);
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
      panel.style.right = 'auto';
      panel.style.maxHeight = `${Math.max(200, window.innerHeight - top - 12)}px`;
    }

    function tick() {
      let m = null;
      try { m = findEditModal(); } catch (_) { m = null; }

      if (!m) {
        if (modalWasOpen) {
          modalWasOpen = false;
          panel.style.display = 'none';
        }
        return;
      }

      const code = readModalCode(m);
      if (!modalWasOpen) {
        modalWasOpen = true;
        dismissed = false;
        userMoved = false;
        // Same incident reopened: keep what was typed. New incident: fresh form.
        fill(m, code, code !== shownCode);
        shownCode = code;
      } else if (code && code !== shownCode) {
        fill(m, code, true);
        shownCode = code;
        dismissed = false;
      }

      if (dismissed) { panel.style.display = 'none'; return; }
      panel.style.display = 'block';
      updateHint(m.box, code);
      if (!userMoved) position(m.box);
    }

    setInterval(tick, 400);
    window.addEventListener('resize', () => { userMoved = false; });

    $('qaa-close').onclick = () => { dismissed = true; panel.style.display = 'none'; };

    $('qaa-recapture').onclick = () => {
      const m = findEditModal();
      if (m) fill(m, readModalCode(m), false);
    };

    function save() {
      const code = shownCode || '';
      const url = urlField.value.trim();
      const siteLabel = siteField.value.trim();
      const issueRadio = panel.querySelector('input[name="qaa-issue"]:checked');
      const issue = issueRadio ? issueRadio.value : '';
      const agent = $('qaa-agent').value.trim();
      const notes = $('qaa-notes').value.trim();

      if (!url && !code) {
        alert('No incident code or link captured. Press ↻ or paste the link.');
        return;
      }
      if (code && entries.some((e) => e.incidentCode === code) &&
          !confirm(`Incident ${code} is already logged. Save another entry for it?`)) {
        return;
      }

      const entry = { url, siteLabel, issue, agent, notes, savedAt: new Date().toISOString(), incidentCode: code };
      entries.push(entry);
      saveJSON(ADMIN_QA_KEY, entries);
      updateCount();

      if (issueRadio) issueRadio.checked = false;
      $('qaa-notes').value = '';
      $('qaa-last').innerHTML =
        `Saved ${escapeHTML(code || siteLabel)}${issue ? ` · ${escapeHTML(issue)}` : ''} ` +
        `<a href="#" id="qaa-undo" style="margin-left:6px;">Undo</a>`;
      $('qaa-undo').onclick = (e) => {
        e.preventDefault();
        const i = entries.lastIndexOf(entry);
        if (i >= 0) {
          entries.splice(i, 1);
          saveJSON(ADMIN_QA_KEY, entries);
          updateCount();
        }
        $('qaa-last').textContent = 'Last entry removed.';
      };
    }

    $('qaa-save').onclick = save;
    $('qaa-notes').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        save();
      }
    });

    $('qaa-copy').onclick = () => {
      if (!entries.length) { alert('No entries saved yet.'); return; }
      const tsv = toTSV(ADMIN_QA_HEADERS, entries, false);
      navigator.clipboard.writeText(tsv)
        .then(() => alert(`Copied ${entries.length} entries. Paste directly into Excel/Sheets.`))
        .catch(() => { console.log(tsv); alert('Copy failed. The data was printed to the browser console.'); });
    };

    $('qaa-csv').onclick = () => {
      if (!entries.length) { alert('No entries saved yet.'); return; }
      downloadCSV('incident-qa-log-v6', ADMIN_QA_HEADERS, entries);
    };

    $('qaa-clear').onclick = () => {
      if (!entries.length) return;
      if (!confirm(`Delete all ${entries.length} saved QA entries? This cannot be undone.`)) return;
      entries = [];
      saveJSON(ADMIN_QA_KEY, entries);
      updateCount();
      $('qaa-last').textContent = '';
    };

    updateCount();
    makeDraggable(panel, $('qaa-drag'), () => { userMoved = true; });
  }

  // =========================================================================
  // PANEL 3: incidentcode.com — original QA Logger (kept for old entries)
  // =========================================================================

  const QA_STORAGE_KEY = 'irs_qa_entries_v2';

  function buildQAPanel() {
    let entries = loadJSON(QA_STORAGE_KEY, []);

    const panel = document.createElement('div');
    panel.id = 'qa-panel';
    panel.style.cssText = basePanelStyle();
    panel.innerHTML = `
      <div style="font-weight:600; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; cursor:move;" id="qa-drag-handle">
        <span>Incident QA Logger (old site)</span>
        <span id="qa-close" data-nodrag style="cursor:pointer; font-weight:normal;">&times;</span>
      </div>
      <div style="font-size:12px; color:#777; margin-bottom:10px;">QA logging now lives in the Edit popup on the admin site. Entries saved here stay on this site. Copy or download them before you clear them.</div>

      <label style="display:block; margin-bottom:4px;">Incident Code Link</label>
      <div style="display:flex; gap:6px; margin-bottom:10px;">
        <input type="text" id="qa-url" readonly style="flex:1; min-width:0; box-sizing:border-box; background:#f5f5f5;">
        <button id="qa-recapture" title="Re-capture URL + site label from page" style="padding:4px 8px; cursor:pointer;">↻</button>
      </div>

      <label style="display:block; margin-bottom:4px;">Site Label (auto-captured)</label>
      <input type="text" id="qa-site-label" style="width:100%; margin-bottom:10px; box-sizing:border-box; background:#f5f5f5;" placeholder="Edit here if auto-capture missed it">

      <label style="display:block; margin-bottom:4px;">What was incorrect?</label>
      <div style="margin-bottom:10px;">
        <label style="display:block; margin-bottom:2px;"><input type="radio" name="qa-issue" value="No Comment/Incomplete"> No Comment / Incomplete</label>
        <label style="display:block; margin-bottom:2px;"><input type="radio" name="qa-issue" value="No Picture"> No Picture</label>
        <label style="display:block;"><input type="radio" name="qa-issue" value="Both"> Both</label>
      </div>

      <label style="display:block; margin-bottom:4px;">Agent's Name</label>
      <input type="text" id="qa-agent" style="width:100%; margin-bottom:10px; box-sizing:border-box;">

      <label style="display:block; margin-bottom:4px;">Any Notes</label>
      <textarea id="qa-notes" rows="3" style="width:100%; margin-bottom:10px; box-sizing:border-box; resize:vertical;"></textarea>

      <button id="qa-save" style="width:100%; padding:7px; cursor:pointer; margin-bottom:10px;">Save Entry</button>

      <div id="qa-count" style="font-weight:600; margin-bottom:8px;">0 entries saved</div>
      <button id="qa-copy" style="width:100%; padding:7px; cursor:pointer; margin-bottom:6px;">Copy All (for Excel)</button>
      <div style="display:flex; gap:6px;">
        <button id="qa-csv" style="flex:1; padding:6px; cursor:pointer;">Download CSV</button>
        <button id="qa-clear" style="flex:1; padding:6px; cursor:pointer;">Clear All</button>
      </div>
    `;
    document.body.appendChild(panel);

    const urlField = document.getElementById('qa-url');
    const siteLabelField = document.getElementById('qa-site-label');

    function captureUrl() {
      urlField.value = window.location.href;
      const scraped = scrapeSiteLabel();
      if (scraped && !siteLabelField.dataset.manuallyEdited) siteLabelField.value = scraped;
    }
    captureUrl();
    window.addEventListener('hashchange', captureUrl);
    siteLabelField.addEventListener('input', () => { siteLabelField.dataset.manuallyEdited = '1'; });

    function updateCount() {
      document.getElementById('qa-count').textContent = `${entries.length} entries saved`;
    }
    updateCount();

    document.getElementById('qa-close').onclick = () => panel.remove();
    document.getElementById('qa-recapture').onclick = () => {
      delete siteLabelField.dataset.manuallyEdited;
      captureUrl();
    };

    document.getElementById('qa-save').onclick = () => {
      const url = urlField.value.trim();
      const siteLabel = siteLabelField.value.trim();
      const issueRadio = document.querySelector('input[name="qa-issue"]:checked');
      const issue = issueRadio ? issueRadio.value : '';
      const agent = document.getElementById('qa-agent').value.trim();
      const notes = document.getElementById('qa-notes').value.trim();
      if (!url) { alert('No incident URL captured. Click ↻ to re-capture it.'); return; }
      entries.push({ url, siteLabel, issue, agent, notes, savedAt: new Date().toISOString() });
      saveJSON(QA_STORAGE_KEY, entries);
      updateCount();
      if (issueRadio) issueRadio.checked = false;
      document.getElementById('qa-notes').value = '';
      delete siteLabelField.dataset.manuallyEdited;
    };

    const headers = ['url', 'siteLabel', 'issue', 'agent', 'notes', 'savedAt'];
    document.getElementById('qa-copy').onclick = () => {
      if (!entries.length) { alert('No entries saved yet.'); return; }
      const tsv = toTSV(headers, entries, false);
      navigator.clipboard.writeText(tsv)
        .then(() => alert(`Copied ${entries.length} entries. Paste directly into Excel/Sheets.`))
        .catch(() => { console.log(tsv); alert('Copy failed. The data was printed to the browser console.'); });
    };
    document.getElementById('qa-csv').onclick = () => {
      if (!entries.length) { alert('No entries saved yet.'); return; }
      downloadCSV('incident-qa-log-v5', headers, entries);
    };
    document.getElementById('qa-clear').onclick = () => {
      if (!entries.length) return;
      if (!confirm(`Delete all ${entries.length} saved QA entries? This cannot be undone.`)) return;
      entries = [];
      saveJSON(QA_STORAGE_KEY, entries);
      updateCount();
    };

    makeDraggable(panel, document.getElementById('qa-drag-handle'));
  }

  // =========================================================================
  // ENTRY POINT
  // =========================================================================

  const host = window.location.hostname;
  if (host.includes('policepriority.com')) {
    buildCounterPanel();
    buildAdminQAPanel();
  } else if (host.includes('incidentcode.com')) {
    buildQAPanel();
  }
})();
