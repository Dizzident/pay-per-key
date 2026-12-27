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

**Keep safe,** apart from each other, copies of the two files that it names when it starts:

- `creator.json`: who you are, and your money. Whoever has it can be you.
- `recovery.json`: twelve words with which you can move to new keys if the first are lost or stolen: `npm run tube:rotate -- --root out/my-creator --name "Ada"`.

**Not possible:** taking a video back for good. Mirrors may keep the encrypted file, and who has bought the keys can keep the video.
