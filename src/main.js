import './style.css';
import { loadGoBridge } from './go-bridge.js';

class DbClient {
  constructor() {
    this.worker = new Worker(new URL('./db-worker.js', import.meta.url), {
      type: 'module',
    });
    this.pending = new Map();
    this.nextId = 1;

    this.worker.addEventListener('message', (event) => {
      const { id, ok, result, error } = event.data;
      const deferred = this.pending.get(id);
      if (!deferred) return;
      this.pending.delete(id);
      if (ok) {
        deferred.resolve(result);
      } else {
        const err = new Error(error?.message || 'Worker request failed.');
        err.name = error?.name || 'WorkerError';
        err.stack = error?.stack || '';
        deferred.reject(err);
      }
    });
  }

  call(type, payload = {}, transferables = []) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, payload }, transferables);
    });
  }
}

const db = new DbClient();
let go;
let appState;
let busy = false;

const elements = {
  statusText: document.querySelector('#status-text'),
  storageText: document.querySelector('#storage-text'),
  dbPath: document.querySelector('#db-path'),
  sqliteVersion: document.querySelector('#sqlite-version'),
  editor: document.querySelector('#editor'),
  schemaRoot: document.querySelector('#schema-root'),
  resultsRoot: document.querySelector('#results-root'),
  logRoot: document.querySelector('#log-root'),
  maxRows: document.querySelector('#max-rows'),
  runCurrent: document.querySelector('#run-current'),
  runAll: document.querySelector('#run-all'),
  loadSample: document.querySelector('#load-sample'),
  resetDb: document.querySelector('#reset-db'),
  importDb: document.querySelector('#import-db'),
  exportDb: document.querySelector('#export-db'),
  refreshSchema: document.querySelector('#refresh-schema'),
  clearResults: document.querySelector('#clear-results'),
  clearLog: document.querySelector('#clear-log'),
  importFile: document.querySelector('#import-file'),
};

boot().catch((error) => {
  setStatus('Boot failed');
  appendLog('error', error.message);
  renderFatal(error);
});

function renderFatal(error) {
  elements.resultsRoot.replaceChildren(makeMessage(error.message, 'error'));
}

async function boot() {
  wireEvents();
  setBusy(true, 'Loading Go/Wasm…');
  go = await loadGoBridge();

  setBusy(true, 'Loading SQLite worker…');
  appState = await db.call('init');
  hydrateEditor();
  applyState(appState);
  appendLog('info', `SQLite ${appState.version} ready.`);
  if (!appState.opfsAvailable) {
    appendLog('warn', 'OPFS is unavailable in this context. The app is using an in-memory database.');
  }
  await refreshSchema();
  setBusy(false, 'Ready');
}

function hydrateEditor() {
  const persisted = localStorage.getItem('sqlide.editor');
  elements.editor.value = persisted?.trim() ? persisted : go.starterSQL();
}

function wireEvents() {
  elements.runCurrent.addEventListener('click', () => runCurrentStatement());
  elements.runAll.addEventListener('click', () => runAllStatements());
  elements.loadSample.addEventListener('click', () => {
    elements.editor.value = go ? go.starterSQL() : elements.editor.value;
    persistEditor();
  });
  elements.resetDb.addEventListener('click', () => resetDatabase());
  elements.importDb.addEventListener('click', () => elements.importFile.click());
  elements.exportDb.addEventListener('click', () => exportDatabase());
  elements.refreshSchema.addEventListener('click', () => refreshSchema());
  elements.clearResults.addEventListener('click', () => clearResults());
  elements.clearLog.addEventListener('click', () => {
    elements.logRoot.replaceChildren();
  });
  elements.importFile.addEventListener('change', (event) => importDatabase(event));
  elements.editor.addEventListener('input', persistEditor);
  elements.editor.addEventListener('keydown', (event) => {
    const isRunKey = event.key === 'Enter' && (event.metaKey || event.ctrlKey);
    if (!isRunKey) return;
    event.preventDefault();
    if (event.shiftKey) {
      runAllStatements();
    } else {
      runCurrentStatement();
    }
  });
}

function persistEditor() {
  localStorage.setItem('sqlide.editor', elements.editor.value);
}

function setStatus(message) {
  elements.statusText.textContent = message;
}

function setBusy(nextBusy, label) {
  busy = nextBusy;
  setStatus(label);
  for (const button of document.querySelectorAll('button')) {
    button.disabled = nextBusy;
  }
  elements.maxRows.disabled = nextBusy;
}

function applyState(state) {
  appState = state;
  elements.storageText.textContent = state.persistent
    ? `${state.storage} persisted`
    : `${state.storage} scratch`;
  elements.dbPath.textContent = state.path;
  elements.sqliteVersion.textContent = state.version;
}

function maxRowsValue() {
  const parsed = Number.parseInt(elements.maxRows.value, 10);
  if (!Number.isFinite(parsed)) return 250;
  return Math.min(Math.max(parsed, 10), 5000);
}

