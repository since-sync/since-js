# @since-sync/carrier-link

Local links for Since peer carrying. This package finds nearby devices and moves bytes. Everything else (tokens, keys, rules, storage, what to send) is the core client's job.

Status: in development. Not published.

Layout: one folder per part under `src/`, each with its own tests under `test/`. Code here imports only types from the core (`import type ... from "../../../src/link.js"`), never values.
