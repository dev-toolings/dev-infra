import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-light";
import bash from "react-syntax-highlighter/dist/esm/languages/prism/bash";
import docker from "react-syntax-highlighter/dist/esm/languages/prism/docker";
import ignore from "react-syntax-highlighter/dist/esm/languages/prism/ignore";
import json from "react-syntax-highlighter/dist/esm/languages/prism/json";
import markdown from "react-syntax-highlighter/dist/esm/languages/prism/markdown";
import php from "react-syntax-highlighter/dist/esm/languages/prism/php";
import properties from "react-syntax-highlighter/dist/esm/languages/prism/properties";
import python from "react-syntax-highlighter/dist/esm/languages/prism/python";
import toml from "react-syntax-highlighter/dist/esm/languages/prism/toml";
import typescript from "react-syntax-highlighter/dist/esm/languages/prism/typescript";
import yaml from "react-syntax-highlighter/dist/esm/languages/prism/yaml";

import { cn } from "../lib/utils";

for (const [name, language] of Object.entries({ bash, docker, ignore, json, markdown, php, properties, python, toml, typescript, yaml })) SyntaxHighlighter.registerLanguage(name, language);

const EXTENSIONS: Record<string, string> = { json: "json", md: "markdown", php: "php", py: "python", toml: "toml", ts: "typescript", tsx: "typescript", yaml: "yaml", yml: "yaml" };

/** Files that a name identifies better than an extension. */
const NAMES: Record<string, string> = { ".dockerignore": "ignore", ".gitignore": "ignore", Dockerfile: "docker", artisan: "php" };

export function languageOf(file: string): string {
  const name = file.split("/").pop()!;
  if (name.startsWith(".env")) return "properties";
  return NAMES[name] ?? EXTENSIONS[name.split(".").pop()!] ?? "bash";
}

/** Colors come from `code-block` in styles.css, so they follow the theme. */
export function CodeBlock({ language, className = "scrollbar-soft h-full min-h-80 overflow-auto p-4 md:px-5", children }: { language: string; className?: string; children: string }) {
  return (
    <SyntaxHighlighter language={language} useInlineStyles={false} wrapLongLines className={cn("code-block font-mono text-xs leading-relaxed", className)}>
      {children}
    </SyntaxHighlighter>
  );
}

/** A textarea with transparent text over the highlighted code: both share one grid cell, font and wrapping, so the caret sits on the colored text. */
export function CodeEditor({ language, label, value, readOnly, onChange }: { language: string; label: string; value: string; readOnly?: boolean; onChange: (value: string) => void }) {
  return (
    <div className="grid min-h-80 *:col-start-1 *:row-start-1">
      <div aria-hidden="true" className="pointer-events-none min-w-0">
        {/* The trailing newline keeps a last empty line as tall as the one the textarea shows. */}
        <CodeBlock language={language} className="p-4 md:px-5">{`${value}\n`}</CodeBlock>
      </div>
      <textarea
        aria-label={label}
        spellCheck={false}
        readOnly={readOnly}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="min-w-0 resize-none overflow-hidden bg-transparent p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-transparent caret-foreground outline-none [overflow-wrap:anywhere] selection:bg-primary/25 md:px-5"
      />
    </div>
  );
}
