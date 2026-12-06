import fs from "node:fs";
import path from "node:path";
import Ajv28 from "ajv";
import { jsonSchema, type Schema } from "ai";

const Ajv = (Ajv28 as unknown as { default?: typeof Ajv28 }).default ?? Ajv28;

const MAX_SCHEMA_BYTES = 64 * 1024; // 64 KB

export interface LoadedSchemaResult {
  rawSchema: Record<string, unknown>;
  normalizedSchema: Record<string, unknown>;
  aiSchema: Schema<unknown>;
  warnings: string[];
}

export interface SchemaLoaderOptions {
  cwd?: string | undefined;
  strictFillRequired?: boolean | undefined;
  strictCoverage?: boolean | undefined;
}

function resolveLocalRef(
  ref: string,
  rootSchema: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!ref.startsWith("#/")) return null;
  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  let curr: unknown = rootSchema;
  for (const seg of segments) {
    if (typeof curr !== "object" || curr === null || !(seg in (curr as Record<string, unknown>))) {
      return null;
    }
    curr = (curr as Record<string, unknown>)[seg];
  }
  return typeof curr === "object" && curr !== null && !Array.isArray(curr)
    ? (curr as Record<string, unknown>)
    : null;
}

function fillStrictRequiredDefaults(
  value: unknown,
  schemaNode: unknown,
  rootSchema: Record<string, unknown>,
  filledKeysMap: Map<Record<string, unknown>, string[]>,
  seenRefs: Set<string> = new Set(),
): unknown {
  if (typeof schemaNode !== "object" || schemaNode === null || Array.isArray(schemaNode)) {
    return value;
  }

  const schemaObj = schemaNode as Record<string, unknown>;

  if (typeof schemaObj["$ref"] === "string") {
    const ref = schemaObj["$ref"];
    if (seenRefs.has(ref)) return value;
    const target = resolveLocalRef(ref, rootSchema);
    if (target) {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(ref);
      return fillStrictRequiredDefaults(value, target, rootSchema, filledKeysMap, nextSeen);
    }
  }

  let current = value;

  if (Array.isArray(schemaObj["allOf"])) {
    for (const sub of schemaObj["allOf"]) {
      current = fillStrictRequiredDefaults(current, sub, rootSchema, filledKeysMap, seenRefs);
    }
  }

  for (const unionKey of ["anyOf", "oneOf"] as const) {
    if (Array.isArray(schemaObj[unionKey])) {
      if (typeof current === "object" && current !== null && !Array.isArray(current)) {
        const objectBranches = (schemaObj[unionKey] as unknown[]).filter((branch) => {
          if (typeof branch !== "object" || branch === null || Array.isArray(branch)) return false;
          const b = branch as Record<string, unknown>;
          if (b["type"] === "null") return false;
          if (typeof b["$ref"] === "string") {
            const resolved = resolveLocalRef(b["$ref"], rootSchema);
            return Boolean(resolved && (resolved["type"] === "object" || resolved["properties"]));
          }
          return (
            b["type"] === "object" ||
            (Array.isArray(b["type"]) && b["type"].includes("object")) ||
            Boolean(b["properties"])
          );
        });
        if (objectBranches.length === 1) {
          current = fillStrictRequiredDefaults(
            current,
            objectBranches[0],
            rootSchema,
            filledKeysMap,
            seenRefs,
          );
        } else if (objectBranches.length > 1) {
          // Match a branch whose known properties cover all keys currently present on `current`.
          const currentKeys = Object.keys(current as Record<string, unknown>);
          for (const branch of objectBranches) {
            const bObj =
              typeof (branch as Record<string, unknown>)["$ref"] === "string"
                ? resolveLocalRef((branch as Record<string, unknown>)["$ref"] as string, rootSchema)
                : (branch as Record<string, unknown>);
            const props = bObj?.["properties"] as Record<string, unknown> | undefined;
            if (props && currentKeys.every((k) => k in props)) {
              current = fillStrictRequiredDefaults(
                current,
                branch,
                rootSchema,
                filledKeysMap,
                seenRefs,
              );
              break;
            }
          }
        }
      } else if (Array.isArray(current)) {
        const arrayBranches = (schemaObj[unionKey] as unknown[]).filter((branch) => {
          if (typeof branch !== "object" || branch === null || Array.isArray(branch)) return false;
          const b = branch as Record<string, unknown>;
          return (
            b["type"] === "array" ||
            (Array.isArray(b["type"]) && b["type"].includes("array")) ||
            Boolean(b["items"] || b["prefixItems"])
          );
        });
        if (arrayBranches.length === 1) {
          current = fillStrictRequiredDefaults(
            current,
            arrayBranches[0],
            rootSchema,
            filledKeysMap,
            seenRefs,
          );
        }
      }
    }
  }

  if (Array.isArray(current)) {
    const prefixItems = Array.isArray(schemaObj["prefixItems"])
      ? (schemaObj["prefixItems"] as unknown[])
      : undefined;
    const itemSchema = schemaObj["items"];
    if (prefixItems || (itemSchema && typeof itemSchema === "object")) {
      return current.map((item, idx) => {
        const targetSchema =
          prefixItems && idx < prefixItems.length ? prefixItems[idx] : itemSchema;
        return fillStrictRequiredDefaults(item, targetSchema, rootSchema, filledKeysMap, seenRefs);
      });
    }
    return current;
  }

  if (typeof current === "object" && current !== null) {
    const out: Record<string, unknown> = { ...(current as Record<string, unknown>) };
    const filledKeys = filledKeysMap.get(schemaObj);
    if (filledKeys) {
      for (const key of filledKeys) {
        if (!(key in out)) {
          out[key] = null;
        }
      }
    }

    const props =
      schemaObj["properties"] &&
      typeof schemaObj["properties"] === "object" &&
      !Array.isArray(schemaObj["properties"])
        ? (schemaObj["properties"] as Record<string, unknown>)
        : undefined;

    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (k in out && out[k] !== null && out[k] !== undefined) {
          out[k] = fillStrictRequiredDefaults(
            out[k],
            propSchema,
            rootSchema,
            filledKeysMap,
            seenRefs,
          );
        }
      }
    }

    if (
      schemaObj["additionalProperties"] &&
      typeof schemaObj["additionalProperties"] === "object" &&
      !Array.isArray(schemaObj["additionalProperties"])
    ) {
      for (const k of Object.keys(out)) {
        if (!props || !(k in props)) {
          out[k] = fillStrictRequiredDefaults(
            out[k],
            schemaObj["additionalProperties"],
            rootSchema,
            filledKeysMap,
            seenRefs,
          );
        }
      }
    }

    return out;
  }

  return current;
}

