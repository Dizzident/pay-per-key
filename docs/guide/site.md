# Run a site

```bash
npm run start:site -- --name "My site"
```

Open the address it prints (http://127.0.0.1:9000/). It is empty until a [creator](creator.md) publishes something.

**What it starts.** Your site, and a small network for it: an open Nostr relay, a mirror for the encrypted videos, a wallet page, and an OHTTP relay with its gateways, so that no server sees viewers' addresses together with what they ask for. They use ports 9000 to 9006 (`--port` moves them all).

**To put a site on a network that exists:** `--join http://127.0.0.1:9000`. Then only your site is started, and it reads that network's relays and mirrors. Give it a `--dir` and a `--port` of its own if both run on one machine.

**Your rules** are in `out/my-site/site/policy.json`. Edit the file while the site runs; it is read again every two seconds.

| To | Change |
|---|---|
| carry only some topics | `"topics": {"anyOf": ["music"], "noneOf": ["politics"]}` |
| carry only creators you choose | `"creators": {"mode": "invite-only", "allow": ["<their key>"]}` |
| leave a creator out | `"creators": {"mode": "open", "block": ["<their key>"]}` |
| ask for a commission | `"commission": {"percent": 5}` (a creator may allow less, or none) |
| pay for your viewers | `"sponsor": {"enabled": true, "maxPerView": 40, "dailyBudget": 2000}` |

**You earn** the commission that creators allow, up to your percentage. It goes to the site's own wallet by itself.

**Keep safe:** the folder `out/my-site`. `site/site.json` is who your site is.

**If this were real,** the OHTTP relay would have to be run by somebody else than the servers behind it: one operator who runs both can put addresses and requests together again.
