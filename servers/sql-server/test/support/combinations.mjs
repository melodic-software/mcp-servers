export const combinations = (axes) =>
  Object.entries(axes).reduce(
    (combos, [key, values]) =>
      combos.flatMap((combo) => values.map((value) => ({ ...combo, [key]: value }))),
    [{}],
  );
