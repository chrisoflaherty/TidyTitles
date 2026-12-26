/**
 * How an operation's state is shown: a label and icon (never color alone),
 * a tone for the badge, and a row tint that keeps the Python GUI's meaning:
 *
 * - green: a confident match (auto-matched, manually selected, or music tags
 *   verified against MusicBrainz)
 * - amber: music tags that MusicBrainz could not confirm (unverified)
 * - red: skipped (no match, lookup failed, ...) or failed
 * - no tint: metadata taken from a MusicBrainz search (the Python GUI left
 *   these uncolored), music tags still being checked, or not fetched yet
 */

import type { PlannedOperation, ProviderChoice, MediaTypeChoice, ApiKeyStatus } from "@tidytitles/core";
import type { PlanState } from "../../shared/ipc";

export type Tone = "success" | "warning" | "danger" | "info" | "neutral";
export type StatusIcon = "check" | "user-check" | "alert" | "x" | "info" | "dot" | "minus";

export interface StatusView {
  label: string;
  tone: Tone;
  icon: StatusIcon;
  /** Row background tint; undefined: none. */
  rowTone?: "success" | "warning" | "danger";
  /** Longer explanation for the tooltip. */
  detail: string;
}

function matchStatus(op: PlannedOperation): StatusView {
  const status = op.mediaFile.matchedMetadata?.verificationStatus;
  switch (status) {
    case "auto_matched":
      return { label: "Auto-matched", tone: "success", icon: "check", rowTone: "success", detail: "Matched automatically: the search found one clear result." };
    case "exact_match":
      return { label: "Exact match", tone: "success", icon: "check", rowTone: "success", detail: "Chosen automatically from several results: the only one with the same title and year. If it is wrong, use Change Match." };
    case "manual_selection":
      if (op.mediaFile.correction?.match === "chosen") {
        return { label: "Selected", tone: "success", icon: "user-check", rowTone: "success", detail: "You chose this match." };
      }
      return { label: "Selected", tone: "success", icon: "user-check", rowTone: "success", detail: "You chose this match from several results." };
    case "verified":
      return { label: "Verified", tone: "success", icon: "check", rowTone: "success", detail: "The file's tags were confirmed on MusicBrainz." };
    case "checking":
      return { label: "Checking…", tone: "neutral", icon: "dot", detail: "Using the file's own tags. MusicBrainz is still being asked to confirm them; the new name will not change." };
    case "unverified":
      return { label: "Unverified", tone: "warning", icon: "alert", rowTone: "warning", detail: "Using the file's own tags; MusicBrainz could not confirm them." };
    case "from_provider":
      return { label: "From MusicBrainz", tone: "info", icon: "info", detail: "The file's tags were incomplete, so the details come from a MusicBrainz search." };
    default:
      return { label: "Ready", tone: "neutral", icon: "dot", detail: "Ready to rename." };
  }
}

/** End a message with a period unless it already ends a sentence. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function skippedStatus(op: PlannedOperation): StatusView {
  const message = op.lookupError?.message ?? op.errorMessage ?? "";
  const red = (label: string, detail: string, icon: StatusIcon = "x"): StatusView => ({
    label,
    tone: "danger",
    icon,
    rowTone: "danger",
    detail,
  });
  switch (op.skipReason) {
    case "no_match":
      return red("No match", "No metadata was found, or the match was skipped. The file will not be renamed.", "minus");
    case "lookup_failed":
      switch (op.lookupError?.kind) {
        case "authentication":
          return red("API key rejected", `The metadata service rejected the API key. Check it in Settings. ${message}`.trim(), "alert");
        case "rate_limit":
          return red("Rate limited", `The metadata service is limiting requests. Try again in a minute. ${message}`.trim(), "alert");
        case "order_unavailable":
          return red(
            "Order not available",
            `${sentence(message || "The TV service has no episodes in the chosen order for this show")} Choose Aired order, or TVDB, in Settings > Providers.`,
            "alert",
          );
        default:
          return red("Lookup failed", message || "The metadata lookup failed.", "alert");
      }
    case "template_error":
      return red("Template error", message || "The naming template could not be applied.", "alert");
    case "duplicate_destination":
      return red("Duplicate name", "Another file in this list would get the same name.", "alert");
    case "would_overwrite":
      if (op.mediaFile.correction?.customName !== undefined) {
        return red("Name taken", "A file with the name you typed already exists. Choose another name.", "alert");
      }
      return red("Name taken", "A file with the new name already exists. Change the conflict setting to overwrite or add a version number.", "alert");
    case "cross_device_link":
      return red("Can't link across drives", "Hard links work only within one drive, and the new name would be on another drive. Choose Copy or Move, or an output folder on the same drive.", "alert");
    case "link_unsupported":
      return red("Links not supported", "The destination drive doesn't support hard links (for example, FAT or exFAT). Choose Copy or Move.", "alert");
    case "same_path":
      return { label: "Already named", tone: "neutral", icon: "check", detail: "The file already has this name." };
    case "unknown_metadata":
      return red("Unknown type", message || "The metadata type is not supported.", "alert");
    case "match_cleared":
      return { label: "Left alone", tone: "neutral", icon: "minus", detail: "You cleared the match, so the file will not be renamed." };
    default:
      return red("Skipped", message || "This file will not be renamed.", "minus");
  }
}

/** A name found while the fetch still runs (see `EarlyName`): neutral, and never a row tint. */
export const EARLY_STATUS: StatusView = {
  label: "Found",
  tone: "neutral",
  icon: "dot",
  detail: "Found. Other files are still being looked up, and this name can still change until they are done.",
};

export function operationStatus(op: PlannedOperation | undefined, plan: PlanState): StatusView {
  if (!op || plan === "none") {
    return { label: "Not fetched", tone: "neutral", icon: "dot", detail: "Fetch metadata to see the new name." };
  }
  switch (op.status) {
    case "completed": {
      if (op.errorMessage) {
        return { label: "Partial", tone: "warning", icon: "alert", rowTone: "warning", detail: op.errorMessage };
      }
      const match = matchStatus(op);
      return { label: "Renamed", tone: "success", icon: "check", rowTone: match.rowTone, detail: `Renamed. ${match.detail}` };
    }
    case "failed":
      return { label: "Failed", tone: "danger", icon: "x", rowTone: "danger", detail: op.errorMessage ?? "The rename failed." };
    case "skipped":
      return skippedStatus(op);
    default:
      return matchStatus(op);
  }
}

/** Menu order (core MEDIA_TYPE_CHOICES; the renderer must not import core values). */
export const MEDIA_TYPE_ORDER: readonly MediaTypeChoice[] = ["auto", "movie", "tv", "music"];

export const MEDIA_TYPE_LABELS: Record<MediaTypeChoice, string> = {
  auto: "Auto-detect",
  movie: "Movies",
  tv: "TV Shows",
  music: "Music",
};

/** Provider menu labels (as in the Python GUI), which depend on the keys set. */
export function providerLabel(choice: ProviderChoice, keys: ApiKeyStatus): string {
  switch (choice) {
    case "auto": {
      const parts = [keys.tmdb ? "TMDB" : null, keys.tvdb ? "TVDB" : null, "MusicBrainz"].filter(Boolean);
      return `Auto (${parts.join(" + ")})`;
    }
    case "tmdb":
      return "TMDB (movies and TV)";
    case "tvdb":
      return "TVDB (TV shows)";
    case "musicbrainz":
      return keys.tmdb || keys.tvdb ? "MusicBrainz (music)" : "MusicBrainz (music only)";
  }
}
