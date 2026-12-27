# Run your part

Each part of the network is one command. This is a demonstration with test money, and everything listens on your own machine only: read the warning in the [README](../../README.md) first.

**Once, for all of them.** You need Node 24 or newer, Docker (for the test mint) and, for creators, ffmpeg.

```bash
npm install
npm run mint:start        # a test mint, whose money is fake
```

| I want to | Command | Guide |
|---|---|---|
| have a site where people watch | `npm run start:site -- --name "My site"` | [site.md](site.md) |
| sell my videos | `npm run start:creator -- --name "Ada" --join http://127.0.0.1:9000` | [creator.md](creator.md) |
| be paid for serving videos | `npm run start:seeder -- --name "Sam" --join http://127.0.0.1:9000` | [seeder.md](seeder.md) |

Start a site first: `--join` takes the address of any site, which says what mint, relays and mirrors its network uses.

What you give once is remembered. The next start needs only `npm run start:site` (or `creator`, `seeder`). Ctrl+C ends a program properly; it saves as it goes, so a crash loses nothing either.

To see a whole network at once, with example creators, videos and three sites, run `npm run tube:demo` instead.
