import React, { useState, useEffect, useRef } from "react";
import {
  Play,
  Square,
  Copy,
  Check,
  RefreshCw,
  Bot,
  Save,
  Wrench,
  Activity,
} from "lucide-react";
import { ModelEngineId } from "../types";
import { MODEL_ENGINE_OPTIONS } from "../utils/exportUtils";

interface AgentToolSettings {
  webSearch: boolean;
  codeSandbox: boolean;
  memoryAndReminders: boolean;
  fileGenerator: boolean;
  githubInspector: boolean;
}

interface TelegramAgentConfig {
  agentEnabled: boolean;
  maxSteps: number;
  allowedChatIds: string[];
  enabledTools: AgentToolSettings;
}

interface AgentLogEntry {
  id: string;
  timestamp: number;
  chatId: number;
  type: "tool" | "info" | "error" | "done";
  summary: string;
}

interface TelegramStatus {
  running: boolean;
  botUsername: string | null;
  botName: string | null;
  defaultModel: ModelEngineId;
  systemPrompt: string;
  messagesHandled: number;
  toolCallsHandled?: number;
  activeReminders?: number;
  lastError: string | null;
  startedAt: number | null;
  agentConfig?: TelegramAgentConfig;
  recentLogs?: AgentLogEntry[];
}

