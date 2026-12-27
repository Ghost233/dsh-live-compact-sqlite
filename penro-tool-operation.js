/** Create a data-only declaration for DSH output.presentationMeta.
 * The caller chooses the operation from the validated invocation and its outcome.
 * This is not permission, scheduling or sandbox evidence.
 */
export function toolOperation({ operation, mutates, resultKind }) {
  return { toolOperation: { version: 1, operation, mutates, resultKind } };
}
