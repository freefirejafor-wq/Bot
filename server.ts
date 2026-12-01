import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, ThinkingLevel, type GenerateContentResponse } from "@google/genai";
import dotenv from "dotenv";
import {
  type AgentLogEntry,
  DEFAULT_AGENT_CONFIG,
  type IncomingAttachment,
  type IncomingMessage,
  type ModelEngineId,
  type PersistedAgentState,
  type ReminderItem,
  type TelegramAgentConfig,
  deleteBotConfigFile,
  extractZipBuffer,
  loadBotConfigFile,
  loadPersistedAgentState,
  loadSharedChat,
  normalizeAgentConfig,
  runGithubInspectTool,
  runTelegramAgentTurn,
  saveBotConfigFile,
  savePersistedAgentState,
  saveSharedChat,
  verifyGithubConnection,
} from "./server/telegramAgent.ts";

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json({ limit: "50mb" }));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

function getAiClient() {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

// Types IncomingAttachment & IncomingMessage are imported from ./server/telegramAgent.ts

const NOTRACK_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Native file/photo upload directly to https://notrack.ai/api/upload
// Automatically rotates UID if free-tier vision_quota (402) is ever reached!
async function uploadAttachmentToNoTrack(
  att: IncomingAttachment,
  currentUid: string
): Promise<{ fileId: string | null; activeUid: string }> {
  let uidToUse = currentUid;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const formData = new FormData();
      let buffer: Buffer;
      let mime = att.mimeType || "application/octet-stream";

      if (att.data) {
        buffer = Buffer.from(att.data, "base64");
      } else if (att.textContent) {
        buffer = Buffer.from(att.textContent, "utf-8");
        mime = "text/plain";
      } else {
        return { fileId: null, activeUid: uidToUse };
      }

      const blob = new Blob([new Uint8Array(buffer)], { type: mime });
      formData.append("file", blob, att.name || "upload.jpg");

      const r = await fetch("https://notrack.ai/api/upload", {
        method: "POST",
        headers: {
          Origin: "https://notrack.ai",
          Referer: "https://notrack.ai/chat",
          Cookie: `uid=${uidToUse}`,
          "User-Agent": NOTRACK_UA,
        },
        body: formData,
      });

      const data = await r.json().catch(() => ({}));

      // If daily photo quota reached on this UID, rotate to a brand-new UID and retry!
      if (r.status === 402 || data.error === "vision_quota") {
        uidToUse = crypto.randomUUID();
        continue;
      }

      if (data && data.file_id) {
        return { fileId: data.file_id, activeUid: uidToUse };
      }
    } catch {
      // retry with fresh uid
      uidToUse = crypto.randomUUID();
    }
  }

  return { fileId: null, activeUid: uidToUse };
}

// Builds a compact native "instructions" carry string ONLY when rolling over to a new UID/chat_id
function buildNativeCarryInstructions(
  priorMessages: IncomingMessage[],
  customInstructions?: string
): string | undefined {
  const parts: string[] = [];
  if (customInstructions && customInstructions.trim()) {
    parts.push(customInstructions.trim());
  }
  if (priorMessages.length > 0) {
    const recent = priorMessages
      .slice(-10)
      .map(
        (m) => `${m.role === "user" ? "User" : "You"}: ${m.content.slice(0, 400)}`
      )
      .join("\n");
    parts.push(`Previous conversation context:\n${recent}`);
  }
  if (parts.length === 0) return undefined;
  return parts.join("\n\n").slice(0, 3800);
}

// 100% Pure Native NoTrack Dispatch Streamer
// Sends the user's EXACT raw user_input without any English meta-wrappers,
// maintains native (uid, chat_id) session continuity on notrack.ai,
// and seamlessly rotates UID + carries memory when ctx_cut / vision_quota / ratelimit occurs!
async function streamPureNoTrackNative(options: {
  messages: IncomingMessage[];
  notrackModelCode: "C" | "A";
  personaStyle: string;
  customInstructions?: string;
  existingUid?: string;
  existingChatId?: string | null;
  forceNewChatRollover?: boolean;
  onChunk: (text: string) => void;
  onMeta?: (meta: {
    uid: string;
    chatId: string | null;
    ctxCut: boolean;
  }) => void;
}): Promise<string> {
  const {
    messages,
    notrackModelCode,
    personaStyle,
    customInstructions,
    existingUid,
    existingChatId,
    forceNewChatRollover,
    onChunk,
    onMeta,
  } = options;

  const validPersona = ["normal", "concise", "detailed", "creative"].includes(
    personaStyle
  )
    ? personaStyle
    : "normal";

  const latestMsg = messages[messages.length - 1];
  const priorMsgs = messages.slice(0, -1);

  let activeUid = existingUid || crypto.randomUUID();
  let activeChatId: string | null = forceNewChatRollover
    ? null
    : existingChatId || null;

  let lastError: Error | null = null;
  let fullCollected = "";
  let skipInstructionsOnRetry = false;

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 1200 * attempt));
      // Rotate UID on retry to bypass burst rate limit or session mismatch
      activeUid = crypto.randomUUID();
      activeChatId = null;
    }

    // Upload any attachments on the latest message natively to notrack.ai/api/upload
    // (Done inside the attempt loop so file_ids always belong to the current activeUid)
    const uploadedFileIds: string[] = [];
    if (latestMsg.attachments && latestMsg.attachments.length > 0) {
      for (const att of latestMsg.attachments) {
        const { fileId, activeUid: nextUid } = await uploadAttachmentToNoTrack(
          att,
          activeUid
        );
        if (nextUid !== activeUid) {
          // UID rotated to bypass vision_quota -> start fresh chat_id with carried history
          activeUid = nextUid;
          activeChatId = null;
        }
        if (fileId) {
          uploadedFileIds.push(fileId);
        }
      }
    }

    // Only pass `instructions` when starting a new chat_id (`!activeChatId`)
    // just like the original notrack.ai/chat client (`(!currentChatId && chatInstr) ? chatInstr : undefined`)
    const instructionsPayload =
      !activeChatId && !skipInstructionsOnRetry
        ? buildNativeCarryInstructions(priorMsgs, customInstructions)
        : undefined;

    // Pure raw user_input — ZERO English wrappers!
    // Note: notrack.ai/api/dispatch returns HTTP 400 if user_input.trim() is empty (e.g. photo sent without caption).
    const trimmedInput = latestMsg.content.trim();
    const rawUserInput =
      trimmedInput.length > 0
        ? trimmedInput
        : uploadedFileIds.length > 0
        ? "এই ছবিতে কী দেখা যাচ্ছে? বিস্তারিত বলো।"
        : "হ্যালো";

    const dispatchBody: Record<string, unknown> = {
      user_input: rawUserInput,
      mode: "usual",
      model: notrackModelCode,
      persona: validPersona,
      max_turns: 1,
      chat_id: activeChatId,
      attachments: uploadedFileIds,
      regenerate: false,
      edit: false,
      edit_mid: null,
      via: "typed",
    };

    if (instructionsPayload) {
      dispatchBody.instructions = instructionsPayload;
    }

    const response = await fetch("https://notrack.ai/api/dispatch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://notrack.ai",
        Referer: "https://notrack.ai/chat",
        Cookie: `uid=${activeUid}`,
        "User-Agent": NOTRACK_UA,
      },
      body: JSON.stringify(dispatchBody),
    });

    if (!response.ok || !response.body) {
      const errBody = await response.text().catch(() => "");
      lastError = new Error(
        `NoTrack HTTP ${response.status}${errBody ? `: ${errBody.slice(0, 120)}` : ""}`
      );
      continue;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let receivedAnyDelta = false;
    let shouldRetry = false;
    let sawCtxCut = false;
    fullCollected = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = block
          .split("\n")
          .find((l) => l.startsWith("data: "));
        if (!dataLine) continue;

        try {
          const evt = JSON.parse(dataLine.slice(6));
          if (evt.type === "chat_meta" && evt.chat_id) {
            activeChatId = evt.chat_id;
          } else if (evt.type === "ctx_cut") {
            // Free tier 5,000-token cutoff reached -> flag session so next turn auto-carries into a fresh UID!
            sawCtxCut = true;
          } else if (evt.type === "instr_refused") {
            // If instructions were refused, retry immediately without instructions
            skipInstructionsOnRetry = true;
            shouldRetry = true;
            break;
          } else if (evt.type === "delta" && evt.chunk) {
            receivedAnyDelta = true;
            fullCollected += evt.chunk;
            onChunk(evt.chunk);
          } else if (
            evt.type === "message" &&
            evt.content &&
            !receivedAnyDelta
          ) {
            receivedAnyDelta = true;
            fullCollected += evt.content;
            onChunk(evt.content);
          } else if (evt.type === "error") {
            if (evt.code === "ratelimit" && attempt < 2) {
              shouldRetry = true;
              break;
            }
            throw new Error(evt.content || "NoTrack stream error");
          }
        } catch (parseErr) {
          if (
            parseErr instanceof Error &&
            !parseErr.message.includes("JSON")
          ) {
            throw parseErr;
          }
        }
      }

      if (shouldRetry) break;
    }

    if (shouldRetry) {
      lastError = new Error("Retrying with fresh NoTrack session...");
      continue;
    }

    if (onMeta) {
      onMeta({
        uid: activeUid,
        chatId: activeChatId,
        ctxCut: sawCtxCut,
      });
    }

    return fullCollected;
  }

  if (lastError) {
    throw lastError;
  }
  return fullCollected;
}

