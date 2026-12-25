/** One field of a validation error: its name and the code of what is wrong. The backend's text is never kept. */
export interface ErrorField {
  field: string;
  code: string;
  max?: number;
}

const fieldPath = /^[A-Za-z0-9_]+(?:\[\d+\])*(?:\.[A-Za-z0-9_]+(?:\[\d+\])*)*$/;
// The default codes of a validator have no dot (`NotEmptyValidator`).
const fieldCode = /^(?!Bff\.)[A-Za-z0-9._]+$/;

/** The entries of a list that fit, the first 20, rebuilt member by member; undefined when none does. */
export function errorFieldList(value: unknown): ErrorField[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const fields: ErrorField[] = [];
  for (const entry of value) {
    const { field, code, max } = (entry ?? {}) as { field?: unknown; code?: unknown; max?: unknown };
    if (typeof field !== 'string' || field.length > 100 || !fieldPath.test(field)) continue;
    if (typeof code !== 'string' || code.length > 64 || !fieldCode.test(code)) continue;
    // .NET writes `max: null` where there is no limit.
    if (max != null && !(Number.isSafeInteger(max) && (max as number) >= 0)) continue;
    fields.push({ field, code, ...(max == null ? {} : { max: max as number }) });
    if (fields.length === 20) break;
  }
  return fields.length ? fields : undefined;
}
