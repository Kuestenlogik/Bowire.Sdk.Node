// End-to-end checks of the example plugin against the real Bowire host.
//
//   tsx e2e/host.ts --plugin-dir <dir> --work-dir <dir> [--bowire <exe>]
//   tsx e2e/host.ts --transport http --sidecar <compiled main.js> --plugin-dir <dir> --work-dir <dir>
//
// stdio (the default): the plugin must already be installed into
// --plugin-dir (the CI job does that with `bowire plugin install`), and the
// host spawns it.
//
// http (#17): the sidecar runs on its own. This starts the compiled example
// in HTTP mode on a port the OS picks, installs a sidecar zip whose manifest
// says `"transport": "http"` and that `url`, asks the CLI to discover, runs
// the same checks as over stdio, and at the end stops the sidecar while the
// host is still connected to it.
//
// --work-dir is a scratch directory: the port file and the logs land there,
// and it serves as the workspace's storage root, so the settings this writes
// stay out of the operator's ~/.bowire.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { startHttpSidecar, type HttpSidecar } from "./sidecar.js";
import { getJson, readJsonLines, sendJson, startWorkbench, type Workbench } from "./workbench.js";
import { writeZip } from "./zip.js";

const PROTOCOL = "echo";
const SERVICE = "EchoService";
const SERVER_URL = `${PROTOCOL}@http://localhost:1`;

interface ProtocolEntry {
  id: string;
  settings?: { key: string; type?: string; options?: { value: string }[] }[];
}

interface InvokeReply {
  status: string;
  response: string;
}

// One frame of a stream or channel (bowire.invoke.v1.StreamFrame); proto
// JSON leaves out fields at their default, index 0 among them, and writes
// int64 as a string.
interface StreamFrame {
  index?: number | string;
  data?: string;
}

// The google.rpc.Status a failed call ends with.
interface RpcStatus {
  code: number;
  message?: string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

function isStatus(line: unknown): line is RpcStatus {
  return typeof line === "object" && line !== null && typeof (line as RpcStatus).code === "number";
}

class Session {
  private readonly query: string;

  constructor(
    private readonly workbench: Workbench,
    storageRoot: string,
  ) {
    this.query = new URLSearchParams({ workspaceId: "e2e", storageRoot }).toString();
  }

  url(path: string): string {
    return `${this.workbench.url}${path}?${this.query}`;
  }

  call(method: string, messages: string[] = []) {
    return { serverUrl: SERVER_URL, protocol: PROTOCOL, service: SERVICE, method, messages };
  }

  async echo(message: string): Promise<string> {
    const reply = await sendJson<InvokeReply>(
      "POST",
      this.url("/api/v1/invoke"),
      this.call("Echo", [message]),
    );
    assert(reply.status === "OK", `Echo status OK, got ${reply.status}`);
    return (JSON.parse(reply.response) as { echoed: string }).echoed;
  }

  // A server stream through bowire.invoke.v1's InvokeStream, which runs the
  // host's invokeStream. Over http its frames reach the host as
  // $/stream/data on the sidecar's SSE stream, and $/stream/end is what ends
  // this response: line-delimited JSON, the trace id first, then one frame
  // per line, and a clean end is the body simply ending.
  async watch(): Promise<{ traceId: unknown; frames: unknown[]; indexes: number[]; failure?: RpcStatus }> {
    const res = await fetch(this.url("/api/v1/invoke:stream"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(this.call("Watch", ["{}"])),
    });
    const lines: unknown[] = [];
    await readJsonLines(res, (line) => lines.push(line));
    const [head, ...rest] = lines;
    const frames = rest
      .filter((l): l is { frame: StreamFrame } => typeof l === "object" && l !== null && "frame" in l)
      .map((l) => l.frame);
    return {
      traceId: (head as { traceId?: unknown } | undefined)?.traceId,
      frames: frames.map((f) => JSON.parse(f.data ?? "") as unknown),
      indexes: frames.map((f) => Number(f.index ?? 0)),
      failure: rest.find(isStatus),
    };
  }

  setSetting(key: string, value: string | null): Promise<unknown> {
    return sendJson("PUT", this.url(`/api/plugins/settings/${PROTOCOL}/${key}`), { value });
  }

