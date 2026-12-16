// Persist the last selected model as pi's startup default.
// Fires on model_select (set / cycle / restore) and message_end (covers `pi --model ...`),
// so every fresh pi session starts on the last model you used.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface ModelRef {
  provider?: string;
  id?: string;
}

interface PiEventApi {
  on(event: "model_select", handler: (event: { model?: ModelRef }) => void): void;
  on(
    event: "message_end",
    handler: (event: { message?: { role?: string; provider?: string; model?: string } }) => void,
  ): void;
}

function resolveSettingsPath(): string {
  const override = process.env.PI_CODING_AGENT_DIR || process.env.PI_AGENT_DIR;
  const agentDir = override?.trim()
    ? path.resolve(override.trim())
    : path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "settings.json");
}

function persist(model?: ModelRef): void {
  if (!model?.provider || !model?.id) return;
  const settingsPath = resolveSettingsPath();
  try {
    let settings: Record<string, unknown> = {};
    try {
      const raw = fs.readFileSync(settingsPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        settings = parsed as Record<string, unknown>;
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return;
    }

    if (settings.defaultProvider === model.provider && settings.defaultModel === model.id) {
      return;
    }

    settings.defaultProvider = model.provider;
    settings.defaultModel = model.id;

    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const tmp = `${settingsPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, settingsPath);
  } catch {
    // Never interrupt a pi session over a settings write.
  }
}

export default function (pi: PiEventApi): void {
  pi.on("model_select", (event) => {
    persist(event.model);
  });

  // Also covers `pi --model ...` runs, which may not emit model_select.
  pi.on("message_end", (event) => {
    const message = event.message;
    if (message?.role === "assistant" && message.provider && message.model) {
      persist({ provider: message.provider, id: message.model });
    }
  });
}
