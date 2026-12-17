# Expo to-do example

One screen that syncs a `tasks` table with a Since server: the list reads the local SQLite table, you can add a task and toggle it, pull down to sync, and a status line shows online or offline, syncing or synced, progress, the last error and any refused row.

How the client gets in: this example uses the SDK from this repository, not the copy on npm, so that it always matches the code beside it. `npm run link-client` builds it, packs it with `npm pack` and installs the tarball into `node_modules` here.
Metro does not follow a symlink that leaves the project, and `npm install ../..` makes one, so the packed copy is the dependable way.

Run it (the full walk-through with checks is in the server repository's guide, `site/examples/expo-phone.md`):

```sh
npm install
npm run link-client     # again after any change to the client; run it after every npm install
# edit the top of App.tsx: SERVER_URL and TOKEN
npm start               # press i for the iOS simulator, or scan the QR code with Expo Go
```

The server and token come from the Mac walk-through (`e2e/todo/` here, `examples/todo/` in the server repository). A phone must use the Mac's Wi-Fi address in `SERVER_URL`, not `localhost`. The iOS simulator can use `localhost`.
`npm run check` type-checks the app.
