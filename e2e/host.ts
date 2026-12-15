// An in-memory device for the end-to-end test: rows in a Map, an outbox of
// local edits, the stored sync state, and staging. It follows the storage
// rules of the SDK README: a commit stores its cursor with its changes, a
// stage stores the staged cursor with the staged entries, and a row with a
// pending local edit is never overwritten by a pull.

import {
  KindBeginResync,
  KindCommit,
  KindDiscard,
  KindStage,
  StatusApplied,
  StatusConflict,
  StatusGone,
  StatusRejected,
  type Batch,
  type Change,
  type Host,
  type Local,
  type Outcome,
  type PendingPage,
  type Row,
  type State,
  type SyncEvent,
} from "../src/index.js";

export interface Stored {
  row: Row;
  version: string;
  table?: string;
}

interface OutboxEntry {
  seq: number;
  local: Local;
  // The row as last received, from before the first edit not yet settled
  // (undefined for a row the server never acknowledged). A refused edit
  // puts it back.
  base: Row | undefined;
}

export interface Snapshot {
  state: State;
  staging: Change[];
  rows: [string, Stored][];
  outbox: OutboxEntry[];
  seq: number;
  marked: string[];
}

export class DeviceHost implements Host {
  state: State = { cursor: "", resyncing: false, staged: "", stagedCount: 0 };
  staging: Change[] = [];
  rows = new Map<string, Stored>();
  outbox: OutboxEntry[] = [];
  marked = new Set<string>();
  settled: Outcome[] = [];
  applied: Batch[] = [];
  private seq = 0;
  // Called after every stage batch is stored.
  afterStage: (() => void) | undefined;
  // Every event also goes here.
  sink: (e: SyncEvent) => void = () => {};

  constructor(
    public tokenFn: () => string,
    private readonly keyCol: string = "id",
  ) {}

  // The rows of one synced table (the in-memory host holds all tables in one map).
  rowsOf(table: string): Map<string, Stored> {
    return new Map([...this.rows].filter(([, s]) => (s.table ?? "tasks") === table));
  }

  async token(): Promise<string> {
    return this.tokenFn();
  }

  async load(): Promise<State> {
    return { ...this.state };
  }

  private isPending(id: string): boolean {
    return this.outbox.some((o) => o.local.key[this.keyCol] === id);
  }

  async apply(_signal: AbortSignal, b: Batch): Promise<Local[]> {
    this.applied.push({ ...b, changes: [] });
    switch (b.kind) {
      case KindDiscard:
        this.staging = [];
        this.state.staged = "";
        this.state.stagedCount = 0;
        break;
      case KindStage:
        this.staging.push(...b.changes);
        this.state.staged = b.cursor;
        this.state.stagedCount = this.staging.length;
        if (this.afterStage) this.afterStage();
        break;
      case KindBeginResync:
        this.staging = [];
        this.state.staged = "";
        this.state.stagedCount = 0;
        this.state.cursor = "";
        this.state.resyncing = true;
        this.marked = new Set(this.rows.keys());
        break;
      case KindCommit: {
        const all = b.staged ? [...this.staging, ...b.changes] : b.changes;
        for (const c of all) {
          const id = c.key[this.keyCol];
          this.marked.delete(id);
          if (this.isPending(id)) continue;
          if (c.op === "delete") this.rows.delete(id);
          else this.rows.set(id, { row: c.row ?? {}, version: c.version ?? "", table: c.table });
        }
        this.staging = [];
        this.state.staged = "";
        this.state.stagedCount = 0;
        this.state.cursor = b.cursor;
        if (b.sweep) {
          for (const id of this.marked) if (!this.isPending(id)) this.rows.delete(id);
          this.marked = new Set();
          this.state.resyncing = false;
        }
        break;
      }
    }
    return [];
  }

  // Saves a local edit: the row whole, with the version last received.
  edit(table: string, id: string, values: Row): void {
    const prev = this.rows.get(id);
    const open = this.outbox.find((o) => o.local.key[this.keyCol] === id);
    const base = open ? open.base : prev?.version ? prev.row : undefined;
    this.rows.set(id, { row: values, version: prev?.version ?? "", table });
    this.seq++;
    const local: Local = { table, key: { [this.keyCol]: id }, values, version: prev?.version ?? "", rev: String(this.seq) };
    this.outbox = this.outbox.filter((o) => o.local.key[this.keyCol] !== id);
    this.outbox.push({ seq: this.seq, local, base });
  }

  async pending(_signal: AbortSignal, after: string, max: number): Promise<PendingPage> {
    const from = after === "" ? 0 : Number(after);
    const rows = this.outbox.filter((o) => o.seq > from).slice(0, max);
    if (rows.length === 0) return { rows: [], next: "" };
    return { rows: rows.map((o) => o.local), next: String(rows[rows.length - 1].seq) };
  }

  async settle(_signal: AbortSignal, outcomes: Outcome[]): Promise<void> {
    for (const o of outcomes) {
      this.settled.push(o);
      const id = o.sent.key[this.keyCol];
      const at = this.outbox.findIndex((x) => x.local.key[this.keyCol] === id && x.local.rev === o.sent.rev);
      if (at < 0) continue; // edited again since it was sent: keep the newer edit
      const base = this.outbox[at].base;
      this.outbox.splice(at, 1);
      switch (o.status) {
        case StatusApplied:
        case StatusConflict:
          if (o.row) this.rows.set(id, { row: o.row, version: o.version, table: o.sent.table });
          break;
        case StatusGone:
          this.rows.delete(id);
          break;
        case StatusRejected:
          // The rule of the client guide: keep the refused values where the
          // user can see them (here, in settled), put the last received row
          // back, and delete a row the server never acknowledged.
          if (base) this.rows.set(id, { row: base, version: this.rows.get(id)?.version ?? "", table: o.sent.table });
          else this.rows.delete(id);
          break;
      }
    }
  }

  event(e: SyncEvent): void {
    this.sink(e);
  }

  snapshot(): string {
    const s: Snapshot = {
      state: this.state,
      staging: this.staging,
      rows: [...this.rows.entries()],
      outbox: this.outbox,
      seq: this.seq,
      marked: [...this.marked],
    };
    return JSON.stringify(s);
  }

  restore(json: string): void {
    const s = JSON.parse(json) as Snapshot;
    this.state = s.state;
    this.staging = s.staging;
    this.rows = new Map(s.rows);
    this.outbox = s.outbox;
    this.seq = s.seq;
    this.marked = new Set(s.marked);
  }
}
