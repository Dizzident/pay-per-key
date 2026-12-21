# The viewer's wallet, outside the site (Phase 10, V5)

Before this, a viewer's money lived in each video site's `localStorage`.
- Clearing site data lost it.
- Any script on the site, or a cross-site scripting bug, could take all of it.

Now the money lives in a **wallet on its own origin** (`src/web/vault/`;
`http://127.0.0.1:8099` in the demo). A site holds only the small amounts the
viewer hands it. Viewers opt in on *Network & wallet → Use my wallet instead*.

## How it works

- **Asking.** The site opens the wallet as a popup and sends a request (`postMessage` to the wallet's exact origin): "50 sat for watching videos". The wallet shows the requesting origin as the browser reports it, so a site cannot pretend to be another. The viewer can:
  - allow it once;
  - allow it and let this site take up to an amount a day without asking (the window then closes by itself);
  - deny it.
- **What the site gets** is a token for the amount, sent only to the origin that asked. The site's page now has a *pocket*: what it holds is at most what it was given.
- **Returning.** *Return* hands everything the site holds back to the wallet, with no question asked.
- **Backup.** Every secret comes from 12 BIP-39 words (`@scure/bip39`; NUT-13 deterministic secrets). On a new device, *Restore from words* asks the mint to re-sign everything ever issued to those words (NUT-09) and keeps what is unspent (NUT-07). The code is `src/lib/seed-wallet.ts`.

## Checked

`test/vault.test.ts` runs against the real mint:
- a wallet rebuilt from its words gets back its balance, plus money it handed over that nobody redeemed;
- it does not get back money someone else redeemed;
- a mistyped word fails the checksum.

`scripts/vault-smoke.ts` runs in the browser:
- the site cannot see the wallet's storage;
- the wallet names the site and the amount;
- the second request, within the daily allowance, goes through without a question;
- a video is watched with the allowance;
- the site's change goes back;
- a fresh browser rebuilds the wallet (182 sat) from the 12 words.

## Limits

- **A popup per request.** Browsers partition a third-party iframe's storage by top-level site, so an embedded wallet would see a different, empty store on every site. A top-level popup does not have this problem. A browser extension or a native wallet (NIP-60/61, or a wallet app with a `cashu:` handler) would avoid the popup; the message protocol would stay the same.
- **The pocket is still in the site's storage,** and channel keys too. The exposure is what the viewer gave that site, not their whole balance.
- **Same machine, same browser profile.** Malware or a malicious extension can read the wallet origin's storage as well. The words are the backup, and anyone who has them can spend the money.
- **Every grant and return costs a mint swap,** so 1 sat of fees each in the demo (49 of 50 arrived).