// Complete reply helper for Telegram Bot & OpenAI-compatible API
async function generateCompleteReply(
  messages: IncomingMessage[],
  modelEngine:
    | "notrack-c"
    | "notrack-a"
    | "gemini-4-carbon"
    | "gemini-4-argon"
    | "gemini-4-hydrogen" = "notrack-c",
  notrackStyle = "normal",
  customInstructions?: string,
  sessionState?: { uid?: string; chatId?: string | null }
): Promise<{
  text: string;
  uid?: string;
  chatId?: string | null;
}> {
  if (modelEngine === "notrack-c" || modelEngine === "notrack-a") {
    const code = modelEngine === "notrack-a" ? "A" : "C";
    let nextUid = sessionState?.uid;
    let nextChatId = sessionState?.chatId;

    const text = await streamPureNoTrackNative({
      messages,
      notrackModelCode: code,
      personaStyle: notrackStyle,
      customInstructions,
      existingUid: nextUid,
      existingChatId: nextChatId,
      onChunk: () => {},
      onMeta: (m) => {
        nextUid = m.uid;
        nextChatId = m.ctxCut ? null : m.chatId;
      },
    });

    return { text, uid: nextUid, chatId: nextChatId };
  }

  // Carbon 4 Original, Argon 4 Original, or Gemini 4 Hydrogen
  // Includes automatic Free-Tier 429 quota cascade so Telegram & Web NEVER fail with a 429 error!
  const candidateModels =
    modelEngine === "gemini-4-carbon"
      ? ["gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen"]
      : modelEngine === "gemini-4-argon"
      ? ["gemini-4-argon", "gemini-4-hydrogen"]
      : ["gemini-4-hydrogen"];

  const ai = getAiClient();
  const formattedContents = messages.map((m) => {
    const parts: Array<
      | { text: string }
      | { inlineData: { mimeType: string; data: string } }
    > = [];
    if (m.attachments) {
      for (const att of m.attachments) {
        if (att.textContent) {
          parts.push({ text: `[File: ${att.name}]\n${att.textContent}` });
        } else if (att.data && att.mimeType) {
          parts.push({ inlineData: { mimeType: att.mimeType, data: att.data } });
        }
      }
    }
    parts.push({
      text:
        m.content && m.content.trim().length > 0
          ? m.content
          : "এই ছবিতে কী দেখা যাচ্ছে? বিস্তারিত বলো।",
    });
    return { role: m.role, parts };
  });

  for (const candidate of candidateModels) {
    try {
      const res = await ai.models.generateContent({
        model: candidate,
        contents: formattedContents,
        config: {
          systemInstruction: customInstructions || undefined,
          thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
        },
      });
      if (res.text) {
        return { text: res.text };
      }
    } catch {
      // Free-tier quota (429 limit: 0) or scope restriction -> try next candidate
    }
  }

  // Ultimate Unlimited Fallback: If Free Tier Gemini API quota is exhausted (429),
  // seamlessly route through NoTrack Deep Reasoning (Model A) so the user NEVER gets an error!
  let nextUid = sessionState?.uid;
  let nextChatId = sessionState?.chatId;
  const fallbackText = await streamPureNoTrackNative({
    messages,
    notrackModelCode: "A",
    personaStyle: notrackStyle,
    customInstructions,
    existingUid: nextUid,
    existingChatId: nextChatId,
    onChunk: () => {},
    onMeta: (m) => {
      nextUid = m.uid;
      nextChatId = m.ctxCut ? null : m.chatId;
    },
  });

  return { text: fallbackText, uid: nextUid, chatId: nextChatId };
}

// OpenAI-Compatible Endpoint (/api/v1/chat/completions)
app.post("/api/v1/chat/completions", async (req, res) => {
  try {
    const {
      model = "notrack-c",
      messages = [],
      style = "normal",
    } = req.body;

    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: { message: "messages array is required" } });
      return;
    }

    const sysMsg = messages.find(
      (m: { role: string }) => m.role === "system"
    );
    const chatMsgs: IncomingMessage[] = messages
      .filter((m: { role: string }) => m.role !== "system")
      .map((m: { role: string; content: string }) => ({
        role: m.role === "assistant" ? "model" : "user",
        content:
          typeof m.content === "string"
            ? m.content
            : JSON.stringify(m.content),
      }));

    const engineMap: Record<
      string,
      | "notrack-c"
      | "notrack-a"
      | "gemini-4-carbon"
      | "gemini-4-argon"
      | "gemini-4-hydrogen"
    > = {
      "notrack-uncensored": "notrack-c",
      "notrack-c": "notrack-c",
      "notrack-hybrid": "notrack-c",
      "notrack-a": "notrack-a",
      "notrack-minimax": "notrack-a",
      "gemini-4-carbon": "gemini-4-carbon",
      "carbon-4": "gemini-4-carbon",
      "gemini-4-argon": "gemini-4-argon",
      "argon-4": "gemini-4-argon",
      "gemini-4-hydrogen": "gemini-4-hydrogen",
    };

    const chosenEngine = engineMap[model] || "notrack-c";
    const { text: replyText } = await generateCompleteReply(
      chatMsgs,
      chosenEngine,
      style,
      sysMsg?.content
    );

    res.json({
      id: `chatcmpl-${crypto.randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: chosenEngine,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: replyText,
          },
          finish_reason: "stop",
        },
      ],
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Completion error";
    res.status(500).json({ error: { message: msg } });
  }
});

// ============================================================================
// Built-In Live Telegram Autonomous Agent Runner
// ============================================================================
interface TelegramBotState {
  running: boolean;
  botUsername: string | null;
  botName: string | null;
  defaultModel: ModelEngineId;
  systemPrompt: string;
  messagesHandled: number;
  toolCallsHandled: number;
  activeReminders: number;
  lastError: string | null;
  startedAt: number | null;
  agentConfig: TelegramAgentConfig;
  recentLogs: AgentLogEntry[];
}

let tgToken: string | null = null;
let tgPollingActive = false;
let tgOffset = 0;
const tgChatHistory = new Map<number, IncomingMessage[]>();
const tgNativeSession = new Map<
  number,
  { uid: string; chatId: string | null }
>();
const tgActiveAbortControllers = new Map<number, AbortController>();
const tgReminderTimers = new Map<string, ReturnType<typeof setTimeout>>();

let persistedAgentState: PersistedAgentState = loadPersistedAgentState();

const tgChatRoleInstruction = new Map<number, string>();
const tgChatModelOverride = new Map<number, ModelEngineId>();
const tgChatAgentOverride = new Map<number, boolean>();

// Hydrate per-chat overrides from persisted state
for (const [k, v] of Object.entries(persistedAgentState.chatRoleInstruction)) {
  const id = Number(k);
  if (Number.isFinite(id) && v) tgChatRoleInstruction.set(id, v);
}
for (const [k, v] of Object.entries(persistedAgentState.chatModelOverride)) {
  const id = Number(k);
  if (Number.isFinite(id) && v) tgChatModelOverride.set(id, v);
}
for (const [k, v] of Object.entries(persistedAgentState.chatAgentEnabled)) {
  const id = Number(k);
  if (Number.isFinite(id) && typeof v === "boolean") {
    tgChatAgentOverride.set(id, v);
  }
}

const tgState: TelegramBotState = {
  running: false,
  botUsername: null,
  botName: null,
  defaultModel: "notrack-c",
  systemPrompt: "",
  messagesHandled: 0,
  toolCallsHandled: 0,
  activeReminders: persistedAgentState.reminders.length,
  lastError: null,
  startedAt: null,
  agentConfig: normalizeAgentConfig(DEFAULT_AGENT_CONFIG),
  recentLogs: [],
};

function pushAgentLog(
  chatId: number,
  type: AgentLogEntry["type"],
  summary: string
) {
  tgState.recentLogs.unshift({
    id: crypto.randomUUID(),
    timestamp: Date.now(),
    chatId,
    type,
    summary: summary.slice(0, 180),
  });
  if (tgState.recentLogs.length > 40) {
    tgState.recentLogs.length = 40;
  }
}

function syncPersistedChatOverrides() {
  persistedAgentState.chatRoleInstruction = Object.fromEntries(
    Array.from(tgChatRoleInstruction.entries()).map(([k, v]) => [String(k), v])
  );
  persistedAgentState.chatModelOverride = Object.fromEntries(
    Array.from(tgChatModelOverride.entries()).map(([k, v]) => [String(k), v])
  );
  persistedAgentState.chatAgentEnabled = Object.fromEntries(
    Array.from(tgChatAgentOverride.entries()).map(([k, v]) => [String(k), v])
  );
  savePersistedAgentState(persistedAgentState);
}

function clearAllReminderTimers() {
  for (const timer of tgReminderTimers.values()) {
    clearTimeout(timer);
  }
  tgReminderTimers.clear();
}

function armReminder(rem: ReminderItem) {
  if (tgReminderTimers.has(rem.id)) {
    clearTimeout(tgReminderTimers.get(rem.id)!);
  }
  const delayMs = Math.max(1000, rem.triggerAt - Date.now());
  const timer = setTimeout(async () => {
    tgReminderTimers.delete(rem.id);
    persistedAgentState.reminders = persistedAgentState.reminders.filter(
      (r) => r.id !== rem.id
    );
    tgState.activeReminders = persistedAgentState.reminders.length;
    savePersistedAgentState(persistedAgentState);

    if (tgToken && tgPollingActive) {
      await sendTelegramMessage(
        tgToken,
        rem.chatId,
        `⏰ রিমাইন্ডার:\n\n${rem.message}`
      );
      pushAgentLog(rem.chatId, "info", `Delivered reminder: ${rem.message}`);
    }
  }, Math.min(delayMs, 2147483640));

  tgReminderTimers.set(rem.id, timer);
  tgState.activeReminders = persistedAgentState.reminders.length;
}

function armSavedReminders() {
  clearAllReminderTimers();
  const now = Date.now();
  // Drop stale reminders older than 2 hours
  persistedAgentState.reminders = persistedAgentState.reminders.filter(
    (r) => r.triggerAt > now - 2 * 60 * 60 * 1000
  );
  savePersistedAgentState(persistedAgentState);
  for (const rem of persistedAgentState.reminders) {
    armReminder(rem);
  }
  tgState.activeReminders = persistedAgentState.reminders.length;
}

async function sendTelegramMessage(
  token: string,
  chatId: number,
  text: string
) {
  const formattedText = text.replace(
    /<think>([\s\S]*?)<\/think>/g,
    "💭 Reasoning:\n$1\n\n---\n"
  );
  const chunks: string[] = [];
  for (let i = 0; i < formattedText.length; i += 3900) {
    chunks.push(formattedText.slice(i, i + 3900));
  }
  if (chunks.length === 0) chunks.push("...");

  for (const chunk of chunks) {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: chunk,
      }),
    });
  }
}

async function sendTelegramStatusMessage(
  token: string,
  chatId: number,
  text: string
): Promise<number | null> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: text.slice(0, 3900),
      }),
    });
    const data = await res.json().catch(() => ({}));
    return typeof data?.result?.message_id === "number"
      ? data.result.message_id
      : null;
  } catch {
    return null;
  }
}

async function editTelegramMessage(
  token: string,
  chatId: number,
  messageId: number,
  text: string
) {
  try {
    await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: messageId,
        text: text.slice(0, 3900),
      }),
    });
  } catch {
    // ignore edit errors (e.g. message not modified)
  }
}

async function deleteTelegramMessage(
  token: string,
  chatId: number,
  messageId: number
) {
  try {
    await fetch(`https://api.telegram.org/bot${token}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: messageId,
      }),
    });
  } catch {
    // ignore delete errors
  }
}

