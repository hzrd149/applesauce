# applesauce-sqlite

SQLite event databases that give the `EventStore` persistent storage. Pass one to `new EventStore()` in place of the default in-memory database.

## Installation

```bash
npm install applesauce-sqlite better-sqlite3
pnpm add applesauce-sqlite better-sqlite3
bun add applesauce-sqlite
deno add npm:applesauce-sqlite
```

Install the driver for the backend you use; Node's, Deno's, and Bun's built-in SQLite need no extra package.

## Example

```ts
import { EventStore } from "applesauce-core";
import { BetterSqlite3EventDatabase } from "applesauce-sqlite/better-sqlite3";

const database = new BetterSqlite3EventDatabase("./events.db");
const eventStore = new EventStore(database);

// Events added to the store are persisted and survive restarts
eventStore.add(event);
```

## Entry points

- `applesauce-sqlite/better-sqlite3` - `BetterSqlite3EventDatabase` for [better-sqlite3](https://github.com/WiseLibs/better-sqlite3)
- `applesauce-sqlite/native` - `NativeSqliteEventDatabase` for Node's `node:sqlite` (also `applesauce-sqlite/deno`)
- `applesauce-sqlite/bun` - `BunSqliteEventDatabase` for `bun:sqlite`
- `applesauce-sqlite/libsql` - `LibsqlEventDatabase` for `@libsql/client`
- `applesauce-sqlite/turso`, `applesauce-sqlite/turso-wasm` - Turso database drivers

## Documentation

- [Databases guide](https://applesauce.build/storage/databases/)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-sqlite.html)
