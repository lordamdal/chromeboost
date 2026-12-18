/**
 * Two MCP sessions share one Chrome window and must not touch each other's
 * tabs, or the tab the user had in front.
 *
 * Run with the patched extension loaded:
 *   node tests/multi-session/run.mjs
 *
 * Does not launch Chrome. Each server binds the next free port from 7970.
 * Prints PASS or FAIL per assertion and exits non-zero if any failed.
 */

import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const serverPath = path.join(repoRoot, "packages/plugin/server/chromeboost.mjs");

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const line = `${ok ? "PASS" : "FAIL"} ${name}`;
  console.log(detail ? `${line}\n  ${detail}` : line);
}

function textOf(message) {
  const content = message?.result?.content;
  if (!Array.isArray(content)) {
    return JSON.stringify(message?.error ?? message?.result ?? message);
  }
  return content
    .map((part) => {
      if (typeof part?.text === "string") return part.text;
      if (part?.type === "image") return `[image ${part.mimeType ?? ""} ${String(part.data ?? "").length} chars]`;
      return JSON.stringify(part);
    })
    .join("\n");
}

function startServer(name) {
  const child = spawn("node", [serverPath], {
    cwd: "/tmp",
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiters = new Map();
  let nextId = 0;
  const stderr = [];
  child.stderr.on("data", (chunk) => {
    const text = String(chunk);
    stderr.push(text);
    process.stderr.write(`[${name}] ${text}`);
  });
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && waiters.has(msg.id)) {
          waiters.get(msg.id)(msg);
          waiters.delete(msg.id);
        }
      } catch {
        /* banner lines are not JSON */
      }
    }
  });
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`${name} ${method} timed out`));
      }, 120_000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    name,
    child,
    stderr,
    rpc,
    async call(tool, args) {
      const msg = await rpc("tools/call", { name: tool, arguments: args });
      return { msg, text: textOf(msg) };
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Test pages are served over local HTTP: Chrome refuses to let an extension
// navigate a top-level tab to a data: URL, so data: pages stay about:blank.
let pageBase = "";
function startPageServer() {
  const server = http.createServer((req, res) => {
    const label = (req.url || "/").replace(/[^A-Z]/g, "").slice(0, 1) || "X";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>CB-${label}</title></head><body><h1>${label}</h1><input id="box" value=""></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, () => {
    pageBase = `http://localhost:${server.address().port}`;
    resolve(server);
  }));
}

function pageUrl(label) {
  return `${pageBase}/${label}`;
}

function activeUserTab(listing) {
  const lines = listing.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => line.includes("[active]") && !line.includes("[session]")) ?? null;
}

function urlFromTabLine(line) {
  if (!line) return "";
  const idx = line.lastIndexOf(" — ");
  return idx >= 0 ? line.slice(idx + 3).trim() : "";
}

async function waitUntilConnected(session) {
  const deadline = Date.now() + 60_000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const listed = await session.call("list_tabs", {});
      last = listed.text;
      if (!last.includes("not connected")) return listed;
    } catch (err) {
      last = String(err);
    }
    await sleep(2000);
  }
  throw new Error(`${session.name} still not connected after 60s: ${last.slice(0, 300)}`);
}

let turn = 0;

async function waitTurn(expected) {
  const start = Date.now();
  while (turn !== expected) {
    if (Date.now() - start > 90_000) {
      throw new Error(`interleave stalled waiting for turn ${expected}, at ${turn}`);
    }
    await sleep(25);
  }
}

