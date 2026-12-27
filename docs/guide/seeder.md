# Be paid for serving videos

```bash
npm run start:seeder -- --name "Sam" --join http://127.0.0.1:9000
```

`--join` is the address of any [site](site.md) on the network.

**What it does.** When the free mirrors are busy, viewers say which video they are waiting for. Your seeder copies videos that are wanted, sells the encrypted pieces, and lets go of what no longer sells. It cannot see the videos: it never has a key.

**You earn** `--price` sat for every 4 seconds of video served (1 unless you say otherwise), and up to three times that while it is busy. On a quiet network, with free mirrors that keep up, it earns nothing.

| Option | |
|---|---|
| `--price 2` | the least you take for a piece |
| `--speed 8` | pieces a second that you serve at most: about a tenth of your upload in Mbit/s, for video in good quality |

**Keep safe:** the folder `out/my-seeder`. `identity.json` is who your seeder is, and the files `wallet.json*` are its money.

**Know this:** you serve what others ask for, without knowing what it is. Selling storage for backups and capacity ahead to creators is described in [BACKUPS.md](../BACKUPS.md) and [RETAINERS.md](../RETAINERS.md).
