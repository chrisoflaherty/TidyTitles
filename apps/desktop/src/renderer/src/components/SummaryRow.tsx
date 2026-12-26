import { formatCount } from "../format";

export function SummaryRow({ label, value, tone, testId }: { label: string; value: number | string; tone?: string; testId?: string }) {
  return (
    <div className={`summary-row${tone ? ` tone-text-${tone}` : ""}`}>
      <dt>{label}</dt>
      <dd data-testid={testId}>{typeof value === "number" ? formatCount(value) : value}</dd>
    </div>
  );
}