async function sendTelegramDocument(
  token: string,
  chatId: number,
  filename: string,
  content: string
) {
  try {
    const formData = new FormData();
    formData.append("chat_id", String(chatId));
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    formData.append("document", blob, filename);
    await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
      method: "POST",
      body: formData,
    });
  } catch {
    // ignore document upload errors
  }
}

async function downloadTelegramAudioAsBase64(
  token: string,
  fileId: string,
  mimeType: string
): Promise<{ data: string; mimeType: string } | null> {
  try {
    const fileRes = await fetch(
      `https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`
    );
    const fileData = await fileRes.json();
    const filePath = fileData?.result?.file_path;
    if (!filePath) return null;

    const audioRes = await fetch(
      `https://api.telegram.org/file/bot${token}/${filePath}`
    );
    if (!audioRes.ok) return null;
    const ab = await audioRes.arrayBuffer();
    return {
      data: Buffer.from(ab).toString("base64"),
      mimeType: mimeType || "audio/ogg",
    };
  } catch {
    return null;
  }
}

async function downloadTelegramPhotoAsBase64(
  token: string,
  fileId: string
): Promise<{ data: string; mimeType: string } | null> {
  try {
    const fileRes = await fetch(
      `https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`
    );
    const fileData = await fileRes.json();
    const filePath = fileData?.result?.file_path;
    if (!filePath) return null;

    const imgRes = await fetch(
      `https://api.telegram.org/file/bot${token}/${filePath}`
    );
    const arrayBuffer = await imgRes.arrayBuffer();
    const base64 = Buffer.from(arrayBuffer).toString("base64");
    const ext = filePath.split(".").pop()?.toLowerCase() || "jpg";
    const mimeType =
      ext === "png"
        ? "image/png"
        : ext === "webp"
        ? "image/webp"
        : "image/jpeg";
    return { data: base64, mimeType };
  } catch {
    return null;
  }
}

async function downloadTelegramDocument(
  token: string,
  fileId: string,
  fileName: string,
  mimeType: string
): Promise<IncomingAttachment | null> {
  try {
    const fileRes = await fetch(
      `https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`
    );
    const fileData = await fileRes.json();
    const filePath = fileData?.result?.file_path;
    if (!filePath) return null;

    const rawRes = await fetch(
      `https://api.telegram.org/file/bot${token}/${filePath}`
    );
    if (!rawRes.ok) return null;

    if (mimeType.startsWith("image/")) {
      const ab = await rawRes.arrayBuffer();
      return {
        name: fileName,
        mimeType,
        data: Buffer.from(ab).toString("base64"),
      };
    }

    if (
      fileName.toLowerCase().endsWith(".zip") ||
      mimeType.includes("zip")
    ) {
      const ab = await rawRes.arrayBuffer();
      try {
        const extracted = extractZipBuffer(Buffer.from(ab));
        return {
          name: `${fileName} (extracted)`,
          mimeType: "text/plain",
          textContent: extracted.combinedText,
        };
      } catch {
        return {
          name: fileName,
          mimeType: "text/plain",
          textContent: "Could not unpack ZIP archive (unsupported or corrupted ZIP).",
        };
      }
    }

    const textContent = await rawRes.text();
    return {
      name: fileName,
      mimeType: mimeType || "text/plain",
      textContent: textContent.slice(0, 120000),
    };
  } catch {
    return null;
  }
}

async function fetchGithubSummaryAttachment(
  rawUrlOrRepo: string
): Promise<IncomingAttachment | null> {
  try {
    const cleaned = rawUrlOrRepo
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");

    // Single file blob URL
    const blobMatch = cleaned.match(
      /^([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/
    );
    if (blobMatch) {
      const [, owner, repo, branch, filePath] = blobMatch;
      const r = await fetch(
        `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`
      );
      if (r.ok) {
        const text = await r.text();
        return {
          name: `${repo}/${filePath}`,
          mimeType: "text/plain",
          textContent: text.slice(0, 100000),
        };
      }
    }

    const parts = cleaned.split("/");
    if (parts.length < 2) return null;
    const owner = parts[0];
    const repo = parts[1];

    const headers = {
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "notrack-pro-telegram-bot",
    };

    const repoRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}`,
      { headers }
    );
    if (!repoRes.ok) return null;
    const repoMeta = await repoRes.json();
    const branch = repoMeta.default_branch || "main";

    const treeRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`,
      { headers }
    );
    const treeData = await treeRes.json().catch(() => ({}));
    const fileList: string[] = Array.isArray(treeData.tree)
      ? treeData.tree
          .filter((t: { type: string }) => t.type === "blob")
          .map((t: { path: string }) => t.path)
          .slice(0, 80)
      : [];

    let readmeText = "";
    for (const readmeCandidate of ["README.md", "readme.md", "package.json"]) {
      if (fileList.includes(readmeCandidate)) {
        const rr = await fetch(
          `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${readmeCandidate}`
        );
        if (rr.ok) {
          const t = await rr.text();
          readmeText += `\n\n--- ${readmeCandidate} ---\n${t.slice(0, 15000)}`;
        }
      }
    }

    const summary = `GitHub Repository: ${owner}/${repo} (branch: ${branch})\nDescription: ${
      repoMeta.description || "N/A"
    }\nFiles (${fileList.length}):\n${fileList.join("\n")}${readmeText}`;

    return {
      name: `${owner}_${repo}_github.txt`,
      mimeType: "text/plain",
      textContent: summary,
    };
  } catch {
    return null;
  }
}

function isTelegramSenderAuthorized(
  chatId: number,
  fromId?: number
): boolean {
  const allowed = tgState.agentConfig.allowedChatIds;
  if (!allowed || allowed.length === 0) return true;
  return (
    allowed.includes(String(chatId)) ||
    (fromId !== undefined && allowed.includes(String(fromId)))
  );
}

function getChatAgentEnabled(chatId: number): boolean {
  if (tgChatAgentOverride.has(chatId)) {
    return tgChatAgentOverride.get(chatId)!;
  }
  return tgState.agentConfig.agentEnabled;
}

