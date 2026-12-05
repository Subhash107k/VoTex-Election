type CleanupHandler = () => Promise<void> | void;

const cleanupHandlers = new Set<CleanupHandler>();

export function registerBiometricCleanup(handler: CleanupHandler): void {
  cleanupHandlers.add(handler);
}

export async function runBiometricCleanup(): Promise<void> {
  for (const handler of cleanupHandlers) {
    try {
      await handler();
    } catch {
      // Ignore cleanup errors during teardown
    }
  }
}
