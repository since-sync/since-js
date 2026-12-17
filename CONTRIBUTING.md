# Contributing

`npm ci`, `npm run check`, `npm test`. For the end-to-end run build the server from the sibling repository and point `SINCE_BIN` at it. No em-dashes anywhere. Commits are plain; the history has no generated trailers.

The CI end-to-end job clones the server repository. It uses the repository secret `SINCE_SERVER_TOKEN` when one is set; without it the job prints a warning and skips its steps, and does not fail. To run the same suite yourself, see `e2e/README.md`. CI runs only when started by hand for now.

## Who can contribute

People and AI agents alike, on the same terms: the tests pass, the change follows this page, and a named person answers for it. A pull request written by an agent needs a human who has read it and stands behind it.
