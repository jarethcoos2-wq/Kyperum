"use strict";

const MAX_FINDINGS = 20;
const DYNAMIC_CODE = new Set(["loadstring", "load", "loadfile", "dofile"]);
const EXECUTOR_APIS = new Set([
  "getgenv", "getrenv", "getfenv", "setfenv", "getrawmetatable", "setreadonly",
  "hookfunction", "newcclosure", "checkcaller", "cloneref", "gethui", "identifyexecutor",
  "writefile", "readfile", "appendfile", "delfile",
]);
const HTTP_METHODS = new Set([
  "httpget", "httpgetasync", "httppost", "httppostasync", "getasync", "postasync", "requestasync",
]);
const GLOBAL_HTTP_CALLS = new Set(["request", "http_request"]);
const WEBHOOK_URL = /https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks(?:\/\d+\/[A-Za-z0-9_-]+)?/i;

const MESSAGES = Object.freeze({
  "dynamic-code": "No se permite compilar o ejecutar código dinámico con loadstring/load.",
  "remote-http": "No se permiten descargas ni solicitudes HTTP externas desde scripts de usuario.",
  "executor-api": "No se permiten APIs de entorno, executor o archivos que facilitan ocultar o cargar código.",
  "remote-module": "No se permite require() con un ID de asset remoto.",
  "webhook-secret": "No incluyas URLs de webhooks ni credenciales en el código; revoca cualquier token expuesto.",
});

function longBracketAt(source, start) {
  const opener = /^\[(=*)\[/.exec(source.slice(start));
  if (!opener) return null;
  const closer = `]${opener[1]}]`;
  const contentStart = start + opener[0].length;
  const closeAt = source.indexOf(closer, contentStart);
  return {
    contentStart,
    contentEnd: closeAt < 0 ? source.length : closeAt,
    end: closeAt < 0 ? source.length : closeAt + closer.length,
  };
}

function tokenize(source) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let column = 1;

  function advanceTo(end) {
    while (i < end) {
      if (source[i] === "\n") {
        line++;
        column = 1;
      } else {
        column++;
      }
      i++;
    }
  }

  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      advanceTo(i + 1);
      continue;
    }

    if (ch === "-" && source[i + 1] === "-") {
      const longComment = longBracketAt(source, i + 2);
      if (longComment) {
        advanceTo(longComment.end);
      } else {
        const end = source.indexOf("\n", i);
        advanceTo(end < 0 ? source.length : end);
      }
      continue;
    }

    const tokenLine = line;
    const tokenColumn = column;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let end = i + 1;
      while (end < source.length) {
        if (source[end] === "\\") {
          end = Math.min(source.length, end + 2);
          continue;
        }
        if (source[end] === quote) {
          end++;
          break;
        }
        if (source[end] === "\n") break;
        end++;
      }
      const closed = source[end - 1] === quote;
      tokens.push({ type: "string", value: source.slice(i + 1, closed ? end - 1 : end), line: tokenLine, column: tokenColumn });
      advanceTo(end);
      continue;
    }

    const longString = ch === "[" ? longBracketAt(source, i) : null;
    if (longString) {
      tokens.push({ type: "string", value: source.slice(longString.contentStart, longString.contentEnd), line: tokenLine, column: tokenColumn });
      advanceTo(longString.end);
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[A-Za-z0-9_]/.test(source[end])) end++;
      tokens.push({ type: "identifier", value: source.slice(i, end), line: tokenLine, column: tokenColumn });
      advanceTo(end);
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const number = /^(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/.exec(source.slice(i));
      const value = number ? number[0] : ch;
      tokens.push({ type: "number", value, line: tokenLine, column: tokenColumn });
      advanceTo(i + value.length);
      continue;
    }

    tokens.push({ type: "punctuation", value: ch, line: tokenLine, column: tokenColumn });
    advanceTo(i + 1);
  }
  return tokens;
}

function inspectSourceSecurity(source) {
  if (typeof source !== "string" || source.length === 0) return [];
  const tokens = tokenize(source);
  const findings = [];
  const seen = new Set();

  function add(rule, token) {
    const key = `${rule}:${token.line}:${token.column}`;
    if (seen.has(key) || findings.length >= MAX_FINDINGS) return;
    seen.add(key);
    findings.push({ rule, line: token.line, column: token.column, severity: "error", message: MESSAGES[rule] });
  }

  for (let i = 0; i < tokens.length && findings.length < MAX_FINDINGS; i++) {
    const token = tokens[i];
    if (token.type === "string") {
      if (WEBHOOK_URL.test(token.value)) add("webhook-secret", token);
      continue;
    }
    if (token.type !== "identifier") continue;

    const name = token.value.toLowerCase();
    const previous = tokens[i - 1];
    const next = tokens[i + 1];
    if (DYNAMIC_CODE.has(name)) {
      add("dynamic-code", token);
      continue;
    }
    if (EXECUTOR_APIS.has(name) || name === "_g") {
      add("executor-api", token);
      continue;
    }
    if (HTTP_METHODS.has(name) && (previous?.value === "." || previous?.value === ":") && next?.value === "(") {
      add("remote-http", token);
      continue;
    }
    if (GLOBAL_HTTP_CALLS.has(name) && next?.value === "(") {
      add("remote-http", token);
      continue;
    }
    if (name === "require" && next?.value === "(") {
      const argument = tokens[i + 2];
      if (argument?.type === "number" || (argument?.type === "string" && /^rbxassetid:\/\//i.test(argument.value))) {
        add("remote-module", token);
      }
    }
  }
  return findings;
}

module.exports = { inspectSourceSecurity };
