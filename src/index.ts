import { createServer } from "http";
import { loadConfig } from "./config.js";
import { setLogLevel, logger } from "./logger.js";
import { createMatrixClient } from "./matrix/client.js";
import { registerCallHandlers } from "./matrix/call-signaling.js";
import { CallManager } from "./call-manager.js";
import { BUILT_IN_TOOLS } from "./tools/built-in.js";
import { resolvePersonaId } from "./persona-spec.js";
import { assembleVoicePrompt, prewarmVoiceFillers } from "./voice-pipeline.js";

// Prevent EPIPE and other unhandled errors from crashing the process
process.on("uncaughtException", (err) => {
  if ((err as any).code === "EPIPE") return; // ignore broken pipe
  console.error("Uncaught exception:", err);
});
process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err);
});


const TAG = "main";

async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);

  logger.info(TAG, "Matrix VoIP Agent starting...");
  logger.info(TAG, `User: ${config.matrix.userId}`);
  logger.info(TAG, `Homeserver: ${config.matrix.homeserverUrl}`);
  logger.info(TAG, `Authorized callers: ${config.authorizedUsers.join(", ") || "(any)"}`);
  logger.info(TAG, `Max concurrent calls: ${config.calls.maxConcurrent}`);
  logger.info(TAG, `PipeWire STT sink: ${config.pipewire.sttSink}`);
  logger.info(TAG, `PipeWire TTS source: ${config.pipewire.ttsSource}`);
  logger.info(
    TAG,
    `Voice tools: ${BUILT_IN_TOOLS.map((t) => t.name).join(", ")} (+look, registered per-call when video is active)`
  );
  logger.info(
    TAG,
    `Video: enabled=${config.video.enabled}, fps=${config.video.frameFps}, width=${config.video.frameWidth}, ` +
      `ring=${config.video.ringSize}, autoAttach=${config.video.autoAttach}`
  );
  logger.info(
    TAG,
    `Persona: id="${resolvePersonaId(config) || "(unresolved)"}", spec=${config.persona.specEnabled} ` +
      `(files=${config.persona.specFiles.join("+")}), recall=${config.recall.enabled}, ` +
      `skillBridge=${config.skillBridge.enabled} (bin=${config.skillBridge.bin}, ` +
      `skillTimeout=${config.skillBridge.timeoutSeconds}s, recallTimeout=${config.recall.timeoutSeconds}s)`
  );
  logger.info(
    TAG,
    `Tool keepalive: enabled=${config.toolKeepalive.enabled}, ` +
      `firstAfter=${config.toolKeepalive.initialDelaySeconds}s, ` +
      `every=${config.toolKeepalive.intervalSeconds}s, max=${config.toolKeepalive.maxFillers}`
  );

  // Boot self-check: assemble the voice-call system prompt + tool list through
  // the SAME pure function the per-call constructor uses, so the canary can be
  // confirmed at startup (prompt length, persona-spec on/off, registered tools)
  // WITHOUT waiting for the first live call. This also fail-fast surfaces a
  // broken AGENTS.md/SOUL.md path at boot rather than mid-call. videoActive is
  // false here (no live track at boot), so the look tool is correctly absent —
  // it is still registered per-call when a real video track is present.
  try {
    const probe = assembleVoicePrompt(config, config.calls.callerName || "caller", false);
    logger.info(
      TAG,
      `Boot self-check — system prompt assembled: persona="${probe.personaId || "(default)"}", ` +
        `personaSpec=${probe.personaSpecOn ? "on" : "off"}, bridge=${probe.bridgeRegistered ? "on" : "off"}, ` +
        `${probe.systemPrompt.length} chars, tools=[${probe.tools.map((t) => t.name).join(", ")}] ` +
        `(+look per-call when video active)`
    );
  } catch (err: any) {
    logger.error(TAG, `Boot self-check failed to assemble voice prompt: ${err.message}`);
  }

  // Stream mode only: store vetted takes of the fixed lines (fillers, static
  // narrations) in this persona's voice. Runs in the background; never blocks boot.
  void prewarmVoiceFillers(config);

  // Connect to Matrix
  const client = await createMatrixClient(config);

  // Initialize call manager with TURN credentials
  const callManager = new CallManager(config);
  await callManager.init(client);

  // Register VoIP event handlers
  registerCallHandlers(client, config, callManager);

  // HTTP API for triggering outbound calls
  const apiPort = parseInt(process.env.API_PORT || "8179", 10);
  const apiToken = process.env.API_TOKEN || "";

  const server = createServer(async (req, res) => {
    // Auth check
    if (apiToken) {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${apiToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
    }

    // POST /call — initiate outbound call
    if (req.method === "POST" && req.url === "/call") {
      try {
        const body = await readBody(req);
        const { roomId, userId, greeting } = JSON.parse(body);

        if (!roomId || !userId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "roomId and userId required" }));
          return;
        }

        const callId = await callManager.initiateCall(
          client,
          roomId,
          userId,
          greeting || "Hey, I'm calling to check in."
        );

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ callId, status: "invite_sent" }));
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // POST /hangup — end a call
    if (req.method === "POST" && req.url === "/hangup") {
      try {
        const body = await readBody(req);
        const { callId } = JSON.parse(body);
        callManager.handleRemoteHangup(callId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // GET /status — active calls
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ activeCalls: callManager.activeCallCount }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  server.listen(apiPort, "127.0.0.1", () => {
    logger.info(TAG, `API server listening on http://127.0.0.1:${apiPort}`);
  });

  logger.info(TAG, "Matrix VoIP Agent ready — waiting for calls");

  // Graceful shutdown
  const shutdown = async () => {
    logger.info(TAG, "Shutting down...");
    server.close();
    callManager.shutdown();
    client.stopClient();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function readBody(req: import("http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
