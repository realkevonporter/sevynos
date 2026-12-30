// SevynOS expo-sqlite: real per-app persisted relational store.
//
// Supported SQL (anything else throws loud, never silently dropped):
// CREATE/DROP TABLE (declared PRIMARY KEY / UNIQUE / NOT NULL /
// DEFAULT literal; a column named `id` is the primary key when no
// other PK is declared — the long-standing SevynOS model, now
// enforced), CREATE [UNIQUE] INDEX, ALTER TABLE ADD/RENAME/DROP
// COLUMN and RENAME TO, INSERT [OR REPLACE/IGNORE/ABORT] incl.
// multi-row VALUES, DEFAULT VALUES, ON CONFLICT DO NOTHING/UPDATE,
// RETURNING; SELECT with WHERE (=/!=/</>/<=/>=, AND/OR/NOT, parens,
// IN, LIKE, BETWEEN, IS [NOT] NULL), DISTINCT, aggregates
// (COUNT/SUM/AVG/MIN/MAX), GROUP BY/HAVING, ORDER BY (multi-col),
// LIMIT/OFFSET; UPDATE/DELETE with RETURNING; PRAGMA user_version /
// application_id / table_info / index_list / integrity_check /
// journal_mode / foreign_keys; BEGIN/COMMIT/ROLLBACK/SAVEPOINT.
//
// Correctness rules: a duplicate PK/UNIQUE insert throws a UNIQUE
// constraint error (it used to silently push a duplicate row);
// INSERT OR IGNORE that ignores reports changes:0 and leaves
// lastInsertRowId untouched; statements are atomic (a failing
// multi-row INSERT / UPDATE rolls itself back); transactions defer
// persistence until COMMIT and ROLLBACK restores the snapshot, so
// BEGIN..ROLLBACK via execAsync is real, not a no-op. Named bind
// params ($name / :name / @name, object argument) and ?NNN work
// alongside positional ?. JOIN, foreign keys, CHECK, triggers,
// views, subqueries and expression SELECTs are unsupported and
// throw. Persistence is one JSON file per database via the host
// app-file verbs; off-host the store is in-memory for the process
// (warned once) and reopening the same name shares one connection.
"use strict";
const { warnUnsupported } = require("./unsupported.js");

let React = null;
try {
  React = require("react");
} catch {
  React = null; // Node test harness: provider needs the bundle's React.
}

function host() {
  return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : null;
}
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
function sqlError(message, code) {
  const error = new Error("expo-sqlite: " + message);
  if (code) error.code = code;
  return error;
}
function unsupportedSql(statement) {
  return sqlError(
    "unsupported SQL (loud, not dropped): " + String(statement).slice(0, 120),
    "ERR_SEVYNOS_UNSUPPORTED",
  );
}

// --- bind parameters -------------------------------------------------
// Expo shapes: runAsync(sql, a, b), runAsync(sql, [a, b]) and
// runAsync(sql, { $name: a }). A single plain-object argument is the
// named-parameter map; a single array is the positional list.
function normalizeParams(args) {
  if (args.length === 1 && Array.isArray(args[0]))
    return { positional: args[0].slice(), named: null };
  if (
    args.length === 1 &&
    args[0] &&
    typeof args[0] === "object" &&
    !(args[0] instanceof Uint8Array)
  )
    return { positional: [], named: args[0] };
  return { positional: args.slice(), named: null };
}
function bindValue(value, what) {
  if (value === undefined)
    throw sqlError("bind parameter " + what + " is undefined; use null for SQL NULL");
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return { __sevynBlob: Array.from(value) };
  if (value !== null && typeof value === "object")
    throw sqlError(
      "bind parameter " + what + " is not a SQLite value (string/number/null/blob)",
    );
  return value;
}
function makeBinder(params) {
  let next = 0;
  return {
    // Resolve one placeholder token ("?", "?3", "$name", ":name", "@name").
    resolve(token) {
      if (token === "?") {
        if (next >= params.positional.length)
          throw sqlError("not enough bind parameters for statement");
        return bindValue(params.positional[next++], "?" + next);
      }
      const numbered = token.match(/^\?(\d+)$/);
      if (numbered) {
        const index = parseInt(numbered[1], 10) - 1;
        if (index < 0 || index >= params.positional.length)
          throw sqlError("bind parameter " + token + " has no value");
        next = Math.max(next, index + 1);
        return bindValue(params.positional[index], token);
      }
      const name = token.slice(1);
      const named = params.named || {};
      if (Object.prototype.hasOwnProperty.call(named, token))
        return bindValue(named[token], token);
      if (Object.prototype.hasOwnProperty.call(named, name))
        return bindValue(named[name], token);
      throw sqlError("named bind parameter " + token + " has no value");
    },
  };
}

// --- lexical helpers -------------------------------------------------
function splitTop(s, sep) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      cur += c;
      if (c === quote) {
        if (s[i + 1] === quote) {
          cur += s[++i];
        } else quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === sep && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function unquoteIdent(token) {
  const t = String(token).trim();
  const m = t.match(/^(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][\w$]*))$/);
  if (!m) throw sqlError("unsupported identifier " + t);
  return m[1] || m[2] || m[3] || m[4];
}
const IDENT =
  String.raw`(?:"[^"]+"|` + "`[^`]+`" + String.raw`|\[[^\]]+\]|[A-Za-z_][\w$]*)`;

// A literal / placeholder token -> bound value. Column references are
// handled by callers that allow them.
function literalValue(token, binder) {
  const t = String(token).trim();
  if (/^(\?(\d+)?|[$:@][A-Za-z_][\w]*)$/.test(t)) return binder.resolve(t);
  if (/^'([\s\S]*)'$/.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+$/.test(t)) return parseInt(t, 10);
  if (/^-?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/.test(t)) return parseFloat(t);
  if (/^null$/i.test(t)) return null;
  if (/^true$/i.test(t)) return 1;
  if (/^false$/i.test(t)) return 0;
  if (/^x'([0-9a-fA-F]*)'$/.test(t)) {
    const hex = t.slice(2, -1);
    const bytes = [];
    for (let i = 0; i + 1 < hex.length; i += 2)
      bytes.push(parseInt(hex.slice(i, i + 2), 16));
    return { __sevynBlob: bytes };
  }
  throw sqlError("unsupported value " + t);
}
function isLiteralToken(token) {
  const t = String(token).trim();
  return (
    /^(\?(\d+)?|[$:@][A-Za-z_][\w]*)$/.test(t) ||
    /^'[\s\S]*'$/.test(t) ||
    /^-?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/.test(t) ||
    /^(null|true|false)$/i.test(t) ||
    /^x'[0-9a-fA-F]*'$/i.test(t)
  );
}
function outputValue(value) {
  if (value && typeof value === "object" && Array.isArray(value.__sevynBlob))
    return new Uint8Array(value.__sevynBlob);
  return value === undefined ? null : value;
}
function valuesEqual(a, b) {
  if (a && b && typeof a === "object" && typeof b === "object")
    return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}
// SQLite comparison: NULL is unknown; numbers sort before text.
function compareValues(a, b) {
  if (a == null || b == null) return null;
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}
function applyAffinity(value, colDef) {
  if (value == null || !colDef || typeof value === "object") return value;
  const type = String(colDef.type || "").toUpperCase();
  if (type.includes("INT")) {
    if (typeof value === "string" && /^-?\d+$/.test(value.trim()))
      return parseInt(value, 10);
    if (typeof value === "number" && Number.isInteger(value)) return value;
    return value;
  }
  if (/(REAL|FLOA|DOUB)/.test(type)) {
    if (typeof value === "string" && /^-?(\d+\.\d*|\.\d+|\d+)$/.test(value.trim()))
      return parseFloat(value);
    return value;
  }
  if (/(CHAR|CLOB|TEXT)/.test(type) && typeof value === "number") return String(value);
  return value;
}