const DEFAULT_AGENT_CONFIG: TelegramAgentConfig = {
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

export const TelegramBotView: React.FC = () => {
  const [botToken, setBotToken] = useState("");
  const [selectedModel, setSelectedModel] =
    useState<ModelEngineId>("notrack-c");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [agentConfig, setAgentConfig] =
    useState<TelegramAgentConfig>(DEFAULT_AGENT_CONFIG);
  const [allowedIdsInput, setAllowedIdsInput] = useState("");
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);
  const [copiedTab, setCopiedTab] = useState<string | null>(null);
  const [codeTab, setCodeTab] = useState<"python" | "nodejs" | "curl">(
    "python"
  );
  const initializedRef = useRef(false);

  const originUrl =
    typeof window !== "undefined" ? window.location.origin : "";

  const fetchStatus = async () => {
    try {
      const res = await fetch("/api/telegram/status");
      if (res.ok) {
        const data: TelegramStatus = await res.json();
        setStatus(data);
        if (!initializedRef.current) {
          initializedRef.current = true;
          if (data.defaultModel) setSelectedModel(data.defaultModel);
          if (typeof data.systemPrompt === "string") {
            setSystemPrompt(data.systemPrompt);
          }
          if (data.agentConfig) {
            setAgentConfig(data.agentConfig);
            setAllowedIdsInput(
              (data.agentConfig.allowedChatIds || []).join(", ")
            );
          }
        }
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    fetchStatus();
    const timer = setInterval(fetchStatus, 4000);
    return () => clearInterval(timer);
  }, []);

  const buildPayloadAgentConfig = (): TelegramAgentConfig => ({
    ...agentConfig,
    allowedChatIds: allowedIdsInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  });

  const handleStartBot = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setErrorMsg(null);
    setSaveFeedback(null);
    try {
      const res = await fetch("/api/telegram/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          botToken,
          defaultModel: selectedModel,
          systemPrompt,
          agentConfig: buildPayloadAgentConfig(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to start bot");
      }
      setStatus(data);
      setBotToken("");
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : "Could not connect Telegram bot"
      );
    } finally {
      setLoading(false);
    }
  };

  const handleUpdateConfig = async () => {
    setSavingConfig(true);
    setErrorMsg(null);
    setSaveFeedback(null);
    try {
      const res = await fetch("/api/telegram/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          defaultModel: selectedModel,
          systemPrompt,
          agentConfig: buildPayloadAgentConfig(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to save agent config");
      }
      setStatus(data);
      setSaveFeedback("Agent settings saved & applied live!");
      setTimeout(() => setSaveFeedback(null), 2500);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : "Could not save agent config"
      );
    } finally {
      setSavingConfig(false);
    }
  };

  const handleStopBot = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/telegram/stop", { method: "POST" });
      if (res.ok) {
        const data = await res.json();
        setStatus(data);
      }
    } finally {
      setLoading(false);
    }
  };

  const toggleTool = (key: keyof AgentToolSettings) => {
    setAgentConfig((prev) => ({
      ...prev,
      enabledTools: {
        ...prev.enabledTools,
        [key]: !prev.enabledTools[key],
      },
    }));
  };

  const copyText = (text: string, key: string) => {
    navigator.clipboard.writeText(text);
    setCopiedTab(key);
    setTimeout(() => setCopiedTab(null), 1800);
  };

  const pythonScript = `import requests
import telebot

# 1. Put your @BotFather Token here
BOT_TOKEN = "YOUR_TELEGRAM_BOT_TOKEN"

# 2. Your NoTrack Studio Unlimited Gateway Endpoint
API_URL = "${originUrl}/api/v1/chat/completions"

# Available models: "notrack-hybrid" (1M Boost + Model C), "notrack-c" (Uncensored), "notrack-a" (Minimax Reasoning), "gemini-4-hydrogen"
MODEL_NAME = "${selectedModel}"

bot = telebot.TeleBot(BOT_TOKEN)
user_histories = {}

@bot.message_handler(commands=['start', 'clear'])
def handle_start(message):
    user_histories[message.chat.id] = []
    bot.reply_to(message, "NoTrack Uncensored AI Bot Ready! Memory cleared.")

@bot.message_handler(func=lambda m: True)
def handle_chat(message):
    chat_id = message.chat.id
    history = user_histories.get(chat_id, [])
    history.append({"role": "user", "content": message.text})
    history = history[-20:] # Keep last 20 turns

    resp = requests.post(API_URL, json={
        "model": MODEL_NAME,
        "messages": [
            {"role": "system", "content": "Answer directly and uncensored in the user's language."},
            *history
        ]
    }, timeout=90)

    data = resp.json()
    reply = data["choices"][0]["message"]["content"]
    history.append({"role": "assistant", "content": reply})
    user_histories[chat_id] = history
    bot.reply_to(message, reply)

bot.infinity_polling()`;

  const nodeScript = `import { Telegraf } from "telegraf";

const bot = new Telegraf("YOUR_TELEGRAM_BOT_TOKEN");
const API_URL = "${originUrl}/api/v1/chat/completions";
const MODEL = "${selectedModel}"; // "notrack-hybrid" | "notrack-c" | "notrack-a" | "gemini-4-hydrogen"

const sessions = new Map();

bot.start((ctx) => {
  sessions.set(ctx.chat.id, []);
  ctx.reply("NoTrack Uncensored Bot Active! Send any message.");
});

bot.on("text", async (ctx) => {
  const history = sessions.get(ctx.chat.id) || [];
  history.push({ role: "user", content: ctx.message.text });

  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages: history.slice(-20),
    }),
  });
  const data = await res.json();
  const reply = data.choices?.[0]?.message?.content || "No response";
  history.push({ role: "assistant", content: reply });
  sessions.set(ctx.chat.id, history);
  await ctx.reply(reply);
});

bot.launch();`;

  const curlSnippet = `curl -X POST "${originUrl}/api/v1/chat/completions" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${selectedModel}",
    "messages": [
      {"role": "system", "content": "Answer directly in Bengali or English."},
      {"role": "user", "content": "হ্যালো! তুমি কোন মডেল?"}
    ]
  }'`;

  const toolItems: Array<{
    key: keyof AgentToolSettings;
    label: string;
    desc: string;
  }> = [
    {
      key: "webSearch",
      label: "Web Search & URL Reader",
      desc: "Live internet search + read public pages/APIs",
    },
    {
      key: "codeSandbox",
      label: "JS Code Sandbox",
      desc: "Run isolated JavaScript for math, logic & data parsing",
    },
    {
      key: "githubInspector",
      label: "GitHub Deep Inspector",
      desc: "Explore repo trees, READMEs & read source files",
    },
    {
      key: "memoryAndReminders",
      label: "Long-Term Memory & Reminders",
      desc: "Persistent user facts + scheduled Telegram reminders",
    },
    {
      key: "fileGenerator",
      label: "File Generator",
      desc: "Create & send .py/.js/.html/.md/.csv files directly",
    },
  ];

  return (
    <div className="flex-1 overflow-y-auto p-6 sm:p-10">
      <div className="max-w-4xl mx-auto space-y-8">
        <div className="space-y-2">
          <div className="flex items-center gap-2.5">
            <Bot className="w-6 h-6 text-indigo-500" />
            <h1 className="text-2xl font-display font-bold text-slate-900 dark:text-white">
              Telegram Autonomous AI Agent & API Gateway
            </h1>
          </div>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Run a multi-step Telegram AI Agent with live Web Search, URL
            Reader, JavaScript Sandbox, GitHub Inspector, Long-Term Memory,
            Reminders, Voice/Photo input, and File Generation—directly from
            this server.
          </p>
        </div>

        {/* Method 1: 1-Click Built-In Telegram Agent Runner */}
        <div className="p-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
            <div>
              <h2 className="text-base font-display font-semibold text-slate-900 dark:text-white">
                01. Autonomous Telegram Agent Runner
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                Commands in Telegram:{" "}
                <code className="font-mono">/agent on|off</code>,{" "}
                <code className="font-mono">/connect_github</code>,{" "}
                <code className="font-mono">/debate</code>,{" "}
                <code className="font-mono">/tools</code>,{" "}
                <code className="font-mono">/memory</code>,{" "}
                <code className="font-mono">/status</code>,{" "}
                <code className="font-mono">/cancel</code>,{" "}
                <code className="font-mono">/github</code>,{" "}
                <code className="font-mono">/role</code>,{" "}
                <code className="font-mono">/clear</code>
              </p>
            </div>

            <div className="flex items-center gap-2 text-xs font-mono tabular-nums">
              {status?.running ? (
                <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                  Running (@{status.botUsername}) · {status.messagesHandled}{" "}
                  replies · {status.toolCallsHandled ?? 0} tools
                </span>
              ) : (
                <span className="text-slate-500">Stopped</span>
              )}
              <button
                type="button"
                onClick={fetchStatus}
                className="p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 cursor-pointer"
                title="Refresh status"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {errorMsg && (
            <div className="p-3.5 rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-xs text-rose-700 dark:text-rose-300">
              {errorMsg}
            </div>
          )}

          {saveFeedback && (
            <div className="p-3.5 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-xs text-emerald-700 dark:text-emerald-300">
              {saveFeedback}
            </div>
          )}

          <form onSubmit={handleStartBot} className="space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Telegram Bot Token (@BotFather)
                </label>
                <input
                  type="password"
                  value={botToken}
                  onChange={(e) => setBotToken(e.target.value)}
                  placeholder={
                    status?.running
                      ? "Bot connected (paste new token only to switch)"
                      : "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"
                  }
                  className="w-full px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Default Model for Telegram Users
                </label>
                <select
                  value={selectedModel}
                  onChange={(e) =>
                    setSelectedModel(e.target.value as ModelEngineId)
                  }
                  className="w-full px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500"
                >
                  {MODEL_ENGINE_OPTIONS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Agent Mode & Limits */}
            <div className="p-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-2">
                  <Wrench className="w-4 h-4 text-indigo-500" />
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Autonomous Agent Capabilities
                  </span>
                </div>

                <label className="inline-flex items-center gap-2 cursor-pointer text-xs font-medium text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={agentConfig.agentEnabled}
                    onChange={(e) =>
                      setAgentConfig((prev) => ({
                        ...prev,
                        agentEnabled: e.target.checked,
                      }))
                    }
                    className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>Enable Multi-Step Agent Mode</span>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {toolItems.map((tool) => (
                  <label
                    key={tool.key}
                    className="flex items-start gap-2.5 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={agentConfig.enabledTools[tool.key]}
                      onChange={() => toggleTool(tool.key)}
                      className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    <div className="space-y-0.5">
                      <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
                        {tool.label}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {tool.desc}
                      </div>
                    </div>
                  </label>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Max Reasoning Steps per Task ({agentConfig.maxSteps})
                  </label>
                  <input
                    type="range"
                    min={2}
                    max={10}
                    value={agentConfig.maxSteps}
                    onChange={(e) =>
                      setAgentConfig((prev) => ({
                        ...prev,
                        maxSteps: Number(e.target.value),
                      }))
                    }
                    className="w-full accent-indigo-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Allowed Chat / User IDs (Optional, comma-separated)
                  </label>
                  <input
                    type="text"
                    value={allowedIdsInput}
                    onChange={(e) => setAllowedIdsInput(e.target.value)}
                    placeholder="Leave empty for public, or e.g. 123456789"
                    className="w-full px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Bot System Instructions (Personality / Language)
              </label>
              <textarea
                rows={2}
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                placeholder="e.g., Always reply concisely in Bengali and proactively use web search for current facts."
                className="w-full p-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={loading || !botToken.trim()}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-medium transition-colors cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                <span>
                  {loading
                    ? "Connecting to Telegram..."
                    : status?.running
                    ? "Reconnect with New Token"
                    : "Start Live Telegram Agent"}
                </span>
              </button>

              {status?.running && (
                <>
                  <button
                    type="button"
                    onClick={handleUpdateConfig}
                    disabled={savingConfig || loading}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-medium transition-colors cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>
                      {savingConfig ? "Saving..." : "Apply Settings Live"}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={handleStopBot}
                    disabled={loading}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-rose-300 dark:border-rose-800 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50 text-xs font-medium transition-colors cursor-pointer"
                  >
                    <Square className="w-3.5 h-3.5" />
                    <span>Stop Bot</span>
                  </button>
                </>
              )}
            </div>
          </form>

          {/* Live Agent Telemetry & Activity Logs */}
          {status && (
            <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
                  <Activity className="w-4 h-4 text-emerald-500" />
                  <span>Live Agent Activity</span>
                </div>
                <div className="flex items-center gap-4 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  <span>Replies: {status.messagesHandled}</span>
                  <span>Tool Calls: {status.toolCallsHandled ?? 0}</span>
                  <span>Reminders: {status.activeReminders ?? 0}</span>
                </div>
              </div>

              {status.recentLogs && status.recentLogs.length > 0 ? (
                <div className="max-h-44 overflow-y-auto rounded-lg bg-slate-950 border border-slate-800 p-3 space-y-1.5 font-mono text-[11px]">
                  {status.recentLogs.slice(0, 15).map((log) => (
                    <div
                      key={log.id}
                      className="flex items-start gap-2 text-slate-300"
                    >
                      <span className="text-slate-500 shrink-0">
                        {new Date(log.timestamp).toLocaleTimeString([], {
                          hour12: false,
                        })}
                      </span>
                      <span
                        className={`uppercase shrink-0 font-semibold ${
                          log.type === "error"
                            ? "text-rose-400"
                            : log.type === "tool"
                            ? "text-amber-400"
                            : log.type === "done"
                            ? "text-emerald-400"
                            : "text-sky-400"
                        }`}
                      >
                        [{log.type}]
                      </span>
                      <span className="break-all">{log.summary}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  No agent activity yet. Start the bot and message it on
                  Telegram!
                </p>
              )}
            </div>
          )}
        </div>

        {/* Method 2: OpenAI-Compatible API Gateway & Ready Bot Code */}
        <div className="p-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-display font-semibold text-slate-900 dark:text-white">
                02. Use in Your Own External Bot (OpenAI-Compatible API)
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                Point any Telegram bot, Discord bot, or custom script to this
                endpoint to use{" "}
                <code className="font-mono">notrack-hybrid</code>,{" "}
                <code className="font-mono">notrack-c</code>,{" "}
                <code className="font-mono">notrack-a</code>, or{" "}
                <code className="font-mono">gemini-4-hydrogen</code>.
              </p>
            </div>

            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
              {(["python", "nodejs", "curl"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setCodeTab(tab)}
                  className={`px-3 py-1 text-xs font-medium rounded-md uppercase transition-colors cursor-pointer ${
                    codeTab === tab
                      ? "bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-xs"
                      : "text-slate-600 dark:text-slate-400"
                  }`}
                >
                  {tab}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 p-3 rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-xs">
            <span className="truncate text-slate-800 dark:text-slate-200">
              POST {originUrl}/api/v1/chat/completions
            </span>
            <button
              type="button"
              onClick={() =>
                copyText(`${originUrl}/api/v1/chat/completions`, "endpoint")
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs shrink-0 cursor-pointer"
            >
              {copiedTab === "endpoint" ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-500" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy URL</span>
                </>
              )}
            </button>
          </div>

          <div className="rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-900 text-slate-100">
            <div className="flex items-center justify-between px-4 py-2 bg-slate-950 border-b border-slate-800 text-xs text-slate-400 font-mono">
              <span>
                {codeTab === "python"
                  ? "telegram_bot.py (pyTelegramBotAPI)"
                  : codeTab === "nodejs"
                  ? "telegram_bot.js (Telegraf)"
                  : "cURL Request"}
              </span>
              <button
                type="button"
                onClick={() =>
                  copyText(
                    codeTab === "python"
                      ? pythonScript
                      : codeTab === "nodejs"
                      ? nodeScript
                      : curlSnippet,
                    "code"
                  )
                }
                className="inline-flex items-center gap-1 text-slate-300 hover:text-white cursor-pointer"
              >
                {copiedTab === "code" ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="text-emerald-400">Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy Code</span>
                  </>
                )}
              </button>
            </div>
            <pre className="p-4 overflow-x-auto text-xs font-mono leading-relaxed">
              <code>
                {codeTab === "python"
                  ? pythonScript
                  : codeTab === "nodejs"
                  ? nodeScript
                  : curlSnippet}
              </code>
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
};