  openChat(): Promise<Chat> {
    const ws = new WebSocket(this.url("/api/v1/channel").replace(/^http/, "ws"));
    return Chat.open(ws, this.call("Chat"));
  }
}

// One duplex channel as the workbench drives it: bowire.invoke.v1's Channel
// over its WebSocket form. Client messages are `open`, `send` and `close`;
// the server answers `opened`, a `sent` ack per send, a `frame` per message
// from the plugin, and `done` once the plugin channel ended — then closes the
// socket with 1000. A failure is a google.rpc.Status text frame and a close
// code of 4000 + its gRPC code.
class Chat {
  readonly frames: StreamFrame[] = [];
  readonly failures: RpcStatus[] = [];
  done = 0;
  private readonly acks: { resolve: (sequence: number) => void; reject: (e: Error) => void }[] = [];
  private readonly closed: Promise<{ code: number; reason: string }>;

  private constructor(private readonly ws: WebSocket) {
    this.closed = new Promise((resolve) => {
      ws.addEventListener("close", (e) => {
        for (const ack of this.acks.splice(0)) {
          ack.reject(new Error(`the channel closed (${e.code}) before the send was acknowledged`));
        }
        resolve({ code: e.code, reason: e.reason });
      });
    });
  }

  // Resolves on `opened`; rejects when the socket fails or closes first.
  static open(ws: WebSocket, call: Record<string, unknown>): Promise<Chat> {
    const chat = new Chat(ws);
    return new Promise((resolve, reject) => {
      const early = (e: Event | CloseEvent) =>
        reject(
          new Error(
            `the channel did not open: ${"code" in e ? `closed ${e.code}` : e.type} ${JSON.stringify(chat.failures)}`,
          ),
        );
      ws.addEventListener("error", early, { once: true });
      ws.addEventListener("close", early, { once: true });
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ open: { call, methodType: "Duplex" } }));
      });
      ws.addEventListener("message", (e: MessageEvent) => {
        const message = JSON.parse(String(e.data)) as Record<string, unknown>;
        if ("opened" in message) {
          ws.removeEventListener("error", early);
          ws.removeEventListener("close", early);
          resolve(chat);
        } else {
          chat.receive(message);
        }
      });
    });
  }

  private receive(message: Record<string, unknown>): void {
    if ("frame" in message) this.frames.push(message.frame as StreamFrame);
    else if ("sent" in message) {
      const sequence = Number((message.sent as { sequence?: number | string }).sequence ?? 0);
      this.acks.shift()?.resolve(sequence);
    } else if ("done" in message) this.done++;
    else if (isStatus(message)) this.failures.push(message);
  }

  // Resolves with the `sent` sequence (1-based) the host acknowledged it
  // with: the sidecar accepted the frame.
  send(message: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.acks.push({ resolve, reject });
      this.ws.send(JSON.stringify({ send: message }));
    });
  }

  // Sends without waiting for the ack: for a message the plugin answers by
  // closing, the host may end the call before it acknowledges it.
  post(message: string): void {
    this.ws.send(JSON.stringify({ send: message }));
  }

  // Half-closes: no more sends; the plugin's responses run out, then `done`.
  close(): void {
    this.ws.send(JSON.stringify({ close: true }));
  }

  get isClosed(): boolean {
    return this.ws.readyState === WebSocket.CLOSED;
  }

  // Resolves when the host closes the socket — the signal that the channel
  // is closed on both sides.
  async ended(): Promise<{ echoed: string[]; indexes: number[]; done: number; code: number }> {
    const { code } = await this.closed;
    return {
      echoed: this.frames.map((f) => (JSON.parse(f.data ?? "") as { echoed: string }).echoed),
      indexes: this.frames.map((f) => Number(f.index ?? 0)),
      done: this.done,
      code,
    };
  }
}

// #693, both halves: the declaration reaches the Settings dialog (with the
// options a select needs), and a value set there reaches the plugin.
async function checkSettings(s: Session): Promise<void> {
  const protocols = await getJson<ProtocolEntry[]>(s.url("/api/protocols"));
  const echo = protocols.find((p) => p.id === PROTOCOL);
  assert(echo, "the echo protocol is listed");
  const transform = echo.settings?.find((x) => x.key === "transform");
  assert(transform?.type === "select", "transform is declared as a select");
  assert(
    transform.options?.map((o) => o.value).join(",") === "none,upper,lower",
    "transform carries its options",
  );
  console.log("settings: declared, with options");

  assert((await s.echo("Hi")) === "Hi", "nothing set: the declared default applies");
  await s.setSetting("transform", "upper");
  assert((await s.echo("Hi")) === "HI", "a set value reaches invoke");
  await s.setSetting("transform", null);
  assert((await s.echo("Hi")) === "Hi", "a cleared value falls back to the default");
  console.log("settings: values reach the plugin per call");
}

