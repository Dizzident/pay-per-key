# Retainers: seeders a creator pays ahead

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).

A creator buys capacity from seeders ahead: so many segments of a video, paid now, served later to its viewers. Being retained is the endorsement: a seeder is on the creator's list because the creator paid it, and it is paid because it passed the creator's tests and delivered. Built 2026-12-25: `src/tube/retainer.ts`, `src/tube/capacity.ts`, `src/tube/retainer-events.ts`, `src/lib/tickets.ts`; tickets, orders and the agent's checks redesigned on 2026-12-26 after a hostile review. Try it: `npm run tube:demo -- --fresh --retain`.

## It runs itself

The creator sets a policy and a budget. An agent does the rest, for each video, over and over:

1. **Find** the seeders that offer the video.
2. **Test** them at random moments: buy a random segment through the OHTTP relay as a viewer does, check the bytes, time it. Tests come before anything the agent signs, so nothing announces them.
3. **Buy capacity** from the best that meet the policy, with one payment for a number of segments. The seeder signs a receipt.
4. **Endorse:** publish the signed list of retained seeders, receipts included.
5. **Count** what they deliver, by the tickets viewers gave them.
6. **Buy more** when it is used up, up to twice as much each time viewers used it; or **drop** one that fails its tests or shows a false ticket, at once and whatever is left of its capacity.

### What it does not believe

Offers are free to post and names cost nothing, so:

- **Money goes only to an address that passed the tests,** and an order names the seeder it is for. An honest seeder refuses an order meant for another before it looks at the money. A new address is tested anew.
- **A seeder never holds much more than it has earned.** What it was paid for and has not served yet never exceeds the first purchase plus what its deliveries have left the creator (the key's price less the seeder's, for each). So using its own tickets, or leaving, gains it about a first purchase at most.
- **A segment never costs more than its key sells for.**
- **All seeders that have delivered nothing yet share half of the budget** (always enough for one first purchase).
- **Places for untested seeders are given at random,** for a day at most, and freed by a failed test.
- **A payment that came to nothing is asked back** until the mint says it is back or spent. Fees count against the budget.
- **An outage of the OHTTP relay is nobody's failure,** and neither is "no capacity left" if the seeder's tickets show that it is true.
- **Private addresses are not asked,** unless all of the creator's own relays are on one (a test network).
- **One agent at a time** works on a folder: a second one is refused.

### Brand-new videos

Seeders come with demand, so a new video has none. For videos published in the last `newVideoDays`, the agent asks seeders that have proved themselves: those that delivered `minDelivered` segments of this creator's other videos and pass its tests there, then those that trusted creators retain. They are paid the first purchase and fetch the video at once. From then on they are judged by what they do with it. One that is failing on any of the creator's videos is asked for none.

Capacity that no viewer used is not bought again when it runs out, so a quiet video costs one purchase for each seeder at most.

### Live streams

A stream has no seeders of its own when it starts, so they are chosen as for a brand-new video: by their work on the creator's others, or by trusted creators' retainers. A retained seeder follows the stream: it reads the creator's window of new entries, checks each entry's signature, copies the segment from a mirror and serves it for tickets. It keeps the newest 60 segments, and lets the stream go ten minutes after it is over.

- **The first purchase is `liveSegments`** (60), since viewers of a stream all want the same segments at once. It is good for a day at most, and what is left when the stream ends is lost.
- **The count goes on the record as soon as the stream is over.**
- **The page asks a relay for all of the creator's lists and records,** not for the stream's, so the question does not name the stream.
- **Only capacity paid ahead.** Viewers do not pay seeders for a live stream themselves.
- **A crowd that comes suddenly outruns it.** The agent looks about once a minute and at most doubles each time; a key that costs no more than the seeder asks leaves no room to grow. For a stream with many viewers, raise `liveSegments` and the budget first.

### Loyalty bonus

A seeder earns `bonusPct` percent of its price again for every segment it delivers to viewers. It is paid after each `bonusDays` in a row on the list, and lost if the seeder is dropped or goes away. The list says what is promised, and the records what was paid.

- **Price and bonus together never exceed what the video's key sells for.** Above that, a seeder could buy keys itself and profit from its own "deliveries". So a seeder that already charges as much as the key costs gets no bonus.
- **The promise is the creator's word.** Nothing forces it to pay. The record of bonuses paid is its word too.
- **A lost answer costs nothing:** the same payment is sent again, and the seeder takes one only once.

### The policy (`retainers.json` in the creator's folder, read before every round)

| | Default | |
|---|---|---|
| `budgetPerDay` | 200 | most spent in 24 hours, tests included |
| `maxSeeders`, `maxPrice` | 3, 2 | for each video; per segment, and never more than the key's price |
| `firstSegments`, `maxSegments`, `days` | 20, 2000, 7 | the first purchase, the largest, and how long one is good for |
| `liveSegments` | 60 | the first purchase for a live stream |
| `testEverySec` | 3600 | mean time between tests of a seeder (24 times longer while no viewer uses it and it passes: tests use up what was bought for viewers) |
| `minTests`, `minPass`, `maxMs` | 3, 0.9, 8000 | tests before a first retainer; share of the last 20 passed; median time |
| `minDelivered` | 10 | segments delivered to viewers before it gets more than the first purchase |
| `newVideoDays` | 7 | how long a video counts as new (0: only seeders that offer a video are paid) |
| `bonusPct`, `bonusDays` | 10, 30 | the loyalty bonus (0 percent: none) |
| `trust`, `minEndorsements` | none, 0 | other creators whose retainers count here, and how many must retain a seeder first |

