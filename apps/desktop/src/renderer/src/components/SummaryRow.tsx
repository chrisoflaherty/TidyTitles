import { formatCount } from "../format";

export function SummaryRow({ label, value, tone, testId }: { label: string; value: number; tone?: string; testId?: string }) {
  return (
    <div className={`summary-row${tone ? ` tone-text-${tone}` : ""}`}>
      <dt>{label}</dt>
      <dd data-testid={testId}>{formatCount(value)}</dd>
    </div>
  );
}
