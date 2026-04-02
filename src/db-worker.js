import initSqlite from '@sqlite.org/sqlite-wasm';

const DEFAULT_DB_PATH = '/sqlide/sqlide.sqlite3';
const DEFAULT_DB_NAME = 'sqlide.sqlite3';

let sqlite3;
let db;
let currentMeta = {
  kind: 'memory',
  persistent: false,
  path: ':memory:',
  displayName: DEFAULT_DB_NAME,
};

const sqliteReady = initSqlite({
  print: () => {},
  printErr: (...args) => console.warn('[sqlite-worker]', ...args),
}).then((lib) => {
  sqlite3 = lib;
  return lib;
});

self.onmessage = async (event) => {
  const { id, type, payload } = event.data;
  try {
    const result = await dispatch(type, payload ?? {});
    if (result?.__transferables) {
      const transferables = result.__transferables;
      delete result.__transferables;
      self.postMessage({ id, ok: true, result }, transferables);
      return;
    }
    self.postMessage({ id, ok: true, result });
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: serializeError(error),
    });
  }
};

async function dispatch(type, payload) {
  await ensureReady();
  switch (type) {
    case 'init':
      if (!db) {
        openDefaultDb();
      }
      return describeState();
    case 'state':
      requireDb();
      return describeState();
    case 'exec':
      requireDb();
      return execSql(payload.sql, payload.maxRows);
    case 'schema':
      requireDb();
      return readSchema();
    case 'reset':
      return resetDb();
    case 'export':
      requireDb();
      return exportDb();
    case 'import':
      return importDb(payload);
    default:
      throw new Error(`Unsupported worker operation: ${type}`);
  }
}

async function ensureReady() {
  await sqliteReady;
}

function supportsOpfs() {
  return Boolean(sqlite3?.oo1?.OpfsDb);
}

function requireDb() {
  if (!db) {
    throw new Error('Database is not open.');
  }
}

function baseName(path) {
  if (!path || path === ':memory:') {
    return DEFAULT_DB_NAME;
  }
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  const parts = trimmed.split('/');
  return parts[parts.length - 1] || DEFAULT_DB_NAME;
}

function escapeSqlString(value) {
  return String(value).replace(/'/g, "''");
}

function closeDb() {
  if (db?.pointer) {
    db.close();
  }
  db = undefined;
}

function configureDb() {
  db.exec(`
    pragma foreign_keys = on;
    pragma busy_timeout = 4000;
    pragma journal_mode = delete;
  `);
}

function describeState() {
  return {
    storage: currentMeta.kind,
    persistent: currentMeta.persistent,
    path: currentMeta.path,
    displayName: currentMeta.displayName,
    opfsAvailable: supportsOpfs(),
    version: sqlite3?.version?.libVersion ?? 'unknown',
  };
}

function openDefaultDb(options = {}) {
  const { reset = false, displayName = DEFAULT_DB_NAME } = options;
  closeDb();

  if (supportsOpfs()) {
    try {
      const filename = reset
        ? `file:${DEFAULT_DB_PATH}?delete-before-open=1`
        : DEFAULT_DB_PATH;
      db = new sqlite3.oo1.OpfsDb(filename, 'c');
      currentMeta = {
        kind: 'opfs',
        persistent: true,
        path: DEFAULT_DB_PATH,
        displayName,
      };
      configureDb();
      return describeState();
    } catch (error) {
      console.warn('[sqlite-worker] falling back to in-memory database:', error);
      closeDb();
    }
  }

  db = new sqlite3.oo1.DB(':memory:');
  currentMeta = {
    kind: 'memory',
    persistent: false,
    path: ':memory:',
    displayName,
  };
  configureDb();
  return describeState();
}

function normalizeValue(value) {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value;
  }
  return value;
}

function normalizeRow(row) {
  const out = Object.create(null);
  for (const [key, value] of Object.entries(row)) {
    out[key] = normalizeValue(value);
  }
  return out;
}

