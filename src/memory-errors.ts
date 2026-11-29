/** Shared without importing prompt builders, renderers or memory storage. */
export class MemoryValidationError extends Error {
  constructor(message: string) { super(message); this.name = 'MemoryValidationError'; }
}
