import { describe, expect, it } from "vitest";
import { resolveDockerBin, windowsDockerFallbacks } from "../src/index";

describe("Docker binary resolution", () => {
  it("builds Windows fallbacks from the current user's environment, not a fixed user name", () => {
    const list = windowsDockerFallbacks({
      LOCALAPPDATA: "D:\\Users\\someone\\AppData\\Local",
      ProgramFiles: "E:\\Apps",
    });
    expect(list[0]).toBe("D:\\Users\\someone\\AppData\\Local\\Programs\\DockerDesktop\\resources\\bin\\docker.exe");
    expect(list).toContain("E:\\Apps\\Docker\\Docker\\resources\\bin\\docker.exe");
    expect(list).toContain("C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe");
    expect(list.join("\n")).not.toMatch(/Parth/i);
  });

  it("without the environment variables it falls back only to the standard install folder", () => {
    expect(windowsDockerFallbacks({})).toEqual(["C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe"]);
  });

  it("prefers an explicit binary, then DOCKER_BIN, then PATH", () => {
    expect(resolveDockerBin(" /opt/docker ", {}, () => false)).toBe("/opt/docker");
    expect(resolveDockerBin(undefined, { DOCKER_BIN: "/x/docker" }, () => false)).toBe("/x/docker");
    const onPath = resolveDockerBin(undefined, { PATH: "/a:/b" }, (p) => p === "/b/docker");
    expect(onPath).toBe(process.platform === "win32" ? "docker" : "/b/docker");
    expect(resolveDockerBin(undefined, { PATH: "" }, () => false)).toBe("docker");
  });
});
