/** Error messages can carry upstream or credential text; logs keep only the error's shape. */
function errorShape(error: unknown) {
  return error instanceof Error
    ? `${error.name}${"code" in error && typeof error.code === "string" ? ` (${error.code})` : ""}`
    : typeof error;
}

export function logFailure(operation: string, error: unknown) {
  console.error(`${operation}: ${errorShape(error)}`);
}

export function logDebug(operation: string, error: unknown) {
  console.debug(`${operation}: ${errorShape(error)}`);
}

/**
 * One structured metric line on the debug stream. Callers pass only numbers,
 * ids and enum values: never message, prompt or tool-argument text.
 */
export function logMetric(name: string, fields: object) {
  console.debug(`${name} ${JSON.stringify(fields)}`);
}
