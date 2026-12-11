# Security and reliability review

This review covers the kiosk's code as it ran in production before this version, and what
this repository changes. **Deployment status:** the hardened backend and front-end were deployed to the real system
after this review. Live checks confirmed that requests without a valid key get no data, and that
the kiosk key cannot read shift history.

## Findings

| # | Issue in the original version | Risk | Status |
|---|---|---|---|
| 1 | The Apps Script web app accepted requests from anyone. GET returned every volunteer name and every shift. POST could add, edit and delete shifts and volunteers. No key or login was checked. | Critical | Fixed in code: every request needs a key checked by the server, with two roles (kiosk and admin). GET returns no data. Deployed and verified on the live system. |
| 2 | The web app URL was written into the public front-end code and is in the Git history. | High | The URL can't be removed from history. With #1 deployed, the URL alone grants nothing. |
| 3 | Unlock and admin passwords were checked in the browser. The defaults and a "master" password were in public code, only lightly scrambled. | High | Removed. Kiosk and admin keys are now verified by the server and stored in Script Properties, not in code. |
| 4 | A Settings screen could display the current passwords. Passwords were saved per device in `localStorage`. | Medium | Removed. Keys are changed in Script Properties. The admin key is held in memory only, never saved. |
| 5 | HTML escaping did not escape quotes, and some fields (times, hours) were not escaped at all. Combined with #1, anyone could store a name that ran script in the kiosk (stored XSS). | High | Fixed: complete escaping everywhere, plus server-side name validation. A Content-Security-Policy blocks inline scripts. |
| 6 | Names were written to Google Sheets and CSV files unchecked, so a name like `=HYPERLINK(...)` would run as a formula. | Medium | Fixed: names must start with a letter and use a limited character set. CSV cells starting with `= + - @` are neutralized. |
| 7 | CSV export did not escape quotes inside cells. | Low | Fixed. |
| 8 | The server did not stop a second clock-in, for example from a double tap or two kiosks. | Medium | Fixed: one open shift per person, enforced by the server. |
| 9 | Writes were read-check-write with no lock, so two devices could interleave. | Medium | Fixed: all writes run under `LockService`. If the lock is busy, the request is refused, not half-applied. |
| 10 | Overlap rules: back-to-back shifts were rejected, open shifts were treated as a single minute, and the browser duplicated the server's check. | Low | Fixed: one rule on the server. Back-to-back shifts are allowed, and an open shift blocks the rest of its day. |
| 11 | Hours for a shift left open overnight were computed from clock times only. | Low | Fixed: uses the full date and time. |
| 12 | Network errors had no timeout. A failed load looked like "No volunteers added yet", and some failures showed generic or no messages. | Medium | Fixed: 15-second timeout, one automatic retry for reads only, a "Try Again" error screen, and no false "clocked in" confirmations. |
| 13 | Server errors returned the raw exception message. | Low | Fixed: a generic message is returned and the detail is logged server-side. |
| 14 | Removing a clocked-in volunteer left an open shift behind. | Low | Fixed: they must be clocked out first. Past hours are kept. |
| 15 | A GitHub token was stored in plain text in local Git settings, and was also shared in a chat. | High | Removed from local settings. **The owner must revoke it on GitHub.** |
| 16 | Commit metadata in the original repository includes laptop hostnames and network names. | Low | This repository uses a GitHub no-reply identity. |

## Design of the fix

- **Server-side access control.** `backend/Code.js` maps each action to a required role. Kiosk
  devices can read names and who is clocked in, and clock people in or out. Only the admin
  key can read shift history, export, or change data.
- **Fail closed.** If either key is missing or shorter than 16 characters, every request is
  rejected.
- **Validation at the trust boundary.** Names, dates and times are validated on the server.
  The browser's checks are only for convenience.
- **One source of truth for rules.** The demo runs the same `backend/Code.js` in the browser
  against a fake spreadsheet. The automated tests therefore exercise the real rules, not a copy.

## Remaining limitations (not fixed)

- **Shared keys, not personal accounts.** Anyone using a set-up kiosk can clock any listed
  volunteer in or out. Admin changes are not recorded per person.
- **No login-attempt limit.** Protection depends on key length. Use long passphrases
  (four or more random words).
- **The kiosk key is stored on each device.** Someone with physical access and browser developer
  tools could read it. iPad Guided Access reduces this risk.
- **Data lives in a Google Sheet** owned by one Google account. Its sharing settings and
  that account's security matter as much as this code.
- **Scale is untested.** Each request reads the whole sheet. Apps Script also has
  quotas on concurrent executions and daily run time. The design targets 50+ volunteers but
  has not been load-tested.
- **No offline queue.** If the internet is down, clock-ins fail (with a clear message) and must
  be retried.
