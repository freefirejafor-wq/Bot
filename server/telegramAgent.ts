import fs from "fs";
import path from "path";
import vm from "vm";
import zlib from "zlib";
import dns from "dns/promises";
import net from "net";

export type ModelEngineId =
  | "notrack-c"
  | "notrack-a"
  | "gemini-4-carbon"
  | "gemini-4-argon"
  | "gemini-4-hydrogen";

export interface IncomingAttachment {
  name: string;
  mimeType: string;
  data?: string;
  textContent?: string;
}

export interface IncomingMessage {
  role: "user" | "model";
  content: string;
  attachments?: IncomingAttachment[];
}

export interface AgentToolSettings {
  webSearch: boolean;
  codeSandbox: boolean;
  memoryAndReminders: boolean;
  fileGenerator: boolean;
  githubInspector: boolean;
}

export interface TelegramAgentConfig {
  agentEnabled: boolean;
  maxSteps: number;
  allowedChatIds: string[];
  enabledTools: AgentToolSettings;
}

export interface MemoryItem {
  key: string;
  value: string;
  updatedAt: number;
}

export interface ReminderItem {
  id: string;
  chatId: number;
  message: string;
  triggerAt: number;
  createdAt: number;
}

export interface AgentLogEntry {
  id: string;
  timestamp: number;
  chatId: number;
  type: "tool" | "info" | "error" | "done";
  summary: string;
}

export interface GeneratedFileItem {
  filename: string;
  content: string;
}

export interface TelegramBotConfigFile {
  botToken: string;
  defaultModel: ModelEngineId;
  systemPrompt: string;
  botUsername: string | null;
  botName: string | null;
  agentConfig?: Partial<TelegramAgentConfig>;
}

export interface ConnectedGithubRepo {
  repo: string; // owner/repo
  token?: string;
  branch?: string;
  connectedAt: number;
}

export interface PersistedAgentState {
  memories: Record<string, MemoryItem[]>;
  chatAgentEnabled: Record<string, boolean>;
  chatRoleInstruction: Record<string, string>;
  chatModelOverride: Record<string, ModelEngineId>;
  connectedGithub: Record<string, ConnectedGithubRepo>;
  reminders: ReminderItem[];
}

export interface SharedChatSnapshot {
  id: string;
  title: string;
  modelName: string;
  createdAt: number;
  messages: Array<{ role: "user" | "model"; content: string; modelUsed?: string }>;
}

export const DEFAULT_AGENT_CONFIG: TelegramAgentConfig = {
  agentEnabled: true,
  maxSteps: 6,
  allowedChatIds: [],
  enabledTools: {
    webSearch: true,
    codeSandbox: true,
    memoryAndReminders: true,
    fileGenerator: true,
    githubInspector: true,
  },
};

export const BOT_DATA_DIR = path.join(process.cwd(), ".bot-data");
export const TG_CONFIG_FILE = path.join(BOT_DATA_DIR, "tg_bot_config.json");
export const TG_STATE_FILE = path.join(BOT_DATA_DIR, "tg_agent_state.json");
export const SHARES_FILE = path.join(BOT_DATA_DIR, "shares.json");

function ensureBotDataDir() {
  if (!fs.existsSync(BOT_DATA_DIR)) {
    fs.mkdirSync(BOT_DATA_DIR, { recursive: true });
  }
}

export function normalizeAgentConfig(
  partial?: Partial<TelegramAgentConfig> | null
): TelegramAgentConfig {
  const maxStepsRaw = Number(partial?.maxSteps ?? DEFAULT_AGENT_CONFIG.maxSteps);
  const maxSteps = Number.isFinite(maxStepsRaw)
    ? Math.min(10, Math.max(2, Math.round(maxStepsRaw)))
    : DEFAULT_AGENT_CONFIG.maxSteps;

  const allowedChatIds = Array.isArray(partial?.allowedChatIds)
    ? partial.allowedChatIds.map((s) => String(s).trim()).filter(Boolean)
    : [];

  return {
    agentEnabled:
      typeof partial?.agentEnabled === "boolean"
        ? partial.agentEnabled
        : DEFAULT_AGENT_CONFIG.agentEnabled,
    maxSteps,
    allowedChatIds,
    enabledTools: {
      webSearch:
        partial?.enabledTools?.webSearch ??
        DEFAULT_AGENT_CONFIG.enabledTools.webSearch,
      codeSandbox:
        partial?.enabledTools?.codeSandbox ??
        DEFAULT_AGENT_CONFIG.enabledTools.codeSandbox,
      memoryAndReminders:
        partial?.enabledTools?.memoryAndReminders ??
        DEFAULT_AGENT_CONFIG.enabledTools.memoryAndReminders,
      fileGenerator:
        partial?.enabledTools?.fileGenerator ??
        DEFAULT_AGENT_CONFIG.enabledTools.fileGenerator,
      githubInspector:
        partial?.enabledTools?.githubInspector ??
        DEFAULT_AGENT_CONFIG.enabledTools.githubInspector,
    },
  };
}

export function loadBotConfigFile(): TelegramBotConfigFile | null {
  try {
    ensureBotDataDir();
    if (fs.existsSync(TG_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(TG_CONFIG_FILE, "utf-8"));
    }
    // Migrate legacy config if it exists
    const legacyPath = "/tmp/notrack_tg_bot.json";
    if (fs.existsSync(legacyPath)) {
      const legacy = JSON.parse(fs.readFileSync(legacyPath, "utf-8"));
      saveBotConfigFile(legacy);
      return legacy;
    }
  } catch {
    // ignore corrupt config
  }
  return null;
}

export function saveBotConfigFile(config: TelegramBotConfigFile) {
  try {
    ensureBotDataDir();
    fs.writeFileSync(TG_CONFIG_FILE, JSON.stringify(config, null, 2), "utf-8");
  } catch {
    // ignore write errors
  }
}

export function deleteBotConfigFile() {
  try {
    if (fs.existsSync(TG_CONFIG_FILE)) {
      fs.unlinkSync(TG_CONFIG_FILE);
    }
  } catch {
    // ignore
  }
}

