import { findDefaultNumbers } from "@melodic-software/mcp-skills";

import * as defaults from "../../src/kernel/config/defaults.mjs";

export const defaultNumbers = Object.values(defaults)
  .flatMap((value) =>
    typeof value === "object" && value !== null ? Object.values(value) : [value],
  )
  .filter((value) => typeof value === "number");

export const defaultNumbersIn = (text) => findDefaultNumbers(text, defaultNumbers);
