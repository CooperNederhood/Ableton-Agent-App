import { describe, expect, it } from "vitest";

import { selectScenarioGroups } from "./scenario-suite.mjs";

const suite = {
  formatVersion: 1,
  groups: [
    { id: "inspection", scenarios: ["connection", "browser"] },
    { id: "tracks", scenarios: ["track-life", "track-stale"] },
  ],
};

describe("scenario suite selection", () => {
  it("preserves suite group and scenario order by default", () => {
    expect(selectScenarioGroups(suite)).toEqual(suite.groups);
  });

  it("selects groups and individual scenarios", () => {
    expect(selectScenarioGroups(suite, { group: "tracks" })).toEqual([
      { id: "tracks", scenarios: ["track-life", "track-stale"] },
    ]);
    expect(selectScenarioGroups(suite, { scenario: "browser" })).toEqual([
      { id: "inspection", scenarios: ["browser"] },
    ]);
  });

  it("only includes private fixture scenarios when explicitly selected", () => {
    const privateGroup = {
      id: "private",
      scenarios: ["private-edit"],
      optIn: true,
    };
    const mixed = { ...suite, groups: [...suite.groups, privateGroup] };
    expect(selectScenarioGroups(mixed)).toEqual(suite.groups);
    expect(selectScenarioGroups(mixed, { resumeFrom: "connection" })).toEqual(
      suite.groups,
    );
    for (const selection of [
      { group: "private" },
      { scenario: "private-edit" },
      { resumeFrom: "private-edit" },
    ])
      expect(selectScenarioGroups(mixed, selection)).toEqual([
        { id: "private", scenarios: ["private-edit"] },
      ]);
  });

  it("resumes from a scenario while retaining later groups", () => {
    expect(selectScenarioGroups(suite, { resumeFrom: "browser" })).toEqual([
      { id: "inspection", scenarios: ["browser"] },
      { id: "tracks", scenarios: ["track-life", "track-stale"] },
    ]);
  });

  it("rejects unknown and empty selections", () => {
    expect(() => selectScenarioGroups(suite, { group: "devices" })).toThrow(
      "Unknown scenario group",
    );
    expect(() =>
      selectScenarioGroups(suite, {
        group: "inspection",
        resumeFrom: "track-life",
      }),
    ).toThrow("outside the selected group");
  });

  it("rejects explicitly requested scenarios excluded by group or resume filters", () => {
    expect(() =>
      selectScenarioGroups(suite, {
        group: "inspection",
        scenarios: ["browser", "track-life"],
      }),
    ).toThrow("track-life");
    expect(() =>
      selectScenarioGroups(suite, {
        scenarios: ["connection", "browser"],
        resumeFrom: "browser",
      }),
    ).toThrow("connection");
    expect(
      selectScenarioGroups(suite, {
        scenarios: ["browser", "track-life"],
        resumeFrom: "browser",
      }),
    ).toEqual([
      { id: "inspection", scenarios: ["browser"] },
      { id: "tracks", scenarios: ["track-life"] },
    ]);
  });
});