export function loadPersistedAgentState(): PersistedAgentState {
  try {
    ensureBotDataDir();
    if (fs.existsSync(TG_STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TG_STATE_FILE, "utf-8"));
      return {
        memories: parsed.memories && typeof parsed.memories === "object" ? parsed.memories : {},
        chatAgentEnabled:
          parsed.chatAgentEnabled && typeof parsed.chatAgentEnabled === "object"
            ? parsed.chatAgentEnabled
            : {},
        chatRoleInstruction:
          parsed.chatRoleInstruction && typeof parsed.chatRoleInstruction === "object"
            ? parsed.chatRoleInstruction
            : {},
        chatModelOverride:
          parsed.chatModelOverride && typeof parsed.chatModelOverride === "object"
            ? parsed.chatModelOverride
            : {},
        connectedGithub:
          parsed.connectedGithub && typeof parsed.connectedGithub === "object"
            ? parsed.connectedGithub
            : {},
        reminders: Array.isArray(parsed.reminders) ? parsed.reminders : [],
      };
    }
  } catch {
    // ignore corrupt state
  }
  return {
    memories: {},
    chatAgentEnabled: {},
    chatRoleInstruction: {},
    chatModelOverride: {},
    connectedGithub: {},
    reminders: [],
  };
}

export function saveSharedChat(snapshot: SharedChatSnapshot) {
  try {
    ensureBotDataDir();
    let all: Record<string, SharedChatSnapshot> = {};
    if (fs.existsSync(SHARES_FILE)) {
      all = JSON.parse(fs.readFileSync(SHARES_FILE, "utf-8")) || {};
    }
    all[snapshot.id] = snapshot;
    // Keep up to 200 most recent shared chats
    const entries = Object.entries(all).sort(
      (a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0)
    );
    const trimmed = Object.fromEntries(entries.slice(0, 200));
    fs.writeFileSync(SHARES_FILE, JSON.stringify(trimmed, null, 2), "utf-8");
  } catch {
    // ignore
  }
}

export function loadSharedChat(id: string): SharedChatSnapshot | null {
  try {
    ensureBotDataDir();
    if (!fs.existsSync(SHARES_FILE)) return null;
    const all = JSON.parse(fs.readFileSync(SHARES_FILE, "utf-8")) || {};
    return all[id] || null;
  } catch {
    return null;
  }
}

export function extractZipBuffer(buf: Buffer): {
  fileTree: string[];
  extractedFiles: Array<{ name: string; content: string }>;
  combinedText: string;
} {
  const fileTree: string[] = [];
  const extractedFiles: Array<{ name: string; content: string }> = [];

  // Locate End of Central Directory (PK\x05\x06)
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive (EOCD header not found).");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  let totalChars = 0;
  const MAX_TOTAL_CHARS = 120000;

  const isTextFilename = (name: string) =>
    /\.(txt|md|json|js|jsx|ts|tsx|py|html|css|scss|sql|xml|yaml|yml|toml|sh|env\.example|gitignore|c|cpp|h|java|go|rs|php|rb|kt|swift)$/i.test(
      name
    ) || /(^|\/)(README|LICENSE|Dockerfile|Makefile)$/i.test(name);

  for (let idx = 0; idx < totalEntries && cursor + 46 <= buf.length; idx++) {
    if (
      buf[cursor] !== 0x50 ||
      buf[cursor + 1] !== 0x4b ||
      buf[cursor + 2] !== 0x01 ||
      buf[cursor + 3] !== 0x02
    ) {
      break;
    }

    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const fileName = buf
      .subarray(cursor + 46, cursor + 46 + fileNameLen)
      .toString("utf-8");

    cursor += 46 + fileNameLen + extraLen + commentLen;

    if (
      fileName.endsWith("/") ||
      fileName.includes("node_modules/") ||
      fileName.includes(".git/") ||
      fileName.includes("dist/") ||
      fileName.includes("build/") ||
      fileName.includes("__MACOSX/")
    ) {
      continue;
    }

    if (fileTree.length < 250) {
      fileTree.push(fileName);
    }

    if (
      !isTextFilename(fileName) ||
      uncompressedSize > 250000 ||
      totalChars >= MAX_TOTAL_CHARS ||
      extractedFiles.length >= 40
    ) {
      continue;
    }

    if (
      localHeaderOffset + 30 > buf.length ||
      buf[localHeaderOffset] !== 0x50 ||
      buf[localHeaderOffset + 1] !== 0x4b ||
      buf[localHeaderOffset + 2] !== 0x03 ||
      buf[localHeaderOffset + 3] !== 0x04
    ) {
      continue;
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let contentBuf: Buffer | null = null;
    try {
      if (compressionMethod === 0) {
        contentBuf = rawSlice;
      } else if (compressionMethod === 8) {
        contentBuf = zlib.inflateRawSync(rawSlice);
      }
    } catch {
      continue;
    }

    if (!contentBuf) continue;
    const text = contentBuf.toString("utf-8").replace(/\0/g, "");
    const sliced = text.slice(0, Math.min(18000, MAX_TOTAL_CHARS - totalChars));
    totalChars += sliced.length;
    extractedFiles.push({ name: fileName, content: sliced });
  }

  const combinedText = [
    `ZIP Archive Contents (${fileTree.length} files):`,
    fileTree.join("\n"),
    extractedFiles.length > 0
      ? "\n--- Extracted Code / Text Files ---\n" +
        extractedFiles
          .map((f) => `### ${f.name}\n${f.content}`)
          .join("\n\n")
      : "\n(No readable text/code files extracted)",
  ].join("\n");

  return { fileTree, extractedFiles, combinedText };
}

export function savePersistedAgentState(state: PersistedAgentState) {
  try {
    ensureBotDataDir();
    fs.writeFileSync(TG_STATE_FILE, JSON.stringify(state, null, 2), "utf-8");
  } catch {
    // ignore
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)));
}

