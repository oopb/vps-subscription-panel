import qrcode from "qrcode-generator";
import DEFAULT_TEMPLATE from "../template.yaml";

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

type ProxyNode = {
  name: string;
  type: string;
  server: string;
  port?: number;
  [key: string]: unknown;
};

type DisplayTable = {
  columns: string[];
  rows: Array<{ name: string; cells: string[] }>;
};

type SubscriptionPrefix = {
  id: number;
  name: string;
  url_prefix: string;
  enabled: number;
  sort_order: number;
};

type SourceStatus = {
  name: string;
  url?: string;
  ok: boolean;
  nodes: number;
  error?: string;
};

type FetchSubscriptionResult = {
  name: string;
  url: string;
  ok: boolean;
  nodeCount: number;
  nodes: ProxyNode[];
  entries: ParsedNodeEntry[];
  error?: string;
};

type AppendIpv6Result = {
  nodes: ProxyNode[];
  ipv6Entries: ParsedNodeEntry[];
};

type ParsedSubscriptionContent = {
  nodes: ProxyNode[];
  entries: ParsedNodeEntry[];
};

type ParsedNodeEntry = {
  node: ProxyNode;
  shareLink: string;
};

type ShadowrocketBundle = {
  text: string;
  qrDataUrl: string | null;
  qrError: string | null;
  linkCount: number;
  useBase64: boolean;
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

      if (url.pathname === "/subscription.yaml" && request.method === "GET") {
        const user = await requireUser(request, env);
        const result = await generateConfigForUser(env, user, false);
        return new Response(result.yaml, {
          headers: {
            "content-type": "text/yaml; charset=utf-8",
            "content-disposition": 'attachment; filename="subscription.yaml"',
            "cache-control": "no-store",
          },
        });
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

  if (path === "/api/login" && request.method === "POST") {
    await ensureBootstrapAdmin(env);
    return await login(request, env);
  }

  if (path === "/api/logout" && request.method === "POST") {
    return await logout(request, env);
  }

  if (path === "/api/home" && request.method === "GET") {
    const user = await requireUser(request, env);
    const subscriptionLinkPrefix = await getSetting(env, "home_subscription_link_prefix", "");
    return jsonResponse({ user, subscriptionLinkPrefix });
  }

  if (path === "/api/nodes" && request.method === "GET") {
    await requireUser(request, env);
    const { textTitle, tableTitle, text, table } = await getDisplayContent(env);
    return jsonResponse({ textTitle, tableTitle, text, table });
  }

  if (path === "/api/me" && request.method === "GET") {
    const user = await requireUser(request, env);
    const content = await getDisplayContent(env);
    return jsonResponse({ user, content });
  }

  if (path === "/api/generate" && request.method === "POST") {
    const user = await requireUser(request, env);
    const result = await generateConfigForUser(env, user);
    return jsonResponse({
      yaml: result.yaml,
      nodeCount: result.nodeCount,
      sources: result.sources.map(withoutSourceUrl),
      shadowrocketText: result.shadowrocket.text,
      shadowrocketQrDataUrl: result.shadowrocket.qrDataUrl,
      shadowrocketQrError: result.shadowrocket.qrError,
      shadowrocketLinkCount: result.shadowrocket.linkCount,
      shadowrocketUseBase64: result.shadowrocket.useBase64,
    });
  }

  const admin = await requireAdmin(request, env);

  if (path === "/api/admin/users" && request.method === "GET") {
    return jsonResponse({ users: await listUsers(env) });
  }

  if (path === "/api/admin/users" && request.method === "POST") {
    const body = await readJson<Record<string, unknown>>(request);
    const user = await createUser(env, body);
    return jsonResponse({ user }, 201);
  }

  const userMatch = path.match(/^\/api\/admin\/users\/(\d+)$/);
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
    const textTitle = typeof body.textTitle === "string" ? body.textTitle : DEFAULT_TEXT_TITLE;
    const tableTitle = typeof body.tableTitle === "string" ? body.tableTitle : DEFAULT_TABLE_TITLE;
    const text = typeof body.text === "string" ? body.text : "";
    const table = normalizeDisplayTable(body.table);
    const subscriptionLinkPrefix = typeof body.subscriptionLinkPrefix === "string" ? body.subscriptionLinkPrefix.trim() : "";
    // Keep legacy switches unless explicitly supplied by an older API client.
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
    if (body.shadowrocketUseBase64 !== undefined) settings.shadowrocket_use_base64 = boolField(body.shadowrocketUseBase64) ? "true" : "false";
    if (body.showGenerateButton !== undefined) settings.home_show_generate_button = boolField(body.showGenerateButton) ? "true" : "false";
    if (body.showSubscriptionLinkButton !== undefined) settings.home_show_subscription_link_button = boolField(body.showSubscriptionLinkButton) ? "true" : "false";
    await setSettings(env, settings);
    return jsonResponse(await getDisplayContent(env));
  }

  if (path === "/api/admin/ipv6-mappings" && request.method === "GET") {
    return jsonResponse({ mapping: await getIpv6Mapping(env) });
  }

  if (path === "/api/admin/ipv6-mappings" && request.method === "PUT") {
    const body = await readJson<Record<string, unknown>>(request);
    const mapping = normalizeIpv6Mapping(body.mapping);
    await setSetting(env, "ipv6_mapping", JSON.stringify(mapping));
    return jsonResponse({ mapping });
  }

  if (path === "/api/admin/prefixes" && request.method === "GET") {
    return jsonResponse({ prefixes: await listPrefixes(env, false) });
  }

  if (path === "/api/admin/prefixes" && request.method === "POST") {
    const body = await readJson<Record<string, unknown>>(request);
    const prefix = await createPrefix(env, body);
    return jsonResponse({ prefix }, 201);
  }

  const prefixMatch = path.match(/^\/api\/admin\/prefixes\/(\d+)$/);
  if (prefixMatch && request.method === "PATCH") {
    const body = await readJson<Record<string, unknown>>(request);
    const prefix = await updatePrefix(env, Number(prefixMatch[1]), body);
    return jsonResponse({ prefix });
  }

  if (prefixMatch && request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM subscription_prefixes WHERE id = ?").bind(Number(prefixMatch[1])).run();
    return jsonResponse({ ok: true });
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
    "set-cookie": `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`,
  });
}