async function processTelegramUserTurn(options: {
  sessionToken: string;
  chatId: number;
  msg: Record<string, any>;
  initialText: string;
}) {
  const { sessionToken, chatId, msg } = options;
  let text = options.initialText;

  if (tgActiveAbortControllers.has(chatId)) {
    await sendTelegramMessage(
      sessionToken,
      chatId,
      "⏳ আগের এজেন্ট কাজটি এখনও চলছে... বাতিল করতে চাইলে /cancel দিন।"
    );
    return;
  }

  const controller = new AbortController();
  tgActiveAbortControllers.set(chatId, controller);

  const sendTyping = () => {
    fetch(`https://api.telegram.org/bot${sessionToken}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action: "typing" }),
    }).catch(() => {});
  };

  try {
    sendTyping();

    const attachments: IncomingAttachment[] = [];
    const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
    const hasDocument = Boolean(msg.document && msg.document.file_id);
    const hasVoice = Boolean(msg.voice && msg.voice.file_id);
    const hasAudio = Boolean(msg.audio && msg.audio.file_id);

    if (hasPhoto) {
      const largestPhoto = msg.photo[msg.photo.length - 1];
      const downloaded = await downloadTelegramPhotoAsBase64(
        sessionToken,
        largestPhoto.file_id
      );
      if (downloaded) {
        attachments.push({
          name: "telegram_photo.jpg",
          mimeType: downloaded.mimeType,
          data: downloaded.data,
        });
      }
    }

    if (hasDocument && msg.document) {
      const docAtt = await downloadTelegramDocument(
        sessionToken,
        msg.document.file_id,
        msg.document.file_name || "document.txt",
        msg.document.mime_type || "text/plain"
      );
      if (docAtt) {
        attachments.push(docAtt);
      }
    }

    if (hasVoice && msg.voice) {
      const voiceAtt = await downloadTelegramAudioAsBase64(
        sessionToken,
        msg.voice.file_id,
        msg.voice.mime_type || "audio/ogg"
      );
      if (voiceAtt) {
        attachments.push({
          name: "voice_message.ogg",
          mimeType: voiceAtt.mimeType,
          data: voiceAtt.data,
        });
        if (!text) {
          text = "এই ভয়েস মেসেজটি শুনে উত্তর দাও।";
        }
      }
    } else if (hasAudio && msg.audio) {
      const audioAtt = await downloadTelegramAudioAsBase64(
        sessionToken,
        msg.audio.file_id,
        msg.audio.mime_type || "audio/mpeg"
      );
      if (audioAtt) {
        attachments.push({
          name: msg.audio.file_name || "audio.mp3",
          mimeType: audioAtt.mimeType,
          data: audioAtt.data,
        });
        if (!text) {
          text = "এই অডিওটি শুনে বিশ্লেষণ করো।";
        }
      }
    }

    // Include quoted reply_to_message context if present
    if (msg.reply_to_message) {
      const quoted = (
        msg.reply_to_message.text ||
        msg.reply_to_message.caption ||
        ""
      ).trim();
      if (quoted) {
        text = `[Replying to previous message: "${quoted.slice(0, 600)}"]\n\n${
          text || "উপরের মেসেজটি নিয়ে উত্তর দাও।"
        }`;
      }
    }

    // Handle /debate command inside Telegram
    if (text.startsWith("/debate ")) {
      const topic = text.slice(8).trim();
      if (!topic) {
        await sendTelegramMessage(
          sessionToken,
          chatId,
          "ব্যবহার: /debate <বিতর্কের বিষয়>\nউদাহরণ: /debate AI কি মানুষের চাকরি কেড়ে নেবে?"
        );
        return;
      }

      const statusMsgId = await sendTelegramStatusMessage(
        sessionToken,
        chatId,
        "🗣️ Multi-Agent Debate চলছে (NoTrack C, NoTrack A, Gemini 4)..."
      );
      pushAgentLog(chatId, "info", `Debate started: ${topic.slice(0, 60)}`);

      const engines: Array<{ id: ModelEngineId; label: string }> = [
        { id: "notrack-c", label: "NoTrack C (Direct)" },
        { id: "notrack-a", label: "NoTrack A (Reasoning)" },
        { id: "gemini-4-hydrogen", label: "Gemini 4 (Analytical)" },
      ];

      const views: Array<{ label: string; reply: string }> = [];
      for (const eng of engines) {
        if (controller.signal.aborted) break;
        sendTyping();
        if (statusMsgId) {
          await editTelegramMessage(
            sessionToken,
            chatId,
            statusMsgId,
            `🗣️ মতামত দিচ্ছে: ${eng.label}...`
          );
        }
        try {
          const r = await generateCompleteReply(
            [
              {
                role: "user",
                content: `Topic for multi-agent debate: "${topic}"\nGive your clear, sharp perspective in the user's language (within 180 words).`,
              },
            ],
            eng.id,
            "normal"
          );
          views.push({
            label: eng.label,
            reply: r.text.replace(/<think>[\s\S]*?<\/think>/g, "").trim(),
          });
        } catch {
          views.push({ label: eng.label, reply: "(উত্তর পাওয়া যায়নি)" });
        }
      }

      if (statusMsgId) {
        await editTelegramMessage(
          sessionToken,
          chatId,
          statusMsgId,
          "🧠 চূড়ান্ত সারসংক্ষেপ তৈরি করছে..."
        );
      }

      const synthPrompt = `Topic: "${topic}"\n\nDebate viewpoints:\n${views
        .map((v) => `### ${v.label}\n${v.reply}`)
        .join(
          "\n\n"
        )}\n\nNow synthesize the strongest points, disagreements, and a balanced final conclusion in the user's language.`;
      const finalSynth = await generateCompleteReply(
        [{ role: "user", content: synthPrompt }],
        "notrack-c",
        "normal"
      );

      if (statusMsgId) {
        await deleteTelegramMessage(sessionToken, chatId, statusMsgId);
      }

      const fullDebate = `🗣️ Multi-Agent Debate: ${topic}\n\n${views
        .map((v) => `🔹 ${v.label}:\n${v.reply}`)
        .join("\n\n---\n\n")}\n\n===============\n🏁 চূড়ান্ত সারসংক্ষেপ:\n${finalSynth.text}`;

      tgState.messagesHandled += 1;
      await sendTelegramMessage(sessionToken, chatId, fullDebate);
      return;
    }

    // Handle /github command or inline github.com URL
    const connectedGithub = persistedAgentState.connectedGithub[String(chatId)];
    if (text.startsWith("/github ")) {
      const rest = text.slice(8).trim();
      const [repoPart, ...questionParts] = rest.split(/\s+/);
      if (repoPart) {
        const ghSummary = await runGithubInspectTool(
          repoPart,
          undefined,
          connectedGithub
        );
        attachments.push({
          name: `${repoPart.replace(/[^a-zA-Z0-9._-]/g, "_")}_github.txt`,
          mimeType: "text/plain",
          textContent: ghSummary,
        });
        text =
          questionParts.join(" ").trim() ||
          `এই GitHub প্রজেক্টটি (${repoPart}) বিশ্লেষণ করে বিস্তারিত বাংলায় বোঝাও।`;
      }
    } else {
      const ghUrlMatch = text.match(/https?:\/\/github\.com\/[^\s]+/i);
      if (ghUrlMatch && !getChatAgentEnabled(chatId)) {
        const ghAtt = await fetchGithubSummaryAttachment(ghUrlMatch[0]);
        if (ghAtt) attachments.push(ghAtt);
      }
    }

    const history = tgChatHistory.get(chatId) || [];
    history.push({
      role: "user",
      content: text || " ",
      attachments: attachments.length > 0 ? attachments : undefined,
    });
    if (history.length > 30) {
      history.splice(0, history.length - 30);
    }

    let modelToUse = tgChatModelOverride.get(chatId) || tgState.defaultModel;
    // Audio attachments require Gemini multimodal support
    if (
      (hasVoice || hasAudio) &&
      (modelToUse === "notrack-c" || modelToUse === "notrack-a")
    ) {
      modelToUse = "gemini-4-hydrogen";
    }

    const activeRolePrompt =
      tgChatRoleInstruction.get(chatId) || tgState.systemPrompt || undefined;
    const currentNatSession = tgNativeSession.get(chatId);
    const agentModeOn = getChatAgentEnabled(chatId);

    if (agentModeOn) {
      const chatKey = String(chatId);
      const memories = persistedAgentState.memories[chatKey] || [];
      pushAgentLog(chatId, "info", `User task: ${(text || "[media]").slice(0, 80)}`);

      const result = await runTelegramAgentTurn({
        chatId,
        history,
        modelEngine: modelToUse,
        rolePrompt: activeRolePrompt,
        sessionState: currentNatSession,
        agentConfig: tgState.agentConfig,
        memories,
        connectedGithub,
        onSaveMemory: (key, value) => {
          const list = persistedAgentState.memories[chatKey] || [];
          const existingIdx = list.findIndex(
            (m) => m.key.toLowerCase() === key.toLowerCase()
          );
          const item = { key, value, updatedAt: Date.now() };
          if (existingIdx >= 0) {
            list[existingIdx] = item;
          } else {
            list.push(item);
            if (list.length > 30) list.shift();
          }
          persistedAgentState.memories[chatKey] = list;
          savePersistedAgentState(persistedAgentState);
          tgNativeSession.delete(chatId);
        },
        onDeleteMemory: (key) => {
          const list = persistedAgentState.memories[chatKey] || [];
          const next = list.filter(
            (m) => m.key.toLowerCase() !== key.toLowerCase()
          );
          if (next.length === list.length) return false;
          persistedAgentState.memories[chatKey] = next;
          savePersistedAgentState(persistedAgentState);
          tgNativeSession.delete(chatId);
          return true;
        },
        onScheduleReminder: (delaySeconds, message) => {
          const rem: ReminderItem = {
            id: crypto.randomUUID().slice(0, 8),
            chatId,
            message,
            createdAt: Date.now(),
            triggerAt: Date.now() + delaySeconds * 1000,
          };
          persistedAgentState.reminders.push(rem);
          savePersistedAgentState(persistedAgentState);
          armReminder(rem);
          return rem;
        },
        onLog: (type, summary) => pushAgentLog(chatId, type, summary),
        onToolExecuted: () => {
          tgState.toolCallsHandled += 1;
        },
        generateReply: generateCompleteReply,
        sendStatusMessage: (statusText) =>
          sendTelegramStatusMessage(sessionToken, chatId, statusText),
        editStatusMessage: (msgId, statusText) =>
          editTelegramMessage(sessionToken, chatId, msgId, statusText),
        deleteStatusMessage: (msgId) =>
          deleteTelegramMessage(sessionToken, chatId, msgId),
        sendTyping,
        abortSignal: controller.signal,
      });

      if (result.uid) {
        tgNativeSession.set(chatId, {
          uid: result.uid,
          chatId: result.chatId ?? null,
        });
      }

      history.push({ role: "model", content: result.replyText });
      tgChatHistory.set(chatId, history);
      tgState.messagesHandled += 1;

      for (const file of result.generatedFiles) {
        await sendTelegramDocument(
          sessionToken,
          chatId,
          file.filename,
          file.content
        );
      }
      await sendTelegramMessage(sessionToken, chatId, result.replyText);
    } else {
      const {
        text: reply,
        uid,
        chatId: nextNatChatId,
      } = await generateCompleteReply(
        history,
        modelToUse,
        "normal",
        activeRolePrompt,
        currentNatSession
      );
      if (uid) {
        tgNativeSession.set(chatId, {
          uid,
          chatId: nextNatChatId ?? null,
        });
      }
      history.push({ role: "model", content: reply });
      tgChatHistory.set(chatId, history);
      tgState.messagesHandled += 1;
      await sendTelegramMessage(sessionToken, chatId, reply);
    }
  } catch (err: unknown) {
    const errMsg =
      err instanceof Error ? err.message : "Failed to generate reply.";
    pushAgentLog(chatId, "error", errMsg);
    await sendTelegramMessage(sessionToken, chatId, `ত্রুটি: ${errMsg}`);
  } finally {
    if (tgActiveAbortControllers.get(chatId) === controller) {
      tgActiveAbortControllers.delete(chatId);
    }
  }
}

