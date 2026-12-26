# Retainers: seeders a creator pays ahead

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).

A creator buys capacity from seeders ahead: so many segments of a video, paid now, served later to its viewers. Being retained is the endorsement: a seeder is on the creator's list because the creator paid it, and it is paid because it passed the creator's tests and delivered. Built 2026-12-25: `src/tube/retainer.ts`, `src/tube/capacity.ts`, `src/tube/retainer-events.ts`, `src/lib/tickets.ts`. Try it: `npm run tube:demo -- --fresh --retain`.

## It runs itself

The creator sets a policy and a budget. An agent does the rest, for each video, over and over:

1. **Find** the seeders that offer the video.
2. **Test** them at random moments: buy a random segment through the OHTTP relay as a viewer does, check the bytes, time it.
3. **Buy capacity** from the best that meet the policy, with one payment for a number of segments. The seeder signs a receipt.
4. **Endorse:** publish the signed list of retained seeders, receipts included.
5. **Count** what they deliver, by the tickets viewers gave them.
6. **Buy more** when it is used up, twice as much each time viewers used it; or **drop** one that fails its tests, at once and whatever is left of its capacity.

### Brand-new videos

Seeders come with demand, so a new video has none. For videos published in the last `newVideoDays`, the agent asks seeders that have proved themselves: those that delivered `minDelivered` segments of this creator's other videos and pass its tests there, then those that trusted creators retain. They are paid the first purchase and fetch the video at once. From then on they are judged by what they do with it. One that is failing on any of the creator's videos is asked for none.

Capacity that no viewer used is not bought again when it runs out, so a quiet video costs one purchase for each seeder at most.

### Live streams

A stream has no seeders of its own when it starts, so they are chosen as for a brand-new video: by their work on the creator's others, or by trusted creators' retainers. A retained seeder follows the stream: it reads the creator's window of new entries, checks each entry's signature, copies the segment from a mirror and serves it for tickets. It keeps the newest 60 segments, and lets the stream go ten minutes after it is over.

- **The first purchase is `liveSegments`** (60), since viewers of a stream all want the same segments at once. It is good for a day at most, and what is left when the stream ends is lost.
- **The count goes on the record as soon as the stream is over.**
- **The page asks a relay for all of the creator's lists and records,** not for the stream's, so the question does not name the stream.
- **Only capacity paid ahead.** Viewers do not pay seeders for a live stream themselves.
- **A crowd that comes suddenly outruns it.** The agent looks once a minute and at most doubles each time. For a stream with many viewers, raise `liveSegments` and the budget first.

### Loyalty bonus

A seeder earns `bonusPct` percent of its price again for every segment it delivers to viewers. It is paid after each `bonusDays` in a row on the list, and lost if the seeder is dropped or goes away. The list says what is promised, and the records what was paid.

- **Price and bonus together never exceed what the video's key sells for.** Above that, a seeder could buy keys itself and profit from its own "deliveries". So a seeder that already charges as much as the key costs gets no bonus.
- **The promise is the creator's word.** Nothing forces it to pay. The record of bonuses paid is its word too.
- **A lost answer costs nothing:** the same payment is sent again, and the seeder takes one only once.

### The policy (`retainers.json` in the creator's folder, read before every round)

| | Default | |
|---|---|---|
| `budgetPerDay` | 200 | most spent in 24 hours, tests included |
| `maxSeeders`, `maxPrice` | 3, 2 | for each video; per segment |
| `firstSegments`, `maxSegments`, `days` | 20, 2000, 7 | the first purchase, the largest, and how long one is good for |
| `liveSegments` | 60 | the first purchase for a live stream |
| `testEverySec` | 3600 | mean time between tests of a seeder |
| `minTests`, `minPass`, `maxMs` | 3, 0.9, 8000 | tests before a first retainer; share of the last 20 passed; median time |
| `minDelivered` | 10 | segments delivered to viewers before it gets more than the first purchase |
| `newVideoDays` | 7 | how long a video counts as new (0: only seeders that offer a video are paid) |
| `bonusPct`, `bonusDays` | 10, 30 | the loyalty bonus (0 percent: none) |
| `trust`, `minEndorsements` | none, 0 | other creators whose retainers count here, and how many must retain a seeder first |

