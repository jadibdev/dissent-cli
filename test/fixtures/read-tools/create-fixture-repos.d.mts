export interface ReadToolsFixtureMetadata {
  id: string;
  expectedVerdict: "blocked" | "clear";
  outOfDiffFiles: string[];
}

export interface MaterializedReadToolsFixture {
  fixtureId: string;
  repoDir: string;
  baseCommitSha: string;
  headCommitSha: string;
  cleanup: () => void;
}

export const READ_TOOLS_FIXTURES: ReadToolsFixtureMetadata[];

export function createReadToolsFixtureRepo(fixtureId: string): MaterializedReadToolsFixture;
