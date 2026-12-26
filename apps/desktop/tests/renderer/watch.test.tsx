// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../../src/renderer/src/App";
import { SettingsDialog } from "../../src/renderer/src/components/SettingsDialog";
import { WatchIndicator } from "../../src/renderer/src/components/WatchIndicator";
import { watchBadge, watchHeadline } from "../../src/renderer/src/watch";
import { EVENTS } from "../../src/shared/ipc";
import { appState, createFakeApi, watchViewState } from "./fixtures";

const watching = watchViewState({
  enabled: true,
  mode: "automatic",
  folders: [{ folder: "/Users/me/Downloads", status: "ok", existing: 2, polling: false }],
  existing: 2,
});

describe("Watch settings", () => {
  it("adds and removes folders, sets the mode and the settle period, and says it runs only while the app is open", async () => {
    const { api } = createFakeApi();
    api.chooseWatchFolder.mockResolvedValueOnce("/Users/me/Downloads").mockResolvedValueOnce("/Volumes/Share/In");
    render(<SettingsDialog onClose={() => {}} onSaved={() => {}} initialTab="watch" />);
    expect(await screen.findByText(/no background service or login item/)).toBeTruthy();
    await userEvent.click(screen.getByTestId("watch-enabled"));
    await userEvent.click(screen.getByTestId("watch-add-folder"));
    await userEvent.click(screen.getByTestId("watch-add-folder"));
    await waitFor(() => expect(within(screen.getByTestId("watch-folders")).getAllByRole("listitem")).toHaveLength(2));
    await userEvent.click(screen.getByRole("button", { name: "Stop watching /Volumes/Share/In" }));
    await userEvent.click(screen.getByTestId("watch-mode-automatic"));
    const settle = screen.getByTestId("watch-settle") as HTMLInputElement;
    await userEvent.clear(settle);
    await userEvent.type(settle, "1");
    expect(settle.getAttribute("aria-invalid")).toBe("true");
    await userEvent.clear(settle);
    await userEvent.type(settle, "30");
    await userEvent.click(screen.getByTestId("settings-save"));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalled());
    expect(api.saveSettings.mock.calls[0]![0].watch).toEqual({
      enabled: true,
      folders: ["/Users/me/Downloads"],
      recursive: true,
      mode: "automatic",
      settleSeconds: 30,
    });
  });
});

describe("Watch indicator", () => {
  it("is hidden while watching was never on", () => {
    const { container } = render(<WatchIndicator state={watchViewState()} unseen={0} onTogglePause={() => {}} onShowActivity={() => {}} />);
    expect(container.textContent).toBe("");
  });

  it("shows whether watching is on, what is arriving, and pauses", async () => {
    let paused = 0;
    render(
      <WatchIndicator state={{ ...watching, arriving: 2, waiting: 1 }} unseen={3} onTogglePause={() => (paused += 1)} onShowActivity={() => {}} />,
    );
    expect(screen.getByTestId("watch-headline").textContent).toBe("Watching · Automatic");
    expect(screen.getByTestId("watch-indicator").textContent).toContain("3 arriving");
    expect(screen.getByTestId("watch-unseen").textContent).toBe("3");
    await userEvent.click(screen.getByTestId("watch-pause"));
    expect(paused).toBe(1);
  });

  it("describes paused and missing folders", () => {
    expect(watchHeadline({ ...watching, paused: true })).toEqual({ text: "Watching paused", tone: "paused" });
    expect(watchHeadline({ ...watching, folders: [{ ...watching.folders[0]!, status: "missing" }] }).tone).toBe("problem");
    expect(watchBadge({ ...watching, retrying: 4 })).toBe("4 to retry");
  });
});