Retainers of trusted creators shorten the tests and improve a seeder's place. Creators nobody here chose to trust count for nothing: anyone can make keys and "retain" their own seeders.

## Tickets: what a delivery count is made of

A seeder's own count is worth nothing, and so is a count of downloads: it can download from itself. So with every key a viewer buys, the creator's key server signs one **ticket**, blind: it cannot recognise it later. The viewer hands it to a retained seeder, which serves one segment for it and shows it to the creator.

- **A ticket stands for a key sold.** A seeder that wants to look busy must buy keys from the creator, at the full price.
- **Each counts once,** whoever shows it.
- **Anyone can check one** against the video's ticket key. Blind BLS signatures (Boldyreva 2003) over BLS12-381, from `@noble/curves`. Checking takes about 11 ms.
- **The viewer pays nothing for these segments,** needs no channel or token for them, and shows the mint nothing.
- **Every viewer asks for tickets** if the video has a list, used or not, so asking says nothing. A key server that signs with a key of one viewer's own, to know it again, is found out: the ticket does not fit the published key, and is thrown away.

The first segment of a viewing comes from a free mirror or is paid for: there is no ticket yet.

## The record

Every `recordEverySec` the creator publishes a signed record: for each seeder, segments delivered, tests made and passed, median time, capacity bought. Each names the one before by its hash. The tickets behind the numbers go to the creator's mirrors as a file, named by its hash in the record.

**"Immutable" means that changes show,** not that nothing can be deleted. Changing or dropping a record breaks the chain after it, and two records with one number are the creator's own signed proof that it told two stories. A creator could still withhold its newest records. Someone who sees them must keep them, as relays do. Putting the hash in Bitcoin (OpenTimestamps, NIP-03) would fix each record's time too; not built.

**What is verified, and what is the creator's word:**

| | |
|---|---|
| Delivered | A seeder cannot invent it. The creator can: it signs the tickets. |
| Capacity bought | The seeder signs for it. The two together could sign for money that never moved. |
| Tests passed, times | The creator's word. |
| Keys sold | Not published: it is the creator's income. |

So a record is good evidence for the creator itself, and for others as far as they trust that creator. That is why reputation goes through `trust`, and there is no global score.

## Limits

- **A ticket shows that a paying viewer chose a seeder, not that the bytes came.** One that takes tickets and sends nothing is dropped by each viewer after one or two, and by the creator's tests.
- **A seeder copies a video it was paid ahead for from free sources only.** It never buys it from other seeders: whoever sent the order could be the one selling.
- **What was paid ahead is lost** if a seeder disappears: at most one purchase, which starts small and grows only with use.
- **A creator's first video** has no proven seeders to ask, unless it trusts other creators.
- **A seeder and a creator that work together** see when a ticket was issued and when one was used, and could guess from the times which belong together when few people watch. The same is true of buying a key and a segment.
- **Which seeders a creator pays, and how much, is public.** Its policy and total sales are not.
- **Checking a ticket costs a seeder 11 ms,** so false ones can load it. They count against its capacity per second.
- Storage hosts have no such list; they are paid for each period after passing checks ([BACKUPS.md](BACKUPS.md)).

## Tests

`test/retainer.test.ts` (tickets; changed, missing, doubled and foreign records; and the whole cycle against a test mint, with a fake seeder that is tested and never retained, tickets used twice, made up or for another video, and one seeder that goes away and is dropped). `test/retainer-live.test.ts` does it for a live stream. `scripts/retain-smoke.ts` does it in a browser.