function currentSelectionText() {
  const { selectionStart, selectionEnd, value } = elements.editor;
  return value.slice(selectionStart, selectionEnd);
}

function selectedStatements() {
  const selection = currentSelectionText();
  if (selection.trim()) {
    const statements = go.splitScript(selection);
    return statements.length > 0 ? statements : [{ text: selection.trim(), kind: 'selection' }];
  }

  const statement = go.pickStatement(
    elements.editor.value,
    elements.editor.selectionStart,
    elements.editor.selectionEnd,
  );
  return statement ? [statement] : [];
}

async function runCurrentStatement() {
  await runStatements(selectedStatements());
}

async function runAllStatements() {
  await runStatements(go.splitScript(elements.editor.value));
}

async function runStatements(statements) {
  if (busy) return;
  const runnable = statements.filter((statement) => statement?.text?.trim());
  if (runnable.length === 0) {
    appendLog('warn', 'Nothing to run.');
    return;
  }

  setBusy(true, `Running ${runnable.length} statement${runnable.length === 1 ? '' : 's'}…`);
  clearResults();

  const cards = [];
  try {
    for (const statement of runnable) {
      const result = await db.call('exec', {
        sql: statement.text,
        maxRows: maxRowsValue(),
      });
      cards.push(renderResultCard(statement, result));
      appendLog(
        'info',
        `${statement.kind || 'sql'} executed in ${result.durationMs.toFixed(1)} ms.`,
      );
    }
    elements.resultsRoot.replaceChildren(...cards);
    await refreshSchema();
    setBusy(false, 'Ready');
  } catch (error) {
    cards.push(renderErrorCard(error));
    elements.resultsRoot.replaceChildren(...cards);
    appendLog('error', error.message);
    await refreshSchema().catch(() => {});
    setBusy(false, 'Ready');
  }
}

async function refreshSchema() {
  const schema = await db.call('schema');
  renderSchema(schema);
}

function renderSchema(schema) {
  const sections = [];

  const addSection = (title, items, itemRenderer) => {
    const section = document.createElement('section');
    section.className = 'schema-section';

    const heading = document.createElement('h3');
    heading.textContent = `${title} (${items.length})`;
    section.appendChild(heading);

    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'None';
      section.appendChild(empty);
      sections.push(section);
      return;
    }

    for (const item of items) {
      section.appendChild(itemRenderer(item));
    }
    sections.push(section);
  };

  addSection('Tables', schema.tables, (table) => {
    const wrapper = document.createElement('details');
    wrapper.className = 'schema-item';

    const summary = document.createElement('summary');
    summary.innerHTML = `<strong>${escapeHtml(table.name)}</strong>`;
    wrapper.appendChild(summary);

    const actions = document.createElement('div');
    actions.className = 'schema-actions';

    const queryButton = document.createElement('button');
    queryButton.className = 'ghost mini';
    queryButton.textContent = 'SELECT *';
    queryButton.addEventListener('click', () => {
      insertIntoEditor(`select * from "${table.name.replace(/"/g, '""')}" limit 100;\n`);
    });
    actions.appendChild(queryButton);
    wrapper.appendChild(actions);

    if (Array.isArray(table.columns) && table.columns.length > 0) {
      const list = document.createElement('ul');
      list.className = 'column-list';
      for (const column of table.columns) {
        const item = document.createElement('li');
        const nullability = column.notnull ? 'not null' : 'nullable';
        const pk = column.pk ? ' pk' : '';
        item.textContent = `${column.name} · ${column.type || 'any'} · ${nullability}${pk}`;
        list.appendChild(item);
      }
      wrapper.appendChild(list);
    }

    if (table.sql) {
      const sql = document.createElement('pre');
      sql.textContent = table.sql;
      wrapper.appendChild(sql);
    }
    return wrapper;
  });

  addSection('Views', schema.views, (view) => makeSchemaLeaf(view.name, view.sql));
  addSection('Indexes', schema.indexes, (index) =>
    makeSchemaLeaf(index.name, index.sql || `on ${index.tableName}`),
  );
  addSection('Triggers', schema.triggers, (trigger) =>
    makeSchemaLeaf(trigger.name, trigger.sql || `on ${trigger.tableName}`),
  );

  elements.schemaRoot.replaceChildren(...sections);
}

function makeSchemaLeaf(name, sql) {
  const wrapper = document.createElement('details');
  wrapper.className = 'schema-item';

  const summary = document.createElement('summary');
  summary.innerHTML = `<strong>${escapeHtml(name)}</strong>`;
  wrapper.appendChild(summary);

  const body = document.createElement('pre');
  body.textContent = sql || '(no SQL available)';
  wrapper.appendChild(body);
  return wrapper;
}