async function requireUser(request: Request, env: Env): Promise<SessionUser> {
  const token = getSessionToken(request);
  if (!token) {
    throw new HttpError(401, "请先登录");
  }
  const now = new Date().toISOString();
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.subscription_username, u.is_admin, u.is_active, u.created_at, u.updated_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256Hex(token), now)
    .first<UserRecord>();

  if (!row || row.is_active !== 1) {
    throw new HttpError(401, "登录已失效");
  }
  return toSessionUser(row);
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
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) cookies[key] = decodeURIComponent(value);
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

  if (existing.is_admin === 1 && (!nextIsAdmin || !nextIsActive) && (await countActiveAdmins(env)) <= 1) {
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
  if (existing.is_admin === 1 && (await countActiveAdmins(env)) <= 1) {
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
  shadowrocketUseBase64: boolean;
  subscriptionLinkPrefix: string;
  showGenerateButton: boolean;
  showSubscriptionLinkButton: boolean;
}> {
  const values = await getSettings(env, [
    "node_display_text_title", "node_display_table_title", "node_display_text",
    "node_display_table", "shadowrocket_use_base64", "home_subscription_link_prefix",
    "home_show_generate_button", "home_show_subscription_link_button",
  ]);
  const textTitle = values.node_display_text_title ?? DEFAULT_TEXT_TITLE;
  const tableTitle = values.node_display_table_title ?? DEFAULT_TABLE_TITLE;
  const text = values.node_display_text ?? "";
  const tableRaw = values.node_display_table ?? JSON.stringify(DEFAULT_TABLE);
  const shadowrocketUseBase64 = values.shadowrocket_use_base64 === "true";
  const subscriptionLinkPrefix = values.home_subscription_link_prefix ?? "";
  const showGenerateButton = values.home_show_generate_button !== "false";
  const showSubscriptionLinkButton = values.home_show_subscription_link_button !== "false";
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
    shadowrocketUseBase64,
    subscriptionLinkPrefix,
    showGenerateButton,
    showSubscriptionLinkButton,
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

async function getSetting(env: Env, key: string, fallback: string): Promise<string> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? fallback;
}

async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings(key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
  )
    .bind(key, value)
    .run();
}

async function getIpv6Mapping(env: Env): Promise<Record<string, string[]>> {
  const raw = await getSetting(env, "ipv6_mapping", "{}");
  try {
    return normalizeIpv6Mapping(JSON.parse(raw));
  } catch {
    return {};
  }
}

async function listPrefixes(env: Env, enabledOnly: boolean): Promise<SubscriptionPrefix[]> {
  const sql = enabledOnly
    ? "SELECT * FROM subscription_prefixes WHERE enabled = 1 ORDER BY sort_order ASC, id ASC"
    : "SELECT * FROM subscription_prefixes ORDER BY sort_order ASC, id ASC";
  const result = await env.DB.prepare(sql).all<SubscriptionPrefix>();
  return result.results || [];
}

async function createPrefix(env: Env, body: Record<string, unknown>): Promise<SubscriptionPrefix> {
  const name = stringField(body.name, "前缀名称");
  const urlPrefix = stringField(body.urlPrefix, "订阅链接前缀");
  const enabled = body.enabled === undefined ? 1 : boolField(body.enabled) ? 1 : 0;
  const sortOrder = numberField(body.sortOrder, 0);

  const row = await env.DB.prepare(
    "INSERT INTO subscription_prefixes(name, url_prefix, enabled, sort_order) VALUES (?, ?, ?, ?) RETURNING *",
  ).bind(name, urlPrefix, enabled, sortOrder).first<SubscriptionPrefix>();
  if (!row) throw new HttpError(500, "创建前缀失败");
  return row;
}

async function updatePrefix(env: Env, id: number, body: Record<string, unknown>): Promise<SubscriptionPrefix> {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (body.name !== undefined) {
    sets.push("name = ?");
    values.push(stringField(body.name, "前缀名称"));
  }
  if (body.urlPrefix !== undefined) {
    sets.push("url_prefix = ?");
    values.push(stringField(body.urlPrefix, "订阅链接前缀"));
  }
  if (body.enabled !== undefined) {
    sets.push("enabled = ?");
    values.push(boolField(body.enabled) ? 1 : 0);
  }
  if (body.sortOrder !== undefined) {
    sets.push("sort_order = ?");
    values.push(numberField(body.sortOrder, 0));
  }
  if (sets.length) {
    sets.push("updated_at = CURRENT_TIMESTAMP");
    await env.DB.prepare(`UPDATE subscription_prefixes SET ${sets.join(", ")} WHERE id = ?`).bind(...values, id).run();
  }
  const row = await env.DB.prepare("SELECT * FROM subscription_prefixes WHERE id = ?").bind(id).first<SubscriptionPrefix>();
  if (!row) throw new HttpError(404, "前缀不存在");
  return row;
}

