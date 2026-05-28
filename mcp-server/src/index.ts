import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { z } from "zod";

const SYSTEM_SCHEMAS = new Set([
  "information_schema",
  "mysql",
  "performance_schema",
  "sys",
]);

const MAX_ALLOWED_ROWS = 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_QUERY_TIMEOUT_MS = 10000;
const DEFAULT_MAX_ROWS = 100;
const LOCAL_DOTENV_PATH = path.join(os.homedir(), "plugins", "mysql-db-tools", ".env");

type JsonObject = Record<string, unknown>;
type DotenvValues = Record<string, string>;

const configSchema = z.object({
  host: z.string().min(1),
  port: z.coerce.number().int().positive().default(3306),
  user: z.string().min(1),
  password: z.string().default(""),
  database: z.string().min(1),
  connectTimeoutMs: z.coerce.number().int().positive().default(DEFAULT_CONNECT_TIMEOUT_MS),
  queryTimeoutMs: z.coerce.number().int().positive().default(DEFAULT_QUERY_TIMEOUT_MS),
  maxRows: z.coerce.number().int().positive().max(MAX_ALLOWED_ROWS).default(DEFAULT_MAX_ROWS),
});

const schemaArg = z.object({
  schema: z.string().min(1).optional(),
});

const objectArg = schemaArg.extend({
  table: z.string().min(1),
});

const viewArg = schemaArg.extend({
  view: z.string().min(1),
});

const routineArg = schemaArg.extend({
  routine: z.string().min(1),
  type: z.enum(["FUNCTION", "PROCEDURE"]).optional(),
});

const readonlyQueryArg = z.object({
  sql: z.string().min(1),
  params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  maxRows: z.number().int().positive().max(MAX_ALLOWED_ROWS).optional(),
});

const explainArg = z.object({
  sql: z.string().min(1),
  format: z.enum(["table", "json"]).default("json"),
});

const analyzeViewArg = viewArg.extend({
  maxRows: z.number().int().positive().max(MAX_ALLOWED_ROWS).optional(),
});

function parseDotenv(content: string) {
  const values: DotenvValues = {};

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) {
      continue;
    }

    const [, key, rawValue] = match;
    let value = rawValue.trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    values[key] = value;
  }

  return values;
}

function readDotenvFile(filePath: string) {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  return parseDotenv(fs.readFileSync(filePath, "utf8"));
}

function loadDotenvValues() {
  const cwdDotenvPath = path.resolve(process.cwd(), ".env");
  return {
    ...readDotenvFile(cwdDotenvPath),
    ...readDotenvFile(LOCAL_DOTENV_PATH),
  };
}

function readConfig() {
  const dotenvValues = loadDotenvValues();
  const readValue = (key: string) => process.env[key] ?? dotenvValues[key];
  const parsed = configSchema.safeParse({
    host: readValue("MYSQL_HOST"),
    port: readValue("MYSQL_PORT"),
    user: readValue("MYSQL_USER"),
    password: readValue("MYSQL_PASSWORD"),
    database: readValue("MYSQL_DATABASE"),
    connectTimeoutMs: readValue("MYSQL_CONNECT_TIMEOUT_MS"),
    queryTimeoutMs: readValue("MYSQL_QUERY_TIMEOUT_MS"),
    maxRows: readValue("MYSQL_MAX_ROWS"),
  });

  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`Missing or invalid MySQL environment configuration: ${details}`);
  }

  return parsed.data;
}

type Config = ReturnType<typeof readConfig>;

let cachedConfig: Config | null = null;
let cachedPool: Pool | null = null;

function getConfig() {
  if (!cachedConfig) {
    cachedConfig = readConfig();
  }
  return cachedConfig;
}

function getPool() {
  if (!cachedPool) {
    const activeConfig = getConfig();
    cachedPool = mysql.createPool({
      host: activeConfig.host,
      port: activeConfig.port,
      user: activeConfig.user,
      password: activeConfig.password,
      database: activeConfig.database,
      waitForConnections: true,
      connectionLimit: 4,
      queueLimit: 0,
      connectTimeout: activeConfig.connectTimeoutMs,
      namedPlaceholders: false,
      multipleStatements: false,
      enableKeepAlive: true,
      keepAliveInitialDelay: 30000,
      charset: "utf8mb4",
    });
  }
  return cachedPool;
}