function stripHtmlTags(input: string): string {
  return decodeHtmlEntities(input.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function isPrivateOrReservedIp(ip: string): boolean {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  return (
    lower === "::1" ||
    lower === "::" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80:") ||
    lower.startsWith("::ffff:127.") ||
    lower.startsWith("::ffff:10.") ||
    lower.startsWith("::ffff:192.168.")
  );
}

export async function isSafePublicUrl(rawUrl: string): Promise<{
  safe: boolean;
  url?: URL;
  reason?: string;
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { safe: false, reason: "Invalid URL format." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { safe: false, reason: "Only http and https URLs are allowed." };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { safe: false, reason: "Local or internal hostnames are blocked." };
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      return { safe: false, reason: "Private or loopback IP addresses are blocked." };
    }
    return { safe: true, url: parsed };
  }

  try {
    const lookedUp = await dns.lookup(host, { all: true });
    if (lookedUp.length === 0) {
      return { safe: false, reason: "Hostname could not be resolved." };
    }
    for (const addr of lookedUp) {
      if (isPrivateOrReservedIp(addr.address)) {
        return { safe: false, reason: "Target resolves to a private network IP." };
      }
    }
  } catch {
    return { safe: false, reason: "DNS lookup failed for hostname." };
  }

  return { safe: true, url: parsed };
}

export async function runWebSearchTool(
  query: string,
  maxResults = 5
): Promise<string> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return "Error: Empty search query.";
  const limit = Math.min(8, Math.max(1, maxResults));

  const ua =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  // 1. Primary: DuckDuckGo HTML endpoint
  try {
    const res = await fetch(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`,
      {
        headers: {
          "User-Agent": ua,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9,bn;q=0.8",
        },
        signal: AbortSignal.timeout(10000),
      }
    );

    if (res.ok) {
      const html = await res.text();
      const results: Array<{ title: string; url: string; snippet: string }> = [];
      const linkRegex =
        /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      const snippetRegex =
        /<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;

      const links: Array<{ url: string; title: string }> = [];
      let m: RegExpExecArray | null;
      while ((m = linkRegex.exec(html)) !== null && links.length < limit) {
        let href = decodeHtmlEntities(m[1]);
        const uddgMatch = href.match(/[?&]uddg=([^&]+)/);
        if (uddgMatch) {
          href = decodeURIComponent(uddgMatch[1]);
        } else if (href.startsWith("//")) {
          href = "https:" + href;
        }
        const title = stripHtmlTags(m[2]);
        if (title && href.startsWith("http")) {
          links.push({ url: href, title });
        }
      }

      const snippets: string[] = [];
      while ((m = snippetRegex.exec(html)) !== null && snippets.length < limit) {
        snippets.push(stripHtmlTags(m[1]));
      }

      for (let i = 0; i < links.length; i++) {
        results.push({
          title: links[i].title,
          url: links[i].url,
          snippet: snippets[i] || "",
        });
      }

      if (results.length > 0) {
        return results
          .map(
            (r, idx) =>
              `${idx + 1}. ${r.title}\n   URL: ${r.url}${
                r.snippet ? `\n   Snippet: ${r.snippet}` : ""
              }`
          )
          .join("\n\n");
      }
    }
  } catch {
    // Fall through to Wikipedia fallback
  }

  // 2. Fallback: Wikipedia OpenSearch API
  try {
    const wikiRes = await fetch(
      `https://en.wikipedia.org/w/api.php?action=opensearch&limit=${limit}&namespace=0&format=json&search=${encodeURIComponent(
        cleanQuery
      )}`,
      {
        headers: { "User-Agent": "notrack-telegram-agent/1.0" },
        signal: AbortSignal.timeout(8000),
      }
    );
    if (wikiRes.ok) {
      const data = await wikiRes.json();
      const titles: string[] = Array.isArray(data?.[1]) ? data[1] : [];
      const descs: string[] = Array.isArray(data?.[2]) ? data[2] : [];
      const urls: string[] = Array.isArray(data?.[3]) ? data[3] : [];
      if (titles.length > 0) {
        return titles
          .map(
            (t, i) =>
              `${i + 1}. ${t}\n   URL: ${urls[i] || ""}${
                descs[i] ? `\n   Summary: ${descs[i]}` : ""
              }`
          )
          .join("\n\n");
      }
    }
  } catch {
    // ignore
  }

  return `No web search results found for "${cleanQuery}".`;
}

export async function runFetchUrlTool(rawUrl: string): Promise<string> {
  const check = await isSafePublicUrl(rawUrl);
  if (!check.safe || !check.url) {
    return `Blocked URL: ${check.reason || "Invalid URL"}`;
  }

  try {
    const res = await fetch(check.url.toString(), {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; NoTrackTelegramAgent/1.0; +https://github.com)",
        Accept: "text/html,application/json,text/plain,*/*",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(12000),
    });

    if (!res.ok) {
      return `HTTP Error ${res.status} (${res.statusText}) while fetching ${check.url.toString()}`;
    }

    const contentType = res.headers.get("content-type") || "";
    const text = (await res.text()).slice(0, 180000);

    if (contentType.includes("application/json")) {
      try {
        const pretty = JSON.stringify(JSON.parse(text), null, 2);
        return pretty.slice(0, 8000);
      } catch {
        return text.slice(0, 8000);
      }
    }

    if (contentType.includes("text/html") || text.trimStart().startsWith("<")) {
      const cleaned = text
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
        .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
        .replace(/<\/(p|div|h1|h2|h3|h4|li|tr|br)>/gi, "\n");
      const plain = decodeHtmlEntities(cleaned.replace(/<[^>]+>/g, " "))
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      return plain.slice(0, 8000) || "(Empty HTML page)";
    }

    return text.slice(0, 8000) || "(Empty response)";
  } catch (err: unknown) {
    return `Fetch failed: ${err instanceof Error ? err.message : "Network error"}`;
  }
}

export function runJsSandboxTool(code: string): string {
  const source = code.trim();
  if (!source) return "Error: Empty JavaScript code.";

  const logs: string[] = [];
  const formatVal = (val: unknown): string => {
    if (typeof val === "string") return val;
    if (val === undefined) return "undefined";
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  };

  const sandbox = {
    console: {
      log: (...args: unknown[]) => logs.push(args.map(formatVal).join(" ")),
      info: (...args: unknown[]) => logs.push(args.map(formatVal).join(" ")),
      warn: (...args: unknown[]) => logs.push("[WARN] " + args.map(formatVal).join(" ")),
      error: (...args: unknown[]) => logs.push("[ERR] " + args.map(formatVal).join(" ")),
    },
    Math,
    Date,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    Intl,
    URL,
    URLSearchParams,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
  };

  try {
    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });
    const result = vm.runInContext(source, context, { timeout: 3000 });
    const parts: string[] = [];
    if (logs.length > 0) {
      parts.push(`Console Output:\n${logs.join("\n")}`);
    }
    if (result !== undefined) {
      parts.push(`Return Value:\n${formatVal(result)}`);
    }
    const output = parts.join("\n\n").trim() || "(Executed successfully with no output)";
    return output.slice(0, 4000);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const partialLogs = logs.length > 0 ? `\nPartial logs:\n${logs.join("\n")}` : "";
    return `JavaScript Error: ${errMsg}${partialLogs}`.slice(0, 4000);
  }
}

function buildGithubHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "notrack-telegram-agent",
  };
  if (token && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

export function normalizeGithubRepoName(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return `${parts[0]}/${parts[1]}`;
}

export async function verifyGithubConnection(
  repoOrUrl: string,
  token?: string
): Promise<{
  ok: boolean;
  repo?: string;
  defaultBranch?: string;
  isPrivate?: boolean;
  canPush?: boolean;
  error?: string;
}> {
  const normalized = normalizeGithubRepoName(repoOrUrl);
  if (!normalized) {
    return { ok: false, error: "সঠিক ফরম্যাটে owner/repo বা GitHub লিংক দিন।" };
  }
  try {
    const res = await fetch(`https://api.github.com/repos/${normalized}`, {
      headers: buildGithubHeaders(token),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        error:
          data?.message ||
          `GitHub HTTP ${res.status} — রিপোজিটরি পাওয়া যায়নি বা টোকেন অকার্যকর।`,
      };
    }
    return {
      ok: true,
      repo: data.full_name || normalized,
      defaultBranch: data.default_branch || "main",
      isPrivate: Boolean(data.private),
      canPush: Boolean(data.permissions?.push),
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "GitHub connection failed",
    };
  }
}

