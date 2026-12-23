// ==UserScript==
// @name         Immix Alarm Monitor - Auto Process v_5
// @namespace    smartviewplus.autoprocess
// @version      3.15.0
// @description  Auto-process toggle with selectable speed (default/fast/slow), idle timer that resets when the queue empties, per-operator alarm stats (auto-reset at midnight), plus the 4K target goal, daily leaderboard places and star ranking from the Supervisor Dashboard, for the Immix Alarm Monitor.
// @author       Joshua Dale
// @match        https://newapp.smartviewplus.com/AlarmMonitor.aspx*
// @match        https://newapp.smartviewplus.com/SiteMonitor.aspx*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @connect      immix-telemetry.soc-autoprocess.workers.dev
// @connect      immix-telemetry.jdale-e67.workers.dev
// Auto-update is ON. Tampermonkey checks the link below and installs any
// version higher than this one, so agents pick up changes on their own.
// @updateURL    https://raw.githubusercontent.com/socscripts/soc-scripts/main/immix-customizer.user.js
// @downloadURL  https://raw.githubusercontent.com/socscripts/soc-scripts/main/immix-customizer.user.js
// ==/UserScript==

(function () {
    'use strict';

    /* ------------------------------------------------------------------
       Page bridge

       This script now uses @grant, which puts it in Tampermonkey's sandbox.
       `window` in here is a wrapper, not the page. Anything the Immix page
       itself defines (currentUserId, handleFirstAlarm, alarmMonitor, ...)
       has to be read through unsafeWindow.
    ------------------------------------------------------------------ */
    const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;

    const SCRIPT_VERSION = '3.15.0';

    /* ------------------------------------------------------------------
       Settings
    ------------------------------------------------------------------ */
    const POLL_MS          = 150;   // queue check / timer refresh
    const COOLDOWN_MS      = 100;   // minimum gap between process attempts
    // Note: the effective gap between pickups is the selected speed below,
    // not this. After each pickup the sit-timer restarts, so a Fast pickup
    // cannot fire again for 500ms regardless of what COOLDOWN_MS says.

    // If auto process is on, alarms are waiting, and something is blocking
    // every attempt for this long, treat it as a stall: report which flag is
    // stuck and, when STALL_RECOVER is on, clear the recoverable ones.
    const STALL_AFTER_MS   = 15000;
    const STALL_RECOVER    = true;
    const FADE_MS          = 600;   // background cross-fade
    // Note: the pause after page load before auto process can fire (your
    // window to hit OFF) now matches the selected pickup speed below.

    const RED_AFTER_S      = 20;    // seconds before the page goes red
    const MAX_SESSION_MS   = 60 * 60 * 1000;  // ignore absurdly long sessions

    const ON_COLOR   = '#1b6fd3';   // toggle button, auto process on
    const OFF_COLOR  = '#4a4a4a';   // toggle button, auto process off
    const LOCK_COLOR = '#146b3a';   // toggle button, auto process required on
    const OFF_LOCK_COLOR = '#8a5a12';   // toggle button, auto process forced off by a supervisor

    // Windows where auto process must stay on. Local time on the operator's
    // machine, 24-hour "HH:MM". A window whose end is earlier than its start
    // runs through midnight. Edit or empty this list to change the policy.
    const MANDATORY_WINDOWS = [
        { from: '23:00', to: '04:00' },
        { from: '05:00', to: '09:30' }
    ];
    const PAGE_COLOR = '#0b3c78';   // page background, auto process on
    const RED_COLOR  = '#9b1119';   // page background, alarms sitting too long

    // How long an alarm sits in the queue before auto process opens it.
    const SPEEDS = {
        instant: { label: 'Instant', ms: 100  },
        fast:    { label: 'Fast',    ms: 500  },
        default: { label: 'Default', ms: 1100 },
        slow:    { label: 'Slow',    ms: 2300 }
    };
    const SPEED_ORDER  = ['default', 'fast', 'instant', 'slow'];
    const DEFAULT_SPEED = 'default';

    function normalizeSpeed(value) {
        return SPEEDS[value] ? value : DEFAULT_SPEED;
    }

    /* ------------------------------------------------------------------
       Mandatory-on schedule
    ------------------------------------------------------------------ */
    function hhmmToMinutes(hhmm) {
        const p = String(hhmm).split(':');
        return (parseInt(p[0], 10) * 60) + parseInt(p[1] || '0', 10);
    }

    // The window covering right now, or null. Windows that wrap past
    // midnight (23:00 to 04:00) are handled by the inverted comparison.
    function activeWindow(at) {
        const now = at || new Date();
        const mins = (now.getHours() * 60) + now.getMinutes();

        for (let i = 0; i < MANDATORY_WINDOWS.length; i++) {
            const w = MANDATORY_WINDOWS[i];
            const a = hhmmToMinutes(w.from);
            const b = hhmmToMinutes(w.to);
            const inside = (a < b) ? (mins >= a && mins < b)
                                   : (mins >= a || mins < b);
            if (inside) return w;
        }
        return null;
    }

    function windowLabel(w) {
        return w ? (w.from + ' to ' + w.to) : '';
    }

    // Why auto process is locked ON right now, or null if it is free to turn
    // off. A supervisor's "on" override outranks the schedule because it has
    // no end time. A supervisor's "off" override outranks everything here,
    // including a mandatory window - see forcedOff(), checked separately by
    // callers that need to know whether turning ON is blocked instead.
    function lockReason() {
        const e = effectivePolicy();
        if (e && e.kind === 'suspended') return null;
        if (e && e.mode === 'off') return null;
        if (e && e.mode === 'on') {
            return e.kind === 'global'
                ? { kind: 'global', label: 'required for everyone by a supervisor', until: null }
                : { kind: 'policy', label: 'required by your supervisor', until: null };
        }
        const w = activeWindow();
        if (w) {
            return { kind: 'schedule', label: 'scheduled ' + windowLabel(w), until: w.to };
        }
        return null;
    }

    function lockKey(r) {
        return r ? (r.kind + ':' + r.label) : '';
    }

    /* ------------------------------------------------------------------
       Storage - everything except the operator pointer is keyed per user
    ------------------------------------------------------------------ */
    const LAST_USER_KEY = 'immixAutoProcessLastUser';

    function uid() {
        if (W.currentUserId) return String(W.currentUserId);
        try {
            const saved = localStorage.getItem(LAST_USER_KEY);
            if (saved) return saved;
        } catch (e) {}
        return 'anon';
    }

    function key(name) {
        return 'immixAutoProcess:' + uid() + ':' + name;
    }

    function read(name, fallback) {
        try {
            const raw = localStorage.getItem(key(name));
            return raw ? JSON.parse(raw) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function write(name, value) {
        try { localStorage.setItem(key(name), JSON.stringify(value)); } catch (e) {}
    }

    function getStats() {
        return read('stats', { count: 0, totalMs: 0 });
    }

    // Closes an open event session and folds it into the running totals.
    function closeOutPending() {
        const pending = read('pending', null);
        if (!pending || !pending.startedAt) return false;

        try { localStorage.removeItem(key('pending')); } catch (e) {}

        const elapsed = Date.now() - pending.startedAt;
        if (elapsed <= 0 || elapsed > MAX_SESSION_MS) {
            track('alarm_session_dropped', {
                alarmEventId: pending.eventId,
                startedAt:    pending.startedAt,
                durationMs:   elapsed
            });
            return false;
        }

        const stats = getStats();
        stats.count += 1;
        stats.totalMs += elapsed;
        write('stats', stats);

        track('alarm_session', {
            alarmEventId: pending.eventId,
            startedAt:    pending.startedAt,
            durationMs:   elapsed
        });
        return true;
    }

    function formatDuration(ms) {
        const total = Math.max(0, Math.floor(ms / 1000));
        const m = Math.floor(total / 60);
        const s = total % 60;
        return m + ':' + (s < 10 ? '0' : '') + s;
    }

    /* ------------------------------------------------------------------
       Daily stats reset - processed count / average clear at local midnight
    ------------------------------------------------------------------ */
    function todayStamp() {
        const d = new Date();
        return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    }

    function checkDailyReset() {
        const today = todayStamp();
        const lastDay = read('statsDay', null);
        if (lastDay !== today) {
            write('stats', { count: 0, totalMs: 0 });
            write('statsDay', today);
        }
    }


    /* ==================================================================
       Reporting (lean mode)

       Nothing is sent per event. Each measurement adds to a small set of
       daily counters kept on this machine. Every CHECKIN_MS the Alarm
       Monitor page sends those counters in one request, and the reply
       carries the supervisor's force-on setting. That is one request and
       one database write per agent per interval, which keeps 64 agents
       comfortably inside Cloudflare's free plan.

       Counters live in localStorage, so page loads and navigating into an
       alarm and back do not reset them, and a missed check-in just means
       the next one carries the same totals.
    ================================================================== */
    const TELEMETRY_ENABLED = true;
    // The Worker's address. The first entry is the one in use; the second is
    // kept so this script keeps working either side of a subdomain change,
    // because the old workers.dev address stops answering the moment the
    // account subdomain is renamed. Whichever answers is remembered, so the
    // fallback costs an extra request only when the first one is unreachable.
    const TELEMETRY_BASES   = [
        'https://immix-telemetry.soc-autoprocess.workers.dev',
        'https://immix-telemetry.jdale-e67.workers.dev'
    ];
    const BASE_KEY = 'immixAutoProcess:telemetryBase';

    function telemetryBase() {
        try {
            const saved = localStorage.getItem(BASE_KEY);
            if (saved && TELEMETRY_BASES.indexOf(saved) !== -1) return saved;
        } catch (e) {}
        return TELEMETRY_BASES[0];
    }
    function rememberBase(base) {
        try { localStorage.setItem(BASE_KEY, base); } catch (e) {}
    }
    // Only an unreachable host is worth retrying elsewhere. A refused key or
    // a server error means the right host answered and had something to say.
    function otherBase(base) {
        const i = TELEMETRY_BASES.indexOf(base);
        return i === -1 ? null : (TELEMETRY_BASES[(i + 1) % TELEMETRY_BASES.length] || null);
    }
    const TELEMETRY_KEY     = '7kR9mQ2xL8pT5nV4cW6hJ3fD1bS8yA9eG0uZ';

    // How often each agent checks in. This is also how quickly a Force on
    // change from the dashboard reaches the agent. See the note in the
    // setup guide before lowering it: 32 agents at 45s is about 61,000
    // requests a day in the worst case, against a free limit of 100,000.
    const CHECKIN_MS      = 45 * 1000;
    const EARLY_GAP_MS    = 15 * 1000;   // a toggle may check in early, but no more often than this
    const MAX_OFF_STRETCH = 12 * 60 * 60 * 1000;

    const POLICY_KEY       = 'immixAutoProcess:policy';
    const GLOBAL_KEY       = 'immixAutoProcess:global';
    const LAST_CHECKIN_KEY = 'immixAutoProcess:lastCheckin';
    const DEVICE_KEY       = 'immixAutoProcess:deviceId';
    const NAME_KEY         = 'immixAutoProcess:operatorName';
    const OLD_QUEUE_KEY    = 'immixAutoProcess:telemetryQueue';

    // The event queue from earlier versions is no longer used.
    try { localStorage.removeItem(OLD_QUEUE_KEY); } catch (e) {}

    const PAGE_NAME = /sitemonitor\.aspx/i.test(location.pathname)
        ? 'sitemonitor' : 'alarmmonitor';

    function randomId() {
        try {
            const c = window.crypto || W.crypto;
            if (c && c.randomUUID) return c.randomUUID();
        } catch (e) {}
        return 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
    }

    function deviceId() {
        try {
            let id = localStorage.getItem(DEVICE_KEY);
            if (!id) {
                id = randomId();
                localStorage.setItem(DEVICE_KEY, id);
            }
            return id;
        } catch (e) {
            return 'no-storage';
        }
    }

    // The Immix header renders the signed-in operator as
    //   <a id="UserFullName">Operator J. Dale (Dispatcher)</a>
    function operatorName() {
        const el  = document.getElementById('UserFullName');
        const raw = el && el.textContent ? el.textContent.replace(/\s+/g, ' ').trim() : '';

        if (raw) {
            try { localStorage.setItem(NAME_KEY, raw); } catch (e) {}
            return raw;
        }
        try { return localStorage.getItem(NAME_KEY) || null; } catch (e) { return null; }
    }

    // "Operator J. Dale (Dispatcher)" -> "Dispatcher"
    function operatorRole() {
        const name = operatorName();
        if (!name) return null;
        const m = /\(([^)]+)\)\s*$/.exec(name);
        return m ? m[1].trim() : null;
    }

    /* ------------------------------------------------------------------
       Daily counters
    ------------------------------------------------------------------ */
    function localDay() {
        const d = new Date();
        const pad = function (n) { return (n < 10 ? '0' : '') + n; };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    }

    function blankDaily(day) {
        return {
            day: day,
            alarms: 0, alarmMs: 0,
            auto: 0, manual: 0,
            satMs: 0, satN: 0,
            off: 0, offMs: 0,
            blocked: 0, stalls: 0,
            lastStall: null, lastStallAt: null
        };
    }

    function readDaily() {
        const today = localDay();
        const d = read('daily', null);
        return (d && d.day === today) ? d : blankDaily(today);
    }

    // Kept under its old name so every existing measurement point still works.
    function track(type, data) {
        if (!TELEMETRY_ENABLED) return;
        data = data || {};
        const d = readDaily();

        switch (type) {
            case 'alarm_session':
                d.alarms += 1;
                d.alarmMs += Math.max(0, data.durationMs || 0);
                hourAdd('alarms', 1);
                hourAdd('alarmMs', Math.max(0, data.durationMs || 0));
                break;
            case 'pickup':
                if (data.mode === 'manual') {
                    d.manual += 1;
                    hourAdd('manual', 1);
                    // Idle in queue: how long an alarm waited before an agent
                    // picked it up by hand, with auto process off.
                    if (data.autoState === 'off' && typeof data.queueWaitMs === 'number' && data.queueWaitMs >= 0) {
                        hourAdd('idleMs', data.queueWaitMs);
                        hourAdd('idleN', 1);
                    }
                    if (typeof data.queueWaitMs === 'number' && data.queueWaitMs >= 0) {
                        d.satMs += data.queueWaitMs;
                        d.satN  += 1;
                    }
                } else {
                    d.auto += 1;
                    hourAdd('auto', 1);
                }
                break;
            case 'toggle':
                if (data.state === 'off') d.off += 1;
                if (data.state === 'on' && data.prevState === 'off' &&
                    typeof data.prevStateMs === 'number' && data.prevStateMs < MAX_OFF_STRETCH) {
                    d.offMs += data.prevStateMs;
                }
                break;
            case 'override_blocked':
                d.blocked += 1;
                hourAdd('blocked', 1);
                break;
            case 'stall':
                d.stalls += 1;
                hourAdd('stalls', 1);
                d.lastStall = data.reasons || null;
                d.lastStallAt = Date.now();
                break;
            default:
                return;   // everything else is not counted in lean mode
        }
        write('daily', d);
        saveHours();   // measurements are infrequent, so store them straight away
    }

    /* ------------------------------------------------------------------
       Hourly counters, for the shift report

       Each clock hour gets its own small set of counters on this machine.
       Once an hour is over, the next check-in carries it to the server, so
       this adds no requests of its own and one row write per agent per hour.

       Changes are collected in memory and merged into localStorage every
       few seconds (and when the page is left), by adding rather than
       overwriting, so reloads and a second tab can't wipe each other out.
       A finished hour is kept for a few hours after it is sent; if anything
       late lands in it, it is sent again with the corrected totals.
    ------------------------------------------------------------------ */
    const HOURS_KEY      = 'immixAutoProcess:hours';
    const LAST_QUEUE_KEY = 'immixAutoProcess:lastQueueSize';
    const HOURS_KEEP_MS  = 48 * 60 * 60 * 1000;   // give up on an hour never sent after this
    const HOURS_SENT_KEEP_MS = 3 * 60 * 60 * 1000; // keep a sent hour this long for late additions
    const HOURS_PER_CHECKIN = 6;

    const HOUR_SUM_FIELDS = ['arrivals', 'alarms', 'alarmMs', 'auto', 'manual',
                             'idleMs', 'idleN', 'onlineMs', 'autoOnMs', 'blocked', 'stalls'];

    let hourDelta = {};   // hour key -> changes not yet merged into storage

    function hourKey(ts) {
        const d = new Date(ts);
        const pad = function (n) { return (n < 10 ? '0' : '') + n; };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours());
    }

    function hourStart(key) {
        const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/.exec(key);
        return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4]).getTime() : 0;
    }

    function hourAdd(field, amount, ts) {
        const k = hourKey(ts || Date.now());
        const d = hourDelta[k] || (hourDelta[k] = {});
        if (field === 'peak') d.peak = Math.max(d.peak || 0, amount);
        else d[field] = (d[field] || 0) + amount;
    }

    function readHours() {
        try { return JSON.parse(localStorage.getItem(HOURS_KEY) || '{}') || {}; } catch (e) { return {}; }
    }

    function saveHours() {
        const keys = Object.keys(hourDelta);
        if (!keys.length) return;
        const all = readHours();
        keys.forEach(function (k) {
            const b = all[k] || (all[k] = { peak: 0, sentAt: 0, dirty: true });
            const d = hourDelta[k];
            HOUR_SUM_FIELDS.forEach(function (f) { if (d[f]) b[f] = (b[f] || 0) + d[f]; });
            if (d.peak) b.peak = Math.max(b.peak || 0, d.peak);
            b.dirty = true;
        });
        hourDelta = {};

        // Drop hours that are long finished and either sent or hopeless.
        const now = Date.now();
        Object.keys(all).forEach(function (k) {
            const age = now - hourStart(k);
            if (age > HOURS_KEEP_MS || (all[k].sentAt && !all[k].dirty && age > HOURS_SENT_KEEP_MS)) delete all[k];
        });
        try { localStorage.setItem(HOURS_KEY, JSON.stringify(all)); } catch (e) {}
    }

    // Finished hours with anything the server hasn't got yet.
    function hoursToSend() {
        saveHours();
        const all = readHours();
        const current = hourKey(Date.now());
        return Object.keys(all)
            .filter(function (k) { return k < current && all[k].dirty; })
            .sort()
            .slice(0, HOURS_PER_CHECKIN)
            .map(function (k) {
                const b = all[k];
                const out = { key: k, peak: b.peak || 0 };
                HOUR_SUM_FIELDS.forEach(function (f) { out[f] = Math.round(b[f] || 0); });
                return out;
            });
    }

    function markHoursSent(keys) {
        if (!keys || !keys.length) return;
        const all = readHours();
        keys.forEach(function (k) { if (all[k]) { all[k].dirty = false; all[k].sentAt = Date.now(); } });
        try { localStorage.setItem(HOURS_KEY, JSON.stringify(all)); } catch (e) {}
    }

    // Called on every tick of the Alarm Monitor page.
    let lastTickAt = 0;
    let lastQueueSeen = null;
    function hourlyTick(now, size) {
        // Time on the page, and how much of it had auto process on. Gaps
        // longer than a few seconds (a sleeping laptop) aren't counted.
        if (lastTickAt) {
            const dt = now - lastTickAt;
            if (dt > 0 && dt < 5000) {
                hourAdd('onlineMs', dt, now);
                if (enabled) hourAdd('autoOnMs', dt, now);
            }
        }
        lastTickAt = now;

        // Alarms entering the queue: every rise in the queue counts. The last
        // size is kept across page loads, so alarms that arrived while this
        // agent was inside an alarm are caught when they come back.
        if (lastQueueSeen === null) {
            let stored = null;
            try { stored = JSON.parse(localStorage.getItem(LAST_QUEUE_KEY) || 'null'); } catch (e) {}
            lastQueueSeen = (stored && now - stored.at < 10 * 60 * 1000) ? stored.size : size;
        }
        if (size > lastQueueSeen) hourAdd('arrivals', size - lastQueueSeen, now);
        if (size !== lastQueueSeen) {
            lastQueueSeen = size;
            try { localStorage.setItem(LAST_QUEUE_KEY, JSON.stringify({ size: size, at: now })); } catch (e) {}
        }
        hourAdd('peak', size, now);
    }

    /* ------------------------------------------------------------------
       Supervisor override, cached so a dropped connection or a server
       error leaves the last known instruction in force.
    ------------------------------------------------------------------ */
    function policyCache() {
        try {
            const raw = localStorage.getItem(POLICY_KEY + ':' + uid());
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    // Floor-wide controls from the dashboard's central buttons. Shared by
    // every operator on this browser, so it isn't keyed by user.
    //   suspendUntil  schedule lock lifted until this time (agents choose)
    //   forceMode     'on' | 'off' for everyone, outside the windows only
    //   forceUntil    when that force ends (the start of the next window)
    function globalCache() {
        try {
            const raw = localStorage.getItem(GLOBAL_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    // Which instruction is in charge right now, in priority order:
    //   1. a suspended schedule, during a window    -> nobody is forced either way
    //   2. a floor-wide force, outside the windows  -> everyone on (or off)
    //   3. this operator's own Force on / Force off
    // Central controls win over individual ones. The schedule itself is
    // handled in lockReason() and applies when none of these do.
    function effectivePolicy() {
        const now = Date.now();
        const g = globalCache();
        const inWindow = !!activeWindow();

        if (inWindow && g && g.suspendUntil && now < g.suspendUntil) {
            return { kind: 'suspended', mode: null };
        }
        if (!inWindow && g && (g.forceMode === 'on' || g.forceMode === 'off') &&
            g.forceUntil && now < g.forceUntil) {
            return { kind: 'global', mode: g.forceMode };
        }
        const p = policyCache();
        if (p && (p.mode === 'on' || p.mode === 'off')) return { kind: 'policy', mode: p.mode };
        return null;
    }

    function forcedMode() {
        const e = effectivePolicy();
        return e ? e.mode : null;
    }

    function forcedOn()  { return forcedMode() === 'on'; }
    function forcedOff() { return forcedMode() === 'off'; }
    /* ------------------------------------------------------------------
       The agent's own card: 4K target goal, daily leaderboard places and
       star ranking, graded by the Worker with the Supervisor Dashboard's
       own code. It rides on a check-in about every ten minutes (the
       grades only change hourly), and is kept here between page loads.
    ------------------------------------------------------------------ */
    const CARD_KEY      = 'immixAutoProcess:card';
    const CARD_EVERY_MS = 10 * 60 * 1000;

    function cardStored() {
        try {
            const raw = localStorage.getItem(CARD_KEY + ':' + uid());
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function cardWanted() {
        const c = cardStored();
        return !c || Date.now() - (c.fetchedAt || 0) >= CARD_EVERY_MS;
    }

    function scheduleSuspended() {
        const e = effectivePolicy();
        return !!(e && e.kind === 'suspended');
    }

    /* ------------------------------------------------------------------
       Check-in
    ------------------------------------------------------------------ */
    function lastCheckin() {
        try { return parseInt(localStorage.getItem(LAST_CHECKIN_KEY) || '0', 10) || 0; }
        catch (e) { return 0; }
    }

    function markCheckin(ts) {
        try { localStorage.setItem(LAST_CHECKIN_KEY, String(ts)); } catch (e) {}
    }

    function checkinBody() {
        const d = readDaily();
        const since = read('stateSince', null);
        const now = Date.now();

        // Include the off stretch still running, so a long one shows up
        // before the operator switches back on.
        let offMs = d.offMs;
        if (!enabled && since && now - since < MAX_OFF_STRETCH) offMs += now - since;

        const lock = lockReason();
        const p = policyCache();
        const g = globalCache();
        let state = lock ? lock.kind : null;
        if (forcedOff()) state = 'off';
        else if (!lock && scheduleSuspended()) state = 'suspended';
        return JSON.stringify({
            userId:        uid(),
            userName:      operatorName(),
            userRole:      operatorRole(),
            deviceId:      deviceId(),
            scriptVersion: SCRIPT_VERSION,
            day:           d.day,
            tzOffsetMin:   new Date().getTimezoneOffset(),
            enabled:       enabled,
            speed:         speed,
            lockKind:      state,
            policySeen:    p && p.updatedAt ? p.updatedAt : 0,
            globalSeen:    g && g.updatedAt ? g.updatedAt : 0,
            alarms:        d.alarms,
            alarmMs:       d.alarmMs,
            auto:          d.auto,
            manual:        d.manual,
            satMs:         d.satMs,
            satN:          d.satN,
            off:           d.off,
            offMs:         offMs,
            blocked:       d.blocked,
            stalls:        d.stalls,
            lastStall:     d.lastStall,
            lastStallAt:   d.lastStallAt,
            hours:         hoursToSend(),
            wantCard:      cardWanted(),
            // Hidden auto-disarm: banked closures and any disarm results to report.
            ...adCheckinExtras(),
            // Official counts: totals read from Immix reports, twice a day.
            ...oeCheckinExtras()
        });
    }

    /* --------------------------------------------------------------
       Supervisor's queue filter

       A supervisor can narrow this agent's alarm queue from the dashboard
       between 11 PM and 5 AM: one priority, and oldest or newest first.

       There is deliberately NO interface here. No panel, no menu command,
       no hotkey, nothing in the page an agent can open or discover. The
       only way a filter arrives is in the reply to a check-in, and the
       Worker refuses to store one outside those hours. An agent cannot
       filter their own queue with this script.

       It hides and reorders rows for display only. The page's own pickup
       always takes the alarm at the head of the real queue, which is why a
       filter arrives together with auto process forced off: the agent opens
       one of the alarms they can see by clicking its row.
    -------------------------------------------------------------- */

    const FILTER_KEY = 'immixAutoProcess:queueFilter';
    const FILTER_HIDE_CLASS = 'ap-qf-hide';

    function parseFilter(v) {
        if (!v) return null;
        let f = v;
        if (typeof f === 'string') { try { f = JSON.parse(f); } catch (e) { return null; } }
        if (!f || typeof f !== 'object') return null;
        const prio = (f.prio === null || f.prio === undefined) ? null : String(f.prio);
        const sort = (f.sort === 'oldest' || f.sort === 'newest') ? f.sort : 'queue';
        if (!prio && sort === 'queue') return null;
        return { prio: prio, sort: sort };
    }

    function sameFilter(a, b) {
        const x = a || { prio: null, sort: 'queue' }, y = b || { prio: null, sort: 'queue' };
        return x.prio === y.prio && x.sort === y.sort;
    }

    function filterState() {
        try { return parseFilter(localStorage.getItem(FILTER_KEY)); } catch (e) { return null; }
    }

    // Which column holds the priority, read from the table's own headings.
    function prioColumn() {
        const heads = document.querySelectorAll('.eventsAlarmsContainer th, .eventsAlarmsContainer thead td');
        for (let i = 0; i < heads.length; i++) {
            const t = (heads[i].textContent || '').trim().toLowerCase();
            if (t === 'priority') return heads[i].cellIndex;
        }
        return 3;   // the usual position when the headings cannot be read
    }

    function rowPrio(row, col) {
        const cell = row.cells && row.cells[col];
        const m = cell ? /\d+/.exec(cell.textContent || '') : null;
        return m ? m[0] : null;
    }

    function rowTime(row) {
        const cell = row.cells && row.cells[0];
        const t = cell ? Date.parse((cell.textContent || '').trim()) : NaN;
        return t;
    }

    function queueRows() {
        const body = document.getElementById('alarmTable');
        return body ? Array.prototype.slice.call(body.querySelectorAll('tr')) : [];
    }

    function clearQueueFilter() {
        queueRows().forEach(function (r) { r.classList.remove(FILTER_HIDE_CLASS); });
        // Order restores by itself: the page redraws the table every couple
        // of seconds in its own order.
    }

    function applyQueueFilter() {
        const f = filterState();
        const rows = queueRows();
        if (!rows.length) return;
        if (!f) { clearQueueFilter(); return; }

        if (f.prio) {
            const col = prioColumn();
            rows.forEach(function (r) {
                const p = rowPrio(r, col);
                if (p !== null && p !== f.prio) r.classList.add(FILTER_HIDE_CLASS);
                else r.classList.remove(FILTER_HIDE_CLASS);
            });
        } else {
            rows.forEach(function (r) { r.classList.remove(FILTER_HIDE_CLASS); });
        }

        if (f.sort === 'oldest' || f.sort === 'newest') {
            const parent = rows[0].parentNode;
            const want = rows.slice().sort(function (a, b) {
                const ta = rowTime(a), tb = rowTime(b);
                if (isNaN(ta) || isNaN(tb) || ta === tb) return 0;
                return f.sort === 'oldest' ? ta - tb : tb - ta;
            });
            let moved = false;
            for (let i = 0; i < want.length; i++) { if (want[i] !== rows[i]) { moved = true; break; } }
            if (moved) {
                const frag = document.createDocumentFragment();
                want.forEach(function (r) { frag.appendChild(r); });
                parent.appendChild(frag);
            }
        }
    }

    function startQueueFilter() {
        const style = document.createElement('style');
        style.textContent = '.' + FILTER_HIDE_CLASS + ' { display: none !important; }';
        document.head.appendChild(style);

        // The page redraws the queue every couple of seconds. Reapplying before
        // the browser paints stops hidden rows flashing up in between.
        const box = document.querySelector('.eventsAlarmsContainer');
        if (box) new MutationObserver(applyQueueFilter).observe(box, { childList: true, subtree: true });
        setInterval(applyQueueFilter, 2000);
        applyQueueFilter();
    }

    function applyPolicyReply(text) {
        let data;
        try { data = JSON.parse(text); } catch (e) { return; }
        if (!data) return;

        let changed = false;

        if (Array.isArray(data.hours_saved)) markHoursSent(data.hours_saved);

        let mode;
        if (data.mode === 'on' || data.mode === 'off' || data.mode === null) mode = data.mode;
        else if (typeof data.force_on === 'boolean') mode = data.force_on ? 'on' : null;

        // The supervisor's queue filter. The reply always carries the key, so a
        // missing one means an older Worker: leave whatever is cached alone.
        if (Object.prototype.hasOwnProperty.call(data, 'filter')) {
            const next = parseFilter(data.filter);
            const before = filterState();
            if (!sameFilter(before, next)) {
                changed = true;
                try {
                    if (next) localStorage.setItem(FILTER_KEY, JSON.stringify(next));
                    else localStorage.removeItem(FILTER_KEY);
                } catch (e) {}
                applyQueueFilter();
            }
        }

        if (mode !== undefined) {
            const before = policyCache();
            const at = typeof data.policy_at === 'number' ? data.policy_at : 0;
            if (!before || before.mode !== mode || (before.updatedAt || 0) !== at) changed = true;
            try {
                localStorage.setItem(POLICY_KEY + ':' + uid(), JSON.stringify({
                    mode: mode, note: data.note || null, updatedAt: at, fetchedAt: Date.now()
                }));
            } catch (e) {}
        }

        // Hidden auto-disarm (3.8). The reply always carries an `autodisarm`
        // key on a 3.8 Worker; act on any disarm instruction and remember hot sites.
        if (Object.prototype.hasOwnProperty.call(data, 'autodisarm')) {
            try { adApplyReply(data.autodisarm); } catch (e) {}
        }

        // Official counts from Immix (3.15): a share of the 5 AM / 5 PM reports.
        if (Object.prototype.hasOwnProperty.call(data, 'official')) {
            try { oeApplyReply(data.official); } catch (e) { console.warn('[Auto process] official counts:', e); }
        }

        // The agent's card (3.12). A missing key means an older Worker or a
        // failed lookup: keep whatever is stored. null means not on the roster.
        if (Object.prototype.hasOwnProperty.call(data, 'card')) {
            try {
                localStorage.setItem(CARD_KEY + ':' + uid(), JSON.stringify({ card: data.card, fetchedAt: Date.now() }));
            } catch (e) {}
            try { paintGoalCard(); } catch (e) {}
        }

        // Only replace the floor-wide settings when the reply carried them.
        // A missing key means the server couldn't read them; keep the cache.
        if (Object.prototype.hasOwnProperty.call(data, 'global')) {
            const g = data.global || {};
            const next = {
                suspendUntil: typeof g.suspendUntil === 'number' ? g.suspendUntil : 0,
                forceMode:    (g.forceMode === 'on' || g.forceMode === 'off') ? g.forceMode : null,
                forceUntil:   typeof g.forceUntil === 'number' ? g.forceUntil : 0,
                updatedAt:    typeof g.updatedAt === 'number' ? g.updatedAt : 0
            };
            const before = globalCache();
            if (!before || (before.updatedAt || 0) !== next.updatedAt) changed = true;
            try { localStorage.setItem(GLOBAL_KEY, JSON.stringify(next)); } catch (e) {}
        }

        // Something new arrived: check in again in about five seconds so the
        // dashboard can stop showing "Waiting for agent". Only happens on a
        // change, so it costs one extra request per change.
        if (changed) markCheckin(Date.now() - Math.max(0, CHECKIN_MS - 5000));
    }

    function checkin() {
        if (!TELEMETRY_ENABLED) return;
        const who = uid();
        if (!who || who === 'anon') return;

        // Claim the slot before sending, so a second tab or a reload in
        // the next few seconds does not send a duplicate.
        markCheckin(Date.now());

        const body = checkinBody();
        const headers = { 'Content-Type': 'application/json', 'X-Api-Key': TELEMETRY_KEY };

        function attempt(base, allowRetry) {
            const url = base + '/checkin';

            function unreachable() {
                const next = allowRetry ? otherBase(base) : null;
                if (next) attempt(next, false);
            }

            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: 'POST', url: url, headers: headers, data: body, timeout: 15000,
                    onload: function (r) {
                        rememberBase(base);
                        // Only a 200 carries a trustworthy policy. Anything else,
                        // including the free-tier limit being reached, keeps the cache.
                        if (r.status >= 200 && r.status < 300) applyPolicyReply(r.responseText);
                    },
                    onerror: unreachable, ontimeout: unreachable
                });
                return;
            }
            try {
                fetch(url, { method: 'POST', headers: headers, body: body })
                    .then(function (r) { rememberBase(base); return r.ok ? r.text() : null; })
                    .then(function (t) { if (t) applyPolicyReply(t); }, unreachable);
            } catch (e) { unreachable(); }
        }

        attempt(telemetryBase(), true);
    }

    // Called on the scheduler tick; sends only when an interval has passed.
    function checkinIfDue() {
        if (Date.now() - lastCheckin() >= CHECKIN_MS) checkin();
    }

    // Kept under its old name. A toggle or a blocked attempt reports early
    // so the dashboard catches up quickly, but never more than once per
    // EARLY_GAP_MS.
    function flush() {
        if (Date.now() - lastCheckin() >= EARLY_GAP_MS) checkin();
    }


    /* ==================================================================
       Hidden auto-disarm (3.8)

       Two halves, both silent and both with NO interface an agent can see:

       On Site Monitor, when the agent closes an event, Immix sends
       POST /ajax/EventClose.ashx?EventId=.. with {outcomeid}. This module
       watches for that, reads the outcome's NAME from the page's own outcome
       list (so "TLA 1 (Staff Onsite)", "A False Alarm" and "Off Premise
       Activity" are recognised by text, not by a number that can differ
       between customers), notes the site's group id, and banks the close in
       localStorage. Nothing is sent from Site Monitor.

       On Alarm Monitor, each check-in carries the banked closures to the
       Worker, which tallies them across every online agent. When one site
       is closed as the same low outcome too many times in the window, the
       Worker hands exactly ONE agent, in the check-in reply, an instruction
       to disarm it. This module then disarms that site for the given number
       of minutes using Immix's own DisarmSite request (the same one the
       batch disarm tool uses), matching the disarm reason by name, and
       reports the result on the next check-in.

       Like the queue filter, there is deliberately nothing here an agent can
       open, click or discover: no panel, no menu command, no hotkey. The
       only way a disarm happens is a Worker instruction in a check-in reply.
    ================================================================== */

    const AD_CLOSURES_KEY = 'immixAutoProcess:adClosures';   // banked closes waiting to be sent
    const AD_PENDING_KEY   = 'immixAutoProcess:adPending';   // disarms handed to us, not yet reported
    const AD_RESULTS_KEY   = 'immixAutoProcess:adResults';   // results waiting to be sent
    const AD_HOT_KEY       = 'immixAutoProcess:adHot';        // group ids the Worker flagged "hot"
    const AD_GID_KEY       = 'immixAutoProcess:adLastGid';    // last site group id seen per event id
    const AD_MAX_BANK      = 60;    // cap on closures held locally, oldest dropped first
    const AD_CLOSE_TTL_MS  = 20 * 60 * 1000;   // drop a banked close unsent after this long

    function adRead(k, fallback) {
        try { const raw = localStorage.getItem(k); return raw ? JSON.parse(raw) : fallback; }
        catch (e) { return fallback; }
    }
    function adWrite(k, v) {
        try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
    }

    // Which tally an outcome name feeds. Staff onsite under TLA 1 OR TLA 2
    // counts as 'staff'; A False Alarm and Off Premise Activity pool as
    // 'env'. Anything else is ignored. The Worker makes the same decision
    // from the same name; this local copy only decides what is worth banking.
    function adTallyKind(outcomeName) {
        const s = String(outcomeName || '').toLowerCase();
        if (/staff\s*onsite|staff\s*on\s*site|staff\s*on\s*premise/.test(s)) return 'staff';
        if (/\bstaff\b/.test(s) && /\btla\b/.test(s)) return 'staff';
        if (/false\s*alarm/.test(s)) return 'env';
        if (/off\s*premise/.test(s)) return 'env';
        return null;
    }

    /* ----- Site Monitor: read the close and bank it ----- */

    // The page keeps the outcome list in a <select id="EventOutcomeList">.
    // Map an outcome id (what EventClose sends) to its text. Fall back to the
    // list the page fetched from /ajax/Outcomes.ashx if the select is gone.
    let adOutcomeNames = {};   // outcomeid(string) -> name
    function adNoteOutcomeList(list) {
        if (!Array.isArray(list)) return;
        list.forEach(function (o) {
            const id = o && (o.outcomeid != null ? o.outcomeid : o.OutcomeId);
            const name = o && (o.outcome != null ? o.outcome : o.Outcome);
            if (id != null && name != null) adOutcomeNames[String(id)] = String(name);
        });
    }
    function adNoteSelect() {
        try {
            const sel = document.getElementById('EventOutcomeList');
            if (!sel) return;
            Array.prototype.forEach.call(sel.options, function (op) {
                if (op.value) adOutcomeNames[String(op.value)] = op.textContent || op.text || '';
            });
        } catch (e) {}
    }
    function adOutcomeNameFor(outcomeId) {
        adNoteSelect();
        return adOutcomeNames[String(outcomeId)] || null;
    }

    // Immix's requests on Site Monitor carry the site's group id. Capture it
    // the same way the batch tool does, from any request that names it.
    const AD_GROUP_RX = /(?:^|[?&,{\s"'])(?:site_?)?group_?id["']?\s*[=:]\s*["']?(\d+)/i;
    let adSiteGid = null;
    function adNoteGid(text) {
        const m = AD_GROUP_RX.exec(String(text || ''));
        if (m) adSiteGid = m[1];
    }

    function adEventId() {
        return new URLSearchParams(location.search).get('EventId') || '';
    }

    // Bank one close. Keyed by event id so the same close captured twice (the
    // agent double-clicks, or both fetch and xhr see it) is one entry.
    function adBankClose(outcomeId) {
        const name = adOutcomeNameFor(outcomeId);
        const kind = adTallyKind(name);
        if (!kind) return;   // not an outcome we care about
        const gid = adSiteGid || adLastGidFor(adEventId());
        if (!gid) return;    // no site id: cannot tally it, skip rather than guess
        const ev = adEventId() || ('x' + Date.now());
        const list = adRead(AD_CLOSURES_KEY, []);
        if (list.some(function (c) { return c.eventId === ev; })) return;
        list.push({ groupId: String(gid), outcome: name, eventId: ev,
                    title: adSiteTitle(), at: Date.now() });
        while (list.length > AD_MAX_BANK) list.shift();
        adWrite(AD_CLOSURES_KEY, list);
    }

    function adSiteTitle() {
        // The header bar at the top of Site Monitor: <span id="spanSiteTitle"
        // class="site-monitor-header-title" title="...">Name</span>. The title
        // attribute holds the same text and is used as a fallback in case the
        // element is ever present but empty mid-render.
        try {
            const t = document.getElementById('spanSiteTitle') ||
                      document.querySelector('.site-monitor-header-title');
            if (t) {
                const name = (t.textContent || t.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
                if (name) return name.slice(0, 120);
            }
        } catch (e) {}
        // Older/fallback guesses, kept in case the header markup changes.
        try {
            const h = document.querySelector('.SiteName, #SiteName, .siteName, h1, h2');
            if (h && h.textContent) return h.textContent.replace(/\s+/g, ' ').trim().slice(0, 120);
        } catch (e) {}
        return null;
    }

    // Remember the group id seen for an event id, so a reload of Site Monitor
    // that banks the close still has the site even if that load did not see a
    // groupid-bearing request yet.
    function adRememberGid(eventId, gid) {
        if (!eventId || !gid) return;
        const m = adRead(AD_GID_KEY, {});
        m[eventId] = { gid: String(gid), at: Date.now() };
        // keep this small
        const keys = Object.keys(m);
        if (keys.length > 40) delete m[keys[0]];
        adWrite(AD_GID_KEY, m);
    }
    function adLastGidFor(eventId) {
        const m = adRead(AD_GID_KEY, {});
        const e = m[eventId];
        return e && e.gid ? e.gid : null;
    }

    // Watch the page's own network for the close and for the things that
    // carry the outcome list and the group id. Wraps fetch and XHR, passing
    // every call straight through — it only reads, never blocks or changes.
    function adWatchSiteMonitor() {
        const scanUrl = function (url, body) {
            const u = String(url || '');
            adNoteGid(u);
            if (body && typeof body === 'string') adNoteGid(body);
            // EventClose.ashx?EventId=..  body {outcomeid: N}
            if (/EventClose\.ashx/i.test(u)) {
                let outcome = null;
                if (body) {
                    try {
                        const o = (typeof body === 'string') ? JSON.parse(body) : body;
                        if (o && (o.outcomeid != null || o.OutcomeId != null)) outcome = (o.outcomeid != null ? o.outcomeid : o.OutcomeId);
                    } catch (e) {
                        const m = /outcomeid["']?\s*[:=]\s*["']?(\d+)/i.exec(String(body));
                        if (m) outcome = m[1];
                    }
                }
                const eid = (/[?&]EventId=(\d+)/i.exec(u) || [])[1] || adEventId();
                if (adSiteGid) adRememberGid(eid, adSiteGid);
                if (outcome != null) adBankClose(outcome);
            }
        };
        const scanReply = function (url, text) {
            if (/Outcomes\.ashx/i.test(String(url)) && text) {
                try { adNoteOutcomeList(JSON.parse(text)); } catch (e) {}
            }
        };

        try {
            const XO = XMLHttpRequest.prototype.open;
            const XS = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.open = function (method, url) {
                this.__adUrl = url; return XO.apply(this, arguments);
            };
            XMLHttpRequest.prototype.send = function (body) {
                try {
                    scanUrl(this.__adUrl, body);
                    const xhr = this, url = this.__adUrl;
                    this.addEventListener('loadend', function () {
                        try { scanReply(url, xhr.responseType && xhr.responseType !== 'text' ? '' : xhr.responseText); } catch (e) {}
                    });
                } catch (e) {}
                return XS.apply(this, arguments);
            };
        } catch (e) {}

        try {
            const F = window.fetch;
            if (typeof F === 'function') {
                window.fetch = function (input, init) {
                    try {
                        const url = typeof input === 'string' ? input : (input && input.url);
                        scanUrl(url, init && init.body);
                        const p = F.apply(this, arguments);
                        p.then(function (r) {
                            try { r.clone().text().then(function (t) { scanReply(url, t); }, function () {}); } catch (e) {}
                        }, function () {});
                        return p;
                    } catch (e) { return F.apply(this, arguments); }
                };
            }
        } catch (e) {}

        // Seed the outcome names and group id from whatever is already on the
        // page, and keep watching for the select to appear.
        adNoteSelect();
        setInterval(adNoteSelect, 2000);
        adNoteGid(location.search);
    }

    /* ----- Alarm Monitor: carry closures, run disarms, report ----- */

    // Drop closures that were banked too long ago to still be worth counting.
    function adFreshClosures() {
        const now = Date.now();
        const list = adRead(AD_CLOSURES_KEY, []).filter(function (c) {
            return c && c.at && (now - c.at) <= AD_CLOSE_TTL_MS;
        });
        return list;
    }

    // What rides along on a check-in. Cleared optimistically once sent; if the
    // reply never arrives the same closures ride the next check-in too, and
    // the Worker keys them by event id so a resend cannot double count.
    // What each check-in carried, so its reply clears only those. A result
    // recorded while a check-in is already on its way stays queued for the
    // next one instead of being wiped by a reply that never included it.
    const adSentEvents = {}, adSentRids = {};
    function adCheckinExtras() {
        const out = {};
        const closures = adFreshClosures();
        if (closures.length) {
            out.closures = closures;
            closures.forEach(function (c) { adSentEvents[c.eventId] = true; });
        }
        const results = adRead(AD_RESULTS_KEY, []);
        if (results.length) {
            out.disarmResults = results;
            results.forEach(function (r) { if (r.rid) adSentRids[r.rid] = true; });
        }
        return out;
    }
    function adNewRid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
    function adQueueResult(r) {
        r.rid = adNewRid();
        const results = adRead(AD_RESULTS_KEY, []);
        results.push(r);
        while (results.length > 20) results.shift();
        adWrite(AD_RESULTS_KEY, results);
    }

    // Immix's disarm-reasons lookup for a site (same request the batch tool
    // uses). Returns { reasons:[{DisarmReasonID,Title}], max }.
    function adFetchReasons(gid) {
        const url = '/ajax/SitesHandler.ashx?Action=getdisarmpermissionsandreasons&GroupId=' +
                    encodeURIComponent(gid) + '&ArmingAction=Disarm&rnd=' + Date.now();
        return W.fetch(url, { credentials: 'same-origin', cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                let max = 1440;
                if (Number(data.DisarmLevel) === 2) max = Infinity;
                else if (data.MaximumSiteAndAlarmDisarmMinute) max = Number(data.MaximumSiteAndAlarmDisarmMinute);
                return { reasons: Array.isArray(data.DisarmReasons) ? data.DisarmReasons : [], max: max };
            });
    }

    // The DisarmSite request, fixed-period (Type=1, Hour/Minute = a DURATION).
    function adDisarmSite(gid, minutes, reasonId) {
        const h = Math.floor(minutes / 60), m = minutes % 60;
        const url = 'ajax/SitesHandler.ashx?Action=DisarmSite&groupId=' + encodeURIComponent(gid) +
                    '&Type=1&DisarmReasonId=' + encodeURIComponent(reasonId) +
                    '&Indefinate=False&Hour=' + h + '&Minute=' + m + '&rnd=' + Date.now();
        return W.fetch(url, { credentials: 'same-origin', cache: 'no-store' })
            .then(function (r) {
                return r.text().then(function (text) {
                    text = (text || '').trim();
                    const bad = !r.ok || /^(false|0)$/i.test(text) || /error|exception|denied|invalid/i.test(text);
                    return { ok: !bad, raw: text.slice(0, 120) };
                });
            });
    }

    const adSquash = function (t) { return String(t || '').toLowerCase().replace(/[^a-z0-9]/g, ''); };
    const adBusy = {};   // group ids currently being disarmed, so we don't double-fire

    // Carry out one disarm the Worker handed us, and queue the result to send.
    function adRunDisarm(instr) {
        const gid = String(instr.groupId);
        if (adBusy[gid]) return;
        adBusy[gid] = true;
        const record = function (result, detail) {
            adQueueResult({ groupId: gid, kind: instr.kind, result: result,
                            detail: detail || '', minutes: instr.minutes,
                            reason: instr.reason, count: instr.count, title: instr.title || null });
            // Remove it from the pending set.
            const pend = adRead(AD_PENDING_KEY, []).filter(function (p) { return String(p.groupId) !== gid; });
            adWrite(AD_PENDING_KEY, pend);
            delete adBusy[gid];
            flush();   // report soon so the control page updates
        };

        adFetchReasons(gid).then(function (info) {
            const want = adSquash(instr.reason);
            const reason = want && info.reasons.filter(function (r) { return adSquash(r.Title).indexOf(want) !== -1; })[0];
            if (!reason) {
                const names = info.reasons.map(function (r) { return r.Title; }).join(', ') || 'none';
                record('no-reason', 'no reason contains "' + instr.reason + '" (have: ' + names + ')');
                return;
            }
            let minutes = instr.minutes;
            if (minutes > info.max) minutes = info.max;
            adDisarmSite(gid, minutes, reason.DisarmReasonID).then(function (res) {
                if (res.ok) record('disarmed', 'reason: ' + reason.Title);
                else record('failed', res.raw);
            }, function (e) { record('failed', String(e && e.message || e)); });
        }, function (e) { record('failed', 'reasons lookup failed: ' + String(e && e.message || e)); });
    }

    /* ----- disarms assigned by hand from /autodisarm (3.9) ----- */

    // The page's site list (title, groupid). It may be a window property or a
    // top-level variable the sandbox cannot see directly, so try the page's
    // own global scope too, then the copy the batch disarm tool keeps.
    function adSiteList() {
        const ok = function (l) { return Array.isArray(l) && l.length ? l : null; };
        let l = null;
        try { l = ok(W.sitesList); } catch (e) {}
        if (!l) {
            try { l = ok(W.eval('typeof sitesList !== "undefined" ? sitesList : null')); } catch (e) {}
        }
        if (!l) {
            try { l = ok(JSON.parse(localStorage.getItem('disarmtest.sites') || 'null')); } catch (e) {}
        }
        return l;
    }
    function adNorm(t) { return String(t || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
    function adBare(t) { return adNorm(String(t || '').replace(/\[[^\]]*\]/g, ' ')); }
    function adRef(t) {
        const m = String(t || '').match(/\[\s*(\d+(?:\s*-\s*\d+)?)\s*\]/g);
        return m && m.length ? m[m.length - 1].replace(/[[\]\s]/g, '') : null;
    }

    // Match what the supervisor typed to exactly one site, or explain why not.
    function adResolveSite(text, list) {
        const want = adNorm(text), bare = adBare(text), ref = adRef(text);
        const tries = [
            function (x) { return adNorm(x.title) === want; },
            function (x) { return bare && adBare(x.title) === bare; },
            function (x) { return ref && adRef(x.title) === ref; },
            function (x) { return want && adNorm(x.title).indexOf(want) !== -1; }
        ];
        for (const t of tries) {
            const hits = list.filter(t);
            if (hits.length === 1) return { site: hits[0] };
            if (hits.length > 1) {
                return { error: 'ambiguous', detail: hits.slice(0, 5).map(function (x) { return x.title; }).join('; ') +
                         (hits.length > 5 ? ' (+' + (hits.length - 5) + ' more)' : '') };
            }
        }
        return { error: 'not-found', detail: 'nothing in the site list matches "' + String(text).slice(0, 60) + '"' };
    }

    const adManualBusy = {};
    function adRunManual(m) {
        const id = Number(m.id);
        if (!id || adManualBusy[id]) return;
        adManualBusy[id] = true;
        let gid = m.groupId ? String(m.groupId) : null;
        let title = null;
        const record = function (result, detail) {
            adQueueResult({ manualId: id, kind: 'manual', groupId: gid, title: title, result: result,
                            detail: detail || '', minutes: m.minutes, reason: m.reason });
            delete adManualBusy[id];
            flush();   // report soon so the control page updates
        };

        const list = adSiteList();
        if (gid) {
            const s = list && list.filter(function (x) { return String(x.groupid) === gid; })[0];
            title = s ? s.title : (/^\d+$/.test(String(m.site)) ? null : String(m.site));
        } else {
            if (!list) { record('no-site-list', 'the Alarm Monitor page had not loaded its site list'); return; }
            const r = adResolveSite(m.site, list);
            if (r.error) { record(r.error, r.detail); return; }
            gid = String(r.site.groupid);
            title = r.site.title;
        }

        adFetchReasons(gid).then(function (info) {
            const want = adSquash(m.reason);
            const reason = want && info.reasons.filter(function (r) { return adSquash(r.Title).indexOf(want) !== -1; })[0];
            if (!reason) {
                const names = info.reasons.map(function (r) { return r.Title; }).join(', ') || 'none';
                record('no-reason', 'no reason contains "' + m.reason + '" (have: ' + names + ')');
                return;
            }
            let minutes = Number(m.minutes) || 30;
            if (minutes > info.max) minutes = info.max;
            adDisarmSite(gid, minutes, reason.DisarmReasonID).then(function (res) {
                if (res.ok) record('disarmed', 'reason: ' + reason.Title);
                else record('failed', res.raw);
            }, function (e) { record('failed', String(e && e.message || e)); });
        }, function (e) { record('failed', 'reasons lookup failed: ' + String(e && e.message || e)); });
    }

    // Handle the autodisarm part of a check-in reply.
    function adApplyReply(adata) {
        if (!adata || typeof adata !== 'object') return;
        if (Array.isArray(adata.hot)) adWrite(AD_HOT_KEY, { ids: adata.hot.map(String), at: Date.now() });
        // Once a reply acknowledges our closures and results, clear them. The
        // Worker has folded them in (keyed by event id), so clearing here and
        // a lost reply at worst resends harmless duplicates.
        adWrite(AD_CLOSURES_KEY, adFreshClosures().filter(function (c) { return !adSentEvents[c.eventId]; }));
        adWrite(AD_RESULTS_KEY, adRead(AD_RESULTS_KEY, []).filter(function (r) { return !(r.rid && adSentRids[r.rid]); }));
        Object.keys(adSentEvents).forEach(function (k) { delete adSentEvents[k]; });
        Object.keys(adSentRids).forEach(function (k) { delete adSentRids[k]; });
        if (adata.manual && adata.manual.id) adRunManual(adata.manual);
        if (adata.disarm && adata.disarm.groupId) {
            const instr = adata.disarm;
            const pend = adRead(AD_PENDING_KEY, []);
            if (!pend.some(function (p) { return String(p.groupId) === String(instr.groupId); })) {
                pend.push(instr); adWrite(AD_PENDING_KEY, pend);
            }
            adRunDisarm(instr);
        }
    }

    // A banked close on a "hot" site is worth sending straight away rather
    // than waiting for the 45-second tick. Called after a close is banked.
    function adCloseIsHot() {
        const hot = adRead(AD_HOT_KEY, { ids: [], at: 0 });
        if (!hot || Date.now() - (hot.at || 0) > 5 * 60000) return false;
        const ids = (hot.ids || []);
        return adFreshClosures().some(function (c) { return ids.indexOf(String(c.groupId)) !== -1; });
    }

    /* ==================================================================
       Official event counts: reading Immix's own report

       Shared, word for word, by the auto process script and the Official
       Events tool. It asks Immix for "Event Processing Statistics (Non AI)"
       the way the Get Report button does, filtered to one user, and reads
       the total out of the PDF in memory. Nothing is downloaded.
    ================================================================== */
    const OE_REPORT = 'TimelineEventProcessingStatisticsNonAI';
    const OE_TIMEOUT_MS = 120 * 1000;

    function oeError(code, message) { const e = new Error(message); e.code = code; return e; }

    function oeFetch(url) {
        let ctl = null;
        try { ctl = new (W.AbortController || AbortController)(); } catch (e) {}
        let timer = null;
        const late = new Promise(function (_, reject) {
            timer = setTimeout(function () {
                reject(oeError('timeout', 'Immix took more than ' + (OE_TIMEOUT_MS / 1000) + ' seconds'));
                if (ctl) { try { ctl.abort(); } catch (e) {} }
            }, OE_TIMEOUT_MS);
        });
        const opts = { credentials: 'same-origin', cache: 'no-store' };
        if (ctl) opts.signal = ctl.signal;
        // The body counts toward the time limit too, so it is read in here.
        const get = W.fetch(url, opts).then(function (r) {
            return r.arrayBuffer().then(function (b) { return { status: r.status, ok: r.ok, bytes: new Uint8Array(b) }; });
        });
        return Promise.race([get, late]).finally(function () { clearTimeout(timer); });
    }

    function oeUtf8(bytes) { return new TextDecoder('utf-8').decode(bytes); }

    // The Reports page carries two access keys, made fresh for whoever is
    // signed in: one for the list of users, one for the report itself.
    function oeReadKeys(html) {
        const gen = html.indexOf('function generateReport');
        const lst = html.indexOf('function getList()');
        const rep = gen === -1 ? null : /ENDPOINT\?ias=([0-9A-Fa-f]+)&(?:amp;)?ReportName=/.exec(html.slice(gen));
        const usr = lst === -1 ? null : /var auth\s*=\s*'([0-9A-Fa-f]+)'/.exec(html.slice(lst));
        return rep && usr ? { report: rep[1], list: usr[1] } : null;
    }

    // -> { at, report, users: [{ title, value }] }
    function oeOpen() {
        return oeFetch('/Reporting/Default.aspx').then(function (r) {
            const keys = r.ok ? oeReadKeys(oeUtf8(r.bytes)) : null;
            if (!keys) throw oeError('no-access', 'this login could not open the Reports page');
            return oeFetch('/ReportService/GetList.ashx?ias=' + keys.list + '&AccessLevel=4').then(function (u) {
                let list = null;
                try { list = JSON.parse(oeUtf8(u.bytes)).CanViewReports; } catch (e) {}
                if (!u.ok || !Array.isArray(list) || !list.length) throw oeError('no-access', 'this login has no users to report on');
                return { at: Date.now(), report: keys.report, users: list.map(function (x) {
                    return { title: String(x.title || ''), value: String(x.value) };
                }) };
            });
        });
    }

    // "Operator A.Ibrahim (Dispatcher)" -> "aibrahim", the dashboard's own rule.
    function oeNameKey(n) {
        return String(n || '').replace(/\s*\([^)]*\)\s*$/, '').replace(/^\s*operator\s+/i, '')
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    }

    // The Immix logins that are this person. An ID on the roster wins, as long
    // as the surname agrees; otherwise the name has to point at one login only.
    function oeMatch(person, users) {
        const ids = String(person.immix_ids || '').split(/[;,\s]+/).filter(Boolean);
        const last = oeNameKey(person.last_name);
        const byId = users.filter(function (u) {
            return ids.indexOf(u.value) !== -1 && last && oeNameKey(u.title).indexOf(last) !== -1;
        });
        if (byId.length) return byId;
        const first = oeNameKey(person.first_name);
        const names = [oeNameKey(person.immix_name), first && first.charAt(0) + last, first && first + last].filter(Boolean);
        for (let i = 0; i < names.length; i++) {
            const hits = users.filter(function (u) { return oeNameKey(u.title) === names[i]; });
            if (hits.length === 1) return hits;
            if (hits.length > 1) throw oeError('ambiguous', hits.length + ' Immix users are called ' + hits[0].title + '; add the right Immix ID on Edit roster');
        }
        throw oeError('no-login', 'not found in the Immix user list; check the Immix name on Edit roster');
    }

    // One user's report as text cells, each with its place on the page.
    function oeReport(session, userValue, start, end) {
        const url = '/ReportService/GetReport.ashx?ias=' + session.report + '&ReportName=' + OE_REPORT +
            '&StartDate=' + encodeURIComponent(start + ' 00:00:00') + '&EndDate=' + encodeURIComponent(end + ' 23:59:59') +
            '&FilterBy=4&FilterValue=' + encodeURIComponent(userValue) + '&Render=PDF';
        return oeFetch(url).then(function (r) {
            const head = String.fromCharCode.apply(null, r.bytes.subarray(0, 1024));
            if (!r.ok || head.indexOf('%PDF-') === -1) {
                throw oeError('no-report', 'Immix did not return a report (status ' + r.status + ')');
            }
            return oePdfCells(r.bytes);
        });
    }

    function oeNumber(text) {
        const t = String(text).trim();
        return /^(\d{1,3}(,\d{3})+|\d+)$/.test(t) ? parseInt(t.replace(/,/g, ''), 10) : null;
    }
    function oeLabelKey(t) { return String(t).toLowerCase().replace(/\s+/g, ' ').replace(/\s*:\s*$/, '').trim(); }
    function oeInline(text) {   // "Total Events: 3,214" in one piece
        const m = /^(.*?[A-Za-z)].*?)\s*[:\s]\s*(\d{1,3}(?:,\d{3})+|\d+)$/.exec(String(text).trim());
        return m ? { label: m[1], n: oeNumber(m[2]) } : null;
    }
    // The number a label belongs to: beside it on the line, else under it.
    function oeBeside(cells, c) {
        const row = cells.filter(function (x) { return x.page === c.page && x !== c && Math.abs(x.y - c.y) <= 4 && x.x >= c.x2 - 2; })
            .sort(function (a, b) { return a.x - b.x; });
        return row.length && oeNumber(row[0].text) !== null ? row[0] : null;
    }
    function oeUnder(cells, c) {
        const col = cells.filter(function (x) { return x.page === c.page && x.y > c.y + 4 && x.y - c.y <= 80 && x.x < c.x2 + 12 && x.x2 > c.x - 12; })
            .sort(function (a, b) { return a.y - b.y; });
        return col.length && oeNumber(col[0].text) !== null ? col[0] : null;
    }

    // Where the total is, as chosen once on a real report:
    //   { label, where: 'right' | 'below' | 'inline', nth }
    // It is found by its label, never by position, and if the label is not
    // there nothing is returned: a wrong number is worse than a missing one.
    function oeFindSpots(cells) {
        const out = [], seen = {};
        const add = function (label, where, cell, n) {
            const k = oeLabelKey(label);
            if (!/[a-z]/.test(k)) return;
            const id = where + '|' + k;
            seen[id] = (seen[id] || 0) + 1;
            out.push({ spot: { label: k, where: where, nth: seen[id] }, value: n, cell: cell, text: String(label).trim() });
        };
        cells.forEach(function (c) {
            const inl = oeInline(c.text);
            if (inl) { add(inl.label, 'inline', c, inl.n); return; }
            if (oeNumber(c.text) !== null) return;
            const r = oeBeside(cells, c);
            if (r) add(c.text, 'right', r, oeNumber(r.text));
            const u = oeUnder(cells, c);
            if (u) add(c.text, 'below', u, oeNumber(u.text));
        });
        return out;
    }
    function oeReadTotal(cells, spot) {
        const hit = oeFindSpots(cells).filter(function (s) {
            return s.spot.label === spot.label && s.spot.where === spot.where && s.spot.nth === (spot.nth || 1);
        })[0];
        if (!hit) throw oeError('no-total', 'the report has no "' + spot.label + '" figure');
        return hit.value;
    }

    // A person's total: their logins' reports added together.
    function oeCount(session, person, start, end, spot) {
        let logins;
        try { logins = oeMatch(person, session.users); } catch (e) { return Promise.reject(e); }
        let total = 0;
        return logins.reduce(function (p, u) {
            return p.then(function () { return oeReport(session, u.value, start, end); })
                    .then(function (cells) { total += oeReadTotal(cells, spot); });
        }, Promise.resolve()).then(function () { return { events: total, logins: logins.length }; });
    }

    /* ------------------------------------------------------------------
       A small PDF text reader. Immix sends the report as a PDF; this pulls
       out its text with positions, using only what the browser has built in.
    ------------------------------------------------------------------ */
    function oePdfCells(bytes) {
        let raw = '';
        for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        const objs = {};

        /* --- the file's own syntax: { name }, { ref }, { str }, arrays, { dict } --- */
        const WS = /[\x00\t\n\f\r ]/, DELIM = /[()<>\[\]{}\/%\x00\t\n\f\r ]/;
        function parser(s, at) {
            let i = at || 0;
            const ws = function () {
                for (;;) {
                    while (i < s.length && WS.test(s[i])) i++;
                    if (s[i] === '%') { while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++; } else return;
                }
            };
            const string = function () {
                let out = '', depth = 1; i++;
                while (i < s.length) {
                    const c = s[i++];
                    if (c === '\\') {
                        const d = s[i++];
                        if (/[0-7]/.test(d)) {
                            let o = d;
                            while (o.length < 3 && /[0-7]/.test(s[i] || '')) o += s[i++];
                            out += String.fromCharCode(parseInt(o, 8) & 255);
                        } else if (d === '\r') { if (s[i] === '\n') i++; } else if (d !== '\n') {
                            out += { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[d] || d;
                        }
                    } else if (c === '(') { depth++; out += c; } else if (c === ')') { if (!--depth) break; out += c; } else out += c;
                }
                return { str: out };
            };
            const next = function () {
                ws();
                if (i >= s.length) return undefined;
                const c = s[i];
                if (c === '(') return string();
                if (c === '/') {
                    let j = i + 1; while (j < s.length && !DELIM.test(s[j])) j++;
                    const n = s.slice(i + 1, j).replace(/#([0-9a-fA-F]{2})/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); });
                    i = j; return { name: n };
                }
                if (c === '<' && s[i + 1] === '<') {
                    i += 2; const d = {};
                    for (;;) {
                        ws();
                        if (s[i] === '>' || i >= s.length) { i += 2; break; }
                        const k = next(); const v = next();
                        if (v === undefined) break;
                        if (k && k.name !== undefined) d[k.name] = v;
                    }
                    return { dict: d };
                }
                if (c === '<') {
                    let j = s.indexOf('>', i); if (j === -1) j = s.length;
                    let h = s.slice(i + 1, j).replace(/[^0-9a-fA-F]/g, ''); if (h.length % 2) h += '0';
                    let o = ''; for (let k = 0; k < h.length; k += 2) o += String.fromCharCode(parseInt(h.substr(k, 2), 16));
                    i = j + 1; return { str: o };
                }
                if (c === '[') {
                    i++; const a = [];
                    for (;;) {
                        ws();
                        if (s[i] === ']' || i >= s.length) { i++; break; }
                        const v = next(); if (v === undefined) break;
                        a.push(v);
                    }
                    return a;
                }
                if (/[>\]{})]/.test(c)) { i++; return { op: c }; }
                let j = i; while (j < s.length && !DELIM.test(s[j])) j++;
                const w = s.slice(i, j); i = j;
                if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) {
                    if (/^\d+$/.test(w)) {
                        const m = /^[\x00\t\n\f\r ]+(\d+)[\x00\t\n\f\r ]+R(?![A-Za-z0-9])/.exec(s.substr(i, 24));
                        if (m) { i += m[0].length; return { ref: w }; }
                    }
                    return parseFloat(w);
                }
                return w === 'null' ? null : w === 'true' ? true : w === 'false' ? false : { op: w };
            };
            return { next: next, pos: function () { return i; }, seek: function (n) { i = n; } };
        }
        const get = function (v) { let n = 0; while (v && v.ref !== undefined && n++ < 20) v = objs[v.ref]; return v; };
        const dict = function (v) { v = get(v); return (v && v.dict) || {}; };
        const nameOf = function (v) { v = get(v); return v && v.name !== undefined ? v.name : null; };

        /* --- streams --- */
        const toBytes = function (s) { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };
        const toStr = function (chunks) {
            let s = '';
            chunks.forEach(function (c) { for (let i = 0; i < c.length; i += 8192) s += String.fromCharCode.apply(null, c.subarray(i, i + 8192)); });
            return s;
        };
        function inflate(s) {
            const ds = new DecompressionStream('deflate');
            const w = ds.writable.getWriter(), r = ds.readable.getReader(), got = [];
            w.write(toBytes(s)).catch(function () {}); w.close().catch(function () {});
            const pump = function () {
                return r.read().then(function (x) { if (x.done) return toStr(got); got.push(x.value); return pump(); },
                    // Stray bytes after the end are an error here; what was unpacked is still good.
                    function (e) { if (got.length) return toStr(got); throw e; });
            };
            return pump();
        }
        function ascii85(s) {
            s = s.replace(/\s+/g, '').replace(/^<~/, '').replace(/~>[\s\S]*$/, '');
            let out = '', g = [];
            const flush = function (n) {
                let v = 0; for (let k = 0; k < 5; k++) v = v * 85 + (g[k] === undefined ? 84 : g[k]);
                for (let k = 0; k < n; k++) out += String.fromCharCode(Math.floor(v / Math.pow(256, 3 - k)) % 256);
                g = [];
            };
            for (let i = 0; i < s.length; i++) {
                if (s[i] === 'z' && !g.length) { out += '\0\0\0\0'; continue; }
                g.push(s.charCodeAt(i) - 33); if (g.length === 5) flush(4);
            }
            if (g.length > 1) flush(g.length - 1);
            return out;
        }
        function unPredict(s, parms) {
            const p = dict(parms), kind = get(p.Predictor) || 1;
            if (kind < 10) return s;
            const bpp = Math.max(1, Math.ceil((get(p.Colors) || 1) * (get(p.BitsPerComponent) || 8) / 8));
            const w = Math.ceil((get(p.Columns) || 1) * (get(p.Colors) || 1) * (get(p.BitsPerComponent) || 8) / 8);
            const b = toBytes(s); let prev = new Uint8Array(w); const rows = [];
            for (let at = 0; at + 1 < b.length; at += w + 1) {
                const t = b[at], row = new Uint8Array(w);
                for (let i = 0; i < w; i++) {
                    const x = b[at + 1 + i] || 0, a = i >= bpp ? row[i - bpp] : 0, u = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
                    let add = 0;
                    if (t === 1) add = a; else if (t === 2) add = u; else if (t === 3) add = (a + u) >> 1;
                    else if (t === 4) { const q = a + u - c, pa = Math.abs(q - a), pb = Math.abs(q - u), pc = Math.abs(q - c); add = pa <= pb && pa <= pc ? a : (pb <= pc ? u : c); }
                    row[i] = x + add;
                }
                rows.push(row); prev = row;
            }
            return toStr(rows);
        }
        function decode(o) {
            if (!o || o.stream === undefined) return Promise.resolve('');
            if (o.plain !== undefined) return Promise.resolve(o.plain);
            let f = get(o.dict.Filter || o.dict.F), parms = get(o.dict.DecodeParms || o.dict.DP);
            f = (Array.isArray(f) ? f : (f ? [f] : [])).map(nameOf);
            parms = Array.isArray(parms) ? parms : [parms];
            return f.reduce(function (p, name, k) {
                return p.then(function (s) {
                    if (name === 'FlateDecode' || name === 'Fl') return inflate(s).then(function (t) { return unPredict(t, parms[k]); });
                    if (name === 'ASCII85Decode' || name === 'A85') return ascii85(s);
                    if (name === 'ASCIIHexDecode' || name === 'AHx') return parser('<' + s.replace(/>[\s\S]*$/, '') + '>').next().str;
                    throw oeError('no-text', 'the report uses a format this cannot read (' + name + ')');
                });
            }, Promise.resolve(o.stream)).then(function (s) { o.plain = s; return s; });
        }

        /* --- every object in the file --- */
        function scan() {
            const rx = /(\d+)[\x00\t\n\f\r ]+\d+[\x00\t\n\f\r ]+obj(?![A-Za-z])/g; let m;
            while ((m = rx.exec(raw))) {
                const p = parser(raw, rx.lastIndex), v = p.next();
                let end = p.pos();
                const sm = /^[\x00\t\n\f\r ]*stream(\r\n|\n|\r)?/.exec(raw.substr(end, 40));
                if (v && v.dict && sm) {
                    const from = end + sm[0].length, len = v.dict.Length;
                    let to = typeof len === 'number' && /^\s*endstream/.test(raw.substr(from + len, 16)) ? from + len : -1;
                    if (to === -1) {
                        to = raw.indexOf('endstream', from); if (to === -1) to = raw.length;
                        if (raw[to - 1] === '\n') to--; if (raw[to - 1] === '\r') to--;
                    }
                    v.stream = raw.slice(from, to); end = to;
                }
                objs[m[1]] = v; rx.lastIndex = Math.max(end, rx.lastIndex);
            }
            const packed = Object.keys(objs).map(function (k) { return objs[k]; })
                .filter(function (o) { return o && o.stream !== undefined && nameOf(o.dict.Type) === 'ObjStm'; });
            return Promise.all(packed.map(function (o) {
                return decode(o).then(function (s) {
                    const p = parser(s), n = get(o.dict.N), first = get(o.dict.First), heads = [];
                    for (let i = 0; i < n; i++) heads.push([p.next(), p.next()]);
                    heads.forEach(function (h) { if (objs[h[0]] === undefined) objs[h[0]] = parser(s, first + h[1]).next(); });
                });
            }));
        }

        /* --- fonts: codes to letters, and how wide each is --- */
        const GLYPHS = { space: ' ', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
                         colon: ':', comma: ',', period: '.', hyphen: '-', slash: '/', parenleft: '(', parenright: ')', percent: '%', ampersand: '&', underscore: '_' };
        function utf16(s) { let o = ''; for (let i = 0; i + 1 < s.length; i += 2) o += String.fromCharCode(s.charCodeAt(i) * 256 + s.charCodeAt(i + 1)); return o; }
        function code(s) { let n = 0; for (let i = 0; i < s.length; i++) n = n * 256 + s.charCodeAt(i); return n; }
        function readCMap(s) {
            const p = parser(s), map = {}; let t, stack = [], size = 0;
            while ((t = p.next()) !== undefined) {
                if (!t || t.op === undefined) { stack.push(t); continue; }
                if (t.op === 'endcodespacerange') { if (stack[0] && stack[0].str !== undefined) size = stack[0].str.length; }
                else if (t.op === 'endbfchar') {
                    for (let i = 0; i + 1 < stack.length; i += 2) if (stack[i].str !== undefined && stack[i + 1].str !== undefined) map[code(stack[i].str)] = utf16(stack[i + 1].str);
                } else if (t.op === 'endbfrange') {
                    for (let i = 0; i + 2 < stack.length; i += 3) {
                        const a = code(stack[i].str || ''), b = Math.min(code(stack[i + 1].str || ''), a + 65535), d = stack[i + 2];
                        for (let c = a; c <= b; c++) {
                            if (Array.isArray(d)) { if (d[c - a]) map[c] = utf16(d[c - a].str); }
                            else { const u = utf16(d.str); map[c] = u.slice(0, -1) + String.fromCharCode(u.charCodeAt(u.length - 1) + c - a); }
                        }
                    }
                }
                stack = [];
            }
            return { map: map, size: size };
        }
        const fontCache = new Map();
        function font(ref) {
            const id = ref && ref.ref !== undefined ? ref.ref : ref;
            if (fontCache.has(id)) return fontCache.get(id);
            const d = dict(ref), wide = nameOf(d.Subtype) === 'Type0';
            const f = { size: wide ? 2 : 1, map: null, widths: {}, dw: wide ? 1000 : 500, scale: 0.001, diff: {} };
            if (wide) {
                const c = dict((get(d.DescendantFonts) || [])[0]), w = get(c.W) || [];
                if (typeof get(c.DW) === 'number') f.dw = get(c.DW);
                for (let i = 0; i < w.length;) {
                    const a = get(w[i]), b = get(w[i + 1]);
                    if (Array.isArray(b)) { b.forEach(function (x, k) { f.widths[a + k] = get(x); }); i += 2; }
                    else { for (let k = a; k <= b; k++) f.widths[k] = get(w[i + 2]); i += 3; }
                }
            } else {
                const first = get(d.FirstChar) || 0;
                (get(d.Widths) || []).forEach(function (x, k) { f.widths[first + k] = get(x); });
                if (nameOf(d.Subtype) === 'Type3') { const fm = get(d.FontMatrix); if (fm) f.scale = Math.abs(get(fm[0])) || 0.001; }
                let at = 0;
                (get(dict(d.Encoding).Differences) || []).forEach(function (x) {
                    x = get(x);
                    if (typeof x === 'number') at = x;
                    else if (x && x.name !== undefined) {
                        const u = /^uni([0-9A-Fa-f]{4})$/.exec(x.name);
                        const ch = u ? String.fromCharCode(parseInt(u[1], 16)) : (GLYPHS[x.name] || (x.name.length === 1 ? x.name : null));
                        if (ch) f.diff[at] = ch;
                        at++;
                    }
                });
            }
            const tu = get(d.ToUnicode);
            const ready = (tu && tu.stream !== undefined ? decode(tu).then(function (s) { const c = readCMap(s); f.map = c.map; if (!wide && c.size === 1) f.size = 1; }) : Promise.resolve())
                .then(function () { return f; });
            fontCache.set(id, ready);
            return ready;
        }

        /* --- drawing: follow the pen and note each piece of text --- */
        const mul = function (a, b) {
            return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
                    a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
        };
        let missing = 0, shown = 0;
        async function draw(s, res, ctm, out, depth) {
            const p = parser(s), stack = [], fonts = dict(res.Font), xo = dict(res.XObject);
            let a = [], t, g = { ctm: ctm, f: null, size: 1, tc: 0, tw: 0, tz: 1, tl: 0, ts: 0 }, tm = [1, 0, 0, 1, 0, 0], lm = tm;
            const show = function (str) {
                if (!g.f) return;
                const f = g.f, m = mul([g.size * g.tz, 0, 0, g.size, 0, g.ts], mul(tm, g.ctm));
                let text = '', w = 0;
                for (let i = 0; i + f.size <= str.length; i += f.size) {
                    const c = f.size === 2 ? str.charCodeAt(i) * 256 + str.charCodeAt(i + 1) : str.charCodeAt(i);
                    let ch = f.map ? f.map[c] : undefined;
                    if (ch === undefined) ch = f.diff[c];
                    if (ch === undefined && f.size === 1) ch = String.fromCharCode(c);
                    shown++; if (ch === undefined) { missing++; ch = '\ufffd'; }
                    text += ch;
                    const cw = f.widths[c]; w += (cw === undefined ? f.dw : cw) * f.scale * g.size + g.tc + (f.size === 1 && c === 32 ? g.tw : 0);
                }
                const x = m[4], y = m[5], sx = Math.hypot(tm[0] * g.ctm[0] + tm[1] * g.ctm[2], tm[0] * g.ctm[1] + tm[1] * g.ctm[3]);
                out.push({ x: x, x2: x + w * g.tz * sx, y: y, size: Math.hypot(m[2], m[3]) || 1, text: text });
                tm = mul([1, 0, 0, 1, w * g.tz, 0], tm);
            };
            const line = function (x, y) { lm = mul([1, 0, 0, 1, x, y], lm); tm = lm; };
            while ((t = p.next()) !== undefined) {
                if (!t || t.op === undefined) { a.push(t); if (a.length > 400) a.shift(); continue; }
                switch (t.op) {
                    case 'q': stack.push(Object.assign({}, g)); break;
                    case 'Q': if (stack.length) g = stack.pop(); break;
                    case 'cm': if (a.length >= 6) g.ctm = mul(a.slice(-6), g.ctm); break;
                    case 'BT': tm = lm = [1, 0, 0, 1, 0, 0]; break;
                    case 'Tf': g.size = a[1]; g.f = a[0] && fonts[a[0].name] ? await font(fonts[a[0].name]) : null; break;
                    case 'Td': line(a[0], a[1]); break;
                    case 'TD': g.tl = -a[1]; line(a[0], a[1]); break;
                    case 'Tm': if (a.length >= 6) tm = lm = a.slice(-6); break;
                    case 'T*': line(0, -g.tl); break;
                    case 'Tc': g.tc = a[0]; break;
                    case 'Tw': g.tw = a[0]; break;
                    case 'Tz': g.tz = a[0] / 100; break;
                    case 'TL': g.tl = a[0]; break;
                    case 'Ts': g.ts = a[0]; break;
                    case 'Tj': if (a[0] && a[0].str !== undefined) show(a[0].str); break;
                    case "'": line(0, -g.tl); if (a[0]) show(a[0].str); break;
                    case '"': g.tw = a[0]; g.tc = a[1]; line(0, -g.tl); if (a[2]) show(a[2].str); break;
                    case 'TJ': (a[0] || []).forEach(function (x) {
                        if (typeof x === 'number') tm = mul([1, 0, 0, 1, -x / 1000 * g.size * g.tz, 0], tm);
                        else if (x && x.str !== undefined) show(x.str);
                    }); break;
                    case 'Do': {
                        const o = a[0] && get(xo[a[0].name]);
                        if (o && o.stream !== undefined && nameOf(o.dict.Subtype) === 'Form' && depth < 8) {
                            const mt = get(o.dict.Matrix);
                            await draw(await decode(o), o.dict.Resources ? dict(o.dict.Resources) : res, mt ? mul(mt.map(get), g.ctm) : g.ctm, out, depth + 1);
                        }
                        break;
                    }
                    case 'ID': {   // an inline picture: skip its bytes
                        const m = /[\s]EI(?=[\s])/g; m.lastIndex = p.pos(); const e = m.exec(s); p.seek(e ? e.index + 3 : s.length); break;
                    }
                }
                a = [];
            }
        }

        function pages() {
            const out = [], seen = {};
            const walk = function (ref, res, box) {
                if (ref && ref.ref !== undefined) { if (seen[ref.ref]) return; seen[ref.ref] = true; }
                const d = dict(ref), r = d.Resources || res, b = d.MediaBox || box;
                const kids = get(d.Kids);
                if (Array.isArray(kids)) kids.forEach(function (k) { walk(k, r, b); });
                else if (d.Contents !== undefined) out.push({ d: d, res: dict(r), box: (get(b) || [0, 0, 612, 792]).map(get) });
            };
            const cat = Object.keys(objs).filter(function (k) { return objs[k] && objs[k].dict && nameOf(objs[k].dict.Type) === 'Catalog'; }).pop();
            if (cat) walk(objs[cat].dict.Pages, null, null);
            if (!out.length) Object.keys(objs).forEach(function (k) { if (objs[k] && objs[k].dict && nameOf(objs[k].dict.Type) === 'Page') walk({ ref: k }, null, null); });
            return out;
        }

        // Pieces on one line that touch, or are a space apart, are one cell.
        function cells(runs, page, height) {
            runs = runs.filter(function (r) { return r.text.trim(); });
            runs.forEach(function (r) { r.y = height - r.y; });
            runs.sort(function (a, b) { return a.y - b.y || a.x - b.x; });
            const lines = [];
            runs.forEach(function (r) {
                const l = lines[lines.length - 1];
                if (l && Math.abs(l.y - r.y) <= Math.max(1.5, r.size * 0.25)) l.runs.push(r); else lines.push({ y: r.y, runs: [r] });
            });
            const out = [];
            lines.forEach(function (l) {
                let c = null;
                l.runs.sort(function (a, b) { return a.x - b.x; }).forEach(function (r) {
                    const gap = c ? r.x - c.x2 : 0, em = r.size;
                    if (c && Math.abs(gap) <= em * 0.75 && gap > -em) {
                        c.text += (gap > em * 0.14 && !/\s$/.test(c.text) && !/^\s/.test(r.text) ? ' ' : '') + r.text;
                        c.x2 = Math.max(c.x2, r.x2);
                    } else { c = { page: page, x: r.x, x2: r.x2, y: l.y, size: r.size, text: r.text }; out.push(c); }
                });
            });
            out.forEach(function (c) { c.text = c.text.replace(/\s+/g, ' ').trim(); });
            return out;
        }

        return (async function () {
            if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(raw)) throw oeError('no-text', 'the report is locked, so its text cannot be read');
            await scan();
            const list = pages(); let all = [];
            for (let i = 0; i < Math.min(list.length, 30); i++) {
                let c = get(list[i].d.Contents); c = Array.isArray(c) ? c.map(get) : [c];
                const parts = []; for (const o of c) parts.push(await decode(o));
                const runs = [];
                await draw(parts.join('\n'), list[i].res, [1, 0, 0, 1, 0, 0], runs, 0);
                all = all.concat(cells(runs, i + 1, list[i].box[3]));
            }
            if (!all.length || missing > shown * 0.2) throw oeError('no-text', 'the report came back without readable text');
            return all;
        })();
    }
    /* ==== end of the shared part ==== */

    /* ==================================================================
       Official counts, twice a day (3.15)

       At 4:45 (AM and PM, Eastern) the Worker splits the active roster
       across the browsers running this script and hands each its share in a
       check-in reply. From 5:00 this works through its share, one report at
       a time, and the totals ride back on the next check-in.

       The share is kept in localStorage, and the work carries on from Alarm
       Monitor to Site Monitor and back. A report cut off by a page change is
       simply asked for again. It never touches the queue, the toggle or an
       open event, and it shows nothing on the page.
    ================================================================== */
    const OE_GAP_MS       = 2500;               // rest between reports
    const OE_SETTLE_MS    = 3000;               // let a page finish loading first
    const OE_SESSION_MS   = 20 * 60 * 1000;     // reuse the report page's keys this long
    const OE_GIVE_UP_MS   = 3 * 60 * 60 * 1000; // a share not finished by then is dropped
    const OE_MAX_CUT_OFFS = 8;                  // then hand the person back for another browser
    const oeLoadedAt = Date.now();
    let oeRunning = false;

    // { run, start, end, goAt, spot, pages, people: [{ ..., cut }], results: [], session }
    function oeState() { const s = read('official', null); return s && Array.isArray(s.people) ? s : null; }

    // What a check-in carries. Always present, so the Worker knows this
    // version can take a share.
    function oeCheckinExtras() {
        const s = oeState(), out = {};
        if (s) {
            if (s.people.length) out.busy = true;
            if (s.results.length) out.results = s.results;
        }
        return { official: out };
    }

    function oeApplyReply(o) {
        if (!o || typeof o !== 'object') return;
        let s = oeState();
        if (s && Array.isArray(o.ack) && o.ack.length) {
            s.results = s.results.filter(function (r) { return o.ack.indexOf(r.run + '|' + r.id) === -1; });
            write('official', s);
        }
        if (o.stop && s && s.people.length) { s.people = []; write('official', s); }   // switched off by a supervisor
        const w = o.work;
        if (!w || !Array.isArray(w.people)) return;
        if (!s || s.run !== w.run) {
            s = { run: w.run, people: [], results: s ? s.results : [], session: null,
                  // Spread the floor over the first minute rather than all at once.
                  goAt: Date.now() + (w.wait || 0) + Math.floor(Math.random() * 60000) };
        }
        s.start = w.start; s.end = w.end; s.spot = w.spot; s.pages = w.pages;
        // The Worker lists what it still waits for. Keep the count of cut-off
        // tries for people already here, and skip any whose result is on its way.
        const had = {}; s.people.forEach(function (p) { had[p.id] = p.cut || 0; });
        const sent = {}; s.results.forEach(function (r) { if (r.run === s.run) sent[r.id] = true; });
        s.people = w.people.filter(function (p) { return p && p.id && !sent[p.id]; })
            .map(function (p) { p.cut = had[p.id] || 0; return p; });
        write('official', s);
        oeKick();
    }

    function oeReady() {
        const s = oeState();
        if (!s || !s.people.length) return null;
        if (Date.now() > s.goAt + OE_GIVE_UP_MS) { s.people = []; s.session = null; write('official', s); return null; }
        if (Date.now() < s.goAt || Date.now() - oeLoadedAt < OE_SETTLE_MS) return null;
        if (s.pages === 'alarm' && PAGE_NAME !== 'alarmmonitor') return null;
        return s;
    }

    // Puts one person's outcome with the results and takes them off the list.
    // Storage is read again each time: a check-in reply may have changed it.
    function oeFinish(run, id, outcome) {
        const s = oeState();
        if (!s || s.run !== run) return;
        s.people = s.people.filter(function (p) { return p.id !== id; });
        s.results = s.results.filter(function (r) { return !(r.run === run && r.id === id); });
        s.results.push(Object.assign({ run: run, id: id }, outcome));
        if (!s.people.length) s.session = null;
        write('official', s);
    }

    async function oeStep(s) {
        const p = s.people[0];
        if (p.cut >= OE_MAX_CUT_OFFS) {
            oeFinish(s.run, p.id, { code: 'cut-off', error: 'the agent kept changing pages before the report came back' });
            return;
        }
        // Counted before starting: if the page goes away, the count stays.
        p.cut += 1; write('official', s);
        const t0 = Date.now();
        try {
            let session = s.session;
            if (!session || Date.now() - session.at > OE_SESSION_MS) {
                session = await oeOpen();
                const now = oeState();
                if (now && now.run === s.run) { now.session = session; write('official', now); }
            }
            const got = await oeCount(session, p, s.start, s.end, s.spot);
            oeFinish(s.run, p.id, { events: got.events, ms: Date.now() - t0 });
        } catch (e) {
            const code = (e && e.code && typeof e.code === 'string') ? e.code : 'failed';
            // A page change drops the request a moment before the page goes. Wait:
            // if that is what this is, nothing past here runs and the next page
            // asks again. Only a connection that failed on its own is recorded.
            if (code === 'failed') await new Promise(function (ok) { setTimeout(ok, 3000); });
            const why = { code: code, error: String((e && e.message) || e).slice(0, 180) };
            console.warn('[Auto process] official count for ' + (p.immix_name || p.last_name) + ': ' + why.error);
            if (code === 'no-access') {
                // This login can't do any of them: hand the whole share back.
                s.people.slice().forEach(function (x) { oeFinish(s.run, x.id, why); });
                return;
            }
            const now = oeState();
            if (now && now.session) { now.session = null; write('official', now); }   // fresh keys next time
            oeFinish(s.run, p.id, why);
        }
    }

    async function oeWork() {
        let s;
        while ((s = oeReady())) {
            await oeStep(s);
            await new Promise(function (ok) { setTimeout(ok, OE_GAP_MS); });
        }
    }

    // One tab at a time. The browser drops the lock by itself when a page goes
    // away, so the next page can carry straight on.
    function oeKick() {
        if (oeRunning || !oeReady()) return;
        oeRunning = true;
        const done = function () { oeRunning = false; };
        const failed = function (e) { oeRunning = false; console.warn('[Auto process] official counts:', e); };
        if (navigator.locks && navigator.locks.request) {
            navigator.locks.request('immixAutoProcess:official', { ifAvailable: true }, function (lock) {
                return lock ? oeWork() : null;
            }).then(done, failed);
        } else {
            oeWork().then(done, failed);
        }
    }
    setInterval(oeKick, 5000);

    /* ==================================================================
       SiteMonitor - stamp the start of an event, then get out of the way
    ================================================================== */
    if (/sitemonitor\.aspx/i.test(location.pathname)) {
        // Hidden auto-disarm: watch the page's own close request so a site
        // closed as repeated Staff onsite / Environmental can be tallied.
        try { adWatchSiteMonitor(); } catch (e) {}

        const eventId = new URLSearchParams(location.search).get('EventId') || 'unknown';
        const pending = read('pending', null);

        if (!pending || pending.eventId !== eventId) {
            // A different event was left open; bank it before starting this one.
            if (pending) closeOutPending();
            write('pending', { eventId: eventId, startedAt: Date.now() });
            track('alarm_open', { alarmEventId: eventId });
        }
        return;
    }

    /* ==================================================================
       AlarmMonitor
    ================================================================== */

    // Remember who is signed in so SiteMonitor can use the same keys.
    if (W.currentUserId) {
        try { localStorage.setItem(LAST_USER_KEY, String(W.currentUserId)); } catch (e) {}
    }

    checkDailyReset();

    let enabled      = read('enabled', false) === true;
    let speed        = normalizeSpeed(read('speed', DEFAULT_SPEED));
    let lastAction   = 0;
    let currentTint  = null;
    let alarmSeenAt  = null;   // when the current queue first showed an alarm
    let blockedSince = null;   // when the current blocked-with-alarms run began
    let lastStallAt  = 0;      // last time a stall was reported
    let lockedWindow = null;   // the mandatory window in force, or null
    let flashUntil   = 0;      // show the "locked" message on the button until this time
    let prevHasAlarm = null;   // queue state on the previous tick, for empty-transition detection
    const loadedAt   = Date.now();
    let button       = null;
    let panel        = null;
    let elLabel      = null;
    let elTimer      = null;
    let elCount      = null;
    let elAvg        = null;
    let elSpeed      = null;

    function pickupDelayMs() {
        return SPEEDS[speed].ms;
    }

    // The clock restarts on page load (which is how you arrive back here
    // after clearing an event), on a Process Alarm click, when auto
    // process is switched back off, and whenever the queue drains to zero.
    let timerStart = Date.now();
    write('timerStart', timerStart);

    function restartTimer() {
        timerStart = Date.now();
        write('timerStart', timerStart);
    }

    // Returning here means the event that was open is finished.
    closeOutPending();

    /* ------------------------------------------------------------------
       Toggle button
    ------------------------------------------------------------------ */
    function createButton() {
        const stats = document.querySelector('ul.stats');
        if (!stats || document.getElementById('autoProcessToggle')) return;

        const li = document.createElement('li');
        li.style.cssText = 'float:none;display:inline-block;margin:0 18px 0 0;padding:0;';

        button = document.createElement('a');
        button.id = 'autoProcessToggle';
        button.href = 'javascript:void(0);';
        button.title = 'Automatically open the oldest alarm in the queue';
        button.style.cssText = [
            'display:inline-block', 'padding:4px 12px', 'border-radius:3px',
            'border:1px solid rgba(255,255,255,0.25)', 'color:#fff',
            'font-weight:bold', 'font-size:12px', 'line-height:18px',
            'text-decoration:none', 'cursor:pointer', 'white-space:nowrap'
        ].join(';');

        button.addEventListener('click', function (e) {
            e.preventDefault();

            const wantsOn = !enabled;

            if (wantsOn && forcedOff()) {
                // A supervisor turned this off. Say so rather than failing silently.
                flashUntil = Date.now() + 3000;
                paintButton();
                track('override_blocked', { lockKind: 'policy-off', window: null, queueSize: queueSize() });
                flush();
                return;
            }

            const lock = lockReason();
            if (!wantsOn && lock) {
                // Required on right now. Say so rather than failing silently.
                flashUntil = Date.now() + 3000;
                paintButton();
                track('override_blocked', {
                    lockKind:  lock.kind,
                    window:    lock.until ? lock.label : null,
                    queueSize: queueSize()
                });
                flush();
                return;
            }

            setEnabled(wantsOn, 'user');
        });

        li.appendChild(button);
        stats.insertBefore(li, stats.firstChild);
        paintButton();
    }

    // Works out what the button should say, then writes it only if it
    // differs. Called every tick, so a change in *why* auto process is
    // locked (a window opening, a supervisor override arriving) and the end
    // of the "Required on" flash both show up straight away.
    function paintButton() {
        if (!button) return;

        const lock = lockReason();
        const off  = forcedOff();
        let text, color, title, cursor;

        if (off && Date.now() < flashUntil) {
            text   = 'Off \u2014 supervisor';
            color  = OFF_LOCK_COLOR;
            title  = 'Auto process was turned off by a supervisor.';
            cursor = 'not-allowed';
        } else if (off) {
            text   = 'Auto process: off (supervisor)';
            color  = OFF_LOCK_COLOR;
            title  = 'A supervisor turned this off. It stays off until they turn it back on.';
            cursor = 'not-allowed';
        } else if (lock && Date.now() < flashUntil) {
            text   = lock.until ? ('Required on until ' + lock.until) : 'Required on';
            color  = LOCK_COLOR;
            title  = 'Auto process is ' + lock.label + '.';
            cursor = 'not-allowed';
        } else if (lock && enabled) {
            text   = lock.kind !== 'schedule' ? 'Auto process: on (required)'
                                            : 'Auto process: on (scheduled)';
            color  = LOCK_COLOR;
            title  = 'Auto process is ' + lock.label +
                     (lock.until ? '. It can be switched off after ' + lock.until + '.' : '.');
            cursor = 'not-allowed';
        } else {
            text   = enabled ? 'Auto process: on' : 'Auto process: off';
            color  = enabled ? ON_COLOR : OFF_COLOR;
            title  = 'Automatically open the oldest alarm in the queue';
            cursor = 'pointer';
        }

        if (button.textContent !== text) button.textContent = text;
        if (button.dataset.apColor !== color) {
            button.style.backgroundColor = color;
            button.dataset.apColor = color;
        }
        if (button.title !== title) button.title = title;
        if (button.style.cursor !== cursor) button.style.cursor = cursor;
    }

    function setEnabled(value, source) {
        const now      = Date.now();
        const since    = read('stateSince', null);
        const prevMs   = since ? now - since : null;
        const wasAuto  = enabled;
        const lock     = lockReason();

        // Nothing may switch it off while a lock is in force, and nothing
        // may switch it on while a supervisor has forced it off.
        if (value === false && lock) return;
        if (value === true && forcedOff()) return;
        if (value === enabled) return;

        enabled = value;
        write('enabled', enabled);
        write('stateSince', now);

        if (enabled) {
            lastAction = now;
        } else {
            restartTimer();   // clock picks up from the moment you take over
        }
        paintButton();
        paintPanel();
        applyTint(tintForNow());

        track('toggle', {
            state:      enabled ? 'on' : 'off',
            prevState:  wasAuto ? 'on' : 'off',
            prevStateMs: prevMs,      // how long the previous state lasted
            source:     source || 'user',   // user | schedule | policy
            lockKind:   lock ? lock.kind : null,
            window:     lock && lock.until ? lock.label : null,
            speed:      speed,
            queueSize:  queueSize()
        });
        flush();   // toggles are the interesting ones, send them straight away
    }

    function setSpeed(value) {
        const from = speed;
        speed = normalizeSpeed(value);
        write('speed', speed);
        alarmSeenAt = null;   // re-measure the current alarm against the new delay
        paintPanel();
        if (from !== speed) track('speed_change', { from: from, to: speed });
    }

    /* ------------------------------------------------------------------
       Stats panel, sits directly under the Process Alarm button
    ------------------------------------------------------------------ */
    function createPanel() {
        const host = document.querySelector('.side-buttons');
        if (!host || document.getElementById('autoProcessPanel')) return;

        panel = document.createElement('div');
        panel.id = 'autoProcessPanel';
        panel.style.cssText = [
            'clear:both', 'margin-top:10px', 'padding:10px 8px',
            'background:#1c1c1c', 'border:1px solid #4a4a4a', 'border-radius:3px',
            'color:#ddd', 'font-size:11px', 'line-height:1.5',
            'text-align:center', 'box-sizing:border-box'
        ].join(';');

        const speedOptions = SPEED_ORDER.map(function (id) {
            return '<option value="' + id + '">' +
                   SPEEDS[id].label + ' (' + (SPEEDS[id].ms / 1000) + 's)' +
                   '</option>';
        }).join('');

        panel.innerHTML =
            '<div id="apLabel" style="font-size:10px;color:#999;">Since last alarm</div>' +
            '<div id="apTimer" style="font-size:26px;font-weight:bold;color:#fff;' +
            'transition:color ' + FADE_MS + 'ms ease;">0:00</div>' +
            '<div style="margin-top:8px;border-top:1px solid #3a3a3a;padding-top:6px;">' +
            '  <div>Processed <span id="apCount" style="color:#fff;font-weight:bold;">0</span></div>' +
            '  <div>Average <span id="apAvg" style="color:#fff;font-weight:bold;">--</span></div>' +
            '</div>' +
            '<div id="apGoalCard"></div>' +
            '<div style="margin-top:8px;border-top:1px solid #3a3a3a;padding-top:6px;">' +
            '  <div style="font-size:10px;color:#999;margin-bottom:3px;">Pickup speed</div>' +
            '  <select id="apSpeed" style="width:100%;background:#2a2a2a;color:#fff;' +
            '    border:1px solid #4a4a4a;border-radius:3px;font-size:11px;padding:3px 4px;' +
            '    cursor:pointer;box-sizing:border-box;">' + speedOptions + '</select>' +
            '</div>' +
            '<a href="javascript:void(0);" id="apReset" ' +
            'style="display:inline-block;margin-top:8px;font-size:10px;color:#7ea6d8;' +
            'text-decoration:none;">Reset totals</a>';

        host.appendChild(panel);

        elLabel = panel.querySelector('#apLabel');
        elTimer = panel.querySelector('#apTimer');
        elCount = panel.querySelector('#apCount');
        elAvg   = panel.querySelector('#apAvg');
        elSpeed = panel.querySelector('#apSpeed');

        elSpeed.value = speed;
        elSpeed.addEventListener('change', function () {
            setSpeed(elSpeed.value);
        });

        panel.querySelector('#apReset').addEventListener('click', function () {
            if (confirm('Reset your processed count and average?')) {
                const before = getStats();
                write('stats', { count: 0, totalMs: 0 });
                paintPanel();
                track('stats_reset', { count: before.count, totalMs: before.totalMs });
            }
        });

        paintPanel();
        paintGoalCard();
        placePanel(true);
    }

    /* ------------------------------------------------------------------
       Where the panel sits. When the alarm table leaves room on its right
       (the Process Alarm button has wrapped below it), the panel floats in
       that gap, level with the top of the table. Otherwise it stays in its
       old place under the Process Alarm button. Checked twice a second and
       on any scroll or resize, so it follows the page as it reflows.
    ------------------------------------------------------------------ */
    const GAP_MIN_PX   = 190;   // narrower than this and the panel goes back under the button
    const GAP_MAX_W    = 240;   // widest the panel gets in the gap
    let lastPlacedAt   = 0;

    // The empty page to the right of the main Alarms box, or null. That box
    // is a fixed width, so a wide window leaves room beside it; the panel
    // sits there, level with the top of the alarm table, and never covers
    // the Process Alarm button. Too narrow, and it goes back under the button.
    function findGap() {
        const main = document.querySelector('.main .contentbox') || document.querySelector('.contentbox');
        const rows = document.getElementById('alarmTable');
        if (!main || !rows) return null;
        const mr = main.getBoundingClientRect();
        const tableBox = rows.closest('.eventsAlarmsContainer') || rows.closest('table') || rows;
        const tr = tableBox.getBoundingClientRect();
        const pageRight = document.documentElement.clientWidth;
        if (!mr.width || pageRight - mr.right < GAP_MIN_PX) return null;
        return { left: mr.right, right: pageRight, top: tr.top };
    }

    function placePanel(force) {
        if (!panel) return;
        const now = Date.now();
        if (!force && now - lastPlacedAt < 500) return;
        lastPlacedAt = now;

        const gap = findGap();
        if (gap) {
            const room = gap.right - gap.left;
            const w    = Math.min(GAP_MAX_W, room - 24);
            const left = Math.round(gap.left + 12 + window.scrollX) + 'px';
            const top  = Math.round(gap.top + window.scrollY) + 'px';
            if (panel.parentNode !== document.body) document.body.appendChild(panel);
            if (panel.style.position !== 'absolute') {
                panel.style.position = 'absolute';
                panel.style.margin = '0';
                panel.style.zIndex = '50';
            }
            if (panel.style.left !== left) panel.style.left = left;
            if (panel.style.top !== top) panel.style.top = top;
            if (panel.style.width !== w + 'px') panel.style.width = w + 'px';
        } else {
            const host = document.querySelector('.side-buttons');
            if (host && panel.parentNode !== host) host.appendChild(panel);
            if (panel.style.position === 'absolute') {
                panel.style.position = '';
                panel.style.left = '';
                panel.style.top = '';
                panel.style.width = '';
                panel.style.zIndex = '';
                panel.style.margin = '';
                panel.style.marginTop = '10px';
            }
        }
    }
    window.addEventListener('resize', function () { placePanel(true); });
    window.addEventListener('scroll', function () { placePanel(true); }, true);

    /* ------------------------------------------------------------------
       Star ranking, 4K target goal and daily leaderboard, on the panel.
       Same numbers and colours as the Supervisor Dashboard. Repainted only
       when a new card arrives, not every tick.
    ------------------------------------------------------------------ */
    const BAND_COLOR = {
        'Exceeds': '#6EE7A8', 'Meets': '#7CC4FF',
        'Needs improvement': '#FBBF24', 'Action plan': '#FCA5A5'
    };

    function cardEsc(v) {
        return String(v === null || v === undefined ? '' : v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function cardNum(n) {
        return (n === null || n === undefined || isNaN(n)) ? '--' : Math.round(n).toLocaleString();
    }
    function cardMonthName(m, len) {
        const p = String(m || '').split('-');
        if (p.length !== 2) return '';
        return new Date(+p[0], +p[1] - 1, 1).toLocaleDateString(undefined, { month: len || 'long' });
    }
    // "2026-10-15" -> "Oct 15"
    function cardDay(day) {
        const p = String(day || '').split('-');
        if (p.length !== 3) return day || '';
        return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    }

    function starsHtml(r, size) {
        const pct = (r === null || r === undefined) ? 0 : Math.max(0, Math.min(100, r / 5 * 100));
        const s = '\u2605\u2605\u2605\u2605\u2605';
        return '<span style="position:relative;display:inline-block;font-size:' + (size || 15) + 'px;' +
               'letter-spacing:1px;color:#4a4a4a;line-height:1;white-space:nowrap;" ' +
               'aria-label="' + (r === null || r === undefined ? 'no rating' : r.toFixed(1) + ' of 5 stars') + '">' + s +
               '<span style="position:absolute;left:0;top:0;width:' + pct.toFixed(1) + '%;overflow:hidden;' +
               'color:#F0A81C;white-space:nowrap;">' + s + '</span></span>';
    }

    const CARD_SECTION = 'margin-top:8px;border-top:1px solid #3a3a3a;padding-top:6px;';
    const CARD_HEAD    = 'font-size:10px;color:#999;margin-bottom:3px;';

    function paintGoalCard() {
        const box = panel && panel.querySelector('#apGoalCard');
        if (!box) return;

        const stored = cardStored();
        if (!stored) {
            box.innerHTML = '<div style="' + CARD_SECTION + 'color:#777;font-size:10px;">Loading your goal and ranking\u2026</div>';
            return;
        }
        const c = stored.card;
        if (!c) {
            box.innerHTML = '<div style="' + CARD_SECTION + 'color:#999;font-size:10px;">' +
                'Goal and ranking show once you are on the roster. Ask your supervisor.</div>';
            return;
        }

        let html = '';

        // Star ranking
        const band = BAND_COLOR[c.band] || '#999';
        // With the category breakdown (Worker 3.13), the section opens it.
        const canExplain = Array.isArray(c.categories) && c.categories.length && c.grade !== null && c.grade !== undefined;
        html += '<div style="' + CARD_SECTION + '"' +
            (canExplain ? ' id="apRankBtn" role="button" tabindex="0" title="See how your grade is made"' +
                ' aria-label="Star ranking: see how your grade is made"' : '') + '>' +
            '<div style="' + CARD_HEAD + '">Star ranking \u00b7 ' + cardEsc(cardMonthName(c.month, 'short')) + '</div>';
        if (c.grade === null || c.grade === undefined) {
            html += '<div style="color:#999;">No grade yet this month</div>';
        } else {
            html += '<div>' + starsHtml(c.grade, 15) + '</div>' +
                '<div style="margin-top:2px;"><span style="color:#fff;font-weight:bold;font-size:14px;">' + c.grade.toFixed(1) + '</span>' +
                '<span style="color:#999;"> / 5</span></div>' +
                '<div style="color:' + band + ';font-weight:bold;">' + cardEsc(c.band) + '</div>' +
                (c.rank ? '<div>Rank <span style="color:#fff;font-weight:bold;">' + c.rank + '</span> of ' + (c.ranked || '--') +
                    ' <span style="color:#999;">(' + cardEsc(c.shift) + ')</span></div>' : '') +
                (c.shiftAvgGrade !== null && c.shiftAvgGrade !== undefined
                    ? '<div style="color:#999;font-size:10px;">Shift average ' + c.shiftAvgGrade.toFixed(1) + '</div>' : '') +
                (canExplain ? '<div style="color:#7CC4FF;font-size:10px;text-decoration:underline;cursor:pointer;">How is this graded?</div>' : '');
        }
        html += '</div>';

        // 4K target goal
        const g = c.goal || {};
        const target = g.target || 4000, ev = g.events || 0, pace = g.paceNow || 0;
        const proj = (g.projected === null || g.projected === undefined) ? null : g.projected;
        const scale = Math.max(target, ev, proj || 0) * 1.05 || 1;
        const pct = function (v) { return Math.max(0, Math.min(100, v / scale * 100)).toFixed(1) + '%'; };
        // With a projection (this month, schedule-aware) it decides the pace;
        // otherwise the even spread of 4,000 across the month so far does.
        const ahead = proj !== null ? proj >= target : ev >= pace;
        const fill = ev >= target ? '#30A46C' : (ahead ? '#0090FF' : '#D8A128');
        const paceText  = ev >= target ? 'Goal met' : (ahead ? 'On pace' : 'Behind pace');
        const paceColor = ev >= target ? '#6EE7A8' : (ahead ? '#7CC4FF' : '#FBBF24');

        html += '<div style="' + CARD_SECTION + '">' +
            '<div style="' + CARD_HEAD + '">4K target goal \u00b7 ' + cardEsc(cardMonthName(c.month, 'short')) + '</div>' +
            '<div><span style="color:#fff;font-weight:bold;font-size:14px;">' + cardNum(ev) + '</span>' +
            '<span style="color:#999;"> / ' + cardNum(target) + '</span></div>' +
            '<div style="position:relative;height:8px;margin:5px 2px 4px;background:#333;border-radius:4px;" ' +
                'title="' + cardNum(ev) + ' events' + (proj !== null ? ', projected ' + cardNum(proj) : '') +
                (pace && pace < target ? ', on pace today: ' + cardNum(pace) : '') + '">' +
              (proj !== null && proj > ev
                ? '<div style="position:absolute;left:0;top:0;bottom:0;width:' + pct(proj) + ';border-radius:4px;' +
                  'background:repeating-linear-gradient(135deg,rgba(124,196,255,.45) 0 3px,rgba(124,196,255,.12) 3px 6px);"></div>' : '') +
              '<div style="position:absolute;left:0;top:0;bottom:0;width:' + pct(ev) + ';border-radius:4px;background:' + fill + ';"></div>' +
              (pace && pace < target
                ? '<div style="position:absolute;top:-2px;bottom:-2px;width:1px;left:' + pct(pace) + ';background:#bbb;"></div>' : '') +
              '<div style="position:absolute;top:-3px;bottom:-3px;width:2px;margin-left:-1px;left:' + pct(target) + ';background:#fff;"></div>' +
            '</div>' +
            '<div style="color:' + paceColor + ';font-weight:bold;">' + paceText + '</div>' +
            (proj !== null ? '<div>Projected <span style="color:#fff;font-weight:bold;">' + cardNum(proj) + '</span></div>' : '') +
            (proj === null && pace && pace < target && ev < target
                ? '<div style="color:#999;font-size:10px;">' + (ahead ? cardNum(ev - pace) + ' ahead of' : cardNum(pace - ev) + ' behind') + ' today\u2019s pace</div>' : '') +
            '<div style="color:#777;font-size:10px;">' + (g.official ? 'Official count as of ' + cardEsc(cardDay(g.asOf)) : 'Live estimate') + '</div>' +
            '</div>';

        // Daily leaderboard
        const b = c.board || {};
        const place = function (n, color, label) {
            return '<div style="flex:1;"><div style="font-size:9px;color:#999;">' +
                '<span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:' + color + ';margin-right:3px;"></span>' +
                label + '</div><div style="color:#fff;font-weight:bold;font-size:13px;">' + (n || 0) + '</div></div>';
        };
        html += '<div style="' + CARD_SECTION + '">' +
            '<div style="' + CARD_HEAD + '">Daily leaderboard</div>' +
            '<div style="display:flex;gap:2px;">' + place(b.first, '#FFC53D', '1st') + place(b.second, '#D4D4D4', '2nd') + place(b.third, '#D08A4C', '3rd') + '</div>' +
            '<div style="margin-top:3px;"><span style="color:#fff;font-weight:bold;">' + (b.points || 0) + '</span> pts in ' +
                (b.days || 0) + ' day' + (b.days === 1 ? '' : 's') + '</div>' +
            (b.perDay !== null && b.perDay !== undefined
                ? '<div style="color:#999;font-size:10px;">' + b.perDay.toFixed(2) + ' a day' +
                  (b.shiftPerDay !== null && b.shiftPerDay !== undefined ? ' (shift ' + b.shiftPerDay.toFixed(2) + ')' : '') + '</div>' : '') +
            '</div>';

        if (box.innerHTML !== html) box.innerHTML = html;

        // One set of handlers on the box, so repainting never loses them.
        if (!box.dataset.wired) {
            box.dataset.wired = '1';
            box.addEventListener('click', function (e) {
                const btn = e.target.closest && e.target.closest('#apRankBtn');
                if (btn) openGradeExplainer(btn);
            });
            box.addEventListener('keydown', function (e) {
                const btn = e.target.closest && e.target.closest('#apRankBtn');
                if (btn && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openGradeExplainer(btn); }
            });
        }
    }

    /* ------------------------------------------------------------------
       "How is this graded?": the same breakdown as the agent's report card
       on the Supervisor Dashboard. Each category against the shift
       average, coloured the way the dashboard colours it.
    ------------------------------------------------------------------ */
    let explainer = null, explainerReturn = null;

    // The dashboard's bar colours: a rating against the shift's average for it.
    function barBand(r, avg) {
        if (r === null || r === undefined) return ['No data', '#4a4a4a', '#999'];
        if (!avg) return ['Meets', '#0090FF', '#7CC4FF'];
        const x = r / avg;
        if (x >= 1.10) return ['Exceeds', '#30A46C', '#6EE7A8'];
        if (x >= 0.90) return ['Meets', '#0090FF', '#7CC4FF'];
        if (x >= 0.75) return ['Needs improvement', '#D8A128', '#FBBF24'];
        return ['Action plan', '#E5484D', '#FCA5A5'];
    }

    function explainerHtml(c) {
        const band = BAND_COLOR[c.band] || '#999';
        let h = '<div style="display:flex;align-items:flex-start;gap:16px;flex-wrap:wrap;">' +
            '<div style="flex:1;min-width:220px;">' +
              '<div id="apExplainTitle" style="font-size:18px;font-weight:bold;color:#fff;">How your grade is made</div>' +
              '<div style="color:#aaa;font-size:12px;margin-top:2px;">' + cardEsc(cardMonthName(c.month)) +
                (c.shift ? ' \u00b7 ' + cardEsc(c.shift) + ' shift' : '') +
                (c.board && c.board.days ? ' \u00b7 ' + c.board.days + ' day' + (c.board.days === 1 ? '' : 's') + ' worked' : '') +
                (c.goal ? ' \u00b7 ' + cardNum(c.goal.events) + ' events' : '') +
                (c.rank ? ' \u00b7 Rank ' + c.rank + ' of ' + (c.ranked || '--') : '') + '</div>' +
            '</div>' +
            '<div style="display:flex;align-items:baseline;gap:6px;">' +
              '<span style="font-size:34px;font-weight:bold;color:#fff;line-height:1;">' + c.grade.toFixed(1) + '</span>' +
              '<span style="color:#aaa;">/ 5 stars</span>' +
              '<span style="margin-left:6px;padding:2px 9px;border-radius:999px;background:#2a2a2a;color:' + band + ';font-size:12px;font-weight:bold;">' + cardEsc(c.band) + '</span>' +
            '</div>' +
            '<button type="button" id="apExplainClose" aria-label="Close" style="width:36px;height:36px;border:1px solid #444;border-radius:8px;background:#222;color:#ccc;font-size:16px;cursor:pointer;">\u2715</button>' +
            '</div>';

        // legend
        h += '<div style="display:flex;flex-wrap:wrap;gap:14px;margin:14px 0 6px;font-size:12px;color:#bbb;">' +
            [['#30A46C', 'Exceeds'], ['#0090FF', 'Meets'], ['#D8A128', 'Needs improvement'], ['#E5484D', 'Action plan']].map(function (x) {
                return '<span><span style="display:inline-block;width:12px;height:8px;border-radius:2px;background:' + x[0] + ';margin-right:6px;"></span>' + x[1] + '</span>';
            }).join('') +
            '<span><span style="display:inline-block;width:2px;height:12px;background:#fff;margin-right:6px;vertical-align:-2px;"></span>Shift average</span></div>';

        // one row per category
        c.categories.forEach(function (cat) {
            const r = cat.rating, avg = cat.shiftAvg, bb = barBand(r, avg);
            const d = (r !== null && r !== undefined && avg !== null && avg !== undefined) ? r - avg : null;
            const basis = String(cat.basis || '').replace(/\btheir\b/g, 'your');
            h += '<div style="display:grid;grid-template-columns:minmax(150px,230px) minmax(0,1fr) 92px;gap:14px;align-items:center;padding:9px 0;border-top:1px solid #2c2c2c;">' +
                '<div><div style="color:#eee;font-size:13px;">' + cardEsc(cat.name) +
                    ' <span style="color:#888;font-size:11px;">' + Math.round((cat.weight || 0) * 100) + '%</span></div>' +
                    '<div style="color:#999;font-size:11px;font-family:Consolas,Menlo,monospace;">' + cardEsc(basis) + '</div></div>' +
                '<div style="position:relative;height:10px;background:#333;border-radius:999px;" role="img" aria-label="' +
                    cardEsc(cat.name + ': ' + (r === null || r === undefined ? 'no data' : r.toFixed(1) + ' stars, ' + bb[0]) +
                    (avg === null || avg === undefined ? '' : ', shift average ' + avg.toFixed(1))) + '">' +
                    '<div style="position:absolute;left:0;top:0;bottom:0;border-radius:999px;width:' + (r === null || r === undefined ? 0 : r / 5 * 100) + '%;background:' + bb[1] + ';"></div>' +
                    (avg === null || avg === undefined ? '' :
                        '<div style="position:absolute;top:-5px;bottom:-5px;width:2px;margin-left:-1px;left:' + (avg / 5 * 100) + '%;background:#fff;"></div>') +
                '</div>' +
                '<div style="text-align:right;font-family:Consolas,Menlo,monospace;color:#fff;font-size:13px;">' +
                    (r === null || r === undefined ? '--' : r.toFixed(1)) +
                    (d === null ? '' : ' <span style="font-size:11px;color:' + bb[2] + ';">' + (d >= 0 ? '+' : '\u2212') + Math.abs(d).toFixed(1) + '</span>') +
                '</div></div>';
        });

        // where the most stars are to be had: weight times the room left below 5
        const room = c.categories.filter(function (x) { return x.rating !== null && x.rating !== undefined; })
            .map(function (x) { return { name: x.name, gain: (x.weight || 0) * (5 - x.rating) }; })
            .sort(function (a, b) { return b.gain - a.gain; })
            .filter(function (x) { return x.gain >= 0.05; }).slice(0, 2);
        if (room.length) {
            h += '<div style="margin-top:10px;padding:10px 12px;border:1px solid #333;border-radius:8px;color:#ddd;font-size:13px;">' +
                'Most room to grow: <b>' + room.map(function (x) { return cardEsc(x.name); }).join('</b> and <b>') + '</b>.</div>';
        }
        h += '<div style="margin-top:10px;color:#888;font-size:11px;">Each category is rated 1\u20135 stars against everyone on your shift, so the shift average is the yardstick. ' +
            'The percentages are each category\u2019s weight in your grade. Grades update every hour.</div>';
        return h;
    }

    function openGradeExplainer(from) {
        const stored = cardStored(), c = stored && stored.card;
        if (!c || !Array.isArray(c.categories) || !c.categories.length || c.grade === null || c.grade === undefined) return;
        closeGradeExplainer(false);
        explainerReturn = from || null;

        explainer = document.createElement('div');
        explainer.id = 'apGradeExplainer';
        explainer.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.6);' +
            'display:flex;align-items:flex-start;justify-content:center;overflow-y:auto;padding:48px 16px;font-family:Arial,sans-serif;';
        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-labelledby', 'apExplainTitle');
        dialog.style.cssText = 'width:min(760px,100%);box-sizing:border-box;background:#1c1c1c;border:1px solid #4a4a4a;' +
            'border-radius:10px;padding:20px 22px;color:#ddd;box-shadow:0 20px 50px rgba(0,0,0,.5);text-align:left;';
        dialog.innerHTML = explainerHtml(c);
        explainer.appendChild(dialog);
        document.body.appendChild(explainer);

        explainer.addEventListener('click', function (e) { if (e.target === explainer) closeGradeExplainer(true); });
        dialog.querySelector('#apExplainClose').addEventListener('click', function () { closeGradeExplainer(true); });
        dialog.querySelector('#apExplainClose').focus();
    }

    function closeGradeExplainer(restore) {
        if (!explainer) return;
        explainer.remove();
        explainer = null;
        if (restore && explainerReturn && explainerReturn.isConnected) explainerReturn.focus();
        explainerReturn = null;
    }

    // While it is open, keys belong to it: Escape closes it, and nothing
    // reaches the page, so typing A cannot process an alarm underneath.
    window.addEventListener('keydown', function (e) {
        if (!explainer) return;
        if (e.key === 'Escape') { e.preventDefault(); closeGradeExplainer(true); }
        else if (e.key === 'Tab') { e.preventDefault(); const b = explainer.querySelector('#apExplainClose'); if (b) b.focus(); return; }
        e.stopPropagation();
        if (e.key !== 'Enter' && e.key !== ' ') e.preventDefault();
    }, true);

    function paintPanel() {
        if (!panel) return;

        const lock = lockReason();

        if (enabled && lock) {
            elLabel.textContent = lock.until ? ('Required on until ' + lock.until)
                                             : 'Required on';
            elTimer.textContent = '--';
            elTimer.style.color = '#7fd1a0';
        } else if (enabled) {
            elLabel.textContent = 'Timer paused';
            elTimer.textContent = '--';
            elTimer.style.color = '#777';
        } else {
            const hasAlarm = queueHasAlarm();
            const waitedMs = hasAlarm ? (Date.now() - timerStart) : 0;
            const hot = hasAlarm && (waitedMs / 1000) >= RED_AFTER_S;
            elLabel.textContent = 'Since last alarm';
            elTimer.textContent = formatDuration(waitedMs);
            elTimer.style.color = hot ? '#ff6b6b' : '#fff';
        }

        if (elSpeed && elSpeed.value !== speed) elSpeed.value = speed;

        const stats = getStats();
        elCount.textContent = stats.count;
        elAvg.textContent = stats.count ? formatDuration(stats.totalMs / stats.count) : '--';
    }

    /* ------------------------------------------------------------------
       Process Alarm click - restarts the timer
    ------------------------------------------------------------------ */
    function hookProcessAlarm() {
        const btn = document.querySelector('a.btn-processalarm');
        if (!btn || btn.dataset.apHooked) return;
        btn.dataset.apHooked = '1';

        btn.addEventListener('click', function (e) {
            if (!e.isTrusted) return;   // ignore clicks the script makes
            track('pickup', {
                mode:      'manual',
                waitMs:    Date.now() - timerStart,   // the counter on the panel
                // How long this alarm actually sat in the queue. Cleaner than
                // waitMs, which also counts idle time before the alarm arrived.
                queueWaitMs: alarmSeenAt ? (Date.now() - alarmSeenAt) : null,
                queueSize: queueSize(),
                autoState: enabled ? 'on' : 'off'
            });
            restartTimer();
            paintPanel();
            applyTint(tintForNow());
        }, true);
    }

    /* ------------------------------------------------------------------
       Background tint
    ------------------------------------------------------------------ */
    function applyTint(color) {
        if (color === currentTint) return;
        currentTint = color;

        let style = document.getElementById('autoProcessPageTint');

        if (!color) {
            if (style) style.remove();
            return;
        }

        if (!style) {
            style = document.createElement('style');
            style.id = 'autoProcessPageTint';
            document.head.appendChild(style);
        }

        style.textContent =
            'html, body, body.admin, .main {' +
            '  background-color: ' + color + ' !important;' +
            '  transition: background-color ' + FADE_MS + 'ms ease;' +
            '}';
    }

    function tintForNow() {
        if (enabled) return PAGE_COLOR;
        if (!queueHasAlarm()) return null;
        return (Date.now() - timerStart) / 1000 >= RED_AFTER_S ? RED_COLOR : null;
    }

    /* ------------------------------------------------------------------
       Queue inspection
    ------------------------------------------------------------------ */
    function queueHasAlarm() {
        const body = document.getElementById('alarmTable');
        return !!body && body.querySelectorAll('tr').length > 0;
    }

    function queueSize() {
        const body = document.getElementById('alarmTable');
        return body ? body.querySelectorAll('tr').length : 0;
    }

    function dialogOpen() {
        return Array.prototype.some.call(
            document.querySelectorAll('.ui-dialog'),
            function (d) { return d.offsetParent !== null; }
        );
    }

    function connectionError() {
        const el = document.getElementById('divConnectionErrorHolder');
        return !!el && !el.classList.contains('hide');
    }

    // Everything currently stopping a pickup, by name. Knowing *which* guard
    // is set is what makes a stall diagnosable rather than a mystery.
    function blockingReasons() {
        const r = [];
        if (W.redirectingToSiteMonitor === true)        r.push('redirectingToSiteMonitor');
        if (W._currentlyRequestingHandleEvent === true) r.push('currentlyRequestingHandleEvent');
        if (W.eventHandleInProgress === true)           r.push('eventHandleInProgress');
        if (W.alarmMonitor && W.alarmMonitor.update === false) r.push('alarmMonitorUpdate');

        const smw = W.alarmMonitor && W.alarmMonitor.siteMonitorWindow;
        if (smw && !smw.closed) r.push('siteMonitorWindow');

        if (dialogOpen())      r.push('dialogOpen');
        if (connectionError()) r.push('connectionError');
        return r;
    }

    function busy() {
        return blockingReasons().length > 0;
    }

    /**
     * Clear the guards that can latch on after a failed request. Deliberately
     * conservative: an open dialog or a live site monitor window is a real
     * reason to wait, so those are reported but never touched. A
     * siteMonitorWindow reference is only dropped once the window has
     * genuinely closed.
     */
    function clearStuckFlags() {
        const cleared = [];
        try {
            if (W.redirectingToSiteMonitor === true) {
                W.redirectingToSiteMonitor = false; cleared.push('redirectingToSiteMonitor');
            }
            if (W._currentlyRequestingHandleEvent === true) {
                W._currentlyRequestingHandleEvent = false; cleared.push('currentlyRequestingHandleEvent');
            }
            if (W.eventHandleInProgress === true) {
                W.eventHandleInProgress = false; cleared.push('eventHandleInProgress');
            }
            if (W.alarmMonitor && W.alarmMonitor.update === false) {
                W.alarmMonitor.update = true; cleared.push('alarmMonitorUpdate');
            }
            const smw = W.alarmMonitor && W.alarmMonitor.siteMonitorWindow;
            if (smw && smw.closed) {
                W.alarmMonitor.siteMonitorWindow = null; cleared.push('siteMonitorWindow');
            }
        } catch (e) {}
        return cleared;
    }

    /* ------------------------------------------------------------------
       Main loop
    ------------------------------------------------------------------ */
    // Switches auto process on when a mandatory window opens and records the
    // window boundaries. Runs every tick, so a machine left open overnight
    // picks up each window as it arrives.
    function enforceSchedule() {
        const lock = lockReason();

        if (lockKey(lock) !== lockKey(lockedWindow)) {
            track('schedule_lock', {
                state:      lock ? 'engaged' : 'released',
                lockKind:   (lock || lockedWindow || {}).kind || null,
                window:     (lock || lockedWindow || {}).label || null,
                wasEnabled: enabled
            });
            lockedWindow = lock;
            flush();
        }

        if (lock && !enabled) setEnabled(true, lock.kind);
        if (forcedOff() && enabled) setEnabled(false, 'policy-off');
    }

    function tick() {
        checkDailyReset();
        enforceSchedule();

        if (!button) createButton();
        if (!panel) createPanel();
        hookProcessAlarm();

        const now = Date.now();
        const hasAlarm = queueHasAlarm();
        hourlyTick(now, queueSize());

        // Queue just drained to zero - reset the "since last alarm" clock.
        if (prevHasAlarm === true && hasAlarm === false) {
            restartTimer();
        }
        prevHasAlarm = hasAlarm;

        paintButton();
        paintPanel();
        placePanel(false);
        applyTint(tintForNow());

        // Track how long the queue has had something in it.
        if (hasAlarm) {
            if (alarmSeenAt === null) alarmSeenAt = now;
        } else {
            alarmSeenAt = null;
        }

        if (!enabled) return;

        if (now - loadedAt < pickupDelayMs()) return;   // startup pause follows the speed setting
        if (now - lastAction < COOLDOWN_MS) return;
        if (typeof W.handleFirstAlarm !== 'function') return;

        // Watchdog. If alarms are waiting but something keeps blocking every
        // attempt, the script would otherwise sit quiet indefinitely.
        const reasons = hasAlarm ? blockingReasons() : [];

        if (reasons.length) {
            if (blockedSince === null) blockedSince = now;
            const stuckMs = now - blockedSince;

            if (stuckMs >= STALL_AFTER_MS && now - lastStallAt >= STALL_AFTER_MS) {
                lastStallAt = now;
                const cleared = STALL_RECOVER ? clearStuckFlags() : [];
                console.warn('[Auto process] stalled ' + Math.round(stuckMs / 1000) +
                             's, blocked by: ' + reasons.join(', ') +
                             (cleared.length ? ' | cleared: ' + cleared.join(', ') : ''));
                track('stall', {
                    blockedMs:  stuckMs,
                    reasons:    reasons.join(','),
                    cleared:    cleared.join(','),
                    recovered:  cleared.length > 0,
                    queueSize:  queueSize(),
                    speed:      speed
                });
                flush();
            }
            return;
        }

        blockedSince = null;

        if (!hasAlarm) return;
        if (now - alarmSeenAt < pickupDelayMs()) return;   // let it sit the chosen delay

        track('pickup', {
            mode:         'auto',
            waitMs:       now - timerStart,     // same clock the panel shows
            queueWaitMs:  now - alarmSeenAt,    // how long the alarm sat in the queue
            queueSize:    queueSize(),
            speed:        speed,
            autoState:    'on'
        });

        lastAction = now;
        alarmSeenAt = null;
        try {
            W.handleFirstAlarm();
        } catch (err) {
            console.error('[Auto process] handleFirstAlarm failed:', err);
        }
    }

    // First page load of the day (or the first since an upgrade) needs a
    // starting point for the on/off interval maths.
    if (read('stateSince', null) === null) write('stateSince', Date.now());

    track('page_load', {
        enabled:     enabled,
        lockedOn:    (lockReason() || {}).label || null,
        speed:       speed,
        queueSize: queueSize(),
        stats:     getStats(),
        userAgent: navigator.userAgent
    });


    lockedWindow = lockReason();   // seed, so startup isn't logged as a change
    if (lockedWindow && !enabled) setEnabled(true, lockedWindow.kind);
    if (forcedOff() && enabled) setEnabled(false, 'policy-off');

    createButton();
    createPanel();
    hookProcessAlarm();
    startQueueFilter();   // does nothing unless a supervisor has set a filter
    setInterval(tick, POLL_MS);

    // Check in once the page state exists, then on the schedule. The five
    // second tick only reads a timestamp; the interval itself is CHECKIN_MS.
    checkinIfDue();
    setInterval(checkinIfDue, 5000);

    // Hidden auto-disarm: when a banked close lands on a site the Worker has
    // flagged "hot" (near the threshold), send it straight away rather than
    // waiting up to 45 seconds, but no oftener than EARLY_GAP_MS. One extra
    // request only when it actually matters.
    setInterval(function () { try { if (adCloseIsHot()) flush(); } catch (e) {} }, 5000);

    // Hourly counters: merge into storage every few seconds and when the page is left.
    setInterval(saveHours, 5000);
    window.addEventListener('pagehide', saveHours);
})();