function normalizeSchema(schema?: string) {
  return (schema ?? getConfig().database).toLowerCase();
}

function normalizeIdentifier(identifier: string) {
  return identifier.toLowerCase();
}

function quoteIdentifier(identifier: string) {
  if (!/^[a-zA-Z0-9_$]+$/.test(identifier)) {
    throw new Error(`Unsafe identifier: ${identifier}`);
  }
  return `\`${identifier.replace(/`/g, "``")}\``;
}

function stripSqlComments(sql: string) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n\r]*/g, " ")
    .replace(/#[^\n\r]*/g, " ");
}

function maskStringLiterals(sql: string) {
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  let output = "";

  for (const char of sql) {
    if (escaped) {
      escaped = false;
      output += quote ? " " : char;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      output += quote ? " " : char;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      }
      output += " ";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      output += " ";
      continue;
    }
    output += char;
  }

  return output;
}

function hasSemicolonOutsideString(sql: string) {
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;

  for (const char of sql) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === ";") {
      return true;
    }
  }

  return false;
}

function firstKeyword(sql: string) {
  const cleaned = stripSqlComments(sql).trim();
  return cleaned.match(/^([a-zA-Z]+)/)?.[1]?.toUpperCase() ?? "";
}

function assertReadonlySql(sql: string, allowed = new Set(["SELECT", "SHOW", "EXPLAIN", "DESCRIBE", "DESC"])) {
  const cleaned = stripSqlComments(sql);
  const keywordSource = maskStringLiterals(cleaned);
  const keyword = firstKeyword(keywordSource);
  const lowered = keywordSource.toLowerCase();

  if (hasSemicolonOutsideString(sql)) {
    throw new Error("Rejected SQL: multiple statements are not allowed.");
  }
  if (!allowed.has(keyword)) {
    throw new Error(`Rejected SQL: ${keyword || "unknown"} statements are not allowed.`);
  }
  if (/\b(insert|update|delete|replace|create|alter|drop|truncate|rename|grant|revoke|call|load|set|start|commit|rollback|lock|unlock)\b/i.test(keywordSource)) {
    throw new Error("Rejected SQL: mutating or unsafe keywords are not allowed.");
  }
  if (keyword === "SELECT" && /\b(for\s+update|lock\s+in\s+share\s+mode)\b/i.test(lowered)) {
    throw new Error("Rejected SQL: locking SELECT statements are not allowed.");
  }
}

function assertSelectSql(sql: string) {
  assertReadonlySql(sql, new Set(["SELECT"]));
}

function rowLimit(maxRows?: number) {
  return Math.min(maxRows ?? getConfig().maxRows, MAX_ALLOWED_ROWS);
}

function limitedSelect(sql: string, maxRows: number) {
  return `SELECT * FROM (${sql.trim()}) AS codex_limited_result LIMIT ${maxRows}`;
}

async function queryRows<T extends RowDataPacket[] = RowDataPacket[]>(
  sql: string,
  params: unknown[] = [],
) {
  const activeConfig = getConfig();
  const [rows] = await getPool().query<T>({
    sql,
    values: params,
    timeout: activeConfig.queryTimeoutMs,
  });
  return rows;
}

function jsonText(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return jsonText({
    error: sanitizeError(message),
  });
}

function sanitizeError(message: string) {
  const activeConfig = cachedConfig;
  if (!activeConfig) {
    return message;
  }
  let sanitized = message;
  if (activeConfig.password) {
    sanitized = sanitized.replaceAll(activeConfig.password, "[redacted]");
  }
  if (activeConfig.user) {
    sanitized = sanitized.replaceAll(activeConfig.user, "[mysql-user]");
  }
  return sanitized;
}

