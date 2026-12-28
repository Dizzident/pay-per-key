# Sell your videos

```bash
npm run start:creator -- --name "Ada" --join http://127.0.0.1:9000
```

`--join` is the address of any [site](site.md) on the network.

**Publish:** put a video file in `out/my-creator/videos`. It is encrypted, uploaded and announced by itself; a long one takes a while. Its title is the name of the file. To say more, put a file of the same name beside it first, such as `film.json` for `film.mp4`:

```json
{"title": "My film", "summary": "What it is about", "tags": ["music"], "price": 2, "commission": 10, "minBuy": 10}
```

- **price:** sat for every 4 seconds of video (1 unless you say otherwise, or give `--price`);
- **commission:** the most that a site may keep of each payment, in percent (10 unless you say otherwise, or give `--commission`);
- **minBuy:** the least that a viewer pays to start, in sat (none unless you say otherwise, or give `--min-buy`). It does not come back if they stop early, and it pays for the first pieces. Viewers are asked first when it is more than they allow without asking (10 sat unless they change it), so a high one costs you viewers. It makes it cost something to pretend to be many viewers; it only does so fully when all your videos have one.

**Chat:** start it with `--chat yes`, or put `"chat": true` in the file beside a video, and viewers can buy a pass to write beside it. Prices, tiers and moderating: [CHAT.md](../CHAT.md).

**You are paid** by viewers directly, for each piece they watch. The program says what you hold. Nobody else can take a part unless you allow a commission.

**Keep it running.** Viewers buy the keys to your videos from it: while it is off, nobody can watch them.

**Keep a copy of the whole folder** (`out/my-creator`), made while the program is not running, and a new one now and then. Who you are, the money you have earned and the keys of your videos are there and nowhere else. A copy holds what was there when it was made: videos published since then cannot be sold from it, and money earned since then is not in it. Whoever has a copy can be you, and spend your money.

**Before you make a copy, write down the twelve words in `recovery.json`** (the program says where it is when it starts), **and delete that file.** With them you can move to new keys if somebody steals the first; in the folder, whoever steals it or a copy would have both. To move:

```bash
npm run tube:rotate -- --root out/my-creator --name "Ada" --recovery "<the twelve words>"
```

It needs `creator.json` too, from the folder or a copy of it: the words alone do not bring a lost folder back. It gives you new words: write those down, and delete the file again.

**Not possible:** taking a video back for good. Mirrors may keep the encrypted file, and who has bought the keys can keep the video.