export async function runGithubInspectTool(
  repoOrUrl: string,
  filePath?: string,
  connected?: ConnectedGithubRepo,
  branchOverride?: string
): Promise<string> {
  try {
    const targetInput = (repoOrUrl || connected?.repo || "").trim();
    if (!targetInput) {
      return "Error: No repository provided or connected. Ask user to provide owner/repo or run /connect_github owner/repo.";
    }

    const token = connected?.token || process.env.GITHUB_TOKEN;
    const headers = buildGithubHeaders(token);

    const cleaned = targetInput
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");

    const blobMatch = cleaned.match(/^([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
    if (blobMatch) {
      const [, owner, repo, branch, targetFile] = blobMatch;
      const r = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(
          targetFile
        ).replace(/%2F/g, "/")}?ref=${encodeURIComponent(branch)}`,
        {
          headers: { ...headers, Accept: "application/vnd.github.v3.raw" },
          signal: AbortSignal.timeout(10000),
        }
      );
      if (!r.ok) return `Could not fetch ${targetFile} (HTTP ${r.status}).`;
      const text = await r.text();
      return `File: ${owner}/${repo}/${targetFile}\n\n${text.slice(0, 10000)}`;
    }

    const normalized = normalizeGithubRepoName(cleaned);
    if (!normalized) {
      return "Error: Please provide owner/repo or a full GitHub URL.";
    }

    const repoRes = await fetch(`https://api.github.com/repos/${normalized}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!repoRes.ok) {
      return `GitHub API returned HTTP ${repoRes.status} for ${normalized}.`;
    }
    const repoMeta = await repoRes.json();
    const branch =
      branchOverride || connected?.branch || repoMeta.default_branch || "main";

    if (filePath && filePath.trim()) {
      const cleanFile = filePath.trim().replace(/^\/+/, "");
      const fileRes = await fetch(
        `https://api.github.com/repos/${normalized}/contents/${encodeURIComponent(
          cleanFile
        ).replace(/%2F/g, "/")}?ref=${encodeURIComponent(branch)}`,
        {
          headers: { ...headers, Accept: "application/vnd.github.v3.raw" },
          signal: AbortSignal.timeout(10000),
        }
      );
      if (!fileRes.ok) {
        return `File "${cleanFile}" not found on branch "${branch}" (HTTP ${fileRes.status}).`;
      }
      const text = await fileRes.text();
      return `File: ${normalized}/${cleanFile} (branch: ${branch})\n\n${text.slice(
        0,
        10000
      )}`;
    }

    const treeRes = await fetch(
      `https://api.github.com/repos/${normalized}/git/trees/${encodeURIComponent(
        branch
      )}?recursive=1`,
      { headers, signal: AbortSignal.timeout(10000) }
    );
    const treeData = await treeRes.json().catch(() => ({}));
    const fileList: string[] = Array.isArray(treeData.tree)
      ? treeData.tree
          .filter((t: { type: string }) => t.type === "blob")
          .map((t: { path: string }) => t.path)
          .slice(0, 120)
      : [];

    // Fetch latest 5 commits for repo activity context
    let commitsText = "";
    try {
      const commRes = await fetch(
        `https://api.github.com/repos/${normalized}/commits?sha=${encodeURIComponent(
          branch
        )}&per_page=5`,
        { headers, signal: AbortSignal.timeout(8000) }
      );
      if (commRes.ok) {
        const commits = await commRes.json();
        if (Array.isArray(commits) && commits.length > 0) {
          commitsText =
            "\n\nRecent Commits:\n" +
            commits
              .map(
                (c: {
                  sha?: string;
                  commit?: { message?: string; author?: { name?: string } };
                }) =>
                  `- ${(c.sha || "").slice(0, 7)}: ${String(
                    c.commit?.message || ""
                  )
                    .split("\n")[0]
                    .slice(0, 80)} (${c.commit?.author?.name || ""})`
              )
              .join("\n");
        }
      }
    } catch {
      // ignore commit summary failure
    }

    let readmeText = "";
    for (const candidate of ["README.md", "readme.md", "package.json"]) {
      if (fileList.includes(candidate)) {
        const rr = await fetch(
          `https://api.github.com/repos/${normalized}/contents/${candidate}?ref=${encodeURIComponent(
            branch
          )}`,
          {
            headers: { ...headers, Accept: "application/vnd.github.v3.raw" },
            signal: AbortSignal.timeout(8000),
          }
        );
        if (rr.ok) {
          const t = await rr.text();
          readmeText += `\n\n--- ${candidate} ---\n${t.slice(0, 4500)}`;
        }
      }
    }

    return `Repository: ${normalized} (branch: ${branch}${
      repoMeta.private ? ", PRIVATE" : ""
    })\nStars: ${repoMeta.stargazers_count ?? 0} | Language: ${
      repoMeta.language || "N/A"
    }\nDescription: ${repoMeta.description || "N/A"}\n\nFiles (${
      fileList.length
    }):\n${fileList.join("\n")}${commitsText}${readmeText}`.slice(0, 11500);
  } catch (err: unknown) {
    return `GitHub inspect error: ${err instanceof Error ? err.message : "Failed"}`;
  }
}

export async function runGithubSearchCodeTool(
  query: string,
  repoOrUrl?: string,
  connected?: ConnectedGithubRepo
): Promise<string> {
  const normalized = normalizeGithubRepoName(
    repoOrUrl || connected?.repo || ""
  );
  if (!normalized) {
    return "Error: Please specify repoOrUrl or connect a repo first via /connect_github.";
  }
  const cleanQ = query.trim();
  if (!cleanQ) return "Error: Search query is empty.";

  const token = connected?.token || process.env.GITHUB_TOKEN;
  const headers = buildGithubHeaders(token);

  try {
    const res = await fetch(
      `https://api.github.com/search/code?q=${encodeURIComponent(
        `${cleanQ} repo:${normalized}`
      )}&per_page=10`,
      { headers, signal: AbortSignal.timeout(10000) }
    );
    if (res.ok) {
      const data = await res.json();
      const items = Array.isArray(data.items) ? data.items : [];
      if (items.length === 0) {
        return `No code matches found for "${cleanQ}" in ${normalized}.`;
      }
      return items
        .map(
          (it: { path: string; html_url: string }, i: number) =>
            `${i + 1}. ${it.path}\n   ${it.html_url}`
        )
        .join("\n");
    }
    // Fallback: filter file tree if GitHub code search API requires auth
    const treeRes = await fetch(
      `https://api.github.com/repos/${normalized}/git/trees/${
        connected?.branch || "main"
      }?recursive=1`,
      { headers, signal: AbortSignal.timeout(10000) }
    );
    const treeData = await treeRes.json().catch(() => ({}));
    const lowerQ = cleanQ.toLowerCase();
    const matches: string[] = Array.isArray(treeData.tree)
      ? treeData.tree
          .filter(
            (t: { type: string; path: string }) =>
              t.type === "blob" && t.path.toLowerCase().includes(lowerQ)
          )
          .map((t: { path: string }) => t.path)
          .slice(0, 30)
      : [];
    return matches.length > 0
      ? `Matching file paths for "${cleanQ}" in ${normalized}:\n${matches.join(
          "\n"
        )}`
      : `GitHub search returned HTTP ${res.status} and no matching file paths were found for "${cleanQ}".`;
  } catch (err: unknown) {
    return `GitHub search failed: ${err instanceof Error ? err.message : "Error"}`;
  }
}

export async function runGithubWriteFileTool(options: {
  filePath: string;
  content: string;
  commitMessage: string;
  branch?: string;
  repoOrUrl?: string;
  connected?: ConnectedGithubRepo;
}): Promise<string> {
  const { filePath, content, commitMessage, branch, repoOrUrl, connected } =
    options;
  const normalized = normalizeGithubRepoName(
    repoOrUrl || connected?.repo || ""
  );
  if (!normalized) {
    return "Error: No repository connected. Connect one with /connect_github owner/repo TOKEN.";
  }
  const token = connected?.token || process.env.GITHUB_TOKEN;
  if (!token) {
    return "Write access requires a GitHub Personal Access Token. Ask the user to run: /connect_github owner/repo YOUR_GITHUB_TOKEN";
  }

  const cleanPath = filePath.trim().replace(/^\/+/, "");
  if (!cleanPath || !commitMessage.trim()) {
    return "Error: filePath and commitMessage are required.";
  }

  const headers = buildGithubHeaders(token);
  const targetBranch = branch || connected?.branch || "main";
  const apiUrl = `https://api.github.com/repos/${normalized}/contents/${encodeURIComponent(
    cleanPath
  ).replace(/%2F/g, "/")}`;

  try {
    // Check if file already exists to get its SHA for update
    let existingSha: string | undefined;
    const getRes = await fetch(
      `${apiUrl}?ref=${encodeURIComponent(targetBranch)}`,
      { headers, signal: AbortSignal.timeout(10000) }
    );
    if (getRes.ok) {
      const existingData = await getRes.json().catch(() => ({}));
      if (existingData?.sha) existingSha = existingData.sha;
    }

    const putRes = await fetch(apiUrl, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: commitMessage.trim().slice(0, 120),
        content: Buffer.from(content, "utf-8").toString("base64"),
        branch: targetBranch,
        ...(existingSha ? { sha: existingSha } : {}),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const putData = await putRes.json().catch(() => ({}));
    if (!putRes.ok) {
      return `GitHub commit failed (HTTP ${putRes.status}): ${
        putData?.message || "Permission denied or invalid branch"
      }`;
    }
    return `Committed "${cleanPath}" to ${normalized} (branch: ${targetBranch}). Commit SHA: ${
      putData?.commit?.sha?.slice(0, 7) || "ok"
    }\nURL: ${putData?.content?.html_url || ""}`;
  } catch (err: unknown) {
    return `GitHub write error: ${err instanceof Error ? err.message : "Failed"}`;
  }
}

export async function runGithubListIssuesTool(
  repoOrUrl?: string,
  state: "open" | "closed" | "all" = "open",
  connected?: ConnectedGithubRepo
): Promise<string> {
  const normalized = normalizeGithubRepoName(
    repoOrUrl || connected?.repo || ""
  );
  if (!normalized) {
    return "Error: No repository provided or connected.";
  }
  const token = connected?.token || process.env.GITHUB_TOKEN;
  try {
    const res = await fetch(
      `https://api.github.com/repos/${normalized}/issues?state=${state}&per_page=15`,
      {
        headers: buildGithubHeaders(token),
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!res.ok) return `GitHub issues returned HTTP ${res.status}.`;
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) {
      return `No ${state} issues found in ${normalized}.`;
    }
    return list
      .map(
        (iss: { number: number; title: string; state: string; html_url: string }) =>
          `#${iss.number} [${iss.state}] ${iss.title}\n   ${iss.html_url}`
      )
      .join("\n");
  } catch (err: unknown) {
    return `GitHub issues error: ${err instanceof Error ? err.message : "Failed"}`;
  }
}

export async function runGithubCreateIssueTool(options: {
  title: string;
  body?: string;
  repoOrUrl?: string;
  connected?: ConnectedGithubRepo;
}): Promise<string> {
  const normalized = normalizeGithubRepoName(
    options.repoOrUrl || options.connected?.repo || ""
  );
  if (!normalized) return "Error: No repository connected.";
  const token = options.connected?.token || process.env.GITHUB_TOKEN;
  if (!token) {
    return "Creating issues requires a GitHub token. Run /connect_github owner/repo YOUR_GITHUB_TOKEN.";
  }
  try {
    const res = await fetch(`https://api.github.com/repos/${normalized}/issues`, {
      method: "POST",
      headers: {
        ...buildGithubHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: options.title.trim().slice(0, 150),
        body: (options.body || "").slice(0, 8000),
      }),
      signal: AbortSignal.timeout(12000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return `Create issue failed (HTTP ${res.status}): ${data?.message || ""}`;
    }
    return `Created Issue #${data.number}: ${data.title}\nURL: ${data.html_url}`;
  } catch (err: unknown) {
    return `GitHub issue error: ${err instanceof Error ? err.message : "Failed"}`;
  }
}

export function getCurrentTimeText(timezone = "Asia/Dhaka"): string {
  const now = new Date();
  let formatted = "";
  try {
    formatted = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      dateStyle: "full",
      timeStyle: "long",
    }).format(now);
  } catch {
    formatted = now.toUTCString();
  }
  return `Timezone: ${timezone}\nLocal: ${formatted}\nISO: ${now.toISOString()}\nUnix: ${Math.floor(
    now.getTime() / 1000
  )}`;
}

export interface ParsedToolCall {
  name: string;
  args: Record<string, unknown>;
}

export function parseToolCalls(rawReply: string): {
  toolCalls: ParsedToolCall[];
  cleanTextWithoutTags: string;
} {
  const toolCalls: ParsedToolCall[] = [];
  const regex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;

  let match: RegExpExecArray | null;
  while ((match = regex.exec(rawReply)) !== null) {
    let inner = match[1].trim();
    inner = inner
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    try {
      const parsed = JSON.parse(inner);
      const name = String(parsed.name || parsed.tool || "").trim();
      const args =
        (parsed.args && typeof parsed.args === "object"
          ? parsed.args
          : parsed.arguments && typeof parsed.arguments === "object"
          ? parsed.arguments
          : parsed.parameters && typeof parsed.parameters === "object"
          ? parsed.parameters
          : {}) as Record<string, unknown>;
      if (name) {
        toolCalls.push({ name, args });
      }
    } catch {
      // Ignore malformed JSON tool block
    }
  }

  const cleanTextWithoutTags = rawReply
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "")
    .trim();

  return { toolCalls, cleanTextWithoutTags };
}

export function buildAgentSystemPrompt(options: {
  baseRolePrompt?: string;
  memories: MemoryItem[];
  enabledTools: AgentToolSettings;
  maxSteps: number;
  connectedGithub?: ConnectedGithubRepo;
}): string {
  const { baseRolePrompt, memories, enabledTools, maxSteps, connectedGithub } =
    options;
  const toolLines: string[] = [
    `- current_time({"timezone"?: "Asia/Dhaka"}) : Get accurate current date and time.`,
  ];

  if (enabledTools.webSearch) {
    toolLines.push(
      `- web_search({"query": "search terms", "maxResults"?: 5}) : Search the live internet for news, facts, docs, prices, etc.`
    );
    toolLines.push(
      `- fetch_url({"url": "https://..."}) : Read the full text or JSON of any public webpage or API.`
    );
  }
  if (enabledTools.codeSandbox) {
    toolLines.push(
      `- run_js({"code": "console.log(2+2); ..."}) : Execute sandboxed JavaScript for math, data parsing, algorithms, dates, or verification.`
    );
  }
  if (enabledTools.githubInspector) {
    toolLines.push(
      `- github_inspect({"repoOrUrl"?: "owner/repo", "filePath"?: "src/index.ts", "branch"?: "main"}) : Inspect repo tree/commits/README or read a specific file (uses connected repo if omitted).`
    );
    toolLines.push(
      `- github_search_code({"query": "symbol", "repoOrUrl"?: "owner/repo"}) : Search code/file paths in the connected or target GitHub repo.`
    );
    toolLines.push(
      `- github_list_issues({"repoOrUrl"?: "owner/repo", "state"?: "open"}) : List GitHub issues.`
    );
    if (connectedGithub?.token || process.env.GITHUB_TOKEN) {
      toolLines.push(
        `- github_write_file({"filePath": "path/file.ts", "content": "...", "commitMessage": "msg", "branch"?: "main"}) : Commit/update a file directly in the connected GitHub repo.`
      );
      toolLines.push(
        `- github_create_issue({"title": "...", "body"?: "..."}) : Open a new GitHub issue in the connected repo.`
      );
    }
  }
  if (enabledTools.memoryAndReminders) {
    toolLines.push(
      `- memory_save({"key": "topic_key", "value": "fact to remember"}) : Save important user facts, preferences, or notes long-term.`
    );
    toolLines.push(
      `- memory_delete({"key": "topic_key"}) : Remove an outdated memory entry.`
    );
    toolLines.push(
      `- schedule_reminder({"delaySeconds": 600, "message": "reminder text"}) : Schedule a Telegram reminder after N seconds (5 to 604800).`
    );
  }
  if (enabledTools.fileGenerator) {
    toolLines.push(
      `- generate_file({"filename": "script.py", "content": "..."}) : Create and send a downloadable file directly to the user in Telegram.`
    );
  }

  const memoryBlock =
    memories.length > 0
      ? `\nSaved Long-Term Memory for this user:\n${memories
          .map((m) => `• ${m.key}: ${m.value}`)
          .join("\n")}\n`
      : "";

  const githubBlock = connectedGithub
    ? `\nConnected GitHub Repository: ${connectedGithub.repo} (branch: ${
        connectedGithub.branch || "main"
      }, write_access: ${
        connectedGithub.token || process.env.GITHUB_TOKEN ? "YES" : "READ-ONLY"
      })\n`
    : "";

  const customBlock = baseRolePrompt?.trim()
    ? `Persona / Custom Instructions:\n${baseRolePrompt.trim()}\n\n`
    : "";

  return `${customBlock}You are an autonomous multi-step AI Agent running on Telegram.
Current Time (Asia/Dhaka): ${new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date())}
${githubBlock}${memoryBlock}
Available Tools:
${toolLines.join("\n")}

How to use tools (up to ${maxSteps} steps):
- When you need live info, calculation, verification, GitHub actions, file creation, memory saving, or reminders, output one or more blocks in this exact format and wait for the result:
<tool_call>{"name": "tool_name", "args": {"param": "value"}}</tool_call>
- Do NOT invent tool outputs. Wait for <tool_result> after calling a tool.
- When you have enough information to answer, respond directly to the user in their language (e.g. Bengali if they wrote Bengali) without any <tool_call> tags.`;
}

export function describeToolActionBn(call: ParsedToolCall): string {
  switch (call.name) {
    case "web_search":
      return `🔍 ওয়েব সার্চ করছে: "${String(call.args.query || "").slice(0, 50)}"`;
    case "fetch_url":
      return `🌐 পেজ পড়ছে: ${String(call.args.url || "").slice(0, 55)}`;
    case "run_js":
      return `⚙️ JavaScript কোড চালাচ্ছে...`;
    case "github_inspect":
      return `📦 GitHub পড়ছে: ${String(call.args.filePath || call.args.repoOrUrl || "connected repo").slice(0, 45)}`;
    case "github_search_code":
      return `🔎 GitHub কোড সার্চ করছে: "${String(call.args.query || "").slice(0, 40)}"`;
    case "github_write_file":
      return `✍️ GitHub-এ ফাইল কমিট করছে: ${String(call.args.filePath || "").slice(0, 45)}`;
    case "github_list_issues":
      return `📋 GitHub Issues দেখছে...`;
    case "github_create_issue":
      return `📝 নতুন GitHub Issue তৈরি করছে...`;
    case "memory_save":
      return `💾 মেমোরি সেভ করছে (${String(call.args.key || "note")})...`;
    case "memory_delete":
      return `🗑️ মেমোরি মুছছে (${String(call.args.key || "note")})...`;
    case "schedule_reminder":
      return `⏰ রিমাইন্ডার সেট করছে...`;
    case "generate_file":
      return `📄 ফাইল তৈরি করছে: ${String(call.args.filename || "file.txt")}`;
    case "current_time":
      return `🕒 সময় যাচাই করছে...`;
    default:
      return `🛠️ টুল চালাচ্ছে: ${call.name}`;
  }
}

export interface AgentTurnParams {
  chatId: number;
  history: IncomingMessage[];
  modelEngine: ModelEngineId;
  rolePrompt?: string;
  sessionState?: { uid?: string; chatId?: string | null };
  agentConfig: TelegramAgentConfig;
  memories: MemoryItem[];
  connectedGithub?: ConnectedGithubRepo;
  onSaveMemory: (key: string, value: string) => void;
  onDeleteMemory: (key: string) => boolean;
  onScheduleReminder: (delaySeconds: number, message: string) => ReminderItem;
  onLog: (type: AgentLogEntry["type"], summary: string) => void;
  onToolExecuted: () => void;
  generateReply: (
    messages: IncomingMessage[],
    modelEngine: ModelEngineId,
    notrackStyle: string,
    customInstructions?: string,
    sessionState?: { uid?: string; chatId?: string | null }
  ) => Promise<{ text: string; uid?: string; chatId?: string | null }>;
  sendStatusMessage: (text: string) => Promise<number | null>;
  editStatusMessage: (messageId: number, text: string) => Promise<void>;
  deleteStatusMessage: (messageId: number) => Promise<void>;
  sendTyping: () => void;
  abortSignal: AbortSignal;
}

export interface AgentTurnResult {
  replyText: string;
  generatedFiles: GeneratedFileItem[];
  uid?: string;
  chatId?: string | null;
  aborted: boolean;
}

export async function runTelegramAgentTurn(
  params: AgentTurnParams
): Promise<AgentTurnResult> {
  const {
    history,
    modelEngine,
    rolePrompt,
    agentConfig,
    memories,
    connectedGithub,
    onSaveMemory,
    onDeleteMemory,
    onScheduleReminder,
    onLog,
    onToolExecuted,
    generateReply,
    sendStatusMessage,
    editStatusMessage,
    deleteStatusMessage,
    sendTyping,
    abortSignal,
  } = params;

  const generatedFiles: GeneratedFileItem[] = [];
  const workingMessages: IncomingMessage[] = [...history];
  let currentSession = params.sessionState;

  const systemPrompt = buildAgentSystemPrompt({
    baseRolePrompt: rolePrompt,
    memories,
    enabledTools: agentConfig.enabledTools,
    maxSteps: agentConfig.maxSteps,
    connectedGithub,
  });

  const statusMsgId = await sendStatusMessage("🤖 Agent ভাবছে... (Step 1)");

  const updateStatus = async (msg: string) => {
    if (statusMsgId) {
      await editStatusMessage(statusMsgId, msg);
    }
  };

  try {
    let finalReply = "";

    for (let step = 1; step <= agentConfig.maxSteps; step++) {
      if (abortSignal.aborted) {
        await updateStatus("🛑 কাজটি বাতিল করা হয়েছে।");
        return {
          replyText: "🛑 এজেন্ট টাস্কটি বাতিল করা হয়েছে।",
          generatedFiles,
          uid: currentSession?.uid,
          chatId: currentSession?.chatId,
          aborted: true,
        };
      }

      sendTyping();
      if (step > 1) {
        await updateStatus(`🧠 Agent বিশ্লেষণ করছে... (Step ${step}/${agentConfig.maxSteps})`);
      }

      const res = await generateReply(
        workingMessages,
        modelEngine,
        "normal",
        systemPrompt,
        currentSession
      );

      if (res.uid) {
        currentSession = { uid: res.uid, chatId: res.chatId ?? null };
      }

      if (abortSignal.aborted) {
        return {
          replyText: "🛑 এজেন্ট টাস্কটি বাতিল করা হয়েছে।",
          generatedFiles,
          uid: currentSession?.uid,
          chatId: currentSession?.chatId,
          aborted: true,
        };
      }

      const rawText = res.text || "";
      const { toolCalls, cleanTextWithoutTags } = parseToolCalls(rawText);

      if (toolCalls.length === 0) {
        finalReply = cleanTextWithoutTags || rawText;
        break;
      }

      // Execute requested tools (cap at 3 per step for safety)
      const callsToRun = toolCalls.slice(0, 3);
      const toolResultsText: string[] = [];

      for (const call of callsToRun) {
        if (abortSignal.aborted) break;
        const actionLabel = describeToolActionBn(call);
        await updateStatus(`Step ${step}/${agentConfig.maxSteps} · ${actionLabel}`);
        sendTyping();
        onLog("tool", `${call.name}(${JSON.stringify(call.args).slice(0, 80)})`);
        onToolExecuted();

        let resultStr = "";
        try {
          switch (call.name) {
            case "current_time":
              resultStr = getCurrentTimeText(
                typeof call.args.timezone === "string"
                  ? call.args.timezone
                  : "Asia/Dhaka"
              );
              break;

            case "web_search":
              if (!agentConfig.enabledTools.webSearch) {
                resultStr = "Tool web_search is disabled by configuration.";
              } else {
                resultStr = await runWebSearchTool(
                  String(call.args.query || ""),
                  typeof call.args.maxResults === "number"
                    ? call.args.maxResults
                    : 5
                );
              }
              break;

            case "fetch_url":
              if (!agentConfig.enabledTools.webSearch) {
                resultStr = "Tool fetch_url is disabled by configuration.";
              } else {
                resultStr = await runFetchUrlTool(String(call.args.url || ""));
              }
              break;

            case "run_js":
              if (!agentConfig.enabledTools.codeSandbox) {
                resultStr = "Tool run_js is disabled by configuration.";
              } else {
                resultStr = runJsSandboxTool(String(call.args.code || ""));
              }
              break;

            case "github_inspect":
              if (!agentConfig.enabledTools.githubInspector) {
                resultStr = "Tool github_inspect is disabled by configuration.";
              } else {
                resultStr = await runGithubInspectTool(
                  String(call.args.repoOrUrl || ""),
                  typeof call.args.filePath === "string"
                    ? call.args.filePath
                    : undefined,
                  connectedGithub,
                  typeof call.args.branch === "string"
                    ? call.args.branch
                    : undefined
                );
              }
              break;

            case "github_search_code":
              if (!agentConfig.enabledTools.githubInspector) {
                resultStr = "Tool github_search_code is disabled by configuration.";
              } else {
                resultStr = await runGithubSearchCodeTool(
                  String(call.args.query || ""),
                  typeof call.args.repoOrUrl === "string"
                    ? call.args.repoOrUrl
                    : undefined,
                  connectedGithub
                );
              }
              break;

            case "github_write_file":
              if (!agentConfig.enabledTools.githubInspector) {
                resultStr = "Tool github_write_file is disabled by configuration.";
              } else {
                resultStr = await runGithubWriteFileTool({
                  filePath: String(call.args.filePath || ""),
                  content: String(call.args.content || ""),
                  commitMessage: String(
                    call.args.commitMessage || "Update via Telegram AI Agent"
                  ),
                  branch:
                    typeof call.args.branch === "string"
                      ? call.args.branch
                      : undefined,
                  repoOrUrl:
                    typeof call.args.repoOrUrl === "string"
                      ? call.args.repoOrUrl
                      : undefined,
                  connected: connectedGithub,
                });
              }
              break;

            case "github_list_issues":
              if (!agentConfig.enabledTools.githubInspector) {
                resultStr = "Tool github_list_issues is disabled by configuration.";
              } else {
                const st =
                  call.args.state === "closed" || call.args.state === "all"
                    ? call.args.state
                    : "open";
                resultStr = await runGithubListIssuesTool(
                  typeof call.args.repoOrUrl === "string"
                    ? call.args.repoOrUrl
                    : undefined,
                  st,
                  connectedGithub
                );
              }
              break;

            case "github_create_issue":
              if (!agentConfig.enabledTools.githubInspector) {
                resultStr = "Tool github_create_issue is disabled by configuration.";
              } else {
                resultStr = await runGithubCreateIssueTool({
                  title: String(call.args.title || ""),
                  body:
                    typeof call.args.body === "string"
                      ? call.args.body
                      : undefined,
                  repoOrUrl:
                    typeof call.args.repoOrUrl === "string"
                      ? call.args.repoOrUrl
                      : undefined,
                  connected: connectedGithub,
                });
              }
              break;

            case "memory_save":
              if (!agentConfig.enabledTools.memoryAndReminders) {
                resultStr = "Memory tool is disabled by configuration.";
              } else {
                const key = String(call.args.key || "").trim().slice(0, 60);
                const val = String(call.args.value || "").trim().slice(0, 500);
                if (!key || !val) {
                  resultStr = "Error: both key and value are required.";
                } else {
                  onSaveMemory(key, val);
                  resultStr = `Saved memory "${key}": ${val}`;
                }
              }
              break;

            case "memory_delete":
              if (!agentConfig.enabledTools.memoryAndReminders) {
                resultStr = "Memory tool is disabled by configuration.";
              } else {
                const key = String(call.args.key || "").trim();
                const deleted = onDeleteMemory(key);
                resultStr = deleted
                  ? `Deleted memory "${key}".`
                  : `Memory key "${key}" not found.`;
              }
              break;

            case "schedule_reminder":
              if (!agentConfig.enabledTools.memoryAndReminders) {
                resultStr = "Reminder tool is disabled by configuration.";
              } else {
                const delay = Number(call.args.delaySeconds || 0);
                const msg = String(call.args.message || "").trim();
                if (!Number.isFinite(delay) || delay < 5 || delay > 604800 || !msg) {
                  resultStr =
                    "Error: delaySeconds must be between 5 and 604800 (7 days) and message must be non-empty.";
                } else {
                  const rem = onScheduleReminder(Math.round(delay), msg.slice(0, 500));
                  resultStr = `Reminder scheduled (id: ${rem.id}) for ${new Date(
                    rem.triggerAt
                  ).toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })}.`;
                }
              }
              break;

            case "generate_file":
              if (!agentConfig.enabledTools.fileGenerator) {
                resultStr = "Tool generate_file is disabled by configuration.";
              } else {
                const rawName = String(call.args.filename || "output.txt")
                  .replace(/[^a-zA-Z0-9._-]/g, "_")
                  .slice(0, 80);
                const content = String(call.args.content || "").slice(0, 250000);
                if (!content) {
                  resultStr = "Error: file content cannot be empty.";
                } else {
                  generatedFiles.push({
                    filename: rawName || "output.txt",
                    content,
                  });
                  resultStr = `File "${rawName}" queued (${content.length} bytes) and will be attached to your Telegram reply.`;
                }
              }
              break;

            default:
              resultStr = `Unknown tool "${call.name}". Only use listed available tools.`;
          }
        } catch (toolErr: unknown) {
          resultStr = `Tool execution failed: ${
            toolErr instanceof Error ? toolErr.message : String(toolErr)
          }`;
          onLog("error", `${call.name} failed: ${resultStr.slice(0, 100)}`);
        }

        toolResultsText.push(
          `<tool_result name="${call.name}">\n${resultStr}\n</tool_result>`
        );
      }

      // Append assistant's tool-call turn and tool observations for the next step
      workingMessages.push({ role: "model", content: rawText });

      if (step === agentConfig.maxSteps) {
        // Force a clean final synthesis if we hit max steps
        workingMessages.push({
          role: "user",
          content: `${toolResultsText.join(
            "\n\n"
          )}\n\nMaximum tool steps reached. Now provide the complete final answer to the user based on all gathered results without calling any more tools.`,
        });
        await updateStatus("✍️ চূড়ান্ত উত্তর তৈরি করছে...");
        const wrapUp = await generateReply(
          workingMessages,
          modelEngine,
          "normal",
          systemPrompt,
          currentSession
        );
        if (wrapUp.uid) {
          currentSession = { uid: wrapUp.uid, chatId: wrapUp.chatId ?? null };
        }
        finalReply =
          parseToolCalls(wrapUp.text || "").cleanTextWithoutTags ||
          wrapUp.text ||
          "কাজ সম্পন্ন হয়েছে।";
        break;
      } else {
        workingMessages.push({
          role: "user",
          content: `${toolResultsText.join(
            "\n\n"
          )}\n\nUse these tool results to continue. Call another tool if strictly needed, or give the final answer to the user.`,
        });
      }
    }

    if (statusMsgId) {
      await deleteStatusMessage(statusMsgId);
    }

    onLog("done", `Completed reply (${finalReply.length} chars, ${generatedFiles.length} files)`);

    return {
      replyText: finalReply || "...",
      generatedFiles,
      uid: currentSession?.uid,
      chatId: currentSession?.chatId,
      aborted: false,
    };
  } catch (err) {
    if (statusMsgId) {
      await deleteStatusMessage(statusMsgId);
    }
    throw err;
  }
}