async function mysqlPing() {
  const rows = await queryRows(`
    SELECT
      VERSION() AS version,
      DATABASE() AS database_name,
      CURRENT_USER() AS current_user
  `);
  const variables = await queryRows(`
    SHOW VARIABLES
    WHERE Variable_name IN ('lower_case_table_names', 'version_comment')
  `);
  return {
    connection: rows[0],
    variables,
    limits: {
      queryTimeoutMs: getConfig().queryTimeoutMs,
      maxRows: getConfig().maxRows,
    },
  };
}

async function mysqlListSchemas() {
  const rows = await queryRows(`
    SELECT SCHEMA_NAME AS schema_name
    FROM information_schema.SCHEMATA
    ORDER BY SCHEMA_NAME
  `);
  return rows.filter((row) => !SYSTEM_SCHEMAS.has(String(row.schema_name).toLowerCase()));
}

async function mysqlListObjects(input: unknown) {
  const { schema } = schemaArg.parse(input ?? {});
  const targetSchema = normalizeSchema(schema);
  const tables = await queryRows(`
    SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS estimated_rows, TABLE_COMMENT AS comment
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = ?
    ORDER BY TABLE_TYPE, TABLE_NAME
  `, [targetSchema]);
  const routines = await queryRows(`
    SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type, DATA_TYPE AS returns, ROUTINE_COMMENT AS comment
    FROM information_schema.ROUTINES
    WHERE ROUTINE_SCHEMA = ?
    ORDER BY ROUTINE_TYPE, ROUTINE_NAME
  `, [targetSchema]);
  return { schema: targetSchema, tables, routines };
}

async function mysqlDescribeTable(input: unknown) {
  const { schema, table } = objectArg.parse(input ?? {});
  const targetSchema = normalizeSchema(schema);
  const targetTable = normalizeIdentifier(table);
  const tableInfo = await queryRows(`
    SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS estimated_rows,
           CREATE_TIME AS create_time, UPDATE_TIME AS update_time, TABLE_COLLATION AS collation,
           TABLE_COMMENT AS comment
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
  `, [targetSchema, targetTable]);
  const columns = await queryRows(`
    SELECT ORDINAL_POSITION AS ordinal, COLUMN_NAME AS name, COLUMN_TYPE AS column_type,
           DATA_TYPE AS data_type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS default_value,
           COLUMN_KEY AS column_key, EXTRA AS extra, COLLATION_NAME AS collation,
           COLUMN_COMMENT AS comment
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    ORDER BY ORDINAL_POSITION
  `, [targetSchema, targetTable]);
  const indexes = await queryRows(`
    SELECT INDEX_NAME AS index_name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq_in_index,
           COLUMN_NAME AS column_name, COLLATION AS collation, CARDINALITY AS cardinality,
           SUB_PART AS sub_part, INDEX_TYPE AS index_type
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    ORDER BY INDEX_NAME, SEQ_IN_INDEX
  `, [targetSchema, targetTable]);
  return { schema: targetSchema, table: targetTable, tableInfo: tableInfo[0] ?? null, columns, indexes };
}

async function mysqlDescribeView(input: unknown) {
  const { schema, view } = viewArg.parse(input ?? {});
  const targetSchema = normalizeSchema(schema);
  const targetView = normalizeIdentifier(view);
  const createRows = await queryRows(`SHOW CREATE VIEW ${quoteIdentifier(targetSchema)}.${quoteIdentifier(targetView)}`);
  const columns = await queryRows(`
    SELECT ORDINAL_POSITION AS ordinal, COLUMN_NAME AS name, COLUMN_TYPE AS column_type,
           DATA_TYPE AS data_type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS default_value,
           COLUMN_COMMENT AS comment
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    ORDER BY ORDINAL_POSITION
  `, [targetSchema, targetView]);
  return {
    schema: targetSchema,
    view: targetView,
    createView: createRows[0] ?? null,
    columns,
  };
}

