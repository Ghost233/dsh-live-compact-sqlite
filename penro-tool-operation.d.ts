/** One completed operation, independent of tool names and UI card categories. */
export type Operation = {
  operation: "read" | "write" | "edit" | "delete" | "move" | "search" | "execute" | "fetch" | "other";
  mutates: boolean;
  resultKind: "content" | "matches" | "receipt" | "diagnostic" | "other";
};

/** Projection for a successful tool result. Never authorizes execution. */
export declare function toolOperation(operation: Operation): { toolOperation: Operation & { version: 1 } };
