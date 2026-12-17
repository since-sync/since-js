// The smallest Expo app that syncs with Since: one screen, a task list that
// reads the local SQLite table, add, toggle done, pull to refresh, and a
// status line.
//
// SETTINGS: change these three lines (see the guide page site/examples/expo-phone.md in the server repository).

// The server. On the iOS simulator this can be http://localhost:8080 (the
// simulator shares the Mac's network). A real phone cannot reach the Mac
// through "localhost": use the Mac's address on your Wi-Fi, which
//   ipconfig getifaddr en0
// prints, for example http://192.168.1.23:8080. The server must listen on
// all addresses (the default, 0.0.0.0:8080), not only on 127.0.0.1.
const SERVER_URL = "http://localhost:8080";

// A development token for team "red", from the Mac walk-through (Step 10 of
// "Try it all on one Mac"): in the since folder, with the same secret,
//   SINCE_JWT_SECRET=<your secret> python3 examples/todo/token.py red
// It lasts one hour. When it expires the status line says so: make a new one,
// paste it here and save. A real app gets its token from its own sign-in.
const TOKEN = "PASTE_THE_TOKEN_HERE";

// Rows this app adds belong to this team. It must be the team in the token,
// or the server refuses the row (reason "scope").
const TEAM = "red";

import { StatusBar } from "expo-status-bar";
import NetInfo from "@react-native-community/netinfo";
import * as SQLite from "expo-sqlite";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  FlatList,
  Pressable,
  RefreshControl,
  SafeAreaView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { ReactNativeConnectivity, SinceClient, expoSqliteDriver, type SyncEvent } from "@since-sync/client";

type Task = { id: string; title: string; done: number };

type Status = {
  online: boolean;
  syncing: boolean;
  synced: boolean;
  progress: string;
  error: string;
  notice: string;
};

const startStatus: Status = { online: true, syncing: false, synced: false, progress: "", error: "", notice: "" };

// A random id in the text form the server's uuid column takes. The app mints
// its own keys; the SDK stores keys as text.
function newId(): string {
  const h = "0123456789abcdef";
  let s = "";
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) s += "-";
    else if (i === 14) s += "4";
    else if (i === 19) s += h[8 + Math.floor(Math.random() * 4)];
    else s += h[Math.floor(Math.random() * 16)];
  }
  return s;
}

// One database and one client for the life of the app (not per render).
// They are kept on globalThis, not in a variable of this file: when you save
// this file in development, Fast Refresh runs the file again and its
// variables start empty, while the client made before is still alive. A
// second client on the same database would push every change a second time.
type Started = Promise<{ db: SQLite.SQLiteDatabase; since: SinceClient }>;
type Shared = { started?: Started; onEvent: (e: SyncEvent) => void; url: string; token: string };
const app = globalThis as { sinceTodo?: Shared };
app.sinceTodo ??= { onEvent: () => undefined, url: SERVER_URL, token: TOKEN };
const shared = app.sinceTodo;
// A token pasted above reaches the running client at its next request. A
// new address needs a new client: the old one is stopped first.
shared.token = TOKEN;
if (shared.url !== SERVER_URL) {
  void shared.started?.then((s) => s.since.stop());
  shared.started = undefined;
  shared.url = SERVER_URL;
}

function start() {
  shared.started ??= (async () => {
    // enableChangeListener is what lets the SDK notice the app's own writes
    // and push them: the SDK's triggers record each write, and the change
    // listener starts the push. The app never calls notifyChanged().
    const db = await SQLite.openDatabaseAsync("since-todo.db", { enableChangeListener: true });
    const since = new SinceClient({
      baseUrl: SERVER_URL,
      // The driver is given the listener function, so a write starts a push.
      db: expoSqliteDriver(db, { addDatabaseChangeListener: SQLite.addDatabaseChangeListener }),
      token: () => shared.token,
      connectivity: new ReactNativeConnectivity(NetInfo, AppState),
      onEvent: (e) => shared.onEvent(e),
    });
    await since.ready;
    return { db, since };
  })();
  return shared.started;
}