async function generateConfigForUser(
  env: Env,
  user: SessionUser,
  includeShadowrocket = true,
): Promise<{ yaml: string; nodeCount: number; sources: SourceStatus[]; shadowrocket: ShadowrocketBundle }> {
  const [prefixes, settings] = await Promise.all([
    listPrefixes(env, true),
    getSettings(env, ["ipv6_mapping", "shadowrocket_use_base64"]),
  ]);
  if (prefixes.length === 0) {
    throw new HttpError(400, "管理员还没有配置任何订阅链接前缀");
  }

  const subscriptionName = user.subscriptionUsername || user.username;
  const jobs = prefixes.map((prefix) => ({
    name: prefix.name,
    url: buildSubscriptionUrl(prefix.url_prefix, subscriptionName),
  }));
  const fetched = await fetchSubscriptionsWithConcurrency(jobs);
  const sources: SourceStatus[] = [];
  const nodes: ProxyNode[] = [];
  const sourceEntries: ParsedNodeEntry[] = [];

  for (const result of fetched) {
    sources.push({
      name: result.name,
      ok: result.ok,
      nodes: result.nodeCount,
      error: result.error,
    });
    nodes.push(...result.nodes);
    sourceEntries.push(...result.entries);
  }

  if (nodes.length === 0) {
    const details = sources.map((source) => `${source.name}: ${source.error || "未解析到节点"}`).join("；");
    throw new HttpError(502, details ? `没有从订阅源解析到节点。${details}` : "没有从订阅源解析到节点");
  }

  let mapping: Record<string, string[]> = {};
  try { mapping = normalizeIpv6Mapping(JSON.parse(settings.ipv6_mapping ?? "{}")); } catch { /* preserve fallback */ }
  const mapped = appendIpv6Nodes(nodes, sourceEntries, mapping);
  const uniqueNodes = dedupeNodeNames(mapped.nodes);
  const yaml = generateYaml(DEFAULT_TEMPLATE, uniqueNodes);
  const shadowrocketLinks = [...sourceEntries.map((entry) => entry.shareLink), ...mapped.ipv6Entries.map((entry) => entry.shareLink)];
  const shadowrocketUseBase64 = settings.shadowrocket_use_base64 === "true";
  const shadowrocket = includeShadowrocket
    ? buildShadowrocketBundle(shadowrocketLinks, shadowrocketUseBase64)
    : { text: "", qrDataUrl: null, qrError: null, linkCount: 0, useBase64: shadowrocketUseBase64 };
  return { yaml, nodeCount: uniqueNodes.length, sources, shadowrocket };
}

function withoutSourceUrl(source: SourceStatus): SourceStatus {
  return {
    name: source.name,
    ok: source.ok,
    nodes: source.nodes,
    error: source.error,
  };
}

function buildSubscriptionUrl(prefix: string, username: string): string {
  const encoded = encodeURIComponent(username);
  return prefix.includes("{username}") ? prefix.replaceAll("{username}", encoded) : prefix + encoded;
}

async function fetchSubscriptionsWithConcurrency(
  jobs: Array<{ name: string; url: string }>,
): Promise<FetchSubscriptionResult[]> {
  const results: FetchSubscriptionResult[] = new Array(jobs.length);
  let next = 0;
  const deadline = Date.now() + 20000;
  async function consume(): Promise<void> {
    while (next < jobs.length) {
      const index = next++;
      const job = jobs[index];
      results[index] = await fetchSubscription(job.name, job.url, Math.min(8000, deadline - Date.now()));
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, consume));
  return results;
}

