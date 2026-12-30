type Env = {
  DB: D1Database;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
};

type UserRecord = {
  id: number;
  username: string;
  subscription_username: string | null;
  is_admin: number;
  is_active: number;
  created_at: string;
  updated_at: string;
};

type SessionUser = {
  id: number;
  username: string;
  subscriptionUsername: string;
  isAdmin: boolean;
  isActive: boolean;
};

type DisplayTable = {
  nameColumnIndex?: number;
  columns: string[];
  rows: Array<{ name: string; cells: string[] }>;
};

const SESSION_COOKIE = "vps_sub_session";
const SESSION_SECONDS = 60 * 60 * 24 * 7;
const PASSWORD_ITERATIONS = 100000;
const DEFAULT_TEXT_TITLE = "节点文字";
const DEFAULT_TABLE_TITLE = "节点表格";
const DEFAULT_TABLE: DisplayTable = {
  columns: ["协议", "服务器", "端口", "备注"],
  rows: [],
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (env.ASSETS && (url.pathname === "/" || url.pathname === "/index.html" || url.pathname.startsWith("/assets/"))) {
        return env.ASSETS.fetch(request);
      }

      if (url.pathname.startsWith("/api/")) {
        const start = performance.now();
        const response = await handleApi(request, env);
        response.headers.set("Server-Timing", `api;dur=${(performance.now() - start).toFixed(1)}`);
        return response;
      }

      return notFound();
    } catch (error) {
      if (error instanceof HttpError) {
        return jsonResponse({ error: error.message }, error.status);
      }
      console.error(error);
      return jsonResponse({ error: "服务器内部错误" }, 500);
    }
  },
};

async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) throw new HttpError(403, "不允许跨站请求");
  }

  if (path === "/api/login" && request.method === "POST") {
    await ensureBootstrapAdmin(env);
    return await login(request, env);
  }

  if (path === "/api/logout" && request.method === "POST") {
    return await logout(request, env);
  }

  if (path === "/api/home" && request.method === "GET") {
    const row = await requireSession(request, env, true);
    return jsonResponse({ user: toSessionUser(row), subscriptionLinkPrefix: row.home_prefix ?? "" });
  }

  if (path === "/api/nodes" && request.method === "GET") {
    await requireUser(request, env);
    const { textTitle, tableTitle, text, table } = await getDisplayContent(env);
    return jsonResponse({ textTitle, tableTitle, text, table });
  }

  const userMatch = path.match(/^\/api\/admin\/users\/(\d+)$/);
  if (path !== "/api/admin/users" && path !== "/api/admin/content" && !userMatch) return notFound();
  const admin = await requireAdmin(request, env);

  if (path === "/api/admin/users" && request.method === "GET") {
    return jsonResponse({ users: await listUsers(env) });
  }

  if (path === "/api/admin/users" && request.method === "POST") {
    const body = await readJson<Record<string, unknown>>(request);
    const user = await createUser(env, body);
    return jsonResponse({ user }, 201);
  }

  if (userMatch && request.method === "PATCH") {
    const body = await readJson<Record<string, unknown>>(request);
    const user = await updateUser(env, Number(userMatch[1]), body);
    return jsonResponse({ user });
  }

  if (userMatch && request.method === "DELETE") {
    await deleteUser(env, Number(userMatch[1]), admin.id);
    return jsonResponse({ ok: true });
  }

  if (path === "/api/admin/content" && request.method === "GET") {
    return jsonResponse(await getDisplayContent(env));
  }

  if (path === "/api/admin/content" && request.method === "PUT") {
    const body = await readJson<Record<string, unknown>>(request);
    if (typeof body.textTitle !== "string" || typeof body.tableTitle !== "string" || typeof body.text !== "string" || typeof body.subscriptionLinkPrefix !== "string") {
      throw new HttpError(400, "展示内容字段不完整");
    }
    const { textTitle, tableTitle, text } = body;
    if (!isRecord(body.table) || !Array.isArray(body.table.columns) || !Array.isArray(body.table.rows) || body.table.columns.length > 30 || body.table.rows.length > 200) {
      throw new HttpError(400, "表格最多支持 30 列、200 行，且必须是有效表格");
    }
    const table = normalizeDisplayTable(body.table);
    const subscriptionLinkPrefix = body.subscriptionLinkPrefix.trim();
    if (new TextEncoder().encode(text).length > 1900000 || new TextEncoder().encode(JSON.stringify(table)).length > 1900000) {
      throw new HttpError(400, "展示内容过大，请使用外部图片地址或缩小图片");
    }
    const settings: Record<string, string> = {
      node_display_text_title: textTitle,
      node_display_table_title: tableTitle,
      node_display_text: text,
      node_display_table: JSON.stringify(table),
      home_subscription_link_prefix: subscriptionLinkPrefix,
    };
    if (subscriptionLinkPrefix) validateHomePrefix(subscriptionLinkPrefix);
    await setSettings(env, settings);
    return jsonResponse(await getDisplayContent(env));
  }

  return notFound();
}