// --- schema ----------------------------------------------------------
function normalizeTable(table) {
  table.cols = table.cols || [];
  table.rows = table.rows || [];
  table.seq = table.seq || 0;
  table.colDefs = table.colDefs || {};
  for (const col of table.cols)
    if (!table.colDefs[col]) table.colDefs[col] = { type: "" };
  if (!Array.isArray(table.pk)) table.pk = table.cols.includes("id") ? ["id"] : [];
  table.uniques = table.uniques || [];
  table.indexes = table.indexes || [];
  let maxRowid = 0;
  for (const row of table.rows) {
    if (typeof row.__rowid !== "number") row.__rowid = ++maxRowid;
    else maxRowid = Math.max(maxRowid, row.__rowid);
    for (const col of table.cols) if (!(col in row)) row[col] = null;
  }
  table.rowidSeq = Math.max(table.rowidSeq || 0, maxRowid);
  for (const row of table.rows)
    if (typeof row.id === "number") table.seq = Math.max(table.seq, row.id);
  return table;
}
function normalizeDb(db) {
  if (!db || typeof db !== "object") db = {};
  db.tables = db.tables || {};
  db.userVersion = db.userVersion || 0;
  db.applicationId = db.applicationId || 0;
  db.lastInsertRowId = db.lastInsertRowId || 0;
  for (const name of Object.keys(db.tables)) normalizeTable(db.tables[name]);
  return db;
}
function getTable(db, name) {
  const table = db.tables[name];
  if (!table) throw sqlError("no such table: " + name);
  return table;
}
function requireColumn(table, tableName, col) {
  if (col !== "rowid" && !table.cols.includes(col))
    throw sqlError("no such column: " + col + " (table " + tableName + ")");
}
function uniqueSets(table) {
  const sets = [];
  if (table.pk.length) sets.push(table.pk);
  for (const unique of table.uniques) sets.push(unique);
  for (const index of table.indexes) if (index.unique) sets.push(index.cols);
  return sets;
}
function rowConflicts(table, candidate, ignoreRow) {
  const conflicts = [];
  for (const cols of uniqueSets(table)) {
    if (cols.some((col) => candidate[col] == null)) continue;
    const hit = table.rows.find(
      (row) =>
        row !== ignoreRow && cols.every((col) => valuesEqual(row[col], candidate[col])),
    );
    if (hit) conflicts.push({ cols, row: hit });
  }
  return conflicts;
}
function checkRowConstraints(tableName, table, row) {
  for (const col of table.cols) {
    const def = table.colDefs[col] || {};
    if (row[col] == null && (def.notNull || table.pk.includes(col)))
      throw sqlError(
        "NOT NULL constraint failed: " + tableName + "." + col,
        "SQLITE_CONSTRAINT_NOTNULL",
      );
  }
}
function defaultFor(def) {
  if (!def || !def.default) return null;
  const d = def.default;
  if (d.kind === "literal") return clone(d.value);
  const now = new Date();
  if (d.kind === "current_timestamp")
    return now.toISOString().replace("T", " ").slice(0, 19);
  if (d.kind === "current_date") return now.toISOString().slice(0, 10);
  if (d.kind === "current_time") return now.toISOString().slice(11, 19);
  return null;
}
function parseDefault(rest, statement) {
  const m = rest.match(
    /\bDEFAULT\s+(\([^()]*\)|'[^']*'|-?[\d.]+|NULL|TRUE|FALSE|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME)/i,
  );
  if (!m) {
    if (/\bDEFAULT\b/i.test(rest)) throw unsupportedSql(statement);
    return null;
  }
  let token = m[1].trim();
  if (/^CURRENT_/i.test(token)) return { kind: token.toLowerCase() };
  if (token.startsWith("(")) token = token.slice(1, -1).trim();
  if (!isLiteralToken(token) || /^[?:$@]/.test(token)) throw unsupportedSql(statement);
  return { kind: "literal", value: literalValue(token, null) };
}
function parseCreateTable(db, statement, ifNotExists, name, body) {
  if (db.tables[name]) {
    if (ifNotExists) return { changes: 0, lastInsertRowId: 0, rows: [] };
    throw sqlError("table " + name + " already exists");
  }
  if (/\bWITHOUT\s+ROWID\b/i.test(statement) || /\bSTRICT\b/i.test(statement))
    throw unsupportedSql(statement);
  const cols = [];
  const colDefs = {};
  const uniques = [];
  let pk = [];
  for (const part of splitTop(body, ",")) {
    const tablePk = part.match(
      new RegExp(String.raw`^PRIMARY\s+KEY\s*\(([^)]*)\)$`, "i"),
    );
    const tableUnique = part.match(/^UNIQUE\s*\(([^)]*)\)$/i);
    if (tablePk) {
      if (pk.length) throw sqlError("table " + name + " has more than one primary key");
      pk = splitTop(tablePk[1], ",").map(unquoteIdent);
      continue;
    }
    if (tableUnique) {
      uniques.push(splitTop(tableUnique[1], ",").map(unquoteIdent));
      continue;
    }
    if (/^(FOREIGN\s+KEY|CHECK|CONSTRAINT)\b/i.test(part))
      throw unsupportedSql(statement + " -- foreign keys / CHECK are not supported");
    const colMatch = part.match(new RegExp("^(" + IDENT + String.raw`)\s*([\s\S]*)$`));
    if (!colMatch) throw unsupportedSql(statement);
    const col = unquoteIdent(colMatch[1]);
    const rest = colMatch[2] || "";
    if (/\b(REFERENCES|CHECK|GENERATED|COLLATE)\b/i.test(rest))
      throw unsupportedSql(
        statement + " -- REFERENCES / CHECK / GENERATED / COLLATE are not supported",
      );
    if (cols.includes(col)) throw sqlError("duplicate column name: " + col);
    const typeMatch = rest.match(
      /^([A-Za-z]+(?:\s+[A-Za-z]+)?(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)?/,
    );
    const def = {
      type: typeMatch && typeMatch[1] ? typeMatch[1].trim() : "",
      notNull: /\bNOT\s+NULL\b/i.test(rest),
      default: parseDefault(rest, statement),
    };
    if (/\bPRIMARY\s+KEY\b/i.test(rest)) {
      if (pk.length) throw sqlError("table " + name + " has more than one primary key");
      pk = [col];
      def.notNull = true;
    }
    if (/\bUNIQUE\b/i.test(rest)) uniques.push([col]);
    cols.push(col);
    colDefs[col] = def;
  }
  if (!cols.length) throw unsupportedSql(statement);
  // SevynOS model (documented in the header): `id` is the PK when no
  // other PK is declared, so duplicate ids are constraint errors,
  // not silently duplicated rows.
  if (!pk.length && cols.includes("id")) {
    pk = ["id"];
    colDefs.id.notNull = true;
  }
  for (const col of pk.concat(...uniques))
    if (!cols.includes(col)) throw sqlError("no such column: " + col);
  db.tables[name] = normalizeTable({
    cols,
    colDefs,
    pk,
    uniques,
    indexes: [],
    rows: [],
    seq: 0,
    rowidSeq: 0,
  });
  return { changes: 0, lastInsertRowId: 0, rows: [] };
}

