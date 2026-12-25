// share's tools as the Tracon plugin runs them: the shared ones
// (src/shared/tools.ts), with files read from the node's host by path.
import * as tools from "../src/shared/tools";
import type { ShareClient } from "./client";
import { type HostFiles, readSource, regularFileSize, resolveSource, walkSource } from "./sources";

export { ToolError, TOOLS, WRITES } from "../src/shared/tools";

/** Reads the operator's host-file settings; called only when a call names a path. */
export type HostLoader = () => Promise<HostFiles>;

/** No settings at all: every path source is refused. */
export const NO_HOST_FILES: HostLoader = async () => ({ roots: [], settings: "share's plugin.toml in this channel's data directory" });

/** The host's files under the operator's settings, read once for a call and only if it names a path. */
function reader(load: HostLoader): tools.HostReader {
  let settings: Promise<HostFiles> | undefined;
  return {
    resolve: async (path, field) => resolveSource(await (settings ??= load()), path, field),
    size: regularFileSize,
    read: readSource,
    walk: walkSource,
  };
}

export const preview = (client: ShareClient, name: string, args: Record<string, unknown>, host: HostLoader = NO_HOST_FILES) =>
  tools.preview(client, name, args, reader(host));

export const call = (
  client: ShareClient,
  name: string,
  args: Record<string, unknown>,
  previewToken?: string,
  host: HostLoader = NO_HOST_FILES,
) => tools.call(client, name, args, previewToken, reader(host));
