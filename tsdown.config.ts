import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/cli.ts", "src/cli-app.ts"],
  format: "esm",
  platform: "node",
  target: "es2022",
  tsconfig: "tsconfig.build.json",
  fixedExtension: false,
  dts: true,
  sourcemap: true,
  clean: true,
});