// --- WHERE expression ------------------------------------------------
// Parsed once into an AST with bind params resolved in textual
// order, then evaluated per row. Tri-state logic: comparisons with
// NULL are unknown (null), WHERE keeps only true.
function tokenizeWhere(source) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    let m;
    if (/^\s/.test(rest)) {
      i++;
    } else if ((m = rest.match(/^'([^']|'')*'/))) {
      tokens.push({ kind: "literal", text: m[0] });
      i += m[0].length;
    } else if ((m = rest.match(/^(\?(\d+)?|[$:@][A-Za-z_][\w]*)/))) {
      tokens.push({ kind: "literal", text: m[0] });
      i += m[0].length;
    } else if ((m = rest.match(/^-?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?/))) {
      tokens.push({ kind: "literal", text: m[0] });
      i += m[0].length;
    } else if ((m = rest.match(/^(<=|>=|!=|<>|=|<|>)/))) {
      tokens.push({ kind: "op", text: m[0] });
      i += m[0].length;
    } else if ((m = rest.match(/^[(),]/))) {
      tokens.push({ kind: m[0], text: m[0] });
      i += 1;
    } else if (
      (m = rest.match(new RegExp("^(" + IDENT + String.raw`)(?:\.(` + IDENT + "))?")))
    ) {
      const word = unquoteIdent(m[2] || m[1]);
      if (!m[2] && /^(AND|OR|NOT|IN|LIKE|BETWEEN|IS|NULL|ESCAPE|TRUE|FALSE)$/i.test(word))
        tokens.push({ kind: word.toUpperCase(), text: word });
      else tokens.push({ kind: "column", text: word });
      i += m[0].length;
    } else {
      throw sqlError("unsupported WHERE near: " + rest.slice(0, 40));
    }
  }
  return tokens;
}
function parseWhere(source, table, tableName, binder) {
  if (!source || !source.trim()) return null;
  const tokens = tokenizeWhere(source);
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (kind) => {
    if (tokens[pos] && tokens[pos].kind === kind) return tokens[pos++];
    return null;
  };
  const expect = (kind) => {
    const token = take(kind);
    if (!token) throw sqlError("unsupported WHERE: " + source.slice(0, 80));
    return token;
  };
  function operand() {
    const token = tokens[pos++];
    if (!token) throw sqlError("unsupported WHERE: " + source.slice(0, 80));
    if (token.kind === "literal")
      return { kind: "value", value: literalValue(token.text, binder) };
    if (token.kind === "NULL") return { kind: "value", value: null };
    if (token.kind === "TRUE") return { kind: "value", value: 1 };
    if (token.kind === "FALSE") return { kind: "value", value: 0 };
    if (token.kind === "column") {
      requireColumn(table, tableName, token.text);
      return { kind: "column", name: token.text };
    }
    throw sqlError("unsupported WHERE: " + source.slice(0, 80));
  }
  function primary() {
    if (take("(")) {
      const inner = orExpr();
      expect(")");
      return inner;
    }
    const left = operand();
    if (take("IS")) {
      const negated = !!take("NOT");
      expect("NULL");
      return { kind: "isnull", left, negated };
    }
    let negated = false;
    if (peek() && peek().kind === "NOT") {
      pos++;
      negated = true;
    }
    if (take("IN")) {
      expect("(");
      if (peek() && peek().kind === "column" && /^select$/i.test(peek().text))
        throw sqlError("unsupported WHERE: IN (SELECT ...) subqueries are not supported");
      const values = [];
      if (!take(")")) {
        for (;;) {
          const item = operand();
          if (item.kind !== "value")
            throw sqlError("unsupported WHERE: IN list takes literal/parameter values");
          values.push(item.value);
          if (take(")")) break;
          expect(",");
        }
      }
      return { kind: "in", left, values, negated };
    }
    if (take("LIKE")) {
      const pattern = operand();
      let escape = null;
      if (take("ESCAPE")) {
        const esc = operand();
        if (
          esc.kind !== "value" ||
          typeof esc.value !== "string" ||
          esc.value.length !== 1
        )
          throw sqlError("unsupported WHERE: LIKE ESCAPE needs a one-character string");
        escape = esc.value;
      }
      return { kind: "like", left, pattern, escape, negated };
    }
    if (take("BETWEEN")) {
      const low = operand();
      expect("AND");
      const high = operand();
      return { kind: "between", left, low, high, negated };
    }
    if (negated) throw sqlError("unsupported WHERE: " + source.slice(0, 80));
    const op = take("op");
    if (!op) throw sqlError("unsupported WHERE: " + source.slice(0, 80));
    const right = operand();
    return { kind: "compare", left, op: op.text, right };
  }
  function notExpr() {
    if (take("NOT")) return { kind: "not", expr: notExpr() };
    return primary();
  }
  function andExpr() {
    let expr = notExpr();
    while (take("AND")) expr = { kind: "and", left: expr, right: notExpr() };
    return expr;
  }
  function orExpr() {
    let expr = andExpr();
    while (take("OR")) expr = { kind: "or", left: expr, right: andExpr() };
    return expr;
  }
  const ast = orExpr();
  if (pos !== tokens.length) throw sqlError("unsupported WHERE: " + source.slice(0, 80));
  return ast;
}
function operandValue(operand, row, table) {
  if (operand.kind === "value") return operand.value;
  if (operand.name === "rowid") return row.__rowid;
  return row[operand.name] === undefined ? null : row[operand.name];
}
function evalWhere(ast, row, table) {
  if (!ast) return true;
  switch (ast.kind) {
    case "and": {
      const a = evalWhere(ast.left, row, table);
      const b = evalWhere(ast.right, row, table);
      if (a === false || b === false) return false;
      return a === true && b === true ? true : null;
    }
    case "or": {
      const a = evalWhere(ast.left, row, table);
      const b = evalWhere(ast.right, row, table);
      if (a === true || b === true) return true;
      return a === false && b === false ? false : null;
    }
    case "not": {
      const value = evalWhere(ast.expr, row, table);
      return value === null ? null : !value;
    }
    case "isnull": {
      const isNull = operandValue(ast.left, row, table) == null;
      return ast.negated ? !isNull : isNull;
    }
    case "in": {
      const value = operandValue(ast.left, row, table);
      if (value == null) return null;
      const found = ast.values.some((item) => valuesEqual(value, item));
      return ast.negated ? !found : found;
    }
    case "like": {
      const value = operandValue(ast.left, row, table);
      const pattern = operandValue(ast.pattern, row, table);
      if (value == null || pattern == null) return null;
      let regex = "^";
      const text = String(pattern);
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (ast.escape && c === ast.escape && i + 1 < text.length) {
          regex += text[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        } else if (c === "%") regex += "[\\s\\S]*";
        else if (c === "_") regex += "[\\s\\S]";
        else regex += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
      const matched = new RegExp(regex + "$", "i").test(String(value));
      return ast.negated ? !matched : matched;
    }
    case "between": {
      const value = operandValue(ast.left, row, table);
      const low = compareValues(value, operandValue(ast.low, row, table));
      const high = compareValues(value, operandValue(ast.high, row, table));
      if (low === null || high === null) return null;
      const inside = low >= 0 && high <= 0;
      return ast.negated ? !inside : inside;
    }
    case "compare": {
      let a = operandValue(ast.left, row, table);
      let b = operandValue(ast.right, row, table);
      // Column affinity applies to the other operand (SQLite rule).
      if (ast.left.kind === "column" && ast.right.kind === "value")
        b = applyAffinity(b, table.colDefs[ast.left.name]);
      if (ast.right.kind === "column" && ast.left.kind === "value")
        a = applyAffinity(a, table.colDefs[ast.right.name]);
      const cmp = compareValues(a, b);
      if (cmp === null) return null;
      switch (ast.op) {
        case "=":
          return cmp === 0;
        case "!=":
        case "<>":
          return cmp !== 0;
        case "<":
          return cmp < 0;
        case ">":
          return cmp > 0;
        case "<=":
          return cmp <= 0;
        case ">=":
          return cmp >= 0;
      }
      return null;
    }
  }
  return null;
}

// --- SELECT ----------------------------------------------------------
function projectRow(table, row, selectList, statement) {
  const out = {};
  for (const item of selectList) {
    const trimmed = item.trim();
    if (trimmed === "*" || /^[A-Za-z_][\w$]*\.\*$/.test(trimmed)) {
      for (const col of table.cols) out[col] = outputValue(row[col]);
      continue;
    }
    const aliased = trimmed.match(
      new RegExp(
        "^(" +
          IDENT +
          String.raw`(?:\.` +
          IDENT +
          String.raw`)?)(?:\s+(?:AS\s+)?(` +
          IDENT +
          "))?$",
        "i",
      ),
    );
    if (aliased && !/^(count|sum|avg|min|max)$/i.test(aliased[1])) {
      const col = unquoteIdent(aliased[1].split(".").pop());
      requireColumn(table, "select", col);
      out[aliased[2] ? unquoteIdent(aliased[2]) : col] =
        col === "rowid" ? row.__rowid : outputValue(row[col]);
      continue;
    }
    const literal = trimmed.match(
      /^('[^']*'|-?[\d.]+|NULL|TRUE|FALSE)(?:\s+(?:AS\s+)?([A-Za-z_][\w$]*))?$/i,
    );
    if (literal) {
      out[literal[2] || literal[1]] = literalValue(literal[1], null);
      continue;
    }
    throw unsupportedSql(statement + " -- unsupported SELECT expression: " + trimmed);
  }
  return out;
}
function aggregateValue(fn, arg, rows, table, tableName) {
  if (fn === "COUNT" && arg.trim() === "*") return rows.length;
  const distinct = /^DISTINCT\s+/i.test(arg.trim());
  const col = unquoteIdent(arg.trim().replace(/^DISTINCT\s+/i, ""));
  requireColumn(table, tableName, col);
  let values = rows
    .map((row) => (col === "rowid" ? row.__rowid : row[col]))
    .filter((value) => value != null);
  if (distinct)
    values = values.filter(
      (value, index) => values.findIndex((other) => valuesEqual(other, value)) === index,
    );
  if (fn === "COUNT") return values.length;
  if (!values.length) return null;
  if (fn === "SUM" || fn === "AVG") {
    const numeric = values.map((value) => Number(value));
    if (numeric.some((value) => !Number.isFinite(value)))
      throw sqlError(fn + "(" + col + ") over non-numeric values");
    const sum = numeric.reduce((a, b) => a + b, 0);
    return fn === "SUM" ? sum : sum / numeric.length;
  }
  return values.reduce((best, value) =>
    fn === "MIN"
      ? compareValues(value, best) < 0
        ? value
        : best
      : compareValues(value, best) > 0
        ? value
        : best,
  );
}
function parseOrderBy(source, table, tableName, outputKeys) {
  if (!source) return [];
  return splitTop(source, ",").map((item) => {
    const m = item
      .trim()
      .match(new RegExp("^(" + IDENT + String.raw`)(?:\s+(ASC|DESC))?$`, "i"));
    if (!m) throw sqlError("unsupported ORDER BY: " + item);
    const col = unquoteIdent(m[1]);
    if (col !== "rowid" && !table.cols.includes(col) && !outputKeys.includes(col))
      throw sqlError("no such column: " + col + " (table " + tableName + ")");
    return { col, desc: !!(m[2] && /DESC/i.test(m[2])) };
  });
}
function sortRows(rows, orderBy, valueOf) {
  if (!orderBy.length) return rows;
  return rows.slice().sort((a, b) => {
    for (const { col, desc } of orderBy) {
      const av = valueOf(a, col);
      const bv = valueOf(b, col);
      let cmp;
      if (av == null && bv == null) cmp = 0;
      else if (av == null) cmp = -1;
      else if (bv == null) cmp = 1;
      else cmp = compareValues(av, bv) || 0;
      if (cmp) return desc ? -cmp : cmp;
    }
    return 0;
  });
}
function parseLimit(limitToken, offsetToken, binder) {
  let limit = null;
  let offset = 0;
  if (limitToken != null) {
    // LIMIT offset, count form.
    const comma = String(limitToken).split(",");
    if (comma.length === 2) {
      offset = Number(literalValue(comma[0].trim(), binder));
      limit = Number(literalValue(comma[1].trim(), binder));
    } else {
      limit = Number(literalValue(String(limitToken).trim(), binder));
    }
    if (!Number.isFinite(limit)) throw sqlError("LIMIT needs a number");
    if (limit < 0) limit = null; // SQLite: negative LIMIT means no limit.
  }
  if (offsetToken != null) {
    offset = Number(literalValue(String(offsetToken).trim(), binder));
    if (!Number.isFinite(offset) || offset < 0)
      throw sqlError("OFFSET needs a non-negative number");
  }
  return { limit, offset };
}
function runSelect(db, statement, binder) {
  // SELECT without FROM: literals / parameters only.
  const noFrom = statement.match(/^SELECT\s+([\s\S]+)$/i);
  if (noFrom && !/\bFROM\b/i.test(statement)) {
    const items = splitTop(noFrom[1], ",");
    const row = {};
    for (const item of items) {
      const m = item.trim().match(/^([\s\S]+?)(?:\s+(?:AS\s+)?([A-Za-z_][\w$]*))?$/i);
      if (!m || !isLiteralToken(m[1].trim())) throw unsupportedSql(statement);
      row[m[2] || m[1].trim()] = outputValue(literalValue(m[1].trim(), binder));
    }
    return { changes: 0, lastInsertRowId: 0, rows: [row] };
  }
  const m = statement.match(
    new RegExp(
      String.raw`^SELECT\s+(DISTINCT\s+)?([\s\S]+?)\s+FROM\s+(` +
        IDENT +
        String.raw`)(?:\s+(?:AS\s+)?[A-Za-z_][\w$]*)?(?:\s+WHERE\s+([\s\S]+?))?(?:\s+GROUP\s+BY\s+([\s\S]+?))?(?:\s+HAVING\s+([\s\S]+?))?(?:\s+ORDER\s+BY\s+([\s\S]+?))?(?:\s+LIMIT\s+([\d?][\w$?:@]*(?:\s*,\s*[\d?][\w$?:@]*)?))?(?:\s+OFFSET\s+([\d?][\w$?:@]*))?$`,
      "i",
    ),
  );
  if (!m) throw unsupportedSql(statement);
  const distinct = !!m[1];
  const tableName = unquoteIdent(m[3]);
  const table = getTable(db, tableName);
  const selectList = splitTop(m[2], ",");
  const whereAst = parseWhere(m[4], table, tableName, binder);
  let rows = table.rows.filter((row) => evalWhere(whereAst, row, table) === true);
  const groupCols = m[5] ? splitTop(m[5], ",").map(unquoteIdent) : null;
  if (groupCols) for (const col of groupCols) requireColumn(table, tableName, col);
  const aggregateItems = selectList.map((item) =>
    item
      .trim()
      .match(
        /^(COUNT|SUM|AVG|MIN|MAX)\s*\(\s*([\s\S]+?)\s*\)(?:\s+(?:AS\s+)?([A-Za-z_][\w$]*))?$/i,
      ),
  );
  const hasAggregate = aggregateItems.some(Boolean);
  let out;
  if (hasAggregate || groupCols) {
    const groups = new Map();
    if (groupCols) {
      for (const row of rows) {
        const key = JSON.stringify(groupCols.map((col) => row[col]));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      }
    } else {
      groups.set("[]", rows);
    }
    // Pre-bind HAVING placeholders once; the clause is re-parsed per
    // group after aggregate substitution and must not re-consume them.
    let havingSource = m[6] || null;
    if (havingSource) {
      havingSource = havingSource.replace(/(\?(\d+)?|[$:@][A-Za-z_][\w]*)/g, (token) => {
        const value = literalValue(token, binder);
        return value == null
          ? "NULL"
          : typeof value === "string"
            ? "'" + value.replace(/'/g, "''") + "'"
            : String(value);
      });
    }
    out = [];
    for (const groupRows of groups.values()) {
      const projected = {};
      selectList.forEach((item, index) => {
        const aggregate = aggregateItems[index];
        if (aggregate) {
          const label =
            aggregate[3] || aggregate[1].toUpperCase() + "(" + aggregate[2].trim() + ")";
          projected[label] = outputValue(
            aggregateValue(
              aggregate[1].toUpperCase(),
              aggregate[2],
              groupRows,
              table,
              tableName,
            ),
          );
          return;
        }
        const col = unquoteIdent(
          item
            .trim()
            .split(/\s+(?:AS\s+)?/i)[0]
            .split(".")
            .pop(),
        );
        if (!groupCols || !groupCols.includes(col))
          throw unsupportedSql(
            statement + " -- SELECT column " + col + " is not grouped or aggregated",
          );
        const alias = item.trim().match(/\s+(?:AS\s+)?([A-Za-z_][\w$]*)$/i);
        projected[alias ? alias[1] : col] = outputValue(
          groupRows.length ? groupRows[0][col] : null,
        );
      });
      if (havingSource) {
        // HAVING over aggregate expressions / group columns, e.g.
        // HAVING COUNT(*) > 1. Evaluate by substituting aggregates.
        const having = havingSource.replace(
          /\b(COUNT|SUM|AVG|MIN|MAX)\s*\(\s*([^)]*?)\s*\)/gi,
          (_all, fn, arg) => {
            const value = aggregateValue(
              fn.toUpperCase(),
              arg,
              groupRows,
              table,
              tableName,
            );
            return value == null ? "NULL" : String(value);
          },
        );
        const havingAst = parseWhere(
          having,
          table,
          tableName,
          makeBinder(normalizeParams([])),
        );
        const representative = groupRows[0] || {};
        if (evalWhere(havingAst, representative, table) !== true) continue;
      }
      out.push(projected);
    }
  } else {
    if (m[6]) throw unsupportedSql(statement + " -- HAVING without GROUP BY/aggregate");
    const pairs = rows.map((row) => ({
      row,
      projected: projectRow(table, row, selectList, statement),
    }));
    const outputKeys = pairs.length ? Object.keys(pairs[0].projected) : [];
    const orderBy = parseOrderBy(m[7], table, tableName, outputKeys);
    out = sortRows(pairs, orderBy, (pair, col) =>
      col === "rowid"
        ? pair.row.__rowid
        : col in pair.projected
          ? pair.projected[col]
          : pair.row[col],
    ).map((pair) => pair.projected);
    const { limit, offset } = parseLimit(m[8], m[9], binder);
    if (distinct) {
      const seen = new Set();
      out = out.filter((row) => {
        const key = JSON.stringify(row);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    out = out.slice(offset, limit == null ? undefined : offset + limit);
    return { changes: 0, lastInsertRowId: 0, rows: out };
  }
  const outputKeys = out.length ? Object.keys(out[0]) : [];
  const orderBy = parseOrderBy(m[7], table, tableName, outputKeys);
  out = sortRows(out, orderBy, (row, col) => row[col]);
  const { limit, offset } = parseLimit(m[8], m[9], binder);
  if (distinct) {
    const seen = new Set();
    out = out.filter((row) => {
      const key = JSON.stringify(row);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  out = out.slice(offset, limit == null ? undefined : offset + limit);
  return { changes: 0, lastInsertRowId: 0, rows: out };
}

// --- INSERT / UPDATE / DELETE ---------------------------------------
function returningRows(table, rows, returning, statement) {
  if (!returning) return [];
  const list = splitTop(returning, ",");
  return rows.map((row) => projectRow(table, row, list, statement));
}
function parseAssignments(source, table, tableName, binder, options) {
  const allowExcluded = !!(options && options.excluded);
  return splitTop(source, ",").map((part) => {
    const m = part.match(new RegExp("^(" + IDENT + String.raw`)\s*=\s*([\s\S]+)$`));
    if (!m) throw unsupportedSql(part);
    const col = unquoteIdent(m[1]);
    requireColumn(table, tableName, col);
    const rhs = m[2].trim();
    if (/^excluded\./i.test(rhs)) {
      if (!allowExcluded) throw unsupportedSql(part);
      const excludedCol = unquoteIdent(rhs.slice("excluded.".length));
      requireColumn(table, tableName, excludedCol);
      return { col, kind: "excluded", excludedCol };
    }
    if (isLiteralToken(rhs))
      return { col, kind: "value", value: literalValue(rhs, binder) };
    const arithmetic = rhs.match(
      new RegExp("^(" + IDENT + String.raw`)\s*([+\-*/])\s*([\s\S]+)$`),
    );
    if (arithmetic) {
      const sourceCol = unquoteIdent(arithmetic[1]);
      requireColumn(table, tableName, sourceCol);
      const operand = arithmetic[3].trim();
      if (isLiteralToken(operand))
        return {
          col,
          kind: "arithmetic",
          sourceCol,
          op: arithmetic[2],
          value: literalValue(operand, binder),
        };
      const otherCol = unquoteIdent(operand);
      requireColumn(table, tableName, otherCol);
      return {
        col,
        kind: "arithmetic",
        sourceCol,
        op: arithmetic[2],
        otherCol,
      };
    }
    const sourceCol = unquoteIdent(rhs);
    requireColumn(table, tableName, sourceCol);
    return { col, kind: "column", sourceCol };
  });
}
function applyAssignments(table, row, assignments, excludedRow) {
  const next = { ...row };
  for (const assignment of assignments) {
    let value;
    if (assignment.kind === "value") value = assignment.value;
    else if (assignment.kind === "excluded") value = excludedRow[assignment.excludedCol];
    else if (assignment.kind === "column") value = row[assignment.sourceCol];
    else {
      const a = Number(row[assignment.sourceCol]);
      const b = Number(assignment.otherCol ? row[assignment.otherCol] : assignment.value);
      if (!Number.isFinite(a) || !Number.isFinite(b)) value = null;
      else if (assignment.op === "+") value = a + b;
      else if (assignment.op === "-") value = a - b;
      else if (assignment.op === "*") value = a * b;
      else value = b === 0 ? null : a / b;
    }
    next[assignment.col] = applyAffinity(value, table.colDefs[assignment.col]);
  }
  return next;
}
function runInsert(db, statement, binder) {
  const m = statement.match(
    new RegExp(
      String.raw`^(?:INSERT(?:\s+OR\s+(REPLACE|IGNORE|ABORT|FAIL|ROLLBACK))?|REPLACE)\s+INTO\s+(` +
        IDENT +
        String.raw`)\s*(?:\(([^)]*)\))?\s*(DEFAULT\s+VALUES|VALUES\s*([\s\S]+?))(?:\s+ON\s+CONFLICT(?:\s*\(([^)]*)\))?\s+DO\s+(NOTHING|UPDATE\s+SET\s+([\s\S]+?)))?(?:\s+RETURNING\s+([\s\S]+))?$`,
      "i",
    ),
  );
  if (!m) throw unsupportedSql(statement);
  const conflictMode = /^REPLACE\b/i.test(statement)
    ? "REPLACE"
    : (m[1] || "ABORT").toUpperCase();
  const tableName = unquoteIdent(m[2]);
  const table = getTable(db, tableName);
  const cols = m[3] ? splitTop(m[3], ",").map(unquoteIdent) : table.cols.slice();
  for (const col of cols) requireColumn(table, tableName, col);
  if (new Set(cols).size !== cols.length)
    throw sqlError("duplicate column in INSERT INTO " + tableName);
  let valueRows;
  if (/^DEFAULT/i.test(m[4])) {
    valueRows = [[]];
  } else {
    // VALUES (...), (...), ... — split top-level parenthesised rows.
    const source = m[5].trim();
    valueRows = [];
    let depth = 0;
    let quote = null;
    let start = -1;
    for (let i = 0; i < source.length; i++) {
      const c = source[i];
      if (quote) {
        if (c === quote) quote = null;
        continue;
      }
      if (c === "'") quote = c;
      else if (c === "(") {
        if (depth === 0) start = i;
        depth++;
      } else if (c === ")") {
        depth--;
        if (depth === 0) valueRows.push(source.slice(start + 1, i));
      } else if (depth === 0 && !/[\s,]/.test(c)) {
        throw unsupportedSql(statement);
      }
    }
    if (!valueRows.length || depth !== 0) throw unsupportedSql(statement);
    valueRows = valueRows.map((rowSource) =>
      splitTop(rowSource, ",").map((token) => {
        if (!isLiteralToken(token))
          throw unsupportedSql(statement + " -- unsupported VALUES expression: " + token);
        return literalValue(token, binder);
      }),
    );
  }
  const onConflictTarget = m[6] ? splitTop(m[6], ",").map(unquoteIdent) : null;
  const onConflictAction = m[7] ? m[7].toUpperCase().replace(/\s+/g, " ") : null;
  const onConflictAssignments =
    onConflictAction === "UPDATE SET" || (m[7] && /^UPDATE/i.test(m[7]))
      ? parseAssignments(m[8], table, tableName, binder, { excluded: true })
      : null;
  let changes = 0;
  let lastInsertRowId = db.lastInsertRowId || 0;
  const returned = [];
  for (const values of valueRows) {
    if (!/^DEFAULT/i.test(m[4]) && values.length !== cols.length)
      throw sqlError(
        "table " +
          tableName +
          " has " +
          cols.length +
          " columns but " +
          values.length +
          " values were supplied",
      );
    const row = {};
    for (const col of table.cols)
      row[col] = applyAffinity(defaultFor(table.colDefs[col]), table.colDefs[col]);
    cols.forEach((col, index) => {
      row[col] = applyAffinity(values[index], table.colDefs[col]);
    });
    // INTEGER PRIMARY KEY (incl. assumed `id`) auto-assigns.
    if (table.pk.length === 1) {
      const pkCol = table.pk[0];
      const pkType = String((table.colDefs[pkCol] || {}).type || "").toUpperCase();
      if (row[pkCol] == null && (pkType.includes("INT") || pkType === "")) {
        table.seq += 1;
        row[pkCol] = table.seq;
      } else if (typeof row[pkCol] === "number") {
        table.seq = Math.max(table.seq, row[pkCol]);
      }
    }
    checkRowConstraints(tableName, table, row);
    const conflicts = rowConflicts(table, row, null);
    if (conflicts.length) {
      if (onConflictAction) {
        const targetHit = onConflictTarget
          ? conflicts.find(
              (conflict) =>
                conflict.cols.length === onConflictTarget.length &&
                conflict.cols.every((col) => onConflictTarget.includes(col)),
            )
          : conflicts[0];
        if (!targetHit)
          throw sqlError(
            "UNIQUE constraint failed: " +
              conflicts[0].cols.map((col) => tableName + "." + col).join(", "),
            "SQLITE_CONSTRAINT_UNIQUE",
          );
        if (/^NOTHING/.test(onConflictAction)) continue;
        const existing = targetHit.row;
        const updated = applyAssignments(table, existing, onConflictAssignments, row);
        checkRowConstraints(tableName, table, updated);
        const otherConflicts = rowConflicts(table, updated, existing);
        if (otherConflicts.length)
          throw sqlError(
            "UNIQUE constraint failed: " +
              otherConflicts[0].cols.map((col) => tableName + "." + col).join(", "),
            "SQLITE_CONSTRAINT_UNIQUE",
          );
        Object.assign(existing, updated);
        changes += 1;
        returned.push(existing);
        continue;
      }
      if (conflictMode === "IGNORE") continue;
      if (conflictMode === "REPLACE") {
        const doomed = new Set(conflicts.map((conflict) => conflict.row));
        table.rows = table.rows.filter((existing) => !doomed.has(existing));
      } else {
        throw sqlError(
          "UNIQUE constraint failed: " +
            conflicts[0].cols.map((col) => tableName + "." + col).join(", "),
          "SQLITE_CONSTRAINT_UNIQUE",
        );
      }
    }
    table.rowidSeq += 1;
    row.__rowid =
      table.pk.length === 1 && typeof row[table.pk[0]] === "number"
        ? row[table.pk[0]]
        : table.rowidSeq;
    table.rowidSeq = Math.max(table.rowidSeq, row.__rowid);
    table.rows.push(row);
    changes += 1;
    lastInsertRowId = row.__rowid;
    db.lastInsertRowId = lastInsertRowId;
    returned.push(row);
  }
  return {
    changes,
    lastInsertRowId,
    rows: returningRows(table, returned, m[9], statement),
  };
}
function runUpdate(db, statement, binder) {
  const m = statement.match(
    new RegExp(
      String.raw`^UPDATE(?:\s+OR\s+(REPLACE|IGNORE|ABORT|FAIL|ROLLBACK))?\s+(` +
        IDENT +
        String.raw`)\s+SET\s+([\s\S]+?)(?:\s+WHERE\s+([\s\S]+?))?(?:\s+RETURNING\s+([\s\S]+))?$`,
      "i",
    ),
  );
  if (!m) throw unsupportedSql(statement);
  if (/\b(ORDER\s+BY|LIMIT)\b/i.test(statement)) throw unsupportedSql(statement);
  const mode = (m[1] || "ABORT").toUpperCase();
  const tableName = unquoteIdent(m[2]);
  const table = getTable(db, tableName);
  const assignments = parseAssignments(m[3], table, tableName, binder, {});
  const whereAst = parseWhere(m[4], table, tableName, binder);
  let changes = 0;
  const returned = [];
  for (const row of table.rows.slice()) {
    if (evalWhere(whereAst, row, table) !== true) continue;
    const updated = applyAssignments(table, row, assignments, null);
    checkRowConstraints(tableName, table, updated);
    const conflicts = rowConflicts(table, updated, row);
    if (conflicts.length) {
      if (mode === "IGNORE") continue;
      if (mode === "REPLACE") {
        const doomed = new Set(conflicts.map((conflict) => conflict.row));
        table.rows = table.rows.filter((existing) => !doomed.has(existing));
      } else {
        throw sqlError(
          "UNIQUE constraint failed: " +
            conflicts[0].cols.map((col) => tableName + "." + col).join(", "),
          "SQLITE_CONSTRAINT_UNIQUE",
        );
      }
    }
    Object.assign(row, updated);
    changes += 1;
    returned.push(row);
  }
  return {
    changes,
    lastInsertRowId: db.lastInsertRowId || 0,
    rows: returningRows(table, returned, m[5], statement),
  };
}
function runDelete(db, statement, binder) {
  const m = statement.match(
    new RegExp(
      String.raw`^DELETE\s+FROM\s+(` +
        IDENT +
        String.raw`)(?:\s+WHERE\s+([\s\S]+?))?(?:\s+RETURNING\s+([\s\S]+))?$`,
      "i",
    ),
  );
  if (!m) throw unsupportedSql(statement);
  const tableName = unquoteIdent(m[1]);
  const table = getTable(db, tableName);
  const whereAst = parseWhere(m[2], table, tableName, binder);
  const doomed = table.rows.filter((row) => evalWhere(whereAst, row, table) === true);
  table.rows = table.rows.filter((row) => !doomed.includes(row));
  return {
    changes: doomed.length,
    lastInsertRowId: db.lastInsertRowId || 0,
    rows: returningRows(table, doomed, m[3], statement),
  };
}

// --- statement dispatch ----------------------------------------------
function runPragma(db, statement, binder) {
  const m = statement.match(
    /^PRAGMA\s+([A-Za-z_][\w]*)\s*(?:\(\s*([^)]*?)\s*\)|=\s*([\s\S]+))?$/i,
  );
  if (!m) throw unsupportedSql(statement);
  const name = m[1].toLowerCase();
  const arg = m[2] != null ? m[2].trim() : m[3] != null ? m[3].trim() : null;
  const rows = (list) => ({ changes: 0, lastInsertRowId: 0, rows: list });
  if (name === "user_version" || name === "application_id") {
    const key = name === "user_version" ? "userVersion" : "applicationId";
    if (arg == null) return rows([{ [name]: db[key] || 0 }]);
    const value = literalValue(arg, binder);
    if (!Number.isInteger(value)) throw sqlError("PRAGMA " + name + " needs an integer");
    db[key] = value;
    return rows([]);
  }
  if (name === "table_info" || name === "table_xinfo") {
    const tableName = unquoteIdent(arg.replace(/^'|'$/g, ""));
    const table = db.tables[tableName];
    if (!table) return rows([]);
    return rows(
      table.cols.map((col, index) => ({
        cid: index,
        name: col,
        type: (table.colDefs[col] || {}).type || "",
        notnull: (table.colDefs[col] || {}).notNull ? 1 : 0,
        dflt_value:
          table.colDefs[col] && table.colDefs[col].default
            ? table.colDefs[col].default.kind === "literal"
              ? String(table.colDefs[col].default.value)
              : table.colDefs[col].default.kind.toUpperCase()
            : null,
        pk: table.pk.includes(col) ? table.pk.indexOf(col) + 1 : 0,
      })),
    );
  }
  if (name === "index_list") {
    const tableName = unquoteIdent(arg.replace(/^'|'$/g, ""));
    const table = db.tables[tableName];
    if (!table) return rows([]);
    return rows(
      table.indexes.map((index, i) => ({
        seq: i,
        name: index.name,
        unique: index.unique ? 1 : 0,
        origin: "c",
        partial: 0,
      })),
    );
  }
  if (name === "foreign_key_list") return rows([]); // FKs are unsupported; none exist.
  if (name === "integrity_check" || name === "quick_check") {
    for (const tableName of Object.keys(db.tables)) {
      const table = db.tables[tableName];
      for (const row of table.rows)
        if (rowConflicts(table, row, row).length)
          return rows([{ integrity_check: "duplicate key in " + tableName }]);
    }
    return rows([{ integrity_check: "ok" }]);
  }
  if (name === "journal_mode") {
    if (arg != null)
      warnUnsupported(
        "expo-sqlite PRAGMA journal_mode=" +
          arg +
          " (store is a single JSON file; journal mode stays 'delete')",
      );
    return rows([{ journal_mode: "delete" }]);
  }
  if (name === "foreign_keys") {
    if (arg != null && !/^(0|off|false)$/i.test(arg))
      warnUnsupported(
        "expo-sqlite PRAGMA foreign_keys=ON (foreign keys are not enforced; REFERENCES is unsupported)",
      );
    return rows([{ foreign_keys: 0 }]);
  }
  if (name === "encoding") return rows([{ encoding: "UTF-8" }]);
  throw unsupportedSql(statement);
}
function restoreDb(db, snapshot) {
  for (const key of Object.keys(db)) delete db[key];
  Object.assign(db, clone(snapshot));
  normalizeDb(db);
}
// Execute one statement against the connection entry. Non-transaction
// statements are atomic: on error the pre-statement snapshot is
// restored (a half-applied multi-row INSERT never persists).
function execStatement(entry, statement, binder) {
  const db = entry.db;
  const text = statement.trim();
  let m;
  if (/^BEGIN(\s+(DEFERRED|IMMEDIATE|EXCLUSIVE))?(\s+TRANSACTION)?$/i.test(text)) {
    if (entry.tx) throw sqlError("cannot start a transaction within a transaction");
    entry.tx = { snapshot: clone(db), savepoints: [] };
    return { changes: 0, lastInsertRowId: 0, rows: [] };
  }
  if (/^(COMMIT|END)(\s+TRANSACTION)?$/i.test(text)) {
    if (!entry.tx) throw sqlError("cannot commit - no transaction is active");
    entry.tx = null;
    entry.persist();
    return { changes: 0, lastInsertRowId: 0, rows: [] };
  }
  if (/^ROLLBACK(\s+TRANSACTION)?$/i.test(text)) {
    if (!entry.tx) throw sqlError("cannot rollback - no transaction is active");
    restoreDb(db, entry.tx.snapshot);
    entry.tx = null;
    entry.persist();
    return { changes: 0, lastInsertRowId: 0, rows: [] };
  }
  if ((m = text.match(/^SAVEPOINT\s+([A-Za-z_][\w]*)$/i))) {
    if (!entry.tx)
      entry.tx = { snapshot: clone(db), savepoints: [], implicitSavepoint: true };
    entry.tx.savepoints.push({ name: m[1], snapshot: clone(db) });
    return { changes: 0, lastInsertRowId: 0, rows: [] };
  }
  if ((m = text.match(/^RELEASE(\s+SAVEPOINT)?\s+([A-Za-z_][\w]*)$/i))) {
    if (!entry.tx) throw sqlError("no such savepoint: " + m[2]);
    const index = entry.tx.savepoints.map((s) => s.name).lastIndexOf(m[2]);
    if (index === -1) throw sqlError("no such savepoint: " + m[2]);
    entry.tx.savepoints.length = index;
    if (!entry.tx.savepoints.length && entry.tx.implicitSavepoint) {
      entry.tx = null;
      entry.persist();
    }
    return { changes: 0, lastInsertRowId: 0, rows: [] };
  }
  if ((m = text.match(/^ROLLBACK\s+TO(\s+SAVEPOINT)?\s+([A-Za-z_][\w]*)$/i))) {
    if (!entry.tx) throw sqlError("no such savepoint: " + m[2]);
    const index = entry.tx.savepoints.map((s) => s.name).lastIndexOf(m[2]);
    if (index === -1) throw sqlError("no such savepoint: " + m[2]);
    restoreDb(db, entry.tx.savepoints[index].snapshot);
    entry.tx.savepoints.length = index + 1;
    return { changes: 0, lastInsertRowId: 0, rows: [] };
  }
  const snapshot = clone(db);
  try {
    if (
      (m = text.match(
        new RegExp(
          String.raw`^CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(` +
            IDENT +
            String.raw`)\s*\(([\s\S]*)\)\s*(WITHOUT\s+ROWID|STRICT)?$`,
          "i",
        ),
      ))
    ) {
      if (m[4]) throw unsupportedSql(text);
      return parseCreateTable(db, text, !!m[1], unquoteIdent(m[2]), m[3]);
    }
    if (
      (m = text.match(
        new RegExp(String.raw`^DROP\s+TABLE\s+(IF\s+EXISTS\s+)?(` + IDENT + ")$", "i"),
      ))
    ) {
      const tableName = unquoteIdent(m[2]);
      if (!db.tables[tableName]) {
        if (m[1]) return { changes: 0, lastInsertRowId: 0, rows: [] };
        throw sqlError("no such table: " + tableName);
      }
      delete db.tables[tableName];
      return { changes: 0, lastInsertRowId: 0, rows: [] };
    }
    if (
      (m = text.match(
        new RegExp(
          String.raw`^CREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?(` +
            IDENT +
            String.raw`)\s+ON\s+(` +
            IDENT +
            String.raw`)\s*\(([^)]*)\)$`,
          "i",
        ),
      ))
    ) {
      const indexName = unquoteIdent(m[3]);
      const tableName = unquoteIdent(m[4]);
      const table = getTable(db, tableName);
      const cols = splitTop(m[5], ",").map((col) =>
        unquoteIdent(col.trim().replace(/\s+(ASC|DESC)$/i, "")),
      );
      for (const col of cols) requireColumn(table, tableName, col);
      const existing = Object.values(db.tables).some((t) =>
        t.indexes.some((index) => index.name === indexName),
      );
      if (existing) {
        if (m[2]) return { changes: 0, lastInsertRowId: 0, rows: [] };
        throw sqlError("index " + indexName + " already exists");
      }
      const index = { name: indexName, unique: !!m[1], cols };
      if (index.unique) {
        for (const row of table.rows) {
          if (cols.some((col) => row[col] == null)) continue;
          const dup = table.rows.some(
            (other) =>
              other !== row && cols.every((col) => valuesEqual(other[col], row[col])),
          );
          if (dup)
            throw sqlError(
              "UNIQUE constraint failed: " +
                cols.map((col) => tableName + "." + col).join(", "),
              "SQLITE_CONSTRAINT_UNIQUE",
            );
        }
      }
      table.indexes.push(index);
      return { changes: 0, lastInsertRowId: 0, rows: [] };
    }
    if (
      (m = text.match(
        new RegExp(String.raw`^DROP\s+INDEX\s+(IF\s+EXISTS\s+)?(` + IDENT + ")$", "i"),
      ))
    ) {
      const indexName = unquoteIdent(m[2]);
      let dropped = false;
      for (const table of Object.values(db.tables)) {
        const before = table.indexes.length;
        table.indexes = table.indexes.filter((index) => index.name !== indexName);
        if (table.indexes.length !== before) dropped = true;
      }
      if (!dropped && !m[1]) throw sqlError("no such index: " + indexName);
      return { changes: 0, lastInsertRowId: 0, rows: [] };
    }
    if (
      (m = text.match(
        new RegExp(
          String.raw`^ALTER\s+TABLE\s+(` + IDENT + String.raw`)\s+([\s\S]+)$`,
          "i",
        ),
      ))
    ) {
      const tableName = unquoteIdent(m[1]);
      const table = getTable(db, tableName);
      const rest = m[2].trim();
      let am;
      if (
        (am = rest.match(new RegExp(String.raw`^RENAME\s+TO\s+(` + IDENT + ")$", "i")))
      ) {
        const nextName = unquoteIdent(am[1]);
        if (db.tables[nextName]) throw sqlError("table " + nextName + " already exists");
        db.tables[nextName] = table;
        delete db.tables[tableName];
      } else if (
        (am = rest.match(
          new RegExp(
            String.raw`^RENAME\s+(?:COLUMN\s+)?(` +
              IDENT +
              String.raw`)\s+TO\s+(` +
              IDENT +
              ")$",
            "i",
          ),
        ))
      ) {
        const from = unquoteIdent(am[1]);
        const to = unquoteIdent(am[2]);
        requireColumn(table, tableName, from);
        if (table.cols.includes(to)) throw sqlError("duplicate column name: " + to);
        table.cols = table.cols.map((col) => (col === from ? to : col));
        table.colDefs[to] = table.colDefs[from];
        delete table.colDefs[from];
        table.pk = table.pk.map((col) => (col === from ? to : col));
        table.uniques = table.uniques.map((cols) =>
          cols.map((col) => (col === from ? to : col)),
        );
        for (const index of table.indexes)
          index.cols = index.cols.map((col) => (col === from ? to : col));
        for (const row of table.rows) {
          row[to] = row[from];
          delete row[from];
        }
      } else if (
        (am = rest.match(
          new RegExp(
            String.raw`^ADD\s+(?:COLUMN\s+)?(` + IDENT + String.raw`)\s*([\s\S]*)$`,
            "i",
          ),
        ))
      ) {
        const col = unquoteIdent(am[1]);
        const defRest = am[2] || "";
        if (table.cols.includes(col)) throw sqlError("duplicate column name: " + col);
        if (/\b(PRIMARY\s+KEY|UNIQUE|REFERENCES|CHECK)\b/i.test(defRest))
          throw unsupportedSql(text);
        const def = {
          type: (defRest.match(/^([A-Za-z]+(?:\s+[A-Za-z]+)?)/) || [])[1] || "",
          notNull: /\bNOT\s+NULL\b/i.test(defRest),
          default: parseDefault(defRest, text),
        };
        if (def.notNull && !def.default && table.rows.length)
          throw sqlError("cannot add a NOT NULL column with non-constant default");
        table.cols.push(col);
        table.colDefs[col] = def;
        for (const row of table.rows) row[col] = applyAffinity(defaultFor(def), def);
      } else if (
        (am = rest.match(
          new RegExp(String.raw`^DROP\s+(?:COLUMN\s+)?(` + IDENT + ")$", "i"),
        ))
      ) {
        const col = unquoteIdent(am[1]);
        requireColumn(table, tableName, col);
        if (table.pk.includes(col))
          throw sqlError("cannot drop PRIMARY KEY column " + col);
        table.cols = table.cols.filter((c) => c !== col);
        delete table.colDefs[col];
        table.uniques = table.uniques.filter((cols) => !cols.includes(col));
        table.indexes = table.indexes.filter((index) => !index.cols.includes(col));
        for (const row of table.rows) delete row[col];
      } else {
        throw unsupportedSql(text);
      }
      return { changes: 0, lastInsertRowId: 0, rows: [] };
    }
    if (/^(INSERT|REPLACE)\b/i.test(text)) return runInsert(db, text, binder);
    if (/^UPDATE\b/i.test(text)) return runUpdate(db, text, binder);
    if (/^DELETE\b/i.test(text)) return runDelete(db, text, binder);
    if (/^SELECT\b/i.test(text)) return runSelect(db, text, binder);
    if (/^PRAGMA\b/i.test(text)) return runPragma(db, text, binder);
    throw unsupportedSql(text);
  } catch (error) {
    restoreDb(db, snapshot);
    throw error;
  }
}
function execAll(entry, sql, params) {
  const binder = makeBinder(params);
  const statements = splitTop(String(sql), ";").filter((s) => s.trim());
  if (!statements.length) throw sqlError("empty SQL statement");
  let last = { changes: 0, lastInsertRowId: entry.db.lastInsertRowId || 0, rows: [] };
  for (const statement of statements) last = execStatement(entry, statement, binder);
  return last;
}

// --- connection --------------------------------------------------------
// One shared entry per database name while any handle is open, so two
// handles cannot diverge and overwrite each other's writes.
const registry = new Map();
const warnedMemoryOnly = new Set();
function sanitizeName(name) {
  return String(name || "main.db").replace(/[^A-Za-z0-9_.-]/g, "_");
}
function loadEntry(name) {
  const memory = name === ":memory:";
  if (!memory && registry.has(name)) {
    const entry = registry.get(name);
    entry.handles += 1;
    return entry;
  }
  const S = host();
  let db = null;
  if (!memory && S && typeof S.appFileRead === "function") {
    const raw = S.appFileRead("expo-sqlite-" + name);
    if (raw) {
      try {
        db = JSON.parse(raw);
      } catch {
        throw sqlError(
          "stored database " + name + " is corrupt JSON; refusing to overwrite it",
        );
      }
    }
  }
  const entry = {
    name,
    memory,
    db: normalizeDb(db || { tables: {}, userVersion: 0 }),
    tx: null,
    handles: 1,
    persist() {
      if (entry.memory) return;
      const currentHost = host();
      if (currentHost && typeof currentHost.appFileWrite === "function") {
        currentHost.appFileWrite("expo-sqlite-" + name, JSON.stringify(entry.db));
      } else if (!warnedMemoryOnly.has(name)) {
        warnedMemoryOnly.add(name);
        warnUnsupported(
          "expo-sqlite persistence for " +
            name +
            " (no host app-file verb; in-memory only for this process)",
        );
      }
    },
  };
  if (!memory) registry.set(name, entry);
  return entry;
}
function openDatabase(name, options) {
  const opts = options || {};
  if (opts.directory)
    throw sqlError(
      "openDatabase directory option is not supported on SevynOS (databases live in the app files dir); refusing to open a different database than asked",
      "ERR_SEVYNOS_UNSUPPORTED",
    );
  if (opts.enableChangeListener)
    warnUnsupported(
      "expo-sqlite enableChangeListener (database change events do not fire on SevynOS)",
    );
  if (opts.useNewConnection)
    warnUnsupported(
      "expo-sqlite useNewConnection (handles to one database share one connection on SevynOS)",
    );
  const entry = loadEntry(name === ":memory:" ? ":memory:" : sanitizeName(name));
  let closed = false;
  function ensureOpen() {
    if (closed) throw sqlError("database " + entry.name + " is closed");
  }
  function run(sql, args) {
    ensureOpen();
    const inTransaction = !!entry.tx;
    const snapshot = inTransaction ? null : clone(entry.db);
    let result;
    try {
      result = execAll(entry, sql, normalizeParams(args));
    } catch (error) {
      // Statement-level atomicity is handled in execStatement; a
      // failed COMMIT persist must not leave a phantom commit.
      throw error;
    }
    if (!entry.tx) {
      try {
        entry.persist();
      } catch (error) {
        restoreDb(entry.db, snapshot);
        throw error;
      }
    }
    return result;
  }
  function statementResult(result) {
    return {
      changes: result.changes,
      lastInsertRowId: result.lastInsertRowId,
      getAllAsync: async () => result.rows,
      getFirstAsync: async () => result.rows[0] || null,
      getAllSync: () => result.rows,
      getFirstSync: () => result.rows[0] || null,
      getEachAsync: async function* () {
        for (const row of result.rows) yield row;
      },
      resetAsync: async () => {},
      resetSync: () => {},
    };
  }
  function prepare(sql) {
    ensureOpen();
    let finalized = false;
    const ensureUsable = () => {
      ensureOpen();
      if (finalized) throw sqlError("statement has been finalized");
    };
    return {
      executeAsync: async (...args) => {
        ensureUsable();
        return statementResult(run(sql, args));
      },
      executeSync: (...args) => {
        ensureUsable();
        return statementResult(run(sql, args));
      },
      finalizeAsync: async () => {
        finalized = true;
      },
      finalizeSync: () => {
        finalized = true;
      },
    };
  }
  async function withTransaction(fn, exclusive) {
    ensureOpen();
    if (typeof fn !== "function") throw sqlError("withTransactionAsync needs a function");
    if (entry.tx) {
      // Nested transaction: real savepoint semantics.
      const savepoint = "sevyn_nested_" + entry.tx.savepoints.length;
      execStatement(entry, "SAVEPOINT " + savepoint, makeBinder(normalizeParams([])));
      try {
        await fn(exclusive ? api : undefined);
        execStatement(entry, "RELEASE " + savepoint, makeBinder(normalizeParams([])));
      } catch (error) {
        execStatement(entry, "ROLLBACK TO " + savepoint, makeBinder(normalizeParams([])));
        execStatement(entry, "RELEASE " + savepoint, makeBinder(normalizeParams([])));
        throw error;
      }
      return;
    }
    execStatement(entry, "BEGIN", makeBinder(normalizeParams([])));
    try {
      await fn(exclusive ? api : undefined);
    } catch (error) {
      execStatement(entry, "ROLLBACK", makeBinder(normalizeParams([])));
      throw error;
    }
    // COMMIT persists; if persist throws, roll the in-memory state
    // back to the pre-transaction snapshot instead of claiming success.
    const snapshot = entry.tx.snapshot;
    try {
      execStatement(entry, "COMMIT", makeBinder(normalizeParams([])));
    } catch (error) {
      entry.tx = null;
      restoreDb(entry.db, snapshot);
      throw error;
    }
  }
  const api = {
    databasePath: entry.name,
    execAsync: async (sql, ...extra) => {
      if (extra.length)
        throw sqlError("execAsync takes no bind parameters; use runAsync");
      run(sql, []);
    },
    execSync: (sql, ...extra) => {
      if (extra.length) throw sqlError("execSync takes no bind parameters; use runSync");
      run(sql, []);
    },
    runAsync: async (sql, ...args) => {
      const result = run(sql, args);
      return { changes: result.changes, lastInsertRowId: result.lastInsertRowId };
    },
    runSync: (sql, ...args) => {
      const result = run(sql, args);
      return { changes: result.changes, lastInsertRowId: result.lastInsertRowId };
    },
    getAllAsync: async (sql, ...args) => run(sql, args).rows,
    getAllSync: (sql, ...args) => run(sql, args).rows,
    getFirstAsync: async (sql, ...args) => run(sql, args).rows[0] || null,
    getFirstSync: (sql, ...args) => run(sql, args).rows[0] || null,
    getEachAsync: async function* (sql, ...args) {
      for (const row of run(sql, args).rows) yield row;
    },
    getEachSync: function* (sql, ...args) {
      for (const row of run(sql, args).rows) yield row;
    },
    prepareAsync: async (sql) => prepare(sql),
    prepareSync: (sql) => prepare(sql),
    withTransactionAsync: (fn) => withTransaction(fn, false),
    withExclusiveTransactionAsync: (fn) => withTransaction(fn, true),
    withTransactionSync: (fn) => {
      ensureOpen();
      if (entry.tx) throw sqlError("cannot start a transaction within a transaction");
      execStatement(entry, "BEGIN", makeBinder(normalizeParams([])));
      try {
        fn();
      } catch (error) {
        execStatement(entry, "ROLLBACK", makeBinder(normalizeParams([])));
        throw error;
      }
      const snapshot = entry.tx.snapshot;
      try {
        execStatement(entry, "COMMIT", makeBinder(normalizeParams([])));
      } catch (error) {
        entry.tx = null;
        restoreDb(entry.db, snapshot);
        throw error;
      }
    },
    isInTransactionSync: () => !!entry.tx,
    serializeAsync: async () => {
      throw sqlError(
        "serializeAsync is not supported on SevynOS; it did not run",
        "ERR_SEVYNOS_UNSUPPORTED",
      );
    },
    serializeSync: () => {
      throw sqlError(
        "serializeSync is not supported on SevynOS; it did not run",
        "ERR_SEVYNOS_UNSUPPORTED",
      );
    },
    addDatabaseChangeListener: () => {
      warnUnsupported(
        "expo-sqlite addDatabaseChangeListener (change events do not fire on SevynOS)",
      );
      return { remove() {} };
    },
    closeAsync: async () => api.closeSync(),
    closeSync: () => {
      if (closed) return;
      if (entry.tx)
        throw sqlError("cannot close database " + entry.name + " inside a transaction");
      entry.persist();
      closed = true;
      entry.handles -= 1;
      if (entry.handles <= 0 && registry.get(entry.name) === entry)
        registry.delete(entry.name);
    },
  };
  return api;
}
function deleteDatabase(name) {
  const clean = name === ":memory:" ? ":memory:" : sanitizeName(name);
  if (registry.has(clean))
    throw sqlError("database " + clean + " is still open; close it before deleting");
  if (clean === ":memory:") return;
  const S = host();
  if (S && typeof S.appFileDelete === "function") {
    S.appFileDelete("expo-sqlite-" + clean);
    return;
  }
  const persisted =
    S && typeof S.appFileRead === "function"
      ? S.appFileRead("expo-sqlite-" + clean)
      : null;
  if (persisted)
    throw sqlError(
      "deleteDatabase cannot delete " +
        clean +
        " (host has no app-file delete verb); the database was not deleted",
      "ERR_SEVYNOS_UNSUPPORTED",
    );
  warnUnsupported(
    "expo-sqlite deleteDatabaseAsync for " +
      clean +
      " (no persisted database found; nothing to delete)",
  );
}

// --- SQLiteProvider / useSQLiteContext -------------------------------
const SQLiteContext = React ? React.createContext(null) : null;
function SQLiteProvider(props) {
  if (!React) throw sqlError("SQLiteProvider needs React (unavailable in this runtime)");
  const { databaseName, directory, options, onInit, fallback, children } = props || {};
  if (!databaseName) throw sqlError("SQLiteProvider needs a databaseName prop");
  const [state, setState] = React.useState(() =>
    onInit ? { db: null, error: null } : { db: null, error: null, pending: true },
  );
  React.useEffect(() => {
    let live = true;
    (async () => {
      const db = openDatabase(databaseName, { ...(options || {}), directory });
      if (onInit) await onInit(db);
      if (live) setState({ db, error: null });
    })().catch((error) => {
      if (live) setState({ db: null, error });
    });
    return () => {
      live = false;
    };
  }, [databaseName]);
  if (state.error) throw state.error;
  if (!state.db) return fallback !== undefined ? fallback : null;
  return React.createElement(SQLiteContext.Provider, { value: state.db }, children);
}
function useSQLiteContext() {
  if (!React || !SQLiteContext)
    throw sqlError("useSQLiteContext needs React (unavailable in this runtime)");
  const db = React.useContext(SQLiteContext);
  if (!db)
    throw sqlError(
      "useSQLiteContext must be used inside <SQLiteProvider> after the database has opened",
    );
  return db;
}

module.exports = {
  openDatabaseAsync: async (name, options) => openDatabase(name, options),
  openDatabaseSync: (name, options) => openDatabase(name, options),
  deleteDatabaseAsync: async (name) => deleteDatabase(name),
  deleteDatabaseSync: (name) => deleteDatabase(name),
  deserializeDatabaseAsync: async () => {
    throw sqlError(
      "deserializeDatabaseAsync is not supported on SevynOS; it did not run",
      "ERR_SEVYNOS_UNSUPPORTED",
    );
  },
  backupDatabaseAsync: async () => {
    throw sqlError(
      "backupDatabaseAsync is not supported on SevynOS; it did not run",
      "ERR_SEVYNOS_UNSUPPORTED",
    );
  },
  addDatabaseChangeListener: () => {
    warnUnsupported(
      "expo-sqlite addDatabaseChangeListener (change events do not fire on SevynOS)",
    );
    return { remove() {} };
  },
  SQLiteProvider,
  useSQLiteContext,
  // Test/diagnostic surface: the real context object (null off-React).
  __sevynSQLiteContext: SQLiteContext,
};
