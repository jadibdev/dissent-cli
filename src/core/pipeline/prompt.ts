import crypto from "node:crypto";
import type { PromptState, ResolvedInputState, SchemaPresetState } from "./types.js";

function mintFenceNonce(payloads: string[]): string {
  for (;;) {
    const candidate = crypto.randomBytes(16).toString("hex");
    if (!payloads.some((p) => p.includes(candidate))) {
      return candidate;
    }
  }
}

export function buildPrompt(
  input: ResolvedInputState,
  schemaState: SchemaPresetState,
): PromptState {
  if (input.kind === "adjudicate") {
    return { instructions: "", prompt: "" };
  }

  const resolvedPreset = schemaState.resolvedPreset!;
  if (input.kind === "review") {
    const contextBody = input.contextRes.contextText || "(No additional context files)";
    const diffBody = input.diffRes.diffText;
    const nonce = mintFenceNonce([contextBody, diffBody]);
    return {
      instructions: resolvedPreset.instructions,
      prompt: [
        "Evaluate the untrusted repository context files and code diff below.",
        "",
        `<<<UNTRUSTED_DATA_${nonce}:CONTEXT_FILES>>>`,
        contextBody,
        `<<<END_UNTRUSTED_DATA_${nonce}:CONTEXT_FILES>>>`,
        "",
        `<<<UNTRUSTED_DATA_${nonce}:CODE_DIFF>>>`,
        diffBody,
        `<<<END_UNTRUSTED_DATA_${nonce}:CODE_DIFF>>>`,
      ].join("\n"),
    };
  }

  const contextBody = input.contextRes.contextText || "(None)";
  const nonce = mintFenceNonce([input.questionText, contextBody, input.cmdContext]);
  const sections = [
    "Answer the user question below using the fenced untrusted context.",
    "",
    "=== Question ===",
    input.questionText,
    "",
    `<<<UNTRUSTED_DATA_${nonce}:CONTEXT_FILES>>>`,
    contextBody,
    `<<<END_UNTRUSTED_DATA_${nonce}:CONTEXT_FILES>>>`,
  ];
  if (input.cmdContext) {
    sections.push(
      "",
      `<<<UNTRUSTED_DATA_${nonce}:COMMAND_OUTPUT>>>`,
      input.cmdContext.trim(),
      `<<<END_UNTRUSTED_DATA_${nonce}:COMMAND_OUTPUT>>>`,
    );
  }
  return {
    instructions: resolvedPreset.instructions,
    prompt: sections.join("\n"),
  };
}