async function mysqlDescribeRoutine(input: unknown) {
  const { schema, routine, type } = routineArg.parse(input ?? {});
  const targetSchema = normalizeSchema(schema);
  const targetRoutine = normalizeIdentifier(routine);
  const params: unknown[] = [targetSchema, targetRoutine];
  const typeClause = type ? "AND ROUTINE_TYPE = ?" : "";
  if (type) {
    params.push(type);
  }
  const routines = await queryRows(`
    SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type, DATA_TYPE AS returns,
           DTD_IDENTIFIER AS return_definition, SECURITY_TYPE AS security_type,
           IS_DETERMINISTIC AS deterministic, SQL_DATA_ACCESS AS sql_data_access,
           ROUTINE_DEFINITION AS definition, ROUTINE_COMMENT AS comment,
           CREATED AS created_at, LAST_ALTERED AS last_altered_at
    FROM information_schema.ROUTINES
    WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ? ${typeClause}
  `, params);
  const parameters = await queryRows(`
    SELECT SPECIFIC_NAME AS specific_name, PARAMETER_NAME AS name,
           ORDINAL_POSITION AS ordinal, PARAMETER_MODE AS mode,
           DATA_TYPE AS data_type, DTD_IDENTIFIER AS definition
    FROM information_schema.PARAMETERS
    WHERE SPECIFIC_SCHEMA = ? AND SPECIFIC_NAME = ?
    ORDER BY ORDINAL_POSITION
  `, [targetSchema, targetRoutine]);
  return { schema: targetSchema, routine: targetRoutine, routines, parameters };
}

async function mysqlRunReadonlyQuery(input: unknown) {
  const { sql, params, maxRows } = readonlyQueryArg.parse(input ?? {});
  assertReadonlySql(sql);
  const limit = rowLimit(maxRows);
  const keyword = firstKeyword(sql);
  const executableSql = keyword === "SELECT" ? limitedSelect(sql, limit) : sql;
  const rows = await queryRows(executableSql, params ?? []);
  const truncated = rows.length > limit;
  return {
    sql: executableSql,
    rowCount: Math.min(rows.length, limit),
    truncated,
    rows: rows.slice(0, limit),
  };
}

async function mysqlExplainQuery(input: unknown) {
  const { sql, format } = explainArg.parse(input ?? {});
  assertSelectSql(sql);
  const explainSql = format === "json" ? `EXPLAIN FORMAT=JSON ${sql}` : `EXPLAIN ${sql}`;
  const rows = await queryRows(explainSql);
  return { sql: explainSql, rows };
}

