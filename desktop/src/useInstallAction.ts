// Shared busy/error state for one-shot install/upgrade actions (mpv, croc).
import { useCallback, useState } from "react";

export function useInstallAction(action: () => Promise<void>, onSuccess?: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await action();
      onSuccess?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [action, onSuccess]);

  return { busy, error, run };
}