async function main() {
  const pageServer = await startPageServer();
  pageServer.unref();
  const a = startServer("A");
  const b = startServer("B");
  const sessions = [a, b];
  try {
    for (const session of sessions) {
      await session.rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "multi-session", version: "0" },
      });
      session.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    }

    let listingA = "";
    let listingB = "";
    try {
      const connected = await Promise.all(sessions.map((session) => waitUntilConnected(session)));
      listingA = connected[0].text;
      listingB = connected[1].text;
      record("both sessions connected", true);
    } catch (err) {
      record("both sessions connected", false, String(err));
      return;
    }

    const userLine = activeUserTab(listingA) || activeUserTab(listingB);
    const userUrl = urlFromTabLine(userLine);
    record(
      "user tab was active before the run",
      !!userLine && !userLine.includes("[session]"),
      userLine ?? `no non-session active tab\nA:\n${listingA}\nB:\n${listingB}`,
    );

    const urlA = pageUrl("A");
    const urlB = pageUrl("B");
    const [openA, openB] = await Promise.all([
      a.call("open_page", { url: urlA }),
      b.call("open_page", { url: urlB }),
    ]);
    record("A opened its own page", openA.text.includes(urlA) && !openA.text.includes("refused") && !openA.text.toLowerCase().includes("error"), openA.text.slice(0, 300));
    record("B opened its own page", openB.text.includes(urlB) && !openB.text.includes("refused") && !openB.text.toLowerCase().includes("error"), openB.text.slice(0, 300));

    async function typeOwnPage(session, label, slot) {
      const notes = [];
      for (let i = 0; i < 20; i++) {
        await waitTurn(i * 2 + slot);
        const typed = await session.call("type_text", { text: label, into_selector: "#box" });
        notes.push(typed.text);
        turn++;
      }
      return notes;
    }

    let notesA = [];
    let notesB = [];
    try {
      [notesA, notesB] = await Promise.all([typeOwnPage(a, "A", 0), typeOwnPage(b, "B", 1)]);
      record("A and B typed 20 times interleaved", true);
    } catch (err) {
      record("A and B typed 20 times interleaved", false, String(err));
    }

    // Judge only the tool's own result line: the response can append hints
    // (e.g. "flow_capturable ... trial-and-error") that are not failures.
    const badType = (notes, label) => notes.find((note) => /\b(error|failed|refused|not found)\b/i.test(note.split("\n")[0]));
    record("A keystrokes reported success", !badType(notesA, "A"), badType(notesA, "A") ?? `${notesA.length} calls`);
    record("B keystrokes reported success", !badType(notesB, "B"), badType(notesB, "B") ?? `${notesB.length} calls`);

    const readCode = `(() => { const el = document.getElementById("box"); return JSON.stringify({ title: document.title, value: el ? el.value : null }); })()`;
    const [readA, readB, shotA, shotB] = await Promise.all([
      a.call("execute_script", { code: readCode }),
      b.call("execute_script", { code: readCode }),
      a.call("take_screenshot", { inline: "never", grid: false }),
      b.call("take_screenshot", { inline: "never", grid: false }),
    ]);

    function parsed(read) {
      const match = read.text.match(/\{[\s\S]*\}/);
      if (!match) return null;
      try { return JSON.parse(match[0]); } catch { return null; }
    }
    const stateA = parsed(readA);
    const stateB = parsed(readB);
    const expectedA = "A".repeat(20);
    const expectedB = "B".repeat(20);
    record(
      "A typed only on page A",
      !!stateA && stateA.title === "CB-A" && stateA.value === expectedA && !String(stateA.value).includes("B"),
      readA.text.slice(0, 400),
    );
    record(
      "B typed only on page B",
      !!stateB && stateB.title === "CB-B" && stateB.value === expectedB && !String(stateB.value).includes("A"),
      readB.text.slice(0, 400),
    );

    const shotOk = (text) => !/failed|error|refused|timed out/i.test(text) && (/Screenshot|\.png|\[image/i.test(text));
    record("A screenshot of its own tab", shotOk(shotA.text), shotA.text.slice(0, 300));
    record("B screenshot of its own tab", shotOk(shotB.text), shotB.text.slice(0, 300));

    const [afterA, afterB] = await Promise.all([
      a.call("list_tabs", {}),
      b.call("list_tabs", {}),
    ]);
    const stillA = activeUserTab(afterA.text);
    const stillB = activeUserTab(afterB.text);
    const stillUrl = (line) => urlFromTabLine(line);
    record(
      "user tab is still the window's active tab",
      !!userUrl && (stillUrl(stillA) === userUrl || stillUrl(stillB) === userUrl),
      `before ${userUrl}\nA ${stillA}\nB ${stillB}`,
    );
    const currentLine = (listing) =>
      listing.split("\n").map((line) => line.trim()).find((line) => line.includes("[current]")) ?? "";
    const currentA = currentLine(afterA.text);
    const currentB = currentLine(afterB.text);
    record(
      "A list_tabs marks its own page as the session current tab",
      currentA.includes("[session]") && currentA.includes("CB-A") && !currentA.includes("CB-B"),
      currentA || afterA.text.slice(0, 500),
    );
    record(
      "B list_tabs marks its own page as the session current tab",
      currentB.includes("[session]") && currentB.includes("CB-B") && !currentB.includes("CB-A"),
      currentB || afterB.text.slice(0, 500),
    );

    const [closeA, closeB] = await Promise.all([
      a.call("close_tab", {}),
      b.call("close_tab", {}),
    ]);
    record("A closed its current tab", /Closed 1 tab/.test(closeA.text) && closeA.text.includes("CB-A"), closeA.text.slice(0, 300));
    record("B closed its current tab", /Closed 1 tab/.test(closeB.text) && closeB.text.includes("CB-B"), closeB.text.slice(0, 300));
  } finally {
    for (const session of sessions) {
      session.child.kill();
    }
  }

  const failed = results.filter((item) => !item.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  record("harness", false, String(err));
  process.exit(1);
});
