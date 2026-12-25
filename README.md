# Energy scheduling front end

A Vue 2 single-page app that shows how the energy resources of a smart grid are
scheduled: how much each resource produces per hour, per day and over a month.
It was written in September and October 2019 for a bachelor's thesis at the
Karlsruhe Institute of Technology (KIT), Institute for Automation and Applied
Informatics (IAI). It is a finished student project, not an official KIT
product, and it is no longer developed.

## What it shows

- **Day view** (`/Daily`): output per resource and hour, each resource's share
  per hour, and its share of the whole day, as area, column or pie charts.
- **Month view** (`/Month`): a calendar with a small chart on every day that
  has data.
- **Resource view**: click a chart to see the last 5, 15 or 30 days of one
  resource.

## Run it

You need Node.js 22.12 or newer.

```
npm ci
npm run serve     # development server
npm run build     # production files in dist/
npm test          # tests of the checking tool below
```

## State of the project

- **There is no data in the repository.** The app read two JSON files from a
  paste service that has since closed. Until you supply your own (below), the
  start page opens but the day and month views stay empty.
- **The code is from 2019, the build is not.** In December 2026 the build tool
  was changed from Vue CLI 3 to Vite, unused packages were removed and the rest
  were updated. The app's own logic was left as it was.
- **Vue 2 reached end of life on 31 December 2023.** One known low-severity hole
  in Vue 2 itself ([GHSA-5j4c-8p2g-v4jx](https://github.com/advisories/GHSA-5j4c-8p2g-v4jx))
  has no free fix. Treat this as a project to read and run locally, not as
  something to put on a public server.
- The charts, the icons and one stylesheet are loaded from Google and W3Schools
  when the page opens, so it needs an internet connection.

## Data format

Set `apiUrl` and `resourceUrl` in `src/store/modules/energydata.js`.

`apiUrl` returns one entry per day. `month` counts from 0 (9 is October) and
`powerGeneration` holds 24 hourly values:

```json
{ "data": [ { "year": 2019, "month": 9, "day": 1,
  "resourcePlan": [ { "resourceID": 0, "powerGeneration": [0, 0] } ] } ] }
```

`resourceUrl` returns one entry per resource, in the order of `resourceID`:

```json
{ "data": [ { "resourceID": 0, "dates": ["1/10"], "powerGeneration": [12.5] } ] }
```

The arrays above are shortened.

## A tool for checking old repositories

`tools/repo-check.mjs` reads the whole history of any list of repositories and
prints one table: keys and passwords, personal data, known holes in the
packages, licence, first impression and last real work. It never prints or tries
a key it finds. It needs only git and Node.js.

```
node tools/repo-check.mjs . ../another-clone owner/name
node tools/repo-check.mjs --list repos.txt --format markdown
node tools/repo-check.mjs --help
```

It finds known key formats and values with telling names. It cannot judge names
of people, picture rights or who owns the text, so read those by eye.

## Rights

There is no licence yet, so the code may be read but not reused. The KIT logo
and the background picture belong to others and would not be covered by a
licence added later.