async function runTelegramPollingLoop(sessionToken: string) {
  while (tgPollingActive && tgToken === sessionToken) {
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${sessionToken}/getUpdates?offset=${tgOffset}&timeout=20`
      );
      if (!res.ok) {
        tgState.lastError = `Telegram HTTP ${res.status}`;
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }

      const data = await res.json();
      if (!data.ok || !Array.isArray(data.result)) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }

      for (const update of data.result) {
        tgOffset = update.update_id + 1;
        const msg = update.message;
        if (!msg || !msg.chat) continue;

        const chatId: number = msg.chat.id;
        if (!isTelegramSenderAuthorized(chatId, msg.from?.id)) {
          continue;
        }

        const text: string = (msg.text || msg.caption || "").trim();
        const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
        const hasDocument = Boolean(msg.document && msg.document.file_id);
        const hasVoice = Boolean(msg.voice && msg.voice.file_id);
        const hasAudio = Boolean(msg.audio && msg.audio.file_id);

        if (!text && !hasPhoto && !hasDocument && !hasVoice && !hasAudio) {
          continue;
        }

        if (text === "/cancel") {
          const activeCtrl = tgActiveAbortControllers.get(chatId);
          if (activeCtrl) {
            activeCtrl.abort();
            await sendTelegramMessage(
              sessionToken,
              chatId,
              "🛑 চলমান এজেন্ট কাজটি বাতিল করা হচ্ছে..."
            );
          } else {
            await sendTelegramMessage(
              sessionToken,
              chatId,
              "এই মুহূর্তে কোনো এজেন্ট কাজ চলছে না।"
            );
          }
          continue;
        }

        if (text === "/start" || text === "/help") {
          const activeMod =
            tgChatModelOverride.get(chatId) || tgState.defaultModel;
          const agentStatus = getChatAgentEnabled(chatId)
            ? "ON (স্বয়ংক্রিয় টুলস ও মাল্টি-স্টেপ)"
            : "OFF (ডাইরেক্ট চ্যাট)";
          const connGh = persistedAgentState.connectedGithub[String(chatId)];
          await sendTelegramMessage(
            sessionToken,
            chatId,
            `🤖 স্বাগতম! শক্তিশালী Telegram AI Agent চালু আছে।\n\n• বর্তমান মডেল: ${activeMod}\n• Agent Mode: ${agentStatus}\n• Connected GitHub: ${
              connGh ? `${connGh.repo} (${connGh.token ? "Read+Write" : "Read-Only"})` : "None"
            }\n• Chat ID: ${chatId}\n\nটুলস ও ক্ষমতা:\n🔍 ওয়েব সার্চ ও লাইভ পেজ পড়া\n⚙️ নিরাপদ JavaScript কোড ও অঙ্ক চালানো\n📦 সরাসরি GitHub রিপোজিটরি কানেক্ট (পড়া, সার্চ, ফাইল কমিট ও Issue তৈরি!)\n🗜️ .zip প্রজেক্ট ফাইল আনপ্যাক করে কোড বিশ্লেষণ\n🗣️ /debate — ৩টি AI মডেলের মধ্যে মাল্টি-এজেন্ট ডিবেট\n💾 দীর্ঘমেয়াদী মেমোরি ও ⏰ রিমাইন্ডার\n📄 ফাইল তৈরি করে পাঠানো ও 🎙️ ভয়েস/ছবি/ডকুমেন্ট বিশ্লেষণ\n\nকমান্ডসমূহ:\n• /connect_github <owner/repo> [GitHub_PAT] — সরাসরি রিপো কানেক্ট করুন\n• /disconnect_github — কানেক্টেড রিপো সরান\n• /github <owner/repo> — তাৎক্ষণিক GitHub বিশ্লেষণ\n• /debate <বিষয়> — ৩টি মডেলের ডিবেট\n• /agent on | /agent off — Agent Mode চালু/বন্ধ\n• /tools — সক্রিয় টুলসের তালিকা\n• /memory | /memory clear — সেভ করা মেমোরি দেখুন/মুছুন\n• /status — বর্তমান স্ট্যাটাস\n• /cancel — চলমান টাস্ক থামান\n• /role <নির্দেশনা> | /role reset — ক্যারেক্টার সেট/রিসেট\n• /model_c | /model_a | /model_carbon | /model_argon | /model_gemini\n• /clear — চ্যাট হিস্ট্রি মুছুন`
          );
          continue;
        }

        if (text === "/disconnect_github") {
          const chatKey = String(chatId);
          delete persistedAgentState.connectedGithub[chatKey];
          savePersistedAgentState(persistedAgentState);
          tgNativeSession.delete(chatId);
          await sendTelegramMessage(
            sessionToken,
            chatId,
            "🔌 GitHub রিপোজিটরি ডিসকানেক্ট করা হয়েছে।"
          );
          continue;
        }

        if (text === "/connect_github" || text.startsWith("/connect_github ")) {
          const rest = text.slice("/connect_github".length).trim();
          const parts = rest.split(/\s+/).filter(Boolean);
          if (parts.length === 0) {
            const curr = persistedAgentState.connectedGithub[String(chatId)];
            await sendTelegramMessage(
              sessionToken,
              chatId,
              curr
                ? `🔗 বর্তমানে কানেক্টেড রিপো: ${curr.repo} (Branch: ${
                    curr.branch || "main"
                  }, Access: ${
                    curr.token ? "Read + Write ✅" : "Read-Only"
                  })\n\nবদলাতে: /connect_github owner/repo [OPTIONAL_GITHUB_PAT]\nসরাতে: /disconnect_github`
                : `ব্যবহার:\n/connect_github owner/repo\nঅথবা Private Repo ও ফাইল Commit করার জন্য:\n/connect_github owner/repo YOUR_GITHUB_PAT`
            );
            continue;
          }

          const repoInput = parts[0];
          const patToken = parts[1];
          // Delete user's message if it contained a PAT token for security
          if (patToken && typeof msg.message_id === "number") {
            await deleteTelegramMessage(sessionToken, chatId, msg.message_id);
          }

          const verified = await verifyGithubConnection(repoInput, patToken);
          if (!verified.ok || !verified.repo) {
            await sendTelegramMessage(
              sessionToken,
              chatId,
              `❌ GitHub কানেক্ট করা যায়নি: ${verified.error}`
            );
            continue;
          }

          persistedAgentState.connectedGithub[String(chatId)] = {
            repo: verified.repo,
            token: patToken || undefined,
            branch: verified.defaultBranch || "main",
            connectedAt: Date.now(),
          };
          savePersistedAgentState(persistedAgentState);
          tgNativeSession.delete(chatId);
          pushAgentLog(
            chatId,
            "info",
            `Connected GitHub repo: ${verified.repo} (${
              patToken ? "with PAT" : "public"
            })`
          );

          await sendTelegramMessage(
            sessionToken,
            chatId,
            `✅ GitHub রিপো কানেক্ট হয়েছে!\n\n• Repo: ${verified.repo}\n• Branch: ${
              verified.defaultBranch
            }\n• Visibility: ${
              verified.isPrivate ? "Private 🔒" : "Public 🌐"
            }\n• Mode: ${
              verified.canPush || patToken
                ? "Read + Write / Commit + Issues ✍️"
                : "Read-Only (Commit করতে PAT টোকেনসহ কানেক্ট করুন)"
            }\n\nএখন সরাসরি বাংলায় বলুন: "এই প্রজেক্টের ফাইলগুলো দেখাও", "README আপডেট করে কমিট করো", অথবা "সব বাগ খুঁজে বের করো"!`
          );
          continue;
        }

        if (text === "/status") {
          const activeMod =
            tgChatModelOverride.get(chatId) || tgState.defaultModel;
          const memCount = (persistedAgentState.memories[String(chatId)] || [])
            .length;
          const remCount = persistedAgentState.reminders.filter(
            (r) => r.chatId === chatId
          ).length;
          const connGh = persistedAgentState.connectedGithub[String(chatId)];
          await sendTelegramMessage(
            sessionToken,
            chatId,
            `📊 Bot & Agent Status\n\n• Model: ${activeMod}\n• Agent Mode: ${
              getChatAgentEnabled(chatId) ? "ON ✅" : "OFF"
            }\n• Connected GitHub: ${
              connGh ? `${connGh.repo} (${connGh.branch || "main"})` : "None"
            }\n• Max Steps: ${tgState.agentConfig.maxSteps}\n• Saved Memories: ${memCount}\n• Pending Reminders: ${remCount}\n• Total Replies: ${tgState.messagesHandled}\n• Total Tool Calls: ${tgState.toolCallsHandled}`
          );
          continue;
        }

        if (text === "/agent" || text === "/agent on" || text === "/agent off") {
          if (text === "/agent on") {
            tgChatAgentOverride.set(chatId, true);
            tgNativeSession.delete(chatId);
            syncPersistedChatOverrides();
          } else if (text === "/agent off") {
            tgChatAgentOverride.set(chatId, false);
            tgNativeSession.delete(chatId);
            syncPersistedChatOverrides();
          }
          const isOn = getChatAgentEnabled(chatId);
          await sendTelegramMessage(
            sessionToken,
            chatId,
            `Agent Mode এখন: ${
              isOn ? "ON ✅ (মাল্টি-স্টেপ টুলস সক্রিয়)" : "OFF (সাধারণ চ্যাট)"
            }\nপরিবর্তন করতে: /agent on অথবা /agent off`
          );
          continue;
        }

        if (text === "/tools") {
          const t = tgState.agentConfig.enabledTools;
          await sendTelegramMessage(
            sessionToken,
            chatId,
            `🛠️ সক্রিয় Agent টুলস (Max Steps: ${tgState.agentConfig.maxSteps}):\n\n• Web Search & URL Reader: ${
              t.webSearch ? "✅ ON" : "❌ OFF"
            }\n• JS Code Sandbox: ${
              t.codeSandbox ? "✅ ON" : "❌ OFF"
            }\n• Memory & Reminders: ${
              t.memoryAndReminders ? "✅ ON" : "❌ OFF"
            }\n• File Generator: ${
              t.fileGenerator ? "✅ ON" : "❌ OFF"
            }\n• GitHub Inspector: ${
              t.githubInspector ? "✅ ON" : "❌ OFF"
            }\n• Clock / Timezone: ✅ ON`
          );
          continue;
        }

        if (text === "/memory" || text === "/memory clear") {
          const chatKey = String(chatId);
          if (text === "/memory clear") {
            persistedAgentState.memories[chatKey] = [];
            savePersistedAgentState(persistedAgentState);
            tgNativeSession.delete(chatId);
            await sendTelegramMessage(
              sessionToken,
              chatId,
              "🗑️ এই চ্যাটের সব দীর্ঘমেয়াদী মেমোরি মুছে ফেলা হয়েছে।"
            );
            continue;
          }
          const list = persistedAgentState.memories[chatKey] || [];
          if (list.length === 0) {
            await sendTelegramMessage(
              sessionToken,
              chatId,
              "কোনো দীর্ঘমেয়াদী মেমোরি এখনও সেভ করা নেই। চ্যাটে কিছু মনে রাখতে বললে Agent অটোমেটিক সেভ করবে।"
            );
          } else {
            const lines = list.map((m, i) => `${i + 1}. ${m.key}: ${m.value}`);
            await sendTelegramMessage(
              sessionToken,
              chatId,
              `💾 সংরক্ষিত মেমোরি (${list.length}):\n\n${lines.join(
                "\n"
              )}\n\nমুছতে চাইলে: /memory clear`
            );
          }
          continue;
        }

        if (text === "/clear") {
          tgChatHistory.delete(chatId);
          tgNativeSession.delete(chatId);
          await sendTelegramMessage(
            sessionToken,
            chatId,
            "নতুন চ্যাট সেশন শুরু হয়েছে! (দীর্ঘমেয়াদী /memory অক্ষত আছে)"
          );
          continue;
        }

        if (text === "/role reset") {
          tgChatRoleInstruction.delete(chatId);
          tgNativeSession.delete(chatId);
          syncPersistedChatOverrides();
          await sendTelegramMessage(
            sessionToken,
            chatId,
            "কাস্টম Role রিসেট করা হয়েছে।"
          );
          continue;
        }

        if (text.startsWith("/role ")) {
          const customRole = text.slice(6).trim();
          tgChatRoleInstruction.set(chatId, customRole);
          tgNativeSession.delete(chatId);
          syncPersistedChatOverrides();
          await sendTelegramMessage(
            sessionToken,
            chatId,
            `নতুন Role / Story সেট করা হয়েছে:\n"${customRole}"`
          );
          continue;
        }

        if (text === "/model_c" || text === "/model_boost") {
          tgChatModelOverride.set(chatId, "notrack-c");
          syncPersistedChatOverrides();
          await sendTelegramMessage(
            sessionToken,
            chatId,
            "মডেল: NoTrack Uncensored (Model C) চালু করা হয়েছে।"
          );
          continue;
        }
        if (text === "/model_a") {
          tgChatModelOverride.set(chatId, "notrack-a");
          syncPersistedChatOverrides();
          await sendTelegramMessage(
            sessionToken,
            chatId,
            "মডেল: NoTrack Reasoning (Model A) চালু করা হয়েছে।"
          );
          continue;
        }
        if (text === "/model_carbon") {
          tgChatModelOverride.set(chatId, "gemini-4-carbon");
          syncPersistedChatOverrides();
          await sendTelegramMessage(
            sessionToken,
            chatId,
            "মডেল: Carbon 4 Original (Deep Reasoning) চালু করা হয়েছে।"
          );
          continue;
        }
        if (text === "/model_argon") {
          tgChatModelOverride.set(chatId, "gemini-4-argon");
          syncPersistedChatOverrides();
          await sendTelegramMessage(
            sessionToken,
            chatId,
            "মডেল: Argon 4 Original (Pro) চালু করা হয়েছে।"
          );
          continue;
        }
        if (text === "/model_gemini") {
          tgChatModelOverride.set(chatId, "gemini-4-hydrogen");
          syncPersistedChatOverrides();
          await sendTelegramMessage(
            sessionToken,
            chatId,
            "মডেল: Gemini 4 (1M Native) চালু করা হয়েছে।"
          );
          continue;
        }

        // Run AI/Agent turn asynchronously so polling & /cancel stay responsive
        void processTelegramUserTurn({
          sessionToken,
          chatId,
          msg,
          initialText: text,
        });
      }
    } catch (loopErr: unknown) {
      tgState.lastError =
        loopErr instanceof Error ? loopErr.message : "Polling network error";
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

app.get("/api/telegram/status", (_req, res) => {
  res.json(tgState);
});

app.post("/api/telegram/start", async (req, res) => {
  try {
    const {
      botToken,
      defaultModel = "notrack-c",
      systemPrompt = "",
      agentConfig,
    }: {
      botToken: string;
      defaultModel?: ModelEngineId;
      systemPrompt?: string;
      agentConfig?: Partial<TelegramAgentConfig>;
    } = req.body;

    if (!botToken || !botToken.includes(":")) {
      res
        .status(400)
        .json({ error: "সঠিক Telegram Bot Token দিন (যেমন: 123456:ABC-DEF...)" });
      return;
    }

    const cleanToken = botToken.trim();

    const meRes = await fetch(
      `https://api.telegram.org/bot${cleanToken}/getMe`
    );
    const meData = await meRes.json();
    if (!meRes.ok || !meData.ok || !meData.result) {
      res.status(400).json({
        error:
          meData.description || "Telegram Bot Token ভেরিফাই করা যায়নি।",
      });
      return;
    }

    await fetch(`https://api.telegram.org/bot${cleanToken}/deleteWebhook`);

    tgPollingActive = false;
    await new Promise((r) => setTimeout(r, 300));

    tgToken = cleanToken;
    tgPollingActive = true;
    tgState.running = true;
    tgState.botUsername = meData.result.username || null;
    tgState.botName = meData.result.first_name || "Telegram Bot";
    tgState.defaultModel =
      defaultModel === ("notrack-hybrid" as unknown)
        ? "notrack-c"
        : defaultModel;
    tgState.systemPrompt = systemPrompt.trim();
    tgState.agentConfig = normalizeAgentConfig(agentConfig);
    tgState.lastError = null;
    tgState.startedAt = Date.now();
    tgNativeSession.clear();

    saveBotConfigFile({
      botToken: cleanToken,
      defaultModel: tgState.defaultModel,
      systemPrompt: tgState.systemPrompt,
      botUsername: tgState.botUsername,
      botName: tgState.botName,
      agentConfig: tgState.agentConfig,
    });

    armSavedReminders();
    pushAgentLog(
      0,
      "info",
      `Bot started (@${tgState.botUsername || "unknown"}) · Agent: ${
        tgState.agentConfig.agentEnabled ? "ON" : "OFF"
      }`
    );
    runTelegramPollingLoop(cleanToken);

    res.json(tgState);
  } catch (err: unknown) {
    const msg =
      err instanceof Error ? err.message : "Failed to start Telegram bot";
    res.status(500).json({ error: msg });
  }
});