// A server-streaming method: Watch streams as many ticks as its `ticks`
// setting says, so this also proves invokeStream receives the values.
async function checkStream(s: Session): Promise<void> {
  const ticks = (r: { frames: unknown[] }) =>
    r.frames.map((f) => (f as { tick: number }).tick).join(",");
  const byDefault = await s.watch();
  assert(typeof byDefault.traceId === "string", "the stream starts with its trace id");
  assert(ticks(byDefault) === "0,1,2", `three ticks by default: ${ticks(byDefault)}`);
  assert(byDefault.indexes.join(",") === "0,1,2", `frames numbered in order: ${byDefault.indexes.join(",")}`);
  assert(!byDefault.failure, `the stream ended cleanly: ${JSON.stringify(byDefault.failure)}`);

  await s.setSetting("ticks", "2");
  try {
    const set = await s.watch();
    assert(ticks(set) === "0,1", `the set value reaches invokeStream: ${ticks(set)}`);
  } finally {
    await s.setSetting("ticks", null);
  }
  console.log("stream: frames in order, ended, settings applied");
}

// Kuestenlogik/Bowire#1003: the hand-entry form the example declares is
// served by the host's ManualEntry service. A host before Bowire 2.11 has no
// such service (404); CI installs the latest released tool, so that is a
// note, not a failure, until 2.11 is out.
async function checkManualEntry(workbench: Workbench): Promise<void> {
  // Not workspace-scoped: the forms describe the loaded plugins.
  const res = await fetch(`${workbench.url}/api/v1/manual-entry-forms?pageSize=200`);
  if (res.status === 404) {
    console.log("manual entry: skipped, this host predates Bowire 2.11");
    return;
  }
  assert(res.ok, `manual-entry forms answer (${res.status})`);
  const body = (await res.json()) as {
    forms: { protocol: string; callKinds: { id: string; methodType: string }[] }[];
  };
  const echo = body.forms.find((f) => f.protocol === PROTOCOL);
  assert(echo, "the echo plugin's form is served");
  assert(
    echo.callKinds.map((k) => `${k.id}:${k.methodType}`).join(",") ===
      "echo:Unary,watch:ServerStreaming,chat:Duplex",
    `the form carries its call kinds: ${echo.callKinds.map((k) => k.id).join(",")}`,
  );
  console.log("manual entry: the declared form is served");
}

// #4: a duplex method end to end, closed once from each side. The setting is
// set first, so this also proves openChannel receives the values.
async function checkChannels(s: Session): Promise<void> {
  await s.setSetting("transform", "upper");
  try {
    const byHost = await s.openChat();
    const sequences: number[] = [];
    for (const text of ["hello", "again"]) sequences.push(await byHost.send(text));
    assert(sequences.join(",") === "1,2", `each send acknowledged in turn: ${sequences.join(",")}`);
    byHost.close();
    const hostSide = await byHost.ended();
    assert(
      hostSide.echoed.join(",") === "HELLO,AGAIN",
      `frames came back in order, transformed: ${hostSide.echoed.join(",")}`,
    );
    assert(hostSide.indexes.join(",") === "0,1", `frames numbered in order: ${hostSide.indexes.join(",")}`);
    assert(hostSide.done === 1, "closed from the host: done once");
    assert(hostSide.code === 1000, `closed from the host: a clean close (${hostSide.code})`);
    assert(byHost.failures.length === 0, `no failure: ${JSON.stringify(byHost.failures)}`);
    console.log("channels: open, send both ways, close from the host");

    const byPlugin = await s.openChat();
    assert((await byPlugin.send("ping")) === 1, "ping acknowledged");
    byPlugin.post(JSON.stringify({ close: true }));
    const pluginSide = await byPlugin.ended();
    assert(pluginSide.echoed.join(",") === "PING", "the frame before the close came back");
    assert(pluginSide.done === 1, "closed from the plugin: done once");
    assert(pluginSide.code === 1000, `closed from the plugin: a clean close (${pluginSide.code})`);
    // The channel lives exactly as long as the socket: once the plugin
    // closed it, the host ended the call and there is nothing left to send on.
    assert(byPlugin.failures.length === 0, `no failure: ${JSON.stringify(byPlugin.failures)}`);
    assert(byPlugin.isClosed, "after the plugin closed, the call is over");
    console.log("channels: closed from the plugin, the call ended with it");
  } finally {
    await s.setSetting("transform", null);
  }
}