describe("main window", () => {
  it("takes waiting files only when a drop would be accepted", async () => {
    const { api, emit } = createFakeApi(appState());
    api.getWatchState.mockResolvedValue({ ...watching, waiting: 0 });
    render(<App />);
    await screen.findByTestId("watch-indicator");
    act(() => emit(EVENTS.state, appState({ busy: "fetching" })));
    act(() => emit(EVENTS.watchState, { ...watching, waiting: 2 }));
    expect(api.takeWatchArrivals).not.toHaveBeenCalled();
    act(() => emit(EVENTS.state, appState({ busy: null })));
    await waitFor(() => expect(api.takeWatchArrivals).toHaveBeenCalledWith(true));
  });

  it("tries failed lookups again when the network is back, until the window goes away", async () => {
    const { api } = createFakeApi(appState());
    api.getWatchState.mockResolvedValue({ ...watching, retrying: 1 });
    const { unmount } = render(<App />);
    await screen.findByTestId("watch-indicator");
    window.dispatchEvent(new Event("offline"));
    expect(api.retryWatchNow).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("online"));
    expect(api.retryWatchNow).toHaveBeenCalledTimes(1);
    // The files become ready without a change in the number the window knows.
    await waitFor(() => expect(api.takeWatchArrivals).toHaveBeenCalledExactlyOnceWith(true));
    unmount();
    window.dispatchEvent(new Event("online"));
    expect(api.retryWatchNow).toHaveBeenCalledTimes(1);
  });

  it("drains files on resume even when the waiting count does not change", async () => {
    const { api, emit } = createFakeApi();
    api.getWatchState.mockResolvedValue({ ...watching, paused: true, waiting: 1 });
    render(<App />);
    await screen.findByTestId("watch-indicator");
    expect(api.takeWatchArrivals).not.toHaveBeenCalled();
    act(() => emit(EVENTS.watchState, { ...watching, paused: false, waiting: 1 }));
    expect(api.takeWatchArrivals).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("asks for waiting files again when cover art has finished downloading", async () => {
    const { api, emit } = createFakeApi(appState({ coverArt: { downloading: true, downloaded: 0 } }));
    api.getWatchState.mockResolvedValue({ ...watching, waiting: 1 });
    render(<App />);
    await waitFor(() => expect(api.takeWatchArrivals).toHaveBeenCalledTimes(1));
    act(() => emit(EVENTS.state, appState({ coverArt: { downloading: false, downloaded: 1 } })));
    await waitFor(() => expect(api.takeWatchArrivals).toHaveBeenCalledTimes(2));
  });

  it("only announces truncation when the filter matches more than 500 entries", async () => {
    const { api } = createFakeApi();
    api.getWatchState.mockResolvedValue({ ...watching, activityCount: 501 });
    api.getWatchActivity.mockResolvedValue([
      ...Array.from({ length: 500 }, (_, id) => ({ id, time: 0, kind: "info" as const, path: "", text: "Watching" })),
      { id: 501, time: 0, kind: "review", path: "/in/a.mkv", destination: "/out/A.mkv", text: "Waiting for review" },
    ]);
    render(<App />);
    await userEvent.click(await screen.findByTestId("watch-activity-open"));
    expect(await screen.findByText("Showing the latest 500.")).toBeTruthy();
    await userEvent.click(screen.getByTestId("watch-filter-review"));
    expect(screen.getByTestId("watch-log").textContent).toContain("→ A.mkv");
    expect(screen.queryByText(/Showing the latest/)).toBeNull();
  });

  it("offers the existing files only once they are all known", async () => {
    const { api, emit } = createFakeApi(appState());
    const folder = watching.folders[0]!;
    api.getWatchState.mockResolvedValue({ ...watching, existing: 0, folders: [{ ...folder, existing: 0, scanning: true }] });
    render(<App />);
    await userEvent.click(await screen.findByTestId("watch-activity-open"));
    const dialog = await screen.findByTestId("watch-activity");
    const button = () => within(dialog).getByTestId<HTMLButtonElement>("watch-process-existing");
    expect(button().disabled).toBe(true);
    expect(within(dialog).getByTestId("watch-overview").textContent).toContain("listing the files already there");
    act(() => emit(EVENTS.watchState, watching));
    expect(button().disabled).toBe(false);
    expect(button().textContent).toBe("Process 2 Existing Files");
    expect(within(dialog).getByTestId("watch-overview").textContent).not.toContain("listing");
  });

  it("opens the activity log, with processing the existing files", async () => {
    const { api } = createFakeApi(appState());
    api.getWatchState.mockResolvedValue({ ...watching, activityCount: 2 });
    api.getWatchActivity.mockResolvedValue([
      { id: 2, time: new Date(2026, 10, 21, 20, 5).getTime(), kind: "renamed", path: "/Users/me/Downloads/Inception.2010.mkv", destination: "/Users/me/Downloads/Inception (2010).mkv", text: "Renamed to Inception (2010).mkv" },
      { id: 1, time: new Date(2026, 10, 21, 20, 4).getTime(), kind: "review", reason: "several_matches", path: "/Users/me/Downloads/The.Matrix.mkv", text: "Waiting for review: several matches found; choose one" },
    ]);
    api.processExistingWatchFiles.mockResolvedValue(2);
    render(<App />);
    await userEvent.click(await screen.findByTestId("watch-activity-open"));
    const dialog = await screen.findByTestId("watch-activity");
    const log = await within(dialog).findByTestId("watch-log");
    expect(within(log).getAllByRole("listitem")).toHaveLength(2);
    expect(log.textContent).toContain("Inception.2010.mkv");
    expect(log.textContent).toContain("Nov 21, 8:05:00 PM");
    expect(log.textContent).toContain("/Users/me/Downloads/Inception (2010).mkv");
    await userEvent.click(within(dialog).getByTestId("watch-filter-review"));
    expect(within(log).getAllByRole("listitem")).toHaveLength(1);
    await userEvent.click(within(dialog).getByTestId("watch-process-existing"));
    expect(await within(dialog).findByTestId("watch-note")).toBeTruthy();
    expect(api.processExistingWatchFiles).toHaveBeenCalled();
  });
});
