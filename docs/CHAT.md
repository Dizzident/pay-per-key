# Chat and tiers

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).

A creator can put a chat beside a video or a live stream, and sell passes to it. A pass is for one video or stream, and its tier says what its holder may do. Without tiers there is no chat, and nothing is different.

## For creators

```bash
npm run start:creator -- --name "Ada" --join http://127.0.0.1:9000 --chat yes
```

gives every new video a chat that everybody may read, with two tiers: **Chat** (10 sat: write) and **Supporter** (50 sat: highlighted messages, no slow mode). For one video, put `"chat": true` in the file beside it (`film.json`), or `"chat": false` for none. For tiers of your own, write them there, or in a file that you name with `--chat tiers.json`:

```json
{
  "tiers": [
    {"name": "Chat", "price": 20},
    {"name": "Front row", "price": 100, "can": ["post", "highlight", "fast"]}
  ],
  "open": true,
  "hours": 0
}
```

- **tiers:** from the cheapest up, each dearer than the one before. `can`: `read`, `post`, `highlight` (highlighted messages), `fast` (no slow mode). Left out: the first writes, and the ones above it have everything.
- **open:** everybody reads (`true`), or only holders of a pass.
- **hours:** how long it stays open after a video is published or a stream ends. 0: as long as the video, and a day after a stream.

They are signed with the video, the same for everybody, and cannot be changed afterwards. `tube:publish` and `tube:live` take `--chat` too.

**Moderating.** The program says where your moderator code is (`private/chat-moderator.json`). Under the chat, press "I am the creator" and enter it: you can then write as the creator, delete messages, mute, ban, set slow mode and blocked words, choose which tiers may write, and close the chat. It is not the key to your channel or your money, so you can give it to somebody who moderates for you. Whoever has it moderates all your chats. To take it back, delete that file and start the program again. From a command line: `npm run tube:chat`.

## For viewers

Nothing is asked of the chat before you press "Open the chat". A button says what a tier costs; nothing is bought without pressing it. The next tier up costs the difference. If the answer to a purchase is lost, the page keeps it, and "Finish my purchase" goes on without paying again. The pass is kept on your device, and is lost with it.

## What can be linked

- **The payment and the pass: not by what the key server gets.** The pass is signed blind, with the same standard signature as [delivery tickets](TUBE.md), and paid with fresh ecash, not from the channel that pays for the video. When few people buy, the time can still tell: a pass used right after the only purchase is likely that purchase's.
- **Within one chat: everything you write**, under one name and one key made for that chat. The key server also sees when you write, and that a member who steps up is the same one.
- **Between chats: nothing**, unless you choose to use one name in all of them, or write what gives you away.
- **Your address: not seen**, as long as the site names an [OHTTP](TUBE.md) relay and network privacy is on. All requests are of one size, and all answers.
- **Reading an open chat** names nobody. In one for holders of a pass, each look is signed with your key for that chat, so the creator sees when you are there.
- **On your device** there is a record of the chats you have a pass for, until you press "Forget this pass".

## How it works

The manifest (or a stream's start record) holds the tiers, each with a public key for its passes. All requests are `POST /chat/<content id>` to the creator's key server: `buy` (a blinded number and a token, for a signature), `join` (the pass, signed with the chat key that it was made out to), `look`, `say`, `upgrade` and `rule`. A pass names its video, tier and chat key, so it is good for nothing else and for nobody else. The key server keeps the last 300 messages of a chat, and removes a closed chat 30 days after its time is over. The code is in `src/lib/tiers.ts` (what both sides share), `src/tube/chat.ts` (server) and `src/web/tube/chat-client.ts` and `chat-ui.ts` (page).

A banned viewer can buy another pass: it costs them the price again. Passes do not pay a commission to sites.
