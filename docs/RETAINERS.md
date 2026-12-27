# Retainers: seeders a creator pays ahead

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).

A creator buys capacity from seeders ahead: so many segments of a video, paid now, served later to its viewers. Being retained is the endorsement: a seeder is on the creator's list because the creator paid it, and it is paid because it passed the creator's tests and delivered. Built 2026-12-25: `src/tube/retainer.ts`, `src/tube/capacity.ts`, `src/tube/retainer-events.ts`, `src/lib/tickets.ts`; tickets, orders and the agent's checks redesigned on 2026-12-26 after hostile reviews. Try it: `npm run tube:demo -- --fresh --retain`.

## It runs itself

The creator sets a policy and a budget. An agent does the rest, for each video, over and over:

1. **Find** the seeders that offer the video.
2. **Test** them at random moments, through the OHTTP relay. A test of a retained seeder is a short viewing: two to five segments in a row (now and then more) at playing pace, for tickets like a viewer's: half of them from the second segment, for which a viewer who starts at the beginning has its first ticket, the others from a random place. A test of a stream asks for its newest segments as they appear, as the page does, and waits as long as a segment lasts (4 seconds at least). "Busy" is asked again after two seconds, and fails the test after three in a row, as a viewer's page does. Tests have a clock of their own, so nothing the agent signs announces one, or shows that none is coming.
3. **Buy capacity** from the best that meet the policy, with one payment for a number of segments. The seeder signs a receipt.
4. **Endorse:** publish the signed list of retained seeders, receipts included.
5. **Count** what they deliver, by the tickets viewers gave them.
6. **Buy more** when it is used up, up to twice as much each time viewers used it, less what is still left; or **drop** one that fails its tests or shows a false ticket, at once and whatever is left of its capacity.

### What it does not believe

Offers are free to post and names cost nothing, so:

- **Money goes only to an address that passed the tests,** and an order names the seeder it is for. An honest seeder refuses an order meant for another before it looks at the money. A new address is tested anew: `minTests` tests in a row must pass there, which come quickly (not if it moved less than six hours before), before it is on the list again with what it was paid for. Tests it failed before stay on its account, or whoever fails would only need a new address each time.
- **A seeder never holds much more than it has earned.** What it was paid for and has not served yet never exceeds the first purchase plus what its deliveries have left the creator (the key's price less what was paid for each, at the price of that time). So using its own tickets gains it about a first purchase at most. One that leaves after real deliveries can take what those earned the creator, and no more.
- **A segment never costs more than its key sells for.**
- **All seeders that have delivered nothing yet share half of the budget** (always enough for one first purchase). So do those that have not passed a test for tickets since they were first paid, or dropped: the tickets they show may be ones they took and gave nothing for.
- **Places for untested seeders are given at random,** for a day at most, and freed by a failed test.
- **A payment that came to nothing is asked back** until the mint says it is back or spent, also when its video has left the folder. Fees count against the budget.
- **A seeder that has no room leaves its place to the next best,** and is asked again later.
- **A slow seeder holds up a round once,** not once for each video. Names that nobody answers for are left alone for ten minutes.
- **An outage of the way there is nobody's failure:** the agent checks the OHTTP relay with a request to the creator's own key server, or without a relay whether it reaches anybody at all. Neither is "no capacity left" if the seeder's tickets show that it is true; until they are read, that seeder is off the list and holds no place, and every three hours without them count as a failed test.
- **A seeder that took an order's money and gave no receipt** is off the list, and the same order is sent again for a week, ever more rarely. One that only refuses an order is asked again later, and tested meanwhile as long as it is listed.
- **A receipt must be exactly a receipt:** known fields, 2 KB at most, since the list carries it to every viewer.
- **One that goes away** (its list of tickets cannot be read, while this machine reaches somebody else; its offers do not matter) is off the list at once. It is back, with all it was paid for, as soon as that list can be read and it names its price for a segment of the video, a question that costs nothing. Until then it is not tested: that would use up what was paid for and say nothing, since it may be going through its files. After a day it is dropped; the day does not begin while the OHTTP relay that the question goes through is away itself.
- **While its list can be read, every failed test counts,** also when it has let its offer run out.
- **Tests go with use,** since they are paid out of what was bought for viewers. A seeder that passes them is tested once for every 20 segments that viewers use, on average; but no more often than usual, once in four days if hardly anybody uses it, and four times as often if it failed one of the last. The time is drawn by lot, and anew with every 20 segments. So a test is as likely at one moment as at any other, and nothing that a seeder knows tells it when one comes: not when its tickets were read, and not when it was used last.
- **It is paid no more than the first purchase at a time** (or what viewers use in five minutes, if that is more) until it has passed a test for tickets since the last one. So a purchase that will be used within a day is tested once at least, at a random moment of its use. A test that falls due when all is used waits for the next purchase.
- **One that is dropped again** before it was on the list for a week is left alone twice as long each time, a month at most. What it delivered in between does not help: it may have taken the tickets and given nothing. One that was only away waits no longer than the last time, if it delivered more than what it was still paid for.
- **Private addresses are not asked,** unless all of the creator's own relays are on one (a test network).
- **One agent at a time** works on a folder: a second one is refused.

### Left alone

It should run for months with nobody looking:

- An order is as large as the budget and the wallet allow that day. A bonus larger than that is paid in parts. Bonuses that are due are paid before anything is bought, from at most a third of a day's budget, and sent again for a week if the seeder is away.
- **Every service started while its mint is away waits for it,** and starts when it answers.
- An outage of the mint, the relays or the seeder is waited for, not held against anyone. Seeders ask a relay again when the line to it breaks.
- Streams that ended while the agent was off are settled when it runs again, for a month.
- **Its log says, once a day, when it can do nothing:** the wallet is empty, no mirror takes its files of tickets, or its tests do not get through. Nothing fills its wallet by itself.
- Services read the mint's keysets again when a token names a new one, so a mint that changes its keys stops nobody.

### Brand-new videos

Seeders come with demand, so a new video has none. For videos published in the last `newVideoDays`, the agent asks seeders that have proved themselves: those that delivered `minDelivered` segments of this creator's other videos and pass its tests there, then those that trusted creators retain. They are paid the first purchase and fetch the video at once. From then on they are judged by what they do with it. One that is failing on any of the creator's videos is asked for none, and one that failed a new video is asked for no other until it has served more viewers elsewhere.

Capacity that no viewer used is not bought again when it runs out, so a quiet video costs one purchase for each seeder at most. Its place is free for others two weeks later, and each further one waits twice as long. After 90 days it is tried once more itself, since a video may find its viewers late. One that delivered `minDelivered` segments before is tried again after a week, then two, and so on. For a stream, whose capacity lasts a day, all this is a matter of days.

### Live streams

A stream has no seeders of its own when it starts, so they are chosen as for a brand-new video: by their work on the creator's others, or by trusted creators' retainers. A retained seeder follows the stream: it reads the creator's window of new entries, checks each entry's signature, copies the segment from a mirror and serves it for tickets. It keeps the newest 60 segments, and lets the stream go ten minutes after it is over. When the creator's line is down it keeps asking, less and less often, for as long as it owes segments.

- **The first purchase is `liveSegments`** (60), since viewers of a stream all want the same segments at once. It is good for a day at most, and what is left when the stream ends is lost.
- **The count goes on the record as soon as the stream is over,** and the bonus is paid then.
- **The page asks a relay for the lists of all of the creator's live streams,** not for this one's, so the question does not name the stream. (It does say that a stream of this creator is watched.)
- **The list carries the seeders' OHTTP keys,** from their own offers, since a stream's page reads no offers. For the seeders on it they count before what anyone else signs.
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
| `testEverySec`, `testSegments` | 14400, 5 | mean time between tests of a seeder (after a passed one up to 24 times longer, by how much viewers use it: tests use up what was bought for viewers; for a stream at most half an hour, 4 times longer); most segments in one test |
| `minTests`, `minPass`, `maxMs` | 3, 0.9, 8000 | tests before a first retainer; share of the last 20 passed; median time |
| `minDelivered` | 10 | segments delivered to viewers before it gets more than the first purchase |
| `newVideoDays` | 7 | how long a video counts as new (0: only seeders that offer a video are paid) |
| `bonusPct`, `bonusDays` | 10, 30 | the loyalty bonus (0 percent: none) |
| `trust`, `minEndorsements` | none, 0 | other creators whose retainers count here, and how many must retain a seeder first |

Retainers of trusted creators shorten the tests and improve a seeder's place. Creators nobody here chose to trust count for nothing: anyone can make keys and "retain" their own seeders.

## Tickets: what a delivery count is made of

A seeder's own count is worth nothing, and so is a count of downloads: it can download from itself. So with every key a viewer buys, the creator's key server signs one **ticket**, blind: it cannot recognise it later. The viewer asks for it in the name of one retained seeder, picked at random, which the key server does not see. That seeder serves one segment for it and shows it to the creator.

- **A ticket stands for a key sold.** A seeder that wants to look busy must buy keys from the creator, at the full price.
- **It is good at one seeder only, against one creator's capacity,** and once. Another can neither take it, nor use it from the published record, nor show it as its own. Someone else who buys capacity under the creator's public ticket key gets nothing from it: they see none of its tickets, and cannot hide or use up any.
- **Anyone can check one** against the video's ticket key. Blind BLS signatures (Boldyreva 2003) over BLS12-381, from `@noble/curves`. Checking takes about 11 ms.
- **The viewer pays nothing for these segments,** needs no channel or token for them, and shows the mint nothing.
- **Every viewer asks for tickets** if the video has a list, used or not, so asking says nothing. A key server that signs with a key of one viewer's own, to know it again, is found out: the ticket does not fit the published key, and is thrown away. That viewer goes on asking like the others.

The first segment of a viewing comes from a free mirror or is paid for: there is no ticket yet.

## The record

Every `recordEverySec` the creator publishes a signed record: for each seeder, segments delivered, tests made and passed, median time, capacity bought. Each names the one before by its hash. The tickets behind the numbers go to the creator's mirrors as a file, named by its hash in the record. The agent reads each file back before it signs, keeps it for 90 days, and looks once a day whether it is still there. Only seeders the creator has paid are in the records.

**Relays send only the newest records,** so each also says what those before it add up to. A page that finds records 23 to 60, unbroken, shows them as whole and says that the sums before 23 are the creator's word.

**A lost folder, or an old copy put back:** at every start the agent reads its own records from the relays. If they know of more than it does, it goes on from the last, and does not count the tickets behind them again. A relay that refuses a record is asked again until one takes it (with proof of work, if it asks for that); only then is the next one made. **New keys** (`npm run tube:rotate`) start a new chain, whose first record names the last of the old one. What seeders had been paid under the old keys is not used any more, so it is lost: at most what was left of one purchase for each seeder and video.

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

- **A ticket shows that a paying viewer chose a seeder, not that the bytes came.** One that takes tickets and sends nothing can still show the creator the tickets it took; it is dropped by each viewer after two (after three, if it says "busy" or "not here"), and by the creator's tests.
- **The first tests, before a seeder is retained, are single purchases with a token.** Few viewers pay seeders that way, so a seeder can guess what they are. Those that count are the later ones.
- **A seeder that few viewers use is tested rarely.** If it stops serving, it is found after hours where viewers are many, and after days where there are few: a handful of them, by then, got nothing. Each leaves it after two or three failures and goes elsewhere. One that also hides the tickets it takes looks unused. It is paid no more, but may stay on the list for a week or two.
- **A seeder copies a video it was paid ahead for from free sources only.** It never buys it from other seeders: whoever sent the order could be the one selling.
- **What was paid ahead is lost** if a seeder disappears: what is left of one purchase, which starts small and grows only with what its deliveries earned the creator.
- **Offers under many names are one person's word many times.** One operator can hold all of a video's places. Trust, or a video's own mirrors, are the protection; there is no other.
- **An order can be placed by anyone,** for its own viewers. For the same video it adds sources the seeder may try, each for a short time.
- **The creator sees at once how many tickets were used at each seeder.** It sells the keys, so it learns nothing new about when its videos are watched.
- **The OHTTP relay** cannot see which video is asked for, but sizes and times may tell it (docs/TUBE.md).
- **Whoever runs the OHTTP relay the tests go through** could fail the tests of some seeders on purpose. Choose one that runs no seeders.
- **The address check looks a name up once;** a name that then changes to a private address gets through. Keep services that trust this machine closed to it.
- **A creator's first video** has no proven seeders to ask, unless it trusts other creators.
- **What a seeder shows to everyone** (`/stats`, the room it has) is without exact counts, which read once a second would say when somebody watches, and by the sizes, what. Its owner sees them (a request signed with its key).
- **A folder put back from an old copy** while the relay with the newest records is away could lead to two records with one number.
- **A record names every seeder ever paid,** about 137 bytes each: beyond some 460 it is too large for many relays.
- **A seeder and a creator that work together** see when a ticket was issued and when one was used, and could guess from the times which belong together when few people watch. The same is true of buying a key and a segment.
- **Which seeders a creator pays, and how much, is public.** Its policy and total sales are not.
- **Checking a ticket costs a seeder 11 ms,** so false ones can load it. They count against its capacity per second. Malformed and used ones are refused at no cost.
- Storage hosts have no such list; they are paid for each period after passing checks ([BACKUPS.md](BACKUPS.md)).

- **Nine of ten tests end after five segments,** and each stays at one quality. A seeder that serves the first minutes well and then fails is found out by the longer ones, or by the viewers who leave it.
- **Whether the way to the seeders is open** is judged by one request to the creator's own server or the mint. If those are on the same machine, an outage of its line can look like the seeders' failure. They are then off the list, and dropped after a day.
- **An order whose sources are away** keeps its place at the seeder for about a minute (three looks), then only the claim to be fetched when there is room.

## Tests

`test/retainer.test.ts` (tickets; changed, missing, doubled and foreign records; and the whole cycle against a test mint, with a fake seeder that is tested and never retained, tickets used twice, made up or for another video, and one seeder that goes away and is dropped). `test/retainer-live.test.ts` does it for a live stream. `test/reviewret-*`, `test/reviewret2-*`, `test/reviewret3-*`, `test/reviewret4-*` and `test/maxreview*` came out of six hostile reviews: at least one test for each finding, each of which failed before. `test/retainer-money.test.ts` pays while the mint loses answers or is away. `test/retainer-rules.test.ts` covers the rules added since. `test/mint-away.test.ts` starts every service while its mint is away. `scripts/retain-smoke.ts` does it in a browser.