app.post("/api/telegram/config", (req, res) => {
  try {
    const {
      defaultModel,
      systemPrompt,
      agentConfig,
    }: {
      defaultModel?: ModelEngineId;
      systemPrompt?: string;
      agentConfig?: Partial<TelegramAgentConfig>;
    } = req.body;

    if (defaultModel) {
      tgState.defaultModel =
        defaultModel === ("notrack-hybrid" as unknown)
          ? "notrack-c"
          : defaultModel;
    }
    if (typeof systemPrompt === "string") {
      tgState.systemPrompt = systemPrompt.trim();
    }
    if (agentConfig) {
      tgState.agentConfig = normalizeAgentConfig(agentConfig);
    }
    tgNativeSession.clear();

    const saved = loadBotConfigFile();
    if (saved && saved.botToken) {
      saveBotConfigFile({
        ...saved,
        defaultModel: tgState.defaultModel,
        systemPrompt: tgState.systemPrompt,
        agentConfig: tgState.agentConfig,
      });
    }

    pushAgentLog(
      0,
      "info",
      `Updated agent config · Model: ${tgState.defaultModel}, Agent: ${
        tgState.agentConfig.agentEnabled ? "ON" : "OFF"
      }`
    );

    res.json(tgState);
  } catch (err: unknown) {
    const msg =
      err instanceof Error ? err.message : "Failed to update bot config";
    res.status(500).json({ error: msg });
  }
});

app.post("/api/telegram/stop", (_req, res) => {
  tgPollingActive = false;
  tgToken = null;
  tgState.running = false;
  clearAllReminderTimers();
  for (const ctrl of tgActiveAbortControllers.values()) {
    ctrl.abort();
  }
  tgActiveAbortControllers.clear();
  deleteBotConfigFile();
  pushAgentLog(0, "info", "Bot stopped.");
  res.json(tgState);
});