function execSql(sql, maxRows = 250) {
  const statement = String(sql ?? '').trim();
  if (!statement) {
    throw new Error('SQL statement is empty.');
  }

  const rows = [];
  const columnNames = [];
  const startedAt = performance.now();
  const beforeTotal = Number(db.changes(true));
  let truncated = false;

  db.exec({
    sql: statement,
    rowMode: 'object',
    columnNames,
    callback(row) {
      if (rows.length >= maxRows) {
        truncated = true;
        return false;
      }
      rows.push(normalizeRow(row));
      return true;
    },
  });

  const durationMs = performance.now() - startedAt;
  const afterTotal = Number(db.changes(true));
  const lastChangeCount = Number(db.changes(false));

  return {
    sql: statement,
    columnNames,
    rows,
    rowCount: rows.length,
    rowsAffected: Math.max(afterTotal - beforeTotal, 0),
    lastChangeCount,
    truncated,
    durationMs,
    hasResultSet: columnNames.length > 0,
  };
}

function readSchema() {
  const tables = db
    .selectObjects(`
      select name, sql
      from sqlite_schema
      where type = 'table'
        and name not like 'sqlite_%'
      order by name
    `)
    .map((table) => ({
      name: table.name,
      sql: table.sql,
      columns: db.selectObjects(`pragma table_info('${escapeSqlString(table.name)}')`),
    }));

  const views = db.selectObjects(`
    select name, sql
    from sqlite_schema
    where type = 'view'
      and name not like 'sqlite_%'
    order by name
  `);

  const indexes = db.selectObjects(`
    select name, tbl_name as tableName, sql
    from sqlite_schema
    where type = 'index'
      and name not like 'sqlite_%'
    order by name
  `);

  const triggers = db.selectObjects(`
    select name, tbl_name as tableName, sql
    from sqlite_schema
    where type = 'trigger'
      and name not like 'sqlite_%'
    order by name
  `);

  return { tables, views, indexes, triggers };
}

function exportDb() {
  const byteArray = sqlite3.capi.sqlite3_js_db_export(db);
  const buffer = byteArray.buffer.slice(
    byteArray.byteOffset,
    byteArray.byteOffset + byteArray.byteLength,
  );
  return {
    filename: currentMeta.displayName || baseName(currentMeta.path),
    buffer,
    mimeType: 'application/x-sqlite3',
    __transferables: [buffer],
  };
}

async function importDb(payload) {
  const arrayBuffer = payload?.buffer;
  if (!(arrayBuffer instanceof ArrayBuffer)) {
    throw new Error('Import payload must contain an ArrayBuffer.');
  }

  const fileName = payload?.name ? String(payload.name) : DEFAULT_DB_NAME;
  closeDb();

  if (supportsOpfs()) {
    await sqlite3.oo1.OpfsDb.importDb(DEFAULT_DB_PATH, arrayBuffer);
    db = new sqlite3.oo1.OpfsDb(DEFAULT_DB_PATH, 'c');
    currentMeta = {
      kind: 'opfs',
      persistent: true,
      path: DEFAULT_DB_PATH,
      displayName: fileName,
    };
    configureDb();
    return describeState();
  }

  db = new sqlite3.oo1.DB(':memory:');
  const bytes = new Uint8Array(arrayBuffer);
  const wasmPointer = sqlite3.wasm.allocFromTypedArray(bytes);
  const flags =
    sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE |
    sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE;
  const rc = sqlite3.capi.sqlite3_deserialize(
    db.pointer,
    'main',
    wasmPointer,
    bytes.byteLength,
    bytes.byteLength,
    flags,
  );
  db.checkRc(rc);
  currentMeta = {
    kind: 'memory',
    persistent: false,
    path: ':memory:',
    displayName: fileName,
  };
  configureDb();
  return describeState();
}

function resetDb() {
  return openDefaultDb({ reset: true, displayName: DEFAULT_DB_NAME });
}

function serializeError(error) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack ?? '',
    };
  }
  return {
    name: 'Error',
    message: String(error),
    stack: '',
  };
}
