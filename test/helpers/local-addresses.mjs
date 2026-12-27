// Synthetic RFC 1918 endpoints for local-provider classification. Exercise
// each private range without depending on a particular machine or network.
export const [classA, classB, classC] = [[10, 0], [172, 16], [192, 168]]
  .map(prefix => [...prefix, 0, 42].join("."));
