# Contributing

`npm ci`, `npm run check`, `npm test`. For the end-to-end run build the server from the sibling repository and point `SINCE_BIN` at it. No em-dashes anywhere. Commits are plain; the history has no generated trailers.

The CI end-to-end job clones the server repository's `main` branch, builds it and runs the suite against PostgreSQL. To run the same suite yourself, see `e2e/README.md`.

## Who can contribute

People and AI agents alike, on the same terms: the tests pass, the change follows this page, and a named person answers for it. A pull request written by an agent needs a human who has read it and stands behind it.
