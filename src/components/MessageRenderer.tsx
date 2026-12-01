import React, { useState } from "react";
import {
  Check,
  Copy,
  Play,
  Download,
  ChevronDown,
  ChevronRight,
} from "lucide-react";

interface MessageRendererProps {
  content: string;
  onRunHtml: (htmlCode: string) => void;
}

interface ParsedBlock {
  type: "text" | "code" | "math";
  language?: string;
  content: string;
}

const LATEX_SYMBOLS: Record<string, string> = {
  "\\alpha": "α",
  "\\beta": "β",
  "\\gamma": "γ",
  "\\delta": "δ",
  "\\Delta": "Δ",
  "\\epsilon": "ε",
  "\\theta": "θ",
  "\\lambda": "λ",
  "\\mu": "μ",
  "\\pi": "π",
  "\\sigma": "σ",
  "\\Sigma": "Σ",
  "\\phi": "φ",
  "\\omega": "ω",
  "\\Omega": "Ω",
  "\\infty": "∞",
  "\\pm": "±",
  "\\mp": "∓",
  "\\times": "×",
  "\\cdot": "·",
  "\\div": "÷",
  "\\neq": "≠",
  "\\approx": "≈",
  "\\equiv": "≡",
  "\\leq": "≤",
  "\\le": "≤",
  "\\geq": "≥",
  "\\ge": "≥",
  "\\rightarrow": "→",
  "\\to": "→",
  "\\leftarrow": "←",
  "\\Rightarrow": "⇒",
  "\\Leftrightarrow": "⇔",
  "\\sum": "∑",
  "\\prod": "∏",
  "\\int": "∫",
  "\\partial": "∂",
  "\\nabla": "∇",
  "\\forall": "∀",
  "\\exists": "∃",
  "\\in": "∈",
  "\\notin": "∉",
  "\\subset": "⊂",
  "\\subseteq": "⊆",
  "\\cup": "∪",
  "\\cap": "∩",
  "\\sqrt": "√",
  "\\degree": "°",
  "\\circ": "°",
};

function formatLatexToUnicode(rawTex: string): string {
  let s = rawTex.trim();
  // Replace \frac{a}{b} -> (a)/(b) or a/b for clean inline readability
  for (let i = 0; i < 4; i++) {
    s = s.replace(
      /\\frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g,
      (_m, num, den) => `(${num}) / (${den})`
    );
  }
  s = s.replace(/\\sqrt\s*\{([^{}]+)\}/g, "√($1)");
  s = s.replace(/\\text\s*\{([^{}]+)\}/g, "$1");
  s = s.replace(/\\mathrm\s*\{([^{}]+)\}/g, "$1");
  s = s.replace(/\\mathbf\s*\{([^{}]+)\}/g, "$1");
  s = s.replace(/\\left|\\right/g, "");

  for (const [cmd, sym] of Object.entries(LATEX_SYMBOLS)) {
    s = s.split(cmd).join(sym);
  }

  // Replace simple superscripts ^{...} or ^2 and subscripts _{...}
  const supMap: Record<string, string> = {
    "0": "⁰",
    "1": "¹",
    "2": "²",
    "3": "³",
    "4": "⁴",
    "5": "⁵",
    "6": "⁶",
    "7": "⁷",
    "8": "⁸",
    "9": "⁹",
    "+": "⁺",
    "-": "⁻",
    n: "ⁿ",
    i: "ⁱ",
  };
  const subMap: Record<string, string> = {
    "0": "₀",
    "1": "₁",
    "2": "₂",
    "3": "₃",
    "4": "₄",
    "5": "₅",
    "6": "₆",
    "7": "₇",
    "8": "₈",
    "9": "₉",
    i: "ᵢ",
    n: "ₙ",
  };

  s = s.replace(/\^\{([^{}]+)\}|\^([0-9ni+-])/g, (_m, br, ch) => {
    const val: string = br || ch || "";
    const mapped = [...val].map((c) => supMap[c]).join("");
    return mapped.length === val.length ? mapped : `^(${val})`;
  });
  s = s.replace(/_\{([^{}]+)\}|_([0-9in])/g, (_m, br, ch) => {
    const val: string = br || ch || "";
    const mapped = [...val].map((c) => subMap[c]).join("");
    return mapped.length === val.length ? mapped : `_${val}`;
  });

  return s.replace(/\{|\}/g, "").replace(/\s+/g, " ").trim();
}

function splitThinkingBlock(raw: string): {
  thinkingText: string | null;
  mainContent: string;
  isThinkingOpen: boolean;
} {
  if (!raw.includes("<think>")) {
    return { thinkingText: null, mainContent: raw, isThinkingOpen: false };
  }
  const startIdx = raw.indexOf("<think>");
  const endIdx = raw.indexOf("</think>");
  if (endIdx !== -1 && endIdx > startIdx) {
    const thinking = raw.slice(startIdx + 7, endIdx).trim();
    const rest = (raw.slice(0, startIdx) + raw.slice(endIdx + 8)).trim();
    return { thinkingText: thinking, mainContent: rest, isThinkingOpen: false };
  } else {
    const thinking = raw.slice(startIdx + 7).trim();
    const before = raw.slice(0, startIdx).trim();
    return { thinkingText: thinking, mainContent: before, isThinkingOpen: true };
  }
}

