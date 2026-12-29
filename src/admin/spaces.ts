// Which space a caller gets. A space is a set of documents of its own, and
// the boundary between them is here: everything past this works in the one
// space it was given.
import type { Env } from "../env";
import type { Identity } from "./auth";
import { ApiError } from "./http";

export interface Caller {
  space: string;
  /** Who its writes are recorded as. */
  by: string;
  person: boolean;
}

const has = (o: object, key: string): boolean => Object.hasOwn(o, key);

/** The spaces a caller may use: all of them for a person, those that list it for a service token. */
export function spacesOf(env: Env, who: Identity): string[] {
  const token = who.service;
  if (token === null) return Object.keys(env.SPACES);
  return Object.keys(env.SPACES).filter((s) => has(env.SPACES[s]!.agents, token));
}

/** `space`, if the caller may use it. One it may not and one that isn't there answer the same. */
export function enter(env: Env, who: Identity, space: string, via: "page" | "agent"): Caller {
  if (!spacesOf(env, who).includes(space)) throw new ApiError(403, "no_such_space", "you have no such space");
  const person = who.service === null;
  const name = person ? (who.email ?? "unnamed") : env.SPACES[space]!.agents[who.service!] || who.service!;
  return { space, person, by: person && via === "page" ? "operator" : `agent:${name}` };
}
