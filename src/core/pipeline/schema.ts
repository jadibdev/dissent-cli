import { resolvePreset, type ResolvedPreset, type PresetGateRule } from "../presets.js";
import { loadAndNormalizeSchema, type LoadedSchemaResult } from "../schema-loader.js";
import { EXIT_CODES } from "../exit-codes.js";
import {
  fail,
  type AskOptions,
  type PipelinePolicy,
  type PipelineRuntime,
  type ReviewOptions,
  type SchemaPresetState,
  type StageResult,
} from "./types.js";

export function resolveSchemaPresetForAdjudication(
  input: {
    isEnvelope: boolean;
    envelopePreset:
      | {
          id: string;
          version: number;
          templateHash: string;
          schemaHash?: string | undefined;
          options?: string[] | undefined;
        }
      | undefined;
    hadExplicitNullGate: boolean;
    presetFlag?: string | undefined;
  },
  runtime: PipelineRuntime,
): StageResult<SchemaPresetState> {
  let resolvedPreset: ResolvedPreset | undefined;
  let presetMeta = input.envelopePreset;
  let gateRule: PresetGateRule | null = null;

  if (input.isEnvelope) {
    if (input.envelopePreset?.id) {
      const presetSpec =
        input.envelopePreset.version !== undefined
          ? `${input.envelopePreset.id}@${input.envelopePreset.version}`
          : input.envelopePreset.id;
      try {
        resolvedPreset = resolvePreset(presetSpec, {
          customOptions: input.envelopePreset.options,
        });
      } catch (err) {
        return fail(
          runtime,
          `Error loading envelope preset '${presetSpec}' for gate evaluation: ${err instanceof Error ? err.message : String(err)}\n`,
          "Envelope preset unavailable",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "preset-error",
        );
      }
      if (
        input.envelopePreset.schemaHash &&
        resolvedPreset.schemaHash !== input.envelopePreset.schemaHash
      ) {
        return fail(
          runtime,
          `Error: Envelope preset '${presetSpec}' schemaHash mismatch (expected ${input.envelopePreset.schemaHash}, got ${resolvedPreset.schemaHash}).\n`,
          "Envelope preset schemaHash mismatch",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "preset-error",
        );
      }
      gateRule = resolvedPreset.gate ?? null;
    } else if (!input.hadExplicitNullGate) {
      if (!input.presetFlag) {
        return fail(
          runtime,
          "Error: Envelope has no preset metadata for verdict gate evaluation. Pass --preset <name>.\n",
          "Missing preset for gate evaluation",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "preset-error",
        );
      }
      try {
        resolvedPreset = resolvePreset(input.presetFlag);
      } catch (err) {
        return fail(
          runtime,
          `Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`,
          "Preset error",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "preset-error",
        );
      }
      presetMeta = {
        id: resolvedPreset.id,
        version: resolvedPreset.version,
        templateHash: resolvedPreset.templateHash,
        schemaHash: resolvedPreset.schemaHash,
      };
      gateRule = resolvedPreset.gate ?? null;
    }
  } else {
    if (!input.presetFlag) {
      return fail(
        runtime,
        "Error: Raw ledger has no preset metadata for verdict gate evaluation. Pass --preset <name> or provide a dissent-cli/1 envelope.\n",
        "Raw ledger missing preset for gate evaluation",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "preset-error",
      );
    }
    try {
      resolvedPreset = resolvePreset(input.presetFlag);
    } catch (err) {
      return fail(
        runtime,
        `Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`,
        "Preset error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "preset-error",
      );
    }
    presetMeta = {
      id: resolvedPreset.id,
      version: resolvedPreset.version,
      templateHash: resolvedPreset.templateHash,
      schemaHash: resolvedPreset.schemaHash,
    };
    gateRule = resolvedPreset.gate ?? null;
  }

  return {
    ok: true,
    value: {
      resolvedPreset,
      presetMeta,
      normalizedSchema: undefined,
      normalizedSchemaBytes: 0,
      aiSchema: undefined,
      compare: undefined,
      strictCoverage: false,
      customSchemaInput: undefined,
      gateRule,
    },
  };
}

export function resolveSchemaPreset(
  mode: "review" | "ask",
  options: ReviewOptions | AskOptions,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
): StageResult<SchemaPresetState> {
  const defaultPreset = mode === "review" ? "code-review" : "ask-general";
  const presetName = options.preset ?? options.repoConfig?.preset ?? defaultPreset;

  let resolvedPreset: ResolvedPreset;
  try {
    resolvedPreset = resolvePreset(presetName, { customOptions: options.option });
  } catch (err) {
    return fail(
      runtime,
      `Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`,
      "Preset error",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "preset-error",
    );
  }

  const strictCoverage = options.strictCoverage ?? resolvedPreset.strictCoverage;
  const customSchemaInput = options.schema ?? options.repoConfig?.schema;

  let schemaRes: LoadedSchemaResult;
  try {
    schemaRes = loadAndNormalizeSchema(customSchemaInput ?? resolvedPreset.schema, {
      cwd: runtime.cwd,
      strictFillRequired: options.strictFillRequired,
      strictCoverage,
    });
    for (const w of schemaRes.warnings) {
      if (!policy.quiet) runtime.writeErr(`[schema] ${w}\n`);
    }
  } catch (err) {
    return fail(
      runtime,
      `Error loading schema: ${err instanceof Error ? err.message : String(err)}\n`,
      "Schema error",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "schema-invalid",
    );
  }

  const normalizedSchemaBytes = Buffer.byteLength(
    JSON.stringify(schemaRes.normalizedSchema),
    "utf8",
  );

  return {
    ok: true,
    value: {
      resolvedPreset,
      presetMeta: customSchemaInput
        ? undefined
        : {
            id: resolvedPreset.id,
            version: resolvedPreset.version,
            templateHash: resolvedPreset.templateHash,
            schemaHash: resolvedPreset.schemaHash,
            instructionsHash: resolvedPreset.instructionsHash,
            ...(resolvedPreset.options ? { options: resolvedPreset.options } : {}),
          },
      normalizedSchema: schemaRes.normalizedSchema,
      normalizedSchemaBytes,
      aiSchema: schemaRes.aiSchema,
      compare: customSchemaInput ? (options.repoConfig?.compare ?? {}) : resolvedPreset.compare,
      strictCoverage,
      customSchemaInput,
      gateRule: !customSchemaInput && resolvedPreset.gate ? resolvedPreset.gate : null,
    },
  };
}