export function normalizeStrictSchema(
  schemaNode: unknown,
  strictFillRequired = false,
  pathContext = "",
  filledKeysMap: Map<Record<string, unknown>, string[]> = new Map(),
): {
  normalized: unknown;
  warnings: string[];
  filledKeysMap: Map<Record<string, unknown>, string[]>;
} {
  const warnings: string[] = [];

  if (typeof schemaNode !== "object" || schemaNode === null) {
    return { normalized: schemaNode, warnings, filledKeysMap };
  }

  if (Array.isArray(schemaNode)) {
    const normArr = schemaNode.map((item, idx) => {
      const res = normalizeStrictSchema(
        item,
        strictFillRequired,
        `${pathContext}[${idx}]`,
        filledKeysMap,
      );
      warnings.push(...res.warnings);
      return res.normalized;
    });
    return { normalized: normArr, warnings, filledKeysMap };
  }

  const obj = { ...(schemaNode as Record<string, unknown>) };

  // Detect remote $ref
  if (typeof obj["$ref"] === "string") {
    if (obj["$ref"].startsWith("http://") || obj["$ref"].startsWith("https://")) {
      throw new Error(
        `Security error: Remote schema references ($ref) are prohibited: ${obj["$ref"]}`,
      );
    }
  }

  // Detect $async
  if (obj["$async"] === true) {
    throw new Error("Async schemas ($async) are not supported.");
  }

  // If this node is an object
  if (obj["type"] === "object" || obj["properties"]) {
    obj["type"] = "object";
    if (obj["additionalProperties"] === undefined) {
      obj["additionalProperties"] = false;
    }

    if (obj["properties"] && typeof obj["properties"] === "object") {
      const props = { ...(obj["properties"] as Record<string, unknown>) };

      // Recursively normalize children first (enforcing security checks like remote $ref and $async)
      for (const [k, child] of Object.entries(props)) {
        const res = normalizeStrictSchema(
          child,
          strictFillRequired,
          pathContext ? `${pathContext}.${k}` : k,
          filledKeysMap,
        );
        warnings.push(...res.warnings);
        props[k] = res.normalized;
      }

      const propKeys = Object.keys(props);
      const reqList = Array.isArray(obj["required"]) ? [...(obj["required"] as string[])] : [];
      const reqSet = new Set(reqList);

      const missingRequired = propKeys.filter((k) => !reqSet.has(k));

      if (missingRequired.length > 0) {
        if (strictFillRequired) {
          for (const missingKey of missingRequired) {
            reqList.push(missingKey);
            // make property nullable: type = [type, 'null'] or anyOf
            const pVal = props[missingKey];
            if (typeof pVal === "object" && pVal !== null) {
              const pObj = { ...(pVal as Record<string, unknown>) };
              if (typeof pObj["type"] === "string" && pObj["type"] !== "null") {
                pObj["type"] = [pObj["type"], "null"];
              }
              if (Array.isArray(pObj["enum"]) && !pObj["enum"].includes(null)) {
                pObj["enum"] = [...pObj["enum"], null];
              }
              for (const unionKey of ["anyOf", "oneOf"] as const) {
                if (Array.isArray(pObj[unionKey])) {
                  const hasNull = (pObj[unionKey] as Array<Record<string, unknown>>).some(
                    (u) => u && u["type"] === "null",
                  );
                  if (!hasNull) {
                    pObj[unionKey] = [...(pObj[unionKey] as unknown[]), { type: "null" }];
                  }
                }
              }
              props[missingKey] = pObj;
              const nestedFilled = filledKeysMap.get(pVal as Record<string, unknown>);
              if (nestedFilled) {
                filledKeysMap.set(pObj, nestedFilled);
              }
            }
          }
          obj["required"] = reqList;
          filledKeysMap.set(obj, [...missingRequired]);
          warnings.push(
            `Strict-mode normalized: Added missing properties to required: ${missingRequired.join(", ")}`,
          );
        } else {
          throw new Error(
            `Strict JSON Schema error at '${pathContext || "root"}': All object properties must be listed in 'required' for provider strict mode. Missing: ${missingRequired.join(", ")}. Use --strict-fill-required to automatically allow null for optional properties.`,
          );
        }
      }

      obj["properties"] = props;
    }
  }

  // If array items / prefixItems
  if (obj["items"]) {
    const res = normalizeStrictSchema(
      obj["items"],
      strictFillRequired,
      `${pathContext}.items`,
      filledKeysMap,
    );
    warnings.push(...res.warnings);
    obj["items"] = res.normalized;
  }
  if (Array.isArray(obj["prefixItems"])) {
    const res = normalizeStrictSchema(
      obj["prefixItems"],
      strictFillRequired,
      `${pathContext}.prefixItems`,
      filledKeysMap,
    );
    warnings.push(...res.warnings);
    obj["prefixItems"] = res.normalized;
  }

  // Subschema combinators & definitions ($defs, definitions, anyOf, oneOf, allOf, not, if/then/else)
  for (const defsKey of ["$defs", "definitions"] as const) {
    if (obj[defsKey] && typeof obj[defsKey] === "object" && !Array.isArray(obj[defsKey])) {
      const defs = { ...(obj[defsKey] as Record<string, unknown>) };
      for (const [k, defNode] of Object.entries(defs)) {
        const res = normalizeStrictSchema(
          defNode,
          strictFillRequired,
          `${pathContext}.${defsKey}.${k}`,
          filledKeysMap,
        );
        warnings.push(...res.warnings);
        defs[k] = res.normalized;
      }
      obj[defsKey] = defs;
    }
  }

  for (const combKey of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(obj[combKey])) {
      const res = normalizeStrictSchema(
        obj[combKey],
        strictFillRequired,
        `${pathContext}.${combKey}`,
        filledKeysMap,
      );
      warnings.push(...res.warnings);
      obj[combKey] = res.normalized;
    }
  }

  for (const singleKey of ["not", "if", "then", "else"] as const) {
    if (obj[singleKey] && typeof obj[singleKey] === "object") {
      const res = normalizeStrictSchema(
        obj[singleKey],
        strictFillRequired,
        `${pathContext}.${singleKey}`,
        filledKeysMap,
      );
      warnings.push(...res.warnings);
      obj[singleKey] = res.normalized;
    }
  }

  if (
    obj["additionalProperties"] &&
    typeof obj["additionalProperties"] === "object" &&
    !Array.isArray(obj["additionalProperties"])
  ) {
    const res = normalizeStrictSchema(
      obj["additionalProperties"],
      strictFillRequired,
      `${pathContext}.additionalProperties`,
      filledKeysMap,
    );
    warnings.push(...res.warnings);
    obj["additionalProperties"] = res.normalized;
  }

  return { normalized: obj, warnings, filledKeysMap };
}

