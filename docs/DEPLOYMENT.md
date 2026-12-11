# Deploying to production (Google Sheets + Apps Script)

The public demo needs no setup. This guide is for running the kiosk against a real Google
Sheet.

> **Downtime warning.** As soon as the new backend is deployed, the old kiosk front-end stops
> working, because it doesn't send keys. Do steps 3–7 together, outside volunteer hours.
> This takes about 15–20 minutes.

## 1. Back up and check sharing
1. Open the Google Sheet. Choose **File → Make a copy** as a backup.
2. Click **Share** and confirm general access is **Restricted**, not "Anyone with the link."

## 2. Choose two keys
Make two different passphrases of **at least 16 characters**, for example four random words.
- `KIOSK_KEY` is typed once on each kiosk device.
- `ADMIN_KEY` is typed by staff each time they open Admin.

Don't put either key in code, email or chat.

## 3. Store the keys in Apps Script
In the Sheet, open **Extensions → Apps Script → Project Settings** (gear icon).
Under **Script Properties**, click **Add script property** and add `KIOSK_KEY` and `ADMIN_KEY`.
Click **Save script properties**.

## 4. Replace the backend code
Open **Editor**, then open `Code.gs`. Select all, paste the contents of `backend/Code.js` and save.
The sheet tabs must still be named `Volunteers` and `Logs`, with the same columns as before.

## 5. Deploy a new version
Choose **Deploy → Manage deployments**. Click the pencil icon on the existing deployment, set
**Version** to **New version**, and click **Deploy**. Keep "Execute as: Me" and
"Who has access: Anyone". The keys are what restrict access now. The web app URL stays
the same.

## 6. Publish the production front-end
In the production site's repository:
- Copy `index.html`, `css/`, `js/app.js`, `js/api.js` and `backend/`. Skip `js/demo/` and `tests/`.
- Set `js/config.js` to:
  ```js
  window.KIOSK_CONFIG = { demoMode: false, scriptUrl: '<your web app URL, ending in /exec>' };
  ```
  The URL is not a secret. Access is enforced by the keys.
- In `index.html`, change `connect-src 'none'` to
  `connect-src https://script.google.com https://script.googleusercontent.com`.
- Commit and push. GitHub Pages updates in about a minute.

## 7. Set up each kiosk device
Open the kiosk page. It shows **Set Up This Kiosk**. Type the `KIOSK_KEY` and tap
**Save and Start**. Then lock the iPad to the page with Guided Access
(Settings → Accessibility → Guided Access).

## 8. Check it works
- Clock a volunteer in and out.
- Open Admin with the `ADMIN_KEY`.
- Visit the web app URL directly in a browser. It should say it only accepts POST requests and show no data.

## Changing a key later
Edit the value in Script Properties. The change takes effect immediately, with no redeploy.
Devices using the old kiosk key return to the setup screen.

## Rolling back
Choose **Deploy → Manage deployments**, click the pencil icon, select the previous version and
click **Deploy**. Then revert the front-end commit. The old version has the public-access
problems described in [SECURITY.md](SECURITY.md).
