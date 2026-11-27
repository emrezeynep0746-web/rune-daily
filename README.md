# Rune Daily

Daily anime games: Daily Prompts, Song Riddle, Clip Riddle. The site is one static `index.html`.
Fresh content is generated every day by a scheduled job and stored as plain files in `data/`.

```
index.html                       the whole site (no build step)
data/YYYY-MM-DD.json             one file per day: 5 prompts, 5 songs, 1 clip
data/anime.json                  autocomplete list of anime titles (from AniList)
data/index.json                  list of days that have a file
data/pool.json                   cached list of ~400 popular anime (refreshed every 14 days)
scripts/generate.mjs             the generator (Node 20+, no npm packages)
.github/workflows/daily.yml      runs the generator every day at 20:30 UTC
```

If a day has no file (or the file cannot be loaded), the site falls back to the built-in lists inside `index.html`,
so players never see an empty page.

## Where the content comes from

| Part | Source |
| --- | --- |
| Prompts and answers | Claude API (two calls: write, then a strict fact-check pass that deletes doubtful answers) |
| Which anime appear | AniList popularity list (about 400 titles), no repeats within 60 days |
| Song title, artist, audio, video | AnimeThemes API (OP/ED files) |
| Genre, year, studio | AniList |
| Clip clues | Claude API (5 clues, the script rejects clues that leak the title) |

The rarity points of prompt answers are the model's estimate (10 common, 30 uncommon, 60 rare, 100 legendary).
Real rarity needs a backend that collects player answers.

## Setup (once)

1. Create a GitHub repository and upload everything in this folder.
2. Get an API key from the Anthropic Console. Repository, **Settings, Secrets and variables, Actions, New repository secret**:
   name `ANTHROPIC_API_KEY`, value is your key. The key is never put into the website.
3. **Settings, Pages**: deploy from branch `main`, folder `/ (root)`. The site will be at `https://<user>.github.io/<repo>/`.
4. **Actions, Daily content, Run workflow** once by hand (set `days` to 3 to prefill three days).
   Open the run log and check it. If it fails, nothing breaks: the site keeps using the built-in lists.
5. Check the new `data/<date>.json` files. You can edit them by hand before the day starts (see below).

After that it runs by itself every day.

## Running it on your own computer

```
export ANTHROPIC_API_KEY=sk-ant-...
node scripts/generate.mjs                    # tomorrow (UTC)
node scripts/generate.mjs --date 2026-12-01  # a specific day
node scripts/generate.mjs --days 7           # the next 7 days
node scripts/generate.mjs --force            # overwrite existing files
node scripts/generate.mjs --mock             # offline test with fake data, no API key needed
```

## Fixing a bad day

Open `data/<date>.json`, edit the text (a wrong answer, a clue) and commit. The site reads the file when a player opens it.
To regenerate a day completely, run the workflow with `force = true` and that date.

## Things to know

- Files for tomorrow are public once committed, so a curious player could read them early. Fine for a casual game.
- All players share the same UTC day. The countdown on the home page already uses UTC.
- Hot-linking AnimeThemes files: check their current terms of use before launching to the public, and consider
  hosting the clips yourself if traffic grows.
- AI-written trivia can contain mistakes even after the fact-check pass. Skim a few days at the start.
- Progress, streaks and the archive of results are stored in the player's own browser (localStorage), not on a server.