export function loadAndNormalizeSchema(
  rawInput: string | Record<string, unknown>,
  options: SchemaLoaderOptions = {},
): LoadedSchemaResult {
  let rawJsonStr: string;
  let parsed: unknown;

  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      rawJsonStr = trimmed;
    } else {
      // Treat as file path resolved against explicit cwd
      const filePath = path.resolve(options.cwd ?? ".", trimmed);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Schema file not found at: ${filePath}`);
      }
      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        throw new Error(`Schema path is a directory, expected a JSON file: ${filePath}`);
      }
      if (stat.size > MAX_SCHEMA_BYTES) {
        throw new Error(`Schema exceeds maximum allowed size of 64 KB (${stat.size} bytes).`);
      }
      rawJsonStr = fs.readFileSync(filePath, "utf8");
    }
    if (Buffer.byteLength(rawJsonStr, "utf8") > MAX_SCHEMA_BYTES) {
      throw new Error(
        `Schema exceeds maximum allowed size of 64 KB (${Buffer.byteLength(rawJsonStr, "utf8")} bytes).`,
      );
    }
    parsed = JSON.parse(rawJsonStr);
  } else {
    rawJsonStr = JSON.stringify(rawInput);
    if (Buffer.byteLength(rawJsonStr, "utf8") > MAX_SCHEMA_BYTES) {
      throw new Error(
        `Schema exceeds maximum allowed size of 64 KB (${Buffer.byteLength(rawJsonStr, "utf8")} bytes).`,
      );
    }
    parsed = JSON.parse(rawJsonStr); // deep clone
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error('Schema must be a JSON object with root type: "object".');
  }

  const rawSchema = parsed as Record<string, unknown>;

  if (rawSchema["type"] !== undefined && rawSchema["type"] !== "object") {
    throw new Error(`Schema root 'type' must be 'object', got '${String(rawSchema["type"])}'.`);
  }

  if (
    !rawSchema["properties"] ||
    typeof rawSchema["properties"] !== "object" ||
    Array.isArray(rawSchema["properties"])
  ) {
    throw new Error("Schema root missing 'properties' object.");
  }

  const { normalized, warnings, filledKeysMap } = normalizeStrictSchema(
    rawSchema,
    options.strictFillRequired ?? false,
    "",
  );

  const normalizedSchema = normalized as Record<string, unknown>;

  // Compile Ajv validator
  const AjvClass = Ajv as unknown as new (opts?: Record<string, unknown>) => {
    compile: (schema: unknown) => { (val: unknown): boolean; errors?: Array<{ message?: string }> };
    errorsText: (errors?: Array<{ message?: string }>) => string;
  };
  const ajv = new AjvClass({ allErrors: true, strict: false });
  let ajvValidateFn: ReturnType<typeof ajv.compile>;
  try {
    ajvValidateFn = ajv.compile(normalizedSchema);
  } catch (err) {
    throw new Error(
      `Failed to compile JSON Schema with Ajv: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Wrap in ai jsonSchema with bound Ajv validation
  const aiSchema = jsonSchema(normalizedSchema, {
    validate: (val: unknown) => {
      if (ajvValidateFn(val)) {
        return { success: true, value: val };
      }
      if (filledKeysMap.size > 0) {
        const filled = fillStrictRequiredDefaults(
          val,
          normalizedSchema,
          normalizedSchema,
          filledKeysMap,
        );
        if (ajvValidateFn(filled)) {
          return { success: true, value: filled };
        }
      }
      const errText = ajv.errorsText(ajvValidateFn.errors);
      return { success: false, error: new Error(`JSON Schema validation failed: ${errText}`) };
    },
  });

  return {
    rawSchema,
    normalizedSchema,
    aiSchema,
    warnings,
  };
}

