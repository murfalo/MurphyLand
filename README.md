<h1 align="center">
  <a href="https://ml.murfalo.com"><img src=".github/logo.png" width="210" alt="Murphy land logo"></a>
  <br>
  Murphy land
</h1>

<p align="center">
  <strong>
    Resist the slopocalypse using agents and RSS
  </strong>
</p>

<p align="center">
  <a href="https://github.com/murfalo/MurphyLand/stargazers"><img src="https://img.shields.io/github/stars/murfalo/MurphyLand" alt="GitHub stars"></a>
  <a href="https://ml.murfalo.com"><img src="https://img.shields.io/badge/website-ml.murfalo.com-0163cb" alt="Website"></a>
</p>

A personal recommendation feed built to inflict joy and mental wellness instead of outrage and slop. There is no ad model or engagement trap here: it exists purely to serve your own interests across RSS, Atom, YouTube, and research feeds while keeping ranking transparent and under your control. Maintain a list of first-degree connections you follow (people and organizations, and their respective links/URIs) and curate them using the default frontend or as you choose. The easiest way to get started is with a fork, an agent, and/or checking out the example feed I curate to my own preferences at [ml.murfalo.com](https://ml.murfalo.com).

## How it works

A GitHub Action (`.github/workflows/daily.yml`) refreshes feeds once a day, saves a daily snapshot, builds `dist/`, and deploys to GitHub Pages.

Entering the Konami code (`↑ ↑ ↓ ↓ ← → ← → B A Enter`) opens admin mode, where you can paste a repo-scoped GitHub PAT (`Contents: Read and write` on this repo only) to commit edits to `data/state.json`.

## Run locally

Requires Node.js 24+ (no npm dependencies):

```sh
npm start          # dev server at http://127.0.0.1:4321/
npm run refresh    # refresh feeds + save today's edition
npm run build      # build static site into dist/
npm test           # run tests
```

## Data

- `data/state.json`: taste notes, votes, follow/mute overrides, and settings (what admin mode commits).
- `data/cache.json`: fetched feed items and discovered 2nd-degree graph (updated by `npm run refresh`).
- `data/editions/YYYY-MM-DD.json`: daily snapshots for the date arrows.