async function ensureBootstrapAdmin(env: Env): Promise<void> {
  if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD) return;
  const row = await env.DB.prepare("SELECT 1 AS count FROM users LIMIT 1").first<{ count: number }>();
  if ((row?.count ?? 0) > 0) {
    return;
  }
  const hash = await hashPassword(env.ADMIN_PASSWORD);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO users(username, password_hash, subscription_username, is_admin, is_active) SELECT ?, ?, ?, 1, 1 WHERE NOT EXISTS (SELECT 1 FROM users)",
  )
    .bind(env.ADMIN_USERNAME, hash, env.ADMIN_USERNAME)
    .run();
}

async function login(request: Request, env: Env): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request);
  const username = stringField(body.username, "用户名");
  const password = stringField(body.password, "密码");
  const row = await env.DB.prepare(
    "SELECT users.*, (SELECT value FROM settings WHERE key = 'home_subscription_link_prefix') AS home_prefix FROM users WHERE username = ?",
  ).bind(username).first<UserRecord & { password_hash: string; home_prefix: string | null }>();

  if (!row || row.is_active !== 1 || !(await verifyPassword(password, row.password_hash))) {
    throw new HttpError(401, "用户名或密码不正确");
  }

  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_SECONDS * 1000).toISOString();
  await env.DB.prepare("INSERT INTO sessions(token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(tokenHash, row.id, expiresAt)
    .run();
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(new Date().toISOString()).run();

  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  const cookie = `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_SECONDS}${secure}`;
  return jsonResponse({ user: toSessionUser(row), subscriptionLinkPrefix: row.home_prefix ?? "" }, 200, { "set-cookie": cookie });
}

async function logout(request: Request, env: Env): Promise<Response> {
  const token = getSessionToken(request);
  if (token) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  }
  return jsonResponse({ ok: true }, 200, {
    "set-cookie": `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${new URL(request.url).protocol === "https:" ? "; Secure" : ""}`,
  });
}

async function requireUser(request: Request, env: Env): Promise<SessionUser> {
  return toSessionUser(await requireSession(request, env));
}

async function requireSession(request: Request, env: Env, includePrefix = false): Promise<UserRecord & { home_prefix?: string | null }> {
  const token = getSessionToken(request);
  if (!token) {
    throw new HttpError(401, "请先登录");
  }
  const now = new Date().toISOString();
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.subscription_username, u.is_admin, u.is_active, u.created_at, u.updated_at${includePrefix ? ", (SELECT value FROM settings WHERE key = 'home_subscription_link_prefix') AS home_prefix" : ""}
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256Hex(token), now)
    .first<UserRecord & { home_prefix?: string | null }>();

  if (!row || row.is_active !== 1) {
    throw new HttpError(401, "登录已失效");
  }
  return row;
}

async function requireAdmin(request: Request, env: Env): Promise<SessionUser> {
  const user = await requireUser(request, env);
  if (!user.isAdmin) {
    throw new HttpError(403, "需要管理员权限");
  }
  return user;
}

function getSessionToken(request: Request): string | null {
  const cookies = parseCookies(request.headers.get("cookie") || "");
  return cookies[SESSION_COOKIE] || null;
}

function parseCookies(header: string): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null);
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) { try { cookies[key] = decodeURIComponent(value); } catch { /* ignore malformed cookie */ } }
  }
  return cookies;
}

function toSessionUser(row: UserRecord): SessionUser {
  return {
    id: row.id,
    username: row.username,
    subscriptionUsername: row.subscription_username || row.username,
    isAdmin: row.is_admin === 1,
    isActive: row.is_active === 1,
  };
}