function splitTextAndDisplayMath(segment: string): ParsedBlock[] {
  const out: ParsedBlock[] = [];
  const mathRegex = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = mathRegex.exec(segment)) !== null) {
    if (m.index > last) {
      out.push({ type: "text", content: segment.slice(last, m.index) });
    }
    out.push({ type: "math", content: (m[1] || m[2] || "").trim() });
    last = mathRegex.lastIndex;
  }
  if (last < segment.length) {
    out.push({ type: "text", content: segment.slice(last) });
  }
  return out;
}

function parseContentBlocks(raw: string): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  const codeBlockRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = codeBlockRegex.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      blocks.push(...splitTextAndDisplayMath(raw.slice(lastIndex, match.index)));
    }
    blocks.push({
      type: "code",
      language: (match[1] || "text").toLowerCase(),
      content: match[2].replace(/\n$/, ""),
    });
    lastIndex = codeBlockRegex.lastIndex;
  }

  if (lastIndex < raw.length) {
    blocks.push(...splitTextAndDisplayMath(raw.slice(lastIndex)));
  }

  return blocks;
}

function renderInlineRich(text: string): React.ReactNode[] {
  // Split inline code, inline math ($...$ or \(...\)), bold (**...**), italic (*...*), and links [label](url)
  const tokenRegex =
    /(`[^`]+`|\\\([^)]+\\\)|\$[^$\n]+\$|\*\*[^*]+\*\*|\*[^*\n]+\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g;
  const parts = text.split(tokenRegex);

  return parts.map((part, idx) => {
    if (!part) return null;

    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-slate-800/90 text-indigo-700 dark:text-indigo-300 font-mono text-[0.9em]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }

    if (
      (part.startsWith("$") && part.endsWith("$") && part.length > 2) ||
      (part.startsWith("\\(") && part.endsWith("\\)") && part.length > 4)
    ) {
      const inner = part.startsWith("$")
        ? part.slice(1, -1)
        : part.slice(2, -2);
      return (
        <span
          key={idx}
          className="inline-block px-1.5 py-0.5 mx-0.5 rounded bg-indigo-50/80 dark:bg-indigo-950/50 border border-indigo-200/60 dark:border-indigo-800/60 font-serif italic text-indigo-900 dark:text-indigo-200"
          title={inner}
        >
          {formatLatexToUnicode(inner)}
        </span>
      );
    }

    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong
          key={idx}
          className="font-semibold text-slate-900 dark:text-white"
        >
          {part.slice(2, -2)}
        </strong>
      );
    }

    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return (
        <em key={idx} className="italic">
          {part.slice(1, -1)}
        </em>
      );
    }

    const linkMatch = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (linkMatch) {
      return (
        <a
          key={idx}
          href={linkMatch[2]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-indigo-600 dark:text-indigo-400 underline underline-offset-2 hover:text-indigo-500"
        >
          {linkMatch[1]}
        </a>
      );
    }

    return part;
  });
}

export const MessageRenderer: React.FC<MessageRendererProps> = ({
  content,
  onRunHtml,
}) => {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const { thinkingText, mainContent, isThinkingOpen } =
    splitThinkingBlock(content);
  const [showThinking, setShowThinking] = useState<boolean>(isThinkingOpen);

  const blocks = parseContentBlocks(mainContent);

  const handleCopyCode = (code: string, idx: number) => {
    navigator.clipboard.writeText(code);
    setCopiedIndex(idx);
    setTimeout(() => setCopiedIndex(null), 1800);
  };

  const handleDownloadCode = (code: string, lang: string) => {
    const extMap: Record<string, string> = {
      html: "html",
      htm: "html",
      javascript: "js",
      js: "js",
      typescript: "ts",
      ts: "ts",
      tsx: "tsx",
      python: "py",
      py: "py",
      json: "json",
      css: "css",
      sql: "sql",
      csv: "csv",
      markdown: "md",
      md: "md",
    };
    const ext = extMap[lang] || "txt";
    const blob = new Blob([code], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `snippet_${Date.now()}.${ext}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="space-y-3 leading-relaxed text-slate-800 dark:text-slate-200 break-words"
      style={{ fontSize: "calc(15px * var(--chat-scale, 1))" }}
    >
      {thinkingText !== null && (
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 overflow-hidden">
          <button
            type="button"
            onClick={() => setShowThinking((s) => !s)}
            className="w-full flex items-center justify-between px-3.5 py-2 text-xs font-mono text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors cursor-pointer"
          >
            <span>
              {isThinkingOpen
                ? "Reasoning in progress (NoTrack Model A)..."
                : "Internal Chain-of-Thought Reasoning"}
            </span>
            {showThinking || isThinkingOpen ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" />
            )}
          </button>
          {(showThinking || isThinkingOpen) && (
            <div className="px-3.5 py-2.5 border-t border-slate-200 dark:border-slate-800 text-xs font-mono text-slate-600 dark:text-slate-400 whitespace-pre-wrap leading-relaxed">
              {thinkingText}
            </div>
          )}
        </div>
      )}

      {blocks.map((block, bIdx) => {
        if (block.type === "math") {
          return (
            <div
              key={bIdx}
              className="my-2 px-4 py-3 rounded-lg bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-200/70 dark:border-indigo-800/60 overflow-x-auto text-center font-serif italic text-base text-indigo-950 dark:text-indigo-100"
              title={block.content}
            >
              {formatLatexToUnicode(block.content)}
            </div>
          );
        }

        if (block.type === "code") {
          const lang = block.language || "code";
          const isPreviewable =
            lang === "html" ||
            lang === "htm" ||
            lang === "svg" ||
            block.content.includes("<!DOCTYPE html") ||
            block.content.includes("<html");

          return (
            <div
              key={bIdx}
              className="my-3 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-900 text-slate-100"
            >
              <div className="flex items-center justify-between px-3.5 py-2 bg-slate-950 border-b border-slate-800 text-xs text-slate-400">
                <div className="flex items-center gap-2 font-mono">
                  <span className="text-slate-300 font-medium">{lang}</span>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">
                    {block.content.split("\n").length} lines
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {isPreviewable && (
                    <button
                      type="button"
                      onClick={() => onRunHtml(block.content)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>Live Preview</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDownloadCode(block.content, lang)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    title="Download snippet"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Save</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleCopyCode(block.content, bIdx)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800 text-slate-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {copiedIndex === bIdx ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                        <span className="text-emerald-400">Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
              <pre className="p-4 overflow-x-auto text-[13px] leading-relaxed font-mono text-slate-100">
                <code>{block.content}</code>
              </pre>
            </div>
          );
        }

        const lines = block.content.split("\n");
        return (
          <div key={bIdx} className="space-y-2">
            {lines.map((line, lIdx) => {
              const trimmed = line.trim();
              if (!trimmed) {
                return <div key={lIdx} className="h-1" />;
              }
              if (trimmed === "---" || trimmed === "***") {
                return (
                  <hr
                    key={lIdx}
                    className="border-slate-200 dark:border-slate-800 my-2"
                  />
                );
              }
              if (trimmed.startsWith("> ")) {
                return (
                  <blockquote
                    key={lIdx}
                    className="pl-3.5 py-1 border-l-2 border-indigo-500/70 text-slate-600 dark:text-slate-400 italic"
                  >
                    {renderInlineRich(trimmed.slice(2))}
                  </blockquote>
                );
              }
              if (trimmed.startsWith("### ")) {
                return (
                  <h4
                    key={lIdx}
                    className="text-base font-semibold text-slate-900 dark:text-white pt-2"
                  >
                    {renderInlineRich(trimmed.slice(4))}
                  </h4>
                );
              }
              if (trimmed.startsWith("## ")) {
                return (
                  <h3
                    key={lIdx}
                    className="text-lg font-semibold text-slate-900 dark:text-white pt-3"
                  >
                    {renderInlineRich(trimmed.slice(3))}
                  </h3>
                );
              }
              if (trimmed.startsWith("# ")) {
                return (
                  <h2
                    key={lIdx}
                    className="text-xl font-bold text-slate-900 dark:text-white pt-3"
                  >
                    {renderInlineRich(trimmed.slice(2))}
                  </h2>
                );
              }
              if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
                return (
                  <div key={lIdx} className="flex items-start gap-2.5 pl-1">
                    <span className="text-slate-400 dark:text-slate-500 select-none mt-0.5">
                      •
                    </span>
                    <div className="flex-1">
                      {renderInlineRich(trimmed.slice(2))}
                    </div>
                  </div>
                );
              }
              const numberedMatch = trimmed.match(/^(\d+)\.\s+(.*)/);
              if (numberedMatch) {
                return (
                  <div key={lIdx} className="flex items-start gap-2.5 pl-1">
                    <span className="text-slate-500 dark:text-slate-400 font-mono text-xs tabular-nums mt-1 select-none">
                      {numberedMatch[1]}.
                    </span>
                    <div className="flex-1">
                      {renderInlineRich(numberedMatch[2])}
                    </div>
                  </div>
                );
              }

              return (
                <p key={lIdx} className="leading-relaxed">
                  {renderInlineRich(line)}
                </p>
              );
            })}
          </div>
        );
      })}
    </div>
  );
};