Retainers of trusted creators shorten the tests and improve a seeder's place. Creators nobody here chose to trust count for nothing: anyone can make keys and "retain" their own seeders.

## Tickets: what a delivery count is made of

A seeder's own count is worth nothing, and so is a count of downloads: it can download from itself. So with every key a viewer buys, the creator's key server signs one **ticket**, blind: it cannot recognise it later. The viewer asks for it in the name of one retained seeder, picked at random, which the key server does not see. That seeder serves one segment for it and shows it to the creator.

- **A ticket stands for a key sold.** A seeder that wants to look busy must buy keys from the creator, at the full price.
- **It is good at one seeder only,** and once. Another can neither take it, nor use it from the published record, nor show it as its own.
- **Anyone can check one** against the video's ticket key. Blind BLS signatures (Boldyreva 2003) over BLS12-381, from `@noble/curves`. Checking takes about 11 ms.
- **The viewer pays nothing for these segments,** needs no channel or token for them, and shows the mint nothing.
- **Every viewer asks for tickets** if the video has a list, used or not, so asking says nothing. A key server that signs with a key of one viewer's own, to know it again, is found out: the ticket does not fit the published key, and is thrown away. That viewer goes on asking like the others.

The first segment of a viewing comes from a free mirror or is paid for: there is no ticket yet.

## The record

Every `recordEverySec` the creator publishes a signed record: for each seeder, segments delivered, tests made and passed, median time, capacity bought. Each names the one before by its hash. The tickets behind the numbers go to the creator's mirrors as a file, named by its hash in the record. The agent reads each file back before it signs, keeps it for 90 days, and looks once a day whether it is still there. Only seeders the creator has paid are in the records.

**Relays send only the newest records,** so each also says what those before it add up to. A page that finds records 23 to 60, unbroken, shows them as whole and says that the sums before 23 are the creator's word.

**A lost folder:** an agent with no memory of a video reads its own records from the relays first, and goes on from the last. **New keys** (`npm run tube:rotate`) start a new chain, whose first record names the last of the old one. What seeders had been paid under the old keys is not used any more, so it is lost: at most what was left of one purchase for each seeder and video.

**"Immutable" means that changes show,** not that nothing can be deleted. Changing or dropping a record breaks the chain after it, and two records with one number are the creator's own signed proof that it told two stories. A creator could still withhold its newest records. Someone who sees them must keep them, as relays do. Putting the hash in Bitcoin (OpenTimestamps, NIP-03) would fix each record's time too; not built.

**What is verified, and what is the creator's word:**

| | |
|---|---|
| Delivered | A seeder cannot invent it, only buy keys itself. The creator can: it signs the tickets. |
| Capacity bought | The seeder signs for it. The two together could sign for money that never moved. |
| Tests passed, times | The creator's word. |
| Keys sold | Not published: it is the creator's income. |

So a record is good evidence for the creator itself, and for others as far as they trust that creator. That is why reputation goes through `trust`, and there is no global score.

## Limits

- **A ticket shows that a paying viewer chose a seeder, not that the bytes came.** One that takes tickets and sends nothing is dropped by each viewer after two, and by the creator's tests. It can still show the creator the tickets it took.
- **A seeder copies a video it was paid ahead for from free sources only.** It never buys it from other seeders: whoever sent the order could be the one selling.
- **What was paid ahead is lost** if a seeder disappears: what is left of one purchase, which starts small and grows only with what its deliveries earned the creator.
- **Offers under many names are one person's word many times.** One operator can hold all of a video's places. Trust, or a video's own mirrors, are the protection; there is no other.
- **An order can be placed by anyone,** also under a creator's public ticket key. It then only adds to what the creator paid for, and shows its buyer which tickets were used.
- **Whoever runs the OHTTP relay the tests go through** could fail the tests of some seeders on purpose. Choose one that runs no seeders.
- **The address check looks a name up once;** a name that then changes to a private address gets through. Keep services that trust this machine closed to it.
- **A creator's first video** has no proven seeders to ask, unless it trusts other creators.
- **A seeder and a creator that work together** see when a ticket was issued and when one was used, and could guess from the times which belong together when few people watch. The same is true of buying a key and a segment.
- **Which seeders a creator pays, and how much, is public.** Its policy and total sales are not.
- **Checking a ticket costs a seeder 11 ms,** so false ones can load it. They count against its capacity per second. Malformed and used ones are refused at no cost.
- Storage hosts have no such list; they are paid for each period after passing checks ([BACKUPS.md](BACKUPS.md)).

## Tests

`test/retainer.test.ts` (tickets; changed, missing, doubled and foreign records; and the whole cycle against a test mint, with a fake seeder that is tested and never retained, tickets used twice, made up or for another video, and one seeder that goes away and is dropped). `test/retainer-live.test.ts` does it for a live stream. `test/reviewret-*.test.ts` came out of the hostile review: one test for each of its 40 findings, each of which failed before. `test/retainer-rules.test.ts` covers the rules added since. `scripts/retain-smoke.ts` does it in a browser.