function bowireCli(bowire: string, args: string[]): string {
  const run = spawnSync(bowire, args, { encoding: "utf8" });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  console.log(output);
  if (run.error) throw run.error;
  assert(run.status === 0, `bowire ${args.join(" ")} exited ${run.status}`);
  return output;
}

// Starts the example as an http sidecar and installs it the way an operator
// does: a zip with nothing but the manifest, which points at the sidecar.
async function installHttpSidecar(
  bowire: string,
  entry: string,
  pluginDir: string,
  workDir: string,
): Promise<HttpSidecar> {
  const sidecar = await startHttpSidecar(resolve(entry), workDir);
  console.log(`http sidecar at ${sidecar.url}`);
  const stdio = JSON.parse(
    readFileSync(new URL("../examples/echo/sidecar.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;
  const { executable: _e, args: _a, envPrefix: _p, ...rest } = stdio;
  const manifest = {
    ...rest,
    packageId: `${String(stdio.packageId)}.Http`,
    transport: "http",
    url: sidecar.url,
  };
  const zip = join(workDir, "echo-node-http.zip");
  writeZip(zip, { "sidecar.json": JSON.stringify(manifest, null, 2) });
  bowireCli(bowire, ["--plugin-dir", pluginDir, "plugin", "install", "--file", zip]);
  bowireCli(bowire, ["--plugin-dir", pluginDir, "plugin", "list", "--verbose"]);
  const discovered = bowireCli(bowire, [
    "--plugin-dir",
    pluginDir,
    "discover",
    "--url",
    SERVER_URL,
  ]);
  assert(discovered.includes(SERVICE), "the CLI discovers the service over http");
  return sidecar;
}

// The host does not own an http sidecar, so it has to stop when told to,
// while the host still holds its SSE stream open. On Windows a kill is not a
// signal the process can handle, so there the exit is only awaited.
async function stopHttpSidecar(sidecar: HttpSidecar): Promise<void> {
  const exit = await sidecar.stop();
  if (process.platform !== "win32") {
    assert(exit.code === 0, `the sidecar stopped cleanly (${JSON.stringify(exit)})`);
  }
  console.log("http sidecar: stopped with the host still connected");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      bowire: { type: "string", default: "bowire" },
      transport: { type: "string", default: "stdio" },
      sidecar: { type: "string" },
      "plugin-dir": { type: "string" },
      "work-dir": { type: "string" },
    },
  });
  const pluginDir = values["plugin-dir"];
  const workDir = values["work-dir"];
  const transport = values.transport;
  if (!pluginDir || !workDir) throw new Error("--plugin-dir and --work-dir are required");
  if (transport !== "stdio" && transport !== "http") {
    throw new Error(`--transport is stdio or http, not ${transport}`);
  }
  if (transport === "http" && !values.sidecar) {
    throw new Error("--transport http needs --sidecar <compiled examples/echo/main.js>");
  }

  const storageRoot = join(workDir, "workspace");
  mkdirSync(storageRoot, { recursive: true });

  const sidecar =
    transport === "http"
      ? await installHttpSidecar(values.bowire, values.sidecar as string, pluginDir, workDir)
      : undefined;
  try {
    const workbench = await startWorkbench(values.bowire, pluginDir, workDir);
    try {
      const session = new Session(workbench, storageRoot);
      await checkSettings(session);
      await checkStream(session);
      await checkChannels(session);
      await checkManualEntry(workbench);
      if (sidecar) await stopHttpSidecar(sidecar);
    } catch (e) {
      console.error(`host log: ${workbench.logFile}`);
      throw e;
    } finally {
      await workbench.stop();
    }
  } catch (e) {
    if (sidecar) console.error(`sidecar log: ${sidecar.logFile}`);
    throw e;
  } finally {
    if (sidecar) await sidecar.stop();
  }
  console.log(`e2e: all ${transport} checks passed`);
}

await main();
