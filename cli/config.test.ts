import { expect, test } from "bun:test";
import { configPath } from "./config";

test("XDG_CONFIG_HOME wins", () => {
  expect(configPath({ XDG_CONFIG_HOME: "/x" }, () => "/home/u")).toBe("/x/share/config.toml");
});

test("falls back to the home directory", () => {
  expect(configPath({}, () => "/home/u")).toBe("/home/u/.config/share/config.toml");
});

test("no home directory means no config file, not a crash", () => {
  const throws = () => {
    throw Object.assign(new Error("no such file or directory, uv_os_homedir"), { code: "ENOENT" });
  };
  expect(configPath({}, throws)).toBeUndefined();
  expect(configPath({}, () => "")).toBeUndefined();
});
