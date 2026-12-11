// Volunteer Kiosk — user interface.
// Talks to the backend only through js/api.js. All access control and business
// rules (duplicate clock-ins, overlapping shifts, input validation) are enforced by
// backend/Code.js; this file only shows results and messages.
(function () {
    'use strict';

    // =====================================================================
    // 1. Configuration
    // =====================================================================

    const CONFIG = window.KIOSK_CONFIG || {};
    const DEMO = CONFIG.demoMode === true;
    const DEVICE_KEY_STORAGE = 'kiosk_device_key';
    const DEMO_SCRIPTS = ['js/demo/demo-data.js', 'js/demo/fake-google.js', 'backend/Code.js'];
    const CONFIRMATION_MS = 3000;
    const AUTO_REFRESH_MS = 60 * 1000;      // keep several kiosks in sync
    const ADMIN_IDLE_MS = 15 * 60 * 1000;   // leave admin if nobody touches it
    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];

    let api = null;

    // =====================================================================
    // 2. State
    // =====================================================================

    let volunteers = [];      // [{ name, clockedIn, clockInTime, clockInDate }]
    let todayHours = 0;
    let logs = [];            // admin only: [{ date, name, clockIn, clockOut, hours, status }]
    let selectedVolunteer = null;
    let currentScreen = 'unlock';
    let confirmationTimer = null;
    let lastAdminActivity = 0;
    let filteredLogs = [];
    let profileFilteredLogs = [];
    let currentProfileName = '';
    let calendarYear = new Date().getFullYear();
    let calendarMonth = new Date().getMonth();
    let selectedCalendarDay = null;

    // =====================================================================
    // 3. DOM references and small helpers
    // =====================================================================

    const $ = id => document.getElementById(id);

    const screens = {
        unlock: $('screen-unlock'),
        main: $('screen-main'),
        clockAction: $('screen-clockaction'),
        confirmation: $('screen-confirmation'),
        adminLogin: $('screen-admin-login'),
        admin: $('screen-admin')
    };

    const els = {
        currentDate: $('current-date'),
        currentTime: $('current-time'),
        unlockClock: $('unlock-clock'),
        greetingText: $('greeting-text'),
        statInCount: $('stat-in-count'),
        statTodayHours: $('stat-today-hours'),
        volunteerSearch: $('volunteer-search'),
        volunteerList: $('volunteer-list'),
        footerCount: $('footer-count'),
        actionName: $('action-volunteer-name'),
        actionAvatar: $('action-avatar'),
        actionStatus: $('action-status'),
        actionTimeInfo: $('action-time-info'),
        btnClockIn: $('btn-clock-in'),
        btnClockOut: $('btn-clock-out'),
        confirmationIcon: $('confirmation-icon'),
        confirmationMessage: $('confirmation-message'),
        confirmationTime: $('confirmation-time'),
        confirmationHours: $('confirmation-hours'),
        deviceKey: $('device-key'),
        deviceKeyError: $('device-key-error'),
        btnSaveDeviceKey: $('btn-save-device-key'),
        adminPassword: $('admin-password'),
        adminPasswordError: $('admin-password-error'),
        btnAdminLogin: $('btn-admin-login'),
        currentlyInList: $('currently-in-list'),
        todayLogList: $('today-log-list'),
        manageVolunteerList: $('manage-volunteer-list'),
        newVolunteerName: $('new-volunteer-name'),
        btnAddVolunteer: $('btn-add-volunteer'),
        exportStats: $('export-stats'),
        dayDetailStatus: $('day-detail-status')
    };

    /** Escapes text for safe use inside HTML, including inside attribute quotes. */
    function escapeHtml(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[ch]));
    }

    const round1 = n => Math.round(n * 10) / 10;
    const round2 = n => Math.round(n * 100) / 100;
    const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

    function getInitials(name) {
        return name.split(/\s+/).filter(Boolean).map(w => w[0]).join('').toUpperCase().slice(0, 2);
    }

    /** "M/D/YYYY", the same format the backend writes. */
    function formatDateShort(d) {
        return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
    }

    function todayString() {
        return formatDateShort(new Date());
    }

    function parseDateStr(dateStr) {
        const parts = String(dateStr).split('/');
        return parts.length === 3 ? new Date(+parts[2], +parts[0] - 1, +parts[1]) : new Date(0);
    }

    /** "9:05 AM" -> minutes since midnight, or null. */
    function parseTime(timeStr) {
        const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(timeStr || '').trim());
        if (!m) return null;
        let h = +m[1] % 12;
        if (m[3].toUpperCase() === 'PM') h += 12;
        return h * 60 + +m[2];
    }

    /** "9:05 AM" -> "09:05" for <input type="time">. */
    function toInputTime(timeStr) {
        const minutes = parseTime(timeStr);
        if (minutes === null) return '';
        return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    }

    /** "09:05" -> "9:05 AM". */
    function fromInputTime(value) {
        const m = /^(\d{2}):(\d{2})$/.exec(value || '');
        if (!m) return '';
        const h24 = +m[1];
        const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
        return `${h12}:${m[2]} ${h24 >= 12 ? 'PM' : 'AM'}`;
    }

    /** Disables a button while an async action runs; prevents double taps. */
    async function withBusyButton(button, busyLabel, task) {
        if (!button || button.disabled) return undefined;
        const label = button.textContent;
        button.disabled = true;
        if (busyLabel) button.textContent = busyLabel;
        try {
            return await task();
        } finally {
            button.disabled = false;
            button.textContent = label;
        }
    }

    function show(el, visible) {
        if (el) el.style.display = visible ? '' : 'none';
    }

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src;
            script.onload = resolve;
            script.onerror = () => reject(new Error('Could not load ' + src));
            document.body.appendChild(script);
        });
    }

    // =====================================================================
    // 4. Screens and clock
    // =====================================================================

    function showScreen(name) {
        Object.values(screens).forEach(s => s.classList.remove('active'));
        screens[name].classList.add('active');
        currentScreen = name;
        // The volunteer list scrolls as a full page; other screens stay kiosk-style.
        document.body.classList.toggle('main-active', name === 'main');
        window.scrollTo(0, 0);
    }

    function updateClock() {
        const now = new Date();
        els.currentDate.textContent = now.toLocaleDateString('en-US',
            { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
        const time = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
        els.currentTime.textContent = time;
        els.unlockClock.textContent = time;
        const hour = now.getHours();
        els.greetingText.textContent = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    }

    function updateStats() {
        const inCount = volunteers.filter(v => v.clockedIn).length;
        els.statInCount.textContent = `${inCount} here now`;
        els.statTodayHours.textContent = `${round1(todayHours)} hrs today`;
        els.footerCount.textContent = `${inCount} volunteer${inCount !== 1 ? 's' : ''} clocked in right now`;
    }

    // =====================================================================
    // 5. Start-up and device setup
    // =====================================================================

    async function init() {
        updateClock();
        setInterval(updateClock, 1000);
        initAdminTabs();
        initEvents();

        if (DEMO) {
            document.body.classList.add('demo');
            try {
                for (const src of DEMO_SCRIPTS) await loadScript(src);
            } catch (err) {
                showSetup('The demo could not load. Please reload the page.', true);
                return;
            }
            api = window.KioskApi.createClient({ demo: true, kioskKey: () => window.FakeGoogle.keys.kiosk });
            startKiosk();
            return;
        }

        if (!CONFIG.scriptUrl) {
            showSetup('This kiosk is not configured yet (missing backend address). See docs/DEPLOYMENT.md.', true);
            return;
        }
        api = window.KioskApi.createClient({
            demo: false,
            url: CONFIG.scriptUrl,
            kioskKey: () => localStorage.getItem(DEVICE_KEY_STORAGE) || ''
        });
        if (localStorage.getItem(DEVICE_KEY_STORAGE)) startKiosk();
        else showSetup('');
    }

    /** Shows the one-time device setup screen, optionally with a message. */
    function showSetup(message, disabled) {
        showScreen('unlock');
        els.deviceKeyError.textContent = message || '';
        show(els.deviceKeyError, Boolean(message));
        els.deviceKey.disabled = Boolean(disabled);
        els.btnSaveDeviceKey.disabled = Boolean(disabled);
        if (!disabled) els.deviceKey.focus();
    }

    async function saveDeviceKey() {
        const key = els.deviceKey.value.trim();
        if (!key) {
            showSetup('Please type the kiosk key.');
            return;
        }
        const result = await withBusyButton(els.btnSaveDeviceKey, 'Checking...', () => api.verifyKioskKey(key));
        if (!result) return;
        els.deviceKey.value = '';
        if (result.success) {
            localStorage.setItem(DEVICE_KEY_STORAGE, key);
            startKiosk();
        } else {
            showSetup(result.code === 'AUTH' ? '❌ That key was not accepted. Please check it and try again.' : result.error);
        }
    }

    /** The server rejected this device's key (e.g. it was changed). */
    function deviceKeyRejected() {
        localStorage.removeItem(DEVICE_KEY_STORAGE);
        api.signOutAdmin();
        volunteers = [];
        showSetup('This kiosk key is no longer accepted. Staff: please enter the current key.');
    }

    function startKiosk() {
        showScreen('main');
        refreshKioskState();
    }

    // =====================================================================
    // 6. Kiosk: volunteer list, clock in / out, confirmation
    // =====================================================================

    function showListMessage(html) {
        els.volunteerList.innerHTML = `<div class="empty-state">${html}</div>`;
    }

    /**
     * Loads names and who is clocked in. `quiet` refreshes keep the current list on
     * screen if the network fails and show a warning in the footer instead.
     */
    async function refreshKioskState(quiet) {
        if (!quiet && volunteers.length === 0) showListMessage('Loading volunteers...');
        const result = await api.getKioskState();
        if (!result.success) {
            if (result.code === 'AUTH' && !DEMO) {
                deviceKeyRejected();
            } else if (quiet && volunteers.length > 0) {
                els.footerCount.textContent = '⚠️ Could not refresh — showing the last list loaded';
            } else {
                showListMessage(`⚠️ ${escapeHtml(result.error)}<br><br>
                    <button type="button" class="btn btn-medium btn-primary" data-action="retry-load">Try Again</button>`);
            }
            return false;
        }

        volunteers = result.volunteers.map(name => ({ name: name, clockedIn: false, clockInTime: null, clockInDate: null }));
        result.active.forEach(shift => {
            const v = volunteers.find(x => sameName(x.name, shift.name));
            if (v) Object.assign(v, { clockedIn: true, clockInTime: shift.clockIn, clockInDate: shift.date });
        });
        todayHours = Number(result.todayHours) || 0;
        renderVolunteerList();
        return true;
    }

    function renderVolunteerList() {
        updateStats();
        const term = els.volunteerSearch.value.toLowerCase().trim();
        const matches = term ? volunteers.filter(v => v.name.toLowerCase().includes(term)) : volunteers;

        if (volunteers.length === 0) {
            showListMessage('No volunteers added yet.<br>Go to Admin → Add / Remove Volunteers to add names.');
            return;
        }
        if (matches.length === 0) {
            showListMessage('No volunteers found');
            return;
        }

        const byName = (a, b) => a.name.localeCompare(b.name);
        const here = matches.filter(v => v.clockedIn).sort(byName);
        const others = matches.filter(v => !v.clockedIn).sort(byName);

        const row = v => `
            <div class="volunteer-item ${v.clockedIn ? 'is-clocked-in' : ''}" data-name="${escapeHtml(v.name)}" role="listitem" tabindex="0">
                <div class="vol-info">
                    <div class="vol-avatar">${escapeHtml(getInitials(v.name))}</div>
                    <div class="vol-name-wrap">
                        <span class="vol-name">${escapeHtml(v.name)}</span>
                        ${v.clockedIn ? `<span class="vol-since">Clocked in since ${escapeHtml(v.clockInDate)} at ${escapeHtml(v.clockInTime)}</span>` : ''}
                    </div>
                </div>
                <span class="vol-status ${v.clockedIn ? 'status-in' : 'status-out'}">
                    ${v.clockedIn ? '🟢 Here — tap to Clock Out' : 'Tap to Clock In'}
                </span>
            </div>`;

        let html = '';
        if (here.length) {
            html += `<div class="list-divider list-divider-in">✅ Here Now — tap your name to Clock Out (${here.length})</div>`;
            html += here.map(row).join('');
        }
        if (others.length) {
            html += '<div class="list-divider">Everyone Else — tap your name to Clock In</div>';
            html += others.map(row).join('');
        }
        els.volunteerList.innerHTML = html;
    }

    function showClockAction(volunteer) {
        selectedVolunteer = volunteer;
        els.actionName.textContent = volunteer.name;
        els.actionAvatar.textContent = getInitials(volunteer.name);
        els.actionStatus.textContent = volunteer.clockedIn ? 'Currently clocked in' : 'Not currently clocked in';
        els.actionTimeInfo.textContent = volunteer.clockedIn
            ? `Since ${volunteer.clockInDate} at ${volunteer.clockInTime}` : '';
        els.btnClockIn.classList.toggle('hidden', volunteer.clockedIn);
        els.btnClockOut.classList.toggle('hidden', !volunteer.clockedIn);
        showScreen('clockAction');
    }

    async function clock(direction) {
        const volunteer = selectedVolunteer;
        if (!volunteer) return;
        const isIn = direction === 'in';
        const button = isIn ? els.btnClockIn : els.btnClockOut;
        const result = await withBusyButton(button, isIn ? 'Clocking in...' : 'Clocking out...',
            () => (isIn ? api.clockIn(volunteer.name) : api.clockOut(volunteer.name)));
        if (!result) return;

        if (result.success) {
            if (isIn) {
                Object.assign(volunteer, { clockedIn: true, clockInTime: result.time, clockInDate: result.date });
            } else {
                Object.assign(volunteer, { clockedIn: false, clockInTime: null, clockInDate: null });
                todayHours += Number(result.hours) || 0;
            }
            showConfirmation(volunteer.name, direction, result);
            refreshKioskState(true); // pick up changes made on other devices
            return;
        }

        if (result.code === 'AUTH' && !DEMO) {
            deviceKeyRejected();
            return;
        }
        alert(result.error || 'Something went wrong. Please try again.');
        // The list may be out of date (for example, clocked in on another kiosk).
        await refreshKioskState(true);
        const fresh = volunteers.find(v => sameName(v.name, volunteer.name));
        if (fresh && currentScreen === 'clockAction') showClockAction(fresh);
    }

    function showConfirmation(name, direction, result) {
        const isIn = direction === 'in';
        els.confirmationIcon.className = 'confirmation-icon ' + (isIn ? 'icon-in' : 'icon-out');
        els.confirmationIcon.setAttribute('data-icon', isIn ? '✓' : '→');
        els.confirmationMessage.textContent = `${name}, you're clocked ${isIn ? 'in' : 'out'}!`;
        els.confirmationTime.textContent = result.time || '';
        els.confirmationHours.textContent = isIn
            ? 'Have a great shift!'
            : `You volunteered ${round2(Number(result.hours) || 0)} hours. Great work today!`;

        const bar = document.querySelector('.confirmation-progress-bar');
        if (bar) {
            bar.style.animation = 'none';
            void bar.offsetHeight; // restart the animation
            bar.style.animation = `progressShrink ${CONFIRMATION_MS / 1000}s linear forwards`;
        }

        showScreen('confirmation');
        clearTimeout(confirmationTimer);
        confirmationTimer = setTimeout(() => {
            if (currentScreen !== 'confirmation') return;
            els.volunteerSearch.value = '';
            showScreen('main');
            renderVolunteerList();
        }, CONFIRMATION_MS);
    }

    // =====================================================================
    // 7. Admin area
    // =====================================================================

    // --- Sign in / out ----------------------------------------------------

    function openAdmin() {
        if (DEMO) {
            // No passwords in the demo: sign in with the built-in demo admin key.
            api.signInAdmin(window.FakeGoogle.keys.admin).then(r => (r.success ? enterAdmin() : alert(r.error)));
            return;
        }
        els.adminPassword.value = '';
        show(els.adminPasswordError, false);
        showScreen('adminLogin');
        els.adminPassword.focus();
    }

    async function submitAdminKey() {
        const key = els.adminPassword.value.trim();
        if (!key) return;
        const result = await withBusyButton(els.btnAdminLogin, 'Checking...', () => api.signInAdmin(key));
        if (!result) return;
        els.adminPassword.value = '';
        if (result.success) {
            enterAdmin();
            return;
        }
        els.adminPasswordError.textContent = result.code === 'AUTH'
            ? '❌ Wrong admin key — please try again' : `⚠️ ${result.error}`;
        show(els.adminPasswordError, true);
        els.adminPassword.focus();
    }

    function enterAdmin() {
        lastAdminActivity = Date.now();
        showScreen('admin');
        activateTab('tab-currently-in');
    }

    function leaveAdmin(message) {
        api.signOutAdmin();
        logs = [];
        if (message) alert(message);
        els.volunteerSearch.value = '';
        startKiosk();
    }

    /** Runs an admin request; if the server says the admin key is no longer valid, sign out. */
    async function adminRequest(request) {
        const result = await request;
        if (!result.success && result.code === 'AUTH') {
            leaveAdmin('Your admin session ended. Please open Admin and sign in again.');
        }
        return result;
    }

    async function loadLogs() {
        const result = await adminRequest(api.getLogs());
        if (result.success) {
            logs = result.logs;
        } else if (result.code !== 'AUTH') {
            alert(result.error);
        }
        return result.success;
    }

    // --- Tabs ---------------------------------------------------------------

    function initAdminTabs() {
        document.querySelectorAll('.admin-tabs .tab').forEach(tab => {
            tab.addEventListener('click', () => activateTab(tab.dataset.tab));
        });
    }

    function activateTab(tabId) {
        document.querySelectorAll('.admin-tabs .tab').forEach(t => {
            const active = t.dataset.tab === tabId;
            t.classList.toggle('active', active);
            t.setAttribute('aria-selected', String(active));
        });
        document.querySelectorAll('.tab-content').forEach(c => c.classList.toggle('active', c.id === tabId));
        refreshAdminTab(tabId);
    }

    async function refreshAdminTab(tabId) {
        switch (tabId) {
            case 'tab-currently-in':
                els.currentlyInList.innerHTML = '<div class="empty-state">Loading...</div>';
                if (await refreshKioskState(true)) renderCurrentlyIn();
                else els.currentlyInList.innerHTML = '<div class="empty-state">⚠️ Could not load. Tap the tab to try again.</div>';
                break;
            case 'tab-log':
                els.todayLogList.innerHTML = '<div class="empty-state">Loading...</div>';
                if (await loadLogs()) renderTodayLog();
                break;
            case 'tab-manage':
                renderManageVolunteers();
                break;
            case 'tab-export':
                if (await loadLogs()) renderExportStats();
                break;
            case 'tab-settings':
                renderSettings();
                break;
        }
    }

    // --- Who's here now / today's activity --------------------------------

    function elapsedSince(date, time) {
        const start = parseDateStr(date);
        const minutes = parseTime(time);
        if (minutes === null) return '';
        start.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
        const total = Math.max(0, Math.floor((Date.now() - start) / 60000));
        const h = Math.floor(total / 60);
        return h > 0 ? `${h}h ${total % 60}m` : `${total}m`;
    }

    function renderCurrentlyIn() {
        const here = volunteers.filter(v => v.clockedIn).sort((a, b) => a.name.localeCompare(b.name));
        if (here.length === 0) {
            els.currentlyInList.innerHTML = '<div class="empty-state">No volunteers currently clocked in</div>';
            return;
        }
        els.currentlyInList.innerHTML = here.map(v => `
            <div class="admin-list-item">
                <div>
                    <div class="item-name">${escapeHtml(v.name)}</div>
                    <div class="item-time">Since ${escapeHtml(v.clockInDate)} at ${escapeHtml(v.clockInTime)}</div>
                </div>
                <span class="item-duration">${escapeHtml(elapsedSince(v.clockInDate, v.clockInTime))}</span>
            </div>`).join('');
    }

    function shiftDetail(l) {
        const hours = l.hours ? ` (${escapeHtml(l.hours)} hrs)` : '';
        return `${escapeHtml(l.clockIn)} — ${l.clockOut ? escapeHtml(l.clockOut) : 'Still in'}${hours}`;
    }

    function renderTodayLog() {
        const today = todayString();
        const todayLogs = logs.filter(l => l.date === today);
        els.todayLogList.innerHTML = todayLogs.length === 0
            ? '<div class="empty-state">No activity today</div>'
            : todayLogs.map(l => `
                <div class="admin-list-item">
                    <div>
                        <div class="item-name">${escapeHtml(l.name)}</div>
                        <div class="item-detail">${shiftDetail(l)}</div>
                    </div>
                </div>`).join('');
    }

    // --- Add / remove volunteers ------------------------------------------

    function renderManageVolunteers() {
        if (volunteers.length === 0) {
            els.manageVolunteerList.innerHTML = '<div class="empty-state">No volunteers added yet</div>';
            return;
        }
        const sorted = [...volunteers].sort((a, b) => a.name.localeCompare(b.name));
        els.manageVolunteerList.innerHTML = sorted.map(v => `
            <div class="admin-list-item manage-item">
                <div class="item-name clickable-name" data-name="${escapeHtml(v.name)}">${escapeHtml(v.name)}</div>
                <div class="manage-item-actions">
                    <button class="btn btn-small btn-primary btn-edit-hours" data-name="${escapeHtml(v.name)}" aria-label="Edit hours for ${escapeHtml(v.name)}">✏️ Edit Hours</button>
                    <button class="btn-remove" data-name="${escapeHtml(v.name)}" aria-label="Remove ${escapeHtml(v.name)}">Remove</button>
                </div>
            </div>`).join('');
    }

    async function addVolunteer() {
        const name = els.newVolunteerName.value.trim();
        if (!name) {
            alert('Please type the volunteer\'s full name.');
            return;
        }
        const result = await withBusyButton(els.btnAddVolunteer, 'Adding...',
            () => adminRequest(api.addVolunteer(name)));
        if (!result || result.code === 'AUTH') return;
        if (!result.success) {
            alert(result.error);
            return;
        }
        els.newVolunteerName.value = '';
        await refreshKioskState(true);
        renderManageVolunteers();
    }

    async function removeVolunteer(name, button) {
        if (!confirm(`Remove ${name} from the volunteer list?\n\nTheir past hours are kept in the records.`)) return;
        const result = await withBusyButton(button, '...', () => adminRequest(api.removeVolunteer(name)));
        if (!result || result.code === 'AUTH') return;
        if (!result.success) alert(result.error);
        await refreshKioskState(true);
        renderManageVolunteers();
    }

    // --- Volunteer profile ----------------------------------------------------

    async function openProfile(name) {
        if (!(await loadLogs())) return;
        showVolunteerProfile(name);
    }

    function showVolunteerProfile(name) {
        const volunteer = volunteers.find(v => v.name === name);
        if (!volunteer) return;
        currentProfileName = name;
        profileFilteredLogs = [];
        show($('profile-filtered-results'), false);
        $('profile-export-from').value = '';
        $('profile-export-to').value = '';

        document.querySelectorAll('.tab-content').forEach(c => c.classList.toggle('active', c.id === 'tab-profile'));
        document.querySelectorAll('.admin-tabs .tab').forEach(t => {
            t.classList.remove('active');
            t.setAttribute('aria-selected', 'false');
        });

        $('profile-avatar').textContent = getInitials(name);
        $('profile-name').textContent = name;
        const status = $('profile-status');
        status.textContent = volunteer.clockedIn ? 'Currently Clocked In' : 'Not Clocked In';
        status.className = 'profile-status-badge ' + (volunteer.clockedIn ? 'status-active' : 'status-inactive');

        const personLogs = logs.filter(l => sameName(l.name, name));
        const done = personLogs.filter(l => l.status === 'Complete');
        const totalHours = done.reduce((sum, l) => sum + (Number(l.hours) || 0), 0);
        $('profile-total-hours').textContent = round1(totalHours);
        $('profile-total-shifts').textContent = done.length;
        $('profile-avg-hours').textContent = done.length ? round1(totalHours / done.length) : 0;

        renderMonthlyHours(done);
        renderRecentShifts(personLogs);
        openCalendar();
        window.scrollTo(0, 0);
    }

    function renderMonthlyHours(done) {
        const months = {};
        done.forEach(l => {
            const d = parseDateStr(l.date);
            const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
            months[key] = months[key] || { label: `${MONTHS[d.getMonth()]} ${d.getFullYear()}`, hours: 0, shifts: 0 };
            months[key].hours += Number(l.hours) || 0;
            months[key].shifts += 1;
        });
        const keys = Object.keys(months).sort().reverse();
        const max = Math.max(1, ...keys.map(k => months[k].hours));
        $('profile-monthly-hours').innerHTML = keys.length === 0
            ? '<div class="empty-state">No completed shifts yet</div>'
            : keys.map(k => {
                const m = months[k];
                return `
                    <div class="monthly-hours-item">
                        <div>
                            <div class="month-name">${m.label}</div>
                            <div class="month-shifts">${m.shifts} shift${m.shifts !== 1 ? 's' : ''}</div>
                            <div class="monthly-hours-bar"><div class="monthly-hours-bar-fill" style="width:${Math.round((m.hours / max) * 100)}%"></div></div>
                        </div>
                        <div class="month-hours">${round1(m.hours)} hrs</div>
                    </div>`;
            }).join('');
    }

    function renderRecentShifts(personLogs) {
        const recent = [...personLogs]
            .sort((a, b) => (parseDateStr(b.date) - parseDateStr(a.date)) || ((parseTime(b.clockIn) || 0) - (parseTime(a.clockIn) || 0)))
            .slice(0, 10);
        $('profile-recent-activity').innerHTML = recent.length === 0
            ? '<div class="empty-state">No activity yet</div>'
            : recent.map(l => `
                <div class="admin-list-item">
                    <div>
                        <div class="item-name">${escapeHtml(l.date)}</div>
                        <div class="item-detail">${shiftDetail(l)}</div>
                    </div>
                </div>`).join('');
    }

    function backToManage() {
        activateTab('tab-manage');
    }

    // --- Profile calendar: view, add, edit, delete shifts ----------------

    function openCalendar() {
        const now = new Date();
        calendarYear = now.getFullYear();
        calendarMonth = now.getMonth();
        selectedCalendarDay = null;
        show($('calendar-day-detail'), false);
        $('cal-jump-date').value = '';
        renderCalendar();
    }

    function populateYearSelect() {
        const select = $('cal-year-select');
        const thisYear = new Date().getFullYear();
        const years = [];
        for (let y = Math.min(thisYear - 3, calendarYear); y <= Math.max(thisYear + 1, calendarYear); y++) years.push(y);
        if (select.options.length !== years.length || +select.options[0].value !== years[0]) {
            select.innerHTML = years.map(y => `<option value="${y}">${y}</option>`).join('');
        }
    }

    function logsForDay(day) {
        const out = [];
        logs.forEach((l, index) => {
            if (!sameName(l.name, currentProfileName)) return;
            const d = parseDateStr(l.date);
            if (d.getFullYear() === calendarYear && d.getMonth() === calendarMonth && d.getDate() === day) {
                out.push({ log: l, index: index });
            }
        });
        return out.sort((a, b) => (parseTime(a.log.clockIn) || 0) - (parseTime(b.log.clockIn) || 0));
    }

    function renderCalendar() {
        $('cal-month-select').value = String(calendarMonth);
        populateYearSelect();
        $('cal-year-select').value = String(calendarYear);

        const firstDay = new Date(calendarYear, calendarMonth, 1).getDay();
        const daysInMonth = new Date(calendarYear, calendarMonth + 1, 0).getDate();
        const today = new Date();
        let html = '<div class="calendar-cell empty"></div>'.repeat(firstDay);
        for (let day = 1; day <= daysInMonth; day++) {
            const count = logsForDay(day).length;
            const isToday = day === today.getDate() && calendarMonth === today.getMonth() && calendarYear === today.getFullYear();
            html += `
                <div class="calendar-cell${isToday ? ' today' : ''}${count ? ' has-shift' : ''}" data-day="${day}">
                    <span class="cell-day-number">${day}</span>
                    ${count ? `<span class="cell-shift-dot">${count}</span>` : ''}
                </div>`;
        }
        $('calendar-days').innerHTML = html;
    }

    function moveCalendar(deltaMonths) {
        const d = new Date(calendarYear, calendarMonth + deltaMonths, 1);
        calendarYear = d.getFullYear();
        calendarMonth = d.getMonth();
        show($('calendar-day-detail'), false);
        renderCalendar();
    }

    function showDayDetail(day, statusMessage) {
        selectedCalendarDay = day;
        $('day-detail-title').textContent = `${MONTHS[calendarMonth]} ${day}, ${calendarYear}`;
        els.dayDetailStatus.textContent = statusMessage || '';

        const dayLogs = logsForDay(day);
        $('day-detail-records').innerHTML = dayLogs.length === 0
            ? '<div class="empty-state">No shifts on this day yet.<br>To add one, use the "Add a New Shift" box below. 👇</div>'
            : dayLogs.map(item => `
                <div class="day-record-item" data-index="${item.index}">
                    <div class="day-record-times">
                        <div class="edit-field">
                            <label>Clock In</label>
                            <input type="time" class="edit-input-clockin" value="${toInputTime(item.log.clockIn)}" aria-label="Edit clock in">
                        </div>
                        <div class="edit-field">
                            <label>Clock Out</label>
                            <input type="time" class="edit-input-clockout" value="${toInputTime(item.log.clockOut)}" aria-label="Edit clock out">
                        </div>
                    </div>
                    <div class="day-record-actions">
                        <button class="btn btn-small btn-primary btn-save-day-record" data-index="${item.index}" aria-label="Save changes">Save Changes</button>
                        <button class="btn btn-small btn-danger btn-delete-day-record" data-index="${item.index}" aria-label="Delete this shift">🗑️ Delete Shift</button>
                    </div>
                </div>`).join('');

        $('cal-new-clockin').value = '';
        $('cal-new-clockout').value = '';
        show($('calendar-day-detail'), true);
    }

    /** After any change: reload from the server so the calendar shows the true state. */
    async function afterShiftChange(result, successMessage) {
        if (!result || result.code === 'AUTH') return;
        if (!result.success) alert(result.error);
        if (await loadLogs()) {
            renderCalendar();
            showDayDetail(selectedCalendarDay, result.success ? successMessage : '');
        }
    }

    async function saveDayRecord(index, recordEl, button) {
        const record = logs[index];
        const clockIn = fromInputTime(recordEl.querySelector('.edit-input-clockin').value);
        const clockOut = fromInputTime(recordEl.querySelector('.edit-input-clockout').value);
        if (!record) return;
        if (!clockIn) {
            alert('Please enter a clock-in time.');
            return;
        }
        const result = await withBusyButton(button, 'Saving...', () => adminRequest(api.updateRecord({
            name: record.name, date: record.date, origClockIn: record.clockIn, clockIn: clockIn, clockOut: clockOut
        })));
        await afterShiftChange(result, '✅ Shift saved.');
    }

    async function deleteDayRecord(index, button) {
        const record = logs[index];
        if (!record || !confirm('Delete this shift? This cannot be undone.')) return;
        const result = await withBusyButton(button, 'Deleting...', () => adminRequest(api.deleteRecord({
            name: record.name, date: record.date, clockIn: record.clockIn
        })));
        await afterShiftChange(result, '✅ Shift deleted.');
    }

    async function addCalendarRecord() {
        if (!selectedCalendarDay) {
            alert('Tap a day on the calendar first.');
            return;
        }
        const clockIn = fromInputTime($('cal-new-clockin').value);
        const clockOut = fromInputTime($('cal-new-clockout').value);
        if (!clockIn) {
            alert('Please enter a clock-in time.');
            return;
        }
        const date = `${calendarMonth + 1}/${selectedCalendarDay}/${calendarYear}`;
        const result = await withBusyButton($('btn-cal-add-record'), 'Saving...', () => adminRequest(api.addRecord({
            name: currentProfileName, date: date, clockIn: clockIn, clockOut: clockOut
        })));
        await afterShiftChange(result, '✅ New shift saved.');
    }

    // --- Reports: filter, print, CSV --------------------------------------

    function logsBetween(fromValue, toValue, name) {
        const from = new Date(fromValue + 'T00:00:00');
        const to = new Date(toValue + 'T23:59:59');
        return logs
            .filter(l => (!name || sameName(l.name, name)))
            .filter(l => { const d = parseDateStr(l.date); return d >= from && d <= to; })
            .sort((a, b) => (parseDateStr(a.date) - parseDateStr(b.date)) || a.name.localeCompare(b.name));
    }

    const totalHoursOf = list => round2(list.reduce((sum, l) => sum + (Number(l.hours) || 0), 0));

    function readRange(fromId, toId) {
        const from = $(fromId).value;
        const to = $(toId).value;
        if (!from || !to) {
            alert('Please choose both a start date and an end date.');
            return null;
        }
        if (from > to) {
            alert('The start date must be on or before the end date.');
            return null;
        }
        return { from: from, to: to };
    }

    function recordRows(list, includeName) {
        return list.map(l => `
            <tr>
                <td>${escapeHtml(l.date)}</td>
                ${includeName ? `<td>${escapeHtml(l.name)}</td>` : ''}
                <td>${escapeHtml(l.clockIn)}</td>
                <td>${l.clockOut ? escapeHtml(l.clockOut) : 'Still in'}</td>
                <td>${l.hours ? escapeHtml(l.hours) + ' hrs' : '-'}</td>
            </tr>`).join('');
    }

    async function renderFilteredResults() {
        const range = readRange('export-date-from', 'export-date-to');
        if (!range || !(await loadLogs())) return;
        filteredLogs = logsBetween(range.from, range.to);
        const people = new Set(filteredLogs.map(l => l.name)).size;
        $('filtered-summary').textContent = filteredLogs.length === 0
            ? 'No records found for this date range.'
            : `${filteredLogs.length} records | ${people} volunteers | ${totalHoursOf(filteredLogs)} total hours`;
        $('records-table-body').innerHTML = recordRows(filteredLogs, true);
        show($('filtered-results'), true);
    }

    async function renderProfileFilteredResults() {
        const range = readRange('profile-export-from', 'profile-export-to');
        if (!range || !(await loadLogs())) return;
        profileFilteredLogs = logsBetween(range.from, range.to, currentProfileName);
        $('profile-filtered-summary').textContent = profileFilteredLogs.length === 0
            ? 'No records found for this date range.'
            : `${profileFilteredLogs.length} shifts | ${totalHoursOf(profileFilteredLogs)} total hours`;
        $('profile-records-table-body').innerHTML = recordRows(profileFilteredLogs, false);
        show($('profile-filtered-results'), true);
    }

    function printRecords(list, subtitle, includeName) {
        if (list.length === 0) {
            alert('No records to print. Choose dates and tap Show Records first.');
            return;
        }
        const old = $('print-area');
        if (old) old.remove();
        const area = document.createElement('div');
        area.id = 'print-area';
        area.innerHTML = `
            <div class="print-header">
                <h2>Volunteer Hours Report</h2>
                ${subtitle}
            </div>
            <table class="print-table">
                <thead><tr><th>Date</th>${includeName ? '<th>Volunteer Name</th>' : ''}<th>Clock In</th><th>Clock Out</th><th>Hours</th></tr></thead>
                <tbody>${recordRows(list, includeName)}</tbody>
            </table>
            <div class="print-summary"><p><strong>Total Shifts:</strong> ${list.length} | <strong>Total Hours:</strong> ${totalHoursOf(list)}</p></div>`;
        document.body.appendChild(area);
        window.print();
        setTimeout(() => area.remove(), 1000);
    }

    /**
     * Builds a CSV file. Quotes inside cells are doubled, and cells that start with
     * = + - @ are prefixed with ' so spreadsheet programs do not run them as formulas.
     */
    function toCsv(list) {
        const cell = value => {
            let text = String(value == null ? '' : value);
            if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
            return `"${text.replace(/"/g, '""')}"`;
        };
        const header = ['Date', 'Volunteer Name', 'Clock In', 'Clock Out', 'Total Hours', 'Status'];
        const rows = list.map(l => [l.date, l.name, l.clockIn, l.clockOut || 'Still in', l.hours, l.status]);
        return [header, ...rows].map(r => r.map(cell).join(',')).join('\r\n');
    }

    function downloadCsv(list, filename) {
        if (list.length === 0) {
            alert('No records to download. Choose dates and tap Show Records first.');
            return;
        }
        const url = URL.createObjectURL(new Blob([toCsv(list)], { type: 'text/csv;charset=utf-8;' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function renderExportStats() {
        const today = todayString();
        els.exportStats.innerHTML = `
            <p><strong>Total records:</strong> ${logs.length}</p>
            <p><strong>Total volunteers:</strong> ${volunteers.length}</p>
            <p><strong>Today's entries:</strong> ${logs.filter(l => l.date === today).length}</p>`;
    }

    // --- Settings ---------------------------------------------------------

    function renderSettings() {
        $('settings-device-status').textContent = DEMO
            ? 'Demo mode: this page runs a built-in demo backend with fictional volunteers. No keys or passwords are used, and nothing leaves this browser.'
            : 'This device is set up as a kiosk. Its kiosk key is saved in this browser only.';
        show($('btn-forget-device'), !DEMO);
        show($('btn-settings-reset-demo'), DEMO);
    }

    function forgetDevice() {
        if (!confirm('Remove the kiosk key from this device? Staff will need to enter it again to use this kiosk.')) return;
        localStorage.removeItem(DEVICE_KEY_STORAGE);
        api.signOutAdmin();
        logs = [];
        volunteers = [];
        showSetup('The kiosk key was removed from this device.');
    }

    function resetDemo() {
        if (window.FakeGoogle) window.FakeGoogle.reset();
        location.reload();
    }

    // =====================================================================
    // 8. Event wiring
    // =====================================================================

    function onEnter(el, handler) {
        el.addEventListener('keydown', e => { if (e.key === 'Enter') handler(); });
    }

    function initEvents() {
        // Device setup
        els.btnSaveDeviceKey.addEventListener('click', saveDeviceKey);
        onEnter(els.deviceKey, saveDeviceKey);

        // Volunteer list
        els.volunteerSearch.addEventListener('input', renderVolunteerList);
        els.volunteerList.addEventListener('click', e => {
            if (e.target.closest('[data-action="retry-load"]')) {
                refreshKioskState();
                return;
            }
            const item = e.target.closest('.volunteer-item');
            const volunteer = item && volunteers.find(v => v.name === item.dataset.name);
            if (volunteer) showClockAction(volunteer);
        });
        els.volunteerList.addEventListener('keydown', e => {
            if (e.key === 'Enter' && e.target.classList.contains('volunteer-item')) e.target.click();
        });

        // Clock in / out
        els.btnClockIn.addEventListener('click', () => clock('in'));
        els.btnClockOut.addEventListener('click', () => clock('out'));
        $('btn-back').addEventListener('click', () => {
            showScreen('main');
            renderVolunteerList();
        });

        // Admin sign in / out
        $('btn-admin').addEventListener('click', openAdmin);
        els.btnAdminLogin.addEventListener('click', submitAdminKey);
        onEnter(els.adminPassword, submitAdminKey);
        $('btn-admin-login-back').addEventListener('click', () => showScreen('main'));
        $('btn-admin-back').addEventListener('click', () => leaveAdmin());
        ['pointerdown', 'keydown'].forEach(type =>
            screens.admin.addEventListener(type, () => { lastAdminActivity = Date.now(); }));

        // Add / remove volunteers, open profile
        els.btnAddVolunteer.addEventListener('click', addVolunteer);
        onEnter(els.newVolunteerName, addVolunteer);
        els.manageVolunteerList.addEventListener('click', e => {
            const remove = e.target.closest('.btn-remove');
            if (remove) {
                removeVolunteer(remove.dataset.name, remove);
                return;
            }
            const open = e.target.closest('.btn-edit-hours, .clickable-name');
            if (open) openProfile(open.dataset.name);
        });
        $('btn-profile-back').addEventListener('click', backToManage);

        // Calendar
        $('btn-cal-prev').addEventListener('click', () => moveCalendar(-1));
        $('btn-cal-next').addEventListener('click', () => moveCalendar(1));
        $('cal-month-select').addEventListener('change', e => moveCalendar(+e.target.value - calendarMonth));
        $('cal-year-select').addEventListener('change', e => moveCalendar((+e.target.value - calendarYear) * 12));
        $('cal-jump-date').addEventListener('change', e => {
            const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(e.target.value);
            if (!m) return;
            calendarYear = +m[1];
            calendarMonth = +m[2] - 1;
            renderCalendar();
            showDayDetail(+m[3]);
        });
        $('calendar-days').addEventListener('click', e => {
            const cell = e.target.closest('.calendar-cell:not(.empty)');
            if (cell) showDayDetail(+cell.dataset.day);
        });
        $('btn-close-day-detail').addEventListener('click', () => show($('calendar-day-detail'), false));
        $('day-detail-records').addEventListener('click', e => {
            const save = e.target.closest('.btn-save-day-record');
            const del = e.target.closest('.btn-delete-day-record');
            if (save) saveDayRecord(+save.dataset.index, save.closest('.day-record-item'), save);
            if (del) deleteDayRecord(+del.dataset.index, del);
        });
        $('btn-cal-add-record').addEventListener('click', addCalendarRecord);

        // Reports
        $('btn-profile-filter').addEventListener('click', renderProfileFilteredResults);
        $('btn-profile-print').addEventListener('click', () => printRecords(profileFilteredLogs,
            `<p><strong>${escapeHtml(currentProfileName)}</strong></p><p>${escapeHtml($('profile-export-from').value)} to ${escapeHtml($('profile-export-to').value)}</p>`, false));
        $('btn-profile-export-csv').addEventListener('click', () => {
            const safeName = currentProfileName.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
            downloadCsv(profileFilteredLogs, `volunteer-hours-${safeName}-${$('profile-export-from').value}-to-${$('profile-export-to').value}.csv`);
        });
        $('btn-filter-dates').addEventListener('click', renderFilteredResults);
        $('btn-print-filtered').addEventListener('click', () => printRecords(filteredLogs,
            `<p>${escapeHtml($('export-date-from').value)} to ${escapeHtml($('export-date-to').value)}</p>`, true));
        $('btn-export-filtered').addEventListener('click', () => downloadCsv(filteredLogs,
            `volunteer-hours-${$('export-date-from').value}-to-${$('export-date-to').value}.csv`));
        $('btn-export-all').addEventListener('click', async () => {
            if (await loadLogs()) downloadCsv(logs, 'volunteer-hours-all.csv');
        });

        // Settings and demo
        $('btn-forget-device').addEventListener('click', forgetDevice);
        $('btn-settings-reset-demo').addEventListener('click', resetDemo);
        $('demo-reset').addEventListener('click', resetDemo);

        // Keep the list fresh, and leave admin after a period of no activity.
        setInterval(() => {
            if (!api) return;
            if (currentScreen === 'main' && !els.volunteerSearch.value && document.visibilityState === 'visible') {
                refreshKioskState(true);
            }
            if (api.isAdmin() && currentScreen === 'admin' && Date.now() - lastAdminActivity > ADMIN_IDLE_MS) {
                leaveAdmin();
            }
        }, AUTO_REFRESH_MS);
    }

    // =====================================================================
    // 9. Start
    // =====================================================================

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
