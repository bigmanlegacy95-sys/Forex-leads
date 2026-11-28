# Forex Leads Direct | Bigman Capital

Live storefront. `index.html` is the site (host it on GitHub Pages). `worker/` is the backend that creates orders, verifies USDT payments on-chain, emails the download link and serves your lead files. GitHub Pages cannot do those jobs, so the backend runs free on Cloudflare.

## Go live checklist

**1. Prepare your files.** One CSV per pack, named exactly `starter.csv`, `growth.csv`, `popular.csv`, `enterprise.csv`.

**2. Create free accounts:** Cloudflare, and Resend (resend.com). In Resend, verify your sending domain and create an API key.

**3. Deploy the backend** (needs Node.js):
```
cd worker
npm install -g wrangler
wrangler login
wrangler kv namespace create ORDERS        # paste the printed id into wrangler.toml
wrangler r2 bucket create forex-leads-files
wrangler r2 object put forex-leads-files/starter.csv --file ./starter.csv --remote
# repeat for growth.csv, popular.csv, enterprise.csv
wrangler secret put RESEND_API_KEY
```
In `wrangler.toml` set `FROM_EMAIL` (an address on your verified domain), `ALLOWED_ORIGIN` (your site origin, for example `https://username.github.io` or your custom domain, no trailing slash or path). Run `wrangler deploy`, copy the Worker URL it prints, put it in `PUBLIC_URL` in `wrangler.toml`, and run `wrangler deploy` once more.

**4. Connect the site.** In `index.html`, set `CONFIG.apiBase` to the Worker URL and `CONFIG.support` to your support email. Upload the site files to GitHub and turn on Settings, Pages, branch `main`, folder `/ (root)`.

**5. Test with real money before announcing.** In `worker/src/index.js` change the `starter` price to 1, deploy, buy it from a different wallet, confirm the email and download arrive, then change the price back to 100 and deploy again.

## How payments are matched
Each order gets a unique amount (for example 100.37 USDT) and a 30-minute window. The Worker reads USDT transfers to your address through public RPC nodes every minute and when the buyer’s page checks. An exact amount on the right network, with enough confirmations (BEP20: 3, ERC20: 6), marks the order paid and sends the link. Links last 7 days and 5 downloads.

Things you will handle by hand:
- Underpayments (buyer forgot exchange fees), overpayments by 0.01 or more, wrong network, or late payments after the window.
- Each order stores the buyer’s email. Have a privacy policy that says so.
- If the free public RPC rate-limits you, set `BSC_RPC` and `ETH_RPC` to a free Alchemy or QuickNode URL in `wrangler.toml`. Etherscan’s free plan does not cover BNB Smart Chain, so this build avoids it.

## Before you take real customers
- Confirm you can show a lawful source and consent for every record you sell, and that your buyers’ intended use (email and phone marketing) is allowed in the countries involved (GDPR, CAN-SPAM, TCPA).
- Publish terms, a privacy policy and a refund policy, and set a support email.
- Verify the wallet address in `wrangler.toml` character by character in your Binance app. It was typed from a screenshot.