// ============================================================================
// Web UI Streaming Endpoint — 100% Pure Native notrack.ai/chat Behavior
// ============================================================================
app.post("/api/chat/stream", async (req, res) => {
  try {
    const {
      messages,
      modelEngine = "notrack-c",
      notrackStyle = "normal",
      notrackUid,
      notrackChatId,
      forceNewChatRollover = false,
      systemInstruction,
      reasoningDepth = "HIGH",
      useWebSearch = false,
    }: {
      messages: IncomingMessage[];
      modelEngine?:
        | "notrack-c"
        | "notrack-a"
        | "gemini-4-carbon"
        | "gemini-4-argon"
        | "gemini-4-hydrogen";
      notrackStyle?: string;
      notrackUid?: string;
      notrackChatId?: string | null;
      forceNewChatRollover?: boolean;
      systemInstruction?: string;
      reasoningDepth?: "LOW" | "HIGH" | "XHIGH";
      useWebSearch?: boolean;
    } = req.body;

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: "Messages array is required." });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");

    // Default & Primary: 100% Pure Native NoTrack Uncensored (Model C) or Reasoning (Model A)
    if (
      modelEngine === "notrack-c" ||
      modelEngine === "notrack-a" ||
      (modelEngine as string) === "notrack-hybrid"
    ) {
      const notrackCode = modelEngine === "notrack-a" ? "A" : "C";

      await streamPureNoTrackNative({
        messages,
        notrackModelCode: notrackCode,
        personaStyle: notrackStyle,
        customInstructions: systemInstruction,
        existingUid: notrackUid,
        existingChatId: notrackChatId,
        forceNewChatRollover,
        onChunk: (chunkText) => {
          res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
        },
        onMeta: (meta) => {
          res.write(`data: ${JSON.stringify({ meta })}\n\n`);
        },
      });

      res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      res.end();
      return;
    }

    // Optional: Carbon 4 Original, Argon 4 Original, or Gemini 4 Hydrogen (1,000,000+ Token Context Window)
    const ai = getAiClient();

    const formattedContents = messages.map((msg) => {
      const parts: Array<
        | { text: string }
        | { inlineData: { mimeType: string; data: string } }
      > = [];

      if (msg.attachments && Array.isArray(msg.attachments)) {
        for (const att of msg.attachments) {
          if (att.textContent) {
            parts.push({
              text: `[Attached File: ${att.name}]\n\`\`\`\n${att.textContent}\n\`\`\`\n`,
            });
          } else if (att.data && att.mimeType) {
            parts.push({
              inlineData: {
                mimeType: att.mimeType,
                data: att.data,
              },
            });
          }
        }
      }

      if (msg.content && msg.content.trim().length > 0) {
        parts.push({ text: msg.content });
      } else if (parts.length === 0) {
        parts.push({ text: "Analyze the attached content." });
      }

      return {
        role: msg.role,
        parts,
      };
    });

    const thinkingMap: Record<string, ThinkingLevel> = {
      LOW: ThinkingLevel.LOW,
      HIGH: ThinkingLevel.HIGH,
      XHIGH: ThinkingLevel.XHIGH,
    };

    const selectedThinking = thinkingMap[reasoningDepth] || ThinkingLevel.HIGH;

    const config: Record<string, unknown> = {
      thinkingConfig: {
        thinkingLevel: selectedThinking,
      },
    };

    if (systemInstruction && systemInstruction.trim()) {
      config.systemInstruction = systemInstruction.trim();
    }

    if (useWebSearch) {
      config.tools = [{ googleSearch: {} }];
    }

    const candidateModels =
      modelEngine === "gemini-4-carbon"
        ? ["gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen"]
        : modelEngine === "gemini-4-argon"
        ? ["gemini-4-argon", "gemini-4-hydrogen"]
        : ["gemini-4-hydrogen"];

    let streamedSuccessfully = false;
    for (const candidate of candidateModels) {
      try {
        const responseStream = await ai.models.generateContentStream({
          model: candidate,
          contents: formattedContents,
          config,
        });

        for await (const chunk of responseStream) {
          const c = chunk as GenerateContentResponse;
          const chunkText = c.text;
          if (chunkText) {
            streamedSuccessfully = true;
            res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
          }
        }
        if (streamedSuccessfully) break;
      } catch {
        // Free-tier 429 quota exceeded -> try next candidate
      }
    }

    if (!streamedSuccessfully) {
      // Seamless Unlimited Fallback to NoTrack Deep Reasoning (Model A)
      await streamPureNoTrackNative({
        messages,
        notrackModelCode: "A",
        personaStyle: notrackStyle,
        customInstructions: systemInstruction,
        existingUid: notrackUid,
        existingChatId: notrackChatId,
        forceNewChatRollover,
        onChunk: (chunkText) => {
          res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
        },
        onMeta: (meta) => {
          res.write(`data: ${JSON.stringify({ meta })}\n\n`);
        },
      });
    }

    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.end();
  } catch (error: unknown) {
    const errMessage =
      error instanceof Error ? error.message : "Failed to generate response.";
    if (!res.headersSent) {
      res.status(500).json({ error: errMessage });
    } else {
      res.write(`data: ${JSON.stringify({ error: errMessage })}\n\n`);
      res.end();
    }
  }
});

app.post("/api/chat/compress", async (req, res) => {
  try {
    const {
      notrackUid,
      notrackChatId,
    }: {
      notrackUid?: string;
      notrackChatId?: string;
    } = req.body;

    if (notrackUid && notrackChatId) {
      // Use notrack.ai's own native carry_make endpoint!
      const resp = await fetch("https://notrack.ai/api/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://notrack.ai",
          Referer: "https://notrack.ai/chat",
          Cookie: `uid=${notrackUid}`,
          "User-Agent": NOTRACK_UA,
        },
        body: JSON.stringify({
          op: "carry_make",
          chat_id: notrackChatId,
          user_input: "carry",
          mode: "usual",
          model: "C",
          persona: "normal",
          locale: "bn",
        }),
      });

      if (resp.ok && resp.body) {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let carryText = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) !== -1) {
            const blk = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const line = blk.split("\n").find((l) => l.startsWith("data: "));
            if (!line) continue;
            try {
              const ev = JSON.parse(line.slice(6));
              if (ev.type === "carry_delta" && ev.chunk) {
                carryText += ev.chunk;
              } else if (ev.type === "carry_done" && ev.text) {
                carryText = ev.text;
              }
            } catch {
              // ignore
            }
          }
        }
        if (carryText.trim()) {
          res.json({ summary: carryText.trim() });
          return;
        }
      }
    }

    res.json({ summary: "Memory carried over to new NoTrack Pro session." });
  } catch (error: unknown) {
    const errMessage =
      error instanceof Error ? error.message : "Failed to carry context.";
    res.status(500).json({ error: errMessage });
  }
});

// ============================================================================
// GitHub OAuth (3P Popup Flow) & GitHub Repository / Code Importer
// ============================================================================
app.get("/api/auth/github/url", (req, res) => {
  const clientId = process.env.GITHUB_CLIENT_ID || process.env.CLIENT_ID;
  if (!clientId) {
    res.status(400).json({
      error:
        "GITHUB_CLIENT_ID সেট করা নেই। তবে কোনো সেটআপ ছাড়াই নিচে সরাসরি যেকোনো GitHub Repo URL (যেমন: owner/repo) বা ফাইলের লিংক দিয়ে কোড ইমপোর্ট করতে পারবেন!",
    });
    return;
  }

  const redirectUri =
    (req.query.redirect_uri as string) ||
    `${process.env.APP_URL || "http://localhost:3000"}/auth/github/callback`;

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "repo read:user",
  });

  res.json({
    url: `https://github.com/login/oauth/authorize?${params.toString()}`,
  });
});

app.get(
  ["/auth/github/callback", "/auth/github/callback/"],
  async (req, res) => {
    try {
      const code = req.query.code as string;
      const clientId = process.env.GITHUB_CLIENT_ID || process.env.CLIENT_ID;
      const clientSecret =
        process.env.GITHUB_CLIENT_SECRET || process.env.CLIENT_SECRET;

      if (!code || !clientId || !clientSecret) {
        res.status(400).send("Missing GitHub OAuth code or credentials.");
        return;
      }

      const tokenRes = await fetch(
        "https://github.com/login/oauth/access_token",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client_id: clientId,
            client_secret: clientSecret,
            code,
          }),
        }
      );
      const tokenData = await tokenRes.json();
      const accessToken = tokenData.access_token || "";

      let username = "";
      if (accessToken) {
        const userRes = await fetch("https://api.github.com/user", {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "User-Agent": "notrack-pro-workspace",
          },
        });
        const userData = await userRes.json().catch(() => ({}));
        username = userData.login || "";
      }

      res.send(`<!DOCTYPE html>
<html>
  <body>
    <script>
      if (window.opener) {
        window.opener.postMessage(
          {
            type: 'OAUTH_AUTH_SUCCESS',
            token: ${JSON.stringify(accessToken)},
            username: ${JSON.stringify(username)}
          },
          '*'
        );
        window.close();
      } else {
        window.location.href = '/';
      }
    </script>
    <p>GitHub authentication successful. Closing window...</p>
  </body>
</html>`);
    } catch {
      res.status(500).send("GitHub OAuth callback error.");
    }
  }
);

app.post("/api/github/inspect", async (req, res) => {
  try {
    const { repoUrl, token }: { repoUrl: string; token?: string } = req.body;
    if (!repoUrl || !repoUrl.trim()) {
      res.status(400).json({ error: "GitHub URL বা owner/repo দিন।" });
      return;
    }

    const headers: Record<string, string> = {
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "notrack-pro-workspace",
    };
    if (token && token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }

    const cleaned = repoUrl
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");

    // Check if it is a direct blob/file URL: owner/repo/blob/branch/path/to/file
    const blobMatch = cleaned.match(
      /^([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/
    );
    if (blobMatch) {
      const [, owner, repo, branch, filePath] = blobMatch;
      const rawRes = await fetch(
        `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`,
        { headers: token ? { Authorization: `Bearer ${token}` } : {} }
      );
      if (!rawRes.ok) {
        res
          .status(404)
          .json({ error: "GitHub ফাইলটি খুঁজে পাওয়া যায়নি।" });
        return;
      }
      const content = await rawRes.text();
      res.json({
        singleFile: {
          name: `${repo}/${filePath}`,
          content: content.slice(0, 150000),
        },
      });
      return;
    }

    const parts = cleaned.split("/");
    if (parts.length < 2) {
      res
        .status(400)
        .json({ error: "সঠিক ফরম্যাটে দিন: owner/repo অথবা GitHub লিংক।" });
      return;
    }

    const owner = parts[0];
    const repo = parts[1];

    const repoRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}`,
      { headers }
    );
    if (!repoRes.ok) {
      res
        .status(repoRes.status)
        .json({ error: `GitHub repo পাওয়া যায়নি (${repoRes.status})` });
      return;
    }
    const repoMeta = await repoRes.json();
    const defaultBranch = repoMeta.default_branch || "main";

    const treeRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/trees/${defaultBranch}?recursive=1`,
      { headers }
    );
    const treeData = await treeRes.json();
    const files = Array.isArray(treeData.tree)
      ? treeData.tree.filter(
          (item: { type: string; path: string }) =>
            item.type === "blob" &&
            !item.path.includes("node_modules/") &&
            !item.path.endsWith(".lock") &&
            !item.path.endsWith(".png") &&
            !item.path.endsWith(".jpg") &&
            !item.path.endsWith(".ico")
        )
      : [];

    res.json({
      owner,
      repo,
      branch: defaultBranch,
      description: repoMeta.description || "",
      files,
    });
  } catch (err: unknown) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to inspect GitHub repo",
    });
  }
});

