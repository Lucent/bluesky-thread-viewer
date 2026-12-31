# Bluesky thread viewer

[threads.lucent.tools](https://threads.lucent.tools) draws a Bluesky account's threads as trees you can pan and zoom. The same repo has four command-line tools for a downloaded account.

## Thread viewer

It finds the root of each reply and draws the whole tree, with quotes and quoted-by posts beside each post. Posts by other people are fetched live from Bluesky's public API, with no login, so you see the whole conversation. Search matches text, image descriptions and links. Ctrl- or ⌘-click a quote to merge its thread into the view. There are no likes, metrics or ranking.

[LAYOUT.md](LAYOUT.md) explains how the trees are packed. `flexforest/` is the drawing and animation library. There are no dependencies and no build step.

### Host it

```sh
cp .env.example .env    # the Bluesky account, Cloudflare tunnel token
./build.sh
docker compose up -d
```

The build downloads the account. Run `./build.sh` again to refresh it.

### Run it locally

Download an account with `fetch.sh` below, then:

```sh
python3 thread_browser.py did:plc:xxxxxxxx --serve 8000
```

Open <http://localhost:8000/browse.html>.

## Command-line tools

These need `jq`, Go and Python.

```sh
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
./install.sh            # goat, which downloads Bluesky accounts
./fetch.sh username.bsky.social
```

`fetch.sh` downloads the account into the current folder, which can be anywhere, and runs the first three:

| | |
|---|---|
| `thread_replies.py` | the whole account as threaded plain text, in order |
| `embed_atlas.py` | a `.jsonl` file for [Nomic Atlas](https://atlas.nomic.ai) |
| `bluesky_heatmap.py` | posts by hour, weekday and day, drawn in the terminal |
| `thread_graph.py` | a [Mermaid](https://mermaid.js.org) diagram of one thread and everything that quotes it: `python3 thread_graph.py did:plc:xxxxxxxx POST_ID > thread.mmd` |

## Tests

```sh
node test_pack.mjs
node test_layout.mjs
```

Both check that no posts overlap: the first in random trees, the second in every thread in `index.json`, which `thread_browser.py` makes.

## License

AGPL-3.0. See [LICENSE](LICENSE).
