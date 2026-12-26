/**
 * Rename History: every recorded rename (from this app or the command-line
 * tool), most recent first, each with its own Undo. Undoing an older one
 * leaves later renames as they are; files they moved or replaced are left
 * in place and reported in the result.
 */

import { useEffect, useState } from "react";
import type { HistoryEntryView, LastRenameInfo } from "../../../shared/ipc";
import { baseName, formatCount, formatTimestamp, plural } from "../format";
import { Dialog } from "./Dialog";
import { Icon } from "./Icon";

const HOW: Record<HistoryEntryView["transfer"], string> = {
  move: "Renamed",
  copy: "Copied",
  hardlink: "Hard linked",
  mixed: "Mixed transfers",
};

export function UndoDescription({ entry }: { entry: LastRenameInfo }) {
  const { transfer, files, operations } = entry;
  const action = {
    move: `Move ${plural(files, "file")} back to their original names`,
    copy: `Delete the ${plural(files, "copy", "copies")} and keep the originals`,
    hardlink: `Delete the ${plural(files, "hard link")} and keep the original names`,
    mixed: `Restore renamed files and delete copies or hard links from this batch of ${plural(files, "file")}`,
  }[transfer];
  return (
    <>
      <p>{action}.</p>
      <p className="muted">
        {HOW[transfer]} {formatTimestamp(entry.timestamp)}.
        {files > operations && ` This includes ${plural(files - operations, "associated file")}.`}
      </p>
      {(transfer === "copy" || transfer === "mixed") && (
        <p className="muted small">A copy is deleted only if TidyTitles can verify that both it and the original are unchanged.</p>
      )}
    </>
  );
}

export function HistoryDialog({
  onClose,
  onUndo,
  busy,
}: {
  onClose: () => void;
  /** Undo the entry with this timestamp (the dialog closes first). */
  onUndo: (entry: HistoryEntryView) => void;
  busy: boolean;
}) {
  const api = window.tidytitles;
  const [entries, setEntries] = useState<HistoryEntryView[] | null>(null);
  const [confirming, setConfirming] = useState<HistoryEntryView | null>(null);

  useEffect(() => {
    let alive = true;
    void api.getHistory().then((list) => {
      if (alive) setEntries(list);
    });
    return () => {
      alive = false;
    };
  }, [api]);

  const footer = confirming ? (
    <>
      <div className="toolbar-spacer" />
      <button type="button" className="btn" onClick={() => setConfirming(null)}>
        Back
      </button>
      <button type="submit" className="btn btn-primary" autoFocus disabled={busy} data-testid="history-confirm-undo">
        Undo Rename
      </button>
    </>
  ) : (
    <>
      <div className="toolbar-spacer" />
      <button type="submit" className="btn btn-primary" autoFocus data-testid="history-close">
        Close
      </button>
    </>
  );

  return (
    <Dialog
      title={confirming ? "Undo This Rename?" : "Rename History"}
      className="dialog-history"
      onCancel={confirming ? () => setConfirming(null) : onClose}
      onSubmit={() => (confirming ? onUndo(confirming) : onClose())}
      footer={footer}
      testId="history-dialog"
    >
      {confirming ? (
        <div data-testid="history-confirm">
          <UndoDescription entry={confirming} />
          {confirming.position > 0 && (
            <p className="muted">
              {plural(confirming.position, "later rename")} will stay as {confirming.position === 1 ? "it is" : "they are"}. Files they
              moved or replaced are left in place, and you’ll see which.
            </p>
          )}
        </div>
      ) : entries === null ? (
        <p className="muted">Loading history…</p>
      ) : entries.length === 0 ? (
        <p className="muted" data-testid="history-empty">
          There are no renames to undo yet.
        </p>
      ) : (
        <ol className="history-list" aria-label="Renames, most recent first">
          {entries.map((entry) => {
            const first = entry.samples[0];
            return (
              <li key={`${entry.position}-${entry.timestamp}`} className="history-item" data-testid="history-entry">
                <div className="history-main">
                  <span className="history-when">{formatTimestamp(entry.timestamp)}</span>
                  <span className="history-what muted">
                    {HOW[entry.transfer]} {plural(entry.operations, "file")}
                    {entry.files > entry.operations ? ` (${formatCount(entry.files)} with associated files)` : ""}
                  </span>
                  {first && (
                    <span className="history-sample" title={entry.samples.map((s) => `${baseName(s.source)} → ${baseName(s.destination)}`).join("\n")}>
                      {baseName(first.destination)}
                      {entry.operations > 1 ? <span className="muted"> and {formatCount(entry.operations - 1)} more</span> : null}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => setConfirming(entry)}
                  data-testid="history-undo"
                  aria-label={`Undo the rename from ${formatTimestamp(entry.timestamp)}`}
                >
                  <Icon name="undo" size={14} />
                  <span>Undo…</span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </Dialog>
  );
}