export default function App() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [text, setText] = useState("");
  const [status, setStatus] = useState<Status>(startStatus);
  const [refreshing, setRefreshing] = useState(false);
  const [fatal, setFatal] = useState("");
  const dbRef = useRef<SQLite.SQLiteDatabase | undefined>(undefined);
  const sinceRef = useRef<SinceClient | undefined>(undefined);

  const load = useCallback(async () => {
    const db = dbRef.current;
    if (!db) return;
    try {
      setTasks(await db.getAllAsync<Task>("SELECT id, title, done FROM tasks ORDER BY updated_at, title"));
    } catch {
      // The tasks table does not exist until the first pull has arrived.
      setTasks([]);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    shared.onEvent = (e) => {
      if (!alive) return;
      switch (e.kind) {
        case "connectivity-changed":
          setStatus((s) => ({ ...s, online: e.online }));
          break;
        case "sync-started":
          setStatus((s) => ({ ...s, syncing: true }));
          break;
        case "sync-finished":
          setStatus((s) => ({
            ...s,
            syncing: false,
            progress: "",
            synced: sinceRef.current?.synced ?? s.synced,
            error: e.error === undefined ? "" : s.error || String((e.error as Error)?.message ?? e.error),
          }));
          break;
        case "sync-state":
          setStatus((s) => ({ ...s, synced: e.synced }));
          break;
        case "progress":
          setStatus((s) => ({ ...s, progress: e.totalPages > 0 ? `page ${e.page} of ${e.totalPages}` : `page ${e.page}` }));
          break;
        case "tables-changed":
          void load();
          break;
        case "rejected":
          setStatus((s) => ({ ...s, notice: `The server refused a change to "${String(e.row.values.title ?? e.row.key.id)}": ${e.reason}${e.detail ? " (" + e.detail + ")" : ""}` }));
          void load();
          break;
        case "conflict":
          setStatus((s) => ({ ...s, notice: `The server kept its own version of "${String(e.row.values.title ?? e.row.key.id)}"` }));
          void load();
          break;
        case "auth-failed":
          setStatus((s) => ({ ...s, error: `The token was refused (${e.detail || e.code}). Make a new one and paste it into App.tsx.` }));
          break;
        case "apply-failed":
        case "error":
          setStatus((s) => ({ ...s, error: e.detail }));
          break;
        case "offline":
          setStatus((s) => ({ ...s, error: "No answer from the server for ten minutes" }));
          break;
      }
    };
    start().then(
      ({ db, since }) => {
        if (!alive) return;
        dbRef.current = db;
        sinceRef.current = since;
        setStatus((s) => ({ ...s, online: since.online, synced: since.synced }));
        void load();
      },
      (e: unknown) => setFatal(String((e as Error)?.message ?? e)),
    );
    return () => {
      alive = false;
      shared.onEvent = () => undefined;
    };
  }, [load]);

  const add = async () => {
    const title = text.trim();
    const db = dbRef.current;
    if (!title || !db) return;
    setText("");
    try {
      // Plain SQL on the app's own table. The SDK's triggers record the write.
      await db.runAsync("INSERT INTO tasks (id, team_id, title, done, notes, updated_at) VALUES (?, ?, ?, 0, '', ?)", [
        newId(),
        TEAM,
        title,
        new Date().toISOString(),
      ]);
      await load();
    } catch (e) {
      setFatal(`Could not add the task: ${String((e as Error)?.message ?? e)}. The table appears after the first sync.`);
    }
  };

  const toggle = async (t: Task) => {
    const db = dbRef.current;
    if (!db) return;
    await db.runAsync("UPDATE tasks SET done = ?, updated_at = ? WHERE id = ?", [t.done ? 0 : 1, new Date().toISOString(), t.id]);
    await load();
  };

  const refresh = async () => {
    const since = sinceRef.current;
    if (!since) return;
    setRefreshing(true);
    try {
      await since.syncOnce();
      setStatus((s) => ({ ...s, error: "" }));
    } catch (e) {
      setStatus((s) => ({ ...s, error: String((e as Error)?.message ?? e) }));
    } finally {
      setRefreshing(false);
      await load();
    }
  };

  const line = [
    status.online ? "Online" : "Offline",
    status.syncing ? "syncing" + (status.progress ? " (" + status.progress + ")" : "") : status.synced ? "synced" : "not synced yet",
  ].join(", ");

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar style="dark" />
      <Text style={styles.title}>Tasks</Text>
      <Text style={[styles.status, status.online ? styles.ok : styles.off]} testID="status">
        {line}
      </Text>
      {status.error !== "" && <Text style={styles.error}>Last error: {status.error}</Text>}
      {status.notice !== "" && (
        <Pressable onPress={() => setStatus((s) => ({ ...s, notice: "" }))} style={styles.notice}>
          <Text style={styles.noticeText}>{status.notice} (tap to dismiss)</Text>
        </Pressable>
      )}
      {fatal !== "" && <Text style={styles.error}>{fatal}</Text>}
      {TOKEN === "PASTE_THE_TOKEN_HERE" && <Text style={styles.error}>Open App.tsx and paste a token at the top.</Text>}
      <View style={styles.row}>
        <TextInput style={styles.input} value={text} onChangeText={setText} placeholder="New task" onSubmitEditing={add} returnKeyType="done" />
        <Pressable style={styles.button} onPress={add}>
          <Text style={styles.buttonText}>Add</Text>
        </Pressable>
      </View>
      <FlatList
        data={tasks}
        keyExtractor={(t) => t.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
        ListEmptyComponent={<Text style={styles.empty}>{status.synced ? "No tasks yet." : "Waiting for the first sync."}</Text>}
        renderItem={({ item }) => (
          <Pressable style={styles.task} onPress={() => toggle(item)}>
            <Text style={styles.box}>{item.done ? "[x]" : "[ ]"}</Text>
            <Text style={[styles.taskText, item.done ? styles.doneText : undefined]}>{item.title}</Text>
          </Pressable>
        )}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#fff", paddingTop: 48, paddingHorizontal: 16 },
  title: { fontSize: 28, fontWeight: "700" },
  status: { marginTop: 4, marginBottom: 8, fontSize: 14, fontWeight: "600" },
  ok: { color: "#1a7f37" },
  off: { color: "#b35900" },
  error: { color: "#b00020", marginBottom: 8 },
  notice: { backgroundColor: "#fff3cd", padding: 10, borderRadius: 6, marginBottom: 8 },
  noticeText: { color: "#5c4400" },
  row: { flexDirection: "row", marginBottom: 12 },
  input: { flex: 1, borderWidth: 1, borderColor: "#ccc", borderRadius: 6, padding: 10, marginRight: 8 },
  button: { backgroundColor: "#2563eb", borderRadius: 6, paddingHorizontal: 18, justifyContent: "center" },
  buttonText: { color: "#fff", fontWeight: "600" },
  empty: { color: "#666", marginTop: 24, textAlign: "center" },
  task: { flexDirection: "row", paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: "#ddd" },
  box: { width: 36, fontFamily: "Courier" },
  taskText: { flex: 1, fontSize: 16 },
  doneText: { textDecorationLine: "line-through", color: "#888" },
});
