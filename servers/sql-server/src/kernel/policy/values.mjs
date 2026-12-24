export const compareCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
