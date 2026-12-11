// Talks to the backend (backend/Code.js).
//   Production: HTTPS POST to the Google Apps Script web app.
//   Demo:       calls the same backend code inside this page (no network at all).
// Every method resolves to { success: true, ... } or
// { success: false, code, error } and never throws, so callers handle one shape.
(function () {
    'use strict';

    const REQUEST_TIMEOUT_MS = 15000;

    function failure(code, error) {
        return { success: false, code: code, error: error };
    }

    function httpTransport(url) {
        return async function send(payload) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
            try {
                // A plain string body is sent as text/plain, which Apps Script accepts
                // without a CORS preflight request.
                const response = await fetch(url, {
                    method: 'POST',
                    body: JSON.stringify(payload),
                    signal: controller.signal
                });
                if (!response.ok) return failure('NETWORK', `The server returned an error (${response.status}).`);
                const data = await response.json();
                return data && typeof data === 'object' ? data : failure('NETWORK', 'Unexpected server response.');
            } catch (err) {
                return failure('NETWORK', err && err.name === 'AbortError'
                    ? 'The server took too long to answer. Please try again.'
                    : 'Could not reach the server. Check the internet connection and try again.');
            } finally {
                clearTimeout(timer);
            }
        };
    }

    function inBrowserTransport() {
        return async function send(payload) {
            await new Promise(resolve => setTimeout(resolve, 150)); // behave like a real async call
            try {
                const output = window.doPost({ postData: { contents: JSON.stringify(payload) } });
                return JSON.parse(output.getContent());
            } catch (err) {
                return failure('SERVER', 'The demo backend failed to load. Try "Reset demo".');
            }
        };
    }

    /**
     * @param {object} opts
     * @param {boolean} opts.demo            use the in-browser backend
     * @param {string}  opts.url             Apps Script web app URL (production)
     * @param {() => string} opts.kioskKey   returns the device's kiosk key
     */
    function createClient(opts) {
        const send = opts.demo ? inBrowserTransport() : httpTransport(opts.url);
        let adminKey = '';

        const call = (action, key, body) => send(Object.assign({ action: action, key: key }, body || {}));
        const kiosk = (action, body) => call(action, opts.kioskKey(), body);
        const admin = (action, body) => call(action, adminKey, body);

        // Reads are safe to repeat, so they get one automatic retry on network errors.
        // Writes are never retried automatically; the person retries, and the server's
        // duplicate checks make a repeated clock-in or shift harmless.
        async function read(fn) {
            const first = await fn();
            return first.success || first.code !== 'NETWORK' ? first : fn();
        }

        return {
            verifyKioskKey: key => call('ping', key),
            getKioskState: () => read(() => kiosk('getKioskState')),
            clockIn: name => kiosk('clockIn', { name: name }),
            clockOut: name => kiosk('clockOut', { name: name }),

            async signInAdmin(key) {
                const result = await call('verifyAdmin', key);
                if (result.success) adminKey = key;
                return result;
            },
            signOutAdmin() { adminKey = ''; },
            isAdmin: () => adminKey !== '',
            getLogs: () => read(() => admin('getLogs')),
            addVolunteer: name => admin('addVolunteer', { name: name }),
            removeVolunteer: name => admin('removeVolunteer', { name: name }),
            addRecord: record => admin('addRecord', record),
            updateRecord: change => admin('updateRecord', change),
            deleteRecord: record => admin('deleteRecord', record)
        };
    }

    window.KioskApi = { createClient: createClient };
})();
