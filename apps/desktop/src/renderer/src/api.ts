import type { TidyTitlesApi } from "../../shared/ipc";

declare global {
  interface Window {
    /** Exposed by the preload script. */
    readonly tidytitles: TidyTitlesApi;
  }
}