async function listUsers(env: Env): Promise<Array<Omit<UserRecord, "password_hash">>> {
  const result = await env.DB.prepare(
    "SELECT id, username, subscription_username, is_admin, is_active, created_at, updated_at FROM users ORDER BY id ASC",
  ).all<Omit<UserRecord, "password_hash">>();
  return result.results || [];
}

async function createUser(env: Env, body: Record<string, unknown>): Promise<Omit<UserRecord, "password_hash">> {
  const username = stringField(body.username, "用户名");
  const password = stringField(body.password, "密码");
  if (password.length < 6) {
    throw new HttpError(400, "密码至少需要 6 位");
  }
  const subscriptionUsername = optionalString(body.subscriptionUsername) || username;
  const passwordHash = await hashPassword(password);
  const isAdmin = boolField(body.isAdmin) ? 1 : 0;
  const isActive = body.isActive === undefined ? 1 : boolField(body.isActive) ? 1 : 0;

  try {
    await env.DB.prepare(
      "INSERT INTO users(username, password_hash, subscription_username, is_admin, is_active) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(username, passwordHash, subscriptionUsername, isAdmin, isActive)
      .run();
  } catch {
    throw new HttpError(409, "用户名已存在");
  }

  const user = await env.DB.prepare(
    "SELECT id, username, subscription_username, is_admin, is_active, created_at, updated_at FROM users WHERE username = ?",
  )
    .bind(username)
    .first<Omit<UserRecord, "password_hash">>();
  if (!user) throw new HttpError(500, "创建用户失败");
  return user;
}

async function updateUser(env: Env, id: number, body: Record<string, unknown>): Promise<Omit<UserRecord, "password_hash">> {
  const existing = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRecord & { password_hash: string }>();
  if (!existing) {
    throw new HttpError(404, "用户不存在");
  }

  const sets: string[] = [];
  const values: unknown[] = [];
  let nextIsAdmin = existing.is_admin === 1;
  let nextIsActive = existing.is_active === 1;

  if (body.username !== undefined) {
    sets.push("username = ?");
    values.push(stringField(body.username, "用户名"));
  }
  if (body.subscriptionUsername !== undefined) {
    sets.push("subscription_username = ?");
    values.push(optionalString(body.subscriptionUsername) || null);
  }
  if (body.password !== undefined && optionalString(body.password)) {
    const password = stringField(body.password, "密码");
    if (password.length < 6) {
      throw new HttpError(400, "密码至少需要 6 位");
    }
    sets.push("password_hash = ?");
    values.push(await hashPassword(password));
  }
  if (body.isAdmin !== undefined) {
    nextIsAdmin = boolField(body.isAdmin);
    sets.push("is_admin = ?");
    values.push(nextIsAdmin ? 1 : 0);
  }
  if (body.isActive !== undefined) {
    nextIsActive = boolField(body.isActive);
    sets.push("is_active = ?");
    values.push(nextIsActive ? 1 : 0);
  }

  if (sets.length === 0) {
    const { password_hash: _passwordHash, ...publicUser } = existing;
    return publicUser;
  }

  if (existing.is_admin === 1 && existing.is_active === 1 && (!nextIsAdmin || !nextIsActive) && (await countActiveAdmins(env)) <= 1) {
    throw new HttpError(400, "不能禁用或降权最后一个管理员");
  }

  sets.push("updated_at = CURRENT_TIMESTAMP");
  try {
    await env.DB.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).bind(...values, id).run();
  } catch {
    throw new HttpError(409, "用户名已存在");
  }

  const user = await env.DB.prepare(
    "SELECT id, username, subscription_username, is_admin, is_active, created_at, updated_at FROM users WHERE id = ?",
  )
    .bind(id)
    .first<Omit<UserRecord, "password_hash">>();
  if (!user) throw new HttpError(500, "更新用户失败");
  return user;
}

async function deleteUser(env: Env, id: number, currentUserId: number): Promise<void> {
  const existing = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRecord>();
  if (!existing) return;
  if (id === currentUserId) {
    throw new HttpError(400, "不能删除当前登录的账号");
  }
  if (existing.is_admin === 1 && existing.is_active === 1 && (await countActiveAdmins(env)) <= 1) {
    throw new HttpError(400, "不能删除最后一个管理员");
  }
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
}

