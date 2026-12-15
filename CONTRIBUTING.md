# Contributing

`npm ci`, `npm run check`, `npm test`. For the end-to-end run build the server from the sibling repository and point `SINCE_BIN` at it. No em-dashes anywhere. Commits are plain; the history has no generated trailers.

The CI end-to-end job clones the private server repository with the repository secret `SINCE_SERVER_TOKEN` (a token that can read it).
Without that secret the job prints a warning and skips its steps; it does not fail. CI runs only when started by hand for now.
