import * as defaults from "../../src/kernel/config/defaults.mjs";

export const defaultNumbers = Object.values(defaults)
  .flatMap((value) =>
    typeof value === "object" && value !== null ? Object.values(value) : [value],
  )
  .filter((value) => typeof value === "number");

const spellings = (value) => [value, ...(value % 1000 === 0 ? [value / 1000] : [])].map(String);

const numbersIn = (text) =>
  [...text.matchAll(/\d[\d,]*/g)].map(([match]) => match.replaceAll(",", ""));

export const defaultNumbersIn = (text) =>
  numbersIn(text).filter((number) =>
    defaultNumbers.some((value) => spellings(value).includes(number)),
  );