function parseDependentTables(createView: unknown, schema: string) {
  const row = createView as JsonObject | null;
  const definition = row ? String(row["Create View"] ?? row["Create View "] ?? "") : "";
  const matches = Array.from(definition.matchAll(/\b(?:from|join)\s+(`?([a-zA-Z0-9_$]+)`?\.)?`?([a-zA-Z0-9_$]+)`?/gi));
  const seen = new Set<string>();
  return matches
    .map((match) => ({
      schema: normalizeIdentifier(match[2] ?? schema),
      table: normalizeIdentifier(match[3]),
    }))
    .filter((item) => {
      const key = `${item.schema}.${item.table}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

async function mysqlAnalyzeViewPerformance(input: unknown) {
  const { schema, view, maxRows } = analyzeViewArg.parse(input ?? {});
  const targetSchema = normalizeSchema(schema);
  const targetView = normalizeIdentifier(view);
  const limit = rowLimit(maxRows);
  const viewInfo = await mysqlDescribeView({ schema: targetSchema, view: targetView });
  const dependentTables = parseDependentTables((viewInfo as JsonObject).createView, targetSchema);
  const dependentTableDetails = [];
  for (const dependency of dependentTables) {
    dependentTableDetails.push(await mysqlDescribeTable({
      schema: dependency.schema,
      table: dependency.table,
    }));
  }
  const explain = await mysqlExplainQuery({
    sql: `SELECT * FROM ${quoteIdentifier(targetSchema)}.${quoteIdentifier(targetView)} LIMIT ${limit}`,
    format: "json",
  });
  return {
    schema: targetSchema,
    view: targetView,
    viewInfo,
    dependentTables,
    dependentTableDetails,
    explain,
    notes: [
      "MySQL 5.7 does not support EXPLAIN ANALYZE, so this tool returns optimizer estimates rather than actual runtime.",
      "Dependent tables are parsed from SHOW CREATE VIEW and may miss dynamic or unusually formatted definitions.",
    ],
  };
}

const tools: Tool[] = [
  {
    name: "mysql_ping",
    description: "Test the configured MySQL connection and return version, current database, current user, and lower-case table settings.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mysql_list_schemas",
    description: "List non-system schemas visible to the configured MySQL user.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mysql_list_objects",
    description: "List tables, views, functions, and stored procedures for a schema.",
    inputSchema: {
      type: "object",
      properties: { schema: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "mysql_describe_table",
    description: "Describe a MySQL table, including columns, table metadata, and indexes.",
    inputSchema: {
      type: "object",
      properties: { schema: { type: "string" }, table: { type: "string" } },
      required: ["table"],
      additionalProperties: false,
    },
  },
  {
    name: "mysql_describe_view",
    description: "Describe a MySQL view using SHOW CREATE VIEW plus information_schema columns.",
    inputSchema: {
      type: "object",
      properties: { schema: { type: "string" }, view: { type: "string" } },
      required: ["view"],
      additionalProperties: false,
    },
  },
  {
    name: "mysql_describe_routine",
    description: "Describe a MySQL function or stored procedure using information_schema routines and parameters.",
    inputSchema: {
      type: "object",
      properties: {
        schema: { type: "string" },
        routine: { type: "string" },
        type: { type: "string", enum: ["FUNCTION", "PROCEDURE"] },
      },
      required: ["routine"],
      additionalProperties: false,
    },
  },
  {
    name: "mysql_run_readonly_query",
    description: "Run a read-only SELECT, SHOW, EXPLAIN, DESCRIBE, or DESC statement with row limits and timeout.",
    inputSchema: {
      type: "object",
      properties: {
        sql: { type: "string" },
        params: {
          type: "array",
          items: { type: ["string", "number", "boolean", "null"] },
        },
        maxRows: { type: "number", minimum: 1, maximum: MAX_ALLOWED_ROWS },
      },
      required: ["sql"],
      additionalProperties: false,
    },
  },
  {
    name: "mysql_explain_query",
    description: "Run MySQL 5.7 EXPLAIN or EXPLAIN FORMAT=JSON for a SELECT statement.",
    inputSchema: {
      type: "object",
      properties: {
        sql: { type: "string" },
        format: { type: "string", enum: ["table", "json"], default: "json" },
      },
      required: ["sql"],
      additionalProperties: false,
    },
  },
  {
    name: "mysql_analyze_view_performance",
    description: "Collect view definition, columns, parsed dependent table indexes, and EXPLAIN FORMAT=JSON for a MySQL 5.7 view.",
    inputSchema: {
      type: "object",
      properties: {
        schema: { type: "string" },
        view: { type: "string" },
        maxRows: { type: "number", minimum: 1, maximum: MAX_ALLOWED_ROWS },
      },
      required: ["view"],
      additionalProperties: false,
    },
  },
];

const handlers: Record<string, (input: unknown) => Promise<unknown>> = {
  mysql_ping: async () => mysqlPing(),
  mysql_list_schemas: async () => mysqlListSchemas(),
  mysql_list_objects: mysqlListObjects,
  mysql_describe_table: mysqlDescribeTable,
  mysql_describe_view: mysqlDescribeView,
  mysql_describe_routine: mysqlDescribeRoutine,
  mysql_run_readonly_query: mysqlRunReadonlyQuery,
  mysql_explain_query: mysqlExplainQuery,
  mysql_analyze_view_performance: mysqlAnalyzeViewPerformance,
};

const server = new Server(
  {
    name: "mysql-db-tools",
    version: "0.1.0",
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const handler = handlers[request.params.name];
  if (!handler) {
    return errorText(new Error(`Unknown tool: ${request.params.name}`));
  }
  try {
    const payload = await handler(request.params.arguments ?? {});
    return jsonText(payload);
  } catch (error) {
    return errorText(error);
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