async function fetchSubscription(name: string, url: string, timeoutMs: number): Promise<FetchSubscriptionResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, timeoutMs));
  try {
    if (timeoutMs <= 0) throw new Error("订阅生成超出时间预算");
    const response = await fetch(url, { redirect: "follow", signal: controller.signal });
    const content = (await readLimitedResponse(response)).trim();
    if (!response.ok) {
      throw new Error(describeHttpErrorClean(response.status, content));
    }
    const parsed = parseSubscriptionContent(content);
    return {
      name,
      url,
      ok: parsed.nodes.length > 0,
      nodeCount: parsed.nodes.length,
      nodes: parsed.nodes,
      entries: parsed.entries,
      error: parsed.nodes.length ? undefined : describeUnparsedContent(content, response.headers.get("content-type") || ""),
    };
  } catch (error) {
    return {
      name,
      url,
      ok: false,
      nodeCount: 0,
      nodes: [],
      entries: [],
      error: controller.signal.aborted ? "订阅源请求超时" : error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readLimitedResponse(response: Response): Promise<string> {
  const limit = 2 * 1024 * 1024;
  if (Number(response.headers.get("content-length") || 0) > limit) {
    await response.body?.cancel();
    throw new Error("订阅源响应超过 2 MiB");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new Error("订阅源响应超过 2 MiB");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function describeHttpError(status: number, body = ""): string {
  const detail = summarizeHttpErrorBody(body);
  if (status === 403) {
    return `HTTP 403，源站或中转拒绝请求；请检查 relay token、订阅接口权限、来源 IP、防火墙或访问路径${detail}`;
  }
  if (status === 401) {
    return `HTTP 401，订阅接口或中转需要认证${detail}`;
  }
  if (status === 404) {
    return `HTTP 404，订阅链接或中转路径不存在，请检查前缀、用户订阅名和 relay 地址${detail}`;
  }
  if (status === 429) {
    return `HTTP 429，订阅源或中转限流${detail}`;
  }
  return `HTTP ${status}${detail}`;
}

function summarizeHttpErrorBody(body: string): string {
  const text = body.trim();
  if (!text) return "";
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const error = typeof data.error === "string" ? data.error : "";
    if (error) return `：${error.slice(0, 180)}`;
  } catch {
    // Not JSON; fall through to a plain-text sample.
  }
  const sample = text.replace(/\s+/g, " ").slice(0, 180);
  return sample ? `：${sample}` : "";
}

function describeHttpErrorClean(status: number, body = ""): string {
  const detail = summarizeHttpErrorBodyClean(body);
  if (status === 403) {
    return `HTTP 403, subscription source refused the request. Check subscription permissions, source IP, firewall, or path${detail}`;
  }
  if (status === 401) {
    return `HTTP 401, subscription source requires authentication${detail}`;
  }
  if (status === 404) {
    return `HTTP 404, subscription URL does not exist. Check prefix and subscription username${detail}`;
  }
  if (status === 429) {
    return `HTTP 429, subscription source is rate limited${detail}`;
  }
  return `HTTP ${status}${detail}`;
}

function summarizeHttpErrorBodyClean(body: string): string {
  const text = body.trim();
  if (!text) return "";
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const error = typeof data.error === "string" ? data.error : "";
    if (error) return `: ${error.slice(0, 180)}`;
  } catch {
    // Not JSON; fall through to a plain-text sample.
  }
  const sample = text.replace(/\s+/g, " ").slice(0, 180);
  return sample ? `: ${sample}` : "";
}

function parseSubscriptionContent(content: string): ParsedSubscriptionContent {
  const rawJsonNodes = parseSingboxJsonContent(content);
  if (rawJsonNodes.length) {
    return { nodes: rawJsonNodes, entries: [] };
  }

  let decoded = content;
  try {
    decoded = decodeBase64Utf8(content);
  } catch {
    decoded = content;
  }

  const decodedJsonNodes = decoded === content ? [] : parseSingboxJsonContent(decoded);
  if (decodedJsonNodes.length) {
    return { nodes: decodedJsonNodes, entries: [] };
  }

  const clashYamlNodes = parseClashYaml(decoded);
  if (clashYamlNodes.length) {
    return { nodes: clashYamlNodes, entries: [] };
  }

  const nodes: ProxyNode[] = [];
  const entries: ParsedNodeEntry[] = [];
  for (const line of decoded.split(/\r?\n/)) {
    const item = line.trim();
    if (!item) continue;
    const node = parseNodeUrl(item);
    if (node) {
      nodes.push(node);
      entries.push({ node, shareLink: item });
    }
  }
  return { nodes, entries };
}

function parseSingboxJsonContent(content: string): ProxyNode[] {
  try {
    const data = JSON.parse(content) as Record<string, unknown>;
    return Array.isArray(data.outbounds) ? parseSingboxJson(data) : [];
  } catch {
    return [];
  }
}

function describeUnparsedContent(content: string, contentType: string): string {
  const sample = content.slice(0, 300).trim().toLowerCase();
  if (contentType.includes("text/html") || sample.startsWith("<!doctype html") || sample.startsWith("<html")) {
    return "订阅源返回的是 HTML 页面，不是订阅内容；请检查前缀是否填成了管理面板地址，应该使用真正的订阅接口";
  }
  if (!content) {
    return "订阅源返回空内容";
  }
  if (sample.includes("login") || sample.includes("password")) {
    return "订阅源看起来返回了登录页面，请检查订阅接口是否需要认证或前缀是否正确";
  }
  return "订阅源返回内容无法识别；当前支持原始节点链接、base64 节点链接列表、Sing-Box JSON、Clash/Mihomo YAML";
}

function parseClashYaml(content: string): ProxyNode[] {
  if (!/^proxies:\s*$/m.test(content)) {
    return [];
  }

  const block = extractRootBlock(content, "proxies");
  const nodes: ProxyNode[] = [];
  let current: ProxyNode | null = null;
  let arrayKey: string | null = null;
  let objectKey: string | null = null;

  const pushCurrent = () => {
    if (!current) return;
    if (current.name && current.type && current.server) {
      if (current.type === "hy2") current.type = "hysteria2";
      nodes.push(current);
    }
  };

  for (let i = 0; i < block.length; i += 1) {
    const line = block[i];
    const itemMatch = line.match(/^  -\s+(.+)$/);
    if (itemMatch) {
      pushCurrent();
      current = { name: "undefined", type: "", server: "" };
      arrayKey = null;
      objectKey = null;
      applyYamlPair(current, itemMatch[1]);
      continue;
    }

    if (!current) continue;

    const pairMatch = line.match(/^    ([A-Za-z0-9_-]+):\s*(.*)$/);
    if (pairMatch) {
      const key = pairMatch[1];
      const rawValue = pairMatch[2];
      arrayKey = null;
      objectKey = null;
      if (rawValue === "") {
        const next = block[i + 1] || "";
        if (/^      -\s+/.test(next)) {
          current[key] = [];
          arrayKey = key;
        } else {
          current[key] = {};
          objectKey = key;
        }
      } else {
        current[key] = parseYamlValueForKey(key, rawValue);
      }
      continue;
    }

    const arrayMatch = line.match(/^      -\s+(.+)$/);
    if (arrayMatch && arrayKey && Array.isArray(current[arrayKey])) {
      (current[arrayKey] as string[]).push(String(parseYamlScalar(arrayMatch[1])));
      continue;
    }

    const objectMatch = line.match(/^      ([A-Za-z0-9_-]+):\s*(.*)$/);
    if (objectMatch && objectKey && isRecord(current[objectKey])) {
      (current[objectKey] as Record<string, unknown>)[objectMatch[1]] = parseYamlValueForKey(objectMatch[1], objectMatch[2]);
    }
  }

  pushCurrent();
  return nodes.filter((node) => ["vless", "tuic", "hysteria2", "trojan"].includes(node.type));
}

function applyYamlPair(target: ProxyNode, text: string): void {
  const index = text.indexOf(":");
  if (index === -1) return;
  const key = text.slice(0, index).trim();
  const rawValue = text.slice(index + 1).trim();
  target[key] = parseYamlValueForKey(key, rawValue);
}

function parseYamlValueForKey(key: string, rawValue: string): unknown {
  const value = parseYamlScalar(rawValue);
  if (["port", "server_port"].includes(key)) {
    const port = Number(value);
    return Number.isFinite(port) ? port : value;
  }
  if (["udp", "tls", "skip-cert-verify", "fast-open"].includes(key)) {
    return String(value).toLowerCase() === "true";
  }
  return value;
}

function parseSingboxJson(data: Record<string, unknown>): ProxyNode[] {
  const outbounds = Array.isArray(data.outbounds) ? data.outbounds : [];
  const nodes: ProxyNode[] = [];
  for (const outbound of outbounds) {
    if (!isRecord(outbound)) continue;
    const type = String(outbound.type || "");
    try {
      if (type === "vless") nodes.push(parseSingboxVless(outbound));
      if (type === "tuic") nodes.push(parseSingboxTuic(outbound));
      if (type === "hysteria2") nodes.push(parseSingboxHy2(outbound));
      if (type === "trojan") nodes.push(parseSingboxTrojan(outbound));
    } catch {
      // Ignore malformed individual outbounds.
    }
  }
  return nodes;
}

function parseSingboxVless(out: Record<string, unknown>): ProxyNode {
  const tls = isRecord(out.tls) ? out.tls : {};
  const reality = isRecord(tls.reality) ? tls.reality : {};
  const transport = isRecord(out.transport) ? out.transport : {};
  const node: ProxyNode = {
    name: String(out.tag || "undefined"),
    type: "vless",
    server: String(out.server || ""),
    port: Number(out.server_port || 0),
    uuid: String(out.uuid || ""),
    network: String(transport.type || "tcp"),
    udp: singboxAllowsUdp(out),
    tls: Boolean(tls.enabled),
  };
  if (node.tls) {
    node.servername = String(tls.server_name || "");
    if (Boolean(reality.enabled)) {
      node["client-fingerprint"] = getNestedString(tls, ["utls", "fingerprint"], "chrome");
      node["reality-opts"] = {
        "public-key": String(reality.public_key || ""),
        "short-id": String(reality.short_id || ""),
      };
    }
  }
  if (out.flow) node.flow = String(out.flow);
  return node;
}

function parseSingboxTuic(out: Record<string, unknown>): ProxyNode {
  const tls = isRecord(out.tls) ? out.tls : {};
  const node: ProxyNode = {
    name: String(out.tag || "undefined"),
    type: "tuic",
    server: String(out.server || ""),
    port: Number(out.server_port || 0),
    uuid: String(out.uuid || ""),
    password: String(out.password || ""),
    sni: String(tls.server_name || ""),
    "skip-cert-verify": Boolean(tls.insecure),
    "congestion-controller": String(out.congestion_control || "bbr"),
    "udp-relay-mode": "native",
  };
  if (Array.isArray(tls.alpn)) node.alpn = tls.alpn.map(String);
  return node;
}

function parseSingboxHy2(out: Record<string, unknown>): ProxyNode {
  const tls = isRecord(out.tls) ? out.tls : {};
  const obfs = isRecord(out.obfs) ? out.obfs : {};
  const node: ProxyNode = {
    name: String(out.tag || "undefined"),
    type: "hysteria2",
    server: String(out.server || ""),
    port: Number(out.server_port || 0),
    password: String(out.password || ""),
    alpn: Array.isArray(tls.alpn) ? tls.alpn.map(String) : ["h3"],
    ports: String(out.ports || "20000-50000"),
    "skip-cert-verify": Boolean(tls.insecure),
    udp: true,
    "fast-open": false,
  };
  if (tls.server_name) node.sni = String(tls.server_name);
  if (obfs.type) {
    node.obfs = String(obfs.type);
    node["obfs-password"] = String(obfs.password || "");
  }
  return node;
}

function parseSingboxTrojan(out: Record<string, unknown>): ProxyNode {
  const tls = isRecord(out.tls) ? out.tls : {};
  const transport = isRecord(out.transport) ? out.transport : {};
  const node: ProxyNode = {
    name: String(out.tag || "undefined"),
    type: "trojan",
    server: String(out.server || ""),
    port: Number(out.server_port || 0),
    password: String(out.password || ""),
    udp: singboxAllowsUdp(out),
    sni: String(tls.server_name || ""),
    "skip-cert-verify": Boolean(tls.insecure),
    network: String(transport.type || "tcp"),
  };
  if (Array.isArray(tls.alpn)) node.alpn = tls.alpn.map(String);
  const fingerprint = getNestedString(tls, ["utls", "fingerprint"], "");
  if (fingerprint) node["client-fingerprint"] = fingerprint;
  return node;
}

function singboxAllowsUdp(out: Record<string, unknown>): boolean {
  const network = out.network;
  if (!network) return out.udp_over_tcp !== false;
  const list = Array.isArray(network) ? network.map(String) : [String(network)];
  return list.includes("udp") && out.udp_over_tcp !== false;
}

function parseNodeUrl(line: string): ProxyNode | null {
  try {
    const parsed = new URL(line);
    const scheme = parsed.protocol.replace(":", "").toLowerCase();
    const q = (key: string, fallback = "") => parsed.searchParams.get(key) || fallback;
    const alpn = parseAlpn(q("alpn"));
    const insecure = q("insecure") === "1" || q("allow_insecure") === "1";
    const name = decodeURIComponent(parsed.hash ? parsed.hash.slice(1) : "undefined") || "undefined";
    const node: ProxyNode = {
      name,
      server: parsed.hostname.replace(/^\[|\]$/g, ""),
      port: parsed.port ? Number(parsed.port) : undefined,
      type: scheme === "hy2" ? "hysteria2" : scheme,
    };

    if (scheme === "trojan") {
      node.password = decodeURIComponent(parsed.password || parsed.username || "");
      node.udp = !["0", "false"].includes(q("udp").toLowerCase());
      if (q("sni")) node.sni = q("sni");
      if (alpn) node.alpn = alpn;
      node["skip-cert-verify"] = insecure;
      if (q("fp")) node["client-fingerprint"] = q("fp");
      return node;
    }

    if (scheme === "hysteria2" || scheme === "hy2") {
      node.password = decodeURIComponent(parsed.password || parsed.username || "");
      node.alpn = alpn || ["h3"];
      node.ports = q("ports", "20000-50000");
      node["skip-cert-verify"] =
        insecure || q("skip-cert-verify") === "1" || q("skip_cert_verify") === "1";
      node.udp = true;
      const obfs = q("obfs") || q("obfs-type") || q("obfs_type");
      if (obfs && obfs !== "none") {
        node.obfs = obfs;
        node["obfs-password"] = q("obfs-password") || q("obfs_password");
      }
      node["fast-open"] = ["1", "true", "True"].includes(q("fast-open") || q("fastopen"));
      if (q("sni")) node.sni = q("sni");
      return node;
    }

    if (scheme === "vless") {
      node.uuid = decodeURIComponent(parsed.username || "");
      if (q("flow")) node.flow = q("flow");
      node.network = q("type", "tcp");
      node.udp = true;
      const security = q("security");
      if (security === "tls" || security === "reality") {
        node.tls = true;
        if (q("sni")) node.servername = q("sni");
        if (alpn) node.alpn = alpn;
        if (insecure) node["skip-cert-verify"] = true;
        if (q("fp")) node["client-fingerprint"] = q("fp");
        if (security === "reality") {
          node["reality-opts"] = {
            "public-key": q("pbk"),
            "short-id": q("sid"),
          };
        }
      }
      return node;
    }

    if (scheme === "tuic") {
      node.uuid = decodeURIComponent(parsed.username || "");
      node.password = decodeURIComponent(parsed.password || "");
      node["congestion-controller"] = q("congestion_control", "bbr");
      node["udp-relay-mode"] = "native";
      if (q("sni")) node.sni = q("sni");
      if (alpn) node.alpn = alpn;
      if (insecure) node["skip-cert-verify"] = true;
      return node;
    }
  } catch {
    return null;
  }
  return null;
}

function parseAlpn(value: string): string[] | null {
  if (!value) return null;
  return decodeURIComponent(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function appendIpv6Nodes(
  nodes: ProxyNode[],
  entries: ParsedNodeEntry[],
  mapping: Record<string, string[]>,
): AppendIpv6Result {
  const output = nodes.map((node) => ({ ...node }));
  const ipv6Entries: ParsedNodeEntry[] = [];
  for (const node of nodes) {
    if (!["tuic", "hysteria2"].includes(node.type)) continue;
    const candidates = mapping[node.server];
    if (!candidates || candidates.length === 0) continue;
    const ipv6 = candidates[Math.floor(Math.random() * candidates.length)];
    const clone = structuredClone(node) as ProxyNode;
    clone.name = `${node.name}-ipv6`;
    clone.server = ipv6;
    if (clone.type === "hysteria2") {
      clone.ports = "20000-50000";
    }
    output.push(clone);
    const sourceEntry = entries.find((entry) => entry.node === node);
    if (sourceEntry) {
      const shareLink = deriveIpv6ShareLink(sourceEntry.shareLink, clone.name, ipv6, clone.type);
      if (shareLink) {
        ipv6Entries.push({ node: clone, shareLink });
      }
    }
  }
  return { nodes: output, ipv6Entries };
}

function deriveIpv6ShareLink(sourceLink: string, nextName: string, ipv6: string, nodeType: string): string | null {
  try {
    const parsed = new URL(sourceLink);
    const port = parsed.port;
    if (!port) return null;
    parsed.host = `[${ipv6}]:${port}`;
    parsed.hash = encodeURIComponent(nextName);
    if (nodeType === "hysteria2") {
      parsed.searchParams.set("ports", "20000-50000");
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function dedupeNodeNames(nodes: ProxyNode[]): ProxyNode[] {
  const seen = new Set<string>();
  return nodes.map((node) => {
    const next = { ...node };
    const original = next.name || "undefined";
    let name = original;
    let index = 1;
    while (seen.has(name)) {
      name = `${original}_${index}`;
      index += 1;
    }
    seen.add(name);
    next.name = name;
    return normalizeNode(next);
  });
}

function normalizeNode(node: ProxyNode): ProxyNode {
  const clean = { ...node };
  if ("server_port" in clean && !clean.port) {
    clean.port = Number(clean.server_port);
    delete clean.server_port;
  }
  if (clean.type !== "vless") {
    delete clean.network;
  }
  for (const field of ["stack", "strict_route", "platform", "inbounds", "outbounds"]) {
    delete clean[field];
  }
  if (clean.type === "tuic") {
    delete clean.udp;
  }
  if (clean.type === "hysteria2") {
    const normalized: ProxyNode = {
      name: clean.name,
      type: "hysteria2",
      server: clean.server,
      port: Number(clean.port || 0),
      password: clean.password,
      alpn: Array.isArray(clean.alpn) ? clean.alpn : ["h3"],
      ports: String(clean.ports || "20000-50000"),
      "skip-cert-verify": Boolean(clean["skip-cert-verify"]),
      udp: true,
      "fast-open": Boolean(clean["fast-open"]),
    };
    if (clean.obfs) normalized.obfs = clean.obfs;
    if (clean["obfs-password"]) normalized["obfs-password"] = clean["obfs-password"];
    if (clean.sni) normalized.sni = clean.sni;
    return normalized;
  }
  return clean;
}

function sanitizeNode(node: ProxyNode): Record<string, unknown> {
  return {
    name: node.name,
    type: node.type,
    server: node.server,
    port: node.port,
    network: node.network,
    sni: node.sni || node.servername,
  };
}

function buildShadowrocketBundle(links: string[], useBase64: boolean): ShadowrocketBundle {
  const rawText = links.join("\n");
  const text = useBase64 ? utf8ToBase64(rawText) : rawText;
  let qrDataUrl: string | null = null;
  let qrError: string | null = null;

  if (text) {
    try {
      const qr = qrcode(0, "L");
      qr.addData(text, "Byte");
      qr.make();
      const svg = qr.createSvgTag({ cellSize: 4, margin: 3, scalable: true });
      qrDataUrl = `data:image/svg+xml;base64,${utf8ToBase64(svg)}`;
    } catch {
      qrError = useBase64
        ? "节点链接过多，单个二维码容量不足；请复制 base64 文本导入。"
        : "节点链接过多，单个二维码容量不足；请复制节点链接文本导入。";
    }
  }

  return {
    text,
    qrDataUrl,
    qrError,
    linkCount: links.length,
    useBase64,
  };
}

function nodeToShareLink(node: ProxyNode): string | null {
  if (!node.server || !node.port) return null;
  if (node.type === "vless") return vlessShareLink(node);
  if (node.type === "trojan") return trojanShareLink(node);
  if (node.type === "hysteria2") return hysteria2ShareLink(node);
  if (node.type === "tuic") return tuicShareLink(node);
  return null;
}

function vlessShareLink(node: ProxyNode): string {
  const params = new URLSearchParams();
  params.set("type", String(node.network || "tcp"));
  const reality = isRecord(node["reality-opts"]) ? node["reality-opts"] : null;
  const security = reality ? "reality" : node.tls ? "tls" : "none";
  params.set("security", security);
  if (node.servername) params.set("sni", String(node.servername));
  if (node.flow) params.set("flow", String(node.flow));
  if (node["client-fingerprint"]) params.set("fp", String(node["client-fingerprint"]));
  if (Array.isArray(node.alpn) && node.alpn.length) params.set("alpn", node.alpn.map(String).join(","));
  if (node["skip-cert-verify"]) params.set("allow_insecure", "1");
  if (reality) {
    if (reality["public-key"]) params.set("pbk", String(reality["public-key"]));
    if (reality["short-id"]) params.set("sid", String(reality["short-id"]));
  }
  return `vless://${encodeURIComponent(String(node.uuid || ""))}@${formatShareHost(node.server)}:${node.port}?${params.toString()}#${encodeURIComponent(node.name)}`;
}

function trojanShareLink(node: ProxyNode): string {
  const params = new URLSearchParams();
  params.set("security", "tls");
  if (node.sni) params.set("sni", String(node.sni));
  if (node["skip-cert-verify"]) params.set("allow_insecure", "1");
  if (node["client-fingerprint"]) params.set("fp", String(node["client-fingerprint"]));
  if (Array.isArray(node.alpn) && node.alpn.length) params.set("alpn", node.alpn.map(String).join(","));
  return `trojan://${encodeURIComponent(String(node.password || ""))}@${formatShareHost(node.server)}:${node.port}?${params.toString()}#${encodeURIComponent(node.name)}`;
}

function hysteria2ShareLink(node: ProxyNode): string {
  const params = new URLSearchParams();
  if (node.sni) params.set("sni", String(node.sni));
  if (node["skip-cert-verify"]) params.set("insecure", "1");
  if (Array.isArray(node.alpn) && node.alpn.length) params.set("alpn", node.alpn.map(String).join(","));
  if (node.ports) params.set("ports", String(node.ports));
  if (node.obfs) params.set("obfs", String(node.obfs));
  if (node["obfs-password"]) params.set("obfs-password", String(node["obfs-password"]));
  if (node["fast-open"]) params.set("fast-open", "1");
  const query = params.toString();
  return `hysteria2://${encodeURIComponent(String(node.password || ""))}@${formatShareHost(node.server)}:${node.port}${query ? `?${query}` : ""}#${encodeURIComponent(node.name)}`;
}

function tuicShareLink(node: ProxyNode): string {
  const params = new URLSearchParams();
  params.set("congestion_control", String(node["congestion-controller"] || "bbr"));
  params.set("udp_relay_mode", String(node["udp-relay-mode"] || "native"));
  if (node.sni) params.set("sni", String(node.sni));
  if (node["skip-cert-verify"]) params.set("allow_insecure", "1");
  if (Array.isArray(node.alpn) && node.alpn.length) params.set("alpn", node.alpn.map(String).join(","));
  return `tuic://${encodeURIComponent(String(node.uuid || ""))}:${encodeURIComponent(String(node.password || ""))}@${formatShareHost(node.server)}:${node.port}?${params.toString()}#${encodeURIComponent(node.name)}`;
}

function formatShareHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function utf8ToBase64(value: string): string {
  return bytesToBase64(new TextEncoder().encode(value));
}

function generateYaml(template: string, nodes: ProxyNode[]): string {
  const proxyNames = nodes.map((node) => node.name);
  const withGroups = updateProxyGroups(template, proxyNames);
  return replaceRootBlock(withGroups, "proxies", serializeProxyList(nodes));
}

function extractRootBlock(template: string, key: string): string[] {
  const lines = normalizeNewlines(template).split("\n");
  const start = lines.findIndex((line) => line === `${key}:` || line.startsWith(`${key}: `));
  if (start === -1) return [];
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^[A-Za-z0-9_-]+:/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end);
}

function replaceRootBlock(template: string, key: string, body: string): string {
  const lines = normalizeNewlines(template).split("\n");
  const start = lines.findIndex((line) => line === `${key}:` || line.startsWith(`${key}: `));
  if (start === -1) {
    return `${template.trimEnd()}\n\n${key}:\n${body}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^[A-Za-z0-9_-]+:/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return [...lines.slice(0, start), `${key}:`, ...body.split("\n"), ...lines.slice(end)].join("\n").trimEnd() + "\n";
}

function updateProxyGroups(template: string, newNodeNames: string[]): string {
  const lines = normalizeNewlines(template).split("\n");
  const start = lines.findIndex((line) => line === "proxy-groups:" || line.startsWith("proxy-groups: "));
  if (start === -1) return template;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^[A-Za-z0-9_-]+:/.test(lines[i])) {
      end = i;
      break;
    }
  }

  const output = [...lines.slice(0, start)];
  const block = lines.slice(start, end);
  const groupNames = extractProxyGroupNames(block);
  for (let i = 0; i < block.length; i += 1) {
    const line = block[i];
    output.push(line);
    if (!/^    proxies:\s*$/.test(line)) {
      continue;
    }
    const existing: string[] = [];
    let j = i + 1;
    while (j < block.length && /^      -\s+/.test(block[j])) {
      existing.push(parseYamlScalar(block[j].replace(/^      -\s+/, "")));
      j += 1;
    }
    const keep = existing.filter((name) => isProxyGroupReference(name, groupNames));
    const merged = [...keep, ...newNodeNames];
    const deduped = [...new Set(merged)];
    for (const name of deduped) {
      output.push(`      - ${yamlScalar(name)}`);
    }
    i = j - 1;
  }

  output.push(...lines.slice(end));
  return output.join("\n");
}

function extractProxyGroupNames(block: string[]): Set<string> {
  const names = new Set<string>();
  for (const line of block) {
    const match = line.match(/^  -\s+name:\s*(.+?)\s*$/);
    if (match) names.add(parseYamlScalar(match[1]));
  }
  return names;
}

function isProxyGroupReference(name: string, groupNames: Set<string>): boolean {
  return groupNames.has(name) || ["DIRECT", "REJECT", "REJECT-DROP", "PASS", "GLOBAL"].includes(name);
}

function serializeProxyList(nodes: ProxyNode[]): string {
  return nodes.map((node) => serializeObjectAsListItem(node, 2)).join("\n");
}

function serializeObjectAsListItem(object: Record<string, unknown>, indent: number): string {
  const keys = orderedKeys(object);
  const lines: string[] = [];
  keys.forEach((key, index) => {
    appendYamlKey(lines, key, object[key], indent, index === 0 ? "- " : "  ");
  });
  return lines.join("\n");
}

function appendYamlKey(lines: string[], key: string, value: unknown, indent: number, prefix: string): void {
  const base = " ".repeat(indent) + prefix;
  if (Array.isArray(value)) {
    lines.push(`${base}${key}:`);
    for (const item of value) {
      lines.push(`${" ".repeat(indent + prefix.length + 2)}- ${yamlScalar(item)}`);
    }
    return;
  }
  if (isRecord(value)) {
    lines.push(`${base}${key}:`);
    for (const childKey of orderedKeys(value)) {
      appendYamlKey(lines, childKey, value[childKey], indent + prefix.length + 2, "");
    }
    return;
  }
  if (value === undefined || value === null || value === "") {
    return;
  }
  lines.push(`${base}${key}: ${yamlScalar(value)}`);
}

function orderedKeys(object: Record<string, unknown>): string[] {
  const order = [
    "name",
    "type",
    "server",
    "port",
    "uuid",
    "password",
    "network",
    "udp",
    "tls",
    "servername",
    "sni",
    "flow",
    "packet-encoding",
    "client-fingerprint",
    "skip-cert-verify",
    "congestion-controller",
    "udp-relay-mode",
    "alpn",
    "ports",
    "obfs",
    "obfs-password",
    "fast-open",
    "reality-opts",
  ];
  return [...order.filter((key) => key in object), ...Object.keys(object).filter((key) => !order.includes(key))];
}

function yamlScalar(value: unknown): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0";
  if (typeof value === "boolean") return value ? "true" : "false";
  const text = String(value);
  if (!text) return '""';
  if (
    /(^\s|\s$|[:#,[\]{}&*!|>'"%@`])/.test(text) ||
    /^(true|false|null|yes|no|on|off|[-+]?\d+(\.\d+)?)$/i.test(text)
  ) {
    return JSON.stringify(text);
  }
  return text;
}

function parseYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function normalizeDisplayTable(value: unknown): DisplayTable {
  if (!isRecord(value)) return DEFAULT_TABLE;
  const columns = Array.isArray(value.columns) ? value.columns.map((item) => String(item).trim()) : [];
  const safeColumns = columns.length ? columns.slice(0, 30) : DEFAULT_TABLE.columns;
  const rows = Array.isArray(value.rows) ? value.rows : [];
  return {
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

function normalizeIpv6Mapping(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) {
    throw new HttpError(400, "IPv6 映射必须是 JSON 对象");
  }
  const mapping: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(value)) {
    if (!Array.isArray(list)) {
      throw new HttpError(400, `映射 ${key} 必须是数组`);
    }
    const values = list.map((item) => String(item).trim()).filter(Boolean);
    if (values.length) mapping[key.trim()] = values;
  }
  return mapping;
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

function numberField(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getNestedString(record: Record<string, unknown>, path: string[], fallback: string): string {
  let current: unknown = record;
  for (const item of path) {
    if (!isRecord(current)) return fallback;
    current = current[item];
  }
  return typeof current === "string" ? current : fallback;
}

function decodeBase64Utf8(input: string): string {
  const compact = input.trim().replace(/\s+/g, "");
  if (!compact) {
    throw new Error("empty base64");
  }
  const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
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
    return (await request.json()) as T;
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