async function countActiveAdmins(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM users WHERE is_admin = 1 AND is_active = 1").first<{ count: number }>();
  return row?.count || 0;
}

async function getDisplayContent(
  env: Env,
): Promise<{
  textTitle: string;
  tableTitle: string;
  text: string;
  table: DisplayTable;
  subscriptionLinkPrefix: string;
}> {
  const values = await getSettings(env, [
    "node_display_text_title", "node_display_table_title", "node_display_text",
    "node_display_table", "home_subscription_link_prefix",
  ]);
  const textTitle = values.node_display_text_title ?? DEFAULT_TEXT_TITLE;
  const tableTitle = values.node_display_table_title ?? DEFAULT_TABLE_TITLE;
  const text = values.node_display_text ?? "";
  const tableRaw = values.node_display_table ?? JSON.stringify(DEFAULT_TABLE);
  const subscriptionLinkPrefix = values.home_subscription_link_prefix ?? "";
  let table = DEFAULT_TABLE;
  try {
    table = normalizeDisplayTable(JSON.parse(tableRaw));
  } catch {
    table = DEFAULT_TABLE;
  }
  return {
    textTitle,
    tableTitle,
    text,
    table,
    subscriptionLinkPrefix,
  };
}

async function getSettings(env: Env, keys: string[]): Promise<Record<string, string>> {
  const result = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN (" + keys.map(() => "?").join(",") + ")",
  ).bind(...keys).all<{ key: string; value: string }>();
  return Object.fromEntries((result.results || []).map(row => [row.key, row.value]));
}

async function setSettings(env: Env, values: Record<string, string>): Promise<void> {
  const entries = Object.entries(values);
  if (!entries.length) return;
  await env.DB.prepare(
    "INSERT INTO settings(key, value, updated_at) VALUES " +
    entries.map(() => "(?, ?, CURRENT_TIMESTAMP)").join(",") +
    " ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP",
  ).bind(...entries.flat()).run();
}

function validateHomePrefix(prefix: string): void {
  try {
    const url = new URL(prefix.replaceAll("{username}", "example"));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
  } catch {
    throw new HttpError(400, "订阅链接前缀必须为有效的 HTTP 或 HTTPS 地址");
  }
}

function normalizeDisplayTable(value: unknown): DisplayTable {
  if (!isRecord(value)) return DEFAULT_TABLE;
  const columns = Array.isArray(value.columns) ? value.columns.map((item) => String(item).trim()) : [];
  const safeColumns = Array.isArray(value.columns) ? columns.slice(0, 30) : DEFAULT_TABLE.columns;
  const rows = Array.isArray(value.rows) ? value.rows : [];
  const nameIndex = value.nameColumnIndex;
  return {
    // Existing tables place the separate node name before all custom columns.
    ...(typeof nameIndex === "number" && Number.isInteger(nameIndex) && nameIndex > 0 && nameIndex <= safeColumns.length
      ? { nameColumnIndex: nameIndex } : {}),
    columns: safeColumns,
    rows: rows.slice(0, 200).map((row) => {
      const record = isRecord(row) ? row : {};
      const cells = Array.isArray(record.cells) ? record.cells.map((item) => String(item)) : [];
      return {
        name: String(record.name || ""),
        cells: safeColumns.map((_, index) => cells[index] || ""),
      };
    }),
  };
}

function stringField(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `${label}不能为空`);
  }
  return value.trim();
}

function optionalString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function boolField(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: toArrayBuffer(salt), iterations: PASSWORD_ITERATIONS },
    key,
    256,
  );
  return `pbkdf2_sha256$${PASSWORD_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(bits))}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") {
    return false;
  }
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100000) {
    return false;
  }
  const salt = base64ToBytes(parts[2]);
  const expected = parts[3];
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: toArrayBuffer(salt), iterations },
    key,
    256,
  );
  return constantTimeEqual(bytesToBase64(new Uint8Array(bits)), expected);
}

function randomToken(): string {
  return bytesToBase64(randomBytes(32)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

async function readJson<T>(request: Request): Promise<T> {
  try {
    const body: unknown = await request.json();
    if (!isRecord(body)) throw new Error("expected object");
    return body as T;
  } catch {
    throw new HttpError(400, "请求 JSON 无效");
  }
}

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function notFound(): Response {
  return jsonResponse({ error: "Not found" }, 404);
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