app.post("/api/github/fetch-files", async (req, res) => {
  try {
    const {
      owner,
      repo,
      branch,
      paths,
      token,
    }: {
      owner: string;
      repo: string;
      branch: string;
      paths: string[];
      token?: string;
    } = req.body;

    if (!owner || !repo || !Array.isArray(paths) || paths.length === 0) {
      res.status(400).json({ error: "Paths are required." });
      return;
    }

    const results: Array<{ path: string; content: string }> = [];
    for (const filePath of paths.slice(0, 15)) {
      const r = await fetch(
        `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`,
        {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        }
      );
      if (r.ok) {
        const text = await r.text();
        results.push({
          path: filePath,
          content: text.slice(0, 100000),
        });
      }
    }

    res.json({ files: results });
  } catch (err: unknown) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to fetch GitHub files",
    });
  }
});

// ============================================================================
// ZIP Extraction Endpoint (for Web UI .zip uploads)
// ============================================================================
app.post("/api/extract-zip", (req, res) => {
  try {
    const { dataBase64, fileName = "archive.zip" } = req.body as {
      dataBase64: string;
      fileName?: string;
    };
    if (!dataBase64) {
      res.status(400).json({ error: "ZIP base64 data is required." });
      return;
    }
    const buf = Buffer.from(dataBase64, "base64");
    const extracted = extractZipBuffer(buf);
    res.json({
      fileName,
      fileCount: extracted.fileTree.length,
      extractedCount: extracted.extractedFiles.length,
      combinedText: extracted.combinedText,
    });
  } catch (err: unknown) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Failed to extract ZIP file",
    });
  }
});

// ============================================================================
// Multi-Agent Debate Mode Endpoint (SSE Streaming)
// ============================================================================
app.post("/api/debate", async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const sendEvent = (payload: Record<string, unknown>) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    const { topic, rounds = 1, attachments } = req.body as {
      topic: string;
      rounds?: number;
      attachments?: IncomingAttachment[];
    };

    if (!topic || !topic.trim()) {
      sendEvent({ type: "error", error: "Debate topic is required." });
      res.end();
      return;
    }

    const numRounds = Math.min(3, Math.max(1, Number(rounds) || 1));
    const agents: Array<{ id: ModelEngineId; name: string }> = [
      { id: "notrack-c", name: "NoTrack C (Direct)" },
      { id: "notrack-a", name: "NoTrack A (Reasoning)" },
      { id: "gemini-4-hydrogen", name: "Gemini 4 (Analytical)" },
    ];

    const transcript: Array<{ speaker: string; text: string }> = [];

    for (let r = 1; r <= numRounds; r++) {
      for (const ag of agents) {
        sendEvent({
          type: "chunk",
          text: `\n\n### 🗣️ Round ${r} — ${ag.name}\n`,
        });
        const priorContext =
          transcript.length > 0
            ? `\n\nPrevious debate points:\n${transcript
                .map((t) => `**${t.speaker}:** ${t.text.slice(0, 500)}`)
                .join("\n\n")}`
            : "";

        const prompt = `Topic: "${topic.trim()}"${priorContext}\n\nRespond as ${
          ag.name
        } in the user's language. Offer a sharp, distinct perspective or counter-argument in 100-180 words.`;

        try {
          const reply = await generateCompleteReply(
            [
              {
                role: "user",
                content: prompt,
                attachments: r === 1 ? attachments : undefined,
              },
            ],
            ag.id,
            "normal"
          );
          const clean = reply.text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
          transcript.push({ speaker: `${ag.name} (R${r})`, text: clean });
          sendEvent({ type: "chunk", text: clean + "\n" });
        } catch {
          const fallback = "(This agent could not respond in this round.)";
          transcript.push({ speaker: `${ag.name} (R${r})`, text: fallback });
          sendEvent({ type: "chunk", text: fallback + "\n" });
        }
      }
    }

    sendEvent({
      type: "chunk",
      text: `\n\n---\n\n### 🏁 Final Consensus & Synthesis\n`,
    });
    const synthReply = await generateCompleteReply(
      [
        {
          role: "user",
          content: `Topic: "${topic.trim()}"\n\nDebate transcript:\n${transcript
            .map((t) => `### ${t.speaker}\n${t.text}`)
            .join(
              "\n\n"
            )}\n\nProvide a clear, balanced final synthesis summarizing agreements, key tensions, and actionable conclusion in the user's language.`,
        },
      ],
      "notrack-c",
      "normal"
    );
    sendEvent({ type: "chunk", text: synthReply.text });
    sendEvent({ type: "done" });
    res.end();
  } catch (err: unknown) {
    sendEvent({
      type: "error",
      error: err instanceof Error ? err.message : "Debate failed",
    });
    res.end();
  }
});

// ============================================================================
// Public Chat Share Endpoints
// ============================================================================
function escapeHtmlForShare(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

app.post("/api/share", (req, res) => {
  try {
    const { title = "Shared Chat", modelName = "NoTrack", messages } =
      req.body as {
        title?: string;
        modelName?: string;
        messages: Array<{
          role: "user" | "model";
          content: string;
          modelUsed?: string;
        }>;
      };
    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: "Messages are required to share." });
      return;
    }
    const id = crypto.randomBytes(5).toString("hex");
    saveSharedChat({
      id,
      title: String(title).slice(0, 120),
      modelName: String(modelName).slice(0, 60),
      createdAt: Date.now(),
      messages: messages.slice(-60).map((m) => ({
        role: m.role === "user" ? "user" : "model",
        content: String(m.content || "").slice(0, 30000),
        modelUsed: m.modelUsed ? String(m.modelUsed).slice(0, 40) : undefined,
      })),
    });
    res.json({ id, sharePath: `/share/${id}` });
  } catch (err: unknown) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to create share link",
    });
  }
});

app.get("/share/:id", (req, res) => {
  const snap = loadSharedChat(req.params.id);
  if (!snap) {
    res.status(404).send("<h1>Shared chat not found or expired.</h1>");
    return;
  }

  const msgsHtml = snap.messages
    .map(
      (m) => `
      <div class="msg ${m.role === "user" ? "user" : "model"}">
        <div class="role">${
          m.role === "user"
            ? "You"
            : escapeHtmlForShare(m.modelUsed || snap.modelName)
        }</div>
        <pre class="body">${escapeHtmlForShare(m.content)}</pre>
      </div>`
    )
    .join("");

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtmlForShare(snap.title)} — NoTrack Shared Chat</title>
  <style>
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#09090b; color:#f4f4f5; line-height:1.6; }
    .wrap { max-width:820px; margin:0 auto; padding:24px 16px 60px; }
    .head { border-bottom:1px solid #27272a; padding-bottom:16px; margin-bottom:24px; display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }
    h1 { font-size:20px; margin:0; }
    .meta { font-size:12px; color:#a1a1aa; }
    .btn { background:#4f46e5; color:#fff; text-decoration:none; padding:8px 14px; border-radius:8px; font-size:13px; font-weight:600; }
    .msg { padding:16px; border-radius:12px; margin-bottom:14px; border:1px solid #27272a; background:#18181b; }
    .msg.user { background:#1e1b4b; border-color:#3730a3; }
    .role { font-size:12px; font-weight:700; color:#818cf8; margin-bottom:6px; text-transform:uppercase; }
    .body { margin:0; white-space:pre-wrap; word-break:break-word; font-family:inherit; font-size:14px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="head">
      <div>
        <h1>${escapeHtmlForShare(snap.title)}</h1>
        <div class="meta">Model: ${escapeHtmlForShare(
          snap.modelName
        )} · Shared ${new Date(snap.createdAt).toLocaleString()}</div>
      </div>
      <a class="btn" href="/">Open NoTrack Studio →</a>
    </div>
    ${msgsHtml}
  </div>
</body>
</html>`);
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*all", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
    // Auto-resume Telegram agent if previously started
    try {
      const saved = loadBotConfigFile();
      if (saved && saved.botToken) {
        tgToken = saved.botToken;
        tgPollingActive = true;
        tgState.running = true;
        tgState.botUsername = saved.botUsername || null;
        tgState.botName = saved.botName || "Telegram Bot";
        tgState.defaultModel = saved.defaultModel || "notrack-c";
        tgState.systemPrompt = saved.systemPrompt || "";
        tgState.agentConfig = normalizeAgentConfig(saved.agentConfig);
        tgState.startedAt = Date.now();
        armSavedReminders();
        pushAgentLog(
          0,
          "info",
          `Auto-resumed Telegram agent (@${tgState.botUsername || "unknown"})`
        );
        runTelegramPollingLoop(saved.botToken);
      }
    } catch {
      // ignore
    }
  });
}

startServer();
