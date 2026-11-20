import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export interface PresetBundle {
  $schema?: string | undefined;
  id: string;
  version: number;
  description: string;
  strictCoverage: boolean;
  schema: Record<string, unknown>;
  compare: Record<string, unknown>;
  promptTemplate: string;
}

export interface ResolvedPreset {
  id: string;
  version: number;
  description: string;
  strictCoverage: boolean;
  schema: Record<string, unknown>;
  compare: Record<string, unknown>;
  promptTemplate: string;
  templateHash: string;
  schemaHash: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function getSchemasDirectory(): string {
  // Check relative to built dist/ or src/
  const candidateFromDist = path.resolve(__dirname, "../../schemas");
  if (fs.existsSync(candidateFromDist)) return candidateFromDist;
  const candidateFromSrc = path.resolve(__dirname, "../schemas");
  if (fs.existsSync(candidateFromSrc)) return candidateFromSrc;
  const candidateFromRoot = path.resolve(process.cwd(), "schemas");
  if (fs.existsSync(candidateFromRoot)) return candidateFromRoot;
  return candidateFromDist;
}

export function listAvailablePresets(): string[] {
  const dir = getSchemasDirectory();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""));
}

export function loadPresetBundle(nameOrId: string): PresetBundle {
  const dir = getSchemasDirectory();
  // Strip version suffix if present: e.g. "code-review@1" -> "code-review"
  const baseName = nameOrId.split("@")[0] ?? nameOrId;
  const filePath = path.join(dir, `${baseName}.json`);

  if (!fs.existsSync(filePath)) {
    const available = listAvailablePresets().join(", ");
    throw new Error(`Unknown preset '${nameOrId}'. Available presets: ${available}`);
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as PresetBundle;
  // Return deep clone
  return JSON.parse(JSON.stringify(parsed)) as PresetBundle;
}

export function resolvePreset(
  nameOrId: string,
  options?: {
    customOptions?: string[] | undefined;
  },
): ResolvedPreset {
  const bundle = loadPresetBundle(nameOrId);
  const cloned = JSON.parse(JSON.stringify(bundle)) as PresetBundle;

  // If architecture-decision and customOptions provided, dynamically adjust recommendedChoice enum
  if (
    bundle.id === "architecture-decision" &&
    options?.customOptions &&
    options.customOptions.length >= 2
  ) {
    const schemaObj = cloned.schema as {
      properties?: { recommendedChoice?: { enum?: string[] } };
    };
    if (schemaObj.properties?.recommendedChoice) {
      const standardFallbacks = ["hybrid", "keep-status-quo", "needs-more-info"];
      const uniqueChoices = Array.from(new Set([...options.customOptions, ...standardFallbacks]));
      schemaObj.properties.recommendedChoice.enum = uniqueChoices;
    }
  }

  const schemaStr = JSON.stringify(cloned.schema);
  const templateStr = cloned.promptTemplate;

  const schemaHash = crypto.createHash("sha256").update(schemaStr).digest("hex");
  const templateHash = crypto.createHash("sha256").update(templateStr).digest("hex");

  return {
    id: cloned.id,
    version: cloned.version,
    description: cloned.description,
    strictCoverage: cloned.strictCoverage,
    schema: cloned.schema,
    compare: cloned.compare,
    promptTemplate: cloned.promptTemplate,
    templateHash,
    schemaHash,
  };
}
