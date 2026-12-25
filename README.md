# Energy scheduling front end

A Vue 2 single-page app that shows how the energy resources of a smart grid are
scheduled: how much each resource produces per hour, per day and over a month.
It was written between September and October 2019 for a bachelor's thesis at the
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

## State of the project

- **It does not build on a current Node.js as it was left in 2019.** Checked on
  25 December 2026 with Node 22: `npm ci` works, `npm run build` stops with
  `ERR_OSSL_EVP_UNSUPPORTED`, because webpack 4 expects an older OpenSSL.
- **There is no data in the repository.** The app read two JSON files from a
  paste service that has since closed, so you have to supply your own (below).
- Vue 2 reached end of life on 31 December 2023. Do not put this app on a public
  server as it is.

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

## Rights

There is no licence yet, so the code may be read but not reused. The KIT logo
and the background picture belong to others and are not covered by any licence
that may be added later.
