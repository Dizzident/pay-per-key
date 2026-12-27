# Sell your videos

```bash
npm run start:creator -- --name "Ada" --join http://127.0.0.1:9000
```

`--join` is the address of any [site](site.md) on the network.

**Publish:** put a video file in `out/my-creator/videos`. It is encrypted, uploaded and announced by itself; a long one takes a while. Its title is the name of the file. To say more, put a file of the same name beside it first, such as `film.json` for `film.mp4`:

```json
{"title": "My film", "summary": "What it is about", "tags": ["music"], "price": 2, "commission": 10}
```

- **price:** sat for every 4 seconds of video (1 unless you say otherwise, or give `--price`);
- **commission:** the most that a site may keep of each payment, in percent (10 unless you say otherwise, or give `--commission`).

**You are paid** by viewers directly, for each piece they watch. The program says what you hold. Nobody else can take a part unless you allow a commission.

**Keep it running.** Viewers buy the keys to your videos from it: while it is off, nobody can watch them.

**Keep a copy of the whole folder** (`out/my-creator`), made while the program is not running, and a new one now and then. Who you are, the money you have earned and the keys of your videos are there and nowhere else. A copy holds what was there when it was made: videos published since then cannot be sold from it, and money earned since then is not in it. Whoever has a copy can be you, and spend your money.

**Keep `recovery.json` apart from it** (the program says where it is when it starts). It holds twelve words with which you can move to new keys if somebody steals the first: `npm run tube:rotate -- --root out/my-creator --name "Ada"`. That needs `creator.json` too, from the folder or a copy of it: the words alone do not bring a lost folder back.

**Not possible:** taking a video back for good. Mirrors may keep the encrypted file, and who has bought the keys can keep the video.
