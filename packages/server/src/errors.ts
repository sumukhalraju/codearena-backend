export class DomainError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export function validation(message: string, details: Record<string, unknown> = {}): DomainError {
  return new DomainError("VALIDATION", 422, message, details);
}