function renderResultCard(statement, result) {
  const card = document.createElement('article');
  card.className = 'result-card';

  const header = document.createElement('div');
  header.className = 'result-header';

  const title = document.createElement('div');
  title.className = 'result-title';
  title.innerHTML = `<strong>${escapeHtml(statement.kind || 'statement')}</strong> <span>${result.durationMs.toFixed(1)} ms</span>`;
  header.appendChild(title);

  const meta = document.createElement('div');
  meta.className = 'result-meta';
  meta.textContent = result.hasResultSet
    ? `${result.rowCount} row${result.rowCount === 1 ? '' : 's'}${result.truncated ? ' (truncated)' : ''}`
    : `${result.rowsAffected} change${result.rowsAffected === 1 ? '' : 's'}`;
  header.appendChild(meta);

  card.appendChild(header);

  const sql = document.createElement('pre');
  sql.className = 'statement-sql';
  sql.textContent = statement.text;
  card.appendChild(sql);

  if (!result.hasResultSet) {
    card.appendChild(makeMessage('Statement executed.', 'success'));
    return card;
  }

  if (result.rows.length === 0) {
    card.appendChild(makeMessage('Query returned zero rows.', 'muted'));
    return card;
  }

  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const column of result.columnNames) {
    const th = document.createElement('th');
    th.textContent = column;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const row of result.rows) {
    const tr = document.createElement('tr');
    for (const column of result.columnNames) {
      const td = document.createElement('td');
      td.textContent = formatCell(row[column]);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  tableWrap.appendChild(table);
  card.appendChild(tableWrap);

  if (result.truncated) {
    card.appendChild(makeMessage(`Showing the first ${result.rowCount} rows only.`, 'warn'));
  }
  return card;
}

function renderErrorCard(error) {
  const card = document.createElement('article');
  card.className = 'result-card error-card';
  const header = document.createElement('div');
  header.className = 'result-header';
  header.innerHTML = `<div class="result-title"><strong>${escapeHtml(error.name || 'Error')}</strong></div>`;
  card.appendChild(header);
  card.appendChild(makeMessage(error.message || 'Unknown error', 'error'));
  if (error.stack) {
    const stack = document.createElement('pre');
    stack.className = 'statement-sql';
    stack.textContent = error.stack;
    card.appendChild(stack);
  }
  return card;
}

async function resetDatabase() {
  if (busy) return;
  if (!window.confirm('Reset the current database? This clears the persisted OPFS database when OPFS is active.')) {
    return;
  }
  try {
    setBusy(true, 'Resetting database…');
    const state = await db.call('reset');
    applyState(state);
    clearResults();
    appendLog('warn', 'Database reset.');
    await refreshSchema();
    setBusy(false, 'Ready');
  } catch (error) {
    appendLog('error', error.message);
    setBusy(false, 'Ready');
  }
}

async function exportDatabase() {
  if (busy) return;
  try {
    setBusy(true, 'Exporting database…');
    const result = await db.call('export');
    const blob = new Blob([result.buffer], { type: result.mimeType });
    downloadBlob(blob, result.filename || 'sqlide.sqlite3');
    appendLog('info', `Database exported to ${result.filename || 'sqlide.sqlite3'}.`);
    setBusy(false, 'Ready');
  } catch (error) {
    appendLog('error', error.message);
    setBusy(false, 'Ready');
  }
}

async function importDatabase(event) {
  const file = event.target.files?.[0];
  if (!file || busy) return;

  try {
    setBusy(true, `Importing ${file.name}…`);
    const buffer = await file.arrayBuffer();
    const state = await db.call('import', { buffer, name: file.name }, [buffer]);
    applyState(state);
    clearResults();
    appendLog('info', `Imported ${file.name}.`);
    await refreshSchema();
    setBusy(false, 'Ready');
  } catch (error) {
    appendLog('error', error.message);
    setBusy(false, 'Ready');
  } finally {
    event.target.value = '';
  }
}

function clearResults() {
  elements.resultsRoot.replaceChildren(makeMessage('Run a statement to see output.', 'muted'));
}

function appendLog(level, message) {
  const entry = document.createElement('div');
  entry.className = `log-entry ${level}`;
  const timestamp = new Date().toLocaleTimeString();
  entry.innerHTML = `<span class="log-time">${escapeHtml(timestamp)}</span><span class="log-level">${escapeHtml(level)}</span><span class="log-message">${escapeHtml(message)}</span>`;
  elements.logRoot.prepend(entry);

  while (elements.logRoot.childElementCount > 100) {
    elements.logRoot.lastElementChild?.remove();
  }
}

function makeMessage(text, kind) {
  const div = document.createElement('div');
  div.className = `inline-message ${kind}`;
  div.textContent = text;
  return div;
}

function insertIntoEditor(sql) {
  const textarea = elements.editor;
  const { selectionStart, selectionEnd, value } = textarea;
  const nextValue = `${value.slice(0, selectionStart)}${sql}${value.slice(selectionEnd)}`;
  textarea.value = nextValue;
  textarea.focus();
  const cursor = selectionStart + sql.length;
  textarea.setSelectionRange(cursor, cursor);
  persistEditor();
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatCell(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (value instanceof Uint8Array) {
    const preview = Array.from(value.slice(0, 16))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join(' ');
    return value.length > 16 ? `${preview} … (${value.length} bytes)` : `${preview} (${value.length} bytes)`;
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
