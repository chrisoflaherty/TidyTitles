import type { ReactNode } from "react";
import type { UndoKeptReason } from "@tidytitles/core";
import type { RenameOutcome, UndoOutcome } from "../../../shared/ipc";
import { plural } from "../format";
import { Dialog } from "./Dialog";
import { Icon } from "./Icon";
import { SummaryRow } from "./SummaryRow";
import { MetadataResultList, MetadataUndoList } from "./MetadataReport";

export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  onConfirm,
  onCancel,
  testId,
}: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  testId?: string;
}) {
  return (
    <Dialog
      title={title}
      className="dialog-small"
      onCancel={onCancel}
      onSubmit={onConfirm}
      testId={testId}
      footer={
        <>
          <div className="toolbar-spacer" />
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" autoFocus data-testid="confirm">
            {confirmLabel}
          </button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}

/** OK submits the dialog's form, whose onSubmit closes it. */
function OkFooter() {
  return (
    <>
      <div className="toolbar-spacer" />
      <button type="submit" className="btn btn-primary" autoFocus data-testid="ok">
        OK
      </button>
    </>
  );
}

export function RenameResultDialog({
  outcome,
  onClose,
}: {
  outcome: Extract<RenameOutcome, { kind: "done" }>;
  onClose: () => void;
}) {
  const { summary, associatedFailures = [], historyError } = outcome;
  const failures = [...outcome.failures, ...associatedFailures];
  const allGood = failures.length === 0 && historyError === undefined;
  const verb = { move: "Renamed", copy: "Copied", hardlink: "Linked" }[outcome.transferMode];
  const assocVerb = { move: "moved", copy: "copied", hardlink: "linked" }[outcome.transferMode];
  return (
    <Dialog title="Rename Complete" className="dialog-small" onCancel={onClose} onSubmit={onClose} footer={<OkFooter />} testId="rename-result">
      <p className="result-lead">
        <Icon name={allGood ? "check" : "alert"} className={allGood ? "tone-text-success" : "tone-text-warning"} />
        <span>
          {verb} {plural(summary.completed, "file")}.
          {summary.failed > 0 && ` ${plural(summary.failed, "file")} could not be ${verb.toLowerCase()}.`}
          {associatedFailures.length > 0 && ` Some associated files could not be ${assocVerb}.`}
        </span>
      </p>
      <dl className="summary">
        <SummaryRow label={verb} value={summary.completed} tone="success" />
        {outcome.associatedRenamed > 0 && <SummaryRow label={`Associated files ${assocVerb}`} value={outcome.associatedRenamed} />}
        {summary.failed > 0 && <SummaryRow label="Failed" value={summary.failed} tone="error" />}
        {summary.skipped > 0 && <SummaryRow label="Skipped" value={summary.skipped} />}
        {outcome.coverArtAttempted && <SummaryRow label="Cover art downloaded" value={outcome.coverArtDownloaded} />}
      </dl>
      {historyError !== undefined && (
        <p className="notice tone-danger" role="alert">
          The files changed, but the rename history could not be saved. Undo is unavailable for these changes. {historyError}
        </p>
      )}
      {failures.length > 0 && (
        <ul className="failure-list">
          {failures.map((f, index) => (
            <li key={index}>
              <strong>{f.name}</strong>: {f.message}
            </li>
          ))}
        </ul>
      )}
      {outcome.metadata && <MetadataResultList report={outcome.metadata} />}
      {outcome.historySaved > 0 && <p className="muted small">You can undo this with Undo Last Rename.</p>}
    </Dialog>
  );
}

export function UndoResultDialog({
  outcome,
  onClose,
}: {
  outcome: Extract<UndoOutcome, { kind: "done" }>;
  onClose: () => void;
}) {
  const failures = outcome.items.filter((i) => i.status === "failed");
  const kept = outcome.items.flatMap((i) => i.kept ?? []);
  return (
    <Dialog title="Undo Complete" className="dialog-small" onCancel={onClose} onSubmit={onClose} footer={<OkFooter />} testId="undo-result">
      {!outcome.historyFound ? (
        <p>There is no rename to undo.</p>
      ) : (
        <>
          <dl className="summary">
            <SummaryRow label="Restored" value={outcome.undone} tone="success" />
            {outcome.missing > 0 && <SummaryRow label="Not found (moved or deleted since)" value={outcome.missing} tone="warning" />}
            {(outcome.kept ?? 0) > 0 && <SummaryRow label="Left in place" value={outcome.kept} tone="warning" />}
            {outcome.failed > 0 && <SummaryRow label="Failed" value={outcome.failed} tone="error" />}
          </dl>
          {failures.length > 0 && (
            <ul className="failure-list">
              {failures.map((f) => (
                <li key={f.name}>
                  <strong>{f.name}</strong>: {f.errors.join("; ")}
                </li>
              ))}
            </ul>
          )}
          {kept.length > 0 && (
            <ul className="failure-list" data-testid="undo-kept">
              {kept.map((k) => (
                <li key={k.name}>
                  <strong>{k.name}</strong>: {KEPT_TEXT[k.reason]}
                </li>
              ))}
            </ul>
          )}
          <MetadataUndoList items={outcome.items} />
          {outcome.failed > 0 && <p className="muted small">The files that could not be restored stay in the history; you can try Undo again.</p>}
        </>
      )}
    </Dialog>
  );
}

const KEPT_TEXT: Record<UndoKeptReason, string> = {
  changed: "left in place, because it was replaced or changed after the rename.",
  volume_unavailable: "left in place because the drive could not be verified. Reconnect it at its original location and retry.",
  original_missing: "left in place, because the original is gone, has changed, or could not be verified. This may be the only copy.",
  renamed_later: "left in place, because a later rename touched it. Undo that one first.",
};

export function ErrorDialog({ title, message, onClose }: { title: string; message: string; onClose: () => void }) {
  return (
    <Dialog title={title} className="dialog-small" onCancel={onClose} onSubmit={onClose} footer={<OkFooter />} testId="error-dialog">
      <p className="result-lead">
        <Icon name="alert" className="tone-text-error" />
        <span className="selectable">{message}</span>
      </p>
    </Dialog>
  );
}