export interface SchemaPreflightResult {
  fields: number;
  compared: number;
  notComparedByPolicy: number;
  unsupported: number;
  ratio: number;
  byReason: Record<string, number>;
  unsupportedPaths: string[];
  coverageLow: boolean;
  schemaHash: string;
}

function makePreflightStubModel(modelId: string): import("ai").LanguageModel {
  return {
    specificationVersion: "v4",
    provider: "preflight",
    modelId,
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("preflight-stub");
    },
    doStream: async () => {
      throw new Error("preflight-stub");
    },
  } as unknown as import("ai").LanguageModel;
}

export async function preflightSchemaAndPlan(params: {
  aiSchema: import("ai").FlexibleSchema<unknown>;
  compare?: import("dissent").CompareOverrides<unknown> | undefined;
  strictCoverage?: boolean | undefined;
}): Promise<SchemaPreflightResult> {
  const { corroborate } = await import("dissent");
  const ledger = await corroborate({
    witnesses: {
      "preflight-a": makePreflightStubModel("dummy-a"),
      "preflight-b": makePreflightStubModel("dummy-b"),
    },
    schema: params.aiSchema,
    ...(params.compare !== undefined ? { compare: params.compare } : {}),
    ...(params.strictCoverage !== undefined ? { strictCoverage: params.strictCoverage } : {}),
    maxRetries: 0,
    maxConcurrency: 2,
    prompt: "preflight",
  });

  const unsupportedPaths = ledger.findings
    .filter((f) => f.code === "unsupported-schema" && f.path)
    .map((f) => f.path!);

  const hasCoverageLowFinding = ledger.findings.some((f) => f.code === "coverage-low");
  return {
    fields: ledger.coverage.fields,
    compared: ledger.coverage.compared,
    notComparedByPolicy: ledger.coverage.notComparedByPolicy,
    unsupported: ledger.coverage.unsupported,
    ratio: ledger.coverage.ratio,
    byReason: { ...ledger.coverage.byReason },
    unsupportedPaths,
    coverageLow:
      ledger.coverage.unsupported > 0 || hasCoverageLowFinding || ledger.coverage.ratio < 1,
    schemaHash: ledger.question.schemaHash,
  };
}
