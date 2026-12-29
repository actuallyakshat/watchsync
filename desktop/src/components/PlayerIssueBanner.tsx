import { useEffect, useState } from "react";
import { onRepairProgress, repairPlayer, type PlayerIssue } from "../api";

interface Props {
  issue: PlayerIssue;
  hasBrew: boolean;
  onRepaired: () => void;
  onCopy: (text: string) => Promise<void>;
}

/** Shown when mpv fails to launch, with real error details and an opt-in Homebrew fix. */
export function PlayerIssueBanner({ issue, hasBrew, onRepaired, onCopy }: Props) {
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("Preparing…");
  const [repairError, setRepairError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  // Reset local state when a new launch failure arrives.
  useEffect(() => {
    setRepairError(null);
    setCopied(false);
    setDetailsOpen(false);
  }, [issue.kind, issue.message, issue.detail]);

  useEffect(() => {
    if (!busy) return;
    let active = true;
    const unlisten = onRepairProgress((next) => {
      if (active) setStep(next);
    }).catch(() => () => {});
    return () => {
      active = false;
      void unlisten.then((f) => f());
    };
  }, [busy]);

  const fix = async () => {
    setBusy(true);
    setStep("Updating Homebrew…");
    setRepairError(null);
    try {
      await repairPlayer();
      onRepaired();
    } catch (e) {
      setRepairError(String(e));
      setDetailsOpen(true);
    } finally {
      setBusy(false);
    }
  };

  const copyText = [issue.message, issue.detail, repairError].filter(Boolean).join("\n\n");
  const copy = async () => {
    try {
      await onCopy(copyText);
      setCopied(true);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <div className="banner issue-banner" role="alert">
      <p>{issue.message}</p>

      {issue.can_repair && hasBrew ? (
        <div className="issue-actions">
          <button className="primary" onClick={() => void fix()} disabled={busy}>
            {busy ? "Fixing mpv…" : repairError ? "Try again" : "Fix mpv"}
          </button>
          {busy ? (
            <span className="connecting" aria-live="polite">
              <span className="spinner" />
              {step}
            </span>
          ) : (
            <span className="issue-note">
              Updates mpv and its libraries with Homebrew. This may take a minute or two.
            </span>
          )}
        </div>
      ) : issue.can_repair && !hasBrew ? (
        <p className="issue-note">
          Homebrew isn't installed on this Mac, so WatchSync can't repair mpv automatically. Reinstall mpv with whatever you used to install it.
        </p>
      ) : null}

      {repairError && <p className="error-text issue-repair-error">{repairError}</p>}

      {issue.detail && (
        <details
          className="issue-details"
          open={detailsOpen}
          onToggle={(e) => setDetailsOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>Technical details</summary>
          <pre className="issue-detail mono">{issue.detail}</pre>
          <button className="link" type="button" onClick={() => void copy()}>
            {copied ? "Copied" : "Copy details"}
          </button>
        </details>
      )}
    </div>
  );
}
